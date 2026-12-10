/** Patient wallet — LOY-WALLET (FR-WAL-01..06). Paying with it and overpayments are in billing.ts. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { visiblePatient } from '../services/patients.js';
import { lockWallet, walletBalance, walletMove } from '../services/wallet.js';

const M = 'LOY-WALLET';

export async function walletRoutes(app: FastifyInstance) {
  app.get('/patients/:id/wallet', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const movements = (await db.query(
      `SELECT w.id, w.kind, w.amount, w.status, w.refund_method, w.note, w.created_at, w.decided_at,
              u.name AS created_by_name, d.name AS decided_by_name, r.number AS receipt_no
         FROM wallet_movements w JOIN users u ON u.id = w.created_by LEFT JOIN users d ON d.id = w.decided_by
         LEFT JOIN receipts r ON r.id = w.receipt_id
        WHERE w.patient_id = $1 ORDER BY w.created_at DESC LIMIT 200`, [id])).rows;
    return { ...(await walletBalance(db, id)), movements: movements.map((m) => ({ ...m, amount: Number(m.amount) })) };
  }));

  // A refund out of the wallet needs the Clinic Owner's approval (FR-WAL-05). The owner's own request is approved at once.
  app.post('/patients/:id/wallet/refunds', clinic({ module: M }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({ amount: z.number().positive(), method: z.enum(['cash', 'card', 'bank_transfer']), note: z.string().trim().min(3).max(300) }).parse(req.body);
    await lockWallet(db, id);
    const m = await walletMove(db, { tenantId: ctx.tenantId, patientId: id, kind: 'refund', amount: -b.amount, refundMethod: b.method, note: b.note, status: 'pending', userId: ctx.userId });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'wallet.refund_request', entity: 'patient', entityId: id, after: m, reason: b.note });
    reply.status(201);
    if (ctx.isOwner) return decideRefund(db, ctx, m.id, true);
    return { ...m, amount: Number(m.amount) };
  }));

  app.get('/wallet/refunds', clinic({ ownerOnly: true }, async (db) => (await db.query(
    `SELECT w.id, w.patient_id, w.amount, w.refund_method, w.note, w.created_at, u.name AS created_by_name,
            p.first_name || ' ' || p.last_name AS patient_name, p.record_no
       FROM wallet_movements w JOIN users u ON u.id = w.created_by JOIN patients p ON p.id = w.patient_id
      WHERE w.kind = 'refund' AND w.status = 'pending' ORDER BY w.created_at`)).rows.map((m) => ({ ...m, amount: Number(m.amount) }))));

  app.post('/wallet/refunds/:mid/decide', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const { mid } = req.params as { mid: string };
    const b = z.object({ approve: z.boolean(), note: z.string().max(300).optional() }).parse(req.body);
    return decideRefund(db, ctx, mid, b.approve, b.note);
  }));

  // Owner-only correction, up or down, with a reason (kind 'adjustment').
  app.post('/patients/:id/wallet/adjustments', clinic({ ownerOnly: true }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    if (!ctx.ent.modules.has(M)) throw badRequest('wallet_not_available', 'The patient wallet is not in your package');
    const b = z.object({ amount: z.number().refine((n) => n !== 0), note: z.string().trim().min(3).max(300) }).parse(req.body);
    await lockWallet(db, id);
    const m = await walletMove(db, { tenantId: ctx.tenantId, patientId: id, kind: 'adjustment', amount: b.amount, note: b.note, userId: ctx.userId });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'wallet.adjust', entity: 'patient', entityId: id, after: m, reason: b.note });
    reply.status(201);
    return { ...m, amount: Number(m.amount), wallet: await walletBalance(db, id) };
  }));
}

async function decideRefund(db: Db, ctx: ClinicCtx, mid: string, approve: boolean, note?: string) {
  const m = (await db.query(`SELECT * FROM wallet_movements WHERE id = $1 AND kind = 'refund' FOR UPDATE`, [mid])).rows[0];
  if (!m) throw notFound('Refund not found');
  if (m.status !== 'pending') throw conflict('already_decided', 'This refund was already decided');
  let shift: string | null = null;
  if (approve && m.refund_method === 'cash') {
    // Cash leaves the approving owner's drawer, so the shift count stays right.
    shift = (await db.query('SELECT id FROM cash_shifts WHERE branch_id = $1 AND opened_by = $2 AND closed_at IS NULL', [ctx.branchId, ctx.userId])).rows[0]?.id ?? null;
    if (!shift) throw conflict('no_open_shift', 'Open your cash shift before paying a cash refund');
  }
  const row = (await db.query(
    `UPDATE wallet_movements SET status = $2, decided_by = $3, decided_at = now(), shift_id = $4, note = CASE WHEN $5::text IS NULL THEN note ELSE note || ' — ' || $5 END
      WHERE id = $1 RETURNING *`, [mid, approve ? 'posted' : 'rejected', ctx.userId, shift, note ?? null])).rows[0];
  await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: approve ? 'wallet.refund_approve' : 'wallet.refund_reject', entity: 'patient', entityId: m.patient_id, before: m, after: row });
  return { ...row, amount: Number(row.amount), wallet: await walletBalance(db, m.patient_id) };
}
