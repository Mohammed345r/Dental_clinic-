import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { collectedLab, instalmentSchedule, labFlag, margin, recognisedIn, recognisedTo, shareOf } from '../src/domain/operations.js';
import { postDueInstalments } from '../src/services/operations.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const SIG = 'data:image/png;base64,' + 'A'.repeat(40);
const month = () => new Date().toISOString().slice(0, 7);
const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('operations rules (pure)', () => {
  it('works out the dentist share for each kind of scheme', () => {
    const base = { per_procedure: {}, salary: 0, deduct_lab: true };
    expect(shareOf({ ...base, basis: 'production', pct: 30 }, { code: 'CRN', base: 5000, lab: 1000 })).toEqual({ base: 4000, share: 1200 });
    expect(shareOf({ ...base, basis: 'production', pct: 30, deduct_lab: false }, { code: 'CRN', base: 5000, lab: 1000 })).toEqual({ base: 5000, share: 1500 });
    expect(shareOf({ ...base, basis: 'production', pct: 30 }, { code: 'CRN', base: 500, lab: 1000 })).toEqual({ base: 0, share: 0 });
    expect(shareOf({ ...base, basis: 'per_procedure', pct: 0, per_procedure: { CRN: 600, default: 100 } }, { code: 'CRN', base: 5000, lab: 1000 }).share).toBe(600);
    expect(shareOf({ ...base, basis: 'per_procedure', pct: 0, per_procedure: { CRN: 600, default: 100 } }, { code: 'EXAM', base: 300, lab: 0 }).share).toBe(100);
    expect(collectedLab(1000, 5000, 2500)).toBe(500);
    expect(collectedLab(1000, 5000, 9000)).toBe(1000);
  });

  it('schedules ortho instalments and spreads the revenue over the treatment', () => {
    const s = instalmentSchedule({ contract_value: 10000, down_payment: 1000, instalments: 3, start_date: '2026-01-31' });
    expect(s).toEqual([
      { seq: 0, due_date: '2026-01-31', amount: 1000 }, { seq: 1, due_date: '2026-02-28', amount: 3000 },
      { seq: 2, due_date: '2026-03-31', amount: 3000 }, { seq: 3, due_date: '2026-04-30', amount: 3000 },
    ]);
    const odd = instalmentSchedule({ contract_value: 1000, down_payment: 0, instalments: 3, start_date: '2026-05-10' });
    expect(odd.map((x) => x.amount)).toEqual([333.33, 333.33, 333.34]);

    const c = { contract_value: 12000, months: 12, start_date: '2026-03-15', status: 'active', ended_on: null, billed: 4000 };
    expect(recognisedIn(c, '2026-02-01')).toBe(0);
    expect(recognisedIn(c, '2026-03-01')).toBe(1000);
    expect(recognisedIn(c, '2027-02-01')).toBe(1000);
    expect(recognisedIn(c, '2027-03-01')).toBe(0);
    expect(recognisedTo(c, '2026-08-01')).toBe(6000);
    // Finished early: the rest of the contract in the month it ended. Cancelled: only what was billed.
    expect(recognisedIn({ ...c, status: 'completed', ended_on: '2026-08-20' }, '2026-08-01')).toBe(7000);
    expect(recognisedIn({ ...c, status: 'completed', ended_on: '2026-08-20' }, '2026-09-01')).toBe(0);
    expect(recognisedTo({ ...c, status: 'cancelled', ended_on: '2026-05-02' }, '2027-12-01')).toBe(4000);
  });

  it('flags lab work that is late or needed soon', () => {
    const now = new Date('2026-06-10T09:00:00Z');
    expect(labFlag({ status: 'at_lab', due_date: '2026-06-09', fit_at: null }, now)).toBe('overdue');
    expect(labFlag({ status: 'sent', due_date: '2026-06-20', fit_at: '2026-06-11T10:00:00Z' }, now)).toBe('fit_soon');
    expect(labFlag({ status: 'sent', due_date: '2026-06-20', fit_at: '2026-06-15T10:00:00Z' }, now)).toBe('at_risk');
    expect(labFlag({ status: 'sent', due_date: '2026-06-13', fit_at: '2026-06-15T10:00:00Z' }, now)).toBe(null);
    expect(labFlag({ status: 'returned', due_date: '2026-06-01', fit_at: null }, now)).toBe(null);
    expect(margin({ fee: 1000, materials: 50, lab: 200, dentist: 240, chair: 110 })).toEqual({ cost: 600, margin: 400, margin_pct: 40 });
  });
});

async function setup() {
  const t = await signupClinic(app, { package: 'group', country: 'EG', mode: 'paid' });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: { [b]: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, from: '00:00', to: '23:59' })) } });
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'Adel', mobile: `+2010${uniq().padStart(8, '0').slice(-8)}` })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  return { t, owner, b, patient, proc };
}

describe('lab cases, commission, true cost and ortho', () => {
  it('tracks a lab job to the fitting and flags it before the visit', async () => {
    const { t, owner, patient, proc } = await setup();
    const crown = proc('CRN-ZR');
    const plan = (await owner.post(`/v1/clinic/patients/${patient.id}/plans`, { title: 'Crown', options: [{ label: 'Zirconia', items: [{ procedure_id: crown.id, tooth: '16' }] }] })).body;
    await owner.post(`/v1/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'Mona Adel', signature: SIG });
    const item = plan.options[0].items[0];
    const fit = (await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: t.ownerId, chair: 1, starts_at: new Date(Date.now() + 26 * 3_600_000).toISOString(), procedure_id: crown.id, minutes: 30 })).body;

    const lc = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, {
      lab_name: 'Cairo Dental Lab', work: 'Zirconia crown', teeth: ['16'], shade: 'A2', due_date: addDays(3), fit_appointment_id: fit.id, cost: 800, plan_item_id: item.id,
    })).body;
    expect(lc).toMatchObject({ number: 'LAB-000001', status: 'sent', dentist_id: t.ownerId, flag: 'fit_soon', events: [{ status: 'sent' }] });
    expect((await owner.get('/v1/clinic/dashboard')).body.lab).toEqual({ open: 1, overdue: 0, fit_soon: 1 });
    expect((await owner.get('/v1/clinic/lab-cases?status=late')).body.map((x: any) => x.id)).toEqual([lc.id]);

    expect((await owner.post(`/v1/clinic/lab-cases/${lc.id}/status`, { status: 'fitted' })).body.error).toBe('invalid_transition');
    await owner.post(`/v1/clinic/lab-cases/${lc.id}/status`, { status: 'at_lab' });
    const back = (await owner.post(`/v1/clinic/lab-cases/${lc.id}/status`, { status: 'returned', note: 'Shade checked' })).body;
    expect(back).toMatchObject({ status: 'returned', flag: null });
    expect(back.events.map((e: any) => e.status)).toEqual(['sent', 'at_lab', 'returned']);
    expect(back.events[2]).toMatchObject({ note: 'Shade checked', by_name: expect.any(String) });

    // Done: the charge is the plan dentist's and the lab job is linked to it.
    const done = (await owner.post(`/v1/clinic/plan-items/${item.id}/complete`)).body;
    await owner.post(`/v1/clinic/lab-cases/${lc.id}/status`, { status: 'fitted' });
    const linked = await withTenant(t.tenantId, async (db) => (await db.query('SELECT l.charge_id, c.dentist_id FROM lab_cases l JOIN charges c ON c.id = l.charge_id WHERE l.id = $1', [lc.id])).rows[0]);
    expect(linked).toEqual({ charge_id: done.charge.id, dentist_id: t.ownerId });

    // A remake starts from the original, with its reason.
    const remake = (await owner.post(`/v1/clinic/lab-cases/${lc.id}/remake`, { reason: 'shade', cost: 300 })).body;
    expect(remake).toMatchObject({ number: 'LAB-000002', remake_of: lc.id, remake_of_number: 'LAB-000001', remake_reason: 'shade', status: 'sent', work: 'Zirconia crown' });
    expect((await owner.get(`/v1/clinic/lab-cases?patient_id=${patient.id}`)).body).toHaveLength(2);
  });

  it('pays dentists by scheme, deducts lab costs, closes the month and exports it for payroll', async () => {
    const { t, owner, patient, proc } = await setup();
    const crown = proc('CRN-ZR');
    const plan = (await owner.post(`/v1/clinic/patients/${patient.id}/plans`, { title: 'Crown', options: [{ label: 'Zirconia', items: [{ procedure_id: crown.id, tooth: '16' }] }] })).body;
    await owner.post(`/v1/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'Mona Adel', signature: SIG });
    const item = plan.options[0].items[0];
    await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab', work: 'Zirconia crown', teeth: ['16'], cost: 800, plan_item_id: item.id });
    await owner.post(`/v1/clinic/plan-items/${item.id}/complete`);
    // Lab work with no procedure behind it comes off when it is back.
    const repair = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab', work: 'Denture repair', cost: 200 })).body;
    await owner.post(`/v1/clinic/lab-cases/${repair.id}/status`, { status: 'returned' });

    const schemes = (await owner.get('/v1/clinic/commission/schemes')).body;
    expect(schemes.find((s: any) => s.dentist_id === t.ownerId)).toMatchObject({ basis: null });
    expect((await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'production', pct: 30, deduct_lab: true })).body.ok).toBe(true);
    let st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.lines.map((l: any) => [l.kind, l.fee, l.lab, l.base, l.share])).toEqual([
      ['procedure', crown.price, 800, crown.price - 800, Math.round((crown.price - 800) * 30) / 100],
      ['lab', 0, 200, -200, -60],
    ]);
    expect(st.totals).toMatchObject({ procedures: 1, production: crown.price, lab: 1000, share: Math.round((crown.price - 800) * 30) / 100 - 60 });

    // Collection: the share follows what was paid this month.
    await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'collection', pct: 30, deduct_lab: true });
    st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.lines.filter((l: any) => l.kind === 'procedure')).toEqual([]);
    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: crown.price / 2 }] });
    st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.lines.find((l: any) => l.kind === 'procedure')).toMatchObject({ collected: crown.price / 2, lab: 400, base: crown.price / 2 - 400, share: Math.round((crown.price / 2 - 400) * 30) / 100 });

    // Salary plus a percentage; fixed per procedure.
    await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'salary_plus', pct: 10, salary: 8000, deduct_lab: false });
    st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.lines[0]).toMatchObject({ kind: 'salary', share: 8000 });
    expect(st.totals.share).toBe(8000 + crown.price / 10);
    await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'per_procedure', per_procedure: { 'CRN-ZR': 700, default: 50 } });
    st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.totals.share).toBe(700);

    // The month is closed once it has ended, then frozen; the export lists every dentist with a scheme.
    expect((await owner.post('/v1/clinic/commission/statements/close', { dentist_id: t.ownerId, month: month() })).body.error).toBe('month_open');
    const prev = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    expect((await owner.post('/v1/clinic/commission/statements/close', { dentist_id: t.ownerId, month: prev })).body).toEqual({ ok: true, total: 0 });
    expect((await owner.post('/v1/clinic/commission/statements/close', { dentist_id: t.ownerId, month: prev })).body.error).toBe('already_closed');
    expect((await owner.get(`/v1/clinic/commission/statement?month=${prev}`)).body.closed).toMatchObject({ by: expect.any(String) });
    const csv = await app.inject({ method: 'GET', url: `/v1/clinic/commission/export?month=${month()}`, headers: { authorization: `Bearer ${t.token}` } });
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\n')).toHaveLength(3);
    expect(csv.body).toContain('"procedure"');
    expect(csv.body).toContain('"700"');
  });

  it('works out the true cost and margin of each procedure', async () => {
    const { t, owner, patient, proc } = await setup();
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const sku = (s: string) => items.find((i) => i.sku === s).id;
    await owner.post('/v1/clinic/inventory/receive', { item_id: sku('ANES-CART'), qty: 10, unit_cost: 20 });
    await owner.post('/v1/clinic/inventory/receive', { item_id: sku('GLV-M'), qty: 100, unit_cost: 2 });
    const ext = proc('EXT-S');
    await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: ext.id, tooth: '48' });
    await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'production', pct: 25 });
    expect((await owner.put('/v1/clinic/settings/costing', { chair_hour: 600 })).body).toEqual({ chair_hour: 600 });

    const r = (await owner.get('/v1/clinic/reports/margin?by=procedure')).body;
    const line = r.rows.find((x: any) => x.key === 'EXT-S');
    const chair = (ext.default_minutes / 60) * 600;
    expect(line).toMatchObject({ count: 1, fee: ext.price, materials: 22, lab: 0, dentist: ext.price * 0.25, chair });
    expect(line.margin).toBeCloseTo(ext.price - 22 - ext.price * 0.25 - chair, 2);
    expect((await owner.get('/v1/clinic/reports/margin?by=dentist')).body.rows[0]).toMatchObject({ key: t.ownerId, count: 1 });
    expect((await owner.get('/v1/clinic/reports/margin?by=branch')).body.total).toMatchObject({ fee: ext.price, materials: 22 });
  });

  it('bills ortho instalments when due and recognises the revenue over the treatment', async () => {
    const { t, owner, patient } = await setup();
    const today = new Date().toISOString().slice(0, 10);
    const c = (await owner.post(`/v1/clinic/patients/${patient.id}/ortho`, {
      kind: 'aligners', title: 'Clear aligners', contract_value: 12000, down_payment: 2000, instalments: 10, months: 12, start_date: today,
    })).body;
    expect(c).toMatchObject({ number: 'ORT-000001', billed: 2000, scheduled: 12000, recognised: 1000, deferred: 1000, paid: 0, balance: 12000, due_now: 2000 });
    expect(c.instalments_list).toHaveLength(11);
    const acc = (await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body;
    expect(acc.totals.balance).toBe(2000);

    // The dentist's share follows recognised revenue, not the down payment.
    await owner.put(`/v1/clinic/commission/schemes/${t.ownerId}`, { basis: 'production', pct: 20 });
    const st = (await owner.get(`/v1/clinic/commission/statement?month=${month()}`)).body;
    expect(st.lines).toEqual([expect.objectContaining({ kind: 'ortho', fee: 1000, share: 200, ref: 'ORT-000001' })]);

    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: 2000 }] });
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/ortho`)).body[0]).toMatchObject({ paid: 2000, balance: 10000, due_now: 0 });

    // A month later the worker bills the first instalment.
    const inMonth = new Date(Date.now() + 32 * 86_400_000).toISOString().slice(0, 10);
    expect(await withTenant(t.tenantId, (db) => postDueInstalments(db, { today: inMonth }))).toBe(1);
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/ortho`)).body[0].billed).toBe(3000);
    const rep = (await owner.get(`/v1/clinic/reports/ortho?month=${month()}`)).body;
    expect(rep.totals).toEqual({ contract_value: 12000, billed: 3000, recognised: 1000, deferred: 2000 });

    // Cancelled: the instalments not yet billed are dropped and revenue stops at what was billed.
    const cancelled = (await owner.post(`/v1/clinic/ortho/${c.id}/status`, { status: 'cancelled' })).body;
    expect(cancelled).toMatchObject({ status: 'cancelled', billed: 3000, scheduled: 3000, recognised: 3000, deferred: 0, balance: 1000 });
    expect((await owner.post(`/v1/clinic/ortho/${c.id}/status`, { status: 'completed' })).body.error).toBe('invalid_transition');
  });

  it('keeps operations to the modules and people allowed', async () => {
    const t = await signupClinic(app, { package: 'basic', country: 'EG', mode: 'paid' });
    const owner = client(app, t.token);
    expect((await owner.get('/v1/clinic/lab-cases')).status).toBe(200);
    expect((await owner.get('/v1/clinic/commission/schemes')).body.error).toBe('module_not_subscribed');
    expect((await owner.get('/v1/clinic/reports/margin')).body.error).toBe('module_not_subscribed');
    expect((await owner.post('/v1/clinic/subscription/addons', { addon_code: 'ADDON-COMM' })).status).toBe(201);
    expect((await owner.get('/v1/clinic/commission/schemes')).status).toBe(200);
  });
});
