/**
 * Practice intelligence rules (FRD domain 06), kept pure so they are tested without a database:
 * no-show score, missed-treatment ranking, KPI comparison and the 52-week cash forecast with what-if.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// ───────────────────────────── no-show score (FR-NSH-01)

export const NOSHOW_MODEL = 'ns-1.0';

export interface NoShowInput {
  no_shows: number;          // the patient's missed visits in this clinic
  finished: number;          // visits that ended as completed or missed
  late_cancels: number;      // cancelled less than 24 hours before the start
  lead_days: number;         // from booking to the visit
  weekday: number;           // 0 = Sunday, in the branch's timezone
  hour: number;              // local hour of the start
  source: 'clinic' | 'online' | 'voice' | 'app';
}
export interface Factor { key: string; weight: number }

/**
 * A logistic score from the patient's history, lead time, day, hour and channel. The history is
 * smoothed toward a 12% prior so one missed visit out of one does not read as certain.
 */
export function noShowScore(x: NoShowInput) {
  const rate = (x.no_shows + 0.24) / (x.finished + 2);
  const f: Factor[] = [];
  const add = (key: string, weight: number) => { if (weight) f.push({ key, weight: r2(weight) }); };
  add('history', 4.5 * (rate - 0.12));
  add('late_cancels', 0.3 * Math.min(x.late_cancels, 3));
  add('new_patient', x.finished === 0 ? 0.35 : 0);
  add('lead_time', x.lead_days > 21 ? 0.7 : x.lead_days > 7 ? 0.4 : x.lead_days < 1 ? -0.5 : 0);
  add('channel', x.source === 'online' ? 0.25 : x.source === 'app' ? -0.1 : 0);
  add('hour', x.hour < 10 ? 0.15 : x.hour >= 19 ? 0.2 : 0);
  add('day', x.weekday === 4 ? 0.15 : x.weekday === 6 ? 0.1 : 0);
  const z = -2.0 + f.reduce((s, v) => s + v.weight, 0);
  const score = Math.round((1 / (1 + Math.exp(-z))) * 1000) / 1000;
  return { score, factors: f.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)), model: NOSHOW_MODEL };
}

export const riskLevel = (score: number | null, threshold: number) =>
  score === null ? null : score >= threshold ? 'high' : score >= threshold * 0.6 ? 'medium' : 'low';

// ───────────────────────────── missed treatment (FR-MIS-01)

const URGENCY: Record<string, number> = {
  endo: 1, surgery: 0.9, restorative: 0.7, pediatric: 0.7, prosthetic: 0.5, hygiene: 0.4, ortho: 0.3, checkup: 0.3, cosmetic: 0.1,
};

export interface MissedInput {
  value: number;                         // what is left to do, after discounts
  categories: string[];                  // categories of the unscheduled items
  plan_status: 'presented' | 'accepted';
  days_since: number;                    // since the plan was presented or accepted
  completed_visits: number;              // the patient's completed visits
  last_outcome: string | null;           // the last outreach answer, if any
}

/**
 * Rank = value × chance of acceptance × (1 + urgency). Urgency is the most urgent item's category.
 * Acceptance starts from the plan's status and moves with loyalty, age of the plan and the last answer.
 */
export function missedScore(x: MissedInput) {
  const urgency = Math.max(0, ...x.categories.map((c) => URGENCY[c] ?? 0.3));
  let p = x.plan_status === 'accepted' ? 0.75 : 0.4;
  p += Math.min(x.completed_visits, 5) * 0.03;
  if (x.days_since > 180) p -= 0.2; else if (x.days_since > 60) p -= 0.08;
  if (x.last_outcome === 'will_book') p += 0.1;
  if (x.last_outcome === 'not_now') p -= 0.15;
  if (x.last_outcome === 'declined') p -= 0.35;
  const acceptance = r2(clamp(p, 0.05, 0.95));
  return { urgency: r2(urgency), acceptance, rank: Math.round(x.value * acceptance * (1 + urgency)) };
}

// ───────────────────────────── KPI comparison (FR-KPI-02)

export const change = (cur: number | null, prev: number | null) =>
  cur === null || prev === null || prev === 0 ? null : Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10;

/** The period of the same length just before [from, to] (dates, inclusive). */
export function previousPeriod(from: string, to: string) {
  const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`);
  const days = Math.round((b - a) / 86_400_000) + 1;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { from: iso(a - days * 86_400_000), to: iso(a - 86_400_000), days };
}

// ───────────────────────────── cash forecast (FR-FCS-01/02)

export type InKind = 'appointments' | 'plans' | 'ortho' | 'insurance' | 'run_rate';
export type OutKind = 'recurring' | 'lab' | 'scenario';
export interface Flow { date: string; amount: number }
export interface ForecastInput {
  start: string;                                   // first day of week 1 (YYYY-MM-DD)
  weeks: number;
  inflows: Record<InKind, Flow[]>;
  outflows: Record<OutKind, Flow[]>;
  run_rate: number;                                // usual weekly collections from new business
  opening: number;                                 // cash at the start (0 = net movement only)
}
export interface Scenario { add_chairs?: number; add_dentists?: number; price_change_pct?: number; extra_cost_month?: number; dentist_cost_month?: number; chair_cost_month?: number }
export interface Capacity { chairs: number; dentists: number }

const weekIndex = (start: string, date: string) => Math.floor((Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / (7 * 86_400_000));

/**
 * Weekly buckets. Booked visits and plans fill the near weeks; the clinic's usual run rate covers any
 * week where what is booked falls short of it, so later weeks are not shown as empty.
 * A scenario changes capacity and prices from week 5 (after four weeks to ramp up) and adds its costs.
 */
export function forecast(x: ForecastInput, s: Scenario = {}, cap: Capacity = { chairs: 1, dentists: 1 }) {
  const n = x.weeks;
  const zero = () => Array.from({ length: n }, () => 0);
  const ins: Record<InKind, number[]> = { appointments: zero(), plans: zero(), ortho: zero(), insurance: zero(), run_rate: zero() };
  const outs: Record<OutKind, number[]> = { recurring: zero(), lab: zero(), scenario: zero() };
  const put = (arr: number[], f: Flow) => { const i = Math.max(0, weekIndex(x.start, f.date)); if (i < n) arr[i] += f.amount; };
  for (const k of Object.keys(ins) as InKind[]) for (const f of x.inflows[k] ?? []) put(ins[k], f);
  for (const k of Object.keys(outs) as OutKind[]) for (const f of x.outflows[k] ?? []) put(outs[k], f);

  // Capacity: a new dentist brings most of a dentist's output, a chair alone lets the team work faster.
  const growth = 0.85 * ((s.add_dentists ?? 0) / Math.max(1, cap.dentists)) + 0.25 * ((s.add_chairs ?? 0) / Math.max(1, cap.chairs));
  const price = 1 + (s.price_change_pct ?? 0) / 100;
  const monthly = (s.extra_cost_month ?? 0) + (s.add_dentists ?? 0) * (s.dentist_cost_month ?? 0) + (s.add_chairs ?? 0) * (s.chair_cost_month ?? 0);

  let balance = x.opening;
  const weeks = Array.from({ length: n }, (_, i) => {
    const ramp = i < 4 ? 0 : i < 8 ? (i - 3) / 5 : 1;
    const booked = ins.appointments[i] + ins.plans[i];
    const fill = Math.max(0, x.run_rate - booked);
    const newBiz = (booked + fill) * (1 + growth * ramp) * (i < 4 ? 1 : price) - booked;
    const scenarioCost = i < 4 && !s.add_dentists && !s.add_chairs ? 0 : (monthly * 12) / 52;
    const inn = { appointments: r2(ins.appointments[i]), plans: r2(ins.plans[i]), ortho: r2(ins.ortho[i]), insurance: r2(ins.insurance[i]), run_rate: r2(newBiz) };
    const out = { recurring: r2(outs.recurring[i]), lab: r2(outs.lab[i]), scenario: r2(outs.scenario[i] + scenarioCost) };
    const tin = r2(Object.values(inn).reduce((a, b) => a + b, 0));
    const tout = r2(Object.values(out).reduce((a, b) => a + b, 0));
    balance = r2(balance + tin - tout);
    const d = new Date(Date.parse(`${x.start}T00:00:00Z`) + i * 7 * 86_400_000).toISOString().slice(0, 10);
    return { week: i + 1, starts: d, in: inn, out, total_in: tin, total_out: tout, net: r2(tin - tout), balance };
  });
  const sum = (k: 'total_in' | 'total_out' | 'net') => r2(weeks.reduce((a, w) => a + w[k], 0));
  const low = weeks.reduce((m, w) => (w.balance < m.balance ? w : m), weeks[0]);
  return { weeks, totals: { in: sum('total_in'), out: sum('total_out'), net: sum('net') }, lowest: low ? { week: low.week, starts: low.starts, balance: low.balance } : null };
}

/** Monthly and weekly recurring costs as dated payments across the horizon. */
export function recurringFlows(c: { amount: number; every: 'week' | 'month'; starts_on: string; ends_on: string | null }, from: string, weeks: number): Flow[] {
  const end = Date.parse(`${from}T00:00:00Z`) + weeks * 7 * 86_400_000;
  const stop = c.ends_on ? Math.min(end, Date.parse(`${c.ends_on}T00:00:00Z`) + 86_400_000) : end;
  const out: Flow[] = [];
  const startT = Date.parse(`${c.starts_on}T00:00:00Z`);
  const fromT = Date.parse(`${from}T00:00:00Z`);
  if (c.every === 'week') {
    for (let t = startT; t < stop; t += 7 * 86_400_000) if (t >= fromT) out.push({ date: new Date(t).toISOString().slice(0, 10), amount: c.amount });
    return out;
  }
  const s = new Date(startT);
  for (let k = 0; k < 400; k++) {
    const d = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + k, Math.min(s.getUTCDate(), 28)));
    const t = d.getTime();
    if (t >= stop) break;
    if (t >= fromT) out.push({ date: d.toISOString().slice(0, 10), amount: c.amount });
  }
  return out;
}

// ───────────────────────────── huddle (FR-HUD-01)

/** Birthday today, by month and day (29 February counts on 28 February in other years). */
export function birthdayToday(birth: string | null, today: string) {
  if (!birth) return false;
  const md = birth.slice(5, 10), t = today.slice(5, 10);
  if (md === t) return true;
  const y = Number(today.slice(0, 4));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return md === '02-29' && !leap && t === '02-28';
}
