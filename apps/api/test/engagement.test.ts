import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { withPlatform, withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { devProvider, processOutbox } from '../src/services/outbox.js';
import { wallClock } from '../src/domain/time.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const TZ = 'Africa/Cairo';
/** Cairo date N days from now, and an instant on it. */
const day = (n: number) => wallClock(new Date(Date.now() + n * 86_400_000), TZ).ymd;
const at = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00+02:00`).toISOString();
const mobile = (tail = '') => `+2011${uniq().padStart(8, '0').slice(-8 + tail.length)}${tail}`;
const HOOK = { 'x-hook-secret': 'dev-inbound-secret' };

async function clinicSetup(pkg = 'pro', patientMobile = mobile()) {
  const t = await signupClinic(app, { package: pkg });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  await owner.put(`/v1/clinic/branches/${b}`, { name: 'Main', chairs: 2 });
  const hours = { [b]: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day: d, from: '08:00', to: '20:00' })) };
  expect((await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: hours })).status).toBe(200);
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'Adel', mobile: patientMobile, locale: 'en' })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  const book = (starts_at: string, extra: Record<string, unknown> = {}) =>
    owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: t.ownerId, chair: 1, starts_at, minutes: 30, ...extra });
  return { t, owner, b, patient, proc, book };
}

const outboxFor = (appointmentId: string) => withPlatform(async (db) =>
  (await db.query('SELECT template, status, send_after, channel, attempts, last_error, body FROM outbox WHERE appointment_id = $1 ORDER BY send_after', [appointmentId])).rows);
const makeDue = (where: string, params: unknown[]) => withPlatform((db) => db.query(`UPDATE outbox SET send_after = now() - interval '1 minute' WHERE ${where}`, params));

describe('reminders (FR-REM-01)', () => {
  it('a booking queues a confirmation now and reminders 48 h and 3 h before', async () => {
    const { book, owner, patient } = await clinicSetup();
    const start = at(day(5), '10:00');
    const a = (await book(start)).body;
    const rows = await outboxFor(a.id);
    expect(rows.map((r) => r.template)).toEqual(['appt_confirmation', 'appt_reminder', 'appt_reminder']);
    expect(rows.every((r) => r.status === 'pending' && r.channel === 'whatsapp')).toBe(true);
    expect(new Date(rows[1].send_after).getTime()).toBe(new Date(start).getTime() - 48 * 3_600_000);
    expect(new Date(rows[2].send_after).getTime()).toBe(new Date(start).getTime() - 3 * 3_600_000);
    const log = (await owner.get(`/v1/clinic/messages?patient_id=${patient.id}`)).body;
    expect(log.messages).toHaveLength(3);
    expect(log.messages[0].patient_name).toBe('Mona Adel');
  });

  it('the worker sends what is due, with the reply link, and counts it against the monthly limit (FR-REM-03)', async () => {
    const { book, owner, patient } = await clinicSetup();
    const a = (await book(at(day(5), '11:00'))).body;
    await processOutbox(500);
    const rows = await outboxFor(a.id);
    expect(rows[0]).toMatchObject({ template: 'appt_confirmation', status: 'sent' });
    expect(rows[0].body).toMatch(/Reply 1 to confirm/);
    expect(rows[0].body).toMatch(/\/r\/[A-Za-z0-9_-]{20,}/);
    expect(rows.slice(1).every((r) => r.status === 'pending')).toBe(true);
    expect(devProvider.sent.some((m) => m.to === patient.mobile && m.text.includes('Mona'))).toBe(true);
    const log = (await owner.get('/v1/clinic/messages')).body;
    expect(log.month).toMatchObject({ used: 1, limit: 5000 });
    expect((await owner.get('/v1/clinic/subscription')).body.usage.messages).toBe(1);
  });

  it('the reminder settings change the hours and channel of new bookings', async () => {
    const { book, owner } = await clinicSetup();
    expect((await owner.put('/v1/clinic/settings/reminders', { reminder_hours: [24], reminder_channel: 'sms' })).status).toBe(200);
    const a = (await book(at(day(5), '12:00'))).body;
    const rows = await outboxFor(a.id);
    expect(rows.map((r) => [r.template, r.channel])).toEqual([['appt_confirmation', 'sms'], ['appt_reminder', 'sms']]);
  });

  it('moving a visit replaces its messages; cancelling stops them and tells the patient', async () => {
    const { book, owner } = await clinicSetup();
    const a = (await book(at(day(5), '13:00'))).body;
    const moved = await owner.patch(`/v1/clinic/schedule/appointments/${a.id}`, { starts_at: at(day(6), '13:00') });
    expect(moved.status).toBe(200);
    let rows = await outboxFor(a.id);
    expect(rows.filter((r) => r.status === 'cancelled')).toHaveLength(3);
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(3);
    await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'cancelled', reason: 'Dentist ill' });
    rows = await outboxFor(a.id);
    expect(rows.filter((r) => r.status === 'pending').map((r) => r.template)).toEqual([]);
    const notice = await withPlatform(async (db) => (await db.query(`SELECT count(*)::int AS n FROM outbox WHERE template = 'appt_cancelled' AND patient_id = (SELECT patient_id FROM appointments WHERE id = $1)`, [a.id])).rows[0].n);
    expect(notice).toBe(1);
  });

  it('a reminder for a visit that no longer stands is skipped, not sent', async () => {
    const { book } = await clinicSetup();
    const a = (await book(at(day(5), '14:00'))).body;
    await withPlatform((db) => db.query(`UPDATE appointments SET status = 'no_show' WHERE id = $1`, [a.id]));
    await makeDue('appointment_id = $1', [a.id]);
    await processOutbox(500);
    expect((await outboxFor(a.id)).every((r) => r.status === 'skipped')).toBe(true);
  });

  it('a failed send is retried with backoff, then marked failed', async () => {
    const { book } = await clinicSetup('pro', mobile('0000'));
    const a = (await book(at(day(5), '15:00'))).body;
    await processOutbox(500);
    let [c] = await outboxFor(a.id);
    expect(c).toMatchObject({ status: 'pending', attempts: 1, last_error: 'gateway rejected the number' });
    expect(new Date(c.send_after).getTime()).toBeGreaterThan(Date.now());
    await withPlatform((db) => db.query(`UPDATE outbox SET attempts = 4, send_after = now() - interval '1 minute' WHERE appointment_id = $1 AND template = 'appt_confirmation'`, [a.id]));
    await processOutbox(500);
    [c] = await outboxFor(a.id);
    expect(c).toMatchObject({ status: 'failed', attempts: 5 });
  });

  it('stops at the package\'s monthly message limit (FR-REM-03)', async () => {
    const { t, book } = await clinicSetup('basic');
    await withPlatform((db) => db.query(
      `INSERT INTO outbox (tenant_id, channel, template, recipient, status, sent_at, counted) SELECT $1, 'sms', 'x', '+20100', 'sent', now(), true FROM generate_series(1, 1000)`, [t.tenantId]));
    const a = (await book(at(day(5), '16:00'))).body;
    await processOutbox(500);
    expect((await outboxFor(a.id))[0]).toMatchObject({ status: 'failed', last_error: 'limit_reached' });
  });

  it('a completed visit gets care instructions and a recall (FR-REM-01)', async () => {
    const { book, owner, proc, patient } = await clinicSetup();
    const a = (await book(at(day(-1), '10:00'), { procedure_id: proc('SCALE').id, minutes: 45 })).body;
    for (const s of ['arrived', 'in_chair', 'completed']) expect((await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: s })).status).toBe(200);
    const rows = await withPlatform(async (db) => (await db.query(`SELECT template, send_after FROM outbox WHERE patient_id = $1 AND template IN ('aftercare', 'recall')`, [patient.id])).rows);
    expect(rows.map((r) => r.template).sort()).toEqual(['aftercare', 'recall']);
    const recall = rows.find((r) => r.template === 'recall')!;
    expect(new Date(recall.send_after).getTime()).toBeGreaterThan(Date.now() + 150 * 86_400_000);
    // Booking again replaces the pending recall.
    await book(at(day(6), '10:00'));
    const st = await withPlatform(async (db) => (await db.query(`SELECT status FROM outbox WHERE patient_id = $1 AND template = 'recall'`, [patient.id])).rows[0].status);
    expect(st).toBe('cancelled');
  });
});

describe('patient replies (FR-REM-02)', () => {
  const token = async (id: string) => withPlatform(async (db) => (await db.query('SELECT reply_token FROM appointments WHERE id = $1', [id])).rows[0].reply_token as string);
  const pub = () => client(app);

  it('the link shows the visit and confirms, asks to reschedule, or cancels it', async () => {
    const { book, owner } = await clinicSetup();
    const a = (await book(at(day(5), '10:30'))).body;
    const tk = await token(a.id);
    const view = await pub().get(`/v1/public/visits/${tk}`);
    expect(view.body).toMatchObject({ status: 'booked', branch: 'Main', reschedule_requested: false });
    expect((await pub().post(`/v1/public/visits/${tk}`, { action: 'confirm' })).body.status).toBe('confirmed');
    expect((await pub().post(`/v1/public/visits/${tk}`, { action: 'confirm' })).status).toBe(200); // repeat is harmless
    const r = await pub().post(`/v1/public/visits/${tk}`, { action: 'reschedule' });
    expect(r.body.reschedule_requested).toBe(true);
    const appt = (await owner.get(`/v1/clinic/schedule/appointments?from=${at(day(5), '00:00')}&to=${at(day(6), '00:00')}`)).body.find((x: any) => x.id === a.id);
    expect(appt).toMatchObject({ status: 'confirmed', confirmed_via: 'link' });
    expect(appt.reschedule_requested_at).toBeTruthy();
    expect((await pub().post(`/v1/public/visits/${tk}`, { action: 'cancel' })).body.status).toBe('cancelled');
    expect((await outboxFor(a.id)).filter((x) => x.status === 'pending' && x.template.startsWith('appt_'))).toHaveLength(0);
    expect((await pub().get('/v1/public/visits/nope')).status).toBe(404);
  });

  it('a WhatsApp reply is matched to the visit it answers', async () => {
    const m = mobile();
    const { book, owner } = await clinicSetup('pro', m);
    const a = (await book(at(day(5), '17:00'))).body;
    await processOutbox(500); // the confirmation goes out
    const hook = (body: unknown, headers = HOOK) => app.inject({ method: 'POST', url: '/v1/hooks/inbound-message', payload: body as object, headers });
    expect((await hook({ channel: 'whatsapp', from: m, text: '1' }, { 'x-hook-secret': 'wrong' } as any)).statusCode).toBe(401);
    expect((await hook({ channel: 'whatsapp', from: m, text: 'what time?' })).json()).toMatchObject({ matched: true, understood: false });
    expect((await hook({ channel: 'whatsapp', from: m.slice(1), text: 'تأكيد' })).json()).toMatchObject({ matched: true, action: 'confirm' });
    expect((await hook({ channel: 'whatsapp', from: '+201999999999', text: '1' })).json()).toEqual({ matched: false });
    const appt = (await owner.get(`/v1/clinic/schedule/appointments?from=${at(day(5), '00:00')}&to=${at(day(6), '00:00')}`)).body.find((x: any) => x.id === a.id);
    expect(appt).toMatchObject({ status: 'confirmed', confirmed_via: 'reply' });
    expect((await hook({ channel: 'whatsapp', from: m, text: '2' })).json()).toMatchObject({ action: 'cancel' });
  });
});

describe('online booking (FR-BOOK-01..03)', () => {
  async function openBooking() {
    const s = await clinicSetup();
    const ob = (await s.owner.get('/v1/clinic/online-booking')).body;
    const slug = ob.link.split('/book/')[1];
    const exam = s.proc('EXAM');
    expect(ob.procedures.find((p: any) => p.code === 'EXAM').online_bookable).toBe(true);
    const put = await s.owner.put('/v1/clinic/online-booking', {
      settings: { enabled: true, slot_minutes: 15, buffer_minutes: 0, lead_hours: 2, horizon_days: 30, deposit: null },
      procedure_ids: [exam.id], dentist_ids: [s.t.ownerId],
    });
    expect(put.status).toBe(200);
    return { ...s, slug, exam };
  }
  const pub = () => client(app);

  it('is closed until the clinic opens it', async () => {
    const s = await clinicSetup();
    const slug = (await s.owner.get('/v1/clinic/online-booking')).body.link.split('/book/')[1];
    expect((await pub().get(`/v1/public/book/${slug}`)).body.branches).toEqual([]);
    expect((await pub().get('/v1/public/book/no-such-clinic')).status).toBe(404);
  });

  it('shows the bookable services and dentists, and free slots around existing visits', async () => {
    const { slug, exam, b, book, t } = await openBooking();
    const info = (await pub().get(`/v1/public/book/${slug}`)).body;
    expect(info.branches).toHaveLength(1);
    expect(info.branches[0].services.map((x: any) => x.id)).toEqual([exam.id]);
    expect(info.branches[0].dentists.map((x: any) => x.id)).toEqual([t.ownerId]);
    const d = day(4);
    await book(at(d, '10:00')); // 10:00–10:30 at the clinic
    const slots = (await pub().get(`/v1/public/book/${slug}/slots?branch_id=${b}&procedure_id=${exam.id}&date=${d}`)).body as any[];
    const local = slots.map((x) => wallClock(new Date(x.starts_at), TZ).minutes);
    expect(local[0]).toBe(8 * 60);
    expect(local).toContain(9 * 60 + 30);    // EXAM is 20 min: 9:30–9:50
    expect(local).not.toContain(9 * 60 + 45); // 9:45–10:05 overlaps
    expect(local).not.toContain(10 * 60 + 15);
    expect(local).toContain(10 * 60 + 30);
    expect(local.at(-1)).toBe(19 * 60 + 30);
  });

  it('books a free slot onto the schedule, links the patient by mobile, and starts the reminders', async () => {
    const { slug, exam, b, owner } = await openBooking();
    const d = day(4);
    const slots = (await pub().get(`/v1/public/book/${slug}/slots?branch_id=${b}&procedure_id=${exam.id}&date=${d}`)).body as any[];
    const m = mobile();
    const body = { branch_id: b, procedure_id: exam.id, starts_at: slots[3].starts_at, first_name: 'Omar', last_name: 'Hassan', mobile: m, locale: 'en' };
    const r = await pub().post(`/v1/public/book/${slug}`, body);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'booked', branch: 'Main' });
    expect(r.body.token).toBeTruthy();
    const day0 = at(d, '00:00'), day1 = new Date(new Date(day0).getTime() + 86_400_000).toISOString();
    const onSchedule = (await owner.get(`/v1/clinic/schedule/appointments?from=${day0}&to=${day1}`)).body.find((x: any) => x.source === 'online');
    expect(onSchedule).toMatchObject({ patient_name: 'Omar Hassan', status: 'booked' });
    expect((await outboxFor(onSchedule.id)).map((x) => x.template)[0]).toBe('appt_confirmation');
    // The same time again is refused; the same mobile books as the same patient.
    expect((await pub().post(`/v1/public/book/${slug}`, { ...body, mobile: mobile() })).status).toBe(409);
    expect((await pub().post(`/v1/public/book/${slug}`, { ...body, starts_at: slots[8].starts_at, first_name: 'O' })).status).toBe(201);
    const found = (await owner.get(`/v1/clinic/patients?q=${encodeURIComponent(m)}`)).body;
    expect(found).toHaveLength(1);
    expect(found[0].first_name).toBe('Omar');
  });

  it('refuses services that are not bookable, times that are not offered, and suspended clinics', async () => {
    const { slug, exam, b, proc, t } = await openBooking();
    const d = day(4);
    const base = { branch_id: b, first_name: 'A', last_name: 'B', mobile: mobile() };
    expect((await pub().post(`/v1/public/book/${slug}`, { ...base, procedure_id: proc('IMPL').id, starts_at: at(d, '10:00') })).body.error).toBe('not_bookable');
    expect((await pub().post(`/v1/public/book/${slug}`, { ...base, procedure_id: exam.id, starts_at: at(d, '10:07') })).status).toBe(409);
    expect((await pub().post(`/v1/public/book/${slug}`, { ...base, procedure_id: exam.id, starts_at: at(d, '21:00') })).status).toBe(409);
    await withPlatform((db) => db.query(`UPDATE subscriptions SET state = 'suspended' WHERE tenant_id = $1`, [t.tenantId]));
    expect((await pub().get(`/v1/public/book/${slug}`)).body.error).toBe('booking_closed');
  });
});

describe('isolation of messages', () => {
  it('a clinic sees only its own message log', async () => {
    const a = await clinicSetup();
    await a.book(at(day(5), '09:00'));
    const b = await clinicSetup();
    expect((await b.owner.get('/v1/clinic/messages')).body.messages).toHaveLength(0);
    const leaked = await withTenant(b.t.tenantId, async (db) => (await db.query('SELECT count(*)::int AS n FROM outbox WHERE tenant_id = $1', [a.t.tenantId])).rows[0].n);
    expect(leaked).toBe(0);
  });
});
