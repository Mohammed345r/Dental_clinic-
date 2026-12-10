import { createHash, createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { adminToken, client, makeApp, signupClinic, staff, uniq } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';
import { processWebhooks } from '../src/services/webhooks.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const REDIRECT = 'https://app.example.com/holool/callback';
const form = (body: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(body).toString() });
const open = (tok: string) => ({
  get: async (u: string) => { const r = await app.inject({ method: 'GET', url: `/v1/open${u}`, headers: { authorization: `Bearer ${tok}` } }); return { status: r.statusCode, body: r.json() }; },
  post: async (u: string, b: unknown) => { const r = await app.inject({ method: 'POST', url: `/v1/open${u}`, headers: { authorization: `Bearer ${tok}` }, payload: b as object }); return { status: r.statusCode, body: r.json() }; },
});

async function registerApp(scopes: string[]) {
  const admin = client(app, await adminToken(app));
  const a = (await admin.post('/v1/admin/apps', { name: `Recall Pro ${uniq()}`, developer: 'Acme Health', website: 'https://app.example.com', description_ar: 'تذكير', description_en: 'Recalls',
    category: 'communication', redirect_uris: [REDIRECT], scopes, webhook_url: 'https://app.example.com/hooks' })).body;
  return { admin, a };
}

describe('open API and app marketplace (FR-API-01/02)', () => {
  it('certifies, installs with consent, exchanges codes with PKCE, reads by scope, sends signed webhooks and removes', async () => {
    const { admin, a } = await registerApp(['patients.read', 'patients.write', 'appointments.read', 'invoices.read']);
    expect(a.client_secret).toMatch(/^hol_cs_/);
    const t = await signupClinic(app, { package: 'pro', mode: 'paid' });
    const b = t.branchIds[0];
    const owner = client(app, t.token, b);

    // Not listed until certified (FR-API-02).
    expect((await owner.get('/v1/clinic/apps/marketplace')).body.some((x: any) => x.id === a.id)).toBe(false);
    await admin.post(`/v1/admin/apps/${a.id}/status`, { status: 'certified' });
    const listed = (await owner.get('/v1/clinic/apps/marketplace')).body.find((x: any) => x.id === a.id);
    expect(listed.scopes).toContain('patients.read');
    expect(listed.secret_hash).toBeUndefined();

    // Consent: what the app asks for and the events that follow from it; owner only.
    const q = `client_id=${a.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=${encodeURIComponent('patients.read appointments.read')}`;
    const c = (await owner.get(`/v1/clinic/oauth/consent?${q}`)).body;
    expect(c.scopes).toEqual(['patients.read', 'appointments.read']);
    expect(c.events).toContain('patient.created');
    expect(c.events).not.toContain('invoice.issued');
    const rec = await staff(app, t.token, 'receptionist', b);
    expect((await client(app, rec.token, b).get(`/v1/clinic/oauth/consent?${q}`)).status).toBe(403);
    expect((await owner.get(`/v1/clinic/oauth/consent?client_id=${a.client_id}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`)).body.error).toBe('invalid_redirect_uri');
    expect((await owner.get(`/v1/clinic/oauth/consent?client_id=${a.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=clinical.read`)).body.error).toBe('invalid_scope');

    // Authorize with PKCE, then exchange the code (as a form, per RFC 6749).
    const verifier = randomBytes(40).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const auth = (await owner.post('/v1/clinic/oauth/authorize', { client_id: a.client_id, redirect_uri: REDIRECT, scope: 'patients.read appointments.read', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256' })).body;
    const back = new URL(auth.redirect_to);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('xyz');
    const code = back.searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: a.client_id, client_secret: a.client_secret };
    expect((await form({ ...base, client_secret: 'nope' })).json().error).toBe('invalid_client');
    expect((await form({ ...base, code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier' })).json().error).toBe('invalid_grant');
    const tok = (await form({ ...base, code_verifier: verifier })).json();
    expect(tok).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'patients.read appointments.read' });
    expect((await form({ ...base, code_verifier: verifier })).json().error).toBe('invalid_grant'); // a code works once

    // Read within scope; outside it is refused.
    const api = open(tok.access_token);
    const me = (await api.get('/me')).body;
    expect(me.clinic.id).toBe(t.tenantId);
    expect(me.scopes).toEqual(['patients.read', 'appointments.read']);
    await owner.post('/v1/clinic/patients', { first_name: 'Hana', last_name: 'Adel', mobile: `+2012${uniq().padStart(8, '0').slice(-8)}` });
    const pts = (await api.get('/patients?limit=1')).body;
    expect(pts.data).toHaveLength(1);
    expect(pts.data[0].first_name).toBe('Hana');
    expect((await api.get('/invoices')).body.error).toBe('insufficient_scope');
    expect((await api.post('/patients', { branch_id: b, first_name: 'A', last_name: 'B' })).body.error).toBe('insufficient_scope');
    expect((await open('hol_at_nothing').get('/me')).status).toBe(401);
    expect((await api.get(`/appointments?from=2026-01-01T00:00:00Z&to=2026-12-31T00:00:00Z`)).body.error).toBe('range_too_long');

    // FR-API-01 webhooks: the new patient was queued, signed with the app's webhook secret.
    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fake = (async (url: string, init: RequestInit) => { seen.push({ url, headers: init.headers as Record<string, string>, body: init.body as string }); return new Response('ok'); }) as unknown as typeof fetch;
    await processWebhooks(fake);
    const mine = seen.filter((s) => JSON.parse(s.body).clinic_id === t.tenantId);
    expect(mine.map((s) => JSON.parse(s.body).event)).toEqual(['patient.created']);
    const [, ts, v1] = /t=(\d+),v1=([0-9a-f]+)/.exec(mine[0].headers['x-holool-signature'])!;
    expect(createHmac('sha256', a.webhook_secret).update(`${ts}.${mine[0].body}`).digest('hex')).toBe(v1);

    // Refresh tokens rotate: each works once.
    const r1 = (await form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: a.client_id, client_secret: a.client_secret })).json();
    expect(r1.access_token).toBeTruthy();
    expect((await form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: a.client_id, client_secret: a.client_secret })).json().error).toBe('invalid_grant');

    // The owner grants write access; the app registers a patient, which is audited and sent back as an event.
    const auth2 = (await owner.post('/v1/clinic/oauth/authorize', { client_id: a.client_id, redirect_uri: REDIRECT, scope: 'patients.read patients.write' })).body;
    const basic = Buffer.from(`${a.client_id}:${a.client_secret}`).toString('base64');
    const tok2 = (await app.inject({ method: 'POST', url: '/v1/oauth/token', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(auth2.redirect_to).searchParams.get('code')!, redirect_uri: REDIRECT }).toString() })).json();
    const made = await open(tok2.access_token).post('/patients', { branch_id: b, first_name: 'Karim', last_name: 'Nabil', mobile: `+2011${uniq().padStart(8, '0').slice(-8)}` });
    expect(made.status).toBe(201);
    expect((await owner.get(`/v1/clinic/patients/${made.body.id}`)).body.first_name).toBe('Karim');

    // FR-API-02: the owner sees what each app reaches and how much it is used, then removes it.
    const inst = (await owner.get('/v1/clinic/apps/installed')).body.find((x: any) => x.id === auth.installation_id);
    expect(inst.scopes).toEqual(['patients.read', 'patients.write']);
    expect(inst.requests).toBeGreaterThanOrEqual(3);
    expect(inst.delivered).toBe(1);
    expect((await owner.post(`/v1/clinic/apps/installed/${inst.id}/remove`)).status).toBe(200);
    expect((await open(tok2.access_token).get('/me')).status).toBe(401);
    expect((await owner.get('/v1/clinic/apps/installed')).body).toHaveLength(0);
  });

  it('suspending an app stops its tokens; narrowing its scopes narrows every clinic', async () => {
    const { admin, a } = await registerApp(['patients.read', 'appointments.read']);
    await admin.post(`/v1/admin/apps/${a.id}/status`, { status: 'certified' });
    const t = await signupClinic(app, { package: 'group', mode: 'paid' });
    const owner = client(app, t.token, t.branchIds[0]);
    const auth = (await owner.post('/v1/clinic/oauth/authorize', { client_id: a.client_id, redirect_uri: REDIRECT })).body;
    const tok = (await form({ grant_type: 'authorization_code', code: new URL(auth.redirect_to).searchParams.get('code')!, redirect_uri: REDIRECT, client_id: a.client_id, client_secret: a.client_secret })).json();
    expect(tok.scope).toBe('patients.read appointments.read');
    await admin.put(`/v1/admin/apps/${a.id}`, { name: 'Recall Pro', developer: 'Acme Health', redirect_uris: [REDIRECT], scopes: ['patients.read'] });
    expect((await open(tok.access_token).get('/me')).body.scopes).toEqual(['patients.read']);
    await admin.post(`/v1/admin/apps/${a.id}/status`, { status: 'suspended' });
    expect((await open(tok.access_token).get('/me')).status).toBe(401);
    const rotated = (await admin.post(`/v1/admin/apps/${a.id}/rotate-secret`)).body;
    expect(rotated.client_secret).not.toBe(a.client_secret);
    await withPlatform((db) => db.query('SELECT 1'));
  });

  it('documents itself, and the marketplace is a package module', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/v1/open/openapi.json' })).json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.webhooks)).toContain('appointment.status_changed');
    const t = await signupClinic(app, { package: 'basic', mode: 'paid' });
    expect((await client(app, t.token, t.branchIds[0]).get('/v1/clinic/apps/marketplace')).body.error).toBe('module_not_subscribed');
  });
});
