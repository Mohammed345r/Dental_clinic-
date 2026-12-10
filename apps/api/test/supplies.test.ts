import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { adminToken, client, makeApp, signupClinic, staff } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';
import { sweepAll } from '../src/services/supplies.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

describe('supplies marketplace (FR-MKT-01..04, FR-SUP-01/02)', () => {
  it('browses, drafts from low stock, approves in one tap, tracks delivery and adds stock on receipt', async () => {
    const t = await signupClinic(app, { package: 'pro', mode: 'paid' });
    const b = t.branchIds[0];
    const owner = client(app, t.token, b);
    const keeper = await staff(app, t.token, 'inventory_keeper', b);
    const k = client(app, keeper.token, b);

    // FR-MKT-01: HOLOOL and approved distributors, in the clinic's currency.
    const cat = (await k.get('/v1/clinic/supplies/catalog')).body;
    expect(cat.currency).toBe('EGP');
    expect(cat.vendors.map((v: any) => v.kind)).toContain('distributor');
    expect(cat.vendors[0].kind).toBe('holool');
    const gloves = cat.products.find((p: any) => p.sku === 'GLV-M' && p.vendor_kind === 'holool');
    expect(gloves.pack_size).toBe(50);
    expect((await k.get('/v1/clinic/supplies/catalog?q=gloves')).body.products.every((p: any) => /glove/i.test(p.name_en))).toBe(true);

    // Tie the clinic's gloves to the catalog; nothing is in stock, so it is low.
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const g = items.find((i) => i.sku === 'GLV-M');
    expect((await k.put(`/v1/clinic/supplies/items/${g.id}`, { supply_product_id: gloves.id, auto_reorder: false })).status).toBe(200);

    // FR-MKT-02: the sweep opens one draft, and does not open a second while it is open.
    expect((await k.post('/v1/clinic/supplies/sweep')).body).toEqual({ drafts: 1, approved: 0 });
    expect((await k.post('/v1/clinic/supplies/sweep')).body).toEqual({ drafts: 0, approved: 0 });
    const drafts = (await k.get('/v1/clinic/supplies/orders?status=draft')).body;
    expect(drafts).toHaveLength(1);
    const po = (await k.get(`/v1/clinic/supplies/orders/${drafts[0].id}`)).body;
    expect(po.source).toBe('alert');
    expect(po.branch_id).toBe(b);
    expect(po.lines[0].packs).toBe(4); // twice the reorder level of 100 pairs, in boxes of 50
    expect(po.subtotal).toBe(720);
    expect(po.delivery_fee).toBe(75);
    expect((await k.get('/v1/clinic/supplies/orders/count')).body).toEqual({ drafts: 1, incoming: 0 });

    // Edit, then approve in one tap.
    expect((await k.patch(`/v1/clinic/supplies/orders/${po.id}`, { lines: [{ product_id: gloves.id, packs: 2 }] })).body.subtotal).toBe(360);
    const ok = (await k.post(`/v1/clinic/supplies/orders/${po.id}/approve`)).body;
    expect(ok.status).toBe('approved');
    expect(ok.total).toBe(435);
    expect((await k.patch(`/v1/clinic/supplies/orders/${po.id}`, { note: 'x' })).body.error).toBe('not_draft');

    // FR-SUP-02 + FR-MKT-03: HOLOOL logistics sees it and moves it along.
    const admin = client(app, await adminToken(app));
    const all = (await admin.get('/v1/admin/supply-orders')).body as any[];
    expect(all.find((o) => o.id === po.id).clinic).toBeTruthy();
    expect((await admin.post(`/v1/admin/supply-orders/${po.id}/status`, { status: 'delivered' })).body.error).toBe('bad_transition');
    await admin.post(`/v1/admin/supply-orders/${po.id}/status`, { status: 'confirmed', expected_on: '2031-01-02' });
    const shipped = (await admin.post(`/v1/admin/supply-orders/${po.id}/status`, { status: 'shipped', carrier: 'Bosta', tracking_ref: 'BX-1' })).body;
    expect(shipped.status).toBe('shipped');
    expect((await k.post(`/v1/clinic/supplies/orders/${po.id}/cancel`, { reason: 'late' })).body.error).toBe('not_cancellable');

    // Receipt adds stock: 2 boxes × 50 pairs at 3.60 a pair, with the batch.
    const got = (await k.post(`/v1/clinic/supplies/orders/${po.id}/receive`, { lines: [{ line_id: po.lines[0].id, batch_no: 'L-77', expires_on: '2030-05-01' }] })).body;
    expect(got.status).toBe('received');
    expect(got.events.map((e: any) => e.kind)).toEqual(['created', 'edited', 'approved', 'confirmed', 'shipped', 'received']);
    const batches = (await owner.get(`/v1/clinic/inventory/items/${g.id}/batches`)).body.batches as any[];
    const lot = batches.find((x: any) => x.batch_no === 'L-77');
    expect(Number(lot.qty)).toBe(100);
    expect(Number(lot.unit_cost)).toBe(3.6);
    expect((await k.post(`/v1/clinic/supplies/orders/${po.id}/receive`)).body.error).toBe('not_receivable');
  });

  it('auto-reorders within the monthly budget, needs the owner over it, and spends the bundle credit', async () => {
    const t = await signupClinic(app, { package: 'pro', mode: 'paid' });
    const b = t.branchIds[0];
    const owner = client(app, t.token, b);
    const keeper = client(app, (await staff(app, t.token, 'inventory_keeper', b)).token, b);
    const cat = (await owner.get('/v1/clinic/supplies/catalog')).body;
    const items = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    const prod = (sku: string) => cat.products.find((p: any) => p.sku === sku && p.vendor_kind === 'holool');
    const item = (sku: string) => items.find((i) => i.sku === sku);

    // FR-MKT-04: budget 1000 a month; gauze auto-reorders 2 packs (170 + 75 delivery = 245).
    expect((await keeper.put('/v1/clinic/supplies/settings', { monthly_budget: 1000 })).status).toBe(403);
    expect((await owner.put('/v1/clinic/supplies/settings', { monthly_budget: 1000 })).body.budget).toBe(1000);
    await owner.put(`/v1/clinic/supplies/items/${item('GAUZE').id}`, { supply_product_id: prod('GAUZE').id, auto_reorder: true, reorder_packs: 2 });
    await withPlatform((db) => sweepAll(db));
    const first = (await owner.get('/v1/clinic/supplies/orders?status=all')).body as any[];
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ source: 'auto', status: 'approved', total: 245 });
    expect((await owner.get('/v1/clinic/supplies/settings')).body).toMatchObject({ spent: 245, left: 755 });

    // Implants auto-reorder too, but one fixture (3800) is over what is left: it waits as a draft marked over budget.
    await owner.put(`/v1/clinic/supplies/items/${item('IMPL-FIX').id}`, { supply_product_id: prod('IMPL-FIX').id, auto_reorder: true, reorder_packs: 1 });
    await withPlatform((db) => sweepAll(db));
    const drafts = (await owner.get('/v1/clinic/supplies/orders?status=draft')).body as any[];
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ source: 'auto', over_budget: true });
    // Over budget: staff can't approve, the owner can.
    expect((await keeper.post(`/v1/clinic/supplies/orders/${drafts[0].id}/approve`)).body.error).toBe('over_budget');
    expect((await owner.post(`/v1/clinic/supplies/orders/${drafts[0].id}/approve`)).body.status).toBe('approved');

    // A manual order from a distributor: one supplier per order, minimum order enforced.
    const nile = cat.products.find((p: any) => p.sku === 'GLV-M' && p.vendor_en === 'Nile Dental Supply');
    const delta = cat.products.find((p: any) => p.sku === 'GAUZE' && p.vendor_en === 'Delta Medical');
    expect((await owner.post('/v1/clinic/supplies/orders', { place: b, lines: [{ product_id: nile.id, packs: 1 }, { product_id: delta.id, packs: 1 }] })).body.error).toBe('mixed_vendors');
    const small = (await owner.post('/v1/clinic/supplies/orders', { place: b, lines: [{ product_id: nile.id, packs: 1 }] })).body;
    expect((await owner.post(`/v1/clinic/supplies/orders/${small.id}/approve`)).body.error).toBe('below_minimum');
    expect((await keeper.post('/v1/clinic/supplies/orders', { place: 'central', lines: [{ product_id: nile.id, packs: 1 }] })).body.error).toBe('owner_only');
    // A new product received for the first time becomes a stock item.
    const mask = prod('MASK-3P');
    const mo = (await owner.post('/v1/clinic/supplies/orders', { place: b, lines: [{ product_id: mask.id, packs: 3 }] })).body;
    expect(mo.lines[0].item_id).toBeNull();
    await owner.post(`/v1/clinic/supplies/orders/${mo.id}/approve`);
    await owner.post(`/v1/clinic/supplies/orders/${mo.id}/receive`);
    const after = (await owner.get('/v1/clinic/inventory/items')).body as any[];
    expect(after.find((i) => i.sku === 'MASK-3P')).toBeTruthy();

    // FR-SUP-01: the bundle brings free delivery and a monthly credit.
    const admin = client(app, await adminToken(app));
    const addons = (await admin.get('/v1/admin/addons')).body as any[];
    const bundle = addons.find((a) => a.code === 'ADDON-SUPPLY');
    expect(bundle.module_code).toBe('GTM-SUPPLY');
    await withPlatform(async (db) => {
      await db.query('INSERT INTO subscription_addons (tenant_id, addon_id, quantity) VALUES ($1,$2,1)', [t.tenantId, bundle.id]);
      await db.query('INSERT INTO subscription_addons (tenant_id, addon_id, quantity) VALUES ($1,$2,1)', [t.tenantId, addons.find((a) => a.code === 'EXTRA-SUPPLY-1000').id]);
    });
    const s2 = (await owner.get('/v1/clinic/supplies/settings')).body;
    expect(s2.free_delivery).toBe(true);
    expect(s2.credit).toBe(1000);
    const o2 = (await owner.post('/v1/clinic/supplies/orders', { place: b, lines: [{ product_id: prod('GLV-M').id, packs: 2 }] })).body;
    expect(o2.delivery_fee).toBe(0);
    expect(o2.credit_used).toBe(360);
    expect(o2.total).toBe(0);
  });

  it('is part of the package: basic has no marketplace', async () => {
    const t = await signupClinic(app, { package: 'basic', mode: 'paid' });
    expect((await client(app, t.token, t.branchIds[0]).get('/v1/clinic/supplies/catalog')).body.error).toBe('module_not_subscribed');
  });
});
