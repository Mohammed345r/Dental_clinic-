/** Patient wallet, LOY-WALLET (FR-WAL-01..06): one per patient per clinic, never below zero. */
import type { Db } from '../db/pool.js';
import { badRequest } from '../lib/errors.js';

export type WalletKind = 'payment' | 'overpayment' | 'refund' | 'loyalty' | 'referral' | 'adjustment' | 'transfer';
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Lock the patient row so two cashiers cannot spend the same balance. */
export async function lockWallet(db: Db, patientId: string) {
  await db.query('SELECT 1 FROM patients WHERE id = $1 FOR UPDATE', [patientId]);
}

/** Posted balance, and what is held by refunds waiting for the owner. */
export async function walletBalance(db: Db, patientId: string) {
  const r = (await db.query(
    `SELECT coalesce(sum(amount) FILTER (WHERE status = 'posted'), 0) AS posted,
            coalesce(-sum(amount) FILTER (WHERE status = 'pending'), 0) AS held
       FROM wallet_movements WHERE patient_id = $1`, [patientId])).rows[0];
  const posted = r2(Number(r.posted)), held = r2(Number(r.held));
  return { balance: posted, held, available: r2(posted - held) };
}

export async function walletMove(db: Db, m: {
  tenantId: string; patientId: string; kind: WalletKind; amount: number; userId: string;
  receiptId?: string; note?: string; status?: 'posted' | 'pending'; refundMethod?: string;
}) {
  const amount = r2(m.amount);
  if (amount < 0) {
    const { available } = await walletBalance(db, m.patientId);
    if (available + amount < -0.001) throw badRequest('wallet_insufficient', `The wallet has ${available} available`, { available });
  }
  return (await db.query(
    `INSERT INTO wallet_movements (tenant_id, patient_id, kind, amount, status, receipt_id, refund_method, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [m.tenantId, m.patientId, m.kind, amount, m.status ?? 'posted', m.receiptId ?? null, m.refundMethod ?? null, m.note ?? null, m.userId])).rows[0];
}
