import { z } from 'zod';

/** FR-PKG-06 (clinic) and FR-PKG-12 (partner) usage limits. null = unlimited. */
export const LIMIT_KEYS = [
  'branches', 'staff_users', 'chairs', 'active_patients', 'storage_gb',
  'ai_scribe_minutes', 'ai_designs', 'smile_simulations', 'messages',
  'active_cases_month', 'connected_clinics', 'supplies_credit',
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
export type Limits = Partial<Record<LimitKey, number | null>>;

export const limitsSchema = z.partialRecord(z.enum(LIMIT_KEYS), z.number().int().nonnegative().nullable());

/** Package limits plus every active limit add-on (FR-PKG-08). */
export function effectiveLimits(base: Limits, addons: { limit_key: string | null; limit_amount: number | null; quantity: number }[]): Limits {
  const out: Limits = { ...base };
  for (const a of addons) {
    if (!a.limit_key || a.limit_amount == null) continue;
    const k = a.limit_key as LimitKey;
    if (out[k] === null) continue; // already unlimited
    out[k] = (out[k] ?? 0) + a.limit_amount * a.quantity;
  }
  return out;
}

export function withinLimit(limits: Limits, key: LimitKey, current: number, adding = 1): boolean {
  const max = limits[key];
  if (max === null) return true;
  if (max === undefined) return false; // not offered in this package
  return current + adding <= max;
}
