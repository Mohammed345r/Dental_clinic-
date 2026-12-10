import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { adminToken, client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { localStorage, setStorage } from '../src/lib/storage.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { settleAnalyses } from '../src/routes/images.js';
import { cariesRisk, diabetesScreen, perioRisk, surgicalRisk, type CariesInput, type SurgInput } from '../src/domain/predictions.js';
import { summarize, type PerioData } from '../src/domain/perio.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-prd-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { setAiProvider(null); await app.close(); await pool.end(); });

const SIG = 'data:image/png;base64,' + 'A'.repeat(40);

/** A perio chart: every tooth 2–3 mm, with deeper pockets on the teeth given. */
function chart(deep: Record<string, number>, opts: { bop?: boolean; mobility?: number; rec?: number } = {}): PerioData {
  const d: PerioData = {};
  for (const t of ['17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27', '47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37']) {
    const pd = deep[t] ?? 2;
    d[t] = { mobility: deep[t] ? opts.mobility ?? 0 : 0, sites: Object.fromEntries(['MB', 'B', 'DB', 'ML', 'L', 'DL'].map((s, i) => [s, { pd: i === 0 ? pd : Math.min(pd, 3), rec: opts.rec ?? 0, bop: !!opts.bop && i === 0 }])) };
  }
  return d;
}
const exam = (data: PerioData, at = '2026-12-01T10:00:00Z') => ({ data, summary: summarize(data), at });

describe('prediction rules (pure)', () => {
  const caries: CariesInput = { ageYears: 30, charted: true, activeLesions: 0, recentRestorations: 0, plaquePct: 10, sugar: 'low', fluoride: 'toothpaste', dryMouth: [], diabetes: false };

  it('caries: insufficient without the key inputs, levels and prevention with them', () => {
    const none = cariesRisk({ ...caries, sugar: null, charted: false, plaquePct: null }, 'car-1.1');
    expect(none.status).toBe('insufficient');
    expect(none.level).toBe(null);
    expect(none.missing).toEqual(['chart', 'diet', 'plaque']);
    const low = cariesRisk(caries, 'car-1.1');
    expect(low).toMatchObject({ status: 'scored', level: 'low', result: { recall_months: 12, prevention: [] } });
    const high = cariesRisk({ ...caries, activeLesions: 2, sugar: 'high', ageYears: 12 }, 'car-1.1');
    expect(high.level).toBe('high');
    expect(high.factors[0].code).toBe('active_caries');
    expect((high.result.prevention as { code: string }[]).map((p) => p.code)).toEqual(['PED-FLUOR', 'SEALANT', 'DIET-CNS']);
    expect(high.result.recall_months).toBe(3);
    expect(cariesRisk({ ...caries, activeLesions: 3, sugar: 'high', dryMouth: ['SSRI'] }, 'car-1.1').level).toBe('extreme');
    // Versions differ: 1.0 weighs sugar less.
    const v = { ...caries, sugar: 'high' as const, fluoride: 'none' as const };
    expect(cariesRisk(v, 'car-1.1').value).toBe(4);
    expect(cariesRisk(v, 'car-1.0').value).toBe(3);
  });

  it('perio: 2018 stage and grade, progression, tooth loss, maintenance and referral', () => {
    expect(perioRisk({ ageYears: 40, exam: null, previous: null, boneLoss: [], smoking: null, cigarettes: null, diabetes: false }, 'per-1.0'))
      .toMatchObject({ status: 'insufficient', missing: ['perio_exam', 'smoking', 'bone_loss_xray', 'previous_exam'] });
    const healthy = perioRisk({ ageYears: 40, exam: exam(chart({})), previous: null, boneLoss: [], smoking: 'never', cigarettes: null, diabetes: false }, 'per-1.0');
    expect(healthy.result).toMatchObject({ diagnosis: 'healthy', stage: null, maintenance_months: 12, refer: false });
    expect(healthy.level).toBe('low');

    const mild = perioRisk({ ageYears: 45, exam: exam(chart({ 16: 4, 26: 4, 36: 4, 46: 4 })), previous: null, boneLoss: [], smoking: 'never', cigarettes: null, diabetes: false }, 'per-1.0');
    expect(mild.result).toMatchObject({ diagnosis: 'periodontitis', stage: 'II', grade: 'B', extent: 'localized', refer: false });

    const severe = perioRisk({
      ageYears: 38, exam: exam(chart({ 16: 7, 26: 6, 36: 6, 46: 7, 11: 5, 21: 5, 31: 5, 41: 5, 14: 5 }, { bop: true, mobility: 2 })), previous: null,
      boneLoss: [{ tooth: '46', severity: 'advanced' }], smoking: 'current', cigarettes: 20, diabetes: true,
    }, 'per-1.0');
    expect(severe.result).toMatchObject({ stage: 'III', grade: 'C', extent: 'generalized', refer: true, maintenance_months: 3 });
    expect(severe.level).toBe('high');
    const loss = severe.result.tooth_loss_10y as Record<string, number>;
    expect(loss['46']).toBeGreaterThan(loss['45']);
    expect((severe.result.teeth_at_risk as string[])[0]).toBe('46');
    expect(severe.factors.some((f) => f.code === 'smoking')).toBe(true);

    // Direct evidence: pockets 2 mm deeper than half a year ago make it grade C.
    const before = exam(chart({ 16: 4, 26: 4, 36: 4 }), '2026-03-01T10:00:00Z');
    const after = exam(chart({ 16: 6, 26: 6, 36: 6 }), '2026-12-01T10:00:00Z');
    expect(perioRisk({ ageYears: 50, exam: after, previous: before, boneLoss: [], smoking: 'never', cigarettes: null, diabetes: false }, 'per-1.0').result.grade).toBe('C');
  });

  it('surgery: MRONJ by drug, indication and years; nerve proximity; insufficient data still needs acknowledging', () => {
    const base: SurgInput = { ageYears: 60, tooth: '46', procedure: 'EXT-S', drugs: [], steroids: false, diabetes: false, smoking: false, hasCbct: false, nerve: null, at: '2026-12-10' };
    expect(surgicalRisk(base, 'srg-1.0')).toMatchObject({ status: 'scored', level: 'low', result: { requires_ack: false, mronj: null } });
    const oral = surgicalRisk({ ...base, drugs: [{ term: 'alendronate', label: 'Alendronate', since: '2020-01', route: 'oral', indication: 'osteoporosis' }] }, 'srg-1.0');
    expect(oral.level).toBe('moderate');
    expect(oral.result.requires_ack).toBe(false);
    const onc = surgicalRisk({ ...base, drugs: [{ term: 'zoledronate', label: 'Zometa', since: '2025-01', route: 'iv', indication: 'cancer' }] }, 'srg-1.0');
    expect(onc).toMatchObject({ level: 'high', result: { requires_ack: true } });
    expect((onc.result.mronj as { pct: number }).pct).toBeGreaterThan(1.6); // mandible raises it
    const unknown = surgicalRisk({ ...base, drugs: [{ term: 'denosumab', label: 'Prolia', since: null, route: null, indication: null }] }, 'srg-1.0');
    expect(unknown).toMatchObject({ status: 'insufficient', level: null, result: { requires_ack: true } });
    expect(unknown.missing).toEqual(['duration:denosumab', 'indication:denosumab']);

    const wisdom = { ...base, tooth: '48', procedure: 'EXT-SURG' };
    expect(surgicalRisk(wisdom, 'srg-1.0').missing).toContain('cbct');
    expect(surgicalRisk({ ...wisdom, hasCbct: true }, 'srg-1.0').missing).toContain('nerve_assessment');
    const contact = surgicalRisk({ ...wisdom, hasCbct: true, nerve: { class: 'contact', decided: true } }, 'srg-1.0');
    expect(contact).toMatchObject({ level: 'high', result: { requires_ack: true, nerve: { suggestion: 'coronectomy_or_referral' } } });
  });

  it('pilot diabetes screen needs BMI and an exam, and stands down when diabetes is known', () => {
    const e = exam(chart({ 16: 5, 26: 5 }, { mobility: 2, rec: 3, bop: true }));
    expect(diabetesScreen({ ageYears: 55, exam: e, heightCm: null, weightKg: 90, diabetesKnown: false }, 'sys-0.1').missing).toEqual(['bmi']);
    const r = diabetesScreen({ ageYears: 58, exam: e, heightCm: 165, weightKg: 98, diabetesKnown: false }, 'sys-0.1');
    expect(r.status).toBe('scored');
    expect(r.result.suggest_hba1c).toBe(true);
    expect(diabetesScreen({ ageYears: 58, exam: e, heightCm: 165, weightKg: 98, diabetesKnown: true }, 'sys-0.1').result.already_diagnosed).toBe(true);
  });
});

async function setup(pkg = 'group') {
  const t = await signupClinic(app, { package: pkg, mode: 'paid' });
  const owner = client(app, t.token);
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  const patient = async (birth = '1965-06-01') => (await owner.post('/v1/clinic/patients', { first_name: 'Risk', last_name: 'Test', birth_date: birth })).body;
  const plan = async (pid: string, code: string, tooth: string, accept = true) => {
    const p = (await owner.post(`/v1/clinic/patients/${pid}/plans`, { title: code, options: [{ label: 'A', items: [{ procedure_id: proc(code).id, tooth }] }] })).body;
    if (accept) await owner.post(`/v1/clinic/plans/${p.id}/accept`, { option_id: p.options[0].id, signer_name: 'Risk', signature: SIG });
    return p.options[0].items[0].id as string;
  };
  return { t, owner, proc, patient, plan };
}
const find = (r: any, model: string, subject = '') => r.predictions.find((p: any) => p.model === model && p.subject === subject);

describe('prediction models in the patient file', () => {
  it('scores caries with factors and version, recomputes when inputs change, and takes feedback', async () => {
    const { owner, patient } = await setup();
    const p = await patient('1996-01-01');
    let r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    const first = find(r, 'PRD-CARIES');
    expect(first).toMatchObject({ status: 'insufficient', level: null, version: 'car-1.1', label: 'live' });
    expect(first.missing).toEqual(expect.arrayContaining(['chart', 'diet', 'fluoride']));
    expect(find(r, 'PRD-PERIO')).toMatchObject({ status: 'insufficient', missing: expect.arrayContaining(['perio_exam']) });
    expect(find(r, 'PRD-SYS')).toBeUndefined(); // pilot: not enabled for this clinic

    // Same inputs: the same score, not a new one.
    expect(find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-CARIES').id).toBe(first.id);

    await owner.put(`/v1/clinic/patients/${p.id}/risk-factors`, { sugar: 'high', fluoride: 'none' });
    const ch = await owner.post(`/v1/clinic/patients/${p.id}/chart`, { entries: [{ tooth: '16', surfaces: ['O'], condition: 'caries', state: 'existing' }, { tooth: '26', surfaces: ['O'], condition: 'caries', state: 'existing' }] });
    expect(ch.status).toBe(201);
    r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    const c = find(r, 'PRD-CARIES');
    expect(c.id).not.toBe(first.id);
    expect(c).toMatchObject({ status: 'scored', level: 'high', version: 'car-1.1' });
    expect(c.factors.map((f: any) => f.code)).toEqual(expect.arrayContaining(['active_caries', 'sugar', 'fluoride']));
    expect(c.computed_at).toBeTruthy();
    expect(c.result.recall_months).toBe(3);
    expect(c.history.map((h: any) => h.id)).toContain(first.id);
    expect(r.factors).toMatchObject({ sugar: 'high', fluoride: 'none' });

    const bad = await owner.post(`/v1/clinic/predictions/${c.id}/feedback`, { agree: false });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('disagree_reason_required');
    expect((await owner.post(`/v1/clinic/predictions/${c.id}/feedback`, { agree: false, reason: 'Lesions are arrested' })).status).toBe(200);
    expect((await owner.post(`/v1/clinic/predictions/${c.id}/feedback`, { agree: true })).status).toBe(200); // changes the answer
    r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    expect(find(r, 'PRD-CARIES')).toMatchObject({ agreed: 1, disagreed: 0, my_feedback: { agree: true } });
    expect((await owner.post(`/v1/clinic/predictions/${first.id}/feedback`, { agree: true })).body.error).toBe('nothing_to_judge');
  });

  it('blocks completing a high-risk extraction until the dentist acknowledges the alert (FR-SUR-03)', async () => {
    const { owner, patient, plan } = await setup();
    const p = await patient();
    const med = await owner.post(`/v1/clinic/patients/${p.id}/medical`, { kind: 'medication', term: 'zoledronate', label: 'Zometa 4 mg IV monthly' });
    expect(med.status).toBe(201);
    const item = await plan(p.id, 'EXT-S', '46');
    let r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    let s = find(r, 'PRD-SURG', item);
    expect(s).toMatchObject({ status: 'insufficient', result: { requires_ack: true }, item: { tooth: '46' } });
    expect(s.missing).toEqual(expect.arrayContaining(['duration:zoledronate', 'indication:zoledronate']));

    // The dentist fills in the duration and indication: a new score, high risk.
    await owner.patch(`/v1/clinic/patients/${p.id}/medical/${med.body.id}`, { data: { since: '2024-02', route: 'iv', indication: 'cancer' } });
    const blocked = await owner.post(`/v1/clinic/plan-items/${item}/complete`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('surgical_alert_unacknowledged');
    r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    s = find(r, 'PRD-SURG', item);
    expect(s).toMatchObject({ status: 'scored', level: 'high', result: { requires_ack: true, mronj: { level: 'high' } } });
    const ack = await owner.post(`/v1/clinic/predictions/${s.id}/acknowledge`, { note: 'Discussed with oncologist; drug holiday not advised' });
    expect(ack.status).toBe(200);
    expect((await owner.post(`/v1/clinic/predictions/${s.id}/acknowledge`, {})).body.error).toBe('already_acknowledged');
    const done = await owner.post(`/v1/clinic/plan-items/${item}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // Done: the extraction no longer has a live check.
    expect(find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SURG', item)).toBeUndefined();

    // A low-risk extraction is not blocked.
    const q = await patient('1990-01-01');
    const easy = await plan(q.id, 'EXT-S', '15');
    expect((await owner.post(`/v1/clinic/plan-items/${easy}/complete`)).status).toBe(200);
  });

  it('reads nerve proximity of a lower third molar on a CBCT; the dentist decides', async () => {
    const { t, owner, patient, plan } = await setup();
    const p = await patient('1999-01-01');
    const item = await plan(p.id, 'EXT-SURG', '48', false);
    expect(find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SURG', item).missing).toContain('cbct');
    const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 90, g: 90, b: 90 } } }).png().toBuffer();
    const up = await app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/images?name=cbct.png&kind=cbct`, payload: png, headers: { authorization: `Bearer ${t.token}`, 'content-type': 'image/png' } });
    expect(up.statusCode).toBe(201);
    await settleAnalyses();
    const img = up.json();
    expect(find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SURG', item).missing).toContain('nerve_assessment');
    const ai = await owner.post(`/v1/clinic/images/${img.id}/nerve`, { tooth: '48' });
    expect(ai.body).toMatchObject({ tooth: '48', ai_class: 'contact', class: null });
    let s = find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SURG', item);
    expect(s).toMatchObject({ level: 'high', result: { requires_ack: true, nerve: { class: 'contact', decided: false, suggestion: 'coronectomy_or_referral' } } });
    await owner.put(`/v1/clinic/images/${img.id}/nerve`, { tooth: '48', class: 'within_2mm' });
    s = find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SURG', item);
    expect(s).toMatchObject({ level: 'moderate', result: { requires_ack: false, nerve: { class: 'within_2mm', decided: true } } });
    expect((await owner.get(`/v1/clinic/patients/${p.id}/nerve`)).body.assessments[0]).toMatchObject({ ai_class: 'contact', class: 'within_2mm' });
    const notCbct = await owner.post(`/v1/clinic/images/${img.id}/nerve`, { tooth: '38' });
    expect(notCbct.status).toBe(200);
  });

  it('pilot models need the Admin; versions roll back and show agreement (FR-PRD-05/06)', async () => {
    const { t, owner, patient } = await setup();
    const admin = client(app, await adminToken(app));
    const p = await patient('1970-01-01');
    await owner.put(`/v1/clinic/patients/${p.id}/risk-factors`, { sugar: 'high', fluoride: 'none', height_cm: 170 });
    await owner.post(`/v1/clinic/patients/${p.id}/chart`, { entries: [{ tooth: '36', surfaces: ['O'], condition: 'caries', state: 'existing' }] });
    const c = find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-CARIES');
    await owner.post(`/v1/clinic/predictions/${c.id}/feedback`, { agree: false, reason: 'Diet is better than reported' });

    expect((await admin.post(`/v1/admin/tenants/${t.tenantId}/pilot-modules`, { module_code: 'PRD-CARIES', enabled: true, reason: 'not a pilot' })).body.error).toBe('not_a_pilot_module');
    expect((await admin.post(`/v1/admin/tenants/${t.tenantId}/pilot-modules`, { module_code: 'PRD-SYS', enabled: true, reason: 'pilot site' })).status).toBe(200);
    const sys = find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-SYS');
    expect(sys).toMatchObject({ label: 'pilot', status: 'insufficient', version: 'sys-0.1' });
    expect(sys.missing).toEqual(expect.arrayContaining(['perio_exam', 'bmi']));

    const models = (await admin.get('/v1/admin/prediction-models')).body as any[];
    const cm = models.find((m) => m.code === 'PRD-CARIES');
    expect(cm.versions.map((v: any) => v.version)).toEqual(['car-1.0', 'car-1.1']);
    const live = cm.versions.find((v: any) => v.is_active);
    expect(live.version).toBe('car-1.1');
    expect(live.feedback).toBeGreaterThan(0);
    expect(live.agreement).not.toBe(null);
    expect(models.find((m) => m.code === 'PRD-SYS')).toMatchObject({ label: 'pilot' });

    try {
      const rb = await admin.post('/v1/admin/prediction-models/PRD-CARIES/activate', { version: 'car-1.0', reason: 'regression in 1.1' });
      expect(rb.body).toMatchObject({ version: 'car-1.0', previous: 'car-1.1' });
      const again = find((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body, 'PRD-CARIES');
      expect(again.version).toBe('car-1.0');
      expect(again.id).not.toBe(c.id);
      expect(again.value).toBe(c.value - 1);
      expect((await admin.post('/v1/admin/prediction-models/PRD-CARIES/activate', { version: 'car-1.0', reason: 'again' })).body.error).toBe('already_active');
    } finally {
      await admin.post('/v1/admin/prediction-models/PRD-CARIES/activate', { version: 'car-1.1', reason: 'restore' });
    }
  });

  it('follows the package: Pro has caries and perio, not surgical alerts', async () => {
    const { t, owner, patient, plan } = await setup('pro');
    const p = await patient();
    await owner.post(`/v1/clinic/patients/${p.id}/medical`, { kind: 'medication', term: 'zoledronate', label: 'Zometa', data: { since: '2020-01', indication: 'cancer' } });
    const item = await plan(p.id, 'EXT-S', '36');
    const r = (await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body;
    expect(r.predictions.map((x: any) => x.model).sort()).toEqual(['PRD-CARIES', 'PRD-PERIO']);
    expect((await owner.post(`/v1/clinic/plan-items/${item}/complete`)).status).toBe(200);
    expect((await owner.post(`/v1/clinic/images/${p.id}/nerve`, { tooth: '48' })).body.error).toBe('module_not_subscribed');
    // A pilot model needs only the Admin's switch, whatever the package (FR-PRD-05).
    const admin = client(app, await adminToken(app));
    await admin.post(`/v1/admin/tenants/${t.tenantId}/pilot-modules`, { module_code: 'PRD-SYS', enabled: true, reason: 'pilot on pro' });
    expect((await owner.get(`/v1/clinic/patients/${p.id}/predictions`)).body.predictions.some((x: any) => x.model === 'PRD-SYS')).toBe(true);
    const basic = await setup('basic');
    const q = await basic.patient();
    expect((await basic.owner.get(`/v1/clinic/patients/${q.id}/predictions`)).body.error).toBe('module_not_subscribed');
  });
});
