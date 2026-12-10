import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, staff } from './helpers.js';
import { pool } from '../src/db/pool.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

async function clinic(pkg = 'pro') {
  const t = await signupClinic(app, { package: pkg });
  const owner = client(app, t.token);
  const b = t.branchIds[0];
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Mona', last_name: 'Adel', mobile: '+201011112222' })).body;
  const procs = (await owner.get('/v1/clinic/procedures')).body as any[];
  const proc = (code: string) => procs.find((p) => p.code === code);
  return { t, owner, b, patient, proc };
}

describe('patient wallet (16.3)', () => {
  it('credits an overpayment, pays from the wallet, never goes below zero', async () => {
    const { t, owner, b, patient, proc } = await clinic();
    const ext = proc('EXT-S');
    await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: ext.id, tooth: '48' });
    const rec = client(app, (await staff(app, t.token, 'receptionist', b)).token);
    await rec.post('/v1/clinic/shifts/open', { opening_float: 0 });

    // Pays the fee plus 300: the 300 goes to the wallet, the account is settled (FR-WAL-03).
    const r1 = (await rec.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: ext.price + 300 }] })).body;
    expect(r1).toMatchObject({ to_wallet: 300, balance: 0, wallet: { balance: 300, available: 300 } });

    // Next visit is paid with the wallet and cash together (FR-WAL-04).
    await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: ext.id, tooth: '38' });
    const over = await rec.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'patient_wallet', amount: 400 }] });
    expect(over.body.error).toBe('wallet_insufficient');
    const r2 = (await rec.post(`/v1/clinic/patients/${patient.id}/receipts`, {
      payments: [{ method: 'patient_wallet', amount: 300 }, { method: 'cash', amount: ext.price - 300 }] })).body;
    expect(r2).toMatchObject({ to_wallet: 0, balance: 0, wallet: { balance: 0 } });
    // Nothing owed: the wallet cannot pay ahead.
    expect((await rec.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'patient_wallet', amount: 1 }] })).body.error)
      .toBe('wallet_over_due');

    const w = (await rec.get(`/v1/clinic/patients/${patient.id}/wallet`)).body;
    expect(w.movements.map((m: any) => `${m.kind}:${m.amount}`)).toEqual(['payment:-300', 'overpayment:300']);
    expect(w.movements[0]).toMatchObject({ receipt_no: 'RCT-000002' });
    const owing = (await owner.get('/v1/clinic/patients?owing=1')).body;
    expect(owing).toHaveLength(0);
  });

  it('needs the owner to approve a refund, and a cash refund leaves the owner drawer (FR-WAL-05)', async () => {
    const { t, owner, b, patient } = await clinic();
    const rec = client(app, (await staff(app, t.token, 'receptionist', b)).token);
    await rec.post('/v1/clinic/shifts/open', { opening_float: 0 });
    await rec.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: 500 }] }); // nothing owed: all to wallet

    const req = await rec.post(`/v1/clinic/patients/${patient.id}/wallet/refunds`, { amount: 200, method: 'cash', note: 'Moving abroad' });
    expect(req.body).toMatchObject({ status: 'pending', amount: -200 });
    expect((await rec.get(`/v1/clinic/patients/${patient.id}/wallet`)).body).toMatchObject({ balance: 500, held: 200, available: 300 });
    expect((await rec.post(`/v1/clinic/patients/${patient.id}/wallet/refunds`, { amount: 301, method: 'card', note: 'Too much' })).body.error).toBe('wallet_insufficient');
    expect((await rec.get('/v1/clinic/wallet/refunds')).body.error).toBe('owner_only');

    const list = (await owner.get('/v1/clinic/wallet/refunds')).body;
    expect(list).toEqual([expect.objectContaining({ id: req.body.id, patient_name: 'Mona Adel', amount: -200 })]);
    expect((await owner.post(`/v1/clinic/wallet/refunds/${req.body.id}/decide`, { approve: true })).body.error).toBe('no_open_shift');
    await owner.post('/v1/clinic/shifts/open', { opening_float: 1000 });
    const ok = (await owner.post(`/v1/clinic/wallet/refunds/${req.body.id}/decide`, { approve: true })).body;
    expect(ok).toMatchObject({ status: 'posted', wallet: { balance: 300, held: 0 } });
    expect((await owner.post(`/v1/clinic/wallet/refunds/${req.body.id}/decide`, { approve: false })).body.error).toBe('already_decided');
    const close = (await owner.post('/v1/clinic/shifts/close', { counted_cash: 800 })).body;
    expect(close).toMatchObject({ expected_cash: '800.00', cash_refunds: 200, difference: 0 });

    // Owner adjustments need a reason; the wallet cannot be pushed below zero.
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/wallet/adjustments`, { amount: -301, note: 'Fix' })).body.error).toBe('wallet_insufficient');
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/wallet/adjustments`, { amount: 50, note: 'Goodwill' })).body.wallet.balance).toBe(350);
  });

  it('without the wallet module an overpayment stays a credit on the account', async () => {
    const { owner, patient } = await clinic('basic');
    await owner.post('/v1/clinic/shifts/open', { opening_float: 0 });
    const r = (await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'cash', amount: 100 }] })).body;
    expect(r).toMatchObject({ to_wallet: 0, balance: -100, wallet: null });
    expect((await owner.post(`/v1/clinic/patients/${patient.id}/receipts`, { payments: [{ method: 'patient_wallet', amount: 10 }] })).body.error).toBe('wallet_not_available');
    expect((await owner.get(`/v1/clinic/patients/${patient.id}/wallet`)).body.error).toBe('module_not_subscribed');
  });
});

describe('inventory (12.3, FR-ODO-05)', () => {
  it('starts a clinic with supplies and bills of materials', async () => {
    const { owner, proc } = await clinic();
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    expect(items.length).toBeGreaterThan(10);
    expect(items.find((i) => i.sku === 'GLV-M')).toMatchObject({ here: 0, central: 0, low: true });
    const bom = (await owner.get(`/v1/clinic/procedures/${proc('EXT-S').id}/materials`)).body;
    expect(bom.map((m: any) => `${m.sku}:${m.qty}`).sort()).toEqual(['ANES-CART:1', 'GAUZE:4', 'GLV-M:1', 'NDL-SH:1']);
  });

  it('deducts materials first-expiry-first when a procedure is done, and records a shortage without blocking', async () => {
    const { owner, b, patient, proc } = await clinic();
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const sku = (s: string) => items.find((i) => i.sku === s).id;
    const recv = (item: string, qty: number, unit_cost: number, expires_on?: string, place?: string) =>
      owner.post('/v1/clinic/inventory/receive', { item_id: sku(item), qty, unit_cost, expires_on, ...(place ? { place } : {}) });
    expect((await recv('ANES-CART', 10, 20, '2030-01-01')).status).toBe(201);
    await recv('ANES-CART', 5, 25, '2028-06-01');           // expires first: used first
    await recv('GLV-M', 100, 2);
    await recv('GAUZE', 2, 1);                               // only 2 of the 4 needed

    await owner.post(`/v1/clinic/patients/${patient.id}/procedures`, { procedure_id: proc('EXT-S').id, tooth: '48' });
    const batches = (await owner.get(`/v1/clinic/inventory/items/${sku('ANES-CART')}/batches`)).body;
    expect(batches.batches.map((x: any) => `${x.expires_on.slice(0, 7)}:${x.qty}`)).toEqual(['2028-06:4', '2030-01:10']);
    const after = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const get = (s: string) => after.find((i) => i.sku === s);
    expect(get('GLV-M').here).toBe(99);
    expect(get('GAUZE')).toMatchObject({ here: -2, short: true });
    expect(get('NDL-SH').here).toBe(-1);
    const mv = (await owner.get(`/v1/clinic/inventory/items/${sku('GAUZE')}/movements`)).body;
    expect(mv[0]).toMatchObject({ kind: 'use', qty: -2, charge_description: 'Simple extraction', charge_tooth: '48' });

    // A count settles the shortage: 10 on the shelf now.
    const c = (await owner.post('/v1/clinic/inventory/counts', { lines: [{ item_id: sku('GAUZE'), counted: 10 }] })).body;
    expect(c[0]).toMatchObject({ before: -2, counted: 10, difference: 12 });
    expect((await owner.get(`/v1/clinic/inventory/items/${sku('GAUZE')}/batches`)).body.on_hand).toMatchObject({ qty: 10, shortage: 0 });
    void b;
  });

  it('transfers between the central warehouse and branches, and alerts on low stock and expiry', async () => {
    const { owner, b, t } = await clinic();
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const comp = items.find((i) => i.sku === 'COMP-A2').id;
    await owner.post('/v1/clinic/inventory/receive', { item_id: comp, qty: 20, unit_cost: 300, place: 'central', expires_on: '2031-01-01' });
    expect((await owner.post('/v1/clinic/inventory/transfers', { item_id: comp, from: 'central', to: b, qty: 25 })).body.error).toBe('not_enough_stock');
    const tr = (await owner.post('/v1/clinic/inventory/transfers', { item_id: comp, from: 'central', to: b, qty: 8 })).body;
    expect(tr).toMatchObject({ from: { qty: 12 }, to: { qty: 8 } });
    const moved = (await owner.get(`/v1/clinic/inventory/items/${comp}/batches?place=${b}`)).body.batches;
    expect(moved[0]).toMatchObject({ qty: 8, unit_cost: 300, expires_on: expect.stringContaining('2031-01-01') });

    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const etch = items.find((i) => i.sku === 'ETCH').id;
    await owner.post('/v1/clinic/inventory/receive', { item_id: etch, qty: 30, unit_cost: 5, expires_on: soon });
    const al = (await owner.get('/v1/clinic/inventory/alerts')).body;
    expect(al.expiring).toEqual([expect.objectContaining({ sku: 'ETCH', qty: 30, expired: false })]);
    expect(al.low.map((x: any) => x.sku)).toContain('GLV-M');
    expect(al.low.map((x: any) => x.sku)).not.toContain('COMP-A2'); // 8 > reorder level 5

    // Staff without the module cannot see stock.
    const asst = client(app, (await staff(app, t.token, 'assistant', b)).token);
    expect((await asst.get('/v1/clinic/inventory/items')).body.error).toBe('module_not_granted');
  });
});
