/** Supplies marketplace & delivery — OPS-MKT (FR-MKT-01..04), GTM-SUPPLY (FR-SUP-01/02). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clinic, platform, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import type { Db } from '../db/pool.js';
import { approve, event, OPEN, price, receiveOrder, spend, sweep, tenantCurrency } from '../services/supplies.js';
import { nextNumber } from '../services/numbering.js';

const M = { module: 'OPS-MKT' };
const num = <T extends Record<string, unknown>>(r: T, keys: string[]) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, r[k] == null ? null : Number(r[k])])) });
const PO_NUM = ['subtotal', 'delivery_fee', 'credit_used', 'total'];
const LINE_NUM = ['packs', 'unit_price', 'received_packs', 'pack_size'];

const placeSchema = z.union([z.literal('central'), z.string().uuid()]);
async function placeOf(db: Db, ctx: ClinicCtx, p: string) {
  if (p === 'central') return null;
  if (!(await db.query('SELECT 1 FROM branches WHERE id = $1', [p])).rowCount) throw badRequest('invalid_branch', 'Branch not found');
  if (!ctx.isOwner && !ctx.visibleBranchIds.includes(p)) throw forbidden('no_branch_access', 'You have no role in this branch');
  return p;
}

/** Orders the user may see: the owner all, others their branches' (central-warehouse orders are the owner's). */
const SEES = `(($2::boolean) OR o.branch_id = ANY($3::uuid[]))`;

async function order(db: Db, ctx: ClinicCtx, id: string, lock = false) {
  const o = (await db.query(`SELECT o.* FROM purchase_orders o WHERE o.id = $1 AND ${SEES}${lock ? ' FOR UPDATE' : ''}`, [id, ctx.isOwner, ctx.visibleBranchIds])).rows[0];
  if (!o) throw notFound('Order not found');
  return o;
}

async function view(db: Db, id: string) {
  const o = (await db.query(
    `SELECT o.*, v.name_ar AS vendor_ar, v.name_en AS vendor_en, v.kind AS vendor_kind, v.delivery_days, v.min_order,
            b.name AS branch_name, ua.name AS approved_by_name, ur.name AS received_by_name
       FROM purchase_orders o JOIN supply_vendors v ON v.id = o.vendor_id LEFT JOIN branches b ON b.id = o.branch_id
       LEFT JOIN users ua ON ua.id = o.approved_by LEFT JOIN users ur ON ur.id = o.received_by WHERE o.id = $1`, [id])).rows[0];
  const lines = (await db.query(
    `SELECT l.id, l.product_id, l.item_id, l.packs, l.unit_price, l.received_packs, l.batch_no, l.expires_on,
            p.sku, p.name_ar, p.name_en, p.unit, p.pack_size, p.pack_ar, p.pack_en
       FROM purchase_order_lines l JOIN supply_products p ON p.id = l.product_id WHERE l.po_id = $1 ORDER BY p.name_en`, [id])).rows;
  const events = (await db.query(
    `SELECT e.id, e.kind, e.actor_kind, e.detail, e.created_at, u.name AS actor_name FROM purchase_order_events e
       LEFT JOIN users u ON u.id = e.actor_id AND e.actor_kind = 'user' WHERE e.po_id = $1 ORDER BY e.id`, [id])).rows;
  return { ...num(o, [...PO_NUM, 'min_order']), lines: lines.map((l) => num(l, LINE_NUM)), events };
}

const linesBody = z.array(z.object({ product_id: z.string().uuid(), packs: z.number().positive().max(10_000) })).min(1).max(100);

/** Lines for a draft: one supplier per order, in the clinic's currency; ties each product to the clinic's stock item. */
async function setLines(db: Db, ctx: ClinicCtx, poId: string, vendorId: string | null, lines: z.infer<typeof linesBody>) {
  const currency = await tenantCurrency(db, ctx.tenantId);
  const ids = [...new Set(lines.map((l) => l.product_id))];
  const prods = (await db.query(
    `SELECT p.id, p.vendor_id, p.price FROM supply_products p JOIN supply_vendors v ON v.id = p.vendor_id
      WHERE p.id = ANY($1) AND p.active AND v.active AND v.currency = $2`, [ids, currency])).rows;
  if (prods.length !== ids.length) throw badRequest('invalid_product', 'A product is not available');
  const vendors = new Set(prods.map((p) => p.vendor_id));
  if (vendors.size > 1 || (vendorId && !vendors.has(vendorId))) throw badRequest('mixed_vendors', 'One supplier per order');
  // Lines keep their ids across edits; a product listed twice is one line.
  const packs = new Map<string, number>();
  for (const l of lines) packs.set(l.product_id, (packs.get(l.product_id) ?? 0) + l.packs);
  await db.query('DELETE FROM purchase_order_lines WHERE po_id = $1 AND NOT (product_id = ANY($2))', [poId, ids]);
  for (const [pid, n] of packs) {
    const p = prods.find((x) => x.id === pid)!;
    const item = (await db.query('SELECT id FROM inventory_items WHERE supply_product_id = $1 AND is_active LIMIT 1', [p.id])).rows[0];
    await db.query(
      `INSERT INTO purchase_order_lines (tenant_id, po_id, product_id, item_id, packs, unit_price) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (po_id, product_id) DO UPDATE SET packs = EXCLUDED.packs, unit_price = EXCLUDED.unit_price, item_id = coalesce(purchase_order_lines.item_id, EXCLUDED.item_id)`,
      [ctx.tenantId, poId, p.id, item?.id ?? null, n, p.price]);
  }
  return [...vendors][0] as string;
}

export async function supplyRoutes(app: FastifyInstance) {
  // FR-MKT-01: the catalog in the clinic's currency, with the stock item each product is tied to.
  app.get('/supplies/catalog', clinic(M, async (db, ctx, req) => {
    const q = z.object({ q: z.string().trim().max(80).optional(), category: z.string().max(40).optional(), vendor_id: z.string().uuid().optional() }).parse(req.query);
    const currency = await tenantCurrency(db, ctx.tenantId);
    const rows = (await db.query(
      `SELECT p.id, p.sku, p.name_ar, p.name_en, p.category, p.unit, p.pack_size, p.pack_ar, p.pack_en, p.price, v.id AS vendor_id,
              v.name_ar AS vendor_ar, v.name_en AS vendor_en, v.kind AS vendor_kind, v.delivery_days,
              i.id AS item_id, i.reorder_level, i.auto_reorder, i.reorder_packs
         FROM supply_products p JOIN supply_vendors v ON v.id = p.vendor_id
         LEFT JOIN inventory_items i ON i.supply_product_id = p.id AND i.is_active
        WHERE p.active AND v.active AND v.currency = $1
          AND ($2::text IS NULL OR p.name_ar ILIKE '%' || $2 || '%' OR p.name_en ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR p.category = $3) AND ($4::uuid IS NULL OR v.id = $4)
        ORDER BY (v.kind = 'holool') DESC, p.category, p.name_en`, [currency, q.q || null, q.category ?? null, q.vendor_id ?? null])).rows;
    const vendors = (await db.query(
      `SELECT id, name_ar, name_en, kind, delivery_days, delivery_fee, min_order FROM supply_vendors WHERE active AND currency = $1 ORDER BY (kind = 'holool') DESC, name_en`, [currency])).rows;
    return { currency, products: rows.map((r) => num(r, ['price', 'pack_size', 'reorder_level', 'reorder_packs'])), vendors: vendors.map((v) => num(v, ['delivery_fee', 'min_order'])) };
  }));

  // FR-MKT-04: tie a stock item to a product, and let it reorder on its own.
  app.put('/supplies/items/:id', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ supply_product_id: z.string().uuid().nullable(), auto_reorder: z.boolean().default(false), reorder_packs: z.number().positive().max(10_000).nullable().default(null), reorder_level: z.number().min(0).optional() }).parse(req.body);
    const it = (await db.query('SELECT * FROM inventory_items WHERE id = $1', [id])).rows[0];
    if (!it) throw notFound('Item not found');
    if (b.supply_product_id && !(await db.query('SELECT 1 FROM supply_products WHERE id = $1 AND active', [b.supply_product_id])).rowCount) throw badRequest('invalid_product', 'Product not found');
    if (b.auto_reorder && !b.supply_product_id) throw badRequest('product_required', 'Choose the product to reorder');
    await db.query('UPDATE inventory_items SET supply_product_id = $2, auto_reorder = $3, reorder_packs = $4, reorder_level = coalesce($5, reorder_level) WHERE id = $1',
      [id, b.supply_product_id, b.auto_reorder, b.reorder_packs, b.reorder_level ?? null]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'supplies.item_link', entity: 'inventory_item', entityId: id,
      before: { supply_product_id: it.supply_product_id, auto_reorder: it.auto_reorder, reorder_packs: it.reorder_packs }, after: b });
    return { ok: true };
  }));

  // A catalog product the clinic doesn't stock yet becomes a stock item tied to it.
  app.post('/supplies/items', clinic(M, async (db, ctx, req, reply) => {
    const b = z.object({ product_id: z.string().uuid(), reorder_level: z.number().min(0).default(0), auto_reorder: z.boolean().default(false) }).parse(req.body);
    const p = (await db.query('SELECT * FROM supply_products WHERE id = $1 AND active', [b.product_id])).rows[0];
    if (!p) throw badRequest('invalid_product', 'Product not found');
    const ex = (await db.query('SELECT id FROM inventory_items WHERE sku = $1', [p.sku])).rows[0];
    if (ex) throw conflict('sku_taken', 'You already have an item with this code: link it instead', { item_id: ex.id });
    const row = (await db.query(
      'INSERT INTO inventory_items (tenant_id, sku, name_ar, name_en, unit, reorder_level, supply_product_id, auto_reorder) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [ctx.tenantId, p.sku, p.name_ar, p.name_en, p.unit, b.reorder_level, p.id, b.auto_reorder])).rows[0];
    reply.status(201);
    return row;
  }));

  app.get('/supplies/settings', clinic(M, async (db, ctx) => spend(db, ctx.tenantId)));
  app.put('/supplies/settings', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ monthly_budget: z.number().min(0).max(100_000_000).nullable() }).parse(req.body);
    await db.query(`INSERT INTO supply_settings (tenant_id, monthly_budget, updated_by) VALUES ($1,$2,$3)
                    ON CONFLICT (tenant_id) DO UPDATE SET monthly_budget = $2, updated_by = $3, updated_at = now()`, [ctx.tenantId, b.monthly_budget, ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'supplies.budget', entity: 'supply_settings', entityId: ctx.tenantId, after: b });
    return spend(db, ctx.tenantId);
  }));

  // FR-MKT-02: low stock opens drafts by itself (the worker runs this too); "check now" runs it at once.
  app.post('/supplies/sweep', clinic(M, async (db, ctx) => sweep(db, ctx.tenantId)));

  app.get('/supplies/orders', clinic(M, async (db, ctx, req) => {
    const q = z.object({ status: z.enum(['open', 'draft', 'approved', 'confirmed', 'shipped', 'delivered', 'received', 'cancelled', 'all']).default('open') }).parse(req.query);
    const st = q.status === 'open' ? OPEN : q.status === 'all' ? null : [q.status];
    const rows = (await db.query(
      `SELECT o.id, o.number, o.status, o.source, o.currency, o.subtotal, o.delivery_fee, o.credit_used, o.total, o.over_budget, o.branch_id,
              o.expected_on, o.tracking_ref, o.created_at, o.approved_at, o.received_at, b.name AS branch_name,
              v.name_ar AS vendor_ar, v.name_en AS vendor_en, v.kind AS vendor_kind,
              (SELECT count(*) FROM purchase_order_lines l WHERE l.po_id = o.id)::int AS lines
         FROM purchase_orders o JOIN supply_vendors v ON v.id = o.vendor_id LEFT JOIN branches b ON b.id = o.branch_id
        WHERE ${SEES} AND ($1::text[] IS NULL OR o.status = ANY($1))
        ORDER BY (o.status = 'draft') DESC, o.created_at DESC LIMIT 200`, [st, ctx.isOwner, ctx.visibleBranchIds])).rows;
    return rows.map((r) => num(r, PO_NUM));
  }));
  app.get('/supplies/orders/count', clinic(M, async (db, ctx) => (await db.query(
    `SELECT count(*) FILTER (WHERE o.status = 'draft')::int AS drafts, count(*) FILTER (WHERE o.status IN ('approved','confirmed','shipped','delivered'))::int AS incoming
       FROM purchase_orders o WHERE ${SEES.replace('$2', '$1').replace('$3', '$2')}`, [ctx.isOwner, ctx.visibleBranchIds])).rows[0]));

  app.get('/supplies/orders/:id', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await order(db, ctx, id);
    return view(db, id);
  }));

  // A draft from the catalog (a cart for one supplier).
  app.post('/supplies/orders', clinic(M, async (db, ctx, req, reply) => {
    const b = z.object({ place: placeSchema, lines: linesBody, note: z.string().trim().max(500).optional() }).parse(req.body);
    const branch = await placeOf(db, ctx, b.place);
    if (branch === null && !ctx.isOwner) throw forbidden('owner_only', 'Only the owner orders for the central warehouse');
    const currency = await tenantCurrency(db, ctx.tenantId);
    const vendor = (await db.query('SELECT vendor_id FROM supply_products WHERE id = $1', [b.lines[0].product_id])).rows[0];
    if (!vendor) throw badRequest('invalid_product', 'Product not found');
    const po = (await db.query(
      `INSERT INTO purchase_orders (tenant_id, number, vendor_id, branch_id, source, currency, note, created_by) VALUES ($1,$2,$3,$4,'manual',$5,$6,$7) RETURNING id`,
      [ctx.tenantId, await nextNumber(db, ctx.tenantId, 'po'), vendor.vendor_id, branch, currency, b.note ?? null, ctx.userId])).rows[0];
    await setLines(db, ctx, po.id, vendor.vendor_id, b.lines);
    await price(db, ctx.tenantId, po.id);
    await event(db, ctx.tenantId, po.id, 'created', { kind: 'user', id: ctx.userId }, { source: 'manual' });
    reply.status(201);
    return view(db, po.id);
  }));

  app.patch('/supplies/orders/:id', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ lines: linesBody.optional(), place: placeSchema.optional(), note: z.string().trim().max(500).nullable().optional() }).parse(req.body);
    const o = await order(db, ctx, id, true);
    if (o.status !== 'draft') throw conflict('not_draft', 'Only a draft can be changed');
    if (b.place) {
      const branch = await placeOf(db, ctx, b.place);
      if (branch === null && !ctx.isOwner) throw forbidden('owner_only', 'Only the owner orders for the central warehouse');
      await db.query('UPDATE purchase_orders SET branch_id = $2 WHERE id = $1', [id, branch]);
    }
    if (b.note !== undefined) await db.query('UPDATE purchase_orders SET note = $2 WHERE id = $1', [id, b.note]);
    if (b.lines) await setLines(db, ctx, id, o.vendor_id, b.lines);
    await price(db, ctx.tenantId, id);
    await event(db, ctx.tenantId, id, 'edited', { kind: 'user', id: ctx.userId }, { lines: b.lines?.length });
    return view(db, id);
  }));

  // FR-MKT-02: one tap. Over the month's budget only the owner can approve.
  app.post('/supplies/orders/:id/approve', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await order(db, ctx, id, true);
    await approve(db, ctx.tenantId, id, { kind: 'user', id: ctx.userId }, { allowOverBudget: ctx.isOwner });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'supplies.approve', entity: 'purchase_order', entityId: id });
    return view(db, id);
  }));

  app.post('/supplies/orders/:id/cancel', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = z.object({ reason: z.string().trim().min(2).max(300) }).parse(req.body);
    const o = await order(db, ctx, id, true);
    if (!['draft', 'approved', 'confirmed'].includes(o.status)) throw conflict('not_cancellable', 'This order is already on its way');
    await db.query(`UPDATE purchase_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [id, reason]);
    await event(db, ctx.tenantId, id, 'cancelled', { kind: 'user', id: ctx.userId }, { reason });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'supplies.cancel', entity: 'purchase_order', entityId: id, reason });
    return view(db, id);
  }));

  // FR-MKT-03: receipt puts the stock in, with batch and expiry if given; less than ordered is allowed.
  app.post('/supplies/orders/:id/receive', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ lines: z.array(z.object({ line_id: z.string().uuid(), packs: z.number().min(0).max(10_000).optional(), batch_no: z.string().trim().max(60).nullable().optional(), expires_on: z.string().date().nullable().optional() })).max(100).default([]) }).parse(req.body ?? {});
    await order(db, ctx, id, true);
    const added = await receiveOrder(db, ctx.tenantId, id, ctx.userId, b.lines);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'supplies.receive', entity: 'purchase_order', entityId: id, after: { added } });
    return view(db, id);
  }));
}

/** HOLOOL's side: the catalog and every clinic's orders for logistics (FR-MKT-01, FR-SUP-02). */
export async function adminSupplyRoutes(app: FastifyInstance) {
  const vendorBody = z.object({
    name_ar: z.string().trim().min(2).max(120), name_en: z.string().trim().min(2).max(120), kind: z.enum(['holool', 'distributor']),
    currency: z.enum(['EGP', 'SAR', 'AED', 'USD']), delivery_days: z.number().int().min(0).max(60).default(2),
    delivery_fee: z.number().min(0).default(0), min_order: z.number().min(0).default(0), active: z.boolean().default(true),
  });
  app.get('/supply-vendors', platform({}, async (db) => (await db.query(
    `SELECT v.*, (SELECT count(*) FROM supply_products p WHERE p.vendor_id = v.id AND p.active)::int AS products FROM supply_vendors v ORDER BY v.currency, (v.kind = 'holool') DESC, v.name_en`)).rows
    .map((v) => num(v, ['delivery_fee', 'min_order']))));
  app.post('/supply-vendors', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = vendorBody.parse(req.body);
    const row = (await db.query(
      `INSERT INTO supply_vendors (name_ar, name_en, kind, currency, delivery_days, delivery_fee, min_order, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [b.name_ar, b.name_en, b.kind, b.currency, b.delivery_days, b.delivery_fee, b.min_order, b.active])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'supplies.vendor_create', entity: 'supply_vendor', entityId: row.id, after: b });
    reply.status(201);
    return row;
  }));
  app.put('/supply-vendors/:id', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = vendorBody.parse(req.body);
    const row = (await db.query(
      `UPDATE supply_vendors SET name_ar=$2, name_en=$3, kind=$4, currency=$5, delivery_days=$6, delivery_fee=$7, min_order=$8, active=$9 WHERE id = $1 RETURNING *`,
      [id, b.name_ar, b.name_en, b.kind, b.currency, b.delivery_days, b.delivery_fee, b.min_order, b.active])).rows[0];
    if (!row) throw notFound('Supplier not found');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'supplies.vendor_update', entity: 'supply_vendor', entityId: id, after: b });
    return row;
  }));

  const productBody = z.object({
    vendor_id: z.string().uuid(), sku: z.string().trim().min(1).max(40), name_ar: z.string().trim().min(2).max(160), name_en: z.string().trim().min(2).max(160),
    category: z.string().trim().min(2).max(40).default('general'), unit: z.string().trim().min(1).max(20).default('pcs'), pack_size: z.number().positive().default(1),
    pack_ar: z.string().trim().max(60).nullable().default(null), pack_en: z.string().trim().max(60).nullable().default(null), price: z.number().min(0), active: z.boolean().default(true),
  });
  app.get('/supply-products', platform({}, async (db, _ctx, req) => {
    const { vendor_id } = z.object({ vendor_id: z.string().uuid().optional() }).parse(req.query);
    return (await db.query('SELECT * FROM supply_products WHERE ($1::uuid IS NULL OR vendor_id = $1) ORDER BY category, name_en', [vendor_id ?? null])).rows.map((p) => num(p, ['price', 'pack_size']));
  }));
  app.post('/supply-products', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = productBody.parse(req.body);
    if (!(await db.query('SELECT 1 FROM supply_vendors WHERE id = $1', [b.vendor_id])).rowCount) throw badRequest('invalid_vendor', 'Supplier not found');
    if ((await db.query('SELECT 1 FROM supply_products WHERE vendor_id = $1 AND sku = $2', [b.vendor_id, b.sku])).rowCount) throw conflict('sku_taken', 'This supplier already has this code');
    const row = (await db.query(
      `INSERT INTO supply_products (vendor_id, sku, name_ar, name_en, category, unit, pack_size, pack_ar, pack_en, price, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [b.vendor_id, b.sku, b.name_ar, b.name_en, b.category, b.unit, b.pack_size, b.pack_ar, b.pack_en, b.price, b.active])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'supplies.product_create', entity: 'supply_product', entityId: row.id, after: b });
    reply.status(201);
    return num(row, ['price', 'pack_size']);
  }));
  app.put('/supply-products/:id', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = productBody.parse(req.body);
    const row = (await db.query(
      `UPDATE supply_products SET vendor_id=$2, sku=$3, name_ar=$4, name_en=$5, category=$6, unit=$7, pack_size=$8, pack_ar=$9, pack_en=$10, price=$11, active=$12 WHERE id = $1 RETURNING *`,
      [id, b.vendor_id, b.sku, b.name_ar, b.name_en, b.category, b.unit, b.pack_size, b.pack_ar, b.pack_en, b.price, b.active])).rows[0];
    if (!row) throw notFound('Product not found');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'supplies.product_update', entity: 'supply_product', entityId: id, after: b });
    return num(row, ['price', 'pack_size']);
  }));

  // FR-SUP-02: every clinic's orders, for HOLOOL logistics.
  app.get('/supply-orders', platform({}, async (db, _ctx, req) => {
    const q = z.object({ status: z.enum(['open', 'approved', 'confirmed', 'shipped', 'delivered', 'received', 'cancelled', 'all']).default('open') }).parse(req.query);
    const st = q.status === 'open' ? ['approved', 'confirmed', 'shipped', 'delivered'] : q.status === 'all' ? null : [q.status];
    const rows = (await db.query(
      `SELECT o.id, o.number, o.status, o.source, o.currency, o.subtotal, o.delivery_fee, o.credit_used, o.total, o.approved_at, o.expected_on,
              o.carrier, o.tracking_ref, o.shipped_at, o.delivered_at, o.received_at, t.name AS clinic, t.id AS tenant_id, b.name AS branch_name, b.city AS branch_city,
              v.name_ar AS vendor_ar, v.name_en AS vendor_en, (SELECT count(*) FROM purchase_order_lines l WHERE l.po_id = o.id)::int AS lines
         FROM purchase_orders o JOIN tenants t ON t.id = o.tenant_id JOIN supply_vendors v ON v.id = o.vendor_id LEFT JOIN branches b ON b.id = o.branch_id
        WHERE o.status <> 'draft' AND ($1::text[] IS NULL OR o.status = ANY($1))
        ORDER BY o.approved_at DESC NULLS LAST LIMIT 500`, [st])).rows;
    return rows.map((r) => num(r, PO_NUM));
  }));
  app.get('/supply-orders/:id', platform({}, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    const o = (await db.query("SELECT id FROM purchase_orders WHERE id = $1 AND status <> 'draft'", [id])).rows[0];
    if (!o) throw notFound('Order not found');
    return view(db, id);
  }));
  // FR-MKT-03: logistics moves the order along; the clinic's receipt is what adds the stock.
  const NEXT: Record<string, string[]> = { approved: ['confirmed', 'shipped'], confirmed: ['shipped'], shipped: ['delivered'] };
  app.post('/supply-orders/:id/status', platform({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ status: z.enum(['confirmed', 'shipped', 'delivered']), carrier: z.string().trim().max(60).optional(), tracking_ref: z.string().trim().max(80).optional(), expected_on: z.string().date().optional() }).parse(req.body);
    const o = (await db.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!o) throw notFound('Order not found');
    if (!(NEXT[o.status] ?? []).includes(b.status)) throw conflict('bad_transition', `Cannot go from ${o.status} to ${b.status}`);
    const col = { confirmed: 'confirmed_at', shipped: 'shipped_at', delivered: 'delivered_at' }[b.status];
    await db.query(
      `UPDATE purchase_orders SET status = $2, ${col} = now(), carrier = coalesce($3, carrier), tracking_ref = coalesce($4, tracking_ref), expected_on = coalesce($5, expected_on) WHERE id = $1`,
      [id, b.status, b.carrier ?? null, b.tracking_ref ?? null, b.expected_on ?? null]);
    await event(db, o.tenant_id, id, b.status, { kind: 'admin', id: ctx.userId }, { carrier: b.carrier, tracking_ref: b.tracking_ref, expected_on: b.expected_on });
    await audit(db, { tenantId: o.tenant_id, actorKind: 'platform', actorId: ctx.userId, action: `supplies.${b.status}`, entity: 'purchase_order', entityId: id, after: b });
    return view(db, id);
  }));
}
