/**
 * Operations services: the dentist's monthly statement (FR-COM-01..03), the cost and margin of each
 * procedure done (FR-CST-01/02), and ortho instalments billed when due (FR-ORA-01/02).
 */
import type { Db } from '../db/pool.js';
import { collectedLab, margin, monthIndex, recognisedIn, shareOf, type Scheme } from '../domain/operations.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);

/** [first day, first day of next month) for 'YYYY-MM'. */
export function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const to = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  return { from, to };
}
const prevMonth = (month: string) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7); };

export async function schemeFor(db: Db, dentistId: string): Promise<Scheme | null> {
  const s = (await db.query('SELECT basis, pct, salary, per_procedure, deduct_lab FROM commission_schemes WHERE dentist_id = $1', [dentistId])).rows[0];
  return s ? { basis: s.basis, pct: num(s.pct), salary: num(s.salary), per_procedure: s.per_procedure ?? {}, deduct_lab: s.deduct_lab } : null;
}

/** Lab cost of each charge: the cases made for its plan item or linked to it once done. */
async function labByCharge(db: Db, chargeIds: string[]) {
  if (!chargeIds.length) return new Map<string, number>();
  const rows = (await db.query(
    `SELECT c.id, coalesce(sum(l.cost), 0)::float AS lab FROM charges c
       JOIN lab_cases l ON (l.charge_id = c.id OR (c.plan_item_id IS NOT NULL AND l.plan_item_id = c.plan_item_id)) AND l.status <> 'cancelled'
      WHERE c.id = ANY($1::uuid[]) GROUP BY c.id`, [chargeIds])).rows;
  return new Map(rows.map((r) => [r.id as string, Number(r.lab)]));
}

/**
 * What patients (and their insurers) paid, spread over their charges oldest first, up to a cutoff.
 * Returns how much of each charge was collected by then.
 */
export async function collectedBy(db: Db, patientIds: string[], cutoff: string) {
  const out = new Map<string, number>();
  if (!patientIds.length) return out;
  const charges = (await db.query(
    `SELECT id, patient_id, amount FROM charges WHERE patient_id = ANY($1::uuid[]) AND posted_at < $2 ORDER BY posted_at, id`, [patientIds, cutoff])).rows;
  const paid = new Map((await db.query(
    `SELECT patient_id, sum(x)::float AS paid FROM (
       SELECT patient_id, total AS x FROM receipts WHERE patient_id = ANY($1::uuid[]) AND received_at < $2
       UNION ALL
       SELECT c.patient_id, cp.amount FROM claim_payments cp JOIN claims c ON c.id = cp.claim_id WHERE c.patient_id = ANY($1::uuid[]) AND cp.paid_at < $2
     ) s GROUP BY patient_id`, [patientIds, cutoff])).rows.map((r) => [r.patient_id as string, Number(r.paid)]));
  for (const c of charges) {
    const left = paid.get(c.patient_id) ?? 0;
    const take = Math.min(left, num(c.amount));
    out.set(c.id, r2(take));
    paid.set(c.patient_id, left - take);
  }
  return out;
}

export interface StatementLine {
  kind: 'procedure' | 'ortho' | 'lab' | 'salary';
  date: string; patient: string | null; ref: string | null; description: string; code: string | null; name_ar?: string | null; name_en?: string | null; tooth?: number | null;
  fee: number; collected: number | null; lab: number; base: number; share: number;
}

/** FR-COM-03: one dentist's month, line by line. */
export async function statement(db: Db, dentistId: string, month: string) {
  const scheme = await schemeFor(db, dentistId);
  const { from, to } = monthRange(month);
  const lines: StatementLine[] = [];
  const s: Scheme = scheme ?? { basis: 'production', pct: 0, salary: 0, per_procedure: {}, deduct_lab: false };
  const collection = s.basis === 'collection';

  // Procedures done (production) or the part collected this month (collection). Ortho instalments follow the contract below.
  const charges = (await db.query(
    `SELECT c.id, c.patient_id, c.posted_at, c.amount::float AS fee, c.description, c.tooth, pr.code, pr.name_ar, pr.name_en, p.first_name || ' ' || p.last_name AS patient, p.record_no
       FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id JOIN patients p ON p.id = c.patient_id
      WHERE c.dentist_id = $1 AND c.ortho_contract_id IS NULL AND c.posted_at < $3 AND ($4 OR c.posted_at >= $2)
      ORDER BY c.posted_at`, [dentistId, from, to, collection])).rows;
  const lab = await labByCharge(db, charges.map((c) => c.id));
  let collected = new Map<string, number>(), before = new Map<string, number>();
  if (collection) {
    const pids = [...new Set(charges.map((c) => c.patient_id as string))];
    [collected, before] = await Promise.all([collectedBy(db, pids, to), collectedBy(db, pids, monthRange(prevMonth(month)).to)]);
  }
  for (const c of charges) {
    const l = lab.get(c.id) ?? 0;
    let base = c.fee, lineLab = l, got: number | null = null;
    if (collection) {
      got = r2((collected.get(c.id) ?? 0) - (before.get(c.id) ?? 0));
      if (got <= 0) continue;
      base = got;
      lineLab = collectedLab(l, c.fee, got);
    }
    const sh = shareOf(s, { code: c.code, base, lab: lineLab });
    lines.push({ kind: 'procedure', date: new Date(c.posted_at).toISOString().slice(0, 10), patient: c.patient, ref: c.record_no, description: `${c.name_en ?? c.description}${c.tooth ? ` #${c.tooth}` : ''}`,
      code: c.code, name_ar: c.name_ar ?? null, name_en: c.name_en ?? null, tooth: c.tooth ?? null, fee: r2(c.fee), collected: got, lab: s.basis === 'per_procedure' ? 0 : r2(lineLab), base: sh.base, share: sh.share });
  }

  // Lab work not tied to a procedure (a remake, a denture repair...) comes off in the month it came back.
  if (s.deduct_lab && s.basis !== 'per_procedure') {
    const loose = (await db.query(
      `SELECT l.number, l.work, l.cost::float AS cost, e.at, p.first_name || ' ' || p.last_name AS patient
         FROM lab_cases l JOIN patients p ON p.id = l.patient_id
         JOIN LATERAL (SELECT min(at) AS at FROM lab_case_events WHERE case_id = l.id AND status = 'returned') e ON true
        WHERE l.dentist_id = $1 AND l.cost > 0 AND l.status <> 'cancelled' AND e.at >= $2 AND e.at < $3
          AND l.charge_id IS NULL AND (l.plan_item_id IS NULL OR NOT EXISTS (SELECT 1 FROM charges c WHERE c.plan_item_id = l.plan_item_id))`,
      [dentistId, from, to])).rows;
    for (const l of loose) {
      lines.push({ kind: 'lab', date: new Date(l.at).toISOString().slice(0, 10), patient: l.patient, ref: l.number, description: l.work, code: null,
        fee: 0, collected: null, lab: r2(l.cost), base: -r2(l.cost), share: -r2((l.cost * s.pct) / 100) });
    }
  }

  // FR-ORA-02: on ortho contracts the share follows the revenue recognised this month.
  const contracts = await orthoContracts(db, { dentistId });
  for (const c of contracts) {
    const rec = recognisedIn(c, from);
    if (rec === 0) continue;
    const sh = shareOf(s, { code: null, base: rec, lab: 0 });
    lines.push({ kind: 'ortho', date: from, patient: c.patient, ref: c.number, description: c.title, code: null, fee: rec, collected: null, lab: 0,
      base: s.basis === 'per_procedure' ? 0 : rec, share: s.basis === 'per_procedure' ? 0 : r2((rec * s.pct) / 100) });
  }
  lines.sort((a, b) => a.date.localeCompare(b.date));
  if (s.basis === 'salary_plus' && s.salary > 0) lines.unshift({ kind: 'salary', date: from, patient: null, ref: null, description: 'Salary', code: null, fee: 0, collected: null, lab: 0, base: 0, share: r2(s.salary) });

  const sum = (f: (l: StatementLine) => number) => r2(lines.reduce((t, l) => t + f(l), 0));
  return {
    month, scheme, lines,
    totals: {
      procedures: lines.filter((l) => l.kind === 'procedure').length,
      production: sum((l) => (l.kind === 'procedure' || l.kind === 'ortho' ? l.fee : 0)),
      collected: collection ? sum((l) => l.collected ?? 0) : null,
      lab: sum((l) => l.lab), base: sum((l) => l.base), salary: s.basis === 'salary_plus' ? s.salary : 0, share: sum((l) => l.share),
    },
  };
}

// ───────────────────────────── ortho

export async function orthoContracts(db: Db, f: { dentistId?: string; patientId?: string }) {
  const rows = (await db.query(
    `SELECT oc.*, p.first_name || ' ' || p.last_name AS patient, u.name AS dentist_name,
            coalesce((SELECT sum(c.amount) FROM charges c WHERE c.ortho_contract_id = oc.id), 0)::float AS billed
       FROM ortho_contracts oc JOIN patients p ON p.id = oc.patient_id JOIN users u ON u.id = oc.dentist_id
      WHERE ($1::uuid IS NULL OR oc.dentist_id = $1) AND ($2::uuid IS NULL OR oc.patient_id = $2) ORDER BY oc.created_at DESC`,
    [f.dentistId ?? null, f.patientId ?? null])).rows;
  return rows.map((r) => ({
    ...r, contract_value: num(r.contract_value), down_payment: num(r.down_payment), billed: num(r.billed),
    start_date: ymd(r.start_date), ended_on: r.ended_on ? ymd(r.ended_on) : null,
  }));
}
const ymd = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10));

/** Bills instalments that fell due to the patient's account (the worker runs this; a contract also bills its down payment at once). */
export async function postDueInstalments(db: Db, opts: { contractId?: string; today?: string } = {}) {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const due = (await db.query(
    `SELECT i.id, i.seq, i.amount, oc.id AS contract_id, oc.tenant_id, oc.patient_id, oc.branch_id, oc.dentist_id, oc.number, oc.title, oc.created_by
       FROM ortho_instalments i JOIN ortho_contracts oc ON oc.id = i.contract_id
      WHERE i.charge_id IS NULL AND i.due_date <= $1 AND oc.status = 'active' AND ($2::uuid IS NULL OR oc.id = $2)
      ORDER BY i.due_date, i.seq FOR UPDATE OF i SKIP LOCKED`, [today, opts.contractId ?? null])).rows;
  for (const d of due) {
    const label = d.seq === 0 ? `${d.title} — down payment (${d.number})` : `${d.title} — instalment ${d.seq} (${d.number})`;
    const ch = (await db.query(
      `INSERT INTO charges (tenant_id, patient_id, branch_id, description, amount, posted_by, dentist_id, ortho_contract_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [d.tenant_id, d.patient_id, d.branch_id, label, d.amount, d.created_by, d.dentist_id, d.contract_id])).rows[0];
    await db.query('UPDATE ortho_instalments SET charge_id = $2 WHERE id = $1', [d.id, ch.id]);
  }
  return due.length;
}

// ───────────────────────────── true cost and margin

/** FR-CST-01: each procedure done in the period with its fee and costs. */
export async function costLines(db: Db, f: { from: string; to: string; branchIds: string[] | null }) {
  const t = (await db.query('SELECT costing FROM tenants WHERE id = app_tenant()')).rows[0];
  const chairHour = num(t?.costing?.chair_hour);
  const rows = (await db.query(
    `SELECT c.id, c.amount::float AS fee, c.dentist_id, c.branch_id, c.posted_at, c.procedure_id, pr.code, pr.name_ar, pr.name_en, pr.default_minutes,
            u.name AS dentist_name, b.name AS branch_name,
            coalesce((SELECT sum(abs(m.qty) * coalesce(m.unit_cost, (SELECT sb.unit_cost FROM stock_batches sb WHERE sb.item_id = m.item_id ORDER BY sb.received_at DESC LIMIT 1), 0))
                        FROM stock_movements m WHERE m.ref_type = 'charge' AND m.ref_id = c.id AND m.kind = 'use'), 0)::float AS materials
       FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id LEFT JOIN users u ON u.id = c.dentist_id JOIN branches b ON b.id = c.branch_id
      WHERE c.posted_at >= $1 AND c.posted_at < $2 AND c.ortho_contract_id IS NULL AND ($3::uuid[] IS NULL OR c.branch_id = ANY($3::uuid[]))`,
    [f.from, f.to, f.branchIds])).rows;
  const lab = await labByCharge(db, rows.map((r) => r.id));
  const schemes = new Map<string, Scheme | null>();
  const out = [];
  for (const r of rows) {
    if (r.dentist_id && !schemes.has(r.dentist_id)) schemes.set(r.dentist_id, await schemeFor(db, r.dentist_id));
    const s = r.dentist_id ? schemes.get(r.dentist_id) : null;
    const l = lab.get(r.id) ?? 0;
    // The dentist's expected share of this fee under their scheme (a collection scheme pays it as the money comes in).
    const dentist = s ? shareOf(s, { code: r.code, base: r.fee, lab: l }).share : 0;
    const chair = r.default_minutes ? r2((r.default_minutes / 60) * chairHour) : 0;
    const line = { fee: r.fee, materials: r2(r.materials), lab: r2(l), dentist, chair };
    out.push({ ...r, ...line, ...margin(line) });
  }
  return { chair_hour: chairHour, lines: out };
}

export function groupMargin<T extends { fee: number; materials: number; lab: number; dentist: number; chair: number }>(lines: T[], key: (l: T) => string, label: (l: T) => string) {
  const g = new Map<string, { key: string; label: string; count: number; fee: number; materials: number; lab: number; dentist: number; chair: number }>();
  for (const l of lines) {
    const k = key(l);
    const x = g.get(k) ?? { key: k, label: label(l), count: 0, fee: 0, materials: 0, lab: 0, dentist: 0, chair: 0 };
    x.count++; x.fee += l.fee; x.materials += l.materials; x.lab += l.lab; x.dentist += l.dentist; x.chair += l.chair;
    g.set(k, x);
  }
  return [...g.values()].map((x) => {
    const v = { fee: r2(x.fee), materials: r2(x.materials), lab: r2(x.lab), dentist: r2(x.dentist), chair: r2(x.chair) };
    return { key: x.key, label: x.label, count: x.count, ...v, ...margin(v) };
  }).sort((a, b) => b.fee - a.fee);
}

export const monthsBetween = (a: string, b: string) => monthIndex(b) - monthIndex(a);
