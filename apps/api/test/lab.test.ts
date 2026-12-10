import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { adminToken, client, makeApp, signupClinic, staff, uniq } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';
import { localStorage, setStorage } from '../src/lib/storage.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { devProvider, processOutbox } from '../src/services/outbox.js';
import { DEFAULT_STEPS, manualMove, partnerStats, patientRef, stageFor, statusFor } from '../src/domain/lab.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-lab-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const outbox = (template: string, caseId: string) => withPlatform(async (db) =>
  (await db.query(`SELECT channel, recipient, payload, patient_id, status FROM outbox WHERE template = $1 AND payload->>'case_id' = $2 ORDER BY id`, [template, caseId])).rows);

async function upload(token: string, url: string, body: Buffer, type = 'application/octet-stream', branch?: string) {
  const r = await app.inject({ method: 'POST', url, payload: body, headers: { authorization: `Bearer ${token}`, 'content-type': type, ...(branch ? { 'x-branch-id': branch } : {}) } });
  return { status: r.statusCode, body: r.json() };
}

async function clinicSetup() {
  const t = await signupClinic(app, { package: 'group', mode: 'paid' });
  const owner = client(app, t.token);
  await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: {} });
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'Adel', sex: 'F', birth_date: '1990-03-02', mobile: `+2010${uniq().padStart(8, '0').slice(-8)}` })).body;
  return { t, owner, patient };
}
async function partnerSetup() {
  const p = await signupClinic(app, { package: 'lab-partner', mode: 'paid' });
  return { p, portal: client(app, p.token) };
}
async function connect(owner: ReturnType<typeof client>, portal: ReturnType<typeof client>, name = 'Cairo Digital Lab') {
  const inv = (await owner.post('/v1/clinic/lab/partners', { name, email: `lab${uniq()}@test.local`, kind: 'lab' })).body;
  expect((await portal.post('/v1/partner/links/accept', { token: inv.invite_token })).status).toBe(200);
  return inv.id as string;
}

describe('digital lab rules (pure)', () => {
  it('moves cases by hand only where the workflow allows', () => {
    expect(manualMove('new', 'design', { needsDesign: true, party: 'partner' })).toBeNull();
    expect(manualMove('new', 'production', { needsDesign: true, party: 'clinic' })).toBe('design_not_approved');
    expect(manualMove('new', 'production', { needsDesign: false, party: 'partner' })).toBeNull();
    expect(manualMove('approval', 'production', { needsDesign: true, party: 'clinic' })).toBe('design_not_approved');
    expect(manualMove('delivered', 'fitted', { needsDesign: true, party: 'clinic' })).toBeNull();
    expect(manualMove('delivered', 'fitted', { needsDesign: true, party: 'partner' })).toBe('invalid_transition');
    expect(manualMove('production', 'cancelled', { needsDesign: true, party: 'partner' })).toBe('invalid_transition');
    expect(statusFor('approval')).toBe('at_lab');
    expect(stageFor('at_lab', 'approval')).toBe('approval');
    expect(stageFor('at_lab', 'new')).toBe('production');
    expect(stageFor('returned', 'production')).toBe('delivered');
  });

  it('keeps the FRD default checklists, labels the patient without contact details, and scores partners', () => {
    expect(DEFAULT_STEPS.crown.map((s) => s.name)).toEqual(['design', 'printing_or_milling', 'sintering', 'staining_glazing', 'quality_check', 'delivery']);
    expect(DEFAULT_STEPS.aligners.filter((s) => s.kind === 'design').map((s) => s.name)).toEqual(['setup', 'approval']);
    expect(patientRef({ first_name: 'Mona', last_name: 'Adel', sex: 'F', birth_date: '1990-03-02' }, new Date('2026-03-01'))).toBe('Mona A. · F · 35');
    const s = partnerStats([
      { assigned_at: '2026-01-01', delivered_at: '2026-01-05', remake_of: null, stage: 'fitted' },
      { assigned_at: '2026-01-10', delivered_at: '2026-01-16', remake_of: 'x', stage: 'delivered' },
      { assigned_at: '2026-01-20', delivered_at: null, remake_of: null, stage: 'production' },
      { assigned_at: '2026-01-20', delivered_at: null, remake_of: null, stage: 'cancelled' },
    ]);
    expect(s).toEqual({ cases: 3, open: 2, turnaround_days: 5, remake_rate: 33.3 });
  });
});

describe('lab workspace (clinic side)', () => {
  it('runs a crown from prescription through design approval and production to delivery', async () => {
    const { t, owner, patient } = await clinicSetup();
    const c = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, {
      lab_name: 'In-house lab', work: 'Zirconia crown', product_type: 'crown', material: 'Zirconia', teeth: ['16'], shade: 'A2', due_date: addDays(5),
    })).body;
    let ws = (await owner.get(`/v1/clinic/lab-cases/${c.id}/workspace`)).body;
    expect(ws).toMatchObject({ stage: 'new', status: 'sent', product_type: 'crown', following: true });
    expect(ws.steps.map((s: any) => s.kind)).toEqual(['design', 'production', 'production', 'production', 'production', 'production']);
    expect((await owner.get('/v1/clinic/lab/board?product_type=crown')).body.cases.map((x: any) => x.id)).toEqual([c.id]);

    // Files: an uploaded scan and an X-ray already in imaging.
    const scan = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=scan&name=upper.stl`, Buffer.from('solid upper\nendsolid upper\n'));
    expect(scan.status).toBe(201);
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#888' } }).png().toBuffer();
    const img = await upload(t.token, `/v1/clinic/patients/${patient.id}/images?name=pa-16.png&kind=periapical&teeth=16`, png, 'image/png');
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/files/from-image`, { image_id: img.body.id })).status).toBe(201);
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/files/from-image`, { image_id: img.body.id })).body.error).toBe('already_attached');
    const dl = await app.inject({ method: 'GET', url: `/v1/clinic/lab-cases/${c.id}/files/${scan.body.id}`, headers: { authorization: `Bearer ${t.token}` } });
    expect(dl.body).toContain('solid upper');

    // Production cannot start before the design is approved (FR-LFL-02).
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/stage`, { stage: 'production' })).body.error).toBe('design_not_approved');
    const step = ws.steps[1];
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/steps/${step.id}`, { done: true })).body.error).toBe('design_not_approved');

    // v1 design → the dentist rejects with a reason → v2 → approved.
    const v1 = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=design&name=crown-v1.stl`, Buffer.from('solid v1'));
    expect(v1.body.case.stage).toBe('approval');
    expect((await outbox('lab_design_ready', c.id))[0]).toMatchObject({ channel: 'whatsapp', recipient: `lab:dentist:${c.id}` });
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/designs/${v1.body.id}/review`, { decision: 'rejected' })).body.error).toBe('reject_reason_required');
    ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/designs/${v1.body.id}/review`, { decision: 'rejected', note: 'Open the distal contact' })).body;
    expect(ws.stage).toBe('design');
    const v2 = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=design&name=crown-v2.stl`, Buffer.from('solid v2'));
    expect(v2.body.version).toBe(2);
    ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/designs/${v2.body.id}/review`, { decision: 'approved' })).body;
    expect(ws).toMatchObject({ stage: 'production', status: 'at_lab' });
    expect(ws.steps[0]).toMatchObject({ name: 'design', party: 'system' });
    expect(ws.steps[0].done_at).toBeTruthy();
    expect(ws.files.filter((f: any) => f.slot === 'design').map((f: any) => [f.version, f.review])).toEqual([[2, 'approved'], [1, 'rejected']]);

    // Ticking the last production step delivers the work and asks the patient to book the fitting (FR-LCM-06).
    for (const s of ws.steps.filter((x: any) => x.kind === 'production')) ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/steps/${s.id}`, { done: true })).body;
    expect(ws).toMatchObject({ stage: 'delivered', status: 'returned' });
    const fit = await outbox('lab_ready_fit', c.id);
    expect(fit).toMatchObject([{ recipient: `lab:patient:${c.id}`, patient_id: patient.id }]);
    devProvider.sent.length = 0;
    await processOutbox();
    expect(devProvider.sent.find((m) => m.to === patient.mobile)?.text).toContain('احجز موعد التركيب');
    expect(devProvider.sent.find((m) => m.text.includes('ready for your approval'))).toBeTruthy();

    // FR-LWS-05: who uploaded, downloaded and decided, in order.
    const kinds = ws.events.map((e: any) => e.kind);
    for (const k of ['created', 'upload', 'download', 'design_rejected', 'design_approved', 'step_done', 'stage']) expect(kinds).toContain(k);
    expect((await owner.post(`/v1/clinic/lab-cases/${c.id}/stage`, { stage: 'fitted' })).body.stage).toBe('fitted');
  });

  it('lets the owner change a product checklist; new cases take it, open cases keep theirs', async () => {
    const { t, owner, patient } = await clinicSetup();
    const old = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab', work: 'Guard', product_type: 'night_guard' })).body;
    const nurse = await staff(app, t.token, 'assistant', t.branchIds[0]);
    expect((await client(app, nurse.token).put('/v1/clinic/lab/step-templates/night_guard', { steps: [{ name: 'print', kind: 'production' }] })).status).toBe(403);
    expect((await owner.put('/v1/clinic/lab/step-templates/night_guard', { steps: [{ name: 'design', kind: 'design' }] })).body.error).toBe('no_production_step');
    await owner.put('/v1/clinic/lab/step-templates/night_guard', { steps: [{ name: 'Scan check', kind: 'production' }, { name: 'Print', kind: 'production' }] });
    const fresh = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab', work: 'Guard', product_type: 'night_guard' })).body;
    expect((await owner.get(`/v1/clinic/lab-cases/${fresh.id}/workspace`)).body.steps.map((s: any) => s.name)).toEqual(['Scan check', 'Print']);
    expect((await owner.get(`/v1/clinic/lab-cases/${old.id}/workspace`)).body.steps).toHaveLength(3);
    // A product with no design step goes straight to production.
    const ws = (await owner.post(`/v1/clinic/lab-cases/${fresh.id}/stage`, { stage: 'production' })).body;
    expect(ws.stage).toBe('production');
    await owner.put('/v1/clinic/lab/step-templates/night_guard', { steps: null });
    expect((await owner.get('/v1/clinic/lab/step-templates')).body.find((x: any) => x.product_type === 'night_guard').custom).toBe(false);
  });
});

describe('outside partners', () => {
  it('connects a partner that sees only its case, without the patient\'s details, and works it to delivery', async () => {
    const { t, owner, patient } = await clinicSetup();
    const { p, portal } = await partnerSetup();
    const other = await partnerSetup();

    const inv = (await owner.post('/v1/clinic/lab/partners', { name: 'Cairo Digital Lab', email: `lab${uniq()}@test.local` })).body;
    expect((await client(app).get(`/v1/partner/invites/${inv.invite_token}`)).body).toMatchObject({ name: 'Cairo Digital Lab' });
    // A clinic cannot take a partner invitation; a partner can, once.
    expect((await owner.post('/v1/partner/links/accept', { token: inv.invite_token })).status).toBe(403);
    expect((await portal.post('/v1/partner/links/accept', { token: inv.invite_token })).body.clinic_name).toMatch(/^Clinic /);
    expect((await portal.post('/v1/partner/links/accept', { token: inv.invite_token })).status).toBe(404);
    const link = (await owner.get('/v1/clinic/lab/partners')).body[0];
    expect(link).toMatchObject({ status: 'active', subscription: 'active', partner_tenant_id: p.tenantId });

    const c = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'TBD', work: 'Zirconia crown', product_type: 'crown', teeth: ['26'], shade: 'A3' })).body;
    const scan = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=scan&name=scan.stl`, Buffer.from('solid s'));
    const internal = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=other&name=consent.pdf&shared=false`, Buffer.from('%PDF-1.4 private'));
    expect((await portal.get('/v1/partner/cases')).body).toEqual([]);
    const ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/assign`, { link_id: link.id })).body;
    expect(ws).toMatchObject({ partner_id: p.tenantId, lab_name: 'Cairo Digital Lab', patient_ref: 'Mona A. · F · ' + ws.patient_ref.split(' · ')[2] });

    // FR-PRT-02: only this case, only the shared files, no patient id or phone; nothing for another partner.
    const list = (await portal.get('/v1/partner/cases')).body;
    expect(list.map((x: any) => x.id)).toEqual([c.id]);
    const pc = (await portal.get(`/v1/partner/cases/${c.id}`)).body;
    expect(JSON.stringify(pc)).not.toContain(patient.mobile);
    expect(pc.patient_id).toBeUndefined();
    expect(pc.files.map((f: any) => f.id)).toEqual([scan.body.id]);
    expect((await portal.get(`/v1/partner/cases/${c.id}/files/${internal.body.id}`)).status).toBe(404);
    expect((await portal.get(`/v1/clinic/patients/${patient.id}`)).status).toBe(403);
    expect((await other.portal.get('/v1/partner/cases')).body).toEqual([]);
    expect((await other.portal.get(`/v1/partner/cases/${c.id}`)).status).toBe(404);

    // Design by the partner, approval by the dentist, production ticked by the partner.
    expect((await portal.post(`/v1/partner/cases/${c.id}/start`, { stage: 'production' })).body.error).toBe('design_not_approved');
    expect((await portal.post(`/v1/partner/cases/${c.id}/start`, { stage: 'design' })).body.stage).toBe('design');
    const d = await upload(p.token, `/v1/partner/cases/${c.id}/files?slot=design&name=26-v1.stl`, Buffer.from('solid d'));
    expect(d.body.case.stage).toBe('approval');
    expect((await outbox('lab_design_ready', c.id))).toHaveLength(1);
    await owner.post(`/v1/clinic/lab-cases/${c.id}/designs/${d.body.id}/review`, { decision: 'approved' });
    let v = (await portal.get(`/v1/partner/cases/${c.id}`)).body;
    for (const s of v.steps.filter((x: any) => x.kind === 'production')) v = (await portal.post(`/v1/partner/cases/${c.id}/steps/${s.id}`, { done: true })).body;
    expect(v.stage).toBe('delivered');
    expect(v.steps.every((s: any) => s.done_at)).toBe(true);
    expect((await outbox('lab_ready_fit', c.id))).toHaveLength(1);

    // FR-PRT-05: the invoice sets the cost the commission deducts.
    const invd = await upload(p.token, `/v1/partner/cases/${c.id}/invoice?amount=950&ref=INV-77&name=inv-77.pdf`, Buffer.from('%PDF-1.4 invoice'), 'application/pdf');
    expect(invd.status).toBe(201);
    const back = (await owner.get(`/v1/clinic/lab-cases/${c.id}/workspace`)).body;
    expect(back).toMatchObject({ cost: 950, invoice_ref: 'INV-77', stage: 'delivered' });
    expect(back.files.find((f: any) => f.slot === 'invoice')).toMatchObject({ party: 'partner', shared: true });
    expect(back.events.filter((e: any) => e.party === 'partner').map((e: any) => e.kind)).toEqual(expect.arrayContaining(['stage', 'upload', 'step_done', 'invoice']));

    // FR-PRT-04: turnaround and remake rate; a remake goes back to the same partner.
    const rm = (await owner.post(`/v1/clinic/lab-cases/${c.id}/remake`, { reason: 'shade', note: 'Too bright' })).body;
    expect((await portal.get('/v1/partner/cases')).body.map((x: any) => x.id)).toEqual([rm.id]);
    const stats = (await owner.get('/v1/clinic/lab/partners')).body[0];
    expect(stats).toMatchObject({ cases: 2, open: 2, remake_rate: 50 });
    expect(stats.turnaround_days).toBeGreaterThanOrEqual(0);
    expect((await portal.get('/v1/partner/clinics')).body[0]).toMatchObject({ status: 'active', cases: 2 });
  });

  it('translates clinic ↔ partner comments, pins them, tells mentioned people and summarises the thread', async () => {
    const { t, owner, patient } = await clinicSetup();
    const { p, portal } = await partnerSetup();
    const linkId = await connect(owner, portal);
    const c = (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab X', work: 'Veneer', product_type: 'veneer', teeth: ['11'] })).body;
    const photo = await upload(t.token, `/v1/clinic/lab-cases/${c.id}/files?slot=photo&name=smile.jpg`, Buffer.from('jpg'));
    await owner.post(`/v1/clinic/lab-cases/${c.id}/assign`, { link_id: linkId });

    let ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/comments`, { body: 'خلي الحافة شفافة شوية', tooth: '11', pin: { file_id: photo.body.id, x: 0.4, y: 0.6 } })).body;
    expect(ws.comments[0]).toMatchObject({ lang: 'ar', translation: '[EN] خلي الحافة شفافة شوية', tooth: '11', pin: { x: 0.4, y: 0.6 } });
    const pv = (await portal.post(`/v1/partner/cases/${c.id}/comments`, { body: 'Should the incisal edge be more translucent?', mentions: [t.ownerId] })).body;
    expect(pv.comments[1]).toMatchObject({ party: 'partner', lang: 'en', translation: '[AR] Should the incisal edge be more translucent?' });
    const ment = await withPlatform(async (db) => (await db.query(`SELECT recipient FROM outbox WHERE template = 'lab_mention' AND payload->>'case_id' = $1`, [c.id])).rows);
    expect(ment).toEqual([{ recipient: t.ownerId }]);
    expect((await portal.post(`/v1/partner/cases/${c.id}/comments`, { body: '' })).status).toBe(400);

    const sum = (await owner.post(`/v1/clinic/lab-cases/${c.id}/summary`)).body;
    expect(sum.summary).toContain(c.number);
    expect(sum.open_items).toContain('Should the incisal edge be more translucent?');
    const used = await withPlatform(async (db) => (await db.query(`SELECT tenant_id, feature FROM ai_usage WHERE entity_id = $1 ORDER BY feature`, [c.id])).rows);
    expect(used).toEqual(expect.arrayContaining([{ tenant_id: t.tenantId, feature: 'lab_translate' }, { tenant_id: p.tenantId, feature: 'lab_translate' }, { tenant_id: t.tenantId, feature: 'lab_summary' }]));

    // A clinic-only conversation is not translated.
    ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/assign`, { link_id: null })).body;
    ws = (await owner.post(`/v1/clinic/lab-cases/${c.id}/comments`, { body: 'داخلي' })).body;
    expect(ws.comments.at(-1).translation).toBeNull();
  });

  it('revokes at once and returns open cases; a suspended partner keeps nothing new and its cases can move (FR-PRT-06, FR-PKG-15/16)', async () => {
    const { owner, patient } = await clinicSetup();
    const a = await partnerSetup();
    const b = await partnerSetup();
    const la = await connect(owner, a.portal, 'Lab A');
    const lb = await connect(owner, b.portal, 'Lab B');
    const mk = async () => (await owner.post(`/v1/clinic/patients/${patient.id}/lab-cases`, { lab_name: 'Lab X', work: 'Denture', product_type: 'denture' })).body.id as string;
    const c1 = await mk(), c2 = await mk();
    await owner.post(`/v1/clinic/lab-cases/${c1}/assign`, { link_id: la });
    await owner.post(`/v1/clinic/lab-cases/${c2}/assign`, { link_id: lb });

    // B's subscription is suspended: it cannot take new work; its case stays with the clinic, which moves it to A.
    const admin = client(app, await adminToken(app));
    await admin.post(`/v1/admin/tenants/${b.p.tenantId}/suspend`, { reason: 'unpaid' });
    expect((await owner.post(`/v1/clinic/lab-cases/${c1}/assign`, { link_id: lb })).body.error).toBe('partner_inactive');
    expect((await owner.get(`/v1/clinic/lab-cases/${c2}/workspace`)).body.lab_name).toBe('Lab B');
    expect((await owner.get('/v1/clinic/lab/partners')).body.find((x: any) => x.id === lb).subscription).toBe('suspended');
    expect((await b.portal.post(`/v1/partner/cases/${c2}/start`, { stage: 'production' })).body.error).toBe('subscription_suspended');
    expect((await owner.post(`/v1/clinic/lab-cases/${c2}/assign`, { link_id: la })).body.partner_id).toBe(a.p.tenantId);

    // Revoke A: everything open comes back at once, and A sees nothing more.
    const r = (await owner.post(`/v1/clinic/lab/partners/${la}/revoke`)).body;
    expect(r.returned).toBe(2);
    expect((await a.portal.get('/v1/partner/cases')).body).toEqual([]);
    expect((await a.portal.get(`/v1/partner/cases/${c1}`)).status).toBe(404);
    const ws = (await owner.get(`/v1/clinic/lab-cases/${c1}/workspace`)).body;
    expect(ws).toMatchObject({ partner_id: null, patient_ref: null });
    expect(ws.events.at(-1)).toMatchObject({ kind: 'unassigned', detail: { reason: 'revoked' } });
    expect((await owner.post(`/v1/clinic/lab-cases/${c1}/assign`, { link_id: la })).body.error).toBe('partner_not_connected');
  });
});
