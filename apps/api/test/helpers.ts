import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

export async function makeApp() { return buildApp(); }

let n = 0;
export function uniq() { n++; return `${Date.now().toString().slice(-6)}${n}${Math.floor(Math.random() * 90 + 10)}`; }

export function client(app: FastifyInstance, token?: string, branch?: string) {
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({
      method, url, payload: body as object | undefined,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(branch ? { 'x-branch-id': branch } : {}) },
    });
    const text = res.body;
    let json: any;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.statusCode, body: json };
  };
  return {
    get: (u: string) => call('GET', u), post: (u: string, b?: unknown) => call('POST', u, b ?? {}),
    put: (u: string, b?: unknown) => call('PUT', u, b ?? {}), patch: (u: string, b?: unknown) => call('PATCH', u, b ?? {}),
    del: (u: string) => call('DELETE', u),
  };
}

export async function signupClinic(app: FastifyInstance, opts: { package?: string; branches?: number; mode?: 'trial' | 'paid'; country?: 'EG' | 'SA' | 'AE' } = {}) {
  const id = uniq();
  const res = await client(app).post('/v1/public/signup', {
    package: opts.package ?? 'basic', mode: opts.mode ?? 'trial', currency: ({ SA: 'SAR', AE: 'AED' } as Record<string, string>)[opts.country ?? ''] ?? 'EGP', cycle: 'monthly',
    clinicName: `Clinic ${id}`, country: opts.country ?? 'EG', ownerName: `Owner ${id}`, mobile: `+2010${id.padStart(8, '0').slice(-8)}`,
    email: `owner${id}@test.local`, password: 'owner-pass-123', branches: opts.branches ?? 1, locale: 'en',
  });
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.body)}`);
  return res.body as { tenantId: string; ownerId: string; branchIds: string[]; token: string };
}

/** Invite a staff user with a role template key and sign them in. */
export async function staff(app: FastifyInstance, ownerToken: string, templateKey: string, branchId: string) {
  const owner = client(app, ownerToken);
  const roles = (await owner.get('/v1/clinic/roles')).body as { id: string; template_key: string }[];
  const role = roles.find((r) => r.template_key === templateKey)!;
  const id = uniq();
  const email = `staff${id}@test.local`;
  const inv = await owner.post('/v1/clinic/users', { name: `Staff ${id}`, email, assignments: [{ branch_id: branchId, role_id: role.id }] });
  if (inv.status !== 201) throw new Error(`invite failed: ${JSON.stringify(inv.body)}`);
  await client(app).post('/v1/auth/accept-invite', { token: inv.body.invite_token, password: 'staff-pass-123' });
  const login = await client(app).post('/v1/auth/login', { login: email, password: 'staff-pass-123' });
  return { userId: inv.body.id as string, token: login.body.token as string, roleId: role.id };
}

export async function adminToken(app: FastifyInstance) {
  return (await client(app).post('/v1/auth/admin/login', { login: 'admin@test.local', password: 'admin-pass-123' })).body.token as string;
}

export { randomUUID };
