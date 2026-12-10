/** Clinic web app API — FRD 3.4 (owner side), 4 (roles, permissions, users, branches), FR-SEC-03. */
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { missingDependencies } from '../domain/package-rules.js';
import { loadCatalog } from '../services/access.js';
import { packageView } from '../services/packages.js';
import { assertWithinLimit, usage } from '../services/usage.js';
import { copyPriceList } from '../services/clinical-setup.js';

const IAM = 'PLT-IAM';
const actor = (ctx: ClinicCtx) => ({ tenantId: ctx.tenantId, actorKind: 'user' as const, actorId: ctx.userId });

const roleBody = z.object({
  name_ar: z.string().min(1).max(60),
  name_en: z.string().min(1).max(60),
  description: z.string().max(500).default(''),
  modules: z.array(z.string()),
  /** FR-PERM-04: when false, a missing dependency is returned for the owner to confirm. */
  include_dependencies: z.boolean().default(false),
});

/** Validates a role's module set against the subscription and the dependency graph. */
async function resolveRoleModules(db: Db, ctx: ClinicCtx, modules: string[], includeDeps: boolean, alreadyGranted: string[] = []) {
  // Grants the role kept from a module the tenant lost are not re-validated (FR-PERM-06);
  // they are preserved by the update and come back when the module returns.
  const kept = new Set(alreadyGranted);
  const granted = new Set(modules.filter((m) => ctx.ent.modules.has(m) || !kept.has(m)));
  const locked = [...granted].filter((m) => !ctx.ent.modules.has(m));
  if (locked.length) throw badRequest('module_locked', 'These modules are not in your package', { modules: locked }); // FR-PERM-02
  const catalog = await loadCatalog(db);
  // Walk to a fixed point: a dependency can have its own dependency.
  for (;;) {
    const missing = missingDependencies(catalog, granted);
    if (!missing.length) break;
    if (!includeDeps) throw conflict('missing_dependencies', 'Granting these modules also needs their dependencies', { missing });
    for (const m of missing) {
      if (!ctx.ent.modules.has(m.requires)) throw badRequest('module_locked', `${m.module} needs ${m.requires}, which is not in your package`);
      granted.add(m.requires);
    }
  }
  return [...granted].sort();
}

async function roleWithModules(db: Db, id: string) {
  return (await db.query(`
    SELECT r.*, coalesce(array_agg(rm.module_code ORDER BY rm.module_code) FILTER (WHERE rm.module_code IS NOT NULL), '{}') AS modules,
           (SELECT count(DISTINCT user_id) FROM user_branch_roles WHERE role_id = r.id)::int AS users
      FROM roles r LEFT JOIN role_modules rm ON rm.role_id = r.id
     WHERE r.id = $1 GROUP BY r.id`, [id])).rows[0];
}

const DEMO_PATIENTS: [string, string, string, string][] = [
  ['منى', 'عبد الحميد', '1988-04-12', 'F'], ['كريم', 'السيد', '1975-09-30', 'M'], ['سارة', 'منصور', '1996-01-21', 'F'],
  ['أحمد', 'فؤاد', '1969-07-08', 'M'], ['ليلى', 'حسن', '2012-11-02', 'F'], ['يوسف', 'رمضان', '1990-03-17', 'M'],
];

export async function clinicRoutes(app: FastifyInstance) {
  // ── Session bootstrap for the web app: who am I, where am I, what can I open.
  app.get('/me', clinic({}, async (db, ctx) => {
    const u = (await db.query('SELECT id, name, email, mobile, locale, is_owner FROM users WHERE id = $1', [ctx.userId])).rows[0];
    const t = (await db.query('SELECT id, name, kind, country, tooth_numbering, hijri_dates, currency, discount_approval_pct FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const s = (await db.query(`
      SELECT s.state, s.billing_cycle, s.trial_ends_at, s.current_period_end, s.past_due_since, s.grace_days, pv.name_ar, pv.name_en
        FROM subscriptions s JOIN package_versions pv ON pv.id = s.package_version_id WHERE s.tenant_id = $1`, [ctx.tenantId])).rows[0];
    return {
      user: u, tenant: t,
      subscription: { ...s, access: ctx.ent.access },
      branch: ctx.branches.find((b) => b.id === ctx.branchId),
      branches: ctx.branches.map(({ id, name }) => ({ id, name })),
      modules: [...ctx.modules].sort(),
      support: ctx.support,
    };
  }));

  app.patch('/me', clinic({}, async (db, ctx, req) => {
    const b = z.object({ locale: z.enum(['ar', 'en']) }).parse(req.body); // FR-LNG-01
    await db.query('UPDATE users SET locale = $2 WHERE id = $1', [ctx.userId, b.locale]);
    return { ok: true };
  }));

  // FR-PERM-01/02: every catalog module by domain; locked ones name what unlocks them.
  app.get('/modules', clinic({ module: IAM }, async (db, ctx) => {
    const kind = (await db.query('SELECT kind FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].kind;
    const catalog = (await db.query(`
      SELECT m.code, m.domain, m.name_ar, m.name_en, m.status, m.kind,
             coalesce(array_agg(d.requires_code) FILTER (WHERE d.requires_code IS NOT NULL), '{}') AS requires
        FROM modules m LEFT JOIN module_dependencies d ON d.module_code = m.code
       WHERE m.audience = $1 GROUP BY m.code ORDER BY m.sort_order`, [kind])).rows;
    const unlocks = (await db.query(`
      SELECT pvm.module_code, json_agg(DISTINCT jsonb_build_object('type', 'package', 'name_en', pv.name_en, 'name_ar', pv.name_ar)) AS via
        FROM packages p JOIN package_versions pv ON pv.id = p.current_version_id
        JOIN package_version_modules pvm ON pvm.package_version_id = pv.id
       WHERE p.visibility = 'published' AND NOT p.is_archived GROUP BY pvm.module_code
      UNION ALL
      SELECT module_code, json_agg(jsonb_build_object('type', 'addon', 'name_en', name_en, 'name_ar', name_ar, 'code', code))
        FROM addons WHERE is_active AND module_code IS NOT NULL GROUP BY module_code`)).rows;
    const via = new Map<string, unknown[]>();
    for (const r of unlocks) via.set(r.module_code, [...(via.get(r.module_code) ?? []), ...r.via]);
    return catalog.map((m) => ({ ...m, locked: !ctx.ent.modules.has(m.code), unlocked_by: ctx.ent.modules.has(m.code) ? [] : via.get(m.code) ?? [] }));
  }));

  // ── Roles (FR-ROLE-01..04, FR-PERM-01..06)
  app.get('/roles', clinic({ module: IAM }, async (db) => (await db.query(`
    SELECT r.id, r.template_key, r.name_ar, r.name_en, r.description, r.is_owner, r.is_active,
           coalesce(array_agg(rm.module_code ORDER BY rm.module_code) FILTER (WHERE rm.module_code IS NOT NULL), '{}') AS modules,
           (SELECT count(DISTINCT user_id) FROM user_branch_roles WHERE role_id = r.id)::int AS users
      FROM roles r LEFT JOIN role_modules rm ON rm.role_id = r.id
     GROUP BY r.id
     ORDER BY r.is_owner DESC, (SELECT sort_order FROM role_templates rt WHERE rt.key = r.template_key) NULLS LAST, r.created_at, r.name_en`)).rows.map((r) => (r.is_owner ? { ...r, modules: null } : r))));

  app.post('/roles', clinic({ module: IAM, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = roleBody.parse(req.body);
    const modules = await resolveRoleModules(db, ctx, b.modules, b.include_dependencies);
    const id = (await db.query(
      'INSERT INTO roles (tenant_id, name_ar, name_en, description) VALUES ($1,$2,$3,$4) RETURNING id',
      [ctx.tenantId, b.name_ar, b.name_en, b.description])).rows[0].id;
    await db.query('INSERT INTO role_modules (role_id, tenant_id, module_code) SELECT $1, $2, unnest($3::text[])', [id, ctx.tenantId, modules]);
    const after = await roleWithModules(db, id);
    await audit(db, { ...actor(ctx), action: 'role.create', entity: 'role', entityId: id, after });
    reply.status(201);
    return after;
  }));

  app.put('/roles/:id', clinic({ module: IAM, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = roleBody.parse(req.body);
    const before = await roleWithModules(db, id);
    if (!before) throw notFound('Role not found');
    if (before.is_owner) throw badRequest('owner_role_fixed', 'The Clinic Owner role cannot be edited'); // FR-ROLE-04
    const modules = await resolveRoleModules(db, ctx, b.modules, b.include_dependencies, before.modules);
    await db.query('UPDATE roles SET name_ar = $2, name_en = $3, description = $4 WHERE id = $1', [id, b.name_ar, b.name_en, b.description]);
    // Keep grants for modules the tenant lost (FR-PERM-06 restores them when the module returns).
    await db.query('DELETE FROM role_modules WHERE role_id = $1 AND module_code = ANY($2::text[])', [id, [...ctx.ent.modules]]);
    await db.query('INSERT INTO role_modules (role_id, tenant_id, module_code) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING', [id, ctx.tenantId, modules]);
    const after = await roleWithModules(db, id);
    await audit(db, { ...actor(ctx), action: 'role.update', entity: 'role', entityId: id, before, after });
    return after;
  }));

  app.post('/roles/:id/clone', clinic({ module: IAM, ownerOnly: true }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const src = await roleWithModules(db, id);
    if (!src || src.is_owner) throw notFound('Role not found');
    const newId = (await db.query(
      'INSERT INTO roles (tenant_id, name_ar, name_en, description) VALUES ($1,$2,$3,$4) RETURNING id',
      [ctx.tenantId, `${src.name_ar} (نسخة)`, `${src.name_en} (copy)`, src.description])).rows[0].id;
    await db.query('INSERT INTO role_modules (role_id, tenant_id, module_code) SELECT $1, tenant_id, module_code FROM role_modules WHERE role_id = $2', [newId, id]);
    const after = await roleWithModules(db, newId);
    await audit(db, { ...actor(ctx), action: 'role.clone', entity: 'role', entityId: newId, after: { ...after, from: id } });
    reply.status(201);
    return after;
  }));

  // FR-ROLE-03: deactivate; a role in use cannot be removed until its users move.
  app.post('/roles/:id/deactivate', clinic({ module: IAM, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const r = await roleWithModules(db, id);
    if (!r) throw notFound('Role not found');
    if (r.is_owner) throw badRequest('owner_role_fixed', 'The Clinic Owner role cannot be removed');
    if (r.users > 0) throw conflict('role_in_use', 'Move this role\'s users to another role first', { users: r.users });
    await db.query('UPDATE roles SET is_active = false WHERE id = $1', [id]);
    await audit(db, { ...actor(ctx), action: 'role.deactivate', entity: 'role', entityId: id, before: { is_active: true }, after: { is_active: false } });
    return { ok: true };
  }));

  // ── Users (FR-USR-01..06)
  const assignment = z.object({ branch_id: z.string().uuid(), role_id: z.string().uuid() });

  /** Non-owners (Branch Manager with User management) can assign only in their branches and never the owner role. */
  async function checkAssignments(db: Db, ctx: ClinicCtx, list: z.infer<typeof assignment>[]) {
    const branchIds = new Set(list.map((a) => a.branch_id));
    if (branchIds.size !== list.length) throw badRequest('one_role_per_branch', 'A user holds one role per branch');
    for (const a of list) {
      if (!ctx.isOwner && !ctx.visibleBranchIds.includes(a.branch_id)) throw forbidden('branch_not_yours', 'You can only assign users in your branches');
      const role = (await db.query('SELECT is_owner, is_active FROM roles WHERE id = $1', [a.role_id])).rows[0];
      if (!role || !role.is_active) throw badRequest('invalid_role', 'Role not found');
      if (role.is_owner && !ctx.isOwner) throw forbidden('owner_only', 'Only the Clinic Owner can add another owner');
      if (!(await db.query('SELECT 1 FROM branches WHERE id = $1 AND is_active', [a.branch_id])).rowCount) throw badRequest('invalid_branch', 'Branch not found');
    }
  }

  async function userView(db: Db, id: string) {
    return (await db.query(`
      SELECT u.id, u.name, u.email, u.mobile, u.locale, u.is_owner, u.is_active, (u.password_hash IS NULL) AS invite_pending,
             coalesce(json_agg(json_build_object('branch_id', ubr.branch_id, 'role_id', ubr.role_id)) FILTER (WHERE ubr.branch_id IS NOT NULL), '[]') AS assignments
        FROM users u LEFT JOIN user_branch_roles ubr ON ubr.user_id = u.id
       WHERE u.id = $1 GROUP BY u.id`, [id])).rows[0];
  }

  app.get('/users', clinic({ module: IAM }, async (db, ctx) => (await db.query(`
    SELECT u.id, u.name, u.email, u.mobile, u.is_owner, u.is_active, (u.password_hash IS NULL) AS invite_pending,
           coalesce(json_agg(json_build_object('branch_id', ubr.branch_id, 'role_id', ubr.role_id)) FILTER (WHERE ubr.branch_id IS NOT NULL), '[]') AS assignments
      FROM users u LEFT JOIN user_branch_roles ubr ON ubr.user_id = u.id
     WHERE $1 OR EXISTS (SELECT 1 FROM user_branch_roles x WHERE x.user_id = u.id AND x.branch_id = ANY($2::uuid[]))
     GROUP BY u.id ORDER BY u.is_owner DESC, u.name`, [ctx.isOwner, ctx.visibleBranchIds])).rows));

  app.post('/users', clinic({ module: IAM }, async (db, ctx, req, reply) => {
    const b = z.object({
      name: z.string().min(2).max(120),
      email: z.string().email().optional(),
      mobile: z.string().regex(/^\+?[0-9]{8,15}$/).optional(),
      locale: z.enum(['ar', 'en']).default('ar'),
      assignments: z.array(assignment).min(1),
      dentist_profile: z.object({
        license_number: z.string().min(1), specialty: z.string().min(1),
        commission_scheme: z.record(z.string(), z.unknown()).default({}), working_hours: z.record(z.string(), z.unknown()).default({}),
      }).optional(),
    }).refine((x) => x.email || x.mobile, 'email or mobile is required').parse(req.body);
    await checkAssignments(db, ctx, b.assignments);
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'staff_users'); // FR-USR-06
    const token = randomBytes(24).toString('base64url');
    const isOwner = (await db.query('SELECT bool_or(is_owner) AS o FROM roles WHERE id = ANY($1::uuid[])', [b.assignments.map((a) => a.role_id)])).rows[0].o;
    const id = (await db.query(
      'INSERT INTO users (tenant_id, name, email, mobile, locale, invite_token, is_owner) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [ctx.tenantId, b.name, b.email ?? null, b.mobile ?? null, b.locale, token, !!isOwner])).rows[0].id;
    for (const a of b.assignments) {
      await db.query('INSERT INTO user_branch_roles (user_id, tenant_id, branch_id, role_id) VALUES ($1,$2,$3,$4)', [id, ctx.tenantId, a.branch_id, a.role_id]);
    }
    if (b.dentist_profile) {
      const p = b.dentist_profile;
      await db.query('INSERT INTO dentist_profiles (user_id, tenant_id, license_number, specialty, commission_scheme, working_hours) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, ctx.tenantId, p.license_number, p.specialty, JSON.stringify(p.commission_scheme), JSON.stringify(p.working_hours)]);
    }
    await db.query(`INSERT INTO outbox (tenant_id, channel, template, recipient, payload) VALUES ($1, $2, 'staff_invite', $3, $4)`,
      [ctx.tenantId, b.email ? 'email' : 'whatsapp', b.email ?? b.mobile, JSON.stringify({ name: b.name, token, locale: b.locale })]);
    const after = await userView(db, id);
    await audit(db, { ...actor(ctx), action: 'user.invite', entity: 'user', entityId: id, after });
    reply.status(201);
    return { ...after, invite_token: token };
  }));

  app.put('/users/:id/assignments', clinic({ module: IAM }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { assignments } = z.object({ assignments: z.array(assignment).min(1) }).parse(req.body);
    const before = await userView(db, id);
    if (!before) throw notFound('User not found');
    if (before.is_owner && !ctx.isOwner) throw forbidden('owner_only', 'Only the Clinic Owner can change an owner');
    if (!ctx.isOwner && (before.assignments as { branch_id: string }[]).some((a) => !ctx.visibleBranchIds.includes(a.branch_id))) {
      throw forbidden('branch_not_yours', 'This user also works in branches you do not manage');
    }
    await checkAssignments(db, ctx, assignments);
    await db.query('DELETE FROM user_branch_roles WHERE user_id = $1', [id]);
    for (const a of assignments) {
      await db.query('INSERT INTO user_branch_roles (user_id, tenant_id, branch_id, role_id) VALUES ($1,$2,$3,$4)', [id, ctx.tenantId, a.branch_id, a.role_id]);
    }
    const after = await userView(db, id);
    await audit(db, { ...actor(ctx), action: 'user.assignments', entity: 'user', entityId: id, before: before.assignments, after: after.assignments });
    return after;
  }));

  // FR-USR-05: dentist professional profile; working hours per branch block slots (FR-SCH-02).
  app.put('/users/:id/dentist-profile', clinic({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    if (id !== ctx.userId && !ctx.modules.has(IAM)) throw forbidden('module_not_granted', 'Your role does not include User management');
    const slot = z.object({ day: z.number().int().min(0).max(6), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) })
      .refine((x) => x.to > x.from, 'to must be after from');
    const b = z.object({
      license_number: z.string().min(1).max(60), specialty: z.string().min(1).max(60),
      commission_scheme: z.record(z.string(), z.unknown()).default({}),
      working_hours: z.record(z.string().uuid(), z.array(slot)).default({}),
    }).parse(req.body);
    const u = await userView(db, id);
    if (!u) throw notFound('User not found');
    const before = (await db.query('SELECT * FROM dentist_profiles WHERE user_id = $1', [id])).rows[0] ?? null;
    const after = (await db.query(
      `INSERT INTO dentist_profiles (user_id, tenant_id, license_number, specialty, commission_scheme, working_hours) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (user_id) DO UPDATE SET license_number = $3, specialty = $4, commission_scheme = $5, working_hours = $6 RETURNING *`,
      [id, ctx.tenantId, b.license_number, b.specialty, JSON.stringify(b.commission_scheme), JSON.stringify(b.working_hours)])).rows[0];
    await audit(db, { ...actor(ctx), action: 'user.dentist_profile', entity: 'user', entityId: id, before, after });
    return after;
  }));

  // FR-USR-04: deactivate at once; sessions are revoked and every request re-checks them.
  app.post('/users/:id/deactivate', clinic({ module: IAM }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const u = await userView(db, id);
    if (!u) throw notFound('User not found');
    if (u.is_owner) {
      if (!ctx.isOwner) throw forbidden('owner_only', 'Only the Clinic Owner can deactivate an owner');
      const owners = (await db.query('SELECT count(*)::int AS n FROM users WHERE is_owner AND is_active')).rows[0].n;
      if (owners <= 1) throw conflict('last_owner', 'A clinic must keep at least one active Clinic Owner'); // FR-ROLE-04
    }
    if (!ctx.isOwner && (u.assignments as { branch_id: string }[]).some((a) => !ctx.visibleBranchIds.includes(a.branch_id))) {
      throw forbidden('branch_not_yours', 'This user also works in branches you do not manage');
    }
    await db.query('UPDATE users SET is_active = false WHERE id = $1', [id]);
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    await audit(db, { ...actor(ctx), action: 'user.deactivate', entity: 'user', entityId: id, before: { is_active: true }, after: { is_active: false } });
    return { ok: true };
  }));

  // ── Security settings (FR-SEC-01, FR-SEC-02) — owner only
  app.get('/security', clinic({ ownerOnly: true }, async (db, ctx) => {
    const t = (await db.query('SELECT require_2fa, session_timeout_min FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const staff = (await db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE totp_enabled_at IS NOT NULL)::int AS with_app,
                                          count(*) FILTER (WHERE mobile IS NOT NULL)::int AS with_mobile FROM users WHERE is_active`)).rows[0];
    return { ...t, staff };
  }));
  app.put('/security', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ require_2fa: z.boolean(), session_timeout_min: z.number().int().min(5).max(480) }).parse(req.body);
    const before = (await db.query('SELECT require_2fa, session_timeout_min FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const after = (await db.query('UPDATE tenants SET require_2fa = $2, session_timeout_min = $3 WHERE id = $1 RETURNING require_2fa, session_timeout_min',
      [ctx.tenantId, b.require_2fa, b.session_timeout_min])).rows[0];
    await audit(db, { ...actor(ctx), action: 'tenant.security', entity: 'tenant', entityId: ctx.tenantId, before, after });
    return after;
  }));

  // ── Branches (FR-TEN-02), limited by the package (FR-SUB-04)
  app.get('/branches', clinic({}, async (db, ctx) =>
    (await db.query('SELECT id, name, city, address, phone, chairs, is_active FROM branches WHERE id = ANY($1::uuid[]) OR $2 ORDER BY created_at', [ctx.visibleBranchIds, ctx.isOwner])).rows));

  const branchBody = z.object({ name: z.string().min(1).max(80), city: z.string().max(80).optional(), address: z.string().max(200).optional(), phone: z.string().max(30).optional(), chairs: z.number().int().min(0).max(100).default(1) });
  app.post('/branches', clinic({ ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = branchBody.parse(req.body);
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'branches');
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'chairs', b.chairs);
    const row = (await db.query('INSERT INTO branches (tenant_id, name, city, address, phone, chairs) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [ctx.tenantId, b.name, b.city ?? null, b.address || null, b.phone || null, b.chairs])).rows[0];
    const ownerRole = (await db.query('SELECT id FROM roles WHERE is_owner')).rows[0].id;
    await db.query(`INSERT INTO user_branch_roles (user_id, tenant_id, branch_id, role_id)
                    SELECT id, tenant_id, $1, $2 FROM users WHERE is_owner AND is_active`, [row.id, ownerRole]);
    await copyPriceList(db, ctx.tenantId, row.id);
    await audit(db, { ...actor(ctx), action: 'branch.create', entity: 'branch', entityId: row.id, after: row });
    reply.status(201);
    return row;
  }));

  app.put('/branches/:id', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = branchBody.parse(req.body);
    const before = (await db.query('SELECT * FROM branches WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Branch not found');
    if (b.chairs > before.chairs) await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'chairs', b.chairs - before.chairs);
    const after = (await db.query('UPDATE branches SET name = $2, city = $3, chairs = $4, address = $5, phone = $6 WHERE id = $1 RETURNING *', [id, b.name, b.city ?? null, b.chairs, b.address || null, b.phone || null])).rows[0];
    await audit(db, { ...actor(ctx), action: 'branch.update', entity: 'branch', entityId: id, before, after });
    return after;
  }));

  // ── Subscription (FR-SUB-01..05) — owner only
  app.get('/subscription', clinic({ ownerOnly: true }, async (db, ctx) => {
    const s = (await db.query(`
      SELECT s.*, pv.package_id, pv.name_ar, pv.name_en, pv.prices
        FROM subscriptions s JOIN package_versions pv ON pv.id = s.package_version_id WHERE s.tenant_id = $1`, [ctx.tenantId])).rows[0];
    const addons = (await db.query(`
      SELECT sa.id, sa.quantity, a.code, a.name_ar, a.name_en, a.module_code, a.limit_key, a.limit_amount
        FROM subscription_addons sa JOIN addons a ON a.id = sa.addon_id WHERE sa.tenant_id = $1 AND sa.is_active`, [ctx.tenantId])).rows;
    return {
      state: s.state, access: ctx.ent.access, billing_cycle: s.billing_cycle, currency: s.currency,
      trial_ends_at: s.trial_ends_at, renewal_date: s.current_period_end,
      grace_ends_at: s.past_due_since ? new Date(new Date(s.past_due_since).getTime() + s.grace_days * 86_400_000) : null,
      package: { id: s.package_id, name_ar: s.name_ar, name_en: s.name_en, prices: s.prices },
      pending_downgrade: s.pending_package_version_id,
      addons,
      limits: ctx.ent.limits,
      usage: await usage(db, ctx.tenantId),
      invoices: [], // TODO(FR-SUB-05): billing ledger
    };
  }));

  // FR-SUB-02/03: upgrade at once; downgrade at renewal, with the impact shown first.
  app.post('/subscription/change-package', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ package_id: z.string().uuid(), confirm: z.boolean().default(false) }).parse(req.body);
    const [target] = await packageView(db, `p.id = $1 AND NOT p.is_archived AND p.visibility <> 'hidden'`, [b.package_id]);
    if (!target) throw notFound('Package not found');
    const newModules = new Set<string>(target.modules);
    const lost = [...ctx.ent.modules].filter((m) => !newModules.has(m));
    const u = await usage(db, ctx.tenantId);
    const overLimits = Object.entries(target.limits as Record<string, number | null>)
      .filter(([k, max]) => max !== null && (u as Record<string, number>)[k] > max).map(([k, max]) => ({ limit: k, max, current: (u as Record<string, number>)[k] }));
    if (overLimits.length) throw conflict('over_limits', 'Reduce usage before moving to this package', { overLimits });

    if (lost.length) {
      const affectedRoles = (await db.query(
        `SELECT DISTINCT r.id, r.name_ar, r.name_en FROM roles r JOIN role_modules rm ON rm.role_id = r.id WHERE rm.module_code = ANY($1::text[])`, [lost])).rows;
      if (!b.confirm) {
        return { applied: false, kind: 'downgrade', effective: 'renewal', lost_modules: lost, affected_roles: affectedRoles,
          note: 'Data of lost modules is kept read-only for 90 days' };
      }
      await db.query('UPDATE subscriptions SET pending_package_version_id = $2, updated_at = now() WHERE tenant_id = $1', [ctx.tenantId, target.version_id]);
      await audit(db, { ...actor(ctx), action: 'subscription.downgrade_scheduled', entity: 'subscription', entityId: ctx.tenantId, after: { package_version_id: target.version_id, lost } });
      return { applied: false, kind: 'downgrade', effective: 'renewal', lost_modules: lost, affected_roles: affectedRoles };
    }
    // TODO(FR-SUB-02): prorated charge through the payment provider.
    await db.query('UPDATE subscriptions SET package_version_id = $2, pending_package_version_id = NULL, updated_at = now() WHERE tenant_id = $1', [ctx.tenantId, target.version_id]);
    await audit(db, { ...actor(ctx), action: 'subscription.upgrade', entity: 'subscription', entityId: ctx.tenantId, after: { package_version_id: target.version_id } });
    return { applied: true, kind: 'upgrade', effective: 'now' };
  }));

  app.post('/subscription/addons', clinic({ ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = z.object({ addon_code: z.string(), quantity: z.number().int().min(1).max(100).default(1) }).parse(req.body);
    const a = (await db.query(`SELECT * FROM addons WHERE code = $1 AND is_active AND audience = (SELECT kind FROM tenants WHERE id = $2)`, [b.addon_code, ctx.tenantId])).rows[0];
    if (!a) throw notFound('Add-on not found');
    if (a.module_code && ctx.ent.modules.has(a.module_code)) throw conflict('already_included', 'This module is already in your subscription');
    const row = (await db.query('INSERT INTO subscription_addons (tenant_id, addon_id, quantity) VALUES ($1,$2,$3) RETURNING id', [ctx.tenantId, a.id, b.quantity])).rows[0];
    await audit(db, { ...actor(ctx), action: 'subscription.addon_add', entity: 'addon', entityId: a.code, after: b });
    reply.status(201);
    return row;
  }));

  app.delete('/subscription/addons/:id', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const r = await db.query('UPDATE subscription_addons SET is_active = false WHERE id = $1 AND is_active RETURNING addon_id', [id]);
    if (!r.rowCount) throw notFound('Add-on not found');
    await audit(db, { ...actor(ctx), action: 'subscription.addon_remove', entity: 'subscription_addon', entityId: id });
    return { ok: true };
  }));

  // ── Audit log: the owner can search and export (FR-SEC-03)
  app.get('/audit', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const q = z.object({
      action: z.string().optional(), entity: z.string().optional(), entity_id: z.string().optional(), actor_id: z.string().uuid().optional(),
      from: z.coerce.date().optional(), to: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(1000).default(100),
      format: z.enum(['json', 'csv']).default('json'),
    }).parse(req.query);
    const { rows } = await db.query(`
      SELECT id, at, actor_kind, actor_id, action, entity, entity_id, before, after, reason, via_support FROM audit_log
       WHERE tenant_id = $1 AND ($2::text IS NULL OR action LIKE $2 || '%') AND ($3::text IS NULL OR entity = $3)
         AND ($4::text IS NULL OR entity_id = $4) AND ($5::uuid IS NULL OR actor_id = $5)
         AND ($6::timestamptz IS NULL OR at >= $6) AND ($7::timestamptz IS NULL OR at <= $7)
       ORDER BY at DESC, id DESC LIMIT $8`,
      [ctx.tenantId, q.action ?? null, q.entity ?? null, q.entity_id ?? null, q.actor_id ?? null, q.from ?? null, q.to ?? null, q.limit]);
    if (q.format === 'json') return rows;
    const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const head = 'at,actor_kind,actor_id,action,entity,entity_id,before,after,reason';
    return [head, ...rows.map((r) => [r.at.toISOString(), r.actor_kind, r.actor_id, r.action, r.entity, r.entity_id,
      r.before && JSON.stringify(r.before), r.after && JSON.stringify(r.after), r.reason].map(esc).join(','))].join('\n');
  }));

  // FR-ACC-03: the owner gives platform support time-limited access, read-only unless they say otherwise.
  app.get('/support-consent', clinic({ ownerOnly: true }, async (db) => {
    const active = (await db.query(
      `SELECT id, scope, expires_at, created_at FROM support_consents WHERE revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`)).rows[0] ?? null;
    const sessions = (await db.query(
      `SELECT a.at, a.reason, p.name AS agent FROM audit_log a LEFT JOIN platform_users p ON p.id = a.actor_id
        WHERE a.action = 'support.session_open' ORDER BY a.at DESC LIMIT 10`)).rows;
    const changes = (await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE via_support IS NOT NULL`)).rows[0].n;
    return { active, sessions, changes };
  }));
  app.post('/support-consent', clinic({ ownerOnly: true }, async (db, ctx, req, reply) => {
    if (ctx.support) throw forbidden('support_cannot_grant', 'Support cannot extend its own access');
    const { hours, scope } = z.object({ hours: z.number().int().min(1).max(72), scope: z.enum(['read', 'full']).default('read') }).parse(req.body);
    await db.query('UPDATE support_consents SET revoked_at = now() WHERE revoked_at IS NULL');
    const row = (await db.query(
      `INSERT INTO support_consents (tenant_id, granted_by, expires_at, scope) VALUES ($1, $2, now() + make_interval(hours => $3), $4) RETURNING id, scope, expires_at`,
      [ctx.tenantId, ctx.userId, hours, scope])).rows[0];
    await audit(db, { ...actor(ctx), action: 'support.consent', entity: 'support_consent', entityId: row.id, after: { hours, scope } });
    reply.status(201);
    return row;
  }));
  app.delete('/support-consent', clinic({ ownerOnly: true }, async (db, ctx) => {
    if (ctx.support) throw forbidden('support_cannot_grant', 'Support cannot change its own access');
    const r = await db.query('UPDATE support_consents SET revoked_at = now() WHERE revoked_at IS NULL AND expires_at > now() RETURNING id');
    await db.query('UPDATE sessions SET revoked_at = now() WHERE support_user_id IS NOT NULL AND revoked_at IS NULL');
    if (r.rowCount) await audit(db, { ...actor(ctx), action: 'support.revoke', entity: 'support_consent', entityId: r.rows[0].id });
    return { ok: true };
  }));

  // ── FR-TRI-01: the setup checklist a new clinic works through. Each step is done by doing it.
  app.get('/setup', clinic({}, async (db, ctx) => {
    const r = (await db.query(`
      SELECT (SELECT bool_and(address IS NOT NULL AND phone IS NOT NULL) FROM branches WHERE tenant_id = $1 AND is_active) AS branches,
             EXISTS (SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action IN ('branch.create', 'branch.update')) AS chairs,
             EXISTS (SELECT 1 FROM price_list WHERE tenant_id = $1 AND price > 0) AS price_list,
             (SELECT count(*) FROM users WHERE tenant_id = $1 AND is_active) > 1 AS users,
             EXISTS (SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action IN ('role.create', 'role.update', 'role.clone', 'user.assignments')) AS roles,
             EXISTS (SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action = 'settings.reminders') AS templates,
             EXISTS (SELECT 1 FROM appointments WHERE tenant_id = $1 AND NOT is_demo) AS first_appointment,
             (SELECT setup_dismissed_at FROM tenants WHERE id = $1) AS dismissed_at,
             (SELECT count(*) FROM patients WHERE tenant_id = $1 AND is_demo)::int AS demo_patients,
             (SELECT state FROM subscriptions WHERE tenant_id = $1) AS state`, [ctx.tenantId])).rows[0];
    const steps = (['branches', 'chairs', 'price_list', 'users', 'roles', 'templates', 'first_appointment'] as const)
      .map((key) => ({ key, done: Boolean(r[key]) }));
    return { steps, done: steps.filter((x) => x.done).length, dismissed: Boolean(r.dismissed_at), demo_patients: r.demo_patients, trial: r.state === 'trial' };
  }));

  app.post('/setup/dismiss', clinic({ ownerOnly: true }, async (db, ctx) => {
    await db.query('UPDATE tenants SET setup_dismissed_at = now() WHERE id = $1', [ctx.tenantId]);
    return { ok: true };
  }));

  // ── FR-TRI-02: optional demo data, cleared in one click. Demo patients do not count against limits.
  app.post('/demo-data', clinic({ ownerOnly: true }, async (db, ctx) => {
    if ((await db.query('SELECT 1 FROM patients WHERE tenant_id = $1 AND is_demo LIMIT 1', [ctx.tenantId])).rowCount) throw conflict('demo_loaded', 'Demo data is already loaded');
    const br = (await db.query('SELECT id, timezone, chairs FROM branches WHERE tenant_id = $1 AND is_active ORDER BY created_at LIMIT 1', [ctx.tenantId])).rows[0];
    if (!br) throw badRequest('no_branch', 'Add a branch first');
    const dentist = (await db.query(
      `SELECT u.id FROM users u LEFT JOIN dentist_profiles d ON d.user_id = u.id
        WHERE u.tenant_id = $1 AND u.is_active ORDER BY (d.user_id IS NULL), u.is_owner DESC, u.created_at LIMIT 1`, [ctx.tenantId])).rows[0].id;
    const procs = (await db.query(`SELECT id, category, default_minutes FROM procedures WHERE tenant_id = $1 AND is_active ORDER BY code LIMIT 6`, [ctx.tenantId])).rows;
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ctx.tenantId]);
    let n = (await db.query('SELECT count(*)::int AS n FROM patients WHERE tenant_id = $1', [ctx.tenantId])).rows[0].n;
    let booked = 0;
    for (const [i, d] of DEMO_PATIENTS.entries()) {
      const p = (await db.query(
        `INSERT INTO patients (tenant_id, record_no, first_name, last_name, mobile, birth_date, sex, locale, is_demo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ar',true) RETURNING id`,
        [ctx.tenantId, String(++n).padStart(6, '0'), d[0], d[1], null, d[2], d[3]])).rows[0];
      await db.query('INSERT INTO patient_branches (tenant_id, patient_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [ctx.tenantId, p.id, br.id]);
      // Two visits a day for the next three days, in the branch's working morning.
      const pr = procs[i % Math.max(procs.length, 1)];
      const day = 1 + Math.floor(i / 2), hour = 10 + (i % 2) * 2;
      await db.query('SAVEPOINT demo');
      try {
        await db.query(
          `INSERT INTO appointments (tenant_id, branch_id, patient_id, dentist_id, chair, during, category, procedure_id, created_by, is_demo)
           SELECT $1,$2,$3,$4,$5, tstzrange(s, s + make_interval(mins => $8)), $6, $7, $9, true
             FROM (SELECT (date_trunc('day', now() AT TIME ZONE $10) + make_interval(days => $11, hours => $12)) AT TIME ZONE $10 AS s) x`,
          [ctx.tenantId, br.id, p.id, dentist, 1 + (i % Math.max(br.chairs, 1)), pr?.category ?? 'checkup', pr?.id ?? null, pr?.default_minutes ?? 30, ctx.userId, br.timezone, day, hour]);
        await db.query('RELEASE SAVEPOINT demo');
        booked++;
      } catch {
        await db.query('ROLLBACK TO SAVEPOINT demo'); // the slot is taken; the patient still shows
      }
    }
    await audit(db, { ...actor(ctx), action: 'demo.load', entity: 'tenant', entityId: ctx.tenantId, after: { patients: DEMO_PATIENTS.length, appointments: booked } });
    return { patients: DEMO_PATIENTS.length, appointments: booked };
  }));

  app.delete('/demo-data', clinic({ ownerOnly: true }, async (db, ctx) => {
    const ids = (await db.query('SELECT id FROM patients WHERE tenant_id = $1 AND is_demo', [ctx.tenantId])).rows.map((r) => r.id);
    if (!ids.length) return { patients: 0 };
    // Everything hanging off a demo patient goes with it; real records never point at demo patients.
    for (const q of [
      'DELETE FROM wallet_movements WHERE patient_id = ANY($1)',
      'DELETE FROM chart_notes WHERE patient_id = ANY($1)',
      'DELETE FROM consents WHERE patient_id = ANY($1)',
      'DELETE FROM prescriptions WHERE patient_id = ANY($1)',
      'DELETE FROM charges WHERE patient_id = ANY($1)',
      'DELETE FROM invoices WHERE patient_id = ANY($1) AND original_invoice_id IS NOT NULL',
      'DELETE FROM invoices WHERE patient_id = ANY($1)',
      'DELETE FROM receipts WHERE patient_id = ANY($1)',
      'DELETE FROM appointments WHERE patient_id = ANY($1)',
    ]) await db.query(q, [ids]);
    await db.query('DELETE FROM patients WHERE id = ANY($1)', [ids]);
    await audit(db, { ...actor(ctx), action: 'demo.clear', entity: 'tenant', entityId: ctx.tenantId, after: { patients: ids.length } });
    return { patients: ids.length };
  }));
}
