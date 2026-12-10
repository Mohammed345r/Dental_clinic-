/**
 * The insurance cycle (RCM-ELIG, RCM-SCRUB, RCM-DENY, RCM-RAILS): eligibility, building and checking a
 * claim, sending it on the payer's rail, and applying the payer's answer to the claim and the account.
 */
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { estimateShare, scrubClaim, type ClaimIssue, type PayerRules } from '../domain/insurance.js';
import { tenantEntitlements } from './access.js';
import { railFor, type RailClaim, type RailDecision, type RailSettings } from './rails.js';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** What the insurer has paid or approved on this policy in the current policy year. */
export async function usedThisYear(db: Db, policyId: string, on = new Date()) {
  const p = (await db.query('SELECT valid_from FROM patient_policies WHERE id = $1', [policyId])).rows[0];
  // The policy year starts on the policy's anniversary; without a start date, on 1 January.
  let start = new Date(Date.UTC(on.getUTCFullYear(), 0, 1));
  if (p?.valid_from) {
    const vf = new Date(p.valid_from);
    start = new Date(Date.UTC(on.getUTCFullYear(), vf.getUTCMonth(), vf.getUTCDate()));
    if (start > on) start.setUTCFullYear(start.getUTCFullYear() - 1);
  }
  return Number((await db.query(
    `SELECT coalesce(sum(coalesce(approved, claimed)), 0) AS s FROM claims
      WHERE policy_id = $1 AND kind = 'claim' AND status IN ('submitted', 'approved', 'partial', 'paid', 'appealed') AND created_at >= $2`, [policyId, start])).rows[0].s);
}

export async function primaryPolicy(db: Db, patientId: string) {
  return (await db.query(
    `SELECT pp.*, py.name AS payer_name, py.rules, py.rail, py.payer_code, py.policy_text FROM patient_policies pp JOIN payers py ON py.id = pp.payer_id
      WHERE pp.patient_id = $1 AND pp.is_active AND py.is_active AND (pp.valid_to IS NULL OR pp.valid_to >= current_date)
      ORDER BY pp.created_at LIMIT 1`, [patientId])).rows[0] ?? null;
}

async function tenantRails(db: Db, tenantId: string) {
  const t = (await db.query('SELECT name, rails FROM tenants WHERE id = $1', [tenantId])).rows[0];
  return { name: t.name as string, rails: (t.rails ?? {}) as Record<string, RailSettings> };
}

/** FR-ELG-01: asks the payer (through its rail) and keeps the answer on the policy and the visit. */
export async function checkEligibility(db: Db, tenantId: string, policyId: string, opts: { appointmentId?: string | null; userId?: string | null; on?: Date } = {}) {
  const p = (await db.query(
    `SELECT pp.*, py.name AS payer_name, py.rules, py.rail, py.payer_code, pa.first_name, pa.last_name, pa.birth_date, pa.sex
       FROM patient_policies pp JOIN payers py ON py.id = pp.payer_id JOIN patients pa ON pa.id = pp.patient_id WHERE pp.id = $1`, [policyId])).rows[0];
  if (!p) return null;
  const on = opts.on ?? new Date();
  const { name, rails } = await tenantRails(db, tenantId);
  const used = await usedThisYear(db, policyId, on);
  const answer = await railFor(p.rail, rails).eligibility({
    policy: { member_no: p.member_no, policy_no: p.policy_no, class: p.class, valid_from: p.valid_from && ymd(p.valid_from), valid_to: p.valid_to && ymd(p.valid_to) },
    payer: { name: p.payer_name, payer_code: p.payer_code, rules: p.rules }, provider: { name, license: rails[p.rail]?.license ?? null },
    patient: { id: p.patient_id, name: `${p.first_name} ${p.last_name}`, birth_date: p.birth_date && ymd(p.birth_date), sex: p.sex }, used, on,
  });
  const row = (await db.query(
    `INSERT INTO eligibility_checks (tenant_id, policy_id, appointment_id, result, checked_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`,
    [tenantId, policyId, opts.appointmentId ?? null, JSON.stringify(answer), opts.userId ?? null])).rows[0];
  await db.query('UPDATE patient_policies SET eligibility = $2, checked_at = now() WHERE id = $1', [policyId, JSON.stringify(answer)]);
  if (opts.appointmentId) await db.query('UPDATE appointments SET eligibility_id = $2 WHERE id = $1', [opts.appointmentId, row.id]);
  return { id: row.id, checked_at: row.created_at, ...answer };
}
const ymd = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10));

/** FR-ELG-01, before the visit: every booked visit in the next two days whose patient has a policy not checked today. */
export async function checkUpcoming(db: Db, now = new Date()) {
  const due = (await db.query(
    `SELECT a.id AS appointment_id, a.tenant_id, pp.id AS policy_id
       FROM appointments a
       JOIN patient_policies pp ON pp.patient_id = a.patient_id AND pp.is_active
      WHERE a.status IN ('booked', 'confirmed') AND lower(a.during) BETWEEN $1 AND $1::timestamptz + interval '2 days'
        AND (pp.checked_at IS NULL OR pp.checked_at < $1::timestamptz - interval '20 hours')
      LIMIT 200`, [now])).rows;
  let n = 0;
  const allowed = new Map<string, boolean>();
  for (const d of due) {
    if (!allowed.has(d.tenant_id)) allowed.set(d.tenant_id, (await tenantEntitlements(db, d.tenant_id)).modules.has('RCM-ELIG'));
    if (!allowed.get(d.tenant_id)) continue;
    await withTenant(d.tenant_id, (t) => checkEligibility(t, d.tenant_id, d.policy_id, { appointmentId: d.appointment_id, on: now })).then(() => n++).catch(() => undefined);
  }
  return n;
}

// ───────────────────────────── claims

export interface ClaimItemRow {
  id: string; charge_id: string | null; plan_item_id: string | null; code: string; category: string; description: string; tooth: string | null; service_date: Date;
  amount: number; claimed: number; approved: number | null; denial_code: string | null; image_ids: string[]; images: { id: string; kind: string; taken_at: string; teeth: number[] }[];
}
export type Claim = Record<string, any> & { id: string; items: ClaimItemRow[]; total: number; claimed: number; approved: number | null; paid: number };

export async function loadClaim(db: Db, claimId: string): Promise<Claim | null> {
  const c = (await db.query(
    `SELECT c.*, py.name AS payer_name, py.rail, py.rules, py.payer_code, pp.member_no, pp.policy_no, pp.class, pp.valid_from, pp.valid_to, pp.is_active AS policy_active,
            pa.first_name, pa.last_name, pa.birth_date, pa.sex, u.name AS dentist_name, cu.name AS created_by_name
       FROM claims c JOIN payers py ON py.id = c.payer_id JOIN patient_policies pp ON pp.id = c.policy_id JOIN patients pa ON pa.id = c.patient_id
       LEFT JOIN users u ON u.id = c.dentist_id JOIN users cu ON cu.id = c.created_by WHERE c.id = $1`, [claimId])).rows[0];
  if (!c) return null;
  const items = (await db.query(
    `SELECT ci.*, (SELECT coalesce(json_agg(json_build_object('id', i.id, 'kind', i.kind, 'taken_at', i.taken_at, 'teeth', i.teeth) ORDER BY i.taken_at DESC), '[]')
                     FROM images i WHERE i.id = ANY(ci.image_ids) AND i.deleted_at IS NULL) AS images
       FROM claim_items ci WHERE ci.claim_id = $1 ORDER BY ci.service_date, ci.code`, [claimId])).rows;
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    ...c, total: Number(c.total), claimed: Number(c.claimed), approved: num(c.approved), paid: Number(c.paid),
    denied: c.approved == null ? null : r2(Number(c.claimed) - Number(c.approved)),
    items: items.map((i) => ({ ...i, amount: Number(i.amount), claimed: Number(i.claimed), approved: num(i.approved) })),
  };
}

/** FR-CLM-01: the claim checked against its payer's rules and the patient's earlier claims. */
export async function rescrub(db: Db, claimId: string) {
  const c = (await loadClaim(db, claimId))!;
  const history = (await db.query(
    `SELECT ci.code, ci.category, ci.tooth, ci.service_date FROM claim_items ci JOIN claims c ON c.id = ci.claim_id
      WHERE c.patient_id = $1 AND c.id <> $2 AND c.kind = 'claim' AND c.status NOT IN ('draft', 'rejected', 'closed')`, [c.patient_id, claimId])).rows;
  const issues: ClaimIssue[] = scrubClaim({
    kind: c.kind, narrative_approved: c.narrative_status === 'approved', preauth_ref: c.preauth_ref,
    policy: { is_active: c.policy_active, valid_from: c.valid_from, valid_to: c.valid_to },
    lines: c.items.map((i) => ({ code: i.code, category: i.category, amount: i.amount, tooth: i.tooth, service_date: i.service_date, images: i.images.length })),
  }, c.rules, history);
  // Each issue names its item by id, so the screen can put it next to the line.
  const named = issues.map((i) => ({ ...i, item_id: i.item === null ? null : c.items[i.item].id }));
  await db.query('UPDATE claims SET issues = $2 WHERE id = $1', [claimId, JSON.stringify(named)]);
  return named;
}

/** Recomputes the insurance share of each line (and the claim) from the payer's rules. */
export async function reprice(db: Db, claimId: string) {
  const c = (await loadClaim(db, claimId))!;
  const used = await usedThisYear(db, c.policy_id);
  const est = estimateShare(c.items.map((i) => ({ code: i.code, category: i.category, amount: i.amount })), c.rules, { used, policy: { valid_from: c.valid_from } });
  for (const [n, l] of est.lines.entries()) await db.query('UPDATE claim_items SET claimed = $2 WHERE id = $1', [c.items[n].id, l.insurance]);
  await db.query('UPDATE claims SET total = $2, claimed = $3 WHERE id = $1', [claimId, r2(c.items.reduce((s, i) => s + i.amount, 0)), est.insurance]);
}

/** FR-CLM-02: the patient's radiographs of each tooth from the six months before the service, attached where the payer needs one. */
export async function attachXrays(db: Db, claimId: string) {
  const c = (await loadClaim(db, claimId))!;
  for (const it of c.items) {
    if (!it.tooth || it.images.length) continue;
    const imgs = (await db.query(
      `SELECT id FROM images WHERE patient_id = $1 AND deleted_at IS NULL AND kind IN ('bitewing', 'periapical', 'panoramic', 'cbct')
         AND (kind = 'panoramic' OR $2::int = ANY(teeth)) AND taken_at <= $3::date + interval '1 day' AND taken_at >= $3::date - interval '6 months'
       ORDER BY (kind = 'panoramic'), taken_at DESC LIMIT 2`, [c.patient_id, Number(it.tooth), it.service_date])).rows;
    if (imgs.length) await db.query('UPDATE claim_items SET image_ids = $2 WHERE id = $1', [it.id, imgs.map((i) => i.id)]);
  }
}

export function railClaim(c: Claim, tenant: { name: string; license: string | null }): RailClaim {
  return {
    id: c.id, number: c.number, kind: c.kind, total: c.total, claimed: c.claimed, narrative: c.narrative_status === 'approved' ? c.narrative : null, preauth_ref: c.preauth_ref, created_at: new Date(c.created_at),
    patient: { id: c.patient_id, name: `${c.first_name} ${c.last_name}`, birth_date: c.birth_date && ymd(c.birth_date), sex: c.sex },
    policy: { member_no: c.member_no, policy_no: c.policy_no, class: c.class, valid_from: c.valid_from && ymd(c.valid_from), valid_to: c.valid_to && ymd(c.valid_to) },
    payer: { name: c.payer_name, payer_code: c.payer_code, rules: c.rules }, provider: tenant, dentist: c.dentist_name ? { name: c.dentist_name, license: null } : null,
    items: c.items.map((i) => ({ id: i.id, code: i.code, category: i.category, description: i.description, tooth: i.tooth, service_date: ymd(i.service_date), amount: i.amount, claimed: i.claimed, approved: i.approved })),
  };
}

export async function submitClaim(db: Db, tenantId: string, claimId: string) {
  const c = (await loadClaim(db, claimId))!;
  const { name, rails } = await tenantRails(db, tenantId);
  const r = await railFor(c.rail, rails).submit(railClaim(c, { name, license: rails[c.rail]?.license ?? null }));
  if (!r.ok) {
    await db.query(`UPDATE claims SET status = 'rejected', denial_code = $2, denial_reason = $3, decided_at = now(), submitted_at = now() WHERE id = $1`,
      [claimId, r.errors[0]?.code ?? 'REJECTED', r.errors.map((e) => e.message).join('; ').slice(0, 500)]);
    return { ok: false, errors: r.errors };
  }
  await db.query(`UPDATE claims SET status = 'submitted', rail_ref = $2, submitted_at = now() WHERE id = $1`, [claimId, r.ref]);
  // The insurer's share is no longer the patient's to pay (a pre-authorisation moves no money).
  if (c.kind === 'claim') for (const i of c.items) if (i.charge_id) await db.query('UPDATE charges SET insurance_share = $2 WHERE id = $1', [i.charge_id, i.claimed]);
  return { ok: true, errors: [] };
}

/** FR-RAIL-03: the payer's answer applied to the claim, its lines, the patient's account and the payments. */
export async function applyDecision(db: Db, tenantId: string, claimId: string, d: RailDecision, userId: string | null = null) {
  if (d.status === 'pending') return false;
  const c = (await loadClaim(db, claimId))!;
  if (d.items) {
    for (const x of d.items) await db.query('UPDATE claim_items SET approved = $2, denial_code = $3 WHERE id = $1 AND claim_id = $4', [x.id, x.approved, x.denial_code, claimId]);
  }
  const items = (await db.query('SELECT id, charge_id, approved FROM claim_items WHERE claim_id = $1', [claimId])).rows;
  const approved = r2(items.reduce((s, i) => s + Number(i.approved ?? 0), 0));
  // "paid" is a payment, not a decision: a partly approved claim stays partial (it is still in the denial queue).
  const claimed = r2(Number(c.claimed));
  const status = d.status === 'paid' ? (approved < claimed - 0.005 ? (approved === 0 ? 'rejected' : 'partial') : 'approved') : d.status;
  await db.query(
    `UPDATE claims SET status = $2, approved = $3, denial_code = coalesce($4, CASE WHEN $2 IN ('approved', 'paid') THEN NULL ELSE denial_code END),
            denial_reason = coalesce($5, CASE WHEN $2 IN ('approved', 'paid') THEN NULL ELSE denial_reason END), decided_at = coalesce(decided_at, now()),
            appeal_status = CASE WHEN appeal_status = 'submitted' THEN (CASE WHEN $2 IN ('approved', 'paid') OR $3 > coalesce(approved, 0) THEN 'won' ELSE 'lost' END) ELSE appeal_status END
      WHERE id = $1`, [claimId, status, approved, d.denial_code ?? null, d.denial_reason ?? null]);
  // The patient now owes what the payer did not approve.
  if (c.kind === 'claim') for (const i of items) if (i.charge_id) await db.query('UPDATE charges SET insurance_share = $2 WHERE id = $1', [i.charge_id, Number(i.approved ?? 0)]);
  if (d.paid && d.paid > 0) await recordPayment(db, tenantId, claimId, d.paid, d.payment_ref ?? null, userId);
  return true;
}

export async function recordPayment(db: Db, tenantId: string, claimId: string, amount: number, reference: string | null, userId: string | null) {
  await db.query('INSERT INTO claim_payments (tenant_id, claim_id, amount, reference, created_by) VALUES ($1,$2,$3,$4,$5)', [tenantId, claimId, amount, reference, userId]);
  const paid = Number((await db.query('SELECT coalesce(sum(amount), 0) AS s FROM claim_payments WHERE claim_id = $1', [claimId])).rows[0].s);
  await db.query(`UPDATE claims SET paid = $2, status = CASE WHEN status = 'approved' AND $2 >= coalesce(approved, claimed) - 0.005 THEN 'paid' ELSE status END WHERE id = $1`, [claimId, paid]);
}

/** Asks each rail about claims waiting for an answer or a payment (worker, every minute). */
export async function pollClaims(limit = 50) {
  const due = await withPlatform(async (db) => (await db.query(
    `SELECT c.id, c.tenant_id FROM claims c JOIN payers py ON py.id = c.payer_id
      WHERE c.status IN ('submitted', 'approved', 'partial', 'appealed') AND py.rail NOT IN ('uhia', 'tpa', 'manual')
        AND c.rail_ref IS NOT NULL AND NOT (c.kind = 'preauth' AND c.status IN ('approved', 'partial'))
        AND NOT (c.status IN ('approved', 'partial') AND c.paid >= coalesce(c.approved, c.claimed) - 0.005)
      ORDER BY c.submitted_at LIMIT $1`, [limit])).rows);
  let changed = 0;
  for (const x of due) {
    await withTenant(x.tenant_id, async (db) => {
      const c = (await loadClaim(db, x.id))!;
      const { name, rails } = await tenantRails(db, x.tenant_id);
      const d = await railFor(c.rail, rails).poll({ ...railClaim(c, { name, license: rails[c.rail]?.license ?? null }), rail_ref: c.rail_ref, status: c.status === 'appealed' ? 'submitted' : c.status });
      if (await applyDecision(db, x.tenant_id, x.id, d)) changed++;
    }).catch(() => undefined);
  }
  return { changed };
}

export type { PayerRules };
