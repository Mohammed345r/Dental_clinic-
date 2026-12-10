import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, staff, uniq } from './helpers.js';
import { withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { birthdayToday, change, forecast, missedScore, noShowScore, previousPeriod, recurringFlows, riskLevel } from '../src/domain/intelligence.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const SIG = 'data:image/png;base64,' + 'A'.repeat(40);
// Calendar days in the clinic's time zone, as the API counts them.
const cairo = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const today = () => cairo(Date.now());
const addDays = (n: number) => cairo(Date.now() + n * 86_400_000);

describe('intelligence rules (pure)', () => {
  it('scores no-show risk from history, lead time and channel', () => {
    const base = { no_shows: 0, finished: 6, late_cancels: 0, lead_days: 3, weekday: 1, hour: 12, source: 'clinic' as const };
    const loyal = noShowScore(base);
    const flaky = noShowScore({ ...base, no_shows: 3, late_cancels: 2 });
    const farOnline = noShowScore({ ...base, lead_days: 30, source: 'online' });
    expect(loyal.score).toBeLessThan(0.15);
    expect(flaky.score).toBeGreaterThan(0.4);
    expect(farOnline.score).toBeGreaterThan(loyal.score);
    expect(flaky.factors[0].key).toBe('history');
    expect(noShowScore({ ...base, finished: 0 }).factors.some((f) => f.key === 'new_patient')).toBe(true);
    expect(riskLevel(0.5, 0.35)).toBe('high');
    expect(riskLevel(0.25, 0.35)).toBe('medium');
    expect(riskLevel(0.1, 0.35)).toBe('low');
  });

  it('ranks missed treatment by value, urgency and chance of acceptance', () => {
    const base = { value: 5000, categories: ['restorative'], plan_status: 'accepted' as const, days_since: 20, completed_visits: 2, last_outcome: null };
    const a = missedScore(base);
    expect(missedScore({ ...base, categories: ['endo'] }).rank).toBeGreaterThan(a.rank);
    expect(missedScore({ ...base, plan_status: 'presented' }).rank).toBeLessThan(a.rank);
    expect(missedScore({ ...base, last_outcome: 'declined' }).acceptance).toBeLessThan(a.acceptance);
    expect(missedScore({ ...base, days_since: 400 }).acceptance).toBeLessThan(a.acceptance);
  });

  it('compares with the period before and builds the forecast', () => {
    expect(previousPeriod('2026-03-01', '2026-03-31')).toEqual({ from: '2026-01-29', to: '2026-02-28', days: 31 });
    expect(change(120, 100)).toBe(20);
    expect(change(5, 0)).toBe(null);
    expect(birthdayToday('1990-12-10', '2026-12-10')).toBe(true);
    expect(birthdayToday('2000-02-29', '2027-02-28')).toBe(true);
    expect(birthdayToday('2000-02-29', '2028-02-28')).toBe(false);

    const rent = recurringFlows({ amount: 10000, every: 'month', starts_on: '2026-01-05', ends_on: null }, '2026-01-03', 52);
    expect(rent.length).toBe(12);
    expect(rent[0]).toEqual({ date: '2026-01-05', amount: 10000 });

    const input = {
      start: '2026-01-03', weeks: 52, run_rate: 20000, opening: 0,
      inflows: { appointments: [{ date: '2026-01-05', amount: 30000 }], plans: [], ortho: [{ date: '2026-02-01', amount: 1000 }], insurance: [], run_rate: [] },
      outflows: { recurring: rent, lab: [], scenario: [] },
    };
    const base = forecast(input);
    expect(base.weeks).toHaveLength(52);
    expect(base.weeks[0].in.appointments).toBe(30000);
    expect(base.weeks[0].in.run_rate).toBe(0);          // booked work already above the run rate
    expect(base.weeks[1].in.run_rate).toBe(20000);      // nothing booked: the usual run rate
    expect(base.weeks[0].out.recurring).toBe(10000);
    const grow = forecast(input, { add_dentists: 1, dentist_cost_month: 15000 }, { chairs: 3, dentists: 2 });
    expect(grow.weeks[2].in.run_rate).toBe(20000);      // ramp-up: no gain in the first four weeks
    expect(grow.weeks[20].in.run_rate).toBeGreaterThan(base.weeks[20].in.run_rate);
    expect(grow.weeks[20].out.scenario).toBeGreaterThan(0);
    const cheaper = forecast(input, { price_change_pct: -10 });
    expect(cheaper.totals.in).toBeLessThan(base.totals.in);
  });
});

async function setup(pkg = 'group') {
  const t = await signupClinic(app, { package: pkg, country: 'EG', mode: 'paid' });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  const hours = { [b]: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, from: '00:00', to: '23:59' })) };
  await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: hours });
  const mk = async (first: string) => (await owner.post('/v1/clinic/patients', { first_name: first, last_name: 'Test', mobile: `+2010${uniq().padStart(8, '0').slice(-8)}` })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  return { t, owner, b, hours, mk, proc };
}

describe('KPIs, huddle and missed treatment', () => {
  it('shows production, collections and acceptance with the previous period, and limits a dentist to their own figures', async () => {
    const { t, owner, b, hours, mk, proc } = await setup();
    const p = await mk('Mona');
    const crown = proc('CRN-ZR');
    const plan = (await owner.post(`/v1/clinic/patients/${p.id}/plans`, { title: 'Crown', options: [{ label: 'A', items: [{ procedure_id: crown.id, tooth: '16' }] }] })).body;
    await owner.post(`/v1/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'Mona', signature: SIG });
    await owner.post(`/v1/clinic/plan-items/${plan.options[0].items[0].id}/complete`);
    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    const rc = await owner.post(`/v1/clinic/patients/${p.id}/receipts`, { payments: [{ method: 'cash', amount: 1000 }] });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);

    const k = (await owner.get(`/v1/clinic/kpi?from=${addDays(-6)}&to=${today()}`)).body;
    expect(k.scope).toBe('all');
    expect(k.current.production).toBe(crown.price);
    expect(k.current.collections).toBe(1000);
    expect(k.current.case_acceptance).toBe(100);
    expect(k.current.new_patients).toBe(1);
    expect(k.current.avg_treatment_value).toBe(crown.price);
    expect(k.previous.production).toBe(0);
    expect(k.change.production).toBe(null);
    expect(k.series.points.length).toBeGreaterThan(0);
    // By procedure: collections matched to that procedure's charges.
    const byProc = (await owner.get(`/v1/clinic/kpi?from=${addDays(-6)}&to=${today()}&procedure_id=${crown.id}`)).body;
    expect(byProc.current.collections).toBe(1000);

    // FR-KPI-03: a dentist without Group roll-up sees only their own work.
    const d = await staff(app, t.token, 'dentist', b);
    await owner.put(`/v1/clinic/users/${d.userId}/dentist-profile`, { license_number: 'EG-2', specialty: 'General', working_hours: hours });
    const mine = (await client(app, d.token).get(`/v1/clinic/kpi?from=${addDays(-6)}&to=${today()}&dentist_id=${t.ownerId}`)).body;
    expect(mine.scope).toBe('own');
    expect(mine.filter.dentist_id).toBe(d.userId);
    expect(mine.current.production).toBe(0);
    expect((await client(app, d.token).get(`/v1/clinic/kpi?from=${today()}&to=${today()}&branch_id=all`)).body.error).toBe('group_only');
    expect((await client(app, d.token).get(`/v1/clinic/kpi/branches?from=${today()}&to=${today()}`)).body.error).toBe('module_not_granted');
  });

  it('builds the morning huddle and ranks unscheduled treatment for outreach', async () => {
    const { t, owner, mk, proc } = await setup();
    const p = await mk('Hala');
    const rct = proc('RCT-MOL');
    const exam = proc('EXAM');
    await withTenant(t.tenantId, (db) => db.query(`UPDATE patients SET birth_date = (current_date - interval '30 years')::date WHERE id = $1`, [p.id]));
    const plan = (await owner.post(`/v1/clinic/patients/${p.id}/plans`, { title: 'Endo', options: [{ label: 'A', items: [{ procedure_id: rct.id, tooth: '36' }, { procedure_id: exam.id }] }] })).body;
    await owner.post(`/v1/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'Hala', signature: SIG });
    await owner.post(`/v1/clinic/plan-items/${plan.options[0].items.find((i: any) => i.procedure_id === exam.id).id}/complete`); // owes the exam fee

    // Unscheduled: on the list, with value and a reason to call.
    const missed = (await owner.get('/v1/clinic/missed')).body as any[];
    const row = missed.find((m) => m.patient_id === p.id);
    expect(row.value).toBe(rct.price);
    expect(row.urgency).toBe(1);
    const out = await owner.post(`/v1/clinic/missed/${p.id}/outreach`, { channel: 'whatsapp', plan_id: plan.id });
    expect(out.status).toBe(201);
    const msg = await withTenant(t.tenantId, async (db) => (await db.query(`SELECT payload FROM outbox WHERE patient_id = $1 AND template = 'treatment_followup'`, [p.id])).rows[0]);
    expect(msg.payload.items).toContain(rct.name_ar);
    await owner.post(`/v1/clinic/missed/${p.id}/outreach`, { channel: 'call', outcome: 'declined' });
    const after = ((await owner.get('/v1/clinic/missed')).body as any[]).find((m) => m.patient_id === p.id);
    expect(after.acceptance).toBeLessThan(row.acceptance);

    // Booked today: leaves the missed list and shows in the huddle with its flags.
    const start = new Date(Date.now() + 2 * 3_600_000);
    await owner.post('/v1/clinic/schedule/appointments', { patient_id: p.id, dentist_id: t.ownerId, chair: 1, starts_at: start.toISOString(), procedure_id: rct.id });
    expect(((await owner.get('/v1/clinic/missed')).body as any[]).some((m) => m.patient_id === p.id)).toBe(false);
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(start);
    const h = (await owner.get(`/v1/clinic/huddle?date=${local}`)).body;
    const v = h.patients.find((x: any) => x.patient_id === p.id);
    expect(v.balance).toBe(exam.price);
    expect(v.unscheduled.value).toBe(rct.price);
    expect(h.summary.owing).toBeGreaterThanOrEqual(1);

    // FR-HUD-02: sent once per day to the chosen roles.
    const roles = (await owner.get('/v1/clinic/settings/huddle')).body.available_roles;
    const ownerRole = roles[0].id;
    expect((await owner.put('/v1/clinic/settings/huddle', { send: true, time: '00:00', roles: [] })).body.error).toBe('roles_required');
    expect((await owner.put('/v1/clinic/settings/huddle', { send: true, time: '00:00', roles: [ownerRole] })).status).toBe(200);
    const { sendDueHuddles } = await import('../src/services/intelligence.js');
    await sendDueHuddles();
    await sendDueHuddles();
    const sends = await withTenant(t.tenantId, async (db) => (await db.query(`SELECT count(*)::int AS n FROM outbox WHERE tenant_id = $1 AND template = 'huddle'`, [t.tenantId])).rows[0].n);
    expect(sends).toBe(1);
  });
});

describe('no-show prediction, smart fill, forecast and group roll-up', () => {
  it('scores bookings, takes the clinic\'s actions for high risk, and offers a freed slot to the waitlist', async () => {
    const { t, owner, mk, proc } = await setup();
    const exam = proc('EXAM');
    await owner.put('/v1/clinic/settings/noshow', { threshold: 0.05, extra_reminder: true, deposit: true, deposit_amount: 200 });
    const p = await mk('Karim');
    const start = new Date(Date.now() + 10 * 86_400_000);
    start.setUTCHours(9, 0, 0, 0); // mid-morning in Cairo, whatever time the suite runs
    const a = (await owner.post('/v1/clinic/schedule/appointments', { patient_id: p.id, dentist_id: t.ownerId, chair: 1, starts_at: start.toISOString(), procedure_id: exam.id })).body;
    expect(a.noshow_risk).toBeGreaterThan(0.05);
    expect(a.noshow_factors.factors.map((f: any) => f.key)).toContain('new_patient');
    const sent = await withTenant(t.tenantId, async (db) => (await db.query(
      `SELECT template, payload FROM outbox WHERE patient_id = $1 ORDER BY id`, [p.id])).rows);
    expect(sent.filter((m) => m.template === 'appt_reminder').some((m) => m.payload.hours === 3)).toBe(true);
    expect(sent.some((m) => m.template === 'deposit_request')).toBe(true);

    // Two waiting patients; the slot goes to whoever confirms first.
    const w1 = await mk('Wael'), w2 = await mk('Nour');
    expect((await owner.post('/v1/clinic/waitlist', { patient_id: w1.id, minutes: 20 })).status).toBe(201);
    expect((await owner.post('/v1/clinic/waitlist', { patient_id: w1.id })).body.error).toBe('already_waiting');
    await owner.post('/v1/clinic/waitlist', { patient_id: w2.id, dentist_id: t.ownerId, procedure_id: exam.id });
    await owner.post(`/v1/clinic/schedule/appointments/${a.id}/status`, { status: 'cancelled', reason: 'Travelling' });
    const offers = await withTenant(t.tenantId, async (db) => (await db.query(
      `SELECT patient_id, payload FROM outbox WHERE template = 'slot_offer' AND tenant_id = $1`, [t.tenantId])).rows);
    expect(offers).toHaveLength(2);
    const tok = (pid: string) => offers.find((o) => o.patient_id === pid)!.payload.token;
    const pub = client(app);
    expect((await pub.get(`/v1/public/slot/${tok(w2.id)}`)).body.status).toBe('open');
    const won = await pub.post(`/v1/public/slot/${tok(w2.id)}`, { answer: 'accept' });
    expect(won.body.status).toBe('yours');
    const lost = await pub.post(`/v1/public/slot/${tok(w1.id)}`, { answer: 'accept' });
    expect(lost.status).toBe(409);
    expect(lost.body.error).toBe('slot_taken');
    const appts = (await owner.get(`/v1/clinic/schedule/appointments?from=${new Date(start.getTime() - 3_600_000).toISOString()}&to=${new Date(start.getTime() + 3_600_000).toISOString()}`)).body as any[];
    expect(appts.some((x) => x.patient_id === w2.id && x.status === 'booked')).toBe(true);
    const wl = (await owner.get('/v1/clinic/waitlist')).body as any[];
    expect(wl.map((x) => x.patient_id)).toEqual([w1.id]);
  });

  it('forecasts cash for 52 weeks and compares what-if scenarios', async () => {
    const { owner } = await setup();
    await owner.post('/v1/clinic/recurring-costs', { label: 'Rent', amount: 20000, every: 'month' });
    const sc = (await owner.post('/v1/clinic/forecast/scenarios', { name: 'Second dentist', params: { add_dentists: 1, dentist_cost_month: 18000 } })).body;
    const f = (await owner.get(`/v1/clinic/forecast?compare=${sc.id}`)).body;
    expect(f.results).toHaveLength(2);
    expect(f.results[0].weeks).toHaveLength(52);
    expect(f.results[0].totals.out).toBeGreaterThanOrEqual(20000 * 12);
    expect(f.results[1].totals.out).toBeGreaterThan(f.results[0].totals.out);
    const pv = (await owner.post('/v1/clinic/forecast/preview', { params: { price_change_pct: 10 } })).body;
    expect(pv.results[1].name).toBe('preview');
  });

  it('rolls up branches, exports for Excel and serves the reporting API to a key', async () => {
    const t = await signupClinic(app, { package: 'group', country: 'EG', mode: 'paid', branches: 2 });
    const owner = client(app, t.token);
    const rb = (await owner.get(`/v1/clinic/kpi/branches?from=${addDays(-29)}&to=${today()}`)).body;
    expect(rb.branches).toHaveLength(2);
    expect(rb.branches[0].rank).toBe(1);
    const x = await app.inject({ method: 'GET', url: `/v1/clinic/kpi/export?from=${addDays(-29)}&to=${today()}`, headers: { authorization: `Bearer ${t.token}` } });
    expect(x.headers['content-type']).toContain('text/csv');
    expect(x.body).toContain('chair_utilisation');

    const k = (await owner.post('/v1/clinic/api-keys', { name: 'Power BI' })).body;
    expect(k.key).toMatch(/^hk_/);
    const rep = await app.inject({ method: 'GET', url: `/v1/reporting/kpi?from=${addDays(-29)}&to=${today()}`, headers: { authorization: `Bearer ${k.key}` } });
    expect(rep.statusCode).toBe(200);
    expect(rep.json().current).toHaveProperty('production');
    const ds = await app.inject({ method: 'GET', url: `/v1/reporting/datasets/patients?from=${addDays(-1)}&to=${today()}`, headers: { authorization: `Bearer ${k.key}` } });
    expect(ds.json().columns).not.toContain('mobile');
    expect((await app.inject({ method: 'GET', url: '/v1/reporting/branches' })).statusCode).toBe(401);
    await owner.del(`/v1/clinic/api-keys/${k.id}`);
    expect((await app.inject({ method: 'GET', url: '/v1/reporting/branches', headers: { authorization: `Bearer ${k.key}` } })).statusCode).toBe(401);
  });

  it('keeps add-on modules to the packages that have them', async () => {
    const { owner } = await setup('pro');
    expect((await owner.get('/v1/clinic/forecast')).body.error).toBe('module_not_subscribed');
    expect((await owner.get('/v1/clinic/waitlist')).body.error).toBe('module_not_subscribed');
    expect((await owner.get(`/v1/clinic/kpi?from=${today()}&to=${today()}`)).status).toBe(200);
  });
});
