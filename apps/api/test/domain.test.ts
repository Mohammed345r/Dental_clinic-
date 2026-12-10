import { describe, expect, it } from 'vitest';
import { validatePackageModules, missingDependencies, type CatalogModule } from '../src/domain/package-rules.js';
import { advance, accessFor } from '../src/domain/lifecycle.js';
import { effectiveLimits, withinLimit } from '../src/domain/limits.js';
import { MODULES } from '../src/domain/catalog-data.js';
import { SAMPLE_PACKAGES } from '../src/db/seed.js';

const catalog = new Map<string, CatalogModule>(MODULES.map((m) => [m.code, {
  code: m.code, kind: m.kind, audience: m.audience ?? 'clinic', requires: m.requires ?? [],
}]));
const core = MODULES.filter((m) => !m.audience && m.kind === 'core').map((m) => m.code);

describe('package rules (FR-PKG-02/03/12)', () => {
  it('accepts every sample package', () => {
    for (const p of SAMPLE_PACKAGES) expect(validatePackageModules(catalog, p.audience, p.modules), p.slug).toEqual([]);
  });
  it('requires every core module', () => {
    const v = validatePackageModules(catalog, 'clinic', core.filter((c) => c !== 'CLN-ODO'));
    expect(v).toContainEqual(expect.objectContaining({ code: 'missing_core', module: 'CLN-ODO' }));
  });
  it('blocks a package that breaks a dependency', () => {
    const v = validatePackageModules(catalog, 'clinic', [...core, 'LOY-COACH']);
    expect(v).toContainEqual(expect.objectContaining({ code: 'missing_dependency', module: 'LOY-COACH', detail: 'Requires CLN-SCRIBE' }));
  });
  it('keeps add-on-only and partner modules out of clinic packages', () => {
    const v = validatePackageModules(catalog, 'clinic', [...core, 'ENG-VOICE', 'PRT-FLOW']);
    expect(v.map((x) => x.code)).toEqual(expect.arrayContaining(['addon_only', 'wrong_audience']));
  });
  it('lists dependencies a role still needs (FR-PERM-04)', () => {
    expect(missingDependencies(catalog, new Set(['LOY-REFER']))).toEqual([{ module: 'LOY-REFER', requires: 'LOY-WALLET' }]);
  });
});

describe('subscription lifecycle (3.4)', () => {
  const d = (s: string) => new Date(s);
  const base = { trial_ends_at: null, past_due_since: null, grace_days: 7, current_period_end: d('2027-01-01') };
  it('trial → past_due when the trial ends', () => {
    expect(advance({ ...base, state: 'trial', trial_ends_at: d('2027-01-01') }, d('2027-01-02'))).toEqual({ state: 'past_due', past_due_since: d('2027-01-01') });
  });
  it('active → past_due at period end, then suspended after the grace period', () => {
    expect(advance({ ...base, state: 'active' }, d('2027-01-01'))?.state).toBe('past_due');
    const pd = { ...base, state: 'past_due' as const, past_due_since: d('2027-01-01') };
    expect(advance(pd, d('2027-01-07T23:00:00Z'))).toBeNull();
    expect(advance(pd, d('2027-01-08'))).toEqual({ state: 'suspended' });
  });
  it('maps state to access', () => {
    expect([accessFor('past_due'), accessFor('suspended'), accessFor('cancelled')]).toEqual(['full', 'read_only', 'none']);
  });
});

describe('limits (FR-PKG-06/08, FR-SUB-04)', () => {
  it('adds limit add-ons and keeps unlimited as unlimited', () => {
    const l = effectiveLimits({ branches: 1, chairs: null }, [
      { limit_key: 'branches', limit_amount: 1, quantity: 2 }, { limit_key: 'chairs', limit_amount: 5, quantity: 1 }]);
    expect(l).toEqual({ branches: 3, chairs: null });
  });
  it('blocks only past the limit; missing key means not offered', () => {
    expect(withinLimit({ branches: 2 }, 'branches', 1)).toBe(true);
    expect(withinLimit({ branches: 2 }, 'branches', 2)).toBe(false);
    expect(withinLimit({ branches: null }, 'branches', 999)).toBe(true);
    expect(withinLimit({}, 'branches', 0)).toBe(false);
  });
});
