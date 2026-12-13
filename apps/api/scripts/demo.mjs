// Usage: start the API, then `pnpm --filter @holool/api demo` (or `node scripts/demo.mjs`). Log in as owner@demo.local / demo-pass-123.
// Set API_URL to point elsewhere. Run it on an empty database: the sign-up fails if the demo clinic already exists.
// Builds a demo clinic through the public API: pro package, 4 chairs, 3 dentists, patients, a day of visits,
// medical alerts, chart findings, a treatment plan, a payment and a prescription draft; online booking at /book/ebtisama
// and next working day's visits with patient replies (needs the outbox worker on, as it is by default).
const B = (process.env.API_URL ?? 'http://localhost:4000') + '/v1';
async function call(token, method, path, body, branch, extra = {}) {
  const r = await fetch(B + path, { method, headers: { ...extra, ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(branch ? { 'x-branch-id': branch } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text(); const data = txt ? JSON.parse(txt) : null;
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${txt}`);
  return data;
}
const TZ = 'Africa/Cairo';
const at = (ymd, hm) => { // wall clock in Cairo → ISO
  const g = new Date(`${ymd}T${hm}:00Z`);
  const shown = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(g).replace(', ', 'T') + ':00Z');
  return new Date(g.getTime() - (shown - g)).toISOString();
};
const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

await call(null, 'POST', '/public/signup', { package: 'pro', mode: 'trial', currency: 'EGP', clinicName: 'عيادات ابتسامة', country: 'EG', ownerName: 'د. سارة محمود', mobile: '+201001234567', email: 'owner@demo.local', password: 'demo-pass-123', branches: 2, locale: 'ar' });
const { token } = await call(null, 'POST', '/auth/login', { login: 'owner@demo.local', password: 'demo-pass-123' });
const me = await call(token, 'GET', '/clinic/me');
const br = me.branch.id;
const O = (m, p, b) => call(token, m, p, b, br);
await O('PUT', `/clinic/branches/${br}`, { name: me.branch.name, chairs: 4, city: 'القاهرة', address: '١٢ شارع عباس العقاد، مدينة نصر', phone: '+20 2 2401 5566' });

// Phase 5: forecast, no-show prediction and branch roll-up bought as add-ons, before any visit is booked so each booking is scored.
for (const code of ['ADDON-FCST', 'ADDON-NOSHOW', 'ADDON-GROUP', 'ADDON-SURG']) await O('POST', '/clinic/subscription/addons', { addon_code: code });

// Off on Fridays, unless the demo itself is run on a Friday (it books today's visits).
const workDays = new Date(`${today}T12:00:00Z`).getUTCDay() === 5 ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 6];
const hours = (from, to) => ({ [br]: workDays.map((day) => ({ day, from, to })) });
await O('PUT', `/clinic/users/${me.user.id}/dentist-profile`, { license_number: 'EG-11223', specialty: 'علاج جذور', working_hours: hours('10:00', '18:00') });
const roles = await O('GET', '/clinic/roles');
const dentistRole = roles.find((r) => r.template_key === 'dentist');
const docs = [];
for (const [name, email, spec, h] of [['د. كريم سامي', 'karim@demo.local', 'جراحة وزراعة', ['12:00', '21:00']], ['د. هالة فؤاد', 'hala@demo.local', 'تجميل', ['10:00', '16:00']]]) {
  const inv = await O('POST', '/clinic/users', { name, email, assignments: [{ branch_id: br, role_id: dentistRole.id }] });
  await call(null, 'POST', '/auth/accept-invite', { token: inv.invite_token, password: 'demo-pass-123' });
  await O('PUT', `/clinic/users/${inv.id}/dentist-profile`, { license_number: `EG-${Math.floor(Math.random() * 1e5)}`, specialty: spec, working_hours: hours(...h) });
  docs.push(inv.id);
}
const [karim, hala] = docs;

const people = [['منى', 'عادل', '+201112223334', '1988-03-14'], ['أحمد', 'فتحي', '+201005556667', '1975-07-02'], ['نور', 'الهدى', '+201223334445', '1995-11-20'],
  ['عمر', 'حسن', '+201556667778', '2001-01-09'], ['ريم', 'خالد', '+201007778889', '1990-05-30'], ['محمود', 'سعيد', '+201118889990', '1968-09-12'], ['يوسف', 'عمرو', '+201009990001', '2016-04-18']];
// Opening stock: a delivery into the central warehouse, part of it moved to this branch, two items left low.
const items = await O('GET', '/clinic/inventory/items');
const soon = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
const COST = { 'GLV-M': 3, 'ANES-CART': 18, 'NDL-SH': 2, 'COMP-A2': 320, BOND: 45, ETCH: 22, 'AMAL-CAP': 35, 'FILE-SET': 450,
  'GP-PTS': 1.5, SEALER: 60, 'IMPR-ALG': 0.4, 'TEMP-CRN': 90, SUTURE: 40, GAUZE: 0.5, PROPHY: 6, FLUOR: 25, 'IMPL-FIX': 2600 };
for (const [i, it] of items.entries()) {
  const qty = Math.max(10, it.reorder_level * 3);
  const exp = it.sku === 'BOND' ? soon : `${new Date().getFullYear() + 2}-06-30`;
  await O('POST', '/clinic/inventory/receive', { item_id: it.id, place: 'central', qty, unit_cost: COST[it.sku] ?? 10, batch_no: `L${2400 + i}`, expires_on: exp });
  const moveQty = ['COMP-A2', 'IMPL-FIX'].includes(it.sku) ? it.reorder_level - 1 : it.reorder_level * 2;
  if (moveQty > 0) await O('POST', '/clinic/inventory/transfers', { item_id: it.id, from: 'central', to: br, qty: moveQty });
}

const pts = [];
for (const [f, l, m, b] of people) pts.push(await O('POST', '/clinic/patients', { first_name: f, last_name: l, mobile: m, birth_date: b, locale: 'ar' }));
const procs = await O('GET', '/clinic/procedures');
const P = (code) => procs.find((p) => p.code === code).id;

const book = (pi, dentist, chair, hm, code, minutes) => O('POST', '/clinic/schedule/appointments', { patient_id: pts[pi].id, dentist_id: dentist, chair, starts_at: at(today, hm), procedure_id: P(code), minutes });
const a1 = await book(1, me.user.id, 1, '10:00', 'EXAM', 30);
const a2 = await book(0, me.user.id, 1, '11:00', 'RCT-MOL', 90);
await book(3, me.user.id, 1, '14:00', 'FIL-COMP', 45);
const a4 = await book(5, karim, 2, '12:00', 'IMPL', 120);
await book(4, karim, 2, '15:00', 'EXT-SURG', 60);
const a6 = await book(2, hala, 3, '10:30', 'SCALE', 45);
await book(4, hala, 3, '12:00', 'WHITEN', 60);
await book(6, hala, 4, '13:30', 'PED-FLUOR', 30);
const st = (a, s) => O('POST', `/clinic/schedule/appointments/${a.id}/status`, { status: s });
await st(a1, 'arrived'); await st(a1, 'in_chair'); await st(a1, 'completed');
await st(a6, 'arrived'); await st(a6, 'completed');
await st(a2, 'arrived'); await st(a2, 'in_chair');
await st(a4, 'confirmed'); await st(a4, 'arrived');

// Mona: allergy + anticoagulant; chart; plan; payment; rx draft.
const mona = pts[0].id;
await O('POST', `/clinic/patients/${mona}/medical`, { kind: 'allergy', term: 'penicillin', label: 'بنسلين', severity: 'high' });
await O('POST', `/clinic/patients/${mona}/medical`, { kind: 'medication', term: 'warfarin', label: 'وارفارين 5 مجم', detail: 'مرة يوميًا' });
await O('POST', `/clinic/patients/${mona}/medical`, { kind: 'condition', term: 'hypertension', label: 'ضغط', severity: 'moderate' });
await O('POST', `/clinic/patients/${mona}/chart`, { entries: [
  { tooth: '16', surfaces: ['O', 'D'], condition: 'caries', state: 'existing' },
  { tooth: '26', surfaces: ['M', 'O'], condition: 'filling', state: 'existing' },
  { tooth: '36', surfaces: [], condition: 'root_canal', state: 'existing' },
  { tooth: '46', surfaces: [], condition: 'missing', state: 'existing' },
  { tooth: '11', surfaces: [], condition: 'crown', state: 'existing' },
  { tooth: '24', surfaces: ['O'], condition: 'caries', state: 'existing' },
] });
const plan = await O('POST', `/clinic/patients/${mona}/plans`, { title: 'علاج الضرس 16 وتعويض 46', options: [
  { label: 'زرعة', items: [{ procedure_id: P('RCT-MOL'), tooth: '16' }, { procedure_id: P('CRN-ZR'), tooth: '16', phase: 2 }, { procedure_id: P('IMPL'), tooth: '46', phase: 2, discount: 1500 }] },
  { label: 'كوبري', items: [{ procedure_id: P('RCT-MOL'), tooth: '16' }, { procedure_id: P('CRN-PFM'), tooth: '16', phase: 2 }, { procedure_id: P('FIL-COMP'), tooth: '24', surfaces: ['O'] }] },
] });
await O('POST', `/clinic/plans/${plan.id}/present`, {});
await O('POST', `/clinic/plans/${plan.id}/accept`, { option_id: plan.options[0].id, signer_name: 'منى عادل', signature: 'data:image/png;base64,' + 'A'.repeat(40) });
const pv = (await O('GET', `/clinic/patients/${mona}/plans`))[0];
await O('POST', `/clinic/plan-items/${pv.options[0].items[0].id}/complete`, {});
await O('POST', '/clinic/shifts/open', { opening_float: 500 });
await O('POST', `/clinic/patients/${mona}/receipts`, { payments: [{ method: 'cash', amount: 1000 }, { method: 'card', amount: 1500, reference: '4411' }] });
// RCM-EINV: the clinic sends its invoices to the Egyptian Tax Authority as e-receipts (development authority without credentials).
await O('PUT', '/clinic/settings/tax', { einvoice_enabled: true, eta: { seller: { rin: '512345678', name: 'عيادة حلول لطب الأسنان', branch_code: '0', activity_code: '8621', device_serial: 'POS-HOLOOL-01',
  address: { governate: 'القاهرة', city: 'مدينة نصر', street: 'عباس العقاد', building: '14' } } } });
await O('POST', `/clinic/patients/${mona}/invoices`, {});
await O('POST', `/clinic/patients/${mona}/payment-links`, { amount: 750, note: 'مقدم التاج', send: 'whatsapp' });
const rx = await O('POST', `/clinic/patients/${mona}/prescriptions`, {});
await O('POST', `/clinic/prescriptions/${rx.id}/items`, { drug_id: 'paracetamol-500', dose: 'قرص واحد', frequency: 'كل 6 ساعات عند اللزوم', duration_days: 3 });
await O('POST', `/clinic/prescriptions/${rx.id}/items`, { drug_id: 'chlorhexidine-012', dose: '15 مل مضمضة', frequency: 'مرتين في اليوم', duration_days: 7, instructions: 'متاكلش ولا تشرب نص ساعة بعدها' });
await O('POST', `/clinic/prescriptions/${rx.id}/sign`, {});
// A consent signed on the clinic tablet.
const tpl = (await O('GET', '/clinic/consent-templates')).find((x) => x.procedure_category === 'surgery') ?? (await O('GET', '/clinic/consent-templates'))[0];
const cons = await O('POST', `/clinic/patients/${mona}/consents`, { template_id: tpl.id, channel: 'tablet' });
const INK = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="90"><path d="M10 60 C 40 10, 60 90, 90 40 S 140 20, 160 55 S 220 80, 290 30" fill="none" stroke="#111827" stroke-width="3"/></svg>').toString('base64');
await O('POST', `/clinic/consents/${cons.id}/sign`, { signer_name: 'منى عادل', signature: INK, device: 'clinic tablet' });

// Online booking open in this branch, with the default bookable services and all three dentists.
const ob = await O('GET', '/clinic/online-booking');
await O('PUT', '/clinic/online-booking', { settings: { ...ob.settings, enabled: true, lead_hours: 1 }, slug: 'ebtisama',
  procedure_ids: ob.procedures.filter((p) => p.online_bookable).map((p) => p.id), dentist_ids: ob.dentists.map((d) => d.id) });

// Next working day (the demo dentists are off on Fridays): visits whose patients answer the WhatsApp confirmation.
let ahead = 1;
const ymdAt = (n) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + n * 86_400_000));
while (new Date(`${ymdAt(ahead)}T12:00:00Z`).getUTCDay() === 5) ahead++;
const tomorrow = ymdAt(ahead);
const later = (pi, dentist, chair, hm, code, minutes) => O('POST', '/clinic/schedule/appointments', { patient_id: pts[pi].id, dentist_id: dentist, chair, starts_at: at(tomorrow, hm), procedure_id: P(code), minutes });
await later(3, me.user.id, 1, '11:00', 'FIL-COMP', 45);
await later(2, hala, 3, '12:00', 'WHITEN', 60);
await later(1, karim, 2, '16:00', 'EXT-SURG', 60);
// The outbox worker sends confirmations every OUTBOX_INTERVAL_MS (15 s by default); wait for them, then reply.
const hook = (from, text) => call(null, 'POST', '/hooks/inbound-message', { channel: 'whatsapp', from, text }, null, { 'x-hook-secret': process.env.INBOUND_HOOK_SECRET ?? 'dev-inbound-secret' });
for (let i = 0; i < 30; i++) {
  const log = await O('GET', '/clinic/messages?status=sent');
  if (log.messages.filter((m) => m.template === 'appt_confirmation').length >= 3) break;
  await new Promise((r) => setTimeout(r, 1000));
}
await hook(people[3][2], '3');
await hook(people[2][2], 'تمام');
// Imaging: a drawn panoramic (not a real patient) and an occlusal photo, in Mona's file.
const { syntheticPanoramic, occlusalPhoto } = await import('./demo-images.mjs');
for (const [buf, q] of [[await syntheticPanoramic(), 'name=opg-demo.png&kind=panoramic'], [await occlusalPhoto(), 'name=occlusal.jpg&kind=intraoral_photo']]) {
  const r = await fetch(`${B}/clinic/patients/${mona}/images?${q}`, { method: 'POST', body: buf, headers: { authorization: `Bearer ${token}`, 'x-branch-id': br, 'content-type': 'application/octet-stream' } });
  if (!r.ok) throw new Error(`image upload ${r.status} ${await r.text()}`);
}

// Perio: a finished exam from last time, so the next one has something to compare with.
{
  const UP = ['17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27'];
  const LO = ['47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37'];
  const data = {};
  let seed = 7; const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  for (const tooth of [...UP, ...LO]) {
    const sites = {};
    for (const site of ['MB', 'B', 'DB', 'ML', 'L', 'DL']) {
      const deep = ['16', '26', '36', '46'].includes(tooth) && site.startsWith('M');
      sites[site] = { pd: deep ? 4 : 2 + Math.floor(rnd() * 2), rec: rnd() < 0.15 ? 1 : 0, ...(rnd() < 0.18 || deep ? { bop: true } : {}), ...(rnd() < 0.25 ? { plaque: true } : {}) };
    }
    data[tooth] = { sites };
  }
  data['18'] = { missing: true, sites: {} }; data['28'] = { missing: true, sites: {} }; data['38'] = { missing: true, sites: {} }; data['48'] = { missing: true, sites: {} };
  const ex = await O('POST', `/clinic/patients/${mona}/perio`, {});
  await O('PATCH', `/clinic/perio/${ex.id}`, { data });
  await O('POST', `/clinic/perio/${ex.id}/finalize`, {});
}
const note = await O('POST', `/clinic/patients/${mona}/notes`, { complaint: 'ألم خفيف مع البارد في الضرس 36', findings: 'تسوس إطباقي بعيد في 36، اللثة حوالين 36 فيها نزيف خفيف', procedures: ['كشف', 'أشعة بانوراما'], plan: 'حشو كومبوزيت 36 ثم تنظيف جير', next_visit: 'الأسبوع الجاي' });

// Patient app (FRD 17): the note shared with Mona, points and referral rewards on, Mona pays for her son Youssef,
// and a second plan waiting for her to accept in the app.
await O('PUT', `/clinic/patients/${mona}/notes/${note.id}/share`, { shared: true });
await O('PUT', '/clinic/settings/loyalty', { loyalty: { enabled: true, points_per_100: 2, points_per_visit: 5, points_per_review: 0, money_per_point: 1, expiry_days: 365 }, referral_reward: 100 });
const fam = await O('POST', '/clinic/families', { name: 'عائلة عادل', payer_patient_id: mona });
await O('POST', `/clinic/families/${fam.id}/members`, { patient_id: pts[6].id });
const plan2 = await O('POST', `/clinic/patients/${mona}/plans`, { title: 'تنظيف وتبييض', options: [
  { label: 'تنظيف فقط', items: [{ procedure_id: P('SCALE') }] },
  { label: 'تنظيف وتبييض', items: [{ procedure_id: P('SCALE') }, { procedure_id: P('WHITEN') }] },
] }).catch(() => null);
if (plan2) await O('POST', `/clinic/plans/${plan2.id}/present`, {});

// Insurance (FRD 11): a TPA the clinic works with, Mona's policy checked, and her root canal claimed with the panoramic attached.
const payer = await O('POST', '/clinic/payers', { name: 'ميدنت لإدارة التأمين الطبي', rail: 'tpa', payer_code: 'MEDNET-EG', rules: {
  coverage: { default: 50, checkup: 100, hygiene: 80, restorative: 80, endo: 70, prosthetic: 50, surgery: 60, cosmetic: 0, ortho: 0 },
  copay_pct: 10, annual_limit: 15000, xray_required: ['endo', 'surgery'], preauth_over: 8000, exclusions: ['WHITEN'],
  frequency: [{ match: 'SCALE', months: 6, max: 1 }],
}, policy_text: 'وثيقة ميدنت فئة ذهبية: الكشف مغطى بالكامل. التنظيف مرة كل ٦ شهور بنسبة ٨٠٪. الحشو ٨٠٪. علاج العصب ٧٠٪ ولازم أشعة قبل وبعد. التركيبات والزرع ٥٠٪ وأي إجراء فوق ٨٠٠٠ جنيه محتاج موافقة مسبقة. التبييض والتجميل مش مغطيين. تحمّل المريض ١٠٪ والحد السنوي ١٥٠٠٠ جنيه.' });
const pol = await O('POST', `/clinic/patients/${mona}/policies`, { payer_id: payer.id, member_no: 'MN-4471029', policy_no: 'GOLD-2026-118', class: 'ذهبية', valid_from: `${new Date().getFullYear()}-01-01`, valid_to: `${new Date().getFullYear()}-12-31` });
await O('POST', `/clinic/policies/${pol.id}/eligibility`, {});
await O('POST', `/clinic/patients/${pts[1].id}/policies`, { payer_id: payer.id, member_no: 'MN-5530017', class: 'فضية' });
const claimable = await O('GET', `/clinic/patients/${mona}/claimable`);
const claim = await O('POST', `/clinic/patients/${mona}/claims`, { kind: 'claim', charge_ids: claimable.map((c) => c.id) });
if (claim.clean) await O('POST', `/clinic/claims/${claim.id}/submit`, {});

// Phase 4c: the optional modules bought as add-ons, lab work for Mona's crown, dentist pay, chair cost and an aligner contract.
for (const code of ['ADDON-DENY', 'ADDON-AIC', 'ADDON-ORTHO', 'ADDON-COMM', 'ADDON-COST']) await O('POST', '/clinic/subscription/addons', { addon_code: code });
const crownItem = pv.options[0].items.find((i) => i.code === 'CRN-ZR');
const fitDay = ymdAt(ahead);
const fitVisit = await O('POST', '/clinic/schedule/appointments', { patient_id: mona, dentist_id: me.user.id, chair: 1, starts_at: at(fitDay, '17:00'), procedure_id: P('CRN-ZR'), minutes: 30 });
const crownLab = await O('POST', `/clinic/patients/${mona}/lab-cases`, { lab_name: 'معمل النيل للأسنان', work: 'تاج زيركون', product_type: 'crown', material: 'Zirconia', teeth: ['16'], shade: 'A2', due_date: fitDay, fit_appointment_id: fitVisit.id, cost: 900, invoice_ref: 'NL-2291', plan_item_id: crownItem.id });
await O('POST', `/clinic/lab-cases/${crownLab.id}/status`, { status: 'at_lab' });
const yesterday = ymdAt(-1);
const implLab = await O('POST', `/clinic/patients/${pts[5].id}/lab-cases`, { lab_name: 'معمل النيل للأسنان', work: 'دعامة وتاج على زرعة', product_type: 'implant_crown', teeth: ['46'], due_date: yesterday, cost: 1800, dentist_id: karim });
void implLab;
const guard = await O('POST', `/clinic/patients/${pts[2].id}/lab-cases`, { lab_name: 'معمل سمارت', work: 'واقي ليلي', product_type: 'night_guard', cost: 350, dentist_id: hala });
await O('POST', `/clinic/lab-cases/${guard.id}/status`, { status: 'returned', note: 'اتراجع على الموديل' });
await O('PUT', `/clinic/commission/schemes/${me.user.id}`, { basis: 'production', pct: 35, deduct_lab: true });
await O('PUT', `/clinic/commission/schemes/${karim}`, { basis: 'salary_plus', pct: 15, salary: 8000, deduct_lab: true });
await O('PUT', `/clinic/commission/schemes/${hala}`, { basis: 'collection', pct: 40, deduct_lab: true });
await O('PUT', '/clinic/settings/costing', { chair_hour: 450 });
const twoMonthsAgo = (() => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - 2); return d.toISOString().slice(0, 10); })();
await O('POST', `/clinic/patients/${pts[6].id}/ortho`, { kind: 'aligners', title: 'تقويم شفاف للفكين', dentist_id: hala, contract_value: 24000, down_payment: 4000, instalments: 20, months: 18, start_date: twoMonthsAgo });

// Phase 5: what the clinic pays every month, a what-if, the huddle on WhatsApp, the waitlist and outreach on unscheduled work.
await O('POST', '/clinic/recurring-costs', { label: 'إيجار الفرع الرئيسي', amount: 35000, every: 'month' });
await O('POST', '/clinic/recurring-costs', { label: 'مرتبات الفريق', amount: 85000, every: 'month' });
await O('POST', '/clinic/recurring-costs', { label: 'خامات ومستهلكات', amount: 6000, every: 'week' });
await O('POST', '/clinic/forecast/scenarios', { name: 'دكتور تقويم جديد', params: { add_dentists: 1, dentist_cost_month: 30000 } });
await O('POST', '/clinic/forecast/scenarios', { name: 'زيادة الأسعار ١٠٪', params: { price_change_pct: 10 } });
const ownerRole = roles.find((r) => r.is_owner);
await O('PUT', '/clinic/settings/huddle', { send: true, time: '08:30', roles: [ownerRole.id] });
await O('POST', '/clinic/waitlist', { patient_id: pts[3].id, procedure_id: P('SCALE'), note: 'عايزة أي ميعاد قبل السفر' });
await O('POST', '/clinic/waitlist', { patient_id: pts[4].id, dentist_id: me.user.id, earliest: ymdAt(1), latest: ymdAt(14) });
const SIGN = 'data:image/png;base64,' + 'A'.repeat(40);
const rct = await O('POST', `/clinic/patients/${pts[5].id}/plans`, { title: 'علاج عصب وتاج 36', dentist_id: karim, options: [{ label: 'تاج بورسلين', items: [{ procedure_id: P('RCT-MOL'), tooth: '36' }, { procedure_id: P('CRN-PFM'), tooth: '36', phase: 2 }] }] });
await O('POST', `/clinic/plans/${rct.id}/accept`, { option_id: rct.options[0].id, signer_name: 'محمود سعيد', signature: SIGN });
const impl = await O('POST', `/clinic/patients/${pts[4].id}/plans`, { title: 'زرعة مكان 46', dentist_id: karim, options: [{ label: 'زرعة وتاج', items: [{ procedure_id: P('IMPL'), tooth: '46' }, { procedure_id: P('CRN-ZR'), tooth: '46', phase: 2 }] }] });
await O('POST', `/clinic/plans/${impl.id}/present`, {}).catch(() => null);
const fill = await O('POST', `/clinic/patients/${pts[6].id}/plans`, { title: 'حشوات قبل التقويم', dentist_id: hala, options: [{ label: 'حشو تجميلي', items: [{ procedure_id: P('FIL-COMP'), tooth: '14', surfaces: ['O'] }, { procedure_id: P('FIL-COMP'), tooth: '25', surfaces: ['M', 'O'] }] }] });
await O('POST', `/clinic/plans/${fill.id}/accept`, { option_id: fill.options[0].id, signer_name: 'ولي الأمر', signature: SIGN });
await O('POST', `/clinic/missed/${pts[5].id}/outreach`, { channel: 'call', outcome: 'will_book', note: 'هيكلمنا بعد المرتب' });

// Prediction models (FRD §9): habits for the caries and perio scores; an antiresorptive, a CBCT and planned extractions for the surgical check.
await O('PUT', `/clinic/patients/${mona}/risk-factors`, { sugar: 'high', fluoride: 'toothpaste', smoking: 'never', height_cm: 162, weight_kg: 78 });
await O('PUT', `/clinic/patients/${pts[5].id}/risk-factors`, { sugar: 'moderate', fluoride: 'toothpaste', smoking: 'current', cigarettes_per_day: 15 });
await O('POST', `/clinic/patients/${pts[5].id}/medical`, { kind: 'medication', term: 'zoledronate', label: 'زوليدرونات ٤ مجم وريد شهريًا', detail: 'علاج أورام', data: { since: '2024-03', route: 'iv', indication: 'cancer' } });
await O('POST', `/clinic/patients/${pts[5].id}/plans`, { title: 'خلع ضرس العقل 48', dentist_id: karim, options: [{ label: 'خلع جراحي', items: [{ procedure_id: P('EXT-SURG'), tooth: '48' }] }] });
{
  const r = await fetch(`${B}/clinic/patients/${pts[5].id}/images?name=cbct-48.png&kind=cbct&teeth=48`, { method: 'POST', body: await syntheticPanoramic(), headers: { authorization: `Bearer ${token}`, 'x-branch-id': br, 'content-type': 'application/octet-stream' } });
  if (!r.ok) throw new Error(`cbct upload ${r.status} ${await r.text()}`);
  const cbct = await r.json();
  await O('POST', `/clinic/images/${cbct.id}/nerve`, { tooth: '48' });
}
await O('POST', `/clinic/patients/${pts[1].id}/medical`, { kind: 'medication', term: 'alendronate', label: 'أليندرونات ٧٠ مجم أسبوعيًا', data: { since: '2019-05', route: 'oral', indication: 'osteoporosis' } });
await O('POST', `/clinic/patients/${pts[1].id}/plans`, { title: 'خلع 38', dentist_id: karim, options: [{ label: 'خلع جراحي', items: [{ procedure_id: P('EXT-SURG'), tooth: '38' }] }] });
await O('PUT', `/clinic/patients/${pts[1].id}/risk-factors`, { sugar: 'low', fluoride: 'toothpaste', smoking: 'former' });

// Phase 6a: a connected partner lab working a crown and aligners on the shared case page.
{
  await call(null, 'POST', '/public/signup', { package: 'lab-partner', mode: 'trial', currency: 'EGP', clinicName: 'معمل كايرو ديجيتال', country: 'EG', ownerName: 'م. يوسف كمال', mobile: '+201005556677', email: 'lab@demo.local', password: 'demo-pass-123', branches: 1, locale: 'ar' });
  const lab = (await call(null, 'POST', '/auth/login', { login: 'lab@demo.local', password: 'demo-pass-123' })).token;
  const L = (m, p, b) => call(lab, m, p, b);
  const inv = await O('POST', '/clinic/lab/partners', { name: 'معمل كايرو ديجيتال', email: 'lab@demo.local', kind: 'lab' });
  await L('POST', '/partner/links/accept', { token: inv.invite_token });
  await O('POST', '/clinic/lab/partners', { name: 'Align Smart', email: 'cases@alignsmart.example', kind: 'aligners' });
  const raw = async (tok, path, buf, type = 'application/octet-stream') => {
    const r = await fetch(B + path, { method: 'POST', body: buf, headers: { authorization: `Bearer ${tok}`, 'content-type': type, ...(tok === token ? { 'x-branch-id': br } : {}) } });
    if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
    return r.json();
  };
  const stl = (name) => Buffer.from(`solid ${name}\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid ${name}\n`);
  // Crown 21 for Ahmed: scans and a smile photo, design v1 sent back, v2 waiting for the dentist.
  const c21 = await O('POST', `/clinic/patients/${pts[1].id}/lab-cases`, { lab_name: 'معمل كايرو ديجيتال', work: 'تاج إي ماكس', product_type: 'crown', material: 'E.max', teeth: ['21'], shade: 'A1', due_date: ymdAt(6) });
  await raw(token, `/clinic/lab-cases/${c21.id}/files?slot=scan&name=upper-arch.stl`, stl('upper'));
  await raw(token, `/clinic/lab-cases/${c21.id}/files?slot=scan&name=lower-arch.stl`, stl('lower'));
  const photo = await raw(token, `/clinic/lab-cases/${c21.id}/files?slot=photo&name=smile.jpg`, await occlusalPhoto(), 'image/jpeg');
  await O('POST', `/clinic/lab-cases/${c21.id}/assign`, { link_id: inv.id });
  await O('POST', `/clinic/lab-cases/${c21.id}/comments`, { body: 'المريض عايز الحافة القاطعة شفافة شوية زي السنة ١١', tooth: '21', pin: { file_id: photo.id, x: 0.52, y: 0.44 }, mention_partner: true });
  await L('POST', `/partner/cases/${c21.id}/start`, { stage: 'design' });
  const v1 = await raw(lab, `/partner/cases/${c21.id}/files?slot=design&name=21-emax-v1.stl`, stl('v1'));
  await O('POST', `/clinic/lab-cases/${c21.id}/designs/${v1.id}/review`, { decision: 'rejected', note: 'افتحوا الكونتاكت البعيد مع ٢٢ شوية' });
  await L('POST', `/partner/cases/${c21.id}/comments`, { body: 'Distal contact opened by 0.1 mm. Is the incisal translucency OK as in v1?' });
  await raw(lab, `/partner/cases/${c21.id}/files?slot=design&name=21-emax-v2.stl`, stl('v2'));
  // Aligners for Reem: setup approved, half the production steps ticked by the lab.
  const al = await O('POST', `/clinic/patients/${pts[4].id}/lab-cases`, { lab_name: 'معمل كايرو ديجيتال', work: 'تقويم شفاف ١٤ مرحلة', product_type: 'aligners', teeth: [], due_date: ymdAt(10), dentist_id: hala });
  await raw(token, `/clinic/lab-cases/${al.id}/files?slot=scan&name=full-arch.stl`, stl('arch'));
  await O('POST', `/clinic/lab-cases/${al.id}/assign`, { link_id: inv.id });
  await L('POST', `/partner/cases/${al.id}/start`, { stage: 'design' });
  const setup = await raw(lab, `/partner/cases/${al.id}/files?slot=design&name=setup-14-stages.zip`, Buffer.from('PK demo setup'), 'application/zip');
  await O('POST', `/clinic/lab-cases/${al.id}/designs/${setup.id}/review`, { decision: 'approved' });
  const alv = await L('GET', `/partner/cases/${al.id}`);
  for (const s of alv.steps.filter((x) => x.kind === 'production').slice(0, 2)) await L('POST', `/partner/cases/${al.id}/steps/${s.id}`, { done: true });
  await raw(lab, `/partner/cases/${al.id}/invoice?amount=12500&ref=CD-1042&name=CD-1042.pdf`, Buffer.from('%PDF-1.4 demo invoice'), 'application/pdf');
}

// Phase 6b: omnichannel inbox (WhatsApp, website chat, a lead) and ambient coaching on signed visits.
{
  await O('POST', '/clinic/inbox/channels', { channel: 'whatsapp', external_id: '1029384756', label: 'واتساب العيادة' });
  await O('POST', '/clinic/inbox/channels', { channel: 'webchat', label: 'شات الموقع', bot_enabled: true });
  await O('POST', '/clinic/inbox/templates', { title: 'ترحيب', body: 'أهلاً {name}، معاك {clinic}. تحب تحجز؟ احجز من هنا: {booking_link} أو اكتب سؤالك وحد من الفريق هيرد عليك.', use_for_bot: true });
  await O('POST', '/clinic/inbox/templates', { title: 'المواعيد والعنوان', body: 'مواعيد العيادة من ١٠ الصبح لـ ٩ بالليل كل يوم ما عدا الجمعة. العنوان والخريطة في صفحة الحجز: {booking_link}', use_for_bot: true });
  await O('POST', '/clinic/inbox/templates', { title: 'أسعار التنظيف', body: 'تنظيف الجير بيبدأ من ٦٠٠ جنيه، والكشف الأول مجاناً مع الحجز أونلاين.' });
  const wa = (from, text) => call(null, 'POST', '/hooks/inbound-message', { channel: 'whatsapp', from, to: '1029384756', text }, null, { 'x-hook-secret': process.env.INBOUND_HOOK_SECRET ?? 'dev-inbound-secret' });
  const r1 = await wa('+201005556667', 'السلام عليكم، الضرس اللي اتحشى امبارح لسه بيوجعني مع الأكل');
  await wa('+201005556667', 'ينفع آجي النهارده؟');
  const r2 = await wa('+201223334445', 'لو سمحت عايزة أعرف سعر التبييض');
  await wa('+201099887766', 'مساء الخير، عندكم تقويم شفاف؟ وبكام تقريباً؟');
  if (r2.conversation_id) {
    await O('POST', `/clinic/inbox/${r2.conversation_id}/messages`, { body: 'أهلاً يا نور، التبييض في العيادة بـ ٣٥٠٠ جنيه وبياخد جلسة واحدة. تحبي نحجزلك؟' });
    await wa('+201223334445', 'تمام، الأسبوع الجاي يناسبني');
    await O('POST', `/clinic/inbox/${r2.conversation_id}/messages`, { body: 'المريضة سألت عن التقسيط، نتابع معاها بعد الكشف', note: true });
  }
  if (r1.conversation_id) await O('PATCH', `/clinic/inbox/${r1.conversation_id}`, { assignee_id: karim });
  const slug = (await O('GET', '/clinic/inbox/channels')).channels.find((c) => c.channel === 'webchat').external_id;
  const chat = await call(null, 'POST', `/public/chat/${slug}/start`, { name: 'ياسمين', text: 'أهلاً، هو الكشف بكام؟' });
  await call(null, 'POST', `/public/chat/${slug}/messages`, { token: chat.token, text: 'عايزة أكلم حد من العيادة' });

  // Signed visits for coaching: Karim explains well and the patient accepts; Hala's visit leaves questions open.
  const K = (await call(null, 'POST', '/auth/login', { login: 'karim@demo.local', password: 'demo-pass-123' })).token;
  const H = (await call(null, 'POST', '/auth/login', { login: 'hala@demo.local', password: 'demo-pass-123' })).token;
  const visit = async (tok, pid, text) => {
    const D = (m, p, b) => call(tok, m, p, b, br);
    const s = await D('POST', `/clinic/patients/${pid}/scribe`, { consent: true, consent_method: 'verbal', language: 'ar-EG' });
    await D('POST', `/clinic/scribe/${s.id}/transcript`, { text });
    await D('POST', `/clinic/scribe/${s.id}/end`, { seconds: 540 });
    await D('POST', `/clinic/scribe/${s.id}/sign`, { note: { complaint: 'ألم', plan: 'حسب الخطة' } });
  };
  await visit(K, pts[5].id, ['الدكتور: بص على الأشعة دي، الضرس 36 فيه تسوس واصل للعصب.', 'الدكتور: عندك اختيارين: علاج عصب وطربوش بورسلين، أو خلع وزرعة بعدين. العلاج هيحافظ على الضرس.', 'الدكتور: لو سبناه الالتهاب هيزيد. التكلفة ٤٥٠٠ وممكن تقسيط على ٣ شهور.', 'المريض: هو العلاج بيوجع؟', 'الدكتور: لا، تحت بنج كامل. عندك أي سؤال تاني؟ نحجز الجلسة الجاية الأسبوع ده.'].join('\n'));
  await visit(K, pts[4].id, ['الدكتور: محتاجين زرعة مكان 46.', 'المريض: هي الزرعة بتعيش قد إيه؟', 'المريض: وهل فيه حل أرخص؟', 'الدكتور: السكرتارية هتقولك على التفاصيل.'].join('\n'));
  await visit(H, pts[2].id, ['الدكتور: عندك جير كتير ونزيف في اللثة.', 'الدكتور: هنعمل تنظيف عميق على جلستين والتكلفة ١٢٠٠.', 'المريض: هو التنظيف بيضعف السنان؟', 'الدكتور: لا خالص، بالعكس بيحمي اللثة. لو عندك أي سؤال قوليلي، ونحجز الجلسة التانية بعد أسبوعين.'].join('\n'));
}

// Phase 6c: supplies marketplace — items tied to the catalog, a budget, a draft from low stock and one on its way.
{
  const cat = await O('GET', '/clinic/supplies/catalog');
  const inv = await O('GET', '/clinic/inventory/items');
  const prod = (sku, kind = 'holool') => cat.products.find((p) => p.sku === sku && p.vendor_kind === kind);
  await O('PUT', '/clinic/supplies/settings', { monthly_budget: 15000 });
  for (const [sku, auto, packs] of [['GLV-M', true, 3], ['GAUZE', true, 2], ['ANES-CART', false, null], ['COMP-A2', false, null], ['PROPHY', false, null], ['FILE-SET', false, 2]]) {
    const it = inv.find((i) => i.sku === sku);
    if (it) await O('PUT', `/clinic/supplies/items/${it.id}`, { supply_product_id: prod(sku).id, auto_reorder: auto, reorder_packs: packs });
  }
  await O('POST', '/clinic/supplies/sweep', {});
  // An order from a distributor, approved and shipped by HOLOOL logistics.
  const nile = cat.products.filter((p) => p.vendor_en === 'Nile Dental Supply');
  const po = await O('POST', '/clinic/supplies/orders', { place: br, lines: [{ product_id: nile.find((p) => p.sku === 'IMPL-FIX').id, packs: 2 }, { product_id: nile.find((p) => p.sku === 'BOND').id, packs: 2 }] });
  await O('POST', `/clinic/supplies/orders/${po.id}/approve`, {});
  const adm = (await call(null, 'POST', '/auth/admin/login', { login: process.env.ADMIN_EMAIL ?? 'admin@holool.local', password: process.env.ADMIN_PASSWORD ?? 'change-me-now' })).token;
  await call(adm, 'POST', `/admin/supply-orders/${po.id}/status`, { status: 'confirmed', expected_on: ymdAt(2) });
  await call(adm, 'POST', `/admin/supply-orders/${po.id}/status`, { status: 'shipped', carrier: 'Bosta', tracking_ref: 'BST-4471902' });
}

// Phase 6c-2: open API — HOLOOL certifies two apps; the clinic installs one, which reads data and receives events.
{
  const adm = (await call(null, 'POST', '/auth/admin/login', { login: process.env.ADMIN_EMAIL ?? 'admin@holool.local', password: process.env.ADMIN_PASSWORD ?? 'change-me-now' })).token;
  const sink = B + '/dev/webhook-sink';
  const books = await call(adm, 'POST', '/admin/apps', { name: 'Daftar Books', developer: 'Daftar Software', website: 'https://daftar.example', category: 'accounting',
    description_ar: 'برنامج حسابات بيسحب فواتير العيادة ومدفوعاتها أول بأول ويطلعلك القيود والضرايب.', description_en: 'Accounting that pulls the clinic\'s invoices and payments as they happen and prepares the ledger and taxes.',
    redirect_uris: ['https://daftar.example/holool/callback'], scopes: ['patients.read', 'invoices.read', 'appointments.read'], webhook_url: sink });
  const reviews = await call(adm, 'POST', '/admin/apps', { name: 'Ramsa Reviews', developer: 'Ramsa Labs', website: 'https://ramsa.example', category: 'marketing',
    description_ar: 'بيبعت للمريض طلب تقييم بعد الزيارة ويجمع التقييمات في مكان واحد.', description_en: 'Asks patients for a review after their visit and gathers reviews in one place.',
    redirect_uris: ['https://ramsa.example/oauth'], scopes: ['patients.read', 'appointments.read'], webhook_url: sink });
  await call(adm, 'POST', '/admin/apps', { name: 'Smile Gallery', developer: 'Pixel Studio', category: 'imaging', redirect_uris: ['https://smile.example/cb'], scopes: ['clinical.read'] });
  for (const a of [books, reviews]) await call(adm, 'POST', `/admin/apps/${a.id}/status`, { status: 'certified' });
  const redirect = 'https://daftar.example/holool/callback';
  const grant = await O('POST', '/clinic/oauth/authorize', { client_id: books.client_id, redirect_uri: redirect, scope: 'patients.read invoices.read appointments.read', state: 'demo' });
  const tok = await fetch(B + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(grant.redirect_to).searchParams.get('code'), redirect_uri: redirect, client_id: books.client_id, client_secret: books.client_secret }) }).then((r) => r.json());
  for (const p of ['/open/me', '/open/patients?limit=5', '/open/invoices', `/open/appointments?from=${today}T00:00:00Z&to=${ymdAt(7)}T00:00:00Z`]) await call(tok.access_token, 'GET', p);
  // A new patient after the install: Daftar Books hears about it within a minute.
  await O('POST', '/clinic/patients', { first_name: 'رانيا', last_name: 'فؤاد', mobile: '+201114445566', locale: 'ar' });
}

console.log(JSON.stringify({ branch: br, mona, today, booking: ob.link.replace(/[^/]+$/, 'ebtisama') }));
