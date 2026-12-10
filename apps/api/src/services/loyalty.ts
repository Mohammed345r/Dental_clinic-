import { randomInt } from 'node:crypto';
/**
 * Loyalty points (FR-FAM-03/04) and the referral reward (FR-RFP-03). Points are worth money at the clinic's
 * rate and land in the patient's wallet at once, recorded both as points and as a wallet movement; points
 * with an expiry are taken back from the wallet when they lapse (never below zero).
 */
import type { Db } from '../db/pool.js';
import { tenantEntitlements } from './access.js';
import { walletBalance, walletMove } from './wallet.js';

export interface Loyalty { enabled: boolean; points_per_100: number; points_per_visit: number; points_per_review: number; money_per_point: number; expiry_days: number | null }
const r2 = (n: number) => Math.round(n * 100) / 100;

async function settings(db: Db, tenantId: string) {
  const t = (await db.query('SELECT loyalty, referral_reward FROM tenants WHERE id = $1', [tenantId])).rows[0];
  const ent = await tenantEntitlements(db, tenantId);
  return { loyalty: t.loyalty as Loyalty, reward: Number(t.referral_reward), ent };
}

async function award(db: Db, tenantId: string, patientId: string, points: number, reason: 'payment' | 'visit' | 'review', refId: string, s: Loyalty, actor: string) {
  if (points <= 0) return null;
  const money = r2(points * s.money_per_point);
  const row = (await db.query(
    `INSERT INTO loyalty_points (tenant_id, patient_id, points, money, reason, ref_id, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7::int) END)
     ON CONFLICT (reason, ref_id) DO NOTHING RETURNING id`,
    [tenantId, patientId, points, money, reason, refId, s.expiry_days])).rows[0];
  if (!row) return null; // already awarded for this payment or visit
  if (money > 0) await walletMove(db, { tenantId, patientId, kind: 'loyalty', amount: money, userId: actor, note: `${points} pts · ${reason}` });
  return { points, money };
}

/** After a receipt: points for the amount paid, and the referrer's reward on the first payment. */
export async function afterPayment(db: Db, p: { tenantId: string; patientId: string; amount: number; receiptId: string; userId: string }) {
  const s = await settings(db, p.tenantId);
  if (s.ent.modules.has('LOY-FAMILY') && s.loyalty.enabled) {
    await award(db, p.tenantId, p.patientId, Math.floor((p.amount / 100) * s.loyalty.points_per_100), 'payment', p.receiptId, s.loyalty, p.userId);
  }
  if (s.ent.modules.has('LOY-REFER') && s.reward > 0) {
    const pt = (await db.query('SELECT referred_by, referral_rewarded_at FROM patients WHERE id = $1 FOR UPDATE', [p.patientId])).rows[0];
    if (pt?.referred_by && !pt.referral_rewarded_at) {
      await db.query('UPDATE patients SET referral_rewarded_at = now() WHERE id = $1', [p.patientId]);
      await walletMove(db, { tenantId: p.tenantId, patientId: pt.referred_by, kind: 'referral', amount: s.reward, userId: p.userId, note: p.patientId });
    }
  }
}

export async function afterVisit(db: Db, tenantId: string, appointmentId: string, actor: string | null) {
  const s = await settings(db, tenantId);
  if (!s.ent.modules.has('LOY-FAMILY') || !s.loyalty.enabled || !s.loyalty.points_per_visit) return;
  const a = (await db.query('SELECT patient_id, dentist_id FROM appointments WHERE id = $1', [appointmentId])).rows[0];
  await award(db, tenantId, a.patient_id, s.loyalty.points_per_visit, 'visit', appointmentId, s.loyalty, actor ?? a.dentist_id);
}

/** Hourly: lapsed points leave the wallet, as far as the balance allows. */
export async function expirePoints(db: Db, now: Date) {
  const due = (await db.query(
    `SELECT l.id, l.tenant_id, l.patient_id, l.points, l.money, p.family_id FROM loyalty_points l JOIN patients p ON p.id = l.patient_id
      WHERE l.expires_at <= $1 AND l.expired_at IS NULL AND l.reason <> 'expiry' FOR UPDATE OF l SKIP LOCKED`, [now])).rows;
  for (const d of due) {
    const { available } = await walletBalance(db, d.patient_id);
    const take = r2(Math.min(available, Number(d.money)));
    await db.query('UPDATE loyalty_points SET expired_at = $2 WHERE id = $1', [d.id, now]);
    await db.query(`INSERT INTO loyalty_points (tenant_id, patient_id, points, money, reason, ref_id) VALUES ($1,$2,$3,$4,'expiry',$5)`,
      [d.tenant_id, d.patient_id, -d.points, -take, d.id]);
    if (take > 0) {
      const owner = (await db.query('SELECT id FROM users WHERE tenant_id = $1 AND is_owner LIMIT 1', [d.tenant_id])).rows[0];
      await walletMove(db, { tenantId: d.tenant_id, patientId: d.patient_id, kind: 'loyalty', amount: -take, userId: owner.id, note: 'points expired' });
    }
  }
  return due.length;
}

export async function pointsBalance(db: Db, patientId: string) {
  const r = (await db.query(
    `SELECT coalesce(sum(points) FILTER (WHERE expired_at IS NULL AND reason <> 'expiry'), 0)::int AS live,
            coalesce(sum(points) FILTER (WHERE reason <> 'expiry'), 0)::int AS earned
       FROM loyalty_points WHERE patient_id = $1`, [patientId])).rows[0];
  return { points: r.live as number, earned: r.earned as number };
}

/** FR-RFP-02: a new patient who came by someone's link is tagged with them. */
export async function tagReferral(db: Db, patientId: string, code: string) {
  const r = (await db.query('SELECT id FROM patients WHERE referral_code = $1 AND id <> $2', [code.toUpperCase(), patientId])).rows[0];
  if (r) await db.query('UPDATE patients SET referred_by = $2 WHERE id = $1 AND referred_by IS NULL', [patientId, r.id]);
}

export async function newReferralCode(db: Db, patientId: string) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const code = Array.from({ length: 7 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const r = await db.query('UPDATE patients SET referral_code = $2 WHERE id = $1 AND referral_code IS NULL AND NOT EXISTS (SELECT 1 FROM patients WHERE referral_code = $2) RETURNING referral_code', [patientId, code]);
    if (r.rowCount) return code;
    const cur = (await db.query('SELECT referral_code FROM patients WHERE id = $1', [patientId])).rows[0].referral_code;
    if (cur) return cur as string;
  }
}
