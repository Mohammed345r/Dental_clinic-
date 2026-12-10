import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { adminToken, client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

describe('support access with the owner\'s consent (FR-ACC-03)', () => {
  it('support needs a live consent, a read consent blocks writes, every change says it came from support', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const admin = client(app, await adminToken(app));
    const open = (reason = 'customer called about the schedule') => admin.post(`/v1/admin/tenants/${t.tenantId}/support-session`, { reason });

    expect((await open()).body.error).toBe('no_support_consent');

    expect((await owner.post('/v1/clinic/support-consent', { hours: 2, scope: 'read' })).status).toBe(201);
    const s1 = (await open()).body;
    expect(s1).toMatchObject({ scope: 'read' });
    const sup = client(app, s1.token);
    expect((await sup.get('/v1/clinic/me')).body.support).toMatchObject({ readOnly: true });
    expect((await sup.get('/v1/clinic/patients')).status).toBe(200);
    expect((await sup.post('/v1/clinic/patients', { first_name: 'A', last_name: 'B' })).body.error).toBe('support_read_only');
    // Support cannot grant or extend its own access, nor touch the owner's sign-in.
    expect((await sup.post('/v1/clinic/support-consent', { hours: 72, scope: 'full' })).status).toBe(403);
    expect((await sup.post('/v1/auth/2fa/setup')).status).toBe(403);

    const view = (await owner.get('/v1/clinic/support-consent')).body;
    expect(view.active).toMatchObject({ scope: 'read' });
    expect(view.sessions.length).toBe(1);

    // Full access: the change is recorded under the owner's name, marked as support's.
    await owner.post('/v1/clinic/support-consent', { hours: 1, scope: 'full' });
    expect((await sup.get('/v1/clinic/me')).status).toBe(401); // the earlier consent ended with its sessions
    const s2 = client(app, (await open()).body.token);
    const p = await s2.post('/v1/clinic/patients', { first_name: 'Support', last_name: 'Fix' });
    expect(p.status).toBe(201);
    const log = (await owner.get('/v1/clinic/audit?action=patient.create')).body;
    expect(log[0].via_support).toBeTruthy();
    expect((await owner.get('/v1/clinic/support-consent')).body.changes).toBeGreaterThan(0);

    // Revoking ends the open session at once.
    await owner.del('/v1/clinic/support-consent');
    expect((await s2.get('/v1/clinic/me')).status).toBe(401);
    expect((await open()).body.error).toBe('no_support_consent');
  });
});

describe('trial onboarding (FR-TRI-01..03)', () => {
  it('the setup checklist ticks itself as the owner works', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const s0 = (await owner.get('/v1/clinic/setup')).body;
    expect(s0.steps.map((x: { key: string }) => x.key)).toEqual(['branches', 'chairs', 'price_list', 'users', 'roles', 'templates', 'first_appointment']);
    expect(s0).toMatchObject({ trial: true, dismissed: false });
    const done = (k: string, s: { steps: { key: string; done: boolean }[] }) => s.steps.find((x) => x.key === k)!.done;
    expect(done('templates', s0)).toBe(false);

    await owner.put('/v1/clinic/settings/reminders', { reminder_hours: [24], reminder_channel: 'sms' });
    const proc = (await owner.get('/v1/clinic/procedures')).body[0];
    await owner.put(`/v1/clinic/procedures/${proc.id}/price`, { price: 350 });
    const s1 = (await owner.get('/v1/clinic/setup')).body;
    expect(done('price_list', s1)).toBe(true);

    await owner.post('/v1/clinic/setup/dismiss');
    expect((await owner.get('/v1/clinic/setup')).body.dismissed).toBe(true);
  });

  it('demo data loads once, does not count against the patient limit, and clears in one click', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const before = (await owner.get('/v1/clinic/subscription')).body;
    const loaded = (await owner.post('/v1/clinic/demo-data')).body;
    expect(loaded.patients).toBe(6);
    expect(loaded.appointments).toBeGreaterThan(0);
    expect((await owner.post('/v1/clinic/demo-data')).body.error).toBe('demo_loaded');
    expect((await owner.get('/v1/clinic/setup')).body).toMatchObject({ demo_patients: 6 });
    expect(done(await owner.get('/v1/clinic/setup'))).toBe(false); // demo visits are not the first appointment
    const after = (await owner.get('/v1/clinic/subscription')).body;
    expect(after.usage?.active_patients ?? 0).toBe(before.usage?.active_patients ?? 0);

    const real = (await owner.post('/v1/clinic/patients', { first_name: 'Real', last_name: 'Patient' })).body;
    expect((await owner.del('/v1/clinic/demo-data')).body).toEqual({ patients: 6 });
    const list = (await owner.get('/v1/clinic/patients')).body;
    const rows = Array.isArray(list) ? list : list.rows ?? list.items;
    expect(rows.map((p: { id: string }) => p.id)).toEqual([real.id]);
    expect((await owner.get('/v1/clinic/setup')).body.demo_patients).toBe(0);

    function done(r: { body: { steps: { key: string; done: boolean }[] } }) { return r.body.steps.find((x) => x.key === 'first_appointment')!.done; }
  });

  it('reminds the owner on the days the platform set, once each, and offers checkout', async () => {
    const t = await signupClinic(app);
    const admin = client(app, await adminToken(app));
    expect((await admin.put('/v1/admin/settings', { trial_reminder_days: [1, 7, 3, 3] })).body).toEqual({ trial_reminder_days: [7, 3, 1] });
    const ends = new Date((await withPlatform((db) => db.query('SELECT trial_ends_at FROM subscriptions WHERE tenant_id = $1', [t.tenantId]))).rows[0].trial_ends_at).getTime();
    const sent = async () => (await withPlatform((db) => db.query(
      `SELECT payload FROM outbox WHERE tenant_id = $1 AND template = 'trial_ending' ORDER BY created_at`, [t.tenantId]))).rows.map((r) => r.payload);
    const run = (daysLeft: number) => admin.post('/v1/admin/jobs/lifecycle', { now: new Date(ends - daysLeft * 86_400_000).toISOString() });

    await run(10);
    expect(await sent()).toHaveLength(0);
    await run(2.5); // the 7-day reminder was missed; only the nearest one goes out
    await run(2.4);
    let s = await sent();
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ days: 3 });
    expect(s[0].link).toMatch(/\/subscription$/);
    await run(0.5);
    s = await sent();
    expect(s.map((x) => x.days)).toEqual([3, 1]);
  });
});
