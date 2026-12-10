/** Platform admin console API — FRD 3.1, 3.2, FR-SUB-06, FR-ROLE-05. */
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { platform } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { signToken } from '../lib/tokens.js';
import { LIMIT_KEYS, limitsSchema } from '../domain/limits.js';
import { validatePackageModules } from '../domain/package-rules.js';
import { loadCatalog } from '../services/access.js';
import { packageView } from '../services/packages.js';
import { runLifecycle } from '../services/lifecycle.js';

const priceSchema = z.object({
  currency: z.enum(['EGP', 'SAR', 'AED', 'USD']),
  cycle: z.enum(['monthly', 'yearly']),
  amount: z.number().nonnegative(),
});

const packageBody = z.object({
  slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
  audience: z.enum(['clinic', 'partner']),
  name_ar: z.string().min(1), name_en: z.string().min(1),
  tagline_ar: z.string().default(''), tagline_en: z.string().default(''),
  target_segment: z.string().default(''),
  trial_days: z.number().int().min(0).max(90).default(14),
  limits: limitsSchema,
  prices: z.array(priceSchema).min(1),
  yearly_discount_pct: z.number().min(0).max(100).default(0),
  modules: z.array(z.string()).min(1),
  display_order: z.number().int().default(0),
  recommended: z.boolean().default(false),
});
const packageUpdate = packageBody.omit({ slug: true, audience: true }).extend({
  apply_to_current: z.boolean().default(false),       // FR-PKG-10
});

async function assertValidModules(db: Db, audience: 'clinic' | 'partner', modules: string[]) {
  const violations = validatePackageModules(await loadCatalog(db), audience, modules);
  if (violations.length) throw badRequest('package_rules', 'The package breaks the module rules', violations);
}

async function insertVersion(db: Db, packageId: string, version: number, b: z.infer<typeof packageUpdate> | z.infer<typeof packageBody>) {
  const vId = (await db.query(
    `INSERT INTO package_versions (package_id, version, name_ar, name_en, tagline_ar, tagline_en, target_segment, trial_days, limits, prices, yearly_discount_pct)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [packageId, version, b.name_ar, b.name_en, b.tagline_ar, b.tagline_en, b.target_segment, b.trial_days,
     JSON.stringify(b.limits), JSON.stringify(b.prices), b.yearly_discount_pct])).rows[0].id;
  await db.query(
    'INSERT INTO package_version_modules (package_version_id, module_code) SELECT $1, unnest($2::text[])',
    [vId, [...new Set(b.modules)]]);
  return vId as string;
}

const reasonBody = z.object({ reason: z.string().min(3) });

export async function adminRoutes(app: FastifyInstance) {
  // ── Module catalog (FR-PKG-01..03)
  app.get('/modules', platform({}, async (db) => (await db.query(`
    SELECT m.*, coalesce(array_agg(d.requires_code) FILTER (WHERE d.requires_code IS NOT NULL), '{}') AS requires
      FROM modules m LEFT JOIN module_dependencies d ON d.module_code = m.code
     GROUP BY m.code ORDER BY m.sort_order`)).rows));

  app.put('/modules/:code', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { code } = req.params as { code: string };
    const b = z.object({
      domain: z.string(), name_ar: z.string(), name_en: z.string(), description: z.string().default(''),
      status: z.enum(['HAVE', 'NEW', 'BETA']), kind: z.enum(['core', 'optional', 'addon']),
      audience: z.enum(['clinic', 'partner']).default('clinic'), admin_enabled_only: z.boolean().default(false),
      requires: z.array(z.string()).default([]),
    }).parse(req.body);
    const before = (await db.query('SELECT * FROM modules WHERE code = $1', [code])).rows[0];
    await db.query(
      `INSERT INTO modules (code, domain, name_ar, name_en, description, status, kind, audience, admin_enabled_only)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (code) DO UPDATE SET domain=$2, name_ar=$3, name_en=$4, description=$5, status=$6, kind=$7, audience=$8, admin_enabled_only=$9`,
      [code, b.domain, b.name_ar, b.name_en, b.description, b.status, b.kind, b.audience, b.admin_enabled_only]);
    await db.query('DELETE FROM module_dependencies WHERE module_code = $1', [code]);
    for (const r of b.requires) await db.query('INSERT INTO module_dependencies VALUES ($1, $2)', [code, r]);
    // Reject dependency cycles.
    const cycle = (await db.query(`
      WITH RECURSIVE walk(code, path) AS (
        SELECT requires_code, ARRAY[module_code] FROM module_dependencies WHERE module_code = $1
        UNION ALL
        SELECT d.requires_code, w.path || d.module_code FROM module_dependencies d JOIN walk w ON d.module_code = w.code
         WHERE NOT d.module_code = ANY(w.path))
      SELECT 1 FROM walk WHERE code = $1 LIMIT 1`, [code])).rowCount;
    if (cycle) throw badRequest('dependency_cycle', 'Module dependencies form a cycle');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: before ? 'module.update' : 'module.create', entity: 'module', entityId: code, before, after: b });
    return { ok: true };
  }));

  // ── Package builder (FR-PKG-04..12)
  app.get('/packages', platform({}, async (db) => packageView(db, 'true', [])));

  app.post('/packages', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = packageBody.parse(req.body);
    await assertValidModules(db, b.audience, b.modules);
    const pkgId = (await db.query(
      'INSERT INTO packages (slug, audience, display_order, recommended) VALUES ($1,$2,$3,$4) RETURNING id',
      [b.slug, b.audience, b.display_order, b.recommended])).rows[0].id;
    const vId = await insertVersion(db, pkgId, 1, b);
    await db.query('UPDATE packages SET current_version_id = $2 WHERE id = $1', [pkgId, vId]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.create', entity: 'package', entityId: pkgId, after: b });
    reply.status(201);
    return (await packageView(db, 'p.id = $1', [pkgId]))[0];
  }));

  // Editing creates a new version; existing subscribers keep theirs until renewal (FR-PKG-10).
  app.put('/packages/:id', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = packageUpdate.parse(req.body);
    const [before] = await packageView(db, 'p.id = $1', [id]);
    if (!before) throw notFound('Package not found');
    await assertValidModules(db, before.audience, b.modules);
    const vId = await insertVersion(db, id, before.version + 1, b);
    await db.query('UPDATE packages SET current_version_id = $2, display_order = $3, recommended = $4 WHERE id = $1', [id, vId, b.display_order, b.recommended]);

    let moved = 0;
    if (b.apply_to_current) {
      const { rows } = await db.query(
        `UPDATE subscriptions s SET package_version_id = $2, updated_at = now()
           FROM package_versions pv WHERE pv.id = s.package_version_id AND pv.package_id = $1 AND s.state <> 'cancelled'
         RETURNING s.tenant_id`, [id, vId]);
      moved = rows.length;
      for (const r of rows) {
        await db.query(`INSERT INTO outbox (tenant_id, channel, template, recipient, payload)
                        SELECT $1, 'in_app', 'package_changed', u.id::text, $2 FROM users u WHERE u.tenant_id = $1 AND u.is_owner`,
          [r.tenant_id, JSON.stringify({ package: b.name_en, version: before.version + 1 })]);
      }
    }
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.update', entity: 'package', entityId: id, before, after: { ...b, moved } });
    return { ...(await packageView(db, 'p.id = $1', [id]))[0], subscribers_moved: moved };
  }));

  app.post('/packages/:id/clone', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9-]{2,40}$/) }).parse(req.body);
    const [src] = await packageView(db, 'p.id = $1', [id]);
    if (!src) throw notFound('Package not found');
    const pkgId = (await db.query('INSERT INTO packages (slug, audience, display_order) VALUES ($1,$2,$3) RETURNING id', [slug, src.audience, src.display_order + 1])).rows[0].id;
    const vId = await insertVersion(db, pkgId, 1, { ...src, name_en: `${src.name_en} (copy)`, name_ar: `${src.name_ar} (نسخة)`, apply_to_current: false });
    await db.query('UPDATE packages SET current_version_id = $2 WHERE id = $1', [pkgId, vId]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.clone', entity: 'package', entityId: pkgId, after: { from: id } });
    reply.status(201);
    return (await packageView(db, 'p.id = $1', [pkgId]))[0];
  }));

  // FR-PKG-11: published / hidden / private (direct link)
  app.post('/packages/:id/visibility', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { visibility } = z.object({ visibility: z.enum(['published', 'hidden', 'private']) }).parse(req.body);
    const token = visibility === 'private' ? randomBytes(12).toString('base64url') : null;
    const r = await db.query(
      `UPDATE packages SET visibility = $2, private_token = CASE WHEN $2 = 'private' THEN coalesce(private_token, $3) ELSE NULL END
        WHERE id = $1 AND NOT is_archived RETURNING private_token`, [id, visibility, token]);
    if (!r.rowCount) throw notFound('Package not found');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.visibility', entity: 'package', entityId: id, after: { visibility } });
    return { visibility, private_token: r.rows[0].private_token };
  }));

  app.post('/packages/:id/archive', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await db.query(`UPDATE packages SET is_archived = true, visibility = 'hidden' WHERE id = $1`, [id]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.archive', entity: 'package', entityId: id });
    return { ok: true };
  }));

  app.post('/packages/reorder', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { ids } = z.object({ ids: z.array(z.string().uuid()) }).parse(req.body);
    for (const [i, id] of ids.entries()) await db.query('UPDATE packages SET display_order = $2 WHERE id = $1', [id, i]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'package.reorder', entity: 'package', after: ids });
    return { ok: true };
  }));

  // ── Add-ons (FR-PKG-08) and coupons (FR-PKG-09)
  app.get('/addons', platform({}, async (db) => (await db.query('SELECT * FROM addons ORDER BY code')).rows));
  app.post('/addons', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = z.object({
      code: z.string().regex(/^[A-Z0-9-]{2,40}$/), name_ar: z.string(), name_en: z.string(),
      audience: z.enum(['clinic', 'partner']).default('clinic'),
      module_code: z.string().optional(), limit_key: z.enum(LIMIT_KEYS).optional(), limit_amount: z.number().int().positive().optional(),
      prices: z.array(priceSchema).min(1),
    }).refine((x) => !!x.module_code !== !!x.limit_key, 'An add-on is either a module or a limit').parse(req.body);
    const row = (await db.query(
      `INSERT INTO addons (code, name_ar, name_en, audience, module_code, limit_key, limit_amount, prices) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [b.code, b.name_ar, b.name_en, b.audience, b.module_code ?? null, b.limit_key ?? null, b.limit_amount ?? null, JSON.stringify(b.prices)])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'addon.create', entity: 'addon', entityId: row.id, after: b });
    reply.status(201);
    return row;
  }));

  app.get('/coupons', platform({}, async (db) => (await db.query('SELECT * FROM coupons ORDER BY valid_to DESC')).rows));
  app.post('/coupons', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = z.object({
      code: z.string().regex(/^[A-Z0-9]{3,30}$/), kind: z.enum(['percent', 'fixed']), value: z.number().positive(),
      currency: z.enum(['EGP', 'SAR', 'AED', 'USD']).optional(), valid_from: z.coerce.date(), valid_to: z.coerce.date(),
      usage_cap: z.number().int().positive().optional(), package_ids: z.array(z.string().uuid()).default([]),
    }).parse(req.body);
    const row = (await db.query(
      `INSERT INTO coupons (code, kind, value, currency, valid_from, valid_to, usage_cap, package_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [b.code, b.kind, b.value, b.currency ?? null, b.valid_from, b.valid_to, b.usage_cap ?? null, b.package_ids])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'coupon.create', entity: 'coupon', entityId: row.id, after: b });
    reply.status(201);
    return row;
  }));

  // ── Tenants (FR-SUB-06)
  app.get('/tenants', platform({}, async (db) => (await db.query(`
    SELECT t.id, t.name, t.kind, t.country, t.created_at,
           s.state, s.billing_cycle, s.currency, s.current_period_end AS renewal_date, s.trial_ends_at,
           pv.name_en AS package, pv.limits,
           (SELECT count(*) FROM branches b WHERE b.tenant_id = t.id AND b.is_active)::int AS branches,
           (SELECT count(*) FROM users u WHERE u.tenant_id = t.id AND u.is_active)::int AS staff_users,
           (SELECT count(*) FROM patients p WHERE p.tenant_id = t.id AND p.is_active)::int AS active_patients,
           CASE WHEN s.state IN ('active', 'past_due') THEN
             (SELECT CASE WHEN x->>'cycle' = 'yearly' THEN (x->>'amount')::numeric / 12 ELSE (x->>'amount')::numeric END
                FROM jsonb_array_elements(pv.prices) x
               WHERE x->>'currency' = s.currency AND x->>'cycle' = s.billing_cycle LIMIT 1)
             + coalesce((SELECT sum(sa.quantity * CASE WHEN x->>'cycle' = 'yearly' THEN (x->>'amount')::numeric / 12 ELSE (x->>'amount')::numeric END)
                  FROM subscription_addons sa JOIN addons a ON a.id = sa.addon_id, jsonb_array_elements(a.prices) x
                 WHERE sa.tenant_id = t.id AND sa.is_active AND x->>'currency' = s.currency AND x->>'cycle' = s.billing_cycle), 0)
           ELSE 0 END AS mrr,
           (SELECT json_build_object('until', c.expires_at, 'scope', c.scope) FROM support_consents c
             WHERE c.tenant_id = t.id AND c.revoked_at IS NULL AND c.expires_at > now() ORDER BY c.created_at DESC LIMIT 1) AS support
      FROM tenants t
      JOIN subscriptions s ON s.tenant_id = t.id
      JOIN package_versions pv ON pv.id = s.package_version_id
     ORDER BY t.created_at DESC`)).rows));

  app.post('/tenants/:id/extend-trial', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = reasonBody.extend({ days: z.number().int().min(1).max(90) }).parse(req.body);
    const r = await db.query(
      `UPDATE subscriptions SET trial_ends_at = greatest(coalesce(trial_ends_at, now()), now()) + make_interval(days => $2),
              current_period_end = greatest(coalesce(trial_ends_at, now()), now()) + make_interval(days => $2),
              state = 'trial', past_due_since = NULL, updated_at = now()
        WHERE tenant_id = $1 AND state IN ('trial', 'past_due', 'suspended') RETURNING trial_ends_at`, [id, b.days]);
    if (!r.rowCount) throw badRequest('not_in_trial', 'Only a trial (or a lapsed trial) can be extended');
    await audit(db, { tenantId: id, actorKind: 'platform', actorId: ctx.userId, action: 'subscription.extend_trial', entity: 'subscription', entityId: id, after: r.rows[0], reason: b.reason });
    return r.rows[0];
  }));

  app.post('/tenants/:id/suspend', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = reasonBody.parse(req.body);
    await db.query(`UPDATE subscriptions SET state = 'suspended', updated_at = now() WHERE tenant_id = $1 AND state <> 'cancelled'`, [id]);
    await audit(db, { tenantId: id, actorKind: 'platform', actorId: ctx.userId, action: 'subscription.suspend', entity: 'subscription', entityId: id, reason: b.reason });
    return { ok: true };
  }));

  app.post('/tenants/:id/change-package', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = reasonBody.extend({ package_id: z.string().uuid() }).parse(req.body);
    const [pkg] = await packageView(db, 'p.id = $1', [b.package_id]);
    if (!pkg) throw notFound('Package not found');
    const before = (await db.query('SELECT package_version_id FROM subscriptions WHERE tenant_id = $1', [id])).rows[0];
    await db.query('UPDATE subscriptions SET package_version_id = $2, pending_package_version_id = NULL, updated_at = now() WHERE tenant_id = $1', [id, pkg.version_id]);
    await audit(db, { tenantId: id, actorKind: 'platform', actorId: ctx.userId, action: 'subscription.change_package', entity: 'subscription', entityId: id, before, after: { package_version_id: pkg.version_id }, reason: b.reason });
    return { ok: true };
  }));

  // FR-ACC-03: support opens the clinic as its owner only inside a live consent; every step is logged as support.
  app.post('/tenants/:id/support-session', platform({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = reasonBody.parse(req.body);
    const c = (await db.query(
      `SELECT id, scope, expires_at FROM support_consents WHERE tenant_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
    if (!c) throw forbidden('no_support_consent', 'The clinic owner has not given support access');
    const owner = (await db.query('SELECT id FROM users WHERE tenant_id = $1 AND is_owner AND is_active ORDER BY created_at LIMIT 1', [id])).rows[0];
    const sid = (await db.query(
      `INSERT INTO sessions (tenant_id, user_id, kind, support_user_id, support_consent_id, expires_at) VALUES ($1, $2, 'tenant', $3, $4, $5) RETURNING id`,
      [id, owner.id, ctx.userId, c.id, c.expires_at])).rows[0].id;
    await audit(db, { tenantId: id, actorKind: 'platform', actorId: ctx.userId, action: 'support.session_open', entity: 'support_consent', entityId: c.id, after: { scope: c.scope }, reason: b.reason });
    return { token: await signToken({ sid, sub: owner.id, kind: 'tenant', tid: id }), scope: c.scope, until: c.expires_at };
  }));

  // FR-TRI-03: days before the trial ends when the owner is reminded.
  app.get('/settings', platform({}, async (db) => Object.fromEntries((await db.query('SELECT key, value FROM platform_settings')).rows.map((r) => [r.key, r.value]))));
  app.put('/settings', platform({ role: 'admin' }, async (db, ctx, req) => {
    const b = z.object({ trial_reminder_days: z.array(z.number().int().min(1).max(60)).max(5) }).parse(req.body);
    const days = [...new Set(b.trial_reminder_days)].sort((x, y) => y - x);
    await db.query(`INSERT INTO platform_settings VALUES ('trial_reminder_days', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(days)]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'platform.settings', entity: 'platform_settings', after: { trial_reminder_days: days } });
    return { trial_reminder_days: days };
  }));

  // Phase 2/3 prediction models: Admin-enabled per tenant.
  app.post('/tenants/:id/pilot-modules', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = reasonBody.extend({ module_code: z.string(), enabled: z.boolean() }).parse(req.body);
    const m = (await db.query('SELECT admin_enabled_only FROM modules WHERE code = $1', [b.module_code])).rows[0];
    if (!m?.admin_enabled_only) throw badRequest('not_a_pilot_module', 'Only pilot modules are enabled per clinic');
    if (b.enabled) await db.query('INSERT INTO tenant_module_grants VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, b.module_code]);
    else await db.query('DELETE FROM tenant_module_grants WHERE tenant_id = $1 AND module_code = $2', [id, b.module_code]);
    await audit(db, { tenantId: id, actorKind: 'platform', actorId: ctx.userId, action: 'tenant.pilot_module', entity: 'module', entityId: b.module_code, after: { enabled: b.enabled }, reason: b.reason });
    return { ok: true };
  }));

  // ── Default role templates (FR-ROLE-05): changes apply to new tenants only.
  app.get('/role-templates', platform({}, async (db) => (await db.query(`
    SELECT t.*, coalesce(array_agg(m.module_code) FILTER (WHERE m.module_code IS NOT NULL), '{}') AS modules
      FROM role_templates t LEFT JOIN role_template_modules m ON m.template_key = t.key
     GROUP BY t.key ORDER BY t.sort_order`)).rows));

  app.put('/role-templates/:key', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { key } = req.params as { key: string };
    const b = z.object({ modules: z.array(z.string()) }).parse(req.body);
    const t = (await db.query('SELECT is_owner FROM role_templates WHERE key = $1', [key])).rows[0];
    if (!t) throw notFound('Template not found');
    if (t.is_owner) throw badRequest('owner_fixed', 'The Clinic Owner holds every subscribed module');
    await db.query('DELETE FROM role_template_modules WHERE template_key = $1', [key]);
    await db.query('INSERT INTO role_template_modules SELECT $1, unnest($2::text[])', [key, b.modules]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'role_template.update', entity: 'role_template', entityId: key, after: b });
    return { ok: true };
  }));

  app.get('/leads', platform({}, async (db) => (await db.query('SELECT * FROM leads ORDER BY created_at DESC LIMIT 500')).rows));

  // Normally run by the scheduler; exposed for operations and tests.
  app.post('/jobs/lifecycle', platform({ role: 'admin' }, async (db, _ctx, req) => {
    const { now } = z.object({ now: z.coerce.date().optional() }).parse(req.body ?? {});
    return runLifecycle(db, now ?? new Date());
  }));
}
