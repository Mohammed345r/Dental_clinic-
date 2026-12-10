/**
 * The clinic's side of the patient app (FRD 17): invitations, families, loyalty and referral settings,
 * visit notes shared with the patient, and the patients' data requests.
 */
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { enqueue } from '../services/outbox.js';
import { pointsBalance } from '../services/loyalty.js';
import { visiblePatient } from '../services/patients.js';
import { lockWallet, walletBalance, walletMove } from '../services/wallet.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const r2 = (n: number) => Math.round(n * 100) / 100;

const loyaltyBody = z.object({
  enabled: z.boolean(),
  points_per_100: z.number().min(0).max(1000),
  points_per_visit: z.number().int().min(0).max(10000),
  points_per_review: z.number().int().min(0).max(10000),
  money_per_point: z.number().min(0).max(100),
  expiry_days: z.number().int().min(30).max(3650).nullable(),
});

export async function appClinicRoutes(app: FastifyInstance) {
  // FR-MOB-02: a one-time link (and QR) that opens this record in the patient's app.
  app.post('/patients/:id/app-invite', clinic({ module: 'ENG-BOOK' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ send: z.enum(['sms', 'whatsapp']).optional() }).parse(req.body ?? {});
    const p = await visiblePatient(db, ctx, id);
    const token = randomBytes(24).toString('base64url');
    const expires = new Date(Date.now() + 7 * 86_400_000);
    await db.query('INSERT INTO patient_invites (token_hash, tenant_id, patient_id, created_by, expires_at) VALUES ($1,$2,$3,$4,$5)',
      [sha(token), ctx.tenantId, id, ctx.userId, expires]);
    const link = `${config.publicWebUrl}/app/join/${token}`;
    if (b.send) {
      const mobile = (await db.query('SELECT mobile, locale, first_name FROM patients WHERE id = $1', [id])).rows[0];
      if (!mobile?.mobile) throw badRequest('no_mobile', 'Add the patient\'s mobile first');
      await enqueue(db, { tenantId: ctx.tenantId, channel: b.send, template: 'app_invite', recipient: mobile.mobile, patientId: id,
        payload: { token, name: mobile.first_name, locale: mobile.locale } });
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.app_invite', entity: 'patient', entityId: id, after: { send: b.send ?? null } });
    return { link, expires_at: expires, sent: !!b.send, record_no: p.record_no };
  }));

  // What the patient has turned on in the app: linked accounts, consents, family, points.
  app.get('/patients/:id/app', clinic({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const p = (await db.query(
      `SELECT p.family_id, p.referral_code, p.referred_by, p.consent_marketing_at, p.consent_recording_at, p.consent_sharing_at,
              r.first_name || ' ' || r.last_name AS referred_by_name
         FROM patients p LEFT JOIN patients r ON r.id = p.referred_by WHERE p.id = $1`, [id])).rows[0];
    const links = (await db.query(`SELECT relation, share_medical, created_at FROM patient_links WHERE patient_id = $1 AND revoked_at IS NULL ORDER BY created_at`, [id])).rows;
    const family = p.family_id ? await familyView(db, p.family_id) : null;
    return {
      linked: links.length > 0, links, family,
      consents: { marketing: p.consent_marketing_at, recording: p.consent_recording_at, sharing: p.consent_sharing_at },
      referral: { code: p.referral_code, referred_by: p.referred_by ? { id: p.referred_by, name: p.referred_by_name } : null },
      points: ctx.ent.modules.has('LOY-FAMILY') ? await pointsBalance(db, id) : null,
    };
  }));

  // ── Families (FR-FAM-01..05)
  app.post('/families', clinic({ module: 'LOY-FAMILY' }, async (db, ctx, req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(120), payer_patient_id: z.string().uuid() }).parse(req.body);
    await visiblePatient(db, ctx, b.payer_patient_id);
    const cur = (await db.query('SELECT family_id FROM patients WHERE id = $1', [b.payer_patient_id])).rows[0];
    if (cur.family_id) throw conflict('already_in_family', 'This patient is already in a family');
    const f = (await db.query('INSERT INTO families (tenant_id, payer_patient_id, name) VALUES ($1,$2,$3) RETURNING id', [ctx.tenantId, b.payer_patient_id, b.name])).rows[0];
    await db.query('UPDATE patients SET family_id = $2 WHERE id = $1', [b.payer_patient_id, f.id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'family.create', entity: 'family', entityId: f.id, after: b });
    reply.status(201);
    return familyView(db, f.id);
  }));

  app.get('/families/:fid', clinic({ module: 'LOY-FAMILY' }, async (db, _ctx, req) => familyView(db, (req.params as { fid: string }).fid)));

  app.patch('/families/:fid', clinic({ module: 'LOY-FAMILY' }, async (db, ctx, req) => {
    const { fid } = req.params as { fid: string };
    const b = z.object({ name: z.string().trim().min(1).max(120).optional(), payer_patient_id: z.string().uuid().optional() }).parse(req.body);
    if (b.payer_patient_id) {
      const m = (await db.query('SELECT 1 FROM patients WHERE id = $1 AND family_id = $2', [b.payer_patient_id, fid])).rowCount;
      if (!m) throw badRequest('not_member', 'The payer must be a member of the family');
    }
    const r = await db.query('UPDATE families SET name = coalesce($2, name), payer_patient_id = coalesce($3, payer_patient_id) WHERE id = $1', [fid, b.name ?? null, b.payer_patient_id ?? null]);
    if (!r.rowCount) throw notFound('Family not found');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'family.update', entity: 'family', entityId: fid, after: b });
    return familyView(db, fid);
  }));

  app.post('/families/:fid/members', clinic({ module: 'LOY-FAMILY' }, async (db, ctx, req) => {
    const { fid } = req.params as { fid: string };
    const { patient_id } = z.object({ patient_id: z.string().uuid() }).parse(req.body);
    await visiblePatient(db, ctx, patient_id);
    if (!(await db.query('SELECT 1 FROM families WHERE id = $1', [fid])).rowCount) throw notFound('Family not found');
    const r = await db.query('UPDATE patients SET family_id = $2 WHERE id = $1 AND family_id IS NULL', [patient_id, fid]);
    if (!r.rowCount) throw conflict('already_in_family', 'This patient is already in a family');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'family.add', entity: 'family', entityId: fid, after: { patient_id } });
    return familyView(db, fid);
  }));

  app.delete('/families/:fid/members/:pid', clinic({ module: 'LOY-FAMILY' }, async (db, ctx, req) => {
    const { fid, pid } = req.params as { fid: string; pid: string };
    const f = (await db.query('SELECT payer_patient_id FROM families WHERE id = $1', [fid])).rows[0];
    if (!f) throw notFound('Family not found');
    if (f.payer_patient_id === pid) {
      const others = (await db.query('SELECT count(*)::int AS n FROM patients WHERE family_id = $1 AND id <> $2', [fid, pid])).rows[0].n;
      if (others) throw conflict('payer_has_members', 'Choose another payer before removing this one');
      await db.query('UPDATE patients SET family_id = NULL WHERE id = $1', [pid]);
      await db.query('DELETE FROM families WHERE id = $1', [fid]);
    } else {
      await db.query('UPDATE patients SET family_id = NULL WHERE id = $1 AND family_id = $2', [pid, fid]);
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'family.remove', entity: 'family', entityId: fid, after: { patient_id: pid } });
    return f.payer_patient_id === pid ? { deleted: true } : familyView(db, fid);
  }));

  // FR-FAM-05 at the desk.
  app.post('/families/:fid/transfer', clinic({ module: 'LOY-FAMILY' }, async (db, ctx, req) => {
    const { fid } = req.params as { fid: string };
    const b = z.object({ from: z.string().uuid(), to: z.string().uuid(), amount: z.number().positive().max(1_000_000) }).parse(req.body);
    if (b.from === b.to) throw badRequest('same_member', 'Pick two different members');
    const m = (await db.query('SELECT id FROM patients WHERE id = ANY($1::uuid[]) AND family_id = $2', [[b.from, b.to], fid])).rows;
    if (m.length !== 2) throw badRequest('not_member', 'Both must be members of this family');
    for (const id of [b.from, b.to].sort()) await lockWallet(db, id);
    const amount = r2(b.amount);
    await walletMove(db, { tenantId: ctx.tenantId, patientId: b.from, kind: 'transfer', amount: -amount, userId: ctx.userId, note: `→ ${b.to}` });
    await walletMove(db, { tenantId: ctx.tenantId, patientId: b.to, kind: 'transfer', amount, userId: ctx.userId, note: `← ${b.from}` });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'wallet.transfer', entity: 'family', entityId: fid, after: b });
    return familyView(db, fid);
  }));

  // ── Loyalty and referral settings (FR-FAM-02/03, FR-RFP-03)
  app.get('/settings/loyalty', clinic({}, async (db, ctx) => {
    const t = (await db.query('SELECT loyalty, referral_reward FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    return { loyalty: t.loyalty, referral_reward: Number(t.referral_reward), modules: { loyalty: ctx.ent.modules.has('LOY-FAMILY'), referrals: ctx.ent.modules.has('LOY-REFER') } };
  }));

  app.put('/settings/loyalty', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ loyalty: loyaltyBody.optional(), referral_reward: z.number().min(0).max(100_000).optional() }).parse(req.body);
    const before = (await db.query('SELECT loyalty, referral_reward FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    await db.query('UPDATE tenants SET loyalty = coalesce($2, loyalty), referral_reward = coalesce($3, referral_reward) WHERE id = $1',
      [ctx.tenantId, b.loyalty ? JSON.stringify(b.loyalty) : null, b.referral_reward ?? null]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.loyalty', entity: 'tenant', entityId: ctx.tenantId, before, after: b });
    return { ok: true };
  }));

  // FR-RFP-04: who brought whom, and what was paid out.
  app.get('/referral-program', clinic({ module: 'LOY-REFER' }, async (db) => {
    const rows = (await db.query(
      `SELECT r.id, r.first_name || ' ' || r.last_name AS name, r.record_no,
              count(p.id)::int AS referred, count(p.referral_rewarded_at)::int AS converted,
              coalesce((SELECT sum(amount) FROM wallet_movements w WHERE w.patient_id = r.id AND w.kind = 'referral' AND w.status = 'posted'), 0)::float AS earned
         FROM patients r JOIN patients p ON p.referred_by = r.id GROUP BY r.id ORDER BY referred DESC, name LIMIT 200`)).rows;
    return { referrers: rows, totals: { referred: rows.reduce((s, r) => s + r.referred, 0), converted: rows.reduce((s, r) => s + r.converted, 0), paid: r2(rows.reduce((s, r) => s + r.earned, 0)) } };
  }));

  // FR-MED-02: the dentist decides which signed notes the patient sees.
  app.put('/patients/:id/notes/:noteId/share', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id, noteId } = req.params as { id: string; noteId: string };
    const { shared } = z.object({ shared: z.boolean() }).parse(req.body);
    await visiblePatient(db, ctx, id);
    const r = await db.query('UPDATE clinical_notes SET shared_with_patient = $3 WHERE id = $1 AND patient_id = $2 AND signed_at IS NOT NULL', [noteId, id, shared]);
    if (!r.rowCount) throw notFound('Only signed notes can be shared');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'note.share', entity: 'clinical_note', entityId: noteId, after: { shared } });
    return { shared };
  }));

  // FR-MOB-07: export and deletion requests from the app; the owner closes them.
  app.get('/data-requests', clinic({ ownerOnly: true }, async (db, _ctx, req) => {
    const { status } = z.object({ status: z.enum(['open', 'done', 'refused', 'all']).default('open') }).parse(req.query);
    return (await db.query(
      `SELECT d.id, d.kind, d.status, d.note, d.created_at, d.closed_at, d.patient_id, p.first_name || ' ' || p.last_name AS patient, p.record_no, u.name AS closed_by
         FROM data_requests d JOIN patients p ON p.id = d.patient_id LEFT JOIN users u ON u.id = d.closed_by
        WHERE ($1 = 'all' OR d.status = $1) ORDER BY d.created_at DESC LIMIT 200`, [status])).rows;
  }));

  app.post('/data-requests/:rid/close', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const { rid } = req.params as { rid: string };
    const b = z.object({ status: z.enum(['done', 'refused']), note: z.string().trim().max(1000).optional() }).parse(req.body);
    const r = (await db.query(
      `UPDATE data_requests SET status = $2, note = coalesce($3, note), closed_by = $4, closed_at = now() WHERE id = $1 AND status = 'open' RETURNING patient_id, kind`,
      [rid, b.status, b.note ?? null, ctx.userId])).rows[0];
    if (!r) throw notFound('Request not found or already closed');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: `data_request.${b.status}`, entity: 'patient', entityId: r.patient_id, after: { kind: r.kind, note: b.note ?? null } });
    return { ok: true };
  }));
}

async function familyView(db: import('../db/pool.js').Db, fid: string) {
  const f = (await db.query('SELECT id, name, payer_patient_id FROM families WHERE id = $1', [fid])).rows[0];
  if (!f) throw notFound('Family not found');
  const members = (await db.query('SELECT id, first_name, last_name, record_no FROM patients WHERE family_id = $1 ORDER BY first_name', [fid])).rows;
  return {
    id: f.id, name: f.name, payer_patient_id: f.payer_patient_id,
    members: await Promise.all(members.map(async (m) => ({ ...m, is_payer: m.id === f.payer_patient_id, wallet: (await walletBalance(db, m.id)).available, points: (await pointsBalance(db, m.id)).points }))),
  };
}
