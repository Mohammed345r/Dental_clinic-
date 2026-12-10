/** Billing & payments — RCM-BILL (FR-BIL-01..03). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { nextNumber } from '../services/numbering.js';
import { visiblePatient } from '../services/patients.js';
import { lockWallet, walletBalance, walletMove } from '../services/wallet.js';
import { afterPayment } from '../services/loyalty.js';
import { onInvoiceIssued } from '../services/einvoice.js';
import { methodsFor } from '../domain/einvoice.js';

const M = 'RCM-BILL';
const r2 = (n: number) => Math.round(n * 100) / 100;

async function openShift(db: Db, ctx: ClinicCtx) {
  return (await db.query('SELECT * FROM cash_shifts WHERE branch_id = $1 AND opened_by = $2 AND closed_at IS NULL', [ctx.branchId, ctx.userId])).rows[0] ?? null;
}

export async function account(db: Db, patientId: string) {
  const charges = (await db.query(
    `SELECT c.id, c.description, c.tooth, c.amount, c.insurance_share, c.posted_at, c.invoice_id, c.branch_id, pr.name_ar, pr.name_en
       FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id WHERE c.patient_id = $1 ORDER BY c.posted_at`, [patientId])).rows;
  const receipts = (await db.query(
    `SELECT r.id, r.number, r.total, r.received_at, u.name AS received_by,
            json_agg(json_build_object('method', p.method, 'amount', p.amount, 'reference', p.reference)) AS payments
       FROM receipts r JOIN payments p ON p.receipt_id = r.id JOIN users u ON u.id = r.received_by
      WHERE r.patient_id = $1 GROUP BY r.id, u.name ORDER BY r.received_at`, [patientId])).rows;
  // Money a receipt put into the wallet (an overpayment) is not applied to charges.
  const toWallet = Number((await db.query(
    `SELECT coalesce(sum(amount), 0) AS s FROM wallet_movements WHERE patient_id = $1 AND kind = 'overpayment' AND status = 'posted'`, [patientId])).rows[0].s);
  const invoices = (await db.query(
    `SELECT i.id, i.number, i.kind, i.total, i.vat, i.reason, i.original_invoice_id, i.issued_at, e.status AS einvoice_status
       FROM invoices i LEFT JOIN einvoice_documents e ON e.invoice_id = i.id WHERE i.patient_id = $1 ORDER BY i.issued_at`, [patientId])).rows;
  const charged = charges.reduce((s, c) => s + Number(c.amount), 0);
  // What an insurer approved or is still deciding is not the patient's to pay (RCM-RAILS).
  const insurance = charges.reduce((s, c) => s + Number(c.insurance_share), 0);
  const credited = invoices.filter((i) => i.kind === 'credit_note').reduce((s, i) => s + Number(i.total), 0);
  const paid = receipts.reduce((s, r) => s + Number(r.total), 0) - toWallet;
  return {
    charges: charges.map((c) => ({ ...c, amount: Number(c.amount), insurance_share: Number(c.insurance_share) })),
    receipts: receipts.map((r) => ({ ...r, total: Number(r.total) })),
    invoices: invoices.map((i) => ({ ...i, total: Number(i.total), vat: Number(i.vat) })),
    totals: { charged: r2(charged), insurance: r2(insurance), credited: r2(credited), paid: r2(paid), to_wallet: r2(toWallet), balance: r2(charged - insurance - credited - paid) },
  };
}

export async function invoiceView(db: Db, invoiceId: string) {
  const i = (await db.query(
    `SELECT i.*, o.number AS original_number, p.first_name, p.last_name, p.record_no, b.name AS branch, t.name AS clinic, t.currency, t.tax,
            e.status AS einvoice_status, e.authority, e.qr, e.uuid AS einvoice_uuid, e.icv, e.errors AS einvoice_errors
       FROM invoices i JOIN patients p ON p.id = i.patient_id JOIN branches b ON b.id = i.branch_id JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN invoices o ON o.id = i.original_invoice_id LEFT JOIN einvoice_documents e ON e.invoice_id = i.id
      WHERE i.id = $1`, [invoiceId])).rows[0];
  if (!i) return null;
  const lines = i.kind === 'credit_note' ? [] : (await db.query(
    `SELECT c.description, c.tooth, c.amount, pr.name_ar, pr.name_en FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id
      WHERE c.invoice_id = $1 ORDER BY c.posted_at`, [invoiceId])).rows.map((l) => ({ ...l, amount: Number(l.amount) }));
  const seller = i.tax?.zatca?.seller ?? i.tax?.eta?.seller ?? null;
  const { tax: _tax, ...rest } = i;
  return {
    ...rest, total: Number(i.total), subtotal: Number(i.subtotal), vat: Number(i.vat), vat_rate: Number(i.vat_rate), lines,
    seller: seller ? { name: seller.name, vat_number: seller.vat_number ?? seller.rin ?? null } : null,
  };
}

export async function billingRoutes(app: FastifyInstance) {
  app.get('/patients/:id/account', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return account(db, id);
  }));

  // Statement: one chronological ledger with a running balance (FR-BIL-03).
  app.get('/patients/:id/statement', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const p = await visiblePatient(db, ctx, id);
    const a = await account(db, id);
    const lines = [
      ...a.charges.map((c) => ({ at: c.posted_at, kind: 'charge', ref: c.tooth ? `${c.description} · ${c.tooth}` : c.description, debit: c.amount, credit: 0 })),
      ...a.receipts.map((r) => ({ at: r.received_at, kind: 'payment', ref: r.number, debit: 0, credit: r.total })),
      ...a.invoices.filter((i) => i.kind === 'credit_note').map((i) => ({ at: i.issued_at, kind: 'credit_note', ref: i.number, debit: 0, credit: i.total })),
    ].sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime());
    let bal = 0;
    return { patient: { id: p.id, name: `${p.first_name} ${p.last_name}`, record_no: p.record_no },
      lines: lines.map((l) => ({ ...l, balance: (bal = r2(bal + l.debit - l.credit)) })), totals: a.totals };
  }));

  // ── Cash drawer per shift (FR-BIL-03)
  app.get('/shifts/current', clinic({ module: M }, async (db, ctx) => openShift(db, ctx)));

  app.post('/shifts/open', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { opening_float } = z.object({ opening_float: z.number().min(0).default(0) }).parse(req.body);
    if (await openShift(db, ctx)) throw conflict('shift_open', 'You already have an open shift in this branch');
    const row = (await db.query('INSERT INTO cash_shifts (tenant_id, branch_id, opened_by, opening_float) VALUES ($1,$2,$3,$4) RETURNING *',
      [ctx.tenantId, ctx.branchId, ctx.userId, opening_float])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'shift.open', entity: 'cash_shift', entityId: row.id, after: row });
    reply.status(201);
    return row;
  }));

  app.post('/shifts/close', clinic({ module: M }, async (db, ctx, req) => {
    const b = z.object({ counted_cash: z.number().min(0), note: z.string().max(500).optional() }).parse(req.body);
    const s = await openShift(db, ctx);
    if (!s) throw notFound('No open shift');
    const byMethod = (await db.query(
      `SELECT p.method, sum(p.amount)::numeric AS total FROM payments p JOIN receipts r ON r.id = p.receipt_id WHERE r.shift_id = $1 GROUP BY p.method`, [s.id])).rows;
    const cash = Number(byMethod.find((m) => m.method === 'cash')?.total ?? 0);
    // Cash refunds from patient wallets paid out of this drawer (FR-WAL-05).
    const refunds = -Number((await db.query(
      `SELECT coalesce(sum(amount), 0) AS s FROM wallet_movements WHERE shift_id = $1 AND status = 'posted' AND refund_method = 'cash'`, [s.id])).rows[0].s);
    const expected = r2(Number(s.opening_float) + cash - refunds);
    const row = (await db.query(
      `UPDATE cash_shifts SET closed_at = now(), closed_by = $2, expected_cash = $3, counted_cash = $4, note = $5 WHERE id = $1 RETURNING *`,
      [s.id, ctx.userId, expected, b.counted_cash, b.note ?? null])).rows[0];
    const result = { ...row, cash_refunds: r2(refunds), by_method: byMethod.map((m) => ({ method: m.method, total: Number(m.total) })), difference: r2(b.counted_cash - expected) };
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'shift.close', entity: 'cash_shift', entityId: s.id, after: result });
    return result;
  }));

  // ── Collect a payment; several lines = split payment (FR-BIL-02)
  app.post('/patients/:id/receipts', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({
      payments: z.array(z.object({
        method: z.enum(['cash', 'card', 'bank_transfer', 'local_wallet', 'patient_wallet', 'mada', 'apple_pay', 'fawry', 'valu', 'instapay']),
        amount: z.number().positive(), reference: z.string().max(120).optional(),
      })).min(1).max(5),
    }).parse(req.body);
    const wallet = ctx.ent.modules.has('LOY-WALLET');
    // FR-EINV-04: only the ways to pay used in the clinic's country.
    const country = (await db.query('SELECT country FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].country;
    const bad = b.payments.find((p) => p.method !== 'patient_wallet' && !methodsFor(country).includes(p.method));
    if (bad) throw badRequest('method_not_available', 'This way to pay is not used in your country', { method: bad.method });
    const fromWallet = r2(b.payments.filter((p) => p.method === 'patient_wallet').reduce((s, p) => s + p.amount, 0));
    if (fromWallet > 0 && !wallet) throw badRequest('wallet_not_available', 'The patient wallet is not in your package');
    const shift = await openShift(db, ctx);
    if (!shift) throw conflict('no_open_shift', 'Open your cash shift before collecting payments');
    const total = r2(b.payments.reduce((s, p) => s + p.amount, 0));
    if (wallet) await lockWallet(db, id);
    const owed = Math.max(0, (await account(db, id)).totals.balance);
    // The wallet pays what is owed, never more (FR-WAL-04).
    if (fromWallet > owed + 0.001) throw badRequest('wallet_over_due', 'Pay from the wallet only what the patient owes', { owed });
    const number = await nextNumber(db, ctx.tenantId, 'receipt');
    const rid = (await db.query(
      'INSERT INTO receipts (tenant_id, number, patient_id, branch_id, shift_id, total, received_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [ctx.tenantId, number, id, ctx.branchId, shift.id, total, ctx.userId])).rows[0].id;
    for (const p of b.payments) {
      await db.query('INSERT INTO payments (tenant_id, receipt_id, method, amount, reference) VALUES ($1,$2,$3,$4,$5)', [ctx.tenantId, rid, p.method, p.amount, p.reference ?? null]);
    }
    let credited = 0;
    if (wallet) {
      if (fromWallet > 0) await walletMove(db, { tenantId: ctx.tenantId, patientId: id, kind: 'payment', amount: -fromWallet, receiptId: rid, userId: ctx.userId });
      // An overpayment goes to the wallet automatically (FR-WAL-03).
      credited = r2(total - owed);
      if (credited > 0) await walletMove(db, { tenantId: ctx.tenantId, patientId: id, kind: 'overpayment', amount: credited, receiptId: rid, userId: ctx.userId });
      else credited = 0;
    }
    // FR-FAM-04 / FR-RFP-03: points for what was paid (not the part from the wallet), and the referrer's reward.
    await afterPayment(db, { tenantId: ctx.tenantId, patientId: id, amount: r2(total - fromWallet), receiptId: rid, userId: ctx.userId });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payment.receive', entity: 'receipt', entityId: rid, after: { number, total, payments: b.payments, to_wallet: credited } });
    reply.status(201);
    return { id: rid, number, total, to_wallet: credited, balance: (await account(db, id)).totals.balance, wallet: wallet ? await walletBalance(db, id) : null };
  }));

  // ── Invoice the patient's uninvoiced charges (FR-BIL-03)
  app.post('/patients/:id/invoices', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const { charge_ids } = z.object({ charge_ids: z.array(z.string().uuid()).optional() }).parse(req.body ?? {});
    const charges = (await db.query(
      `SELECT id, amount FROM charges WHERE patient_id = $1 AND invoice_id IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) FOR UPDATE`,
      [id, charge_ids ?? null])).rows;
    if (!charges.length) throw badRequest('nothing_to_invoice', 'No uninvoiced charges');
    const total = r2(charges.reduce((s, c) => s + Number(c.amount), 0));
    const number = await nextNumber(db, ctx.tenantId, 'invoice');
    const inv = (await db.query(
      `INSERT INTO invoices (tenant_id, number, patient_id, branch_id, total, subtotal, issued_by) VALUES ($1,$2,$3,$4,$5,$5,$6) RETURNING *`,
      [ctx.tenantId, number, id, ctx.branchId, total, ctx.userId])).rows[0];
    await db.query('UPDATE charges SET invoice_id = $1 WHERE id = ANY($2::uuid[])', [inv.id, charges.map((c) => c.id)]);
    // RCM-EINV: the VAT split, and the ZATCA / ETA document sent once this commits.
    const einvoice = await onInvoiceIssued(db, ctx.tenantId, inv.id);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'invoice.issue', entity: 'invoice', entityId: inv.id, after: { number, total, charges: charges.length } });
    reply.status(201);
    return { ...(await invoiceView(db, inv.id)), einvoice };
  }));

  app.post('/invoices/:invoiceId/credit-note', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { invoiceId } = req.params as { invoiceId: string };
    const b = z.object({ amount: z.number().positive(), reason: z.string().min(3).max(300) }).parse(req.body);
    const inv = (await db.query(`SELECT * FROM invoices WHERE id = $1 AND kind = 'invoice' FOR UPDATE`, [invoiceId])).rows[0];
    if (!inv) throw notFound('Invoice not found');
    await visiblePatient(db, ctx, inv.patient_id);
    const credited = Number((await db.query(`SELECT coalesce(sum(total), 0) AS s FROM invoices WHERE original_invoice_id = $1`, [invoiceId])).rows[0].s);
    if (b.amount > r2(Number(inv.total) - credited)) throw badRequest('credit_too_high', 'The credit is more than what is left on the invoice');
    const number = await nextNumber(db, ctx.tenantId, 'credit_note');
    const cn = (await db.query(
      `INSERT INTO invoices (tenant_id, number, kind, patient_id, branch_id, total, subtotal, reason, original_invoice_id, issued_by)
       VALUES ($1,$2,'credit_note',$3,$4,$5,$5,$6,$7,$8) RETURNING *`,
      [ctx.tenantId, number, inv.patient_id, ctx.branchId, b.amount, b.reason, invoiceId, ctx.userId])).rows[0];
    const einvoice = await onInvoiceIssued(db, ctx.tenantId, cn.id);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'invoice.credit_note', entity: 'invoice', entityId: cn.id, after: { number, amount: b.amount, of: inv.number }, reason: b.reason });
    reply.status(201);
    return { ...(await invoiceView(db, cn.id)), einvoice };
  }));

  // The printable invoice: lines, VAT split, and the authority's QR (FR-EINV-01/02).
  app.get('/invoices/:invoiceId', clinic({ module: M }, async (db, ctx, req) => {
    const { invoiceId } = req.params as { invoiceId: string };
    const v = await invoiceView(db, invoiceId);
    if (!v) throw notFound('Invoice not found');
    await visiblePatient(db, ctx, v.patient_id);
    return v;
  }));
}
