/**
 * E-invoicing and local payments — RCM-EINV (FR-EINV-01..04): the clinic's tax details, the queue of
 * authority documents (with fix-and-resend), and card payment links sent to the patient.
 */
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { rateLimit } from '../lib/rate-limit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { etaSellerIssues, methodsFor, zatcaSellerIssues } from '../domain/einvoice.js';
import { authorityOf, maskTax, rebuildDocument, submitDocument, type TaxSettings } from '../services/einvoice.js';
import { afterPayment } from '../services/loyalty.js';
import { nextNumber } from '../services/numbering.js';
import { enqueue } from '../services/outbox.js';
import { paymentProviderFor } from '../services/payments.js';
import { visiblePatient } from '../services/patients.js';

const M = 'RCM-EINV';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const keep = '••••';

const zatcaSeller = z.object({
  name: z.string().min(2).max(200), vat_number: z.string().max(20), cr_number: z.string().max(20).optional(),
  address: z.object({ street: z.string().max(120), building: z.string().max(10), district: z.string().max(120), city: z.string().max(120), postal: z.string().max(10), country: z.literal('SA').default('SA') }),
});
const etaSeller = z.object({
  rin: z.string().max(20), name: z.string().min(2).max(200), branch_code: z.string().max(20), activity_code: z.string().max(10), device_serial: z.string().max(60),
  address: z.object({ governate: z.string().max(120), city: z.string().max(120), street: z.string().max(200), building: z.string().max(20) }),
});
const taxBody = z.object({
  einvoice_enabled: z.boolean(),
  vat_rate: z.number().min(0).max(30).nullable().optional(),
  zatca: z.object({ seller: zatcaSeller.optional(), csid: z.string().max(4000).optional(), secret: z.string().max(400).optional(), env: z.enum(['simulation', 'core']).optional() }).optional(),
  eta: z.object({ seller: etaSeller.optional(), client_id: z.string().max(200).optional(), client_secret: z.string().max(400).optional(), env: z.enum(['preprod', 'prod']).optional() }).optional(),
});

export async function einvoiceRoutes(app: FastifyInstance) {
  // ── The clinic's tax identity and authority credentials (owner only; secrets never come back)
  app.get('/settings/tax', clinic({ module: M }, async (db, ctx) => {
    const t = (await db.query('SELECT country, currency, tax, einvoice_enabled FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const tax: TaxSettings = t.tax ?? {};
    const authority = authorityOf(t.country);
    return {
      country: t.country, currency: t.currency, authority, einvoice_enabled: t.einvoice_enabled, ...maskTax(tax),
      issues: authority === 'ZATCA' ? zatcaSellerIssues(tax.zatca?.seller) : authority === 'ETA' ? etaSellerIssues(tax.eta?.seller) : [],
      live: authority === 'ZATCA' ? Boolean(tax.zatca?.csid && tax.zatca.secret) : authority === 'ETA' ? Boolean(tax.eta?.client_id && tax.eta.client_secret) : false,
      methods: methodsFor(t.country),
    };
  }));

  app.put('/settings/tax', clinic({ module: M, ownerOnly: true }, async (db, ctx, req) => {
    const b = taxBody.parse(req.body);
    const t = (await db.query('SELECT country, tax, einvoice_enabled FROM tenants WHERE id = $1 FOR UPDATE', [ctx.tenantId])).rows[0];
    if (b.einvoice_enabled && !authorityOf(t.country)) throw badRequest('einvoice_not_available', 'E-invoicing is for clinics in Saudi Arabia and Egypt');
    const old: TaxSettings = t.tax ?? {};
    // A secret sent back as the mask (or left out) keeps the stored one.
    const secret = (v: string | undefined, prev: string | undefined) => (v === undefined || v === keep ? prev : v || undefined);
    const tax: TaxSettings = {
      vat_rate: b.vat_rate ?? undefined,
      zatca: b.zatca ? { ...old.zatca, ...b.zatca, secret: secret(b.zatca.secret, old.zatca?.secret), private_key: old.zatca?.private_key } : old.zatca,
      eta: b.eta ? { ...old.eta, ...b.eta, client_secret: secret(b.eta.client_secret, old.eta?.client_secret) } : old.eta,
    };
    await db.query('UPDATE tenants SET tax = $2, einvoice_enabled = $3 WHERE id = $1', [ctx.tenantId, JSON.stringify(tax), b.einvoice_enabled]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.tax', entity: 'tenant', entityId: ctx.tenantId,
      before: { einvoice_enabled: t.einvoice_enabled, ...maskTax(old) }, after: { einvoice_enabled: b.einvoice_enabled, ...maskTax(tax) } });
    return { ok: true };
  }));

  // ── The authority documents: status, what went wrong, and the fix-and-resend queue (FR-EINV-03)
  app.get('/einvoices', clinic({ module: M }, async (db, _ctx, req) => {
    const q = z.object({ status: z.enum(['pending', 'cleared', 'reported', 'accepted', 'rejected', 'problems']).optional() }).parse(req.query);
    const rows = (await db.query(
      `SELECT d.id, d.invoice_id, d.authority, d.mode, d.status, d.icv, d.uuid, d.errors, d.warnings, d.attempts, d.submitted_at, d.done_at, d.created_at,
              i.number, i.kind, i.total, i.vat, p.id AS patient_id, p.first_name, p.last_name
         FROM einvoice_documents d JOIN invoices i ON i.id = d.invoice_id JOIN patients p ON p.id = i.patient_id
        WHERE ($1::text IS NULL OR d.status = $1 OR ($1 = 'problems' AND d.status IN ('rejected', 'pending')))
        ORDER BY d.icv DESC LIMIT 200`, [q.status ?? null])).rows;
    const counts = (await db.query('SELECT status, count(*)::int AS n FROM einvoice_documents GROUP BY status')).rows;
    return { items: rows.map((r) => ({ ...r, total: Number(r.total), vat: Number(r.vat) })), counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
  }));

  app.get('/einvoices/:id/document', clinic({ module: M }, async (db, _ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const d = (await db.query('SELECT d.authority, d.document, i.number FROM einvoice_documents d JOIN invoices i ON i.id = d.invoice_id WHERE d.id = $1', [id])).rows[0];
    if (!d) throw notFound('Document not found');
    reply.header('content-type', d.authority === 'ZATCA' ? 'application/xml' : 'application/json');
    reply.header('content-disposition', `attachment; filename="${d.number}.${d.authority === 'ZATCA' ? 'xml' : 'json'}"`);
    return d.document;
  }));

  app.post('/einvoices/:id/resubmit', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const row = await rebuildDocument(db, ctx.tenantId, id);
    if (!row) throw notFound('Document not found');
    if ('unchanged' in row) {
      // A pending document (say the network was down) is simply tried again now.
      if (row.status === 'pending') db.afterCommit?.(() => { void submitDocument(ctx.tenantId, id).catch(() => undefined); });
      return row;
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'einvoice.resubmit', entity: 'einvoice_document', entityId: id, after: { status: row.status, icv: row.icv } });
    return row;
  }));

  // ── FR-EINV-04: a card payment link, sent to the patient by WhatsApp or SMS
  app.post('/patients/:id/payment-links', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ amount: z.number().positive().max(1_000_000), note: z.string().max(200).optional(), send: z.enum(['whatsapp', 'sms']).optional() }).parse(req.body);
    const p = await visiblePatient(db, ctx, id);
    const t = (await db.query('SELECT name, currency FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const token = randomBytes(24).toString('base64url');
    const row = (await db.query(
      `INSERT INTO payment_links (tenant_id, token_hash, patient_id, branch_id, amount, note, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '7 days') RETURNING id, amount, status, expires_at, created_at`,
      [ctx.tenantId, sha(token), id, ctx.branchId, b.amount, b.note ?? null, ctx.userId])).rows[0];
    if (b.send) {
      if (!p.mobile) throw badRequest('no_mobile', 'The patient has no mobile number');
      await enqueue(db, { tenantId: ctx.tenantId, channel: b.send, template: 'payment_link', recipient: p.mobile, patientId: id,
        payload: { locale: p.locale, name: p.first_name, clinic: t.name, amount: `${b.amount} ${t.currency}`, token } });
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payment_link.create', entity: 'payment_link', entityId: row.id, after: { amount: b.amount, sent: b.send ?? null } });
    reply.status(201);
    return { ...row, amount: Number(row.amount), url: `${config.publicWebUrl}/pay/${token}` };
  }));

  app.get('/patients/:id/payment-links', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    await db.query(`UPDATE payment_links SET status = 'expired' WHERE patient_id = $1 AND status = 'open' AND expires_at < now()`, [id]);
    return (await db.query(
      `SELECT l.id, l.amount, l.note, l.status, l.expires_at, l.paid_at, l.created_at, u.name AS created_by, r.number AS receipt_number
         FROM payment_links l JOIN users u ON u.id = l.created_by LEFT JOIN receipts r ON r.id = l.receipt_id
        WHERE l.patient_id = $1 ORDER BY l.created_at DESC`, [id])).rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  }));

  app.post('/payment-links/:linkId/cancel', clinic({ module: M }, async (db, ctx, req) => {
    const { linkId } = req.params as { linkId: string };
    const l = (await db.query(`UPDATE payment_links SET status = 'cancelled' WHERE id = $1 AND status = 'open' RETURNING id, patient_id`, [linkId])).rows[0];
    if (!l) throw conflict('link_not_open', 'This link is already paid, cancelled or expired');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payment_link.cancel', entity: 'payment_link', entityId: linkId });
    return { ok: true };
  }));
}

/** The patient's side of a payment link: no sign-in, the token is the key. */
export async function publicPayRoutes(app: FastifyInstance) {
  const find = (token: string) => withPlatform(async (db) => (await db.query('SELECT id, tenant_id FROM payment_links WHERE token_hash = $1', [sha(token)])).rows[0]);
  const view = async (db: Parameters<Parameters<typeof withTenant>[1]>[0], id: string) => (await db.query(
    `SELECT l.id, l.amount, l.note, l.status, l.expires_at, l.paid_at, p.first_name, p.mobile, t.name AS clinic, t.currency, t.country, r.number AS receipt_number
       FROM payment_links l JOIN patients p ON p.id = l.patient_id JOIN tenants t ON t.id = l.tenant_id LEFT JOIN receipts r ON r.id = l.receipt_id
      WHERE l.id = $1`, [id])).rows[0];

  app.get('/pay/:token', async (req) => {
    const { token } = req.params as { token: string };
    const l = await find(token);
    if (!l) throw notFound('This payment link is not valid');
    return withTenant(l.tenant_id, async (db) => {
      const v = await view(db, l.id);
      const status = v.status === 'open' && new Date(v.expires_at) < new Date() ? 'expired' : v.status;
      return { amount: Number(v.amount), note: v.note, status, clinic: v.clinic, currency: v.currency, first_name: v.first_name,
        receipt_number: v.receipt_number, paid_at: v.paid_at, gateway: paymentProviderFor(v.country).name, live: paymentProviderFor(v.country).live };
    });
  });

  app.post('/pay/:token', async (req) => {
    const { token } = req.params as { token: string };
    const b = z.object({ card_token: z.string().min(1).max(500), return_url: z.string().url().optional() }).parse(req.body);
    rateLimit(`pay:${sha(token)}`, 10, 60 * 60_000);
    const l = await find(token);
    if (!l) throw notFound('This payment link is not valid');
    return withTenant(l.tenant_id, async (db) => {
      const link = (await db.query(`SELECT l.*, t.country, t.currency, t.name AS clinic, p.first_name, p.last_name, p.mobile
                                      FROM payment_links l JOIN tenants t ON t.id = l.tenant_id JOIN patients p ON p.id = l.patient_id
                                     WHERE l.id = $1 FOR UPDATE OF l`, [l.id])).rows[0];
      if (link.status !== 'open') throw conflict('link_not_open', 'This link is already paid or no longer valid', { status: link.status });
      if (new Date(link.expires_at) < new Date()) {
        await db.query(`UPDATE payment_links SET status = 'expired' WHERE id = $1`, [l.id]);
        throw conflict('link_not_open', 'This link has expired', { status: 'expired' });
      }
      const amount = Number(link.amount);
      const charge = await paymentProviderFor(link.country).charge({
        amount, currency: link.currency, token: b.card_token, description: `${link.clinic} — payment`, reference: link.id, returnUrl: b.return_url,
        customer: { name: `${link.first_name} ${link.last_name}`, mobile: link.mobile ?? undefined },
      });
      if (!charge.ok) {
        if (charge.message === 'action_required') return { status: 'action_required', action_url: charge.action_url };
        throw badRequest('payment_failed', charge.message ?? 'Payment failed');
      }
      // The receipt is the clinic's, taken by whoever sent the link; it belongs to no cash drawer.
      const number = await nextNumber(db, l.tenant_id, 'receipt');
      const rid = (await db.query(
        'INSERT INTO receipts (tenant_id, number, patient_id, branch_id, shift_id, total, received_by) VALUES ($1,$2,$3,$4,NULL,$5,$6) RETURNING id',
        [l.tenant_id, number, link.patient_id, link.branch_id, amount, link.created_by])).rows[0].id;
      await db.query(`INSERT INTO payments (tenant_id, receipt_id, method, amount, reference) VALUES ($1,$2,'card_link',$3,$4)`, [l.tenant_id, rid, amount, charge.reference ?? null]);
      await db.query(`UPDATE payment_links SET status = 'paid', paid_at = now(), receipt_id = $2, provider_ref = $3 WHERE id = $1`, [l.id, rid, charge.reference ?? null]);
      await afterPayment(db, { tenantId: l.tenant_id, patientId: link.patient_id, amount, receiptId: rid, userId: link.created_by });
      await audit(db, { tenantId: l.tenant_id, actorKind: 'patient', actorId: link.patient_id, action: 'payment_link.paid', entity: 'receipt', entityId: rid, after: { number, amount, reference: charge.reference } });
      return { status: 'paid', receipt_number: number, amount };
    });
  });
}
