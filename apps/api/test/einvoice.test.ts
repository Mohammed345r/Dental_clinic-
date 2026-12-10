import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { withTenant } from '../src/db/tx.js';
import { pool } from '../src/db/pool.js';
import { ZATCA_FIRST_PIH, etaReceipt, etaSerialize, readTlv, splitLines, splitVat, vatRule } from '../src/domain/einvoice.js';
import { processEinvoices, setAuthority, devAuthority, type Authority } from '../src/services/einvoice.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { setAuthority(null); await app.close(); await pool.end(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SELLER_SA = { name: 'Smile Dental Co', vat_number: '310122393500003', cr_number: '1010010000',
  address: { street: 'King Fahd Rd', building: '1234', district: 'Olaya', city: 'Riyadh', postal: '12211', country: 'SA' } };
const SELLER_EG = { rin: '123456789', name: 'Smile Dental', branch_code: '0', activity_code: '8621', device_serial: 'POS-1',
  address: { governate: 'Cairo', city: 'Nasr City', street: 'Abbas El Akkad', building: '12' } };

async function setup(country: 'SA' | 'EG', nationality?: string) {
  const t = await signupClinic(app, { package: 'pro', country });
  const owner = client(app, t.token);
  const p = (await owner.post('/v1/clinic/patients', { first_name: 'Sara', last_name: 'Ali', mobile: `+9665${uniq().padStart(8, '0').slice(-8)}`, locale: 'en', nationality })).body;
  const charge = (amount: number, description = 'Scaling') => withTenant(t.tenantId, (db) =>
    db.query('INSERT INTO charges (tenant_id, patient_id, branch_id, description, amount) VALUES ($1,$2,$3,$4,$5)', [t.tenantId, p.id, t.branchIds[0], description, amount]));
  return { t, owner, p, charge };
}

async function settled(owner: ReturnType<typeof client>, invoiceId: string) {
  for (let i = 0; i < 40; i++) {
    const v = (await owner.get(`/v1/clinic/invoices/${invoiceId}`)).body;
    if (v.einvoice_status !== 'pending') return v;
    await sleep(50);
  }
  throw new Error('still pending');
}

describe('VAT and documents (pure)', () => {
  it('works VAT back from prices that include it, line by line, adding up to the document', () => {
    expect(vatRule('SA', 'EG')).toEqual({ category: 'S', rate: 15 });
    expect(vatRule('SA', 'SA').category).toBe('Z');
    expect(vatRule('EG', null).category).toBe('E');
    expect(splitVat(115, 15)).toEqual({ subtotal: 100, vat: 15, total: 115 });
    const s = splitLines([{ amount: 10 }, { amount: 10 }, { amount: 10 }], 15);
    expect(s.lines.reduce((a, l) => a + l.subtotal, 0).toFixed(2)).toBe(s.subtotal.toFixed(2));
    expect(s.subtotal + s.vat).toBeCloseTo(30, 2);
  });

  it('ETA: the UUID is the SHA-256 of the serialised receipt, and a credit refers to the original', () => {
    expect(etaSerialize({ a: 1, b: [{ c: 'x' }, { c: 'y' }] })).toBe('"A""1""B""B""C""x""B""C""y"');
    const doc = { number: 'INV-1', issuedAt: new Date('2026-01-01T10:00:00Z'), kind: 'invoice' as const, previousUuid: '', seller: SELLER_EG, buyer: { name: 'Sara' }, lines: [{ id: '1', code: 'D1110', name: 'Scaling', amount: 500 }] };
    const r = etaReceipt(doc);
    const body = JSON.parse(r.json).receipts[0];
    body.header.uuid = '';
    expect(createHash('sha256').update(etaSerialize(body)).digest('hex')).toBe(r.uuid);
    expect(r.qr).toContain(r.uuid);
    expect(etaReceipt({ ...doc, number: 'INV-1' }).uuid).toBe(r.uuid);
  });
});

describe('ZATCA (KSA) e-invoicing (FR-EINV-01/03)', () => {
  it('signs, chains and reports each invoice; the QR carries seller, VAT and a verifiable signature', async () => {
    const { owner, p, charge } = await setup('SA');
    // Before e-invoicing is on: VAT is split, no document.
    await charge(230);
    let inv = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    expect(inv).toMatchObject({ total: 230, subtotal: 200, vat: 30, vat_rate: 15, vat_category: 'S', einvoice: null });

    const tax = (await owner.get('/v1/clinic/settings/tax')).body;
    expect(tax).toMatchObject({ authority: 'ZATCA', einvoice_enabled: false });
    expect(tax.methods).toEqual(expect.arrayContaining(['mada', 'apple_pay']));
    expect(tax.issues.length).toBeGreaterThan(0);
    expect((await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, zatca: { seller: SELLER_SA, csid: 'abc', secret: 's3cret' } })).status).toBe(200);
    const masked = (await owner.get('/v1/clinic/settings/tax')).body;
    expect(masked).toMatchObject({ einvoice_enabled: true, issues: [], live: true, zatca: { secret: '••••', csid: 'abc' } });
    expect(JSON.stringify(masked)).not.toContain('PRIVATE KEY');
    // Clear the live credentials again: the tests use the development authority.
    await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, zatca: { seller: SELLER_SA, csid: '', secret: '' } });

    await charge(115); await charge(345, 'Filling');
    inv = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    expect(inv.einvoice).toMatchObject({ status: 'pending', icv: 1 });
    const v1 = await settled(owner, inv.id);
    expect(v1).toMatchObject({ einvoice_status: 'reported', authority: 'ZATCA', total: 460, vat: 60, subtotal: 400 });
    const q = readTlv(v1.qr);
    expect(q[1].toString()).toBe('Smile Dental Co');
    expect(q[2].toString()).toBe('310122393500003');
    expect(q[4].toString()).toBe('460.00');
    expect(q[5].toString()).toBe('60.00');
    const hash = q[6].toString();
    const pub = createPublicKey({ key: q[8], format: 'der', type: 'spki' });
    expect(verify('sha256', Buffer.from(hash), pub, Buffer.from(q[7].toString(), 'base64'))).toBe(true);

    // The credit note is the next link in the chain.
    const cn = (await owner.post(`/v1/clinic/invoices/${inv.id}/credit-note`, { amount: 115, reason: 'Goodwill' })).body;
    expect(cn).toMatchObject({ vat: 15, einvoice: { icv: 2 } });
    await settled(owner, cn.id);
    const list = (await owner.get('/v1/clinic/einvoices')).body;
    const [d2, d1] = list.items;
    expect(list.counts.reported).toBe(2);
    const xml = (await owner.get(`/v1/clinic/einvoices/${d2.id}/document`)).body as string;
    expect(xml).toContain('<cbc:InvoiceTypeCode name="0200000">381</cbc:InvoiceTypeCode>');
    expect(xml).toContain(hash); // PIH of #2 is the hash of #1
    const xml1 = (await owner.get(`/v1/clinic/einvoices/${d1.id}/document`)).body as string;
    expect(xml1).toContain(ZATCA_FIRST_PIH);
    expect(xml1).toContain('<cbc:Percent>15.00</cbc:Percent>');
  });

  it('a Saudi citizen is zero-rated; a document with bad seller details waits, and is resent after the fix', async () => {
    const { owner, p, charge } = await setup('SA', 'SA');
    await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, zatca: { seller: { ...SELLER_SA, vat_number: '123' } } });
    await charge(500);
    const inv = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    expect(inv).toMatchObject({ vat: 0, vat_category: 'Z', einvoice: { status: 'rejected' } });
    const bad = (await owner.get('/v1/clinic/einvoices?status=problems')).body.items[0];
    expect(bad.errors.map((e: any) => e.code)).toContain('BR-KSA-39');
    await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, zatca: { seller: SELLER_SA } });
    const again = (await owner.post(`/v1/clinic/einvoices/${bad.id}/resubmit`)).body;
    expect(again).toMatchObject({ status: 'pending', icv: 2 });
    expect((await settled(owner, inv.id)).einvoice_status).toBe('reported');
    const xml = (await owner.get(`/v1/clinic/einvoices/${bad.id}/document`)).body as string;
    expect(xml).toContain('VATEX-SA-HEA');
  });

  it('a network failure is retried by the worker; an authority rejection waits for the clinic', async () => {
    const { owner, p, charge } = await setup('SA');
    await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, zatca: { seller: SELLER_SA } });
    let calls = 0;
    const flaky: Authority = { live: true, async submit(s) { calls++; if (calls === 1) throw new Error('ECONNRESET'); return devAuthority.submit(s); } };
    setAuthority(flaky);
    await charge(100);
    const inv = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    await sleep(150);
    expect((await owner.get(`/v1/clinic/invoices/${inv.id}`)).body.einvoice_status).toBe('pending');
    await withTenant(inv.tenant_id, (db) => db.query(`UPDATE einvoice_documents SET submitted_at = now() - interval '1 hour' WHERE invoice_id = $1`, [inv.id]));
    await processEinvoices();
    expect((await owner.get(`/v1/clinic/invoices/${inv.id}`)).body.einvoice_status).toBe('reported');

    setAuthority({ live: true, async submit() { return { status: 'rejected', errors: [{ code: 'BR-KSA-F-06', message: 'bad' }], warnings: [], response: {} }; } });
    await charge(50);
    const inv2 = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    expect((await settled(owner, inv2.id)).einvoice_errors[0].code).toBe('BR-KSA-F-06');
    setAuthority(null);
  });
});

describe('ETA (Egypt) e-receipts and local payments (FR-EINV-02/04)', () => {
  it('issues exempt receipts chained by UUID; desk methods follow the country', async () => {
    const { owner, p, charge } = await setup('EG');
    expect((await owner.get('/v1/clinic/settings/tax')).body).toMatchObject({ authority: 'ETA', methods: expect.arrayContaining(['fawry', 'instapay', 'valu']) });
    await owner.put('/v1/clinic/settings/tax', { einvoice_enabled: true, eta: { seller: SELLER_EG } });
    await charge(800);
    const a = (await owner.post(`/v1/clinic/patients/${p.id}/invoices`, {})).body;
    expect(a).toMatchObject({ vat: 0, vat_category: 'E' });
    const va = await settled(owner, a.id);
    expect(va.einvoice_status).toBe('accepted');
    const cn = (await owner.post(`/v1/clinic/invoices/${a.id}/credit-note`, { amount: 100, reason: 'Goodwill' })).body;
    await settled(owner, cn.id);
    const list = (await owner.get('/v1/clinic/einvoices')).body.items;
    const json = (await owner.get(`/v1/clinic/einvoices/${list[0].id}/document`)).body;
    expect(json.receipts[0].header).toMatchObject({ previousUUID: va.einvoice_uuid, referenceOldUUID: va.einvoice_uuid });
    expect(json.receipts[0].documentType.receiptType).toBe('R');

    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    expect((await owner.post(`/v1/clinic/patients/${p.id}/receipts`, { payments: [{ method: 'mada', amount: 10 }] })).body.error).toBe('method_not_available');
    expect((await owner.post(`/v1/clinic/patients/${p.id}/receipts`, { payments: [{ method: 'instapay', amount: 10, reference: 'IPN-1' }] })).status).toBe(201);
  });

  it('a card payment link is sent by WhatsApp, paid once, and lands as a receipt', async () => {
    const { owner, p } = await setup('EG');
    await owner.put(`/v1/clinic/patients/${p.id}`, { first_name: 'Sara', last_name: 'Ali', mobile: '+201012345678', locale: 'en' });
    const link = (await owner.post(`/v1/clinic/patients/${p.id}/payment-links`, { amount: 750, note: 'Crown deposit', send: 'whatsapp' })).body;
    expect(link).toMatchObject({ amount: 750, status: 'open' });
    const token = link.url.split('/pay/')[1];
    // Test files run in parallel and any of them may send the queue, so look at the queued message itself.
    const queued = await withTenant(p.tenant_id, async (db) => (await db.query(`SELECT channel, payload FROM outbox WHERE template = 'payment_link' AND recipient = '+201012345678'`)).rows);
    expect(queued).toMatchObject([{ channel: 'whatsapp', payload: { token, amount: '750 EGP' } }]);

    const pub = client(app);
    expect((await pub.get(`/v1/public/pay/${token}`)).body).toMatchObject({ amount: 750, status: 'open', first_name: 'Sara', note: 'Crown deposit' });
    expect((await pub.post(`/v1/public/pay/${token}`, { card_token: 'fail' })).body.error).toBe('payment_failed');
    expect((await pub.post(`/v1/public/pay/${token}`, { card_token: '3ds' })).body).toMatchObject({ status: 'action_required' });
    const paid = (await pub.post(`/v1/public/pay/${token}`, { card_token: 'tok_ok' })).body;
    expect(paid).toMatchObject({ status: 'paid', amount: 750 });
    expect((await pub.post(`/v1/public/pay/${token}`, { card_token: 'tok_ok' })).body.error).toBe('link_not_open');
    const acct = (await owner.get(`/v1/clinic/patients/${p.id}/account`)).body;
    expect(acct.receipts.at(-1)).toMatchObject({ number: paid.receipt_number, total: 750, payments: [{ method: 'card_link', amount: 750 }] });
    expect((await owner.get(`/v1/clinic/patients/${p.id}/payment-links`)).body[0]).toMatchObject({ status: 'paid', receipt_number: paid.receipt_number });
    expect((await pub.get('/v1/public/pay/nope')).status).toBe(404);
  });
});
