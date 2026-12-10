/**
 * The access rule (FRD 2.3): a user can use a module only when
 *   1. the module is in the tenant's subscription (package + active add-ons), and
 *   2. the user's role in the current branch grants it.
 * Both are read from the database on every request, so a permission change applies on
 * the user's next request without a new login (FR-PERM-05).
 */
import type { Db } from '../db/pool.js';
import { accessFor, type SubState } from '../domain/lifecycle.js';
import { effectiveLimits, type Limits } from '../domain/limits.js';
import type { CatalogModule } from '../domain/package-rules.js';

export async function loadCatalog(db: Db): Promise<Map<string, CatalogModule & { admin_enabled_only: boolean }>> {
  const { rows } = await db.query(`
    SELECT m.code, m.kind, m.audience, m.admin_enabled_only,
           coalesce(array_agg(d.requires_code) FILTER (WHERE d.requires_code IS NOT NULL), '{}') AS requires
      FROM modules m LEFT JOIN module_dependencies d ON d.module_code = m.code
     GROUP BY m.code`);
  return new Map(rows.map((r) => [r.code, r]));
}

export interface Entitlements {
  state: SubState;
  access: 'full' | 'read_only' | 'none';
  modules: Set<string>;
  limits: Limits;
  packageVersionId: string;
}

export async function tenantEntitlements(db: Db, tenantId: string): Promise<Entitlements> {
  const sub = (await db.query(
    `SELECT s.state, s.package_version_id, pv.limits
       FROM subscriptions s JOIN package_versions pv ON pv.id = s.package_version_id
      WHERE s.tenant_id = $1`, [tenantId])).rows[0];
  if (!sub) return { state: 'cancelled', access: 'none', modules: new Set(), limits: {}, packageVersionId: '' };

  const { rows: modRows } = await db.query(`
    WITH offered AS (
      SELECT module_code FROM package_version_modules WHERE package_version_id = $2
      UNION
      SELECT a.module_code FROM subscription_addons sa JOIN addons a ON a.id = sa.addon_id
       WHERE sa.tenant_id = $1 AND sa.is_active AND a.module_code IS NOT NULL
      UNION
      -- FR-PRD-05: a pilot module the Admin enabled for this clinic, whatever the package.
      SELECT module_code FROM tenant_module_grants WHERE tenant_id = $1
    )
    SELECT o.module_code FROM offered o JOIN modules m ON m.code = o.module_code
     WHERE NOT m.admin_enabled_only
        OR EXISTS (SELECT 1 FROM tenant_module_grants g WHERE g.tenant_id = $1 AND g.module_code = o.module_code)`,
    [tenantId, sub.package_version_id]);

  const { rows: limitAddons } = await db.query(`
    SELECT a.limit_key, a.limit_amount, sa.quantity
      FROM subscription_addons sa JOIN addons a ON a.id = sa.addon_id
     WHERE sa.tenant_id = $1 AND sa.is_active AND a.limit_key IS NOT NULL`, [tenantId]);

  return {
    state: sub.state,
    access: accessFor(sub.state),
    modules: new Set(modRows.map((r) => r.module_code)),
    limits: effectiveLimits(sub.limits, limitAddons),
    packageVersionId: sub.package_version_id,
  };
}

export interface UserAccess {
  isOwner: boolean;
  branchId: string;
  roleId: string | null;
  /** Modules this user can open in this branch: role ∩ entitlements. */
  modules: Set<string>;
  /** Branches whose data the user can see (FR-USR-03). */
  visibleBranchIds: string[];
  branches: { id: string; name: string; timezone: string; chairs: number; role_id: string | null }[];
}

/** Returns null when the user has no role in the requested branch. */
export async function userAccess(
  db: Db, tenantId: string, userId: string, isOwner: boolean, ent: Entitlements, requestedBranch?: string,
): Promise<UserAccess | null> {
  const branches: { id: string; name: string; timezone: string; chairs: number; role_id: string | null }[] = isOwner
    ? (await db.query(
        `SELECT b.id, b.name, b.timezone, b.chairs, ubr.role_id FROM branches b
           LEFT JOIN user_branch_roles ubr ON ubr.branch_id = b.id AND ubr.user_id = $2
          WHERE b.tenant_id = $1 AND b.is_active ORDER BY b.created_at`, [tenantId, userId])).rows
    : (await db.query(
        `SELECT b.id, b.name, b.timezone, b.chairs, ubr.role_id FROM user_branch_roles ubr
           JOIN branches b ON b.id = ubr.branch_id
           JOIN roles r ON r.id = ubr.role_id AND r.is_active
          WHERE ubr.user_id = $1 AND b.is_active ORDER BY b.created_at`, [userId])).rows;

  const branch = requestedBranch ? branches.find((b) => b.id === requestedBranch) : branches[0];
  if (!branch) return null;

  let modules: Set<string>;
  if (isOwner) {
    modules = new Set(ent.modules); // FR-ROLE-04
  } else {
    const { rows } = await db.query('SELECT module_code FROM role_modules WHERE role_id = $1', [branch.role_id]);
    modules = new Set(rows.map((r) => r.module_code).filter((c) => ent.modules.has(c))); // FR-PERM-06
  }

  // FR-USR-03: everyone sees their own branches; the owner and Group roll-up see all.
  let visibleBranchIds = branches.map((b) => b.id);
  if (!isOwner && modules.has('BI-GROUP')) {
    visibleBranchIds = (await db.query('SELECT id FROM branches WHERE tenant_id = $1', [tenantId])).rows.map((r) => r.id);
  }

  return { isOwner, branchId: branch.id, roleId: branch.role_id, modules, visibleBranchIds, branches };
}
