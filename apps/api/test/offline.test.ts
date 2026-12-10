import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

describe('offline sync (FR-OFF-01/02)', () => {
  it('replays a change sent twice with the same key instead of doing it twice', async () => {
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Ola', last_name: 'Zaki' })).body;
    const send = (key: string, body: object) => app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/notes`, payload: body,
      headers: { authorization: `Bearer ${t.token}`, 'idempotency-key': key } });
    const a = await send('note-key-000001', { findings: 'Offline note one' });
    const b = await send('note-key-000001', { findings: 'Offline note one' });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(b.json()).toEqual(a.json());
    expect((await owner.get(`/v1/clinic/patients/${p.id}/notes`)).body).toHaveLength(1);
    // The same key on another change is refused rather than silently replayed.
    const other = await app.inject({ method: 'POST', url: '/v1/clinic/patients', payload: { first_name: 'A', last_name: 'B' },
      headers: { authorization: `Bearer ${t.token}`, 'idempotency-key': 'note-key-000001' } });
    expect(other.statusCode).toBe(409);
    // A failed change keeps no answer: sending it again after fixing it works.
    expect((await send('note-key-000002', { findings: '' })).statusCode).toBe(400);
    expect((await send('note-key-000002', { findings: 'Fixed' })).statusCode).toBe(201);
  });

  it('shows a conflict when the visit changed while the user was offline', async () => {
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Ali', last_name: 'Nabil' })).body;
    const b = t.branchIds[0];
    await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General',
      working_hours: { [b]: [0, 1, 2, 3, 4].map((day) => ({ day, from: '09:00', to: '17:00' })) } });
    const starts_at = new Date('2027-01-03T10:00:00+02:00').toISOString();
    const appt = (await owner.post('/v1/clinic/schedule/appointments', { patient_id: p.id, dentist_id: t.ownerId, chair: 1, starts_at, minutes: 30 })).body;
    expect((await owner.post(`/v1/clinic/schedule/appointments/${appt.id}/status`, { status: 'cancelled', reason: 'Patient called' })).status).toBe(200);
    const late = await owner.post(`/v1/clinic/schedule/appointments/${appt.id}/status`, { status: 'arrived', expected_status: 'booked' });
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ error: 'changed_elsewhere', details: { current: 'cancelled', wanted: 'arrived' } });
  });
});
