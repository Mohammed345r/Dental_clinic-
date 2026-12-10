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
