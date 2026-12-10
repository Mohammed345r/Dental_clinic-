import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, staff, uniq } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tx.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';

let app: FastifyInstance;
beforeAll(async () => { setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const SIG = 'data:image/png;base64,' + 'A'.repeat(40);
const today = () => new Date().toISOString().slice(0, 10);
const range = `from=${new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)}&to=${today()}`;

const GOOD = [
  'الدكتور: بص على الأشعة دي، الضرس 36 فيه تسوس واصل للعصب.',
  'الدكتور: عندك اختيارين: علاج عصب وطربوش، أو خلع وزرعة بعدين. العلاج هيحافظ على الضرس.',
  'الدكتور: لو سبناه هتخسر الضرس. التكلفة 4500 وممكن تقسيط على ٣ شهور.',
  'المريض: هو العلاج بيوجع؟',
  'الدكتور: لا، تحت بنج كامل. عندك أي سؤال تاني؟ نحجز الزيارة الجاية الأسبوع ده.',
].join('\n');
const WEAK = [
  'الدكتور: محتاج طربوش على 46.',
  'المريض: هو ده هيقعد قد إيه؟',
  'المريض: وهل التأمين بيغطيه؟',
  'الدكتور: الاستقبال هيقولك على كل حاجة.',
].join('\n');

async function visit(app: FastifyInstance, token: string, patientId: string, transcript: string) {
  const c = client(app, token);
  const s = (await c.post(`/v1/clinic/patients/${patientId}/scribe`, { consent: true, consent_method: 'verbal', language: 'ar-EG' })).body;
  await c.post(`/v1/clinic/scribe/${s.id}/transcript`, { text: transcript });
  await c.post(`/v1/clinic/scribe/${s.id}/end`, { seconds: 300 });
  expect((await c.post(`/v1/clinic/scribe/${s.id}/sign`, { note: { complaint: 'Pain', plan: 'RCT' } })).status).toBe(200);
  return s.id as string;
}

async function reviewed(tenantId: string, sessionId: string) {
  for (let i = 0; i < 40; i++) {
    const r = await withTenant(tenantId, async (db) => (await db.query('SELECT status FROM coaching_reviews WHERE session_id = $1', [sessionId])).rows[0]);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('no review');
}

describe('ambient coaching (FR-CCH-01..04)', () => {
  it('reviews signed visits privately, compares accepted with declined, and gives managers branch trends only', async () => {
    const t = await signupClinic(app, { package: 'group', mode: 'paid' });
    const owner = client(app, t.token);
    const b = t.branchIds[0];
    const d1 = await staff(app, t.token, 'dentist', b);
    const d2 = await staff(app, t.token, 'dentist', b);
    const mgr = await staff(app, t.token, 'branch_manager', b);
    const rec = await staff(app, t.token, 'receptionist', b);
    for (const d of [d1, d2]) await owner.put(`/v1/clinic/users/${d.userId}/dentist-profile`, { license_number: `EG-${uniq()}`, specialty: 'General', working_hours: {} });
    const mk = async (n: string) => (await owner.post('/v1/clinic/patients', { first_name: n, last_name: 'Test', mobile: `+2015${uniq().padStart(8, '0').slice(-8)}` })).body;
    const [p1, p2, p3] = [await mk('Aya'), await mk('Badr'), await mk('Camilia')];

    // Dentist 1: a clear presentation the patient accepts.
    const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
    const rct = procs.find((p) => p.code === 'RCT-MOL');
    const plan = (await client(app, d1.token).post(`/v1/clinic/patients/${p1.id}/plans`, { title: 'RCT 36', options: [{ label: 'A', items: [{ procedure_id: rct.id, tooth: '36' }] }] })).body;
    const s1 = await visit(app, d1.token, p1.id, GOOD);
    await client(app, d1.token).post(`/v1/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'Aya', signature: SIG });
    expect((await reviewed(t.tenantId, s1)).status).toBe('done');

    // Dentist 1 again: a weak one the patient declines.
    const plan2 = (await client(app, d1.token).post(`/v1/clinic/patients/${p2.id}/plans`, { title: 'Crown 46', options: [{ label: 'A', items: [{ procedure_id: rct.id, tooth: '46' }] }] })).body;
    const s2 = await visit(app, d1.token, p2.id, WEAK);
    await withTenant(t.tenantId, (db) => db.query(`UPDATE treatment_plans SET status = 'declined' WHERE id = $1`, [plan2.id]));
    await reviewed(t.tenantId, s2);

    // FR-CCH-01: a visit too short to judge is left alone.
    const s0 = await visit(app, d1.token, p3.id, 'ok');
    await new Promise((r) => setTimeout(r, 200));
    expect(await withTenant(t.tenantId, async (db) => (await db.query('SELECT 1 FROM coaching_reviews WHERE session_id = $1', [s0])).rowCount)).toBe(0);

    // FR-CCH-02/03: dentist 1 reads their own.
    const mine = (await client(app, d1.token).get(`/v1/clinic/coaching/mine?${range}`)).body;
    expect(mine.reviews).toHaveLength(2);
    const good = mine.reviews.find((r: any) => r.session_id === s1);
    const weak = mine.reviews.find((r: any) => r.session_id === s2);
    expect(good).toMatchObject({ outcome: 'accepted', themes: { options_offered: true, cost_discussed: true, visual_aids: true, questions_invited: true } });
    expect(weak.outcome).toBe('declined');
    expect(good.score).toBeGreaterThan(weak.score);
    expect(weak.unanswered).toEqual(['هو ده هيقعد قد إيه؟']);
    expect(good.unanswered).toEqual([]);
    expect(weak.improvements.length).toBeGreaterThan(0);
    expect(JSON.stringify(mine)).not.toContain('transcript');
    expect(mine.totals).toMatchObject({ visits: 2, acceptance: 50 });
    expect(mine.compare.accepted.themes.cost_discussed).toBe(100);
    expect(mine.compare.declined.themes.cost_discussed).toBe(0);
    expect((await client(app, d1.token).post(`/v1/clinic/coaching/reviews/${good.id}/read`)).status).toBe(200);

    // Nobody else reads them: not another dentist, not the manager. The owner does.
    expect((await client(app, d2.token).get(`/v1/clinic/coaching/mine?${range}`)).body.reviews).toHaveLength(0);
    expect((await client(app, d2.token).post(`/v1/clinic/coaching/reviews/${good.id}/read`)).status).toBe(404);
    expect((await client(app, mgr.token).get(`/v1/clinic/coaching/people/${d1.userId}?${range}`)).status).toBe(403);
    expect((await client(app, mgr.token).get(`/v1/clinic/coaching/people?${range}`)).status).toBe(403);
    expect((await client(app, rec.token).get(`/v1/clinic/coaching/trends?${range}`)).status).toBe(403);
    const asOwner = (await owner.get(`/v1/clinic/coaching/people/${d1.userId}?${range}`)).body;
    expect(asOwner.reviews).toHaveLength(2);
    expect((await owner.get(`/v1/clinic/coaching/people?${range}`)).body.people).toEqual([expect.objectContaining({ subject_id: d1.userId, visits: 2, acceptance: 50 })]);

    // FR-CCH-04: with one person reviewed, the branch trend is withheld.
    let tr = (await client(app, mgr.token).get(`/v1/clinic/coaching/trends?${range}`)).body;
    expect(tr.branches).toEqual([expect.objectContaining({ branch_id: b, hidden: true, people: 1 })]);

    // A second dentist reviewed: the trend shows, with no names or reviews in it.
    const s3 = await visit(app, d2.token, p3.id, WEAK);
    await reviewed(t.tenantId, s3);
    tr = (await client(app, mgr.token).get(`/v1/clinic/coaching/trends?${range}`)).body;
    const br = tr.branches[0];
    expect(br).toMatchObject({ hidden: false, people: 2, visits: 3 });
    expect(br.common_questions[0]).toEqual({ text: 'هو ده هيقعد قد إيه', count: 2 });
    const raw = JSON.stringify(tr);
    for (const s of [d1.userId, d2.userId, s1, s2, s3, p1.id]) expect(raw).not.toContain(s);

    // The backfill reviews nothing twice.
    expect((await owner.post('/v1/clinic/coaching/run', {})).body).toMatchObject({ reviewed: 0 });
  });

  it('is closed to clinics whose package has no coaching', async () => {
    const t = await signupClinic(app, { package: 'basic', mode: 'paid' });
    expect((await client(app, t.token).get(`/v1/clinic/coaching/mine?${range}`)).body.error).toBe('module_not_subscribed');
  });
});
