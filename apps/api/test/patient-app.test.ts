import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { withPlatform } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { devProvider } from '../src/services/outbox.js';
import { wallClock } from '../src/domain/time.js';
import { expirePoints } from '../src/services/loyalty.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { localStorage, setStorage } from '../src/lib/storage.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(pjoin(tmpdir(), 'holool-pa-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { setAiProvider(null); await app.close(); await pool.end(); });

const mobile = () => `+2012${uniq().padStart(8, '0').slice(-8)}`;
const day = (n: number) => wallClock(new Date(Date.now() + n * 86_400_000), 'Africa/Cairo').ymd;

async function signIn(m: string) {
  const pub = client(app);
  const start = await pub.post('/v1/patient/auth/start', { mobile: m, locale: 'en' });
  expect(start.status).toBe(200);
  const sms = [...devProvider.sent].reverse().find((x) => x.to === m)!;
  const code = sms.text.match(/(\d{6})/)![1];
  expect((await pub.post('/v1/patient/auth/verify', { challenge: start.body.challenge, code: '000000' === code ? '111111' : '000000' })).body.error).toBe('wrong_code');
  const v = await pub.post('/v1/patient/auth/verify', { challenge: start.body.challenge, code });
  expect(v.status).toBe(200);
  return Object.assign(client(app, v.body.token), { token: v.body.token as string });
}

async function clinicWithPatient(pkg = 'pro') {
  const t = await signupClinic(app, { package: pkg });
  const owner = client(app, t.token);
  const m = mobile();
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Hala', last_name: 'Samir', mobile: m, locale: 'en' })).body;
  return { t, owner, m, patient };
}

async function join(owner: ReturnType<typeof client>, patientId: string, me: ReturnType<typeof client>) {
  const inv = (await owner.post(`/v1/clinic/patients/${patientId}/app-invite`, {})).body;
  const token = inv.link.split('/app/join/')[1];
  const j = await me.post(`/v1/patient/join/${token}`);
  expect(j.status).toBe(200);
  expect((await me.post(`/v1/patient/join/${token}`)).status).toBe(404);
  return j.body.profile as string;
}

describe('patient app sign-in and profiles (FR-MOB-01..03)', () => {
  it('signs in with a one-time code, joins by invitation, and shows only what the package offers', async () => {
    const { owner, m, patient } = await clinicWithPatient('pro');
    const me = await signIn(m);
    expect((await me.get('/v1/patient/me')).body.profiles).toEqual([]);
    const link = await join(owner, patient.id, me);
    const prof = (await me.get('/v1/patient/me')).body.profiles[0];
    expect(prof).toMatchObject({ id: link, relation: 'self', name: 'Hala Samir' });
    expect(prof.features).toEqual(expect.arrayContaining(['booking', 'file', 'wallet', 'family', 'referrals']));

    // Basic package: no wallet in the app.
    const basic = await clinicWithPatient('basic');
    const me2 = await signIn(basic.m);
    const l2 = await join(basic.owner, basic.patient.id, me2);
    expect((await me2.get('/v1/patient/me')).body.profiles[0].features).not.toContain('wallet');
    expect((await me2.get(`/v1/patient/p/${l2}/wallet`)).body.error).toBe('feature_unavailable');

    // Another account cannot open the profile; a clinic token is not a patient token.
    const other = await signIn(mobile());
    expect((await other.get(`/v1/patient/p/${link}/home`)).status).toBe(404);
    expect((await owner.get('/v1/patient/me')).status).toBe(401);
    await me.post('/v1/patient/auth/logout');
    expect((await me.get('/v1/patient/me')).status).toBe(401);
  });

  it('joins from the clinic QR, matching an existing file by mobile and first name, and tags referrals', async () => {
    const { owner, m, patient, t } = await clinicWithPatient('pro');
    const slug = (await owner.get('/v1/clinic/online-booking')).body.link.split('/book/')[1];
    const me = await signIn(m);
    expect((await me.get(`/v1/patient/clinics/${slug}`)).body.slug).toBe(slug);
    const j = (await me.post(`/v1/patient/clinics/${slug}/join`, { first_name: 'hala', last_name: 'S' })).body;
    expect((await me.get(`/v1/patient/p/${j.profile}/home`)).body.patient.record_no).toBe(patient.record_no);

    const ref = (await me.get(`/v1/patient/p/${j.profile}/referral`)).body;
    expect(ref.code).toMatch(/^[A-Z2-9]{7}$/);
    const friend = await signIn(mobile());
    const fj = (await friend.post(`/v1/patient/clinics/${slug}/join`, { first_name: 'Nour', last_name: 'Ali', ref: ref.code })).body;
    expect(fj.profile).toBeTruthy();
    const pats = (await owner.get('/v1/clinic/patients?q=Nour')).body;
    const nour = (pats.patients ?? pats)[0];
    expect((await owner.get(`/v1/clinic/patients/${nour.id}/app`)).body.referral.referred_by.id).toBe(patient.id);
    expect(t.tenantId).toBeTruthy();
  });
});

describe('patient-reported medical entries (FR-MED-03..08)', () => {
  it('reads a lab report with AI, saves confirmed entries, and the clinic sees them as unverified alerts', async () => {
    const { owner, m, patient } = await clinicWithPatient('pro');
    const me = await signIn(m);
    const link = await join(owner, patient.id, me);
    const token = me.token;
    const r = await app.inject({ method: 'POST', url: '/v1/patient/entries/read?name=lab-hba1c.pdf', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf' }, payload: Buffer.from('%PDF-1.4 test') });
    expect(r.statusCode).toBe(200);
    const proposal = r.json();
    expect(proposal.ai).toBe(true);
    const hba1c = proposal.entries.find((e: any) => /hba1c/i.test(e.label));
    expect(hba1c.dental_alert).toBeTruthy();
    const save = await me.post('/v1/patient/entries', { entries: [{
      kind: hba1c.kind, label: hba1c.label, data: { value: hba1c.value, unit: hba1c.unit, dental_alert: hba1c.dental_alert }, file_ref: proposal.file_ref, via_ai: true,
    }, { kind: 'allergy', label: 'Penicillin', severity: 'high' }] });
    expect(save.status).toBe(201);

    const med = (await owner.get(`/v1/clinic/patients/${patient.id}/medical`)).body;
    const items = med.items ?? med;
    const reported = items.filter((i: any) => i.source === 'patient');
    expect(reported.map((i: any) => i.label).sort()).toEqual(['HbA1c', 'Penicillin'].sort());
    expect(med.alerts.find((x: any) => x.label === 'HbA1c')).toMatchObject({ alert: 'reported', source: 'patient', verified: false });
    expect(med.alerts.find((x: any) => x.label === 'Penicillin')).toMatchObject({ alert: 'allergy', source: 'patient' });
    // The dentist confirms it.
    const pen = reported.find((i: any) => i.label === 'Penicillin');
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/medical/${pen.id}/verify`)).status).toBe(200);

    // Turning sharing off removes them from the clinic; on brings them back.
    await me.put(`/v1/patient/p/${link}/privacy`, { share_medical: false });
    await me.patch(`/v1/patient/entries/${save.body.ids[1]}`, { detail: 'hives' });
    let after = (await owner.get(`/v1/clinic/patients/${patient.id}/medical`)).body;
    expect((after.items ?? after).filter((i: any) => i.source === 'patient' && i.is_active !== false)).toHaveLength(0);
    await me.put(`/v1/patient/p/${link}/privacy`, { share_medical: true });
    await me.patch(`/v1/patient/entries/${save.body.ids[1]}`, { hidden: false });
    after = (await owner.get(`/v1/clinic/patients/${patient.id}/medical`)).body;
    expect((after.items ?? after).filter((i: any) => i.source === 'patient').length).toBeGreaterThan(0);

    const file = await app.inject({ method: 'GET', url: `/v1/patient/entries/${save.body.ids[0]}/file`, headers: { authorization: `Bearer ${token}` } });
    expect(file.statusCode).toBe(200);
    expect(file.body.startsWith('%PDF')).toBe(true);
    const exp = (await me.get('/v1/patient/export')).body;
    expect(exp.entries).toHaveLength(2);
    expect(exp.clinics[0].patient.first_name).toBe('Hala');
  });
});

describe('booking, plans and visits from the app (FR-MOB-04)', () => {
  it('books a free slot, cancels it, and the clinic schedule shows it', async () => {
    const { owner, m, patient, t } = await clinicWithPatient('pro');
    const b = t.branchIds[0];
    const hours = { [b]: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day: d, from: '08:00', to: '20:00' })) };
    await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: hours });
    const exam = ((await owner.get('/v1/clinic/procedures')).body as any[]).find((p) => p.code === 'EXAM');
    await owner.put('/v1/clinic/online-booking', {
      settings: { enabled: true, slot_minutes: 15, buffer_minutes: 0, lead_hours: 2, horizon_days: 30, deposit: null },
      procedure_ids: [exam.id], dentist_ids: [t.ownerId],
    });
    const me = await signIn(m);
    const link = await join(owner, patient.id, me);
    const branches = (await me.get(`/v1/patient/p/${link}/booking`)).body;
    expect(branches[0].services.map((s: any) => s.id)).toContain(exam.id);
    const slots = (await me.get(`/v1/patient/p/${link}/booking/slots?branch_id=${b}&procedure_id=${exam.id}&date=${day(3)}`)).body;
    expect(slots.length).toBeGreaterThan(0);
    const booked = await me.post(`/v1/patient/p/${link}/booking`, { branch_id: b, procedure_id: exam.id, starts_at: slots[0].starts_at });
    expect(booked.status).toBe(201);
    expect((await me.post(`/v1/patient/p/${link}/booking`, { branch_id: b, procedure_id: exam.id, starts_at: slots[0].starts_at })).body.error).toBe('slot_taken');
    const visits = (await me.get(`/v1/patient/p/${link}/visits`)).body;
    expect(visits[0]).toMatchObject({ id: booked.body.id, can_change: true });
    expect((await me.post(`/v1/patient/p/${link}/visits/${booked.body.id}/cancel`)).body.status).toBe('cancelled');
    expect((await me.get(`/v1/patient/p/${link}/home`)).body.next).toEqual([]);
  });
});

describe('wallet, family, loyalty and referrals (FR-FAM, FR-RFP)', () => {
  it('earns points on payment, rewards the referrer, shares a family, transfers, and expires points', async () => {
    const { owner, m, patient } = await clinicWithPatient('pro');
    await owner.put('/v1/clinic/settings/loyalty', {
      loyalty: { enabled: true, points_per_100: 5, points_per_visit: 0, points_per_review: 0, money_per_point: 1, expiry_days: 30 }, referral_reward: 50,
    });
    // Referred child of the payer.
    const kid = (await owner.post('/v1/clinic/patients', { first_name: 'Omar', last_name: 'Samir', mobile: mobile(), locale: 'en' })).body;
    const me = await signIn(m);
    const link = await join(owner, patient.id, me);
    const code = (await me.get(`/v1/patient/p/${link}/referral`)).body.code;
    await withPlatform((db) => db.query('UPDATE patients SET referred_by = (SELECT id FROM patients WHERE referral_code = $1) WHERE id = $2', [code, kid.id]));

    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    const rc = await owner.post(`/v1/clinic/patients/${kid.id}/receipts`, { payments: [{ method: 'cash', amount: 400 }] });
    expect(rc.status).toBe(201);
    // Kid: 20 points → 20 in the wallet (plus the 400 overpayment). Payer: 50 referral reward.
    const kidApp = (await owner.get(`/v1/clinic/patients/${kid.id}/app`)).body;
    expect(kidApp.points.points).toBe(20);
    let w = (await me.get(`/v1/patient/p/${link}/wallet`)).body;
    expect(w.available).toBe(50);
    expect(w.movements[0].kind).toBe('referral');
    expect((await me.get(`/v1/patient/p/${link}/referral`)).body.referred[0]).toMatchObject({ first_name: 'Omar', rewarded: true });
    expect((await owner.get('/v1/clinic/referral-program')).body.totals).toMatchObject({ referred: 1, converted: 1, paid: 50 });

    // Family: payer sees the kid's profile in the app.
    const fam = (await owner.post('/v1/clinic/families', { name: 'Samir', payer_patient_id: patient.id })).body;
    await owner.post(`/v1/clinic/families/${fam.id}/members`, { patient_id: kid.id });
    const profiles = (await me.get('/v1/patient/me')).body.profiles;
    expect(profiles.map((p: any) => p.relation).sort()).toEqual(['family', 'self']);
    const kidLink = profiles.find((p: any) => p.relation === 'family').id;
    const famView = (await me.get(`/v1/patient/p/${link}/family`)).body;
    expect(famView.family.payer).toBe(true);
    expect(famView.members.find((x: any) => x.first_name === 'Omar').points).toBe(20);

    const tr = await me.post(`/v1/patient/p/${link}/wallet/transfer`, { to: kidLink, amount: 30 });
    expect(tr.status).toBe(200);
    expect(tr.body.available).toBe(20);
    expect((await me.post(`/v1/patient/p/${link}/wallet/transfer`, { to: kidLink, amount: 999 })).body.error).toBe('wallet_insufficient');

    // Points expire after the clinic's window and take their money back.
    await withPlatform((db) => db.query("UPDATE loyalty_points SET expires_at = now() - interval '1 day' WHERE patient_id = $1", [kid.id]));
    expect(await withPlatform((db) => expirePoints(db, new Date()))).toBeGreaterThan(0);
    expect((await owner.get(`/v1/clinic/patients/${kid.id}/app`)).body.points.points).toBe(0);

    // Removing the kid from the family closes their profile in the payer's app.
    await owner.del(`/v1/clinic/families/${fam.id}/members/${kid.id}`);
    w = (await me.get('/v1/patient/me')).body;
    expect(w.profiles.map((p: any) => p.relation)).toEqual(['self']);
  });
});

describe('privacy (FR-MOB-06/07)', () => {
  it('records consents and data requests that the owner closes', async () => {
    const { owner, m, patient } = await clinicWithPatient('pro');
    const me = await signIn(m);
    const link = await join(owner, patient.id, me);
    await me.put(`/v1/patient/p/${link}/privacy`, { marketing: true, recording: false });
    expect((await me.get(`/v1/patient/p/${link}/privacy`)).body).toMatchObject({ marketing: true, recording: false, share_medical: true });
    expect((await me.post(`/v1/patient/p/${link}/data-requests`, { kind: 'export' })).status).toBe(201);
    expect((await me.post(`/v1/patient/p/${link}/data-requests`, { kind: 'export' })).body.existing).toBe(true);
    const list = (await owner.get('/v1/clinic/data-requests')).body;
    expect(list[0]).toMatchObject({ kind: 'export', status: 'open' });
    expect((await owner.post(`/v1/clinic/data-requests/${list[0].id}/close`, { status: 'done' })).status).toBe(200);

    const del = (await me.post('/v1/patient/me/delete')).body;
    expect(del.clinics_notified).toBe(1);
    expect((await me.get('/v1/patient/me')).status).toBe(401);
    expect((await owner.get('/v1/clinic/data-requests')).body[0].kind).toBe('deletion');
  });
});

describe('chat with the clinic (FRD 17, LOY-INBOX)', () => {
  it('joins the patient’s thread in the clinic inbox, and the clinic’s answer comes back to the app', async () => {
    const { owner, m, patient } = await clinicWithPatient('pro');
    const me = await signIn(m);
    const link = await join(owner, patient.id, me);
    expect((await me.get('/v1/patient/me')).body.profiles[0].features).toContain('chat');
    const sent = await me.post(`/v1/patient/p/${link}/chat`, { text: 'Can I come an hour later today?' });
    expect(sent.status).toBe(201);
    const conv = (await owner.get('/v1/clinic/inbox?channel=app')).body.conversations[0];
    expect(conv).toMatchObject({ patient_id: patient.id, unread: 1 });
    const v = (await owner.post(`/v1/clinic/inbox/${conv.id}/messages`, { body: 'Yes, 5 pm works.', channel: 'app' })).body;
    expect(v.reply_channels).toContain('app');
    const back = (await me.get(`/v1/patient/p/${link}/chat`)).body.messages;
    expect(back.map((x: any) => [x.kind, x.body])).toEqual([['in', 'Can I come an hour later today?'], ['out', 'Yes, 5 pm works.']]);
    // Staff notes never reach the patient.
    await owner.post(`/v1/clinic/inbox/${conv.id}/messages`, { body: 'Running late again', note: true });
    expect((await me.get(`/v1/patient/p/${link}/chat`)).body.messages).toHaveLength(2);
  });
});
