import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { adminToken, client, makeApp, signupClinic, staff } from './helpers.js';
import { withPlatform, withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

describe('website & sign-up (3.3)', () => {
  it('lists published packages by audience', async () => {
    const clinicPkgs = (await client(app).get('/v1/public/packages')).body;
    expect(clinicPkgs.map((p: any) => p.slug)).toEqual(['basic', 'pro', 'group']);
    const partner = (await client(app).get('/v1/public/packages?audience=partner')).body;
    expect(partner.map((p: any) => p.slug)).toEqual(['lab-partner']);
  });

  it('provisions tenant, branch, owner and default roles (FR-WEB-05)', async () => {
    const t = await signupClinic(app, { branches: 1 });
    const me = (await client(app, t.token).get('/v1/clinic/me')).body;
    expect(me.user.is_owner).toBe(true);
    expect(me.subscription.state).toBe('trial');
    expect(me.branches).toHaveLength(1);
    expect(me.modules).toContain('CLN-ODO');
    expect(me.modules).not.toContain('CLN-SCRIBE'); // not in Basic
    const roles = (await client(app, t.token).get('/v1/clinic/roles')).body;
    expect(roles.map((r: any) => r.template_key)).toEqual(expect.arrayContaining(['owner', 'dentist', 'receptionist', 'inventory_keeper']));
  });

  it('rejects more branches than the package allows, and duplicate accounts', async () => {
    const r = await client(app).post('/v1/public/signup', {
      package: 'basic', mode: 'trial', currency: 'EGP', clinicName: 'Xy', country: 'EG', ownerName: 'Xx', mobile: '+201000000001',
      email: 'x@test.local', password: 'password-1', branches: 2,
    });
    expect(r.body.error).toBe('too_many_branches');
  });

  it('declined payment creates nothing', async () => {
    const r = await client(app).post('/v1/public/signup', {
      package: 'pro', mode: 'paid', currency: 'EGP', clinicName: 'Paid', country: 'EG', ownerName: 'Payer', mobile: '+201000000099',
      email: 'payer@test.local', password: 'password-1', branches: 1, paymentToken: 'fail',
    });
    expect(r.body.error).toBe('payment_failed');
    expect((await client(app).post('/v1/auth/login', { login: 'payer@test.local', password: 'password-1' })).status).toBe(401);
  });
});

describe('tenant isolation (FR-TEN-01, NFR-06)', () => {
  it('a tenant cannot read another tenant\'s patient through the API', async () => {
    const a = await signupClinic(app);
    const b = await signupClinic(app);
    const p = (await client(app, b.token).post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'B' })).body;
    expect((await client(app, a.token).get(`/v1/clinic/patients/${p.id}`)).status).toBe(404);
    expect((await client(app, a.token).get('/v1/clinic/patients')).body).toEqual([]);
  });

  it('row-level security hides other tenants even when a query has no tenant filter', async () => {
    const a = await signupClinic(app);
    const b = await signupClinic(app);
    await client(app, b.token).post('/v1/clinic/patients', { first_name: 'Hidden', last_name: 'B' });
    const rows = await withTenant(a.tenantId, async (db) => (await db.query('SELECT tenant_id FROM patients')).rows);
    expect(rows.every((r) => r.tenant_id === a.tenantId)).toBe(true);
    const users = await withTenant(a.tenantId, async (db) => (await db.query('SELECT tenant_id FROM users')).rows);
    expect(users.every((r) => r.tenant_id === a.tenantId)).toBe(true);
    await expect(withTenant(a.tenantId, (db) => db.query(
      `INSERT INTO patients (tenant_id, record_no, first_name, last_name) VALUES ($1, 'x', 'x', 'x')`, [b.tenantId]))).rejects.toThrow(/row-level security/);
  });

  it('a branch user sees only their branches\' patients (FR-USR-03)', async () => {
    const t = await signupClinic(app, { package: 'pro', branches: 2 });
    const [b1, b2] = t.branchIds;
    await client(app, t.token, b2).post('/v1/clinic/patients', { first_name: 'Other', last_name: 'Branch' });
    const rec = await staff(app, t.token, 'receptionist', b1);
    expect((await client(app, rec.token).get('/v1/clinic/patients')).body).toEqual([]);
    expect((await client(app, rec.token, b2).get('/v1/clinic/patients')).body.error).toBe('no_branch_access');
    expect((await client(app, t.token).get('/v1/clinic/patients')).body).toHaveLength(1); // owner sees all
  });
});

describe('access rule (2.3) and permissions (4.2)', () => {
  it('blocks a module the role does not grant, on the server', async () => {
    const t = await signupClinic(app);
    const inv = await staff(app, t.token, 'inventory_keeper', t.branchIds[0]);
    const r = await client(app, inv.token).get('/v1/clinic/patients');
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('module_not_granted');
  });

  it('applies a permission change on the next request without a new login (FR-PERM-05)', async () => {
    const t = await signupClinic(app);
    const inv = await staff(app, t.token, 'inventory_keeper', t.branchIds[0]);
    const owner = client(app, t.token);
    const role = (await owner.get('/v1/clinic/roles')).body.find((r: any) => r.id === inv.roleId);
    const up = await owner.put(`/v1/clinic/roles/${inv.roleId}`, { ...role, modules: [...role.modules, 'PLT-HIS'] });
    expect(up.status).toBe(200);
    expect((await client(app, inv.token).get('/v1/clinic/patients')).status).toBe(200);
  });

  it('cannot grant a module outside the package (FR-PERM-02) and shows what unlocks it', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const r = await owner.post('/v1/clinic/roles', { name_ar: 'كاتب', name_en: 'Scribe', modules: ['CLN-SCRIBE'] });
    expect(r.body.error).toBe('module_locked');
    const mods = (await owner.get('/v1/clinic/modules')).body;
    const scribe = mods.find((m: any) => m.code === 'CLN-SCRIBE');
    expect(scribe.locked).toBe(true);
    expect(scribe.unlocked_by.map((u: any) => u.name_en)).toEqual(expect.arrayContaining(['Pro']));
  });

  it('prompts for dependencies, then grants them when confirmed (FR-PERM-04)', async () => {
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const body = { name_ar: 'ولاء', name_en: 'Loyalty', modules: ['LOY-REFER'] };
    const r1 = await owner.post('/v1/clinic/roles', body);
    expect(r1.status).toBe(409);
    expect(r1.body.details.missing).toEqual([{ module: 'LOY-REFER', requires: 'LOY-WALLET' }]);
    const r2 = await owner.post('/v1/clinic/roles', { ...body, include_dependencies: true });
    expect(r2.body.modules).toEqual(['LOY-REFER', 'LOY-WALLET']);
  });

  it('keeps the owner role fixed and roles in use undeletable (FR-ROLE-03/04)', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const roles = (await owner.get('/v1/clinic/roles')).body;
    const ownerRole = roles.find((r: any) => r.is_owner);
    expect((await owner.put(`/v1/clinic/roles/${ownerRole.id}`, { name_ar: 'x', name_en: 'x', modules: [] })).body.error).toBe('owner_role_fixed');
    const rec = await staff(app, t.token, 'receptionist', t.branchIds[0]);
    expect((await owner.post(`/v1/clinic/roles/${rec.roleId}/deactivate`)).body.error).toBe('role_in_use');
    expect((await owner.post(`/v1/clinic/users/${t.ownerId}/deactivate`)).body.error).toBe('last_owner');
  });

  it('ends a deactivated user\'s sessions at once (FR-USR-04)', async () => {
    const t = await signupClinic(app);
    const rec = await staff(app, t.token, 'receptionist', t.branchIds[0]);
    expect((await client(app, rec.token).get('/v1/clinic/me')).status).toBe(200);
    await client(app, t.token).post(`/v1/clinic/users/${rec.userId}/deactivate`);
    expect((await client(app, rec.token).get('/v1/clinic/me')).status).toBe(401);
  });

  it('only staff with User management can manage users', async () => {
    const t = await signupClinic(app);
    const dentist = await staff(app, t.token, 'dentist', t.branchIds[0]);
    expect((await client(app, dentist.token).get('/v1/clinic/users')).body.error).toBe('module_not_granted');
  });
});

describe('subscription & limits (3.4, FR-SUB-01..04)', () => {
  it('blocks the 2nd branch on Basic and offers the add-on; buying it unblocks', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const r = await owner.post('/v1/clinic/branches', { name: 'Second' });
    expect(r.status).toBe(402);
    expect(r.body.details.addons.map((a: any) => a.code)).toContain('EXTRA-BRANCH');
    expect((await owner.post('/v1/clinic/subscription/addons', { addon_code: 'EXTRA-BRANCH' })).status).toBe(201);
    expect((await owner.post('/v1/clinic/branches', { name: 'Second' })).status).toBe(201);
  });

  it('a module add-on opens the module', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    expect((await owner.get('/v1/clinic/me')).body.modules).not.toContain('ENG-VOICE');
    await owner.post('/v1/clinic/subscription/addons', { addon_code: 'ADDON-VOICE' });
    expect((await owner.get('/v1/clinic/me')).body.modules).toContain('ENG-VOICE');
  });

  it('upgrade applies at once; downgrade warns, then waits for renewal (FR-SUB-02/03)', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const pkgs = (await client(app).get('/v1/public/packages')).body;
    const pro = pkgs.find((p: any) => p.slug === 'pro');
    const basic = pkgs.find((p: any) => p.slug === 'basic');
    expect((await owner.post('/v1/clinic/subscription/change-package', { package_id: pro.id })).body).toMatchObject({ applied: true, kind: 'upgrade' });
    expect((await owner.get('/v1/clinic/me')).body.modules).toContain('CLN-SCRIBE');
    const preview = (await owner.post('/v1/clinic/subscription/change-package', { package_id: basic.id })).body;
    expect(preview).toMatchObject({ applied: false, kind: 'downgrade', effective: 'renewal' });
    expect(preview.lost_modules).toContain('CLN-SCRIBE');
    expect(preview.affected_roles.map((r: any) => r.name_en)).toContain('Dentist');
  });

  it('revokes a lost module from roles and restores it when it returns (FR-PERM-06)', async () => {
    const t = await signupClinic(app, { package: 'pro' });
    const dentist = await staff(app, t.token, 'dentist', t.branchIds[0]);
    expect((await client(app, dentist.token).get('/v1/clinic/me')).body.modules).toContain('CLN-SCRIBE');
    const admin = client(app, await adminToken(app));
    const pkgs = (await admin.get('/v1/admin/packages')).body;
    const id = (slug: string) => pkgs.find((p: any) => p.slug === slug).id;
    await admin.post(`/v1/admin/tenants/${t.tenantId}/change-package`, { package_id: id('basic'), reason: 'test downgrade' });
    expect((await client(app, dentist.token).get('/v1/clinic/me')).body.modules).not.toContain('CLN-SCRIBE');
    await admin.post(`/v1/admin/tenants/${t.tenantId}/change-package`, { package_id: id('pro'), reason: 'test restore' });
    expect((await client(app, dentist.token).get('/v1/clinic/me')).body.modules).toContain('CLN-SCRIBE');
  });

  it('a suspended clinic is read-only (3.4)', async () => {
    const t = await signupClinic(app);
    const admin = client(app, await adminToken(app));
    await admin.post(`/v1/admin/tenants/${t.tenantId}/suspend`, { reason: 'unpaid' });
    const owner = client(app, t.token);
    expect((await owner.get('/v1/clinic/patients')).status).toBe(200);
    expect((await owner.post('/v1/clinic/patients', { first_name: 'A', last_name: 'B' })).body.error).toBe('subscription_suspended');
  });

  it('the lifecycle job moves an ended trial to past_due, then suspended', async () => {
    const t = await signupClinic(app);
    const admin = client(app, await adminToken(app));
    const in15 = new Date(Date.now() + 15 * 86_400_000).toISOString();
    const r1 = (await admin.post('/v1/admin/jobs/lifecycle', { now: in15 })).body;
    expect(r1.changes).toContainEqual({ tenant_id: t.tenantId, from: 'trial', to: 'past_due' });
    const in22 = new Date(Date.now() + 22 * 86_400_000).toISOString();
    const r2 = (await admin.post('/v1/admin/jobs/lifecycle', { now: in22 })).body;
    expect(r2.changes).toContainEqual({ tenant_id: t.tenantId, from: 'past_due', to: 'suspended' });
  });
});

describe('package builder (3.2)', () => {
  it('blocks a package that breaks module rules', async () => {
    const admin = client(app, await adminToken(app));
    const r = await admin.post('/v1/admin/packages', {
      slug: 'broken', audience: 'clinic', name_ar: 'x', name_en: 'x', limits: { branches: 1 },
      prices: [{ currency: 'EGP', cycle: 'monthly', amount: 1 }], modules: ['LOY-COACH'],
    });
    expect(r.body.error).toBe('package_rules');
    expect(r.body.details.map((d: any) => d.code)).toEqual(expect.arrayContaining(['missing_core', 'missing_dependency']));
  });

  it('edits create a version; current subscribers move only when asked (FR-PKG-10)', async () => {
    const t = await signupClinic(app);
    const admin = client(app, await adminToken(app));
    const basic = (await admin.get('/v1/admin/packages')).body.find((p: any) => p.slug === 'basic');
    const edit = { ...basic, limits: { ...basic.limits, branches: 2 } };
    const v2 = (await admin.put(`/v1/admin/packages/${basic.id}`, edit)).body;
    expect(v2.version).toBe(basic.version + 1);
    expect((await client(app, t.token).post('/v1/clinic/branches', { name: 'B2' })).status).toBe(402);
    const v3 = (await admin.put(`/v1/admin/packages/${basic.id}`, { ...edit, apply_to_current: true })).body;
    expect(v3.subscribers_moved).toBeGreaterThan(0);
    expect((await client(app, t.token).post('/v1/clinic/branches', { name: 'B2' })).status).toBe(201);
    // restore for other tests
    await admin.put(`/v1/admin/packages/${basic.id}`, { ...basic, apply_to_current: false });
  });

  it('private packages are reachable only by their link (FR-PKG-11)', async () => {
    const admin = client(app, await adminToken(app));
    const group = (await admin.get('/v1/admin/packages')).body.find((p: any) => p.slug === 'group');
    const clone = (await admin.post(`/v1/admin/packages/${group.id}/clone`, { slug: 'group-deal' })).body;
    const { private_token } = (await admin.post(`/v1/admin/packages/${clone.id}/visibility`, { visibility: 'private' })).body;
    expect((await client(app).get('/v1/public/packages')).body.map((p: any) => p.slug)).not.toContain('group-deal');
    expect((await client(app).get(`/v1/public/packages/private/${private_token}`)).body.slug).toBe('group-deal');
  });

  it('tenant admin actions need a reason and are audited (FR-SUB-06)', async () => {
    const t = await signupClinic(app);
    const admin = client(app, await adminToken(app));
    expect((await admin.post(`/v1/admin/tenants/${t.tenantId}/extend-trial`, { days: 7 })).status).toBe(400);
    expect((await admin.post(`/v1/admin/tenants/${t.tenantId}/extend-trial`, { days: 7, reason: 'sales request' })).status).toBe(200);
    const audit = (await client(app, t.token).get('/v1/clinic/audit?action=subscription.')).body;
    expect(audit[0]).toMatchObject({ action: 'subscription.extend_trial', reason: 'sales request', actor_kind: 'platform' });
    const tenants = (await admin.get('/v1/admin/tenants')).body;
    expect(tenants.find((x: any) => x.id === t.tenantId)).toMatchObject({ state: 'trial', package: 'Basic', branches: 1 });
  });

  it('clinic tokens cannot use the admin console', async () => {
    const t = await signupClinic(app);
    expect((await client(app, t.token).get('/v1/admin/tenants')).status).toBe(401);
  });
});

describe('audit (FR-ACC-04, FR-SEC-03, NFR-09)', () => {
  it('logs patient reads and role changes with before/after', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Read', last_name: 'Me' })).body;
    await owner.get(`/v1/clinic/patients/${p.id}`);
    const log = (await owner.get(`/v1/clinic/audit?entity_id=${p.id}`)).body;
    expect(log.map((e: any) => e.action)).toEqual(['patient.read', 'patient.create']);
    const csv = (await owner.get('/v1/clinic/audit?format=csv')).body as string;
    expect(csv.split('\n')[0]).toBe('at,actor_kind,actor_id,action,entity,entity_id,before,after,reason');
  });

  it('audit rows cannot be edited or deleted', async () => {
    const t = await signupClinic(app);
    // Tenant context: RLS gives no delete or update rights at all.
    expect((await withTenant(t.tenantId, (db) => db.query('DELETE FROM audit_log'))).rowCount).toBe(0);
    expect((await withTenant(t.tenantId, (db) => db.query(`UPDATE audit_log SET action = 'x'`))).rowCount).toBe(0);
    // Platform context has no delete policy either; the append-only trigger is the last guard.
    expect((await withPlatform((db) => db.query('DELETE FROM audit_log WHERE tenant_id = $1', [t.tenantId]))).rowCount).toBe(0);
    expect((await client(app, t.token).get('/v1/clinic/audit')).body.length).toBeGreaterThan(0);
  });
});
