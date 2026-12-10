/**
 * Operations rules (FRD 11.8, 12.2, 12.5, 12.6), kept pure so they are tested without a database:
 * dentist commission, ortho instalments and recognised revenue, lab lateness and procedure margin.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;

// ───────────────────────────── commission (FR-COM-01/02)

export interface Scheme {
  basis: 'production' | 'collection' | 'per_procedure' | 'salary_plus';
  pct: number; salary: number; per_procedure: Record<string, number>; deduct_lab: boolean;
}

/**
 * The dentist's share of one procedure. `base` is what the percentage applies to: the fee (production,
 * salary plus) or what was collected on it this month (collection), less the lab cost when the scheme
 * deducts it. A fixed amount per procedure ignores fee and lab.
 */
export function shareOf(s: Scheme, line: { code: string | null; base: number; lab: number }) {
  if (s.basis === 'per_procedure') {
    const amount = line.code && s.per_procedure[line.code] !== undefined ? s.per_procedure[line.code] : (s.per_procedure.default ?? 0);
    return { base: 0, share: r2(amount) };
  }
  const base = r2(Math.max(0, line.base - (s.deduct_lab ? line.lab : 0)));
  return { base, share: r2((base * s.pct) / 100) };
}

/**
 * For collection schemes the lab cost comes off in proportion to what was collected this month, so a
 * procedure paid in two months does not lose its lab cost twice.
 */
export function collectedLab(lab: number, fee: number, collected: number) {
  return fee > 0 ? r2((lab * Math.min(collected, fee)) / fee) : 0;
}

// ───────────────────────────── ortho contracts (FR-ORA-01/02)

const addMonths = (ymd: string, n: number) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
export const monthStart = (ymd: string) => `${ymd.slice(0, 7)}-01`;
export const monthIndex = (ymd: string) => Number(ymd.slice(0, 4)) * 12 + Number(ymd.slice(5, 7)) - 1;

/** Down payment on the start date, then equal monthly instalments; the last one takes the rounding. */
export function instalmentSchedule(c: { contract_value: number; down_payment: number; instalments: number; start_date: string }) {
  const out: { seq: number; due_date: string; amount: number }[] = [];
  if (c.down_payment > 0) out.push({ seq: 0, due_date: c.start_date, amount: r2(c.down_payment) });
  const rest = r2(c.contract_value - c.down_payment);
  if (c.instalments === 0) {
    if (rest > 0) out.push({ seq: 1, due_date: c.start_date, amount: rest });
    return out;
  }
  const each = Math.floor((rest / c.instalments) * 100) / 100;
  for (let i = 1; i <= c.instalments; i++) {
    const amount = i === c.instalments ? r2(rest - each * (c.instalments - 1)) : each;
    if (amount > 0) out.push({ seq: i, due_date: addMonths(c.start_date, i), amount });
  }
  return out;
}

/**
 * Revenue recognised in a month: the contract value spread evenly over the treatment months, starting in
 * the start month. A contract ended early (completed or cancelled) recognises, in the month it ended,
 * whatever was billed and not yet recognised (or gives back what was recognised beyond it).
 */
export function recognisedIn(c: { contract_value: number; months: number; start_date: string; status: string; ended_on: string | null; billed: number }, month: string) {
  const i = monthIndex(month) - monthIndex(c.start_date);
  const per = c.contract_value / c.months;
  const upTo = (k: number) => (k < 0 ? 0 : r2(per * Math.min(c.months, k + 1)));
  if (c.status !== 'active' && c.ended_on) {
    const e = monthIndex(c.ended_on) - monthIndex(c.start_date);
    if (i > e) return 0;
    if (i === e) {
      const target = c.status === 'completed' ? c.contract_value : c.billed;
      return r2(target - upTo(e - 1));
    }
  }
  if (i < 0 || i >= c.months) return 0;
  return r2(upTo(i) - upTo(i - 1));
}

/** Recognised to the end of a month, and the deferred part of what was billed. */
export function recognisedTo(c: Parameters<typeof recognisedIn>[0], month: string) {
  let sum = 0;
  for (let k = monthIndex(c.start_date); k <= monthIndex(month); k++) {
    sum += recognisedIn(c, `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-01`);
  }
  return r2(sum);
}

// ───────────────────────────── lab cases (FR-LAB-02)

/** A job not back from the lab is late after its due date, or at risk when the fitting is two days away. */
export function labFlag(c: { status: string; due_date: string | null; fit_at: string | Date | null }, now = new Date()) {
  if (!['sent', 'at_lab'].includes(c.status)) return null;
  const today = now.toISOString().slice(0, 10);
  if (c.due_date && String(c.due_date).slice(0, 10) < today) return 'overdue';
  if (c.fit_at && new Date(c.fit_at).getTime() - now.getTime() < 2 * 86_400_000) return 'fit_soon';
  // FR-LWS-06: due on or after the day of the fitting — the work will not be there in time.
  if (c.due_date && c.fit_at && String(c.due_date).slice(0, 10) >= new Date(c.fit_at).toISOString().slice(0, 10)) return 'at_risk';
  return null;
}

// ───────────────────────────── margin (FR-CST-01/02)

export interface CostLine { fee: number; materials: number; lab: number; dentist: number; chair: number }
export function margin(l: CostLine) {
  const cost = r2(l.materials + l.lab + l.dentist + l.chair);
  const m = r2(l.fee - cost);
  return { cost, margin: m, margin_pct: l.fee > 0 ? Math.round((m / l.fee) * 1000) / 10 : 0 };
}
