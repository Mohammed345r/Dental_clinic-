/**
 * Digital lab rules (FRD 15): product checklists, the stage board, and what moves a case along.
 * Pure functions; the routes keep the rows.
 */

export const PRODUCTS = ['crown', 'bridge', 'veneer', 'implant_crown', 'aligners', 'denture', 'night_guard', 'other'] as const;
export type Product = typeof PRODUCTS[number];
export const STAGES = ['new', 'design', 'approval', 'production', 'delivered', 'fitted', 'cancelled'] as const;
export type Stage = typeof STAGES[number];
export const OPEN_STAGES: Stage[] = ['new', 'design', 'approval', 'production', 'delivered'];
export const SLOTS = ['scan', 'cbct', 'xray', 'photo', 'dsd', 'prescription', 'design', 'output', 'invoice', 'voice', 'other'] as const;
export type Slot = typeof SLOTS[number];

export interface Step { name: string; kind: 'design' | 'production' }

const crownLike: Step[] = [
  { name: 'design', kind: 'design' }, { name: 'printing_or_milling', kind: 'production' }, { name: 'sintering', kind: 'production' },
  { name: 'staining_glazing', kind: 'production' }, { name: 'quality_check', kind: 'production' }, { name: 'delivery', kind: 'production' },
];
/** FR-LFL-04 defaults; the owner can change any list. Names are keys the app translates, or the owner's own words. */
export const DEFAULT_STEPS: Record<Product, Step[]> = {
  crown: crownLike,
  bridge: crownLike,
  veneer: crownLike,
  implant_crown: [
    { name: 'design', kind: 'design' }, { name: 'printing_or_milling', kind: 'production' }, { name: 'tibase_bonding', kind: 'production' },
    { name: 'staining_glazing', kind: 'production' }, { name: 'quality_check', kind: 'production' }, { name: 'delivery', kind: 'production' },
  ],
  aligners: [
    { name: 'setup', kind: 'design' }, { name: 'approval', kind: 'design' }, { name: 'model_printing', kind: 'production' },
    { name: 'thermoforming', kind: 'production' }, { name: 'trimming', kind: 'production' }, { name: 'packing', kind: 'production' },
  ],
  denture: [
    { name: 'wax_tryin', kind: 'production' }, { name: 'processing', kind: 'production' }, { name: 'finishing', kind: 'production' },
    { name: 'quality_check', kind: 'production' }, { name: 'delivery', kind: 'production' },
  ],
  night_guard: [{ name: 'printing_or_milling', kind: 'production' }, { name: 'trimming', kind: 'production' }, { name: 'delivery', kind: 'production' }],
  other: [{ name: 'production', kind: 'production' }, { name: 'quality_check', kind: 'production' }, { name: 'delivery', kind: 'production' }],
};

export const needsDesign = (steps: Step[]) => steps.some((s) => s.kind === 'design');

/** The simple OPS-LAB status the rest of the app reads (finance, the patient file), kept in step with the stage. */
export function statusFor(stage: Stage): 'sent' | 'at_lab' | 'returned' | 'fitted' | 'cancelled' {
  switch (stage) {
    case 'new': return 'sent';
    case 'design': case 'approval': case 'production': return 'at_lab';
    case 'delivered': return 'returned';
    default: return stage;
  }
}
/** The other way: a status change from the simple lab list moves the board too. */
export function stageFor(status: string, current: Stage): Stage {
  switch (status) {
    case 'sent': return 'new';
    case 'at_lab': return ['design', 'approval', 'production'].includes(current) ? current : 'production';
    case 'returned': return 'delivered';
    default: return status as Stage;
  }
}

/**
 * Moves a person may make by hand. Design upload → approval, approval → production, and the last
 * production step → delivered happen by themselves (FR-LFL-01..03).
 */
export function manualMove(from: Stage, to: Stage, o: { needsDesign: boolean; party: 'clinic' | 'partner' }): string | null {
  if (from === to) return 'same_stage';
  if (to === 'cancelled') return o.party === 'clinic' && OPEN_STAGES.includes(from) ? null : 'invalid_transition';
  if (from === 'new' && to === 'design') return o.needsDesign ? null : 'no_design_step';
  if (from === 'new' && to === 'production') return o.needsDesign ? 'design_not_approved' : null;
  if (from === 'delivered' && to === 'fitted') return o.party === 'clinic' ? null : 'invalid_transition';
  if (to === 'production') return 'design_not_approved';
  return 'invalid_transition';
}

/** "Mona A. · F · 34" — enough for the lab to label the work, nothing that reaches the patient (FR-PRT-02). */
export function patientRef(p: { first_name: string; last_name: string; sex: string | null; birth_date: string | Date | null }, today = new Date()): string {
  const parts = [`${p.first_name} ${p.last_name ? p.last_name.trim()[0] + '.' : ''}`.trim()];
  if (p.sex) parts.push(p.sex);
  if (p.birth_date) {
    const b = new Date(p.birth_date);
    let age = today.getUTCFullYear() - b.getUTCFullYear();
    if (today.getUTCMonth() < b.getUTCMonth() || (today.getUTCMonth() === b.getUTCMonth() && today.getUTCDate() < b.getUTCDate())) age--;
    parts.push(String(age));
  }
  return parts.join(' · ');
}

/** FR-PRT-04: turnaround (assigned → delivered, days) and remake rate per partner. */
export function partnerStats(cases: { assigned_at: string | Date | null; delivered_at: string | Date | null; remake_of: string | null; stage: string }[]) {
  const done = cases.filter((c) => c.assigned_at && c.delivered_at);
  const days = done.map((c) => (new Date(c.delivered_at!).getTime() - new Date(c.assigned_at!).getTime()) / 86_400_000);
  const counted = cases.filter((c) => c.stage !== 'cancelled');
  const remakes = counted.filter((c) => c.remake_of).length;
  return {
    cases: counted.length,
    open: cases.filter((c) => OPEN_STAGES.includes(c.stage as Stage)).length,
    turnaround_days: days.length ? Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10 : null,
    remake_rate: counted.length ? Math.round((remakes / counted.length) * 1000) / 10 : null,
  };
}

/** Rough language guess for FR-LCM-03: Arabic letters mean Arabic. */
export const langOf = (text: string): 'ar' | 'en' => /[؀-ۿ]/.test(text) ? 'ar' : 'en';
