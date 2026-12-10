/**
 * Ambient scribe (FRD 5.3) and signed clinical notes.
 *
 * FR-SCR-01: a session starts only with the patient's consent recorded (who took it, how). The browser
 * transcribes as the visit goes (Arabic, Egyptian or Gulf, or English) and sends the text; the audio is
 * uploaded at the end and kept for the clinic's retention period (FR-SCR-04), then deleted by the hourly job.
 * FR-SCR-05: minutes are charged against the package's ai_scribe_minutes when the recording ends.
 * FR-SCR-02/03: the AI drafts a structured note; nothing reaches the record until the dentist signs it.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { AiUnavailable, aiProvider, logUsage } from '../services/ai.js';
import { patientContext } from '../services/clinical-context.js';
import { visiblePatient } from '../services/patients.js';
import { assertWithinLimit } from '../services/usage.js';
import { reviewAfterSign } from './coaching.js';

const S = { module: 'CLN-SCRIBE' };
const NOTES = { module: 'PLT-HIS' };
const AUDIO = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'];

export const noteSchema = z.object({
  complaint: z.string().max(2000).default(''),
  findings: z.string().max(4000).default(''),
  procedures: z.array(z.string().max(300)).max(30).default([]),
  plan: z.string().max(4000).default(''),
  prescriptions: z.array(z.object({ drug: z.string().max(200), dose: z.string().max(100), frequency: z.string().max(100), duration: z.string().max(100) })).max(20).default([]),
  next_visit: z.string().max(300).default(''),
});

const COLS = `s.id, s.patient_id, s.appointment_id, s.dentist_id, d.name AS dentist, s.consent_method, s.consent_at, c.name AS consent_by,
              s.language, s.status, s.transcript, s.audio_key IS NOT NULL AS has_audio, s.audio_seconds, s.minutes_charged, s.audio_expires_at,
              s.draft, s.ai_error, s.note_id, s.created_at, s.ended_at`;

async function loadSession(db: Db, ctx: ClinicCtx, id: string) {
  const s = (await db.query(`SELECT ${COLS} FROM scribe_sessions s JOIN users d ON d.id = s.dentist_id JOIN users c ON c.id = s.consent_by WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw notFound('Scribe session not found');
  await visiblePatient(db, ctx, s.patient_id);
  return s;
}
const open = (s: { status: string }) => { if (s.status === 'signed' || s.status === 'discarded') throw conflict('scribe_closed', 'This session is closed'); };

export async function scribeRoutes(app: FastifyInstance) {
  app.addContentTypeParser(AUDIO, { parseAs: 'buffer', bodyLimit: 200 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.get('/patients/:id/scribe', clinic(S, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(`SELECT ${COLS} FROM scribe_sessions s JOIN users d ON d.id = s.dentist_id JOIN users c ON c.id = s.consent_by
                             WHERE s.patient_id = $1 AND s.status NOT IN ('signed', 'discarded') ORDER BY s.created_at DESC`, [id])).rows;
  }));

  app.post('/patients/:id/scribe', clinic(S, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({
      consent: z.literal(true), consent_method: z.enum(['verbal', 'signed']),
      language: z.enum(['ar-EG', 'ar-SA', 'en-US']).default('ar-EG'), appointment_id: z.string().uuid().nullable().default(null),
    }).parse(req.body);
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'ai_scribe_minutes', 1);
    if (b.appointment_id && !(await db.query('SELECT 1 FROM appointments WHERE id = $1 AND patient_id = $2', [b.appointment_id, id])).rowCount) throw notFound('Visit not found');
    const s = (await db.query(
      `INSERT INTO scribe_sessions (tenant_id, patient_id, branch_id, appointment_id, dentist_id, consent_method, consent_by, language)
       VALUES ($1,$2,$3,$4,$5,$6,$5,$7) RETURNING id`,
      [ctx.tenantId, id, ctx.branchId, b.appointment_id, ctx.userId, b.consent_method, b.language])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'scribe.start', entity: 'patient', entityId: id,
      after: { session: s.id, consent: b.consent_method, language: b.language } });
    reply.status(201);
    return loadSession(db, ctx, s.id);
  }));

  app.get('/scribe/:id', clinic(S, async (db, ctx, req) => loadSession(db, ctx, (req.params as { id: string }).id)));

  // Recognised speech, a segment at a time, while recording.
  app.post('/scribe/:id/transcript', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    if (s.status !== 'recording') throw conflict('scribe_not_recording', 'This session is not recording');
    const b = z.object({ text: z.string().min(1).max(5000) }).parse(req.body);
    await db.query(`UPDATE scribe_sessions SET transcript = CASE WHEN transcript = '' THEN $2 ELSE transcript || E'\\n' || $2 END WHERE id = $1`, [s.id, b.text.trim()]);
    return { ok: true };
  }));

  // The recording itself, once, at the end. Kept for the clinic's retention period only.
  app.put('/scribe/:id/audio', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    open(s);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('no_audio', 'Send the recording as the request body');
    const type = String(req.headers['content-type'] ?? 'audio/webm').split(';')[0];
    const key = `${ctx.tenantId}/scribe/${s.id}.${{ 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' }[type] ?? 'webm'}`;
    await storage.put(key, req.body, type);
    await db.query(`UPDATE scribe_sessions SET audio_key = $2,
                      audio_expires_at = now() + make_interval(days => (SELECT audio_retention_days FROM tenants WHERE id = $3)) WHERE id = $1`, [s.id, key, ctx.tenantId]);
    return { ok: true };
  }));

  // Stop: charge the minutes (FR-SCR-05).
  app.post('/scribe/:id/end', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    if (s.status !== 'recording') throw conflict('scribe_not_recording', 'This session is not recording');
    const b = z.object({ seconds: z.number().int().min(0).max(4 * 3600) }).parse(req.body);
    const minutes = Math.max(1, Math.ceil(b.seconds / 60));
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'ai_scribe_minutes', minutes);
    await db.query(`UPDATE scribe_sessions SET status = 'ended', ended_at = now(), audio_seconds = $2, minutes_charged = $3 WHERE id = $1`, [s.id, b.seconds, minutes]);
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'scribe_minutes', model: 'speech', units: minutes, entityId: s.id });
    return loadSession(db, ctx, s.id);
  }));

  // FR-SCR-02: draft the note (again, if the dentist wants).
  app.post('/scribe/:id/draft', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    open(s);
    if (s.status === 'recording') throw conflict('scribe_recording', 'Stop the recording first');
    if (!s.transcript.trim()) throw badRequest('no_transcript', 'Nothing was transcribed in this visit');
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable();
    const context = await patientContext(db, s.patient_id);
    try {
      const r = await ai.draftNote({ transcript: s.transcript, context, locale: s.language.startsWith('ar') ? 'ar' : 'en' });
      const draft = noteSchema.parse(r.note);
      await db.query(`UPDATE scribe_sessions SET status = 'drafted', draft = $2, ai_model = $3, ai_error = NULL WHERE id = $1`, [s.id, JSON.stringify(draft), r.model]);
      await logUsage(db, { tenantId: ctx.tenantId, feature: 'scribe_note', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: s.id });
    } catch (e) {
      if (e instanceof z.ZodError) throw e;
      await db.query('UPDATE scribe_sessions SET ai_error = $2 WHERE id = $1', [s.id, (e as Error).message.slice(0, 300)]);
    }
    return loadSession(db, ctx, s.id);
  }));

  // FR-SCR-03: the dentist signs what they reviewed; only then is it in the record.
  app.post('/scribe/:id/sign', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    open(s);
    if (s.status === 'recording') throw conflict('scribe_recording', 'Stop the recording first');
    const body = noteSchema.parse((req.body as { note?: unknown })?.note);
    const appt = s.appointment_id;
    const n = (await db.query(
      `INSERT INTO clinical_notes (tenant_id, patient_id, branch_id, appointment_id, author_id, source, body) VALUES ($1,$2,$3,$4,$5,'scribe',$6) RETURNING id`,
      [ctx.tenantId, s.patient_id, ctx.branchId, appt, ctx.userId, JSON.stringify(body)])).rows[0];
    await db.query(`UPDATE scribe_sessions SET status = 'signed', note_id = $2 WHERE id = $1`, [s.id, n.id]);
    // FR-SCR-04 / FR-CCH-01: a signed, consented visit feeds coaching when the clinic has it.
    const lang = s.language === 'en-US' ? 'en' : 'ar';
    db.afterCommit?.(() => reviewAfterSign(ctx.tenantId, s.id, lang));
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'scribe.sign', entity: 'patient', entityId: s.patient_id,
      after: { session: s.id, note: n.id, edited: s.draft ? JSON.stringify(noteSchema.parse(s.draft)) !== JSON.stringify(body) : true } });
    return loadSession(db, ctx, s.id);
  }));

  // Discard: the recording is deleted now, not at the end of the retention period.
  app.delete('/scribe/:id', clinic(S, async (db, ctx, req) => {
    const s = await loadSession(db, ctx, (req.params as { id: string }).id);
    open(s);
    const key = (await db.query('SELECT audio_key FROM scribe_sessions WHERE id = $1', [s.id])).rows[0].audio_key;
    if (key) await storage.remove(key);
    await db.query(`UPDATE scribe_sessions SET status = 'discarded', audio_key = NULL, audio_expires_at = NULL, transcript = '', draft = NULL,
                      ended_at = coalesce(ended_at, now()) WHERE id = $1`, [s.id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'scribe.discard', entity: 'patient', entityId: s.patient_id, after: { session: s.id } });
    return { ok: true };
  }));

  // Signed notes, scribe or typed.
  app.get('/patients/:id/notes', clinic(NOTES, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(`SELECT n.id, n.source, n.body, n.signed_at, n.appointment_id, n.shared_with_patient, u.name AS author, b.name AS branch
                              FROM clinical_notes n JOIN users u ON u.id = n.author_id JOIN branches b ON b.id = n.branch_id
                             WHERE n.patient_id = $1 ORDER BY n.signed_at DESC`, [id])).rows;
  }));

  app.post('/patients/:id/notes', clinic(NOTES, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const body = noteSchema.parse(req.body);
    if (!Object.values(body).some((v) => (Array.isArray(v) ? v.length : String(v).trim()))) throw badRequest('empty_note', 'Write something first');
    const n = (await db.query(
      `INSERT INTO clinical_notes (tenant_id, patient_id, branch_id, author_id, body) VALUES ($1,$2,$3,$4,$5) RETURNING id, signed_at`,
      [ctx.tenantId, id, ctx.branchId, ctx.userId, JSON.stringify(body)])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'note.sign', entity: 'patient', entityId: id, after: { note: n.id } });
    reply.status(201);
    return n;
  }));
}

/** FR-SCR-04: delete recordings whose retention period has passed. Run by the hourly job. */
export async function purgeScribeAudio(db: Db, now: Date) {
  const rows = (await db.query(`SELECT id, audio_key FROM scribe_sessions WHERE audio_key IS NOT NULL AND audio_expires_at <= $1 LIMIT 500`, [now])).rows;
  for (const r of rows) {
    await storage.remove(r.audio_key).catch(() => {});
    await db.query('UPDATE scribe_sessions SET audio_key = NULL WHERE id = $1', [r.id]);
  }
  return rows.length;
}
