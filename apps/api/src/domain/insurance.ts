/**
 * Insurance rules, pure functions: the split of a fee between insurer and patient (FR-ELG-02, FR-TPL-03,
 * FR-AIC-02) and the clean-claim checks a claim must pass before it is sent (FR-CLM-01).
 */

export interface PayerRules {
  /** Covered % by procedure category (checkup, hygiene, restorative...), "default" for the rest. */
  coverage?: Record<string, number>;
  /** The patient's co-pay, as a % of the covered amount. */
  copay_pct?: number;
  /** The most the insurer pays a year, in the clinic's currency; null for no limit. */
  annual_limit?: number | null;
  /** Codes or categories that need a radiograph, a pre-authorisation or a written narrative. */
  xray_required?: string[];
  preauth_required?: string[];
  /** Any single procedure above this amount needs a pre-authorisation. */
  preauth_over?: number | null;
  narrative_required?: string[];
  /** e.g. { match: 'hygiene', months: 6, max: 1 }: one cleaning every six months. */
  frequency?: { match: string; months: number; max: number }[];
  exclusions?: string[];
  /** Days from the policy start before a category is covered. */
  waiting_days?: Record<string, number>;
}

export interface FeeLine { code: string; category: string; amount: number }
export interface PolicyWindow { valid_from?: string | Date | null; valid_to?: string | Date | null }

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const matches = (l: { code: string; category: string }, list?: string[]) => !!list?.some((m) => m === l.code || m === l.category);
const day = (d: string | Date) => new Date(typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/**
 * The split of each fee. `used` is what the insurer has already paid this policy year; the annual limit is
 * spent in line order. Every line says why it is not (fully) covered.
 */
export function estimateShare(lines: FeeLine[], rules: PayerRules, ctx: { used?: number; policy?: PolicyWindow; on?: Date } = {}) {
  const on = ctx.on ?? new Date();
  let left = rules.annual_limit == null ? Infinity : Math.max(0, rules.annual_limit - (ctx.used ?? 0));
  const out = lines.map((l) => {
    let pct = rules.coverage?.[l.category] ?? rules.coverage?.default ?? 0;
    let reason: 'excluded' | 'waiting_period' | 'not_covered' | 'limit_reached' | 'copay' | null = null;
    if (matches(l, rules.exclusions)) { pct = 0; reason = 'excluded'; }
    const wait = rules.waiting_days?.[l.category];
    if (!reason && wait && ctx.policy?.valid_from && (on.getTime() - day(ctx.policy.valid_from).getTime()) / 86_400_000 < wait) { pct = 0; reason = 'waiting_period'; }
    if (!reason && pct === 0) reason = 'not_covered';
    const covered = r2(l.amount * pct / 100);
    let insurance = r2(covered - covered * (rules.copay_pct ?? 0) / 100);
    if (insurance > 0 && rules.copay_pct) reason = 'copay';
    if (insurance > left) { insurance = r2(left); reason = 'limit_reached'; }
    left -= insurance;
    return { ...l, covered_pct: pct, insurance, patient: r2(l.amount - insurance), reason };
  });
  return {
    lines: out,
    insurance: r2(out.reduce((s, l) => s + l.insurance, 0)),
    patient: r2(out.reduce((s, l) => s + l.patient, 0)),
    limit_left: left === Infinity ? null : r2(left),
  };
}

// ───────────────────────────── clean-claim checks (FR-CLM-01)

export type IssueCode =
  | 'policy_inactive' | 'tooth_required' | 'invalid_tooth' | 'xray_required' | 'narrative_required'
  | 'preauth_required' | 'frequency_limit' | 'excluded' | 'duplicate' | 'not_covered';
export type Fix = 'attach_xray' | 'draft_narrative' | 'get_preauth' | 'edit_item' | 'remove_item' | 'update_policy';
export interface ClaimIssue { code: IssueCode; severity: 'error' | 'warning'; item: number | null; message: string; fix: Fix }

export interface ClaimLine extends FeeLine { tooth: string | null; service_date: string | Date; images: number }
export interface ClaimDraft { kind: 'claim' | 'preauth'; lines: ClaimLine[]; narrative_approved: boolean; preauth_ref: string | null; policy: PolicyWindow & { is_active: boolean } }
export interface PastLine { code: string; category: string; tooth: string | null; service_date: string | Date }

/** Procedures done on one tooth must name it. */
export const TOOTH_CATEGORIES = new Set(['restorative', 'endo', 'prosthetic', 'surgery']);
/** FDI: permanent 11–48, primary 51–85. */
export const validTooth = (t: string) => /^([1-4][1-8]|[5-8][1-5])$/.test(t);

export function scrubClaim(c: ClaimDraft, rules: PayerRules, history: PastLine[] = []): ClaimIssue[] {
  const out: ClaimIssue[] = [];
  const add = (code: IssueCode, item: number | null, message: string, fix: Fix, severity: 'error' | 'warning' = 'error') => out.push({ code, severity, item, message, fix });
  c.lines.forEach((l, i) => {
    const d = day(l.service_date);
    if (!c.policy.is_active || (c.policy.valid_from && d < day(c.policy.valid_from)) || (c.policy.valid_to && d > day(c.policy.valid_to)))
      add('policy_inactive', i, 'The policy was not in force on the service date', 'update_policy');
    if (TOOTH_CATEGORIES.has(l.category) && !l.tooth) add('tooth_required', i, 'This procedure needs a tooth number', 'edit_item');
    if (l.tooth && !validTooth(l.tooth)) add('invalid_tooth', i, `Tooth ${l.tooth} is not a valid FDI number`, 'edit_item');
    if (matches(l, rules.exclusions)) add('excluded', i, 'The policy excludes this procedure', 'remove_item');
    else if ((rules.coverage?.[l.category] ?? rules.coverage?.default ?? 0) === 0) add('not_covered', i, 'The policy does not cover this category', 'remove_item', 'warning');
    if (matches(l, rules.xray_required) && l.images === 0) add('xray_required', i, 'Attach a radiograph of this tooth', 'attach_xray');
    if (c.kind === 'claim' && !c.preauth_ref && (matches(l, rules.preauth_required) || (rules.preauth_over != null && l.amount > rules.preauth_over)))
      add('preauth_required', i, 'This procedure needs a pre-authorisation reference', 'get_preauth');
    for (const f of rules.frequency ?? []) {
      if (f.match !== l.code && f.match !== l.category) continue;
      const since = new Date(d); since.setMonth(since.getMonth() - f.months);
      const before = history.filter((h) => (h.code === l.code || h.category === f.match || h.code === f.match) && day(h.service_date) > since && day(h.service_date) <= d).length;
      const sameClaim = c.lines.slice(0, i).filter((x) => x.code === l.code || x.category === f.match).length;
      if (before + sameClaim >= f.max) add('frequency_limit', i, `Allowed ${f.max} time(s) in ${f.months} months`, 'remove_item');
    }
    if (history.some((h) => h.code === l.code && (h.tooth ?? '') === (l.tooth ?? '') && day(h.service_date).getTime() === d.getTime()))
      add('duplicate', i, 'This procedure was already claimed for the same tooth and date', 'remove_item');
  });
  if (!c.narrative_approved && c.lines.some((l) => matches(l, rules.narrative_required)))
    add('narrative_required', null, 'Write (or approve the drafted) clinical narrative', 'draft_narrative');
  return out;
}

export const blocking = (issues: ClaimIssue[]) => issues.some((i) => i.severity === 'error');

// ───────────────────────────── denial report (FR-DEN-03)

export function denialRate(rows: { key: string; claims: number; denied: number; amount: number; denied_amount: number }[]) {
  return rows.map((r) => ({ ...r, rate: r.claims ? Math.round((r.denied / r.claims) * 1000) / 10 : 0 })).sort((a, b) => b.rate - a.rate || b.denied - a.denied);
}
