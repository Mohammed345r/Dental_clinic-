import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, staff } from './helpers.js';
import { withPlatform, withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

// Sunday 3 January 2027, Cairo is UTC+2 in winter.
const at = (hhmm: string, day = '2027-01-03') => new Date(`${day}T${hhmm}:00+02:00`).toISOString();
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

async function clinicWithDentist() {
  const t = await signupClinic(app, { package: 'pro' });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  await owner.put(`/v1/clinic/branches/${b}`, { name: 'Main', chairs: 3 });
  const hours = { [b]: [0, 1, 2, 3, 4].map((day) => ({ day, from: '09:00', to: '17:00' })) };
  const prof = await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: hours });
  expect(prof.status).toBe(200);
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'Adel', mobile: '+201011112222', birth_date: '1990-05-01' })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  return { t, owner, b, patient, proc };
}

describe('scheduling (12.1)', () => {
  it('lists the branch dentists with their hours there, and its chairs', async () => {
    const { t, owner, b } = await clinicWithDentist();
    const ds = (await owner.get('/v1/clinic/schedule/dentists')).body;
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ id: t.ownerId, specialty: 'General' });
    expect(ds[0].hours).toHaveLength(5);
    expect(ds[0].hours[0]).toMatchObject({ day: 0, from: '09:00', to: '17:00' });
    expect((await owner.get('/v1/clinic/schedule/chairs')).body).toEqual([1, 2, 3]);
    expect((await owner.get('/v1/clinic/me')).body.branch).toMatchObject({ id: b, chairs: 3, timezone: 'Africa/Cairo' });
  });

  it('books within working hours and blocks double booking and off-hours', async () => {
    const { t, owner, patient } = await clinicWithDentist();
    const book = (starts_at: string, chair = 1, dentist_id = t.ownerId) =>
      owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id, chair, starts_at, minutes: 30 });
    const a = await book(at('10:00'));
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ status: 'booked', patient_name: 'Mona Adel', chair: 1 });
    expect((await book(at('10:15'), 2)).body.error).toBe('slot_taken');        // same dentist
    expect((await book(at('20:00'))).body.error).toBe('outside_working_hours');
    expect((await book(at('10:00', '2027-01-08'))).body.error).toBe('outside_working_hours'); // Friday

    const day = await owner.get(`/v1/clinic/schedule/appointments?from=${at('00:00')}&to=${at('23:59')}`);
    expect(day.body).toHaveLength(1);
  });

  it('blocks a chair taken by another dentist, and leaves block slots', async () => {
    const { t, owner, b, patient } = await clinicWithDentist();
    const d2 = await staff(app, t.token, 'dentist', b);
    await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: t.ownerId, chair: 1, starts_at: at('11:00'), minutes: 60 });
    const clash = await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: d2.userId, chair: 1, starts_at: at('11:30') });
    expect(clash.body.error).toBe('slot_taken');
    await owner.post('/v1/clinic/schedule/leaves', { user_id: d2.userId, from: at('00:00', '2027-01-04'), to: at('23:59', '2027-01-04') });
    const onLeave = await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: d2.userId, chair: 2, starts_at: at('10:00', '2027-01-04') });
    expect(onLeave.body.error).toBe('dentist_on_leave');
  });

  it('moves, checks in, queues and cancels with a reason (FR-SCH-02/03)', async () => {
    const { t, owner, patient } = await clinicWithDentist();
    const a = (await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: t.ownerId, chair: 1, starts_at: at('12:00') })).body;
    const moved = await owner.patch(`/v1/clinic/schedule/appointments/${a.id}`, { starts_at: at('13:00'), chair: 2 });
    expect(moved.body).toMatchObject({ chair: 2, starts_at: at('13:00').replace('.000Z', '.000Z') });
    expect((await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'arrived' })).body.status).toBe('arrived');
    const q = (await owner.get('/v1/clinic/schedule/queue')).body;
    expect(q[0]).toMatchObject({ id: a.id, waiting_minutes: 0 });
    expect((await owner.patch(`/v1/clinic/schedule/appointments/${a.id}`, { chair: 3 })).body.error).toBe('not_movable');
    expect((await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'cancelled' })).body.error).toBe('reason_required');
    expect((await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'no_show' })).body.error).toBe('invalid_transition');
    const c = await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'cancelled', reason: 'Patient felt unwell' });
    expect(c.body).toMatchObject({ status: 'cancelled', cancel_reason: 'Patient felt unwell' });
  });

  it('a returning patient from another branch is found by exact mobile', async () => {
    const t = await signupClinic(app, { package: 'pro', branches: 2 });
    const [b1, b2] = t.branchIds;
    await client(app, t.token, b1).post('/v1/clinic/patients', { first_name: 'Ali', last_name: 'X', mobile: '+201099990000' });
    const rec = await staff(app, t.token, 'receptionist', b2);
    const r = client(app, rec.token);
    expect((await r.get('/v1/clinic/patients?q=Ali')).body).toHaveLength(0);
    expect((await r.get('/v1/clinic/patients?q=%2B201099990000')).body).toHaveLength(1);
  });
});

describe('medical file and chart (13.1, 5.1)', () => {
  it('shows medical alerts with their source (FR-HIS-02)', async () => {
    const { owner, patient } = await clinicWithDentist();
    await owner.post(`/v1/clinic/patients/${patient.id}/medical`, { kind: 'allergy', term: 'penicillin', label: 'Penicillin', severity: 'high' });
    await owner.post(`/v1/clinic/patients/${patient.id}/medical`, { kind: 'medication', term: 'warfarin', label: 'Warfarin 5 mg' });
    await owner.post(`/v1/clinic/patients/${patient.id}/medical`, { kind: 'condition', term: 'hypertension', label: 'High blood pressure' });
    const alerts = (await owner.get(`/v1/clinic/patients/${patient.id}/alerts`)).body;
    expect(alerts.map((a: any) => a.alert).sort()).toEqual(['allergy', 'anticoagulant']);
  });

  it('keeps a dated chart history (FR-ODO-02/04)', async () => {
    const { owner, patient } = await clinicWithDentist();
    await owner.post(`/v1/clinic/patients/${patient.id}/chart`, { entries: [{ tooth: '36', surfaces: ['O', 'D'], condition: 'caries', state: 'existing' }] });
    const mid = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await owner.post(`/v1/clinic/patients/${patient.id}/chart`, { entries: [{ tooth: '36', surfaces: ['O', 'D'], condition: 'filling', state: 'existing' }] });
    const now = (await owner.get(`/v1/clinic/patients/${patient.id}/chart`)).body;
    expect(now.entries.map((e: any) => e.condition)).toEqual(['filling']);
    const then = (await owner.get(`/v1/clinic/patients/${patient.id}/chart?at=${mid}`)).body;
    expect(then.entries.map((e: any) => e.condition)).toEqual(['caries']);
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/chart`, { entries: [{ tooth: '19', condition: 'caries', state: 'existing' }] })).body.error).toBe('invalid_tooth');
  });

  it('saves a whole chart edit in one request, with tooth and general notes', async () => {
    const { owner, patient } = await clinicWithDentist();
    const P = `/v1/clinic/patients/${patient.id}`;
    await owner.post(`${P}/chart`, { entries: [{ tooth: '16', surfaces: ['O'], condition: 'caries', state: 'existing' }] });
    // the chart screen clears a changed tooth, then records what it is now
    await owner.post(`${P}/chart`, { entries: [
      { tooth: '16', condition: 'healthy', state: 'existing' },
      { tooth: '16', surfaces: ['O', 'M'], condition: 'filling', state: 'existing' },
      { tooth: '16', surfaces: ['B'], condition: 'cosmetic', state: 'existing' },
      { tooth: '46', condition: 'healthy', state: 'existing' },
      { tooth: '46', condition: 'crown', state: 'existing' },
    ] });
    expect((await owner.put(`${P}/chart/notes`, { notes: [{ tooth: '16', note: 'Sensitive to cold' }, { tooth: '', note: 'Recall every 6 months' }] })).status).toBe(200);
    const c = (await owner.get(`${P}/chart`)).body;
    expect(c.entries.map((e: any) => `${e.tooth}:${e.condition}:${e.surfaces.join('')}`).sort()).toEqual(['16:cosmetic:B', '16:filling:MO', '46:crown:']);
    expect(c.notes).toEqual({ '16': 'Sensitive to cold', '': 'Recall every 6 months' });
    await owner.put(`${P}/chart/notes`, { notes: [{ tooth: '16', note: '' }] });
    expect((await owner.get(`${P}/chart`)).body.notes).toEqual({ '': 'Recall every 6 months' });
    expect((await owner.put(`${P}/chart/notes`, { notes: [{ tooth: '19', note: 'x' }] })).body.error).toBe('invalid_tooth');
  });

  it('a receptionist cannot open the chart', async () => {
    const { t, b, patient } = await clinicWithDentist();
    const rec = await staff(app, t.token, 'receptionist', b);
    expect((await client(app, rec.token).get(`/v1/clinic/patients/${patient.id}/chart`)).body.error).toBe('module_not_granted');
  });
});

describe('treatment plan → chart → billing (7.1, FR-ODO-03, 11.1)', () => {
  it('runs the whole path from plan to paid invoice', async () => {
    const { t, owner, b, patient, proc } = await clinicWithDentist();
    const dentist = await staff(app, t.token, 'dentist', b);
    const d = client(app, dentist.token);
    const rct = proc('RCT-MOL'); const crown = proc('CRN-ZR'); const ext = proc('EXT-S'); const impl = proc('IMPL');

    // Dentist builds 2 options; a 30% discount needs approval (FR-TPL-02/05).
    const plan = (await d.post(`/v1/clinic/patients/${patient.id}/plans`, {
      title: 'Lower left molar',
      options: [
        { label: 'Save the tooth', items: [
          { procedure_id: rct.id, tooth: '36', phase: 1, discount: rct.price * 0.3 },
          { procedure_id: crown.id, tooth: '36', phase: 2 }] },
        { label: 'Extract and implant', items: [{ procedure_id: ext.id, tooth: '36' }, { procedure_id: impl.id, tooth: '36', phase: 2 }] },
      ],
    })).body;
    const [save, implant] = plan.options;
    expect(save.totals).toEqual({ gross: rct.price + crown.price, discount: rct.price * 0.3, net: rct.price * 0.7 + crown.price, done: 0 });
    expect(implant.totals.gross).toBe(ext.price + impl.price);
    expect(save.items[0].discount_status).toBe('pending');

    const accept = { option_id: save.id, signer_name: 'Mona Adel', signature: SIG };
    expect((await d.post(`/v1/clinic/plans/${plan.id}/accept`, accept)).body.error).toBe('discount_pending');
    expect((await d.post(`/v1/clinic/plan-items/${save.items[0].id}/discount`, { approve: true })).body.error).toBe('module_not_granted');
    expect((await owner.post(`/v1/clinic/plan-items/${save.items[0].id}/discount`, { approve: true })).body.discount_status).toBe('approved');
    const accepted = (await d.post(`/v1/clinic/plans/${plan.id}/accept`, accept)).body;
    expect(accepted.status).toBe('accepted');
    expect(accepted.options[1].items.every((i: any) => i.status === 'cancelled')).toBe(true);
    expect((await d.put(`/v1/clinic/plans/${plan.id}`, { title: 'x', options: [{ label: 'x', items: [{ procedure_id: ext.id, tooth: '36' }] }] })).body.error).toBe('plan_locked');

    let chart = (await d.get(`/v1/clinic/patients/${patient.id}/chart`)).body.entries;
    expect(chart.map((e: any) => `${e.condition}:${e.state}`).sort()).toEqual(['crown:planned', 'root_canal:planned']);

    // Completing the root canal: chart → done, charge posted at the locked, discounted fee.
    const done = (await d.post(`/v1/clinic/plan-items/${save.items[0].id}/complete`)).body;
    expect(done.charge.amount).toBe(String(rct.price * 0.7) + '.00');
    expect((await d.post(`/v1/clinic/plan-items/${save.items[0].id}/complete`)).body.error).toBe('already_done');
    expect((await d.post(`/v1/clinic/plan-items/${implant.items[0].id}/complete`)).body.error).toBe('plan_not_accepted');
    chart = (await d.get(`/v1/clinic/patients/${patient.id}/chart`)).body.entries;
    expect(chart.map((e: any) => `${e.condition}:${e.state}`).sort()).toEqual(['crown:planned', 'root_canal:done']);

    // Billing: shift, split payment, invoice, credit note, close drawer.
    const net = rct.price * 0.7;
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: 100 }] })).body.error).toBe('no_open_shift');
    await owner.post('/v1/clinic/shifts/open', { opening_float: 500 });
    const rcpt = (await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, {
      payments: [{ method: 'cash', amount: 1000 }, { method: 'card', amount: net - 1000, reference: 'POS-77' }],
    })).body;
    expect(rcpt).toMatchObject({ number: 'RCT-000001', total: net, balance: 0 });
    const inv = (await owner.post(`/v1/clinic/patients/${patient.id}/invoices`, {})).body;
    expect(inv).toMatchObject({ number: 'INV-000001', total: net });
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/invoices`, {})).body.error).toBe('nothing_to_invoice');
    expect((await owner.post(`/v1/clinic/invoices/${inv.id}/credit-note`, { amount: net + 1, reason: 'Too much' })).body.error).toBe('credit_too_high');
    expect((await owner.post(`/v1/clinic/invoices/${inv.id}/credit-note`, { amount: 200, reason: 'Goodwill' })).body.number).toBe('CRN-000001');
    const st = (await owner.get(`/v1/clinic/patients/${patient.id}/statement`)).body;
    expect(st.lines.map((l: any) => l.kind)).toEqual(['charge', 'payment', 'credit_note']);
    expect(st.totals.balance).toBe(-200);
    const close = (await owner.post('/v1/clinic/shifts/close', { counted_cash: 1490 })).body;
    expect(close).toMatchObject({ expected_cash: '1500.00', difference: -10 });
  });

  it('posts an ad-hoc procedure at the branch price', async () => {
    const { owner, patient, proc } = await clinicWithDentist();
    const ext = proc('EXT-S');
    const r = await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: ext.id, tooth: '48' });
    expect(Number(r.body.charge.amount)).toBe(ext.price);
    const chart = (await owner.get(`/v1/clinic/patients/${patient.id}/chart`)).body.entries;
    expect(chart).toEqual([expect.objectContaining({ tooth: '48', condition: 'missing', state: 'done' })]);
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals.balance).toBe(ext.price);
  });
});

describe('e-prescribing & consent (5.5)', () => {
  it('blocks an allergy until removed or overridden, audits it, then signs', async () => {
    const { owner, patient } = await clinicWithDentist();
    await owner.post(`/v1/clinic/patients/${patient.id}/medical`, { kind: 'allergy', term: 'penicillin', label: 'Penicillin', severity: 'high' });
    const rx = (await owner.post(`/v1/clinic/patients/${patient.id}/prescriptions`, {})).body;
    const preview = (await owner.post(`/v1/clinic/prescriptions/${rx.id}/check`, { drug_id: 'amoxicillin-500' })).body;
    expect(preview.blocking).toBe(true);
    const item = { drug_id: 'amoxicillin-500', dose: '1 capsule', frequency: 'every 8 hours', duration_days: 5 };
    const blocked = await owner.post(`/v1/clinic/prescriptions/${rx.id}/items`, item);
    expect(blocked.status).toBe(409);
    expect(blocked.body.details.alerts[0].alternatives).toContain('clindamycin');
    expect((await owner.post(`/v1/clinic/prescriptions/${rx.id}/items`, { ...item, override_reason: 'Allergy test negative last month' })).status).toBe(201);
    expect((await owner.post(`/v1/clinic/prescriptions/${rx.id}/items`, { drug_id: 'paracetamol-500', dose: '1 tab', frequency: 'every 6 hours', duration_days: 3 })).status).toBe(201);
    const signed = (await owner.post(`/v1/clinic/prescriptions/${rx.id}/sign`)).body;
    expect(signed.status).toBe('signed');
    expect((await owner.post(`/v1/clinic/prescriptions/${rx.id}/items`, item)).body.error).toBe('rx_signed');
    const meds = (await owner.get(`/v1/clinic/patients/${patient.id}/medical`)).body.items.filter((i: any) => i.kind === 'medication');
    expect(meds.map((m: any) => m.term).sort()).toEqual(['amoxicillin', 'paracetamol']);
    const log = (await owner.get(`/v1/clinic/audit?action=rx.`)).body;
    expect(log.map((e: any) => e.action)).toEqual(expect.arrayContaining(['rx.sign', 'rx.alert_override']));
    expect(log.find((e: any) => e.action === 'rx.alert_override').reason).toBe('Allergy test negative last month');
  });

  it('the patient signs a consent once through the link (FR-RX-08)', async () => {
    const { owner, patient } = await clinicWithDentist();
    const tpl = (await owner.get('/v1/clinic/consent-templates')).body.find((x: any) => x.procedure_category === 'surgery');
    const c = (await owner.post(`/v1/clinic/patients/${patient.id}/consents`, { template_id: tpl.id, channel: 'link' })).body;
    const pub = client(app);
    expect((await pub.get(`/v1/public/consents/${c.link_token}`)).body.title_en).toBe(tpl.title_en);
    const s = await pub.post(`/v1/public/consents/${c.link_token}/sign`, { signer_name: 'Mona Adel', signature: SIG });
    expect(s.body).toMatchObject({ signer_name: 'Mona Adel', device: 'patient phone' });
    expect((await pub.get(`/v1/public/consents/${c.link_token}`)).status).toBe(404);
    const list = (await owner.get(`/v1/clinic/patients/${patient.id}/consents`)).body;
    expect(list[0]).toMatchObject({ id: c.id, signer_name: 'Mona Adel', by_link: false });
    expect(list[0].signed_at).toBeTruthy();

    // The printout's code confirms who signed, without showing the consent text (FR-RX-08).
    const doc = (await owner.get(`/v1/clinic/consents/${c.id}/document`)).body;
    expect(doc).toMatchObject({ kind: 'consent', status: 'signed', signer_name: 'Mona Adel', patient: { name: 'Mona Adel' } });
    const v = (await pub.get(`/v1/public/verify/${doc.verify_code.toLowerCase().replace('-', '')}`)).body;
    expect(v).toMatchObject({ kind: 'consent', valid: true, signer: 'Mona Adel', patient: 'Mona A.' });
    expect(v.body).toBeUndefined();
    expect(v.signature).toBeUndefined();
  });

  it('a signed prescription carries a code the pharmacy can check; any later change shows (FR-RX-06)', async () => {
    const { owner, patient } = await clinicWithDentist();
    const rx = (await owner.post(`/v1/clinic/patients/${patient.id}/prescriptions`, {})).body;
    await owner.post(`/v1/clinic/prescriptions/${rx.id}/items`, { drug_id: 'paracetamol-500', dose: '1 tab', frequency: 'every 6 hours', duration_days: 3 });
    expect((await owner.get(`/v1/clinic/prescriptions/${rx.id}/document`)).body.verify_code).toBeNull();
    await owner.post(`/v1/clinic/prescriptions/${rx.id}/sign`);
    const doc = (await owner.get(`/v1/clinic/prescriptions/${rx.id}/document`)).body;
    expect(doc.verify_code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(doc).toMatchObject({ kind: 'rx', status: 'signed', items: [expect.objectContaining({ drug_id: 'paracetamol-500' })] });
    expect(doc.verify_url_base).toMatch(/\/v\/$/);

    const pub = client(app);
    const v = (await pub.get(`/v1/public/verify/${doc.verify_code}`)).body;
    expect(v).toMatchObject({ kind: 'rx', valid: true, intact: true, patient: 'Mona A.', items: [expect.objectContaining({ dose: '1 tab', duration_days: 3 })] });
    expect(v.patient_id).toBeUndefined();
    expect((await pub.get('/v1/public/verify/AAAAA-AAAAA')).status).toBe(404);
    expect((await pub.get('/v1/public/verify/nonsense')).status).toBe(404);

    // Someone edits the dose behind the app's back: the page stops vouching for it.
    await withPlatform((db) => db.query(`UPDATE prescription_items SET duration_days = 30 WHERE prescription_id = $1`, [rx.id]));
    expect((await pub.get(`/v1/public/verify/${doc.verify_code}`)).body).toMatchObject({ valid: false, intact: false });

    // The patient gets the link on WhatsApp.
    const msgs = await withPlatform(async (db) => (await db.query(`SELECT payload FROM outbox WHERE template = 'rx_ready' AND patient_id = $1`, [patient.id])).rows);
    expect(msgs[0].payload.link).toContain(`/v/${doc.verify_code}`);
  });
});

describe('clinic home figures', () => {
  it('counts what is owed and lists who owes it; a dental assistant gets no money figures', async () => {
    const { t, owner, b, patient, proc } = await clinicWithDentist();
    const d0 = (await owner.get('/v1/clinic/dashboard')).body;
    expect(d0.today).toEqual({ total: 0, done: 0, here: 0, coming: 0 });
    expect(d0.owing).toEqual({ patients: 0, amount: 0 });
    expect(d0.revenue.series).toHaveLength(6);
    await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: proc('EXAM').id });
    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: 100 }] });
    const d1 = (await owner.get('/v1/clinic/dashboard')).body;
    expect(d1.revenue.amount).toBe(100);
    expect(d1.owing.patients).toBe(1);
    const owing = (await owner.get('/v1/clinic/patients?owing=1')).body;
    expect(owing.map((p: any) => p.id)).toEqual([patient.id]);
    expect(owing[0].balance).toBe(d1.owing.amount);
    const asst = await staff(app, t.token, 'assistant', b);
    const dr = (await client(app, asst.token).get('/v1/clinic/dashboard')).body;
    expect(dr.revenue).toBeNull();
    expect(dr.owing).toBeNull();
    expect((await client(app, asst.token).get('/v1/clinic/patients?owing=1')).body.error).toBe('module_not_granted');
    expect(dr.today).not.toBeNull();
  });
});

describe('isolation of clinical data', () => {
  it('another tenant sees none of the appointments, charts or charges', async () => {
    const a = await clinicWithDentist();
    await a.owner.post('/v1/clinic/schedule/appointments', { patient_id: a.patient.id, dentist_id: a.t.ownerId, chair: 1, starts_at: at('09:00') });
    await a.owner.post(`/v1/clinic/patients/${a.patient.id}/procedures`, { procedure_id: a.proc('EXAM').id });
    const other = await signupClinic(app);
    expect((await client(app, other.token).get(`/v1/clinic/patients/${a.patient.id}/account`)).status).toBe(404);
    const rows = await withTenant(other.tenantId, async (db) => ({
      appts: (await db.query('SELECT count(*)::int AS n FROM appointments')).rows[0].n,
      charges: (await db.query('SELECT count(*)::int AS n FROM charges')).rows[0].n,
      procedures: (await db.query('SELECT count(DISTINCT tenant_id)::int AS n FROM procedures')).rows[0].n,
    }));
    expect(rows).toEqual({ appts: 0, charges: 0, procedures: 1 });
  });
});
