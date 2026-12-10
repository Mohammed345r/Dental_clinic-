/**
 * Referral letters (FRD 5.6). FR-REFL-01: one click drafts the letter from the record, with the
 * radiographs the dentist picks attached. FR-REFL-02: the dentist edits and approves it; only an approved
 * letter is printed or sent. The colleague opens it from a private link: no account needed, no other data.
 */
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { aiProvider, AiUnavailable, logUsage } from '../services/ai.js';
import { patientContext } from '../services/clinical-context.js';
import { enqueue } from '../services/outbox.js';
import { visiblePatient } from '../services/patients.js';
import { fileUrl } from './images.js';

const M = { module: 'CLN-REF' };
const LINK_DAYS = 90;
const COLS = `r.id, r.patient_id, r.to_name, r.to_specialty, r.to_clinic, r.to_email, r.to_mobile, r.reason, r.locale, r.body, r.image_ids,
              r.status, r.ai_model, r.approved_at, ap.name AS approved_by, r.sent_via, r.sent_at, r.created_at, r.updated_at, au.name AS author`;

const recipient = z.object({
  to_name: z.string().trim().min(2).max(160), to_specialty: z.string().trim().max(120).nullable().optional(),
  to_clinic: z.string().trim().max(160).nullable().optional(), to_email: z.string().trim().email().max(200).nullable().optional(),
  to_mobile: z.string().trim().regex(/^\+?[0-9 ]{7,20}$/).nullable().optional(),
});

async function loadLetter(db: Db, ctx: ClinicCtx, id: string) {
  const r = (await db.query(`SELECT ${COLS} FROM referral_letters r JOIN users au ON au.id = r.author_id LEFT JOIN users ap ON ap.id = r.approved_by WHERE r.id = $1`, [id])).rows[0];
  if (!r) throw notFound('Letter not found');
  await visiblePatient(db, ctx, r.patient_id);
  return r;
}

/** The images a letter may attach: the patient's own, still in the file. */
async function checkImages(db: Db, patientId: string, ids: string[]) {
  if (!ids.length) return [];
  const rows = (await db.query(`SELECT id, kind, taken_at FROM images WHERE id = ANY($1) AND patient_id = $2 AND deleted_at IS NULL AND preview_key IS NOT NULL`, [ids, patientId])).rows;
  if (rows.length !== new Set(ids).size) throw badRequest('bad_images', 'Attach only this patient\'s images');
  return rows;
}

/** Letterhead, letter and attachments: for the print page and the colleague's link. */
async function letterDocument(db: Db, id: string) {
  const r = (await db.query(
    `SELECT r.*, t.name AS clinic, b.name AS branch, b.city, b.address, b.phone, u.name AS dentist, dp.specialty, dp.license_number,
            p.first_name, p.last_name, p.record_no, p.birth_date, p.sex
       FROM referral_letters r JOIN tenants t ON t.id = r.tenant_id JOIN branches b ON b.id = r.branch_id JOIN users u ON u.id = r.author_id
       LEFT JOIN dentist_profiles dp ON dp.user_id = r.author_id JOIN patients p ON p.id = r.patient_id WHERE r.id = $1`, [id])).rows[0];
  const images = r.image_ids.length ? (await db.query(
    `SELECT id, kind, taken_at, teeth, width, height FROM images WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY taken_at`, [r.image_ids])).rows : [];
  const age = r.birth_date ? Math.floor((Date.now() - new Date(r.birth_date).getTime()) / (365.25 * 86_400_000)) : null;
  return {
    kind: 'referral' as const, id: r.id, status: r.status, locale: r.locale, issued_at: r.approved_at ?? r.created_at,
    clinic: r.clinic, branch: { name: r.branch, city: r.city, address: r.address, phone: r.phone },
    dentist: { name: r.dentist, specialty: r.specialty, license_number: r.license_number },
    patient: { name: `${r.first_name} ${r.last_name}`, record_no: r.record_no, age, sex: r.sex },
    to: { name: r.to_name, specialty: r.to_specialty, clinic: r.to_clinic },
    reason: r.reason, body: r.body,
    images: images.map((i) => ({ id: i.id, kind: i.kind, taken_at: i.taken_at, teeth: i.teeth, width: i.width, height: i.height,
      preview: fileUrl(i.id, 'preview'), original: fileUrl(i.id, 'original') })),
  };
}

export async function referralRoutes(app: FastifyInstance) {
  app.get('/patients/:id/referrals', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(`SELECT ${COLS} FROM referral_letters r JOIN users au ON au.id = r.author_id LEFT JOIN users ap ON ap.id = r.approved_by
                             WHERE r.patient_id = $1 ORDER BY r.created_at DESC`, [id])).rows;
  }));

  // FR-REFL-01: draft from the record in one click.
  app.post('/patients/:id/referrals', clinic(M, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = recipient.extend({
      reason: z.string().trim().min(3).max(1000), locale: z.enum(['ar', 'en']).default('ar'), image_ids: z.array(z.string().uuid()).max(12).default([]),
    }).parse(req.body);
    const imgs = await checkImages(db, id, b.image_ids);
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable();
    const author = (await db.query('SELECT name FROM users WHERE id = $1', [ctx.userId])).rows[0].name;
    const to = [b.to_name, b.to_specialty, b.to_clinic].filter(Boolean).join(', ');
    const r = await ai.draftReferral({
      context: await patientContext(db, id), reason: b.reason, to, author, locale: b.locale,
      images: imgs.map((i) => `${i.kind} ${new Date(i.taken_at).toISOString().slice(0, 10)}`),
    });
    const row = (await db.query(
      `INSERT INTO referral_letters (tenant_id, patient_id, branch_id, author_id, to_name, to_specialty, to_clinic, to_email, to_mobile, reason, locale, body, image_ids, ai_model)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [ctx.tenantId, id, ctx.branchId, ctx.userId, b.to_name, b.to_specialty ?? null, b.to_clinic ?? null, b.to_email ?? null, b.to_mobile ?? null, b.reason, b.locale, r.body.slice(0, 20000), b.image_ids, r.model])).rows[0];
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'referral', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: row.id });
    reply.status(201);
    return loadLetter(db, ctx, row.id);
  }));

  app.get('/referrals/:id', clinic(M, async (db, ctx, req) => loadLetter(db, ctx, (req.params as { id: string }).id)));
  app.get('/referrals/:id/document', clinic(M, async (db, ctx, req) => {
    const r = await loadLetter(db, ctx, (req.params as { id: string }).id);
    return letterDocument(db, r.id);
  }));

  // FR-REFL-02: edit while a draft. Editing an approved letter takes it back to draft.
  app.patch('/referrals/:id', clinic(M, async (db, ctx, req) => {
    const r = await loadLetter(db, ctx, (req.params as { id: string }).id);
    if (r.status === 'sent') throw conflict('letter_sent', 'A sent letter cannot be changed; write a new one');
    const b = recipient.partial().extend({ body: z.string().min(10).max(20000).optional(), image_ids: z.array(z.string().uuid()).max(12).optional() }).parse(req.body);
    if (b.image_ids) await checkImages(db, r.patient_id, b.image_ids);
    const next = { ...r, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
    await db.query(
      `UPDATE referral_letters SET to_name = $2, to_specialty = $3, to_clinic = $4, to_email = $5, to_mobile = $6, body = $7, image_ids = $8,
              status = 'draft', approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = $1`,
      [r.id, next.to_name, next.to_specialty, next.to_clinic, next.to_email, next.to_mobile, next.body, next.image_ids]);
    return loadLetter(db, ctx, r.id);
  }));

  app.post('/referrals/:id/approve', clinic(M, async (db, ctx, req) => {
    const r = await loadLetter(db, ctx, (req.params as { id: string }).id);
    if (r.status !== 'draft') throw conflict('letter_not_draft', 'Only a draft can be approved');
    await db.query(`UPDATE referral_letters SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`, [r.id, ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'referral.approve', entity: 'patient', entityId: r.patient_id,
      after: { letter: r.id, to: r.to_name, images: r.image_ids.length } });
    return loadLetter(db, ctx, r.id);
  }));

  // Send by e-mail or WhatsApp: a private link to the letter and its images.
  app.post('/referrals/:id/send', clinic(M, async (db, ctx, req) => {
    const r = await loadLetter(db, ctx, (req.params as { id: string }).id);
    if (r.status === 'draft') throw conflict('letter_not_approved', 'Approve the letter before sending it');
    const b = z.object({ via: z.array(z.enum(['email', 'whatsapp'])).min(1) }).parse(req.body);
    if (b.via.includes('email') && !r.to_email) throw badRequest('no_email', 'Add the colleague\'s e-mail first');
    if (b.via.includes('whatsapp') && !r.to_mobile) throw badRequest('no_mobile', 'Add the colleague\'s mobile number first');
    let token = (await db.query('SELECT share_token FROM referral_letters WHERE id = $1', [r.id])).rows[0].share_token as string | null;
    token ??= randomBytes(24).toString('base64url');
    const t = (await db.query('SELECT name FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const payload = { locale: r.locale, to: r.to_name, dentist: r.author, clinic: t.name, link: `${config.publicWebUrl}/l/${token}` };
    for (const via of b.via) {
      await enqueue(db, { tenantId: ctx.tenantId, channel: via, template: 'referral_letter', recipient: via === 'email' ? r.to_email : r.to_mobile.replace(/\s/g, ''), payload, patientId: r.patient_id });
    }
    await db.query(`UPDATE referral_letters SET status = 'sent', share_token = $2, sent_via = (SELECT array_agg(DISTINCT v) FROM unnest(sent_via || $3::text[]) v),
                      sent_at = now(), updated_at = now() WHERE id = $1`, [r.id, token, b.via]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'referral.send', entity: 'patient', entityId: r.patient_id,
      after: { letter: r.id, via: b.via } });
    return loadLetter(db, ctx, r.id);
  }));
}

/** The colleague's view, from the link in the message. Valid for 90 days after sending. */
export async function publicLetterRoutes(app: FastifyInstance) {
  app.get('/letters/:token', async (req) => {
    const { token } = req.params as { token: string };
    return withPlatform(async (db) => {
      const r = (await db.query(`SELECT id FROM referral_letters WHERE share_token = $1 AND status = 'sent' AND sent_at > now() - make_interval(days => $2)`, [token, LINK_DAYS])).rows[0];
      if (!r) throw notFound('This link is not valid any more');
      const doc = await letterDocument(db, r.id);
      // The colleague sees the patient's name and age, not the file number.
      return { ...doc, patient: { ...doc.patient, record_no: null } };
    });
  });
}
