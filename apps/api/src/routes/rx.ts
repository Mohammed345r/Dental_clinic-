/** E-prescribing & e-consent — CLN-RX (FR-RX-01..08). */
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { checkDrug, isBlocking, type Drug, type MedicalItem } from '../domain/rx-rules.js';
import { ageYears, visiblePatient } from '../services/patients.js';
import { config } from '../config.js';
import { enqueue } from '../services/outbox.js';
import { consentFingerprint, maskedName, newVerifyCode, normalizeCode, rxFingerprint } from '../services/documents.js';

const M = 'CLN-RX';

async function drug(db: Db, id: string): Promise<Drug & Record<string, unknown>> {
  const d = (await db.query('SELECT * FROM drugs WHERE id = $1', [id])).rows[0];
  if (!d) throw badRequest('invalid_drug', 'Drug not found');
  return d;
}

/** Runs the safety checks against the whole shared file: clinic-recorded and patient-reported (FR-MED-07). */
async function runChecks(db: Db, patientId: string, d: Drug, prescriptionId: string | null) {
  const p = (await db.query('SELECT birth_date FROM patients WHERE id = $1', [patientId])).rows[0];
  const file = (await db.query(
    `SELECT kind, term, label, source, recorded_at FROM medical_items WHERE patient_id = $1 AND is_active`, [patientId])).rows as MedicalItem[];
  const onRx = prescriptionId ? (await db.query(
    `SELECT d.* FROM prescription_items i JOIN drugs d ON d.id = i.drug_id WHERE i.prescription_id = $1`, [prescriptionId])).rows as Drug[] : [];
  return checkDrug(d, file, { ageYears: ageYears(p.birth_date) }, onRx);
}

export async function rxView(db: Db, id: string) {
  const rx = (await db.query(
    `SELECT r.*, u.name AS dentist_name FROM prescriptions r JOIN users u ON u.id = r.dentist_id WHERE r.id = $1`, [id])).rows[0];
  if (!rx) throw notFound('Prescription not found');
  const items = (await db.query(
    `SELECT i.*, d.name_en, d.name_ar, d.form, d.strength FROM prescription_items i JOIN drugs d ON d.id = i.drug_id
      WHERE i.prescription_id = $1 ORDER BY d.name_en`, [id])).rows;
  return { ...rx, items };
}

async function editableRx(db: Db, ctx: ClinicCtx, id: string) {
  const rx = await rxView(db, id);
  await visiblePatient(db, ctx, rx.patient_id);
  if (rx.status !== 'draft') throw conflict('rx_signed', 'A signed prescription cannot be changed');
  return rx;
}

const itemBody = z.object({
  drug_id: z.string(),
  dose: z.string().min(1).max(60),
  frequency: z.string().min(1).max(60),
  duration_days: z.number().int().min(1).max(365),
  instructions: z.string().max(500).optional(),
  override_reason: z.string().min(5).max(500).optional(),
});

export async function rxRoutes(app: FastifyInstance) {
  app.get('/drugs', clinic({ module: M }, async (db, _ctx, req) => {
    const { q } = z.object({ q: z.string().max(60).default('') }).parse(req.query);
    return (await db.query(
      `SELECT id, generic, name_en, name_ar, form, strength, classes FROM drugs
        WHERE $1 = '' OR name_en ILIKE '%' || $1 || '%' OR name_ar LIKE '%' || $1 || '%' OR generic ILIKE '%' || $1 || '%'
        ORDER BY name_en LIMIT 30`, [q])).rows;
  }));

  app.get('/patients/:id/prescriptions', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const ids = (await db.query(`SELECT id FROM prescriptions WHERE patient_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 50`, [id])).rows;
    return Promise.all(ids.map((r) => rxView(db, r.id)));
  }));

  app.post('/patients/:id/prescriptions', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const { appointment_id } = z.object({ appointment_id: z.string().uuid().optional() }).parse(req.body ?? {});
    const rx = (await db.query(
      'INSERT INTO prescriptions (tenant_id, patient_id, branch_id, dentist_id, appointment_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [ctx.tenantId, id, ctx.branchId, ctx.userId, appointment_id ?? null])).rows[0];
    reply.status(201);
    return rxView(db, rx.id);
  }));

  // Preview: the alert appears as soon as a drug is picked (FR-RX-03).
  app.post('/prescriptions/:rxId/check', clinic({ module: M }, async (db, ctx, req) => {
    const { rxId } = req.params as { rxId: string };
    const rx = await editableRx(db, ctx, rxId);
    const { drug_id } = z.object({ drug_id: z.string() }).parse(req.body);
    const alerts = await runChecks(db, rx.patient_id, await drug(db, drug_id), rxId);
    return { alerts, blocking: isBlocking(alerts) };
  }));

  app.post('/prescriptions/:rxId/items', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { rxId } = req.params as { rxId: string };
    const rx = await editableRx(db, ctx, rxId);
    const b = itemBody.parse(req.body);
    const d = await drug(db, b.drug_id);
    const alerts = await runChecks(db, rx.patient_id, d, rxId);
    // FR-RX-04: a documented allergy or a high-severity finding stops the save until the
    // dentist removes the drug or gives an override reason.
    if (isBlocking(alerts) && !b.override_reason) {
      throw new HttpError(409, 'rx_blocked', 'This drug needs an override reason or a safer alternative', { alerts });
    }
    const row = (await db.query(
      `INSERT INTO prescription_items (tenant_id, prescription_id, drug_id, dose, frequency, duration_days, instructions, alerts, override_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [ctx.tenantId, rxId, b.drug_id, b.dose, b.frequency, b.duration_days, b.instructions ?? null, JSON.stringify(alerts),
       alerts.length ? b.override_reason ?? null : null])).rows[0];
    // FR-RX-05: every alert and the dentist's decision is audited.
    if (alerts.length) {
      await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'rx.alert_override', entity: 'prescription', entityId: rxId,
        after: { drug: b.drug_id, alerts: alerts.map((a) => ({ code: a.code, severity: a.severity, reason: a.reason_en, source: a.source })) },
        reason: b.override_reason ?? 'accepted (non-blocking)' });
    }
    reply.status(201);
    return row;
  }));

  app.delete('/prescriptions/:rxId/items/:itemId', clinic({ module: M }, async (db, ctx, req) => {
    const { rxId, itemId } = req.params as { rxId: string; itemId: string };
    await editableRx(db, ctx, rxId);
    const r = await db.query('DELETE FROM prescription_items WHERE id = $1 AND prescription_id = $2 RETURNING drug_id, alerts', [itemId, rxId]);
    if (!r.rowCount) throw notFound('Item not found');
    if ((r.rows[0].alerts as unknown[]).length) {
      await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'rx.alert_removed_drug', entity: 'prescription', entityId: rxId, before: r.rows[0] });
    }
    return { ok: true };
  }));

  // FR-RX-06: signing publishes it to the patient app (My medications).
  app.post('/prescriptions/:rxId/sign', clinic({ module: M }, async (db, ctx, req) => {
    const { rxId } = req.params as { rxId: string };
    const rx = await editableRx(db, ctx, rxId);
    if (rx.dentist_id !== ctx.userId) throw conflict('not_prescriber', 'Only the prescribing dentist can sign');
    if (!rx.items.length) throw badRequest('empty_rx', 'Add at least one drug');
    const signedAt = (await db.query(`UPDATE prescriptions SET status = 'signed', signed_at = date_trunc('milliseconds', now()) WHERE id = $1 RETURNING signed_at`, [rxId])).rows[0].signed_at;
    // FR-RX-06: a code and QR on the printout; the pharmacy checks it on the public verify page.
    const code = newVerifyCode();
    await db.query('UPDATE prescriptions SET verify_code = $2, doc_hash = $3 WHERE id = $1', [rxId, code, rxFingerprint({ ...rx, signed_at: signedAt }, rx.items)]);
    for (const it of rx.items) {
      await db.query(
        `INSERT INTO medical_items (tenant_id, patient_id, kind, term, label, detail, source, verified_by, recorded_by)
         SELECT $1, $2, 'medication', d.generic, d.name_en || ' ' || d.strength, $4, 'clinic', $5, $5 FROM drugs d WHERE d.id = $3`,
        [ctx.tenantId, rx.patient_id, it.drug_id, `${it.dose} · ${it.frequency} · ${it.duration_days}d`, ctx.userId]);
    }
    await db.query(`INSERT INTO outbox (tenant_id, channel, template, recipient, payload) VALUES ($1, 'push', 'rx_signed', $2, $3)`,
      [ctx.tenantId, rx.patient_id, JSON.stringify({ prescription_id: rxId })]);
    const p = (await db.query('SELECT first_name, mobile, locale FROM patients WHERE id = $1', [rx.patient_id])).rows[0];
    if (p?.mobile) {
      await enqueue(db, { tenantId: ctx.tenantId, channel: 'whatsapp', template: 'rx_ready', recipient: p.mobile, patientId: rx.patient_id,
        payload: { first_name: p.first_name, dentist: rx.dentist_name, link: `${config.publicWebUrl}/v/${code}`, locale: p.locale } });
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'rx.sign', entity: 'prescription', entityId: rxId,
      after: { items: rx.items.map((i: { drug_id: string }) => i.drug_id) } });
    return rxView(db, rxId);
  }));

  // Everything the printed prescription shows (FR-RX-06).
  app.get('/prescriptions/:rxId/document', clinic({ module: M }, async (db, ctx, req) => {
    const { rxId } = req.params as { rxId: string };
    const rx = await rxView(db, rxId);
    await visiblePatient(db, ctx, rx.patient_id);
    return { ...(await letterhead(db, rx.patient_id, rx.branch_id, rx.dentist_id)), kind: 'rx', id: rx.id, status: rx.status,
      issued_at: rx.signed_at ?? rx.created_at, verify_code: rx.verify_code, doc_hash: rx.doc_hash, items: rx.items };
  }));

  app.get('/consents/:consentId/document', clinic({ module: M }, async (db, ctx, req) => {
    const { consentId } = req.params as { consentId: string };
    const c = (await db.query(
      `SELECT c.*, t.title_ar, t.title_en, u.name AS created_by_name FROM consents c
         JOIN consent_templates t ON t.id = c.template_id JOIN users u ON u.id = c.created_by WHERE c.id = $1`, [consentId])).rows[0];
    if (!c) throw notFound('Consent not found');
    await visiblePatient(db, ctx, c.patient_id);
    return { ...(await letterhead(db, c.patient_id, ctx.branchId, null)), kind: 'consent', id: c.id, status: c.signed_at ? 'signed' : 'draft',
      issued_at: c.signed_at ?? c.created_at, verify_code: c.verify_code, doc_hash: c.doc_hash, title_ar: c.title_ar, title_en: c.title_en,
      locale: c.locale, body: c.body, signer_name: c.signer_name, signature: c.signature, device: c.device, witness: c.created_by_name };
  }));

  // ── E-consent (FR-RX-07/08)
  app.get('/consent-templates', clinic({ module: M }, async (db) =>
    (await db.query('SELECT * FROM consent_templates WHERE is_active ORDER BY title_en')).rows));

  app.get('/patients/:id/consents', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(
      `SELECT c.id, c.template_id, t.title_ar, t.title_en, c.locale, c.body, c.created_at, c.signed_at, c.signer_name, c.device,
              (c.link_token IS NOT NULL) AS by_link
         FROM consents c JOIN consent_templates t ON t.id = c.template_id
        WHERE c.patient_id = $1 ORDER BY c.created_at DESC LIMIT 50`, [id])).rows;
  }));

  app.post('/patients/:id/consents', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const p = await visiblePatient(db, ctx, id);
    const b = z.object({ template_id: z.string().uuid(), channel: z.enum(['tablet', 'link']) }).parse(req.body);
    const t = (await db.query('SELECT * FROM consent_templates WHERE id = $1 AND is_active', [b.template_id])).rows[0];
    if (!t) throw notFound('Template not found');
    const token = b.channel === 'link' ? randomBytes(24).toString('base64url') : null;
    const row = (await db.query(
      `INSERT INTO consents (tenant_id, patient_id, template_id, locale, body, link_token, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [ctx.tenantId, id, t.id, p.locale, p.locale === 'ar' ? t.body_ar : t.body_en, token, ctx.userId])).rows[0];
    if (token && p.mobile) {
      await db.query(`INSERT INTO outbox (tenant_id, channel, template, recipient, payload) VALUES ($1, 'whatsapp', 'consent_link', $2, $3)`,
        [ctx.tenantId, p.mobile, JSON.stringify({ token, locale: p.locale })]);
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'consent.create', entity: 'consent', entityId: row.id, after: { template: t.id, channel: b.channel } });
    reply.status(201);
    return row;
  }));

  // Signing on the clinic tablet.
  app.post('/consents/:consentId/sign', clinic({ module: M }, async (db, ctx, req) => {
    const { consentId } = req.params as { consentId: string };
    const b = z.object({ signer_name: z.string().min(2), signature: z.string().min(20).max(200_000), device: z.string().max(200).default('clinic tablet') }).parse(req.body);
    const c = (await db.query('SELECT * FROM consents WHERE id = $1', [consentId])).rows[0];
    if (!c) throw notFound('Consent not found');
    await visiblePatient(db, ctx, c.patient_id);
    return signConsent(db, c, b, { actorKind: 'user', actorId: ctx.userId });
  }));
}

async function signConsent(db: Db, c: { id: string; tenant_id: string; patient_id: string; body: string; signed_at: unknown }, b: { signer_name: string; signature: string; device: string },
  actor: { actorKind: 'user' | 'patient'; actorId: string | null }) {
  if (c.signed_at) throw conflict('already_signed', 'This consent is already signed');
  // FR-RX-08: the row keeps signer, time and device; the printout carries a code and the fingerprint of what was signed.
  const row = (await db.query(
    `UPDATE consents SET signed_at = date_trunc('milliseconds', now()), signer_name = $2, signature = $3, device = $4, link_token = NULL, verify_code = $5
      WHERE id = $1 RETURNING id, signed_at, signer_name, device, verify_code`, [c.id, b.signer_name, b.signature, b.device, newVerifyCode()])).rows[0];
  await db.query('UPDATE consents SET doc_hash = $2 WHERE id = $1',
    [c.id, consentFingerprint({ ...c, signer_name: b.signer_name, signature: b.signature, signed_at: row.signed_at })]);
  await audit(db, { tenantId: c.tenant_id, ...actor, action: 'consent.sign', entity: 'consent', entityId: c.id, after: { signer_name: b.signer_name, device: b.device } });
  return row;
}

/** Patient signs on their own phone through the link (no clinic session). */
export async function publicConsentRoutes(app: FastifyInstance) {
  app.get('/consents/:token', async (req) => {
    const { token } = req.params as { token: string };
    return withPlatform(async (db) => {
      const c = (await db.query(
        `SELECT c.id, c.body, c.locale, t.title_ar, t.title_en, tn.name AS clinic FROM consents c
           JOIN consent_templates t ON t.id = c.template_id JOIN tenants tn ON tn.id = c.tenant_id
          WHERE c.link_token = $1 AND c.signed_at IS NULL`, [token])).rows[0];
      if (!c) throw notFound('This link is not valid or was already used');
      return c;
    });
  });
  app.post('/consents/:token/sign', async (req) => {
    const { token } = req.params as { token: string };
    const b = z.object({ signer_name: z.string().min(2), signature: z.string().min(20).max(200_000), device: z.string().max(200).default('patient phone') }).parse(req.body);
    return withPlatform(async (db) => {
      const c = (await db.query('SELECT * FROM consents WHERE link_token = $1', [token])).rows[0];
      if (!c) throw notFound('This link is not valid or was already used');
      return signConsent(db, c, b, { actorKind: 'patient', actorId: c.patient_id });
    });
  });
}

/** Clinic, branch, dentist and patient lines at the top of a printed document. */
async function letterhead(db: Db, patientId: string, branchId: string, dentistId: string | null) {
  const r = (await db.query(
    `SELECT t.name AS clinic, b.name AS branch, b.city, b.address, b.phone,
            p.first_name, p.last_name, p.record_no, p.birth_date, p.sex
       FROM patients p, branches b JOIN tenants t ON t.id = b.tenant_id WHERE p.id = $1 AND b.id = $2`, [patientId, branchId])).rows[0];
  const d = dentistId ? (await db.query(
    `SELECT u.name, dp.specialty, dp.license_number FROM users u LEFT JOIN dentist_profiles dp ON dp.user_id = u.id WHERE u.id = $1`, [dentistId])).rows[0] : null;
  return {
    clinic: r.clinic, branch: { name: r.branch, city: r.city, address: r.address, phone: r.phone },
    dentist: d ? { name: d.name, specialty: d.specialty, license_number: d.license_number } : null,
    patient: { name: `${r.first_name} ${r.last_name}`, record_no: r.record_no, age: ageYears(r.birth_date), sex: r.sex },
    verify_url_base: `${config.publicWebUrl}/v/`,
  };
}

/** Anyone holding the code (a pharmacist, an insurer) can check the document is real and unchanged (FR-RX-06/08). */
export async function verifyRoutes(app: FastifyInstance) {
  app.get('/verify/:code', async (req) => {
    const code = normalizeCode((req.params as { code: string }).code);
    if (!code) throw notFound('No document has this code');
    return withPlatform(async (db) => {
      const rx = (await db.query(
        `SELECT r.id, r.status, r.signed_at, r.doc_hash, r.patient_id, r.dentist_id, t.name AS clinic, b.name AS branch, b.city,
                u.name AS dentist, dp.license_number, p.first_name, p.last_name
           FROM prescriptions r JOIN tenants t ON t.id = r.tenant_id JOIN branches b ON b.id = r.branch_id JOIN users u ON u.id = r.dentist_id
           LEFT JOIN dentist_profiles dp ON dp.user_id = r.dentist_id JOIN patients p ON p.id = r.patient_id
          WHERE r.verify_code = $1`, [code])).rows[0];
      if (rx) {
        const items = (await db.query(
          `SELECT i.drug_id, i.dose, i.frequency, i.duration_days, i.instructions, d.name_en, d.name_ar, d.form, d.strength
             FROM prescription_items i JOIN drugs d ON d.id = i.drug_id WHERE i.prescription_id = $1 ORDER BY d.name_en`, [rx.id])).rows;
        const intact = rx.doc_hash === rxFingerprint(rx, items);
        return {
          kind: 'rx', code, valid: rx.status === 'signed' && intact, status: rx.status, intact,
          clinic: rx.clinic, branch: rx.branch, city: rx.city, dentist: rx.dentist, license_number: rx.license_number,
          patient: maskedName(rx.first_name, rx.last_name), issued_at: rx.signed_at, fingerprint: rx.doc_hash?.slice(0, 16),
          items: items.map(({ drug_id: _d, ...i }) => i),
        };
      }
      const c = (await db.query(
        `SELECT c.id, c.patient_id, c.body, c.signer_name, c.signed_at, c.signature, c.doc_hash, c.device, ct.title_ar, ct.title_en,
                t.name AS clinic, p.first_name, p.last_name
           FROM consents c JOIN consent_templates ct ON ct.id = c.template_id JOIN tenants t ON t.id = c.tenant_id JOIN patients p ON p.id = c.patient_id
          WHERE c.verify_code = $1 AND c.signed_at IS NOT NULL`, [code])).rows[0];
      if (!c) throw notFound('No document has this code');
      const intact = c.doc_hash === consentFingerprint(c);
      // The consent text and signature stay in the clinic; the page only confirms who signed what, and when.
      return {
        kind: 'consent', code, valid: intact, status: 'signed', intact, clinic: c.clinic, title_ar: c.title_ar, title_en: c.title_en,
        patient: maskedName(c.first_name, c.last_name), signer: c.signer_name, issued_at: c.signed_at, device: c.device, fingerprint: c.doc_hash?.slice(0, 16),
      };
    });
  });
}
