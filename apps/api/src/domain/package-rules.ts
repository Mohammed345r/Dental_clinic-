/** Package-builder rules: FR-PKG-02, FR-PKG-03, FR-PKG-12. Pure, so they are unit tested. */
export interface CatalogModule {
  code: string;
  kind: 'core' | 'optional' | 'addon';
  audience: 'clinic' | 'partner';
  requires: string[];
}

export interface RuleViolation { code: string; module: string; detail: string }

export function validatePackageModules(
  catalog: Map<string, CatalogModule>,
  audience: 'clinic' | 'partner',
  modules: string[],
): RuleViolation[] {
  const set = new Set(modules);
  const out: RuleViolation[] = [];
  for (const code of set) {
    const m = catalog.get(code);
    if (!m) { out.push({ code: 'unknown_module', module: code, detail: 'Not in the module catalog' }); continue; }
    if (m.audience !== audience) out.push({ code: 'wrong_audience', module: code, detail: `A ${audience} package cannot hold a ${m.audience} module` });
    if (m.kind === 'addon') out.push({ code: 'addon_only', module: code, detail: 'Add-on only modules are sold as add-ons, not inside a package' });
    for (const dep of m.requires) {
      if (!set.has(dep) && catalog.get(dep)?.kind !== 'addon') {
        out.push({ code: 'missing_dependency', module: code, detail: `Requires ${dep}` });
      }
    }
  }
  for (const m of catalog.values()) {
    if (m.audience === audience && m.kind === 'core' && !set.has(m.code)) {
      out.push({ code: 'missing_core', module: m.code, detail: 'Core modules are in every package' });
    }
  }
  return out;
}

/** Modules a role may also need when it is granted `code` (FR-PERM-04). */
export function missingDependencies(catalog: Map<string, CatalogModule>, granted: Set<string>): { module: string; requires: string }[] {
  const out: { module: string; requires: string }[] = [];
  for (const code of granted) {
    for (const dep of catalog.get(code)?.requires ?? []) {
      if (!granted.has(dep)) out.push({ module: code, requires: dep });
    }
  }
  return out;
}
