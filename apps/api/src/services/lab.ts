/**
 * The digital lab case (FRD 15), shared by the clinic routes and the partner portal. The same
 * functions run on both sides: row security decides what each side can see, and `party` decides
 * what each side may do.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { DEFAULT_STEPS, langOf, needsDesign, statusFor, type Product, type Slot, type Stage, type Step } from '../domain/lab.js';
import { enqueue } from './outbox.js';
import { aiProvider, logUsage } from './ai.js';

export type Party = 'clinic' | 'partner';
export interface Actor { userId: string; name: string; party: Party; tenantId: string }

export interface CaseRow {
  id: string; tenant_id: string; number: string; patient_id: string; branch_id: string; dentist_id: string; partner_id: string | null;
  product_type: Product; material: string | null; stage: Stage; status: string; teeth: string[]; shade: string | null; due_date: string | null;
  patient_ref: string | null; dentist_name: string | null; lab_name: string; work: string; cost: string; fit_appointment_id: string | null;
}

export async function getCase(db: Db, id: string): Promise<CaseRow> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound('Lab case not found');
  const c = (await db.query('SELECT * FROM lab_cases WHERE id = $1', [id])).rows[0];
  if (!c) throw notFound('Lab case not found');
  return c;
}

export async function logEvent(db: Db, c: CaseRow, a: Actor, kind: string, detail: Record<string, unknown> = {}, status: string | null = null, note: string | null = null) {
  await db.query(
    `INSERT INTO lab_case_events (tenant_id, case_id, status, note, by_user, kind, party, by_name, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [c.tenant_id, c.id, status, note, a.userId, kind, a.party, a.name, JSON.stringify(detail)]);
}

export async function stepsFor(db: Db, tenantId: string, product: Product): Promise<Step[]> {
  const row = (await db.query('SELECT steps FROM lab_step_templates WHERE tenant_id = $1 AND product_type = $2', [tenantId, product])).rows[0];
  return row?.steps ?? DEFAULT_STEPS[product];
}

/** The checklist is copied onto the case, so changing the template later does not change work in progress. */
export async function seedSteps(db: Db, c: CaseRow, product: Product) {
  const done = (await db.query('SELECT 1 FROM lab_case_steps WHERE case_id = $1 AND done_at IS NOT NULL LIMIT 1', [c.id])).rowCount;
  if (done) throw conflict('steps_started', 'Production steps were already ticked');
  await db.query('DELETE FROM lab_case_steps WHERE case_id = $1', [c.id]);
  const steps = await stepsFor(db, c.tenant_id, product);
  for (const [i, s] of steps.entries()) {
    await db.query('INSERT INTO lab_case_steps (tenant_id, case_id, position, name, kind) VALUES ($1,$2,$3,$4,$5)', [c.tenant_id, c.id, i + 1, s.name, s.kind]);
  }
}

export async function caseNeedsDesign(db: Db, c: CaseRow) {
  const steps = (await db.query('SELECT name, kind FROM lab_case_steps WHERE case_id = $1', [c.id])).rows as Step[];
  return needsDesign(steps);
}

/** Moves the board, keeps the simple status in step, and tells the followers (FR-LCM-05). */
export async function moveStage(db: Db, c: CaseRow, to: Stage, a: Actor, note?: string) {
  const from = c.stage;
  await db.query(
    `UPDATE lab_cases SET stage = $2, status = $3, stage_at = now(), updated_at = now(),
            delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END WHERE id = $1`,
    [c.id, to, statusFor(to)]);
  await logEvent(db, c, a, 'stage', { from, to }, statusFor(to), note ?? null);
  const followers = (await db.query('SELECT user_id FROM lab_case_followers WHERE case_id = $1 AND user_id <> $2', [c.id, a.userId])).rows;
  for (const f of followers) {
    await enqueue(db, { tenantId: c.tenant_id, channel: 'in_app', template: 'lab_stage', recipient: f.user_id, payload: { number: c.number, stage: to, case_id: c.id } });
  }
  // FR-LCM-06: the work is back — the patient books the fitting.
  if (to === 'delivered' && !c.fit_appointment_id) {
    await enqueue(db, { tenantId: c.tenant_id, channel: 'whatsapp', template: 'lab_ready_fit', recipient: `lab:patient:${c.id}`, payload: { case_id: c.id }, patientId: c.patient_id });
  }
  c.stage = to;
}

const MIME: Record<string, string> = {
  stl: 'model/stl', ply: 'application/ply', obj: 'model/obj', pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  dcm: 'application/dicom', zip: 'application/zip', webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
};
export const mimeOf = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

export async function addFile(db: Db, c: CaseRow, a: Actor, f: {
  slot: Slot; name: string; body?: Buffer; bytes?: number; shared?: boolean; imageId?: string; storageKey?: string; mime?: string;
}) {
  if (f.slot === 'design' && !['new', 'design', 'approval'].includes(c.stage)) throw conflict('design_closed', 'The design was already approved');
  if (!['new', 'design', 'approval', 'production', 'delivered'].includes(c.stage) && f.slot !== 'voice') throw conflict('case_closed', 'This case is closed');
  let key = f.storageKey;
  if (!key) {
    key = `lab/${c.tenant_id}/${c.id}/${randomUUID()}`;
    await storage.put(key, f.body!, f.mime ?? mimeOf(f.name));
  }
  const version = (await db.query('SELECT coalesce(max(version), 0) + 1 AS v FROM lab_case_files WHERE case_id = $1 AND slot = $2', [c.id, f.slot])).rows[0].v;
  const row = (await db.query(
    `INSERT INTO lab_case_files (tenant_id, case_id, slot, name, mime, bytes, storage_key, image_id, version, party, uploaded_by, uploaded_by_name, shared, review)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id, version`,
    [c.tenant_id, c.id, f.slot, f.name, f.mime ?? mimeOf(f.name), f.bytes ?? f.body!.length, key, f.imageId ?? null, version, a.party, a.userId, a.name,
     a.party === 'partner' ? true : f.shared ?? true, f.slot === 'design' ? 'pending' : null])).rows[0];
  await logEvent(db, c, a, 'upload', { file_id: row.id, slot: f.slot, name: f.name, version });

  // FR-LFL-01/02: a new design version waits for the dentist; the dentist hears about it on WhatsApp (FR-LCM-05).
  if (f.slot === 'design') {
    await db.query(`UPDATE lab_case_files SET review = NULL WHERE case_id = $1 AND slot = 'design' AND review = 'pending' AND id <> $2`, [c.id, row.id]);
    if (c.stage !== 'approval') await moveStage(db, c, 'approval', a);
    await enqueue(db, { tenantId: c.tenant_id, channel: 'whatsapp', template: 'lab_design_ready', recipient: `lab:dentist:${c.id}`,
      payload: { number: c.number, patient: c.patient_ref ?? '', case_id: c.id } });
  }
  return row as { id: string; version: number };
}

export async function readFile(db: Db, c: CaseRow, fileId: string, a: Actor) {
  const f = (await db.query('SELECT id, name, mime, storage_key, slot, version FROM lab_case_files WHERE id = $1 AND case_id = $2', [fileId, c.id])).rows[0];
  if (!f) throw notFound('File not found');
  await logEvent(db, c, a, 'download', { file_id: f.id, name: f.name, slot: f.slot, version: f.version });
  return { ...f, body: await storage.get(f.storage_key) };
}

/** FR-LFL-02: the dentist decides; approval starts production and closes the design steps. */
export async function reviewDesign(db: Db, c: CaseRow, fileId: string, decision: 'approved' | 'rejected', note: string | undefined, a: Actor) {
  const f = (await db.query(`SELECT id, version, review FROM lab_case_files WHERE id = $1 AND case_id = $2 AND slot = 'design'`, [fileId, c.id])).rows[0];
  if (!f) throw notFound('Design not found');
  if (f.review !== 'pending' || c.stage !== 'approval') throw conflict('not_pending', 'This design is not waiting for a decision');
  if (decision === 'rejected' && !note?.trim()) throw conflict('reject_reason_required', 'Say what to change');
  await db.query('UPDATE lab_case_files SET review = $2, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1', [f.id, decision, note ?? null, a.userId]);
  await logEvent(db, c, a, decision === 'approved' ? 'design_approved' : 'design_rejected', { file_id: f.id, version: f.version }, null, note ?? null);
  if (decision === 'approved') {
    await db.query(`UPDATE lab_case_steps SET done_at = now(), done_by = $2, done_by_name = $3, party = 'system' WHERE case_id = $1 AND kind = 'design' AND done_at IS NULL`,
      [c.id, a.userId, a.name]);
    await moveStage(db, c, 'production', a);
  } else {
    await moveStage(db, c, 'design', a, note);
  }
}

/** FR-LFL-03 / FR-PRT-03: tick (or untick) a production step; the last one delivers the work. */
export async function tickStep(db: Db, c: CaseRow, stepId: string, done: boolean, a: Actor) {
  const s = (await db.query('SELECT id, name, kind, done_at FROM lab_case_steps WHERE id = $1 AND case_id = $2', [stepId, c.id])).rows[0];
  if (!s) throw notFound('Step not found');
  if (s.kind !== 'production') throw conflict('design_step', 'Design steps close when the dentist approves the design');
  if (c.stage !== 'production') throw conflict(c.stage === 'approval' || c.stage === 'design' || c.stage === 'new' ? 'design_not_approved' : 'invalid_transition',
    'Production steps are ticked while the case is in production');
  if (done === !!s.done_at) return;
  await db.query('UPDATE lab_case_steps SET done_at = $2, done_by = $3, done_by_name = $4, party = $5 WHERE id = $1',
    [s.id, done ? new Date() : null, done ? a.userId : null, done ? a.name : null, done ? a.party : null]);
  await logEvent(db, c, a, done ? 'step_done' : 'step_undone', { step: s.name });
  const left = (await db.query(`SELECT count(*)::int AS n FROM lab_case_steps WHERE case_id = $1 AND kind = 'production' AND done_at IS NULL`, [c.id])).rows[0].n;
  if (done && left === 0) await moveStage(db, c, 'delivered', a);
}

/** FR-LCM-01..03: a comment, pinned or not, with mentions; translated when it crosses to the other side. */
export async function addComment(db: Db, c: CaseRow, a: Actor, b: {
  body: string; tooth?: string | null; pin?: { file_id: string; x: number; y: number } | null; mentions?: string[]; mention_partner?: boolean; voice_file_id?: string | null;
}, opts: { translate: boolean }) {
  const lang = langOf(b.body || (a.party === 'partner' ? 'x' : 'ع'));
  let translation: string | null = null;
  if (opts.translate && b.body.trim()) {
    const ai = aiProvider();
    if (ai) {
      try {
        const r = await ai.translate({ text: b.body, to: lang === 'ar' ? 'en' : 'ar' });
        translation = r.text;
        await logUsage(db, { tenantId: a.tenantId, feature: 'lab_translate', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: c.id });
      } catch { /* the comment goes through; the reader sees the original */ }
    }
  }
  if (b.pin) {
    const ok = (await db.query('SELECT 1 FROM lab_case_files WHERE id = $1 AND case_id = $2', [b.pin.file_id, c.id])).rowCount;
    if (!ok) throw notFound('File not found');
  }
  // Mentions name people of the clinic that owns the case; the partner side is one tick.
  const mentions = a.party === 'clinic' && b.mentions?.length
    ? (await db.query('SELECT id FROM users WHERE id = ANY($1) AND tenant_id = $2 AND is_active', [b.mentions, c.tenant_id])).rows.map((r) => r.id as string)
    : a.party === 'partner' && b.mentions?.length
      ? (await db.query('SELECT user_id AS id FROM lab_case_followers WHERE case_id = $1 AND user_id = ANY($2)', [c.id, b.mentions])).rows.map((r) => r.id as string)
      : [];
  const row = (await db.query(
    `INSERT INTO lab_case_comments (tenant_id, case_id, party, author_id, author_name, body, lang, translation, tooth, pin, mentions, mention_partner, voice_file_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [c.tenant_id, c.id, a.party, a.userId, a.name, b.body, lang, translation, b.tooth ?? null, b.pin ? JSON.stringify(b.pin) : null, mentions,
     a.party === 'clinic' && !!b.mention_partner, b.voice_file_id ?? null])).rows[0];
  for (const m of mentions) {
    if (m === a.userId) continue;
    await enqueue(db, { tenantId: c.tenant_id, channel: 'in_app', template: 'lab_mention', recipient: m, payload: { number: c.number, author: a.name, text: b.body.slice(0, 140), case_id: c.id } });
    if (a.party === 'clinic') await db.query('INSERT INTO lab_case_followers (tenant_id, case_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [c.tenant_id, c.id, m]);
  }
  return row as { id: string };
}

/** FR-LCM-04 */
export async function summarize(db: Db, c: CaseRow, a: Actor, locale: 'ar' | 'en') {
  const ai = aiProvider();
  if (!ai) return null;
  const d = await caseParts(db, c.id);
  const context = [
    `Case ${c.number}: ${c.product_type}${c.material ? `, ${c.material}` : ''}, teeth ${c.teeth.join(' ') || '-'}, shade ${c.shade ?? '-'}, due ${c.due_date ?? '-'}`,
    `Stage: ${c.stage}`,
    ...d.files.filter((f) => f.slot === 'design').map((f) => `Design v${f.version} by ${f.uploaded_by_name}: ${f.review ?? 'superseded'}${f.review_note ? ` — ${f.review_note}` : ''}`),
    ...d.steps.map((s) => `Step ${s.name}: ${s.done_at ? `done by ${s.done_by_name}` : 'open'}`),
    ...d.comments.map((m) => `${m.author_name} (${m.party})${m.tooth ? ` on tooth ${m.tooth}` : ''}: ${m.body}`),
  ].join('\n');
  const r = await ai.summarizeCase({ context, locale });
  await logUsage(db, { tenantId: a.tenantId, feature: 'lab_summary', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: c.id });
  return { summary: r.summary, open_items: r.open_items };
}

/** Files, steps, comments and history: row security trims them for the partner. */
export async function caseParts(db: Db, id: string) {
  const [files, steps, comments, events] = await Promise.all([
    db.query(`SELECT id, slot, name, mime, bytes::int, version, party, uploaded_by_name, shared, image_id, review, review_note, reviewed_at, created_at
                FROM lab_case_files WHERE case_id = $1 ORDER BY slot, version DESC`, [id]),
    db.query('SELECT id, position, name, kind, done_at, done_by_name, party FROM lab_case_steps WHERE case_id = $1 ORDER BY position', [id]),
    db.query(`SELECT id, party, author_id, author_name, body, lang, translation, tooth, pin, mentions, mention_partner, voice_file_id, created_at
                FROM lab_case_comments WHERE case_id = $1 ORDER BY created_at`, [id]),
    db.query(`SELECT e.kind, e.status, e.note, e.party, coalesce(e.by_name, u.name) AS by_name, e.detail, e.at
                FROM lab_case_events e LEFT JOIN users u ON u.id = e.by_user WHERE e.case_id = $1 ORDER BY e.at, e.id`, [id]),
  ]);
  return { files: files.rows, steps: steps.rows, comments: comments.rows, events: events.rows };
}
