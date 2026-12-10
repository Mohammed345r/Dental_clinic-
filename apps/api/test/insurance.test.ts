import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { estimateShare, scrubClaim } from '../src/domain/insurance.js';
import { claimSubmissionXml, nphiesBundle, readClaimResponse, readRemittance } from '../src/services/rails.js';
import { pollClaims } from '../src/services/insurance.js';

let app: FastifyInstance;
beforeAll(async () => { setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { setAiProvider(null); await app.close(); await pool.end(); });

const RULES = {
  coverage: { checkup: 100, hygiene: 80, restorative: 80, endo: 70, prosthetic: 50, default: 0 },
  annual_limit: 2000, xray_required: ['endo'], narrative_required: ['prosthetic'], exclusions: ['cosmetic'],
  frequency: [{ match: 'hygiene', months: 6, max: 1 }], dev_deny: ['CRN-ZR'],
};
const POLICY_TEXT = 'Dental benefit: annual maximum SAR 2,000.\nWaiting period: 90 days for crowns and bridges.\nCosmetic procedures, including whitening and veneers, are excluded.';

describe('insurance rules (pure)', () => {
  it('splits fees by category, co-pay, exclusions, waiting periods and the annual limit', () => {
    const e = estimateShare([
      { code: 'SCALE', category: 'hygiene', amount: 200 }, { code: 'RCT', category: 'endo', amount: 1000 },
      { code: 'WHITEN', category: 'cosmetic', amount: 800 }, { code: 'CRN', category: 'prosthetic', amount: 3000 },
    ], { ...RULES, copay_pct: 10, waiting_days: { prosthetic: 90 } }, { used: 500, policy: { valid_from: new Date(Date.now() - 30 * 86_400_000) } });
    expect(e.lines.map((l) => [l.insurance, l.reason])).toEqual([[144, 'copay'], [630, 'copay'], [0, 'excluded'], [0, 'waiting_period']]);
    expect(e.limit_left).toBe(726);
    const capped = estimateShare([{ code: 'RCT', category: 'endo', amount: 4000 }], RULES, { used: 0 });
    expect(capped.lines[0]).toMatchObject({ insurance: 2000, patient: 2000, reason: 'limit_reached' });
  });

  it('finds what a payer would reject before the claim is sent', () => {
    const issues = scrubClaim({
      kind: 'claim', narrative_approved: false, preauth_ref: null, policy: { is_active: true, valid_to: '2099-01-01' },
      lines: [
        { code: 'RCT', category: 'endo', amount: 1000, tooth: '36', service_date: '2026-11-01', images: 0 },
        { code: 'FIL', category: 'restorative', amount: 300, tooth: null, service_date: '2026-11-01', images: 0 },
        { code: 'SCALE', category: 'hygiene', amount: 200, tooth: null, service_date: '2026-11-01', images: 0 },
        { code: 'CRN', category: 'prosthetic', amount: 1500, tooth: '99', service_date: '2026-11-01', images: 1 },
      ],
    }, RULES, [{ code: 'SCALE', category: 'hygiene', tooth: null, service_date: '2026-08-01' }]);
    expect(issues.map((i) => `${i.code}@${i.item}`).sort()).toEqual(['frequency_limit@2', 'invalid_tooth@3', 'narrative_required@null', 'tooth_required@1', 'xray_required@0']);
  });

  it('builds the Nphies bundle and the eClaimLink XML, and reads the answers', () => {
    const c = {
      id: randomUUID(), number: 'CLM-000001', kind: 'claim' as const, total: 1000, claimed: 700, narrative: 'Deep caries', preauth_ref: null, created_at: new Date('2026-11-01'),
      patient: { id: 'p1', name: 'Sara Ali', birth_date: '1990-01-01', sex: 'F' }, policy: { member_no: 'M-1', policy_no: null, class: 'A', valid_from: null, valid_to: null },
      payer: { name: 'Bupa', payer_code: '7001', rules: {} }, provider: { name: 'Clinic', license: 'PR-1' }, dentist: { name: 'Dr X', license: 'D-1' },
      items: [{ id: 'i1', code: 'RCT-MOL', category: 'endo', description: 'Root canal', tooth: '36', service_date: '2026-11-01', amount: 1000, claimed: 700 }],
    };
    const b = nphiesBundle(c, { license: 'PR-1' });
    const claim = b.entry[1].resource as any;
    expect(claim).toMatchObject({ resourceType: 'Claim', use: 'claim', total: { value: 1000, currency: 'SAR' } });
    expect(claim.item[0].bodySite.coding[0].code).toBe('36');
    const resp = { entry: [{ resource: { resourceType: 'ClaimResponse', outcome: 'complete', item: [{ itemSequence: 1, adjudication: [{ category: { coding: [{ code: 'benefit' }] }, amount: { value: 500 } }] }] } }] };
    expect(readClaimResponse(resp, c.items)).toMatchObject({ status: 'approved', items: [{ id: 'i1', approved: 500 }] });
    const xml = claimSubmissionXml(c, { sender_id: 'DHA-F-1' });
    expect(xml).toContain('<Net>700.00</Net>');
    expect(xml).toContain('<Observation><Type>Universal Dental</Type><Code>36</Code></Observation>');
    expect(readRemittance('<Remittance.Advice><Claim><PaymentReference>EFT-9</PaymentReference><Activity><ID>i1</ID><PaymentAmount>0</PaymentAmount><DenialCode>MNEC-003</DenialCode></Activity></Claim></Remittance.Advice>', c.items))
      .toMatchObject({ status: 'rejected', denial_code: 'MNEC-003', payment_ref: 'EFT-9' });
  });
});

async function setup(country: 'SA' | 'EG', rail: string) {
  const t = await signupClinic(app, { package: 'group', country, mode: 'paid' });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'SA-1', specialty: 'General', working_hours: { [b]: [0, 1, 2, 3, 4].map((day) => ({ day, from: '09:00', to: '17:00' })) } });
  const payer = (await owner.post('/v1/clinic/payers', { name: `Payer ${uniq()}`, rail, payer_code: '7001', rules: RULES, policy_text: POLICY_TEXT })).body;
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Sara', last_name: 'Ali', mobile: `+9665${uniq().padStart(8, '0').slice(-8)}`, nationality: 'EG' })).body;
  const policy = (await owner.post(`/v1/clinic/patients/${patient.id}/policies`, { payer_id: payer.id, member_no: 'M-123', class: 'A', valid_from: '2026-01-01', valid_to: '2099-12-31' })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  const charge = (code: string, amount: number, tooth: string | null = null) => withTenant(t.tenantId, async (db) => (await db.query(
    'INSERT INTO charges (tenant_id, patient_id, branch_id, procedure_id, description, tooth, amount, posted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [t.tenantId, patient.id, b, proc(code).id, proc(code).name_en, tooth, amount, t.ownerId])).rows[0].id as string);
  const xray = (tooth: number) => withTenant(t.tenantId, async (db) => (await db.query(
    `INSERT INTO images (tenant_id, patient_id, branch_id, kind, teeth, original_key, original_name, format, bytes, sha256) VALUES ($1,$2,$3,'periapical',$4,'k','pa.png','png',10,$5) RETURNING id`,
    [t.tenantId, patient.id, b, [tooth], randomUUID()])).rows[0].id as string);
  return { t, owner, payer, patient, policy, proc, charge, xray };
}

describe('eligibility, plan shares and the coordinator (RCM-ELIG, RCM-AIC)', () => {
  it('checks eligibility, splits each plan option, sends the share, and answers from the policy', async () => {
    const { owner, patient, policy, proc } = await setup('SA', 'nphies');
    const e = (await owner.post(`/v1/clinic/policies/${policy.id}/eligibility`, {})).body;
    expect(e).toMatchObject({ eligible: true, annual_limit: 2000, remaining: 2000, used: 0 });
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/policies`)).body[0].eligibility.eligible).toBe(true);

    const plan = (await owner.post(`/v1/clinic/patients/${patient.id}/plans`, { title: 'Molar', options: [
      { label: 'Save', items: [{ procedure_id: proc('RCT-MOL').id, tooth: '36' }, { procedure_id: proc('CRN-ZR').id, tooth: '36', phase: 2 }] },
      { label: 'Whiten', items: [{ procedure_id: proc('WHITEN').id }] },
    ] })).body;
    const est = (await owner.get(`/v1/clinic/plans/${plan.id}/insurance`)).body;
    expect(est.policy.payer_name).toContain('Payer');
    const [save, whiten] = est.options;
    expect(save.insurance).toBeCloseTo(save.items[0].amount * 0.7 + save.items[1].amount * 0.5, 1);
    expect(whiten).toMatchObject({ insurance: 0, items: [{ reason: 'excluded' }] });
    expect((await owner.post(`/v1/clinic/plans/${plan.id}/insurance/send`, { channel: 'sms' })).body).toEqual({ ok: true });

    const a = (await owner.post(`/v1/clinic/policies/${policy.id}/ask`, { question: 'Is there a waiting period for crowns?', locale: 'en' })).body;
    expect(a.answer).toContain('90 days');
  });
});

describe('claims: scrub, send on the rail, partial payment, denial and appeal (RCM-SCRUB, RCM-RAILS, RCM-DENY)', () => {
  it('runs the whole cycle and keeps the patient balance right', async () => {
    const { owner, patient, charge, xray } = await setup('SA', 'nphies');
    await charge('SCALE', 200); await charge('RCT-MOL', 1000, '36'); await charge('CRN-ZR', 1500, '36'); await charge('WHITEN', 800);
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals.balance).toBe(3500);

    let c = (await owner.post(`/v1/clinic/patients/${patient.id}/claims`, {})).body;
    expect(c).toMatchObject({ status: 'draft', total: 3500, claimed: 160 + 700 + 750, clean: false });
    expect(c.issues.map((i: any) => i.code).sort(), JSON.stringify(c.issues)).toEqual(['excluded', 'narrative_required', 'xray_required']);
    expect((await owner.post(`/v1/clinic/claims/${c.id}/submit`)).body.error).toBe('claim_not_clean');

    const whiten = c.items.find((i: any) => i.code === 'WHITEN');
    c = (await owner.del(`/v1/clinic/claims/${c.id}/items/${whiten.id}`)).body;
    const rct = c.items.find((i: any) => i.code === 'RCT-MOL');
    c = (await owner.put(`/v1/clinic/claims/${c.id}/items/${rct.id}`, { image_ids: [await xray(36)] })).body;
    c = (await owner.post(`/v1/clinic/claims/${c.id}/narrative`, { locale: 'en' })).body;
    expect(c.narrative_status).toBe('draft');
    expect(c.issues.map((i: any) => i.code)).toEqual(['narrative_required']);
    c = (await owner.put(`/v1/clinic/claims/${c.id}/narrative`, { text: c.narrative + '\nApproved by the dentist.', approve: true })).body;
    expect(c.clean).toBe(true);
    c = (await owner.post(`/v1/clinic/claims/${c.id}/submit`)).body;
    expect(c).toMatchObject({ status: 'submitted', rail_ref: expect.stringContaining('NPHIES') });
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals).toMatchObject({ insurance: 1610, balance: 1890 });

    // FR-RAIL-03: the rail answers; the crown is denied, the rest approved, then paid.
    await pollClaims();
    c = (await owner.get(`/v1/clinic/claims/${c.id}`)).body;
    expect(c).toMatchObject({ status: 'partial', approved: 860, denial_code: 'MEDICAL_NECESSITY' });
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals).toMatchObject({ insurance: 860, balance: 2640 });
    await pollClaims();
    c = (await owner.get(`/v1/clinic/claims/${c.id}`)).body;
    expect(c).toMatchObject({ status: 'partial', paid: 860, payments: [{ amount: 860 }] });

    // FR-DEN-01/02: the denial queue, a drafted appeal the user edits and submits, then the payer reverses.
    const q = (await owner.get('/v1/clinic/denials')).body;
    expect(q[0]).toMatchObject({ id: c.id, denied: 750, denial_code: 'MEDICAL_NECESSITY' });
    const drafted = (await owner.post(`/v1/clinic/claims/${c.id}/appeal/draft`, { locale: 'en' })).body;
    expect(drafted).toMatchObject({ appeal_status: 'draft', suggestion: 'attach_evidence' });
    expect(drafted.appeal_letter).toContain('Subject');
    c = (await owner.post(`/v1/clinic/claims/${c.id}/appeal`, { letter: drafted.appeal_letter + '\nThe radiograph shows a fractured cusp.' })).body;
    expect(c).toMatchObject({ status: 'appealed', appeal_status: 'submitted' });
    const crown = c.items.find((i: any) => i.code === 'CRN-ZR');
    c = (await owner.post(`/v1/clinic/claims/${c.id}/decision`, { items: c.items.map((i: any) => ({ id: i.id, approved: i.claimed })) })).body;
    expect(c).toMatchObject({ status: 'approved', approved: 1610, appeal_status: 'won' });
    expect(c.items.find((i: any) => i.id === crown.id).denial_code).toBeNull();
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals.balance).toBe(1890);

    // FR-DEN-03 and a second cleaning within six months.
    const rep = (await owner.get('/v1/clinic/reports/denials?by=reason')).body;
    expect(rep.rows.length).toBe(0); // the appeal cleared the denial
    expect((await owner.get('/v1/clinic/reports/denials?by=payer')).body.rows[0]).toMatchObject({ claims: 1, rate: 0 });
    const again = await charge('SCALE', 200);
    const c2 = (await owner.post(`/v1/clinic/patients/${patient.id}/claims`, { charge_ids: [again] })).body;
    expect(c2.issues.map((i: any) => i.code).sort()).toEqual(['duplicate', 'frequency_limit']);
  });

  it('a payer without an API: the claim is sent by hand and its answer and payment entered', async () => {
    const { owner, patient, charge } = await setup('EG', 'tpa');
    await charge('FIL-COMP', 600, '14');
    let c = (await owner.post(`/v1/clinic/patients/${patient.id}/claims`, {})).body;
    c = (await owner.post(`/v1/clinic/claims/${c.id}/submit`)).body;
    expect(c).toMatchObject({ status: 'submitted', rail_ref: null, claimed: 480 });
    await pollClaims();
    expect((await owner.get(`/v1/clinic/claims/${c.id}`)).body.status).toBe('submitted');
    c = (await owner.post(`/v1/clinic/claims/${c.id}/decision`, { items: [{ id: c.items[0].id, approved: 400, denial_code: 'TARIFF' }], denial_reason: 'Paid at tariff' })).body;
    expect(c).toMatchObject({ status: 'partial', approved: 400, denial_reason: 'Paid at tariff' });
    expect((await owner.post(`/v1/clinic/claims/${c.id}/payments`, { amount: 500 })).body.error).toBe('payment_too_high');
    c = (await owner.post(`/v1/clinic/claims/${c.id}/payments`, { amount: 400, reference: 'CHQ-1' })).body;
    expect(c.paid).toBe(400);
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/account`)).body.totals).toMatchObject({ insurance: 400, balance: 200 });
    expect((await owner.get('/v1/clinic/insurance/summary')).body).toMatchObject({ receivable: 0, denied: 1 });
  });

  it('a pre-authorisation for planned work, then the claim carries its reference', async () => {
    const { owner, patient, proc, charge, xray } = await setup('SA', 'nphies');
    await owner.put(`/v1/clinic/payers/${(await owner.get('/v1/clinic/payers')).body.payers[0].id}`, {
      name: 'Tawuniya', rail: 'nphies', payer_code: '7002', rules: { ...RULES, preauth_over: 1000, narrative_required: [], dev_deny: [] },
    });
    const plan = (await owner.post(`/v1/clinic/patients/${patient.id}/plans`, { title: 'Implant', options: [{ label: 'Implant', items: [{ procedure_id: proc('IMPL').id, tooth: '46' }] }] })).body;
    let pa = (await owner.post(`/v1/clinic/patients/${patient.id}/claims`, { kind: 'preauth', plan_item_ids: [plan.options[0].items[0].id] })).body;
    expect(pa).toMatchObject({ kind: 'preauth', number: 'PA-000001' });
    pa = (await owner.post(`/v1/clinic/claims/${pa.id}/submit`)).body;
    expect(pa.status).toBe('submitted');
    await charge('RCT-MOL', 1200, '46'); await xray(46);
    let c = (await owner.post(`/v1/clinic/patients/${patient.id}/claims`, {})).body;
    expect(c.items[0].images).toHaveLength(1); // attached automatically
    expect(c.issues.map((i: any) => i.code)).toEqual(['preauth_required']);
    c = (await owner.put(`/v1/clinic/claims/${c.id}`, { preauth_ref: 'PA-REF-1' })).body;
    expect(c.clean).toBe(true);
  });
});
