/** Inventory & warehouse — OPS-INV (FR-INV-01..03). Stock per branch and in the central warehouse. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import type { Db } from '../db/pool.js';
import { count, onHand, receive, take, type Place } from '../services/inventory.js';

const M = 'OPS-INV';
const EXPIRY_DAYS = 30;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** 'central' or a branch id the user can work in. */
const placeSchema = z.union([z.literal('central'), z.string().uuid()]);
async function place(db: Db, ctx: ClinicCtx, p: string): Promise<Place> {
  if (p === 'central') return null;
  const ok = (await db.query('SELECT 1 FROM branches WHERE id = $1', [p])).rowCount;
  if (!ok) throw badRequest('invalid_branch', 'Branch not found');
  if (!ctx.isOwner && !ctx.visibleBranchIds.includes(p)) throw forbidden('no_branch_access', 'You have no role in this branch');
  return p;
}
async function item(db: Db, id: string) {
  const it = (await db.query('SELECT * FROM inventory_items WHERE id = $1', [id])).rows[0];
  if (!it) throw notFound('Item not found');
  return it;
}

const itemBody = z.object({
  sku: z.string().trim().min(1).max(40), name_ar: z.string().trim().min(1).max(120), name_en: z.string().trim().min(1).max(120),
  unit: z.string().trim().min(1).max(20).default('pcs'), reorder_level: z.number().min(0).default(0),
});

export async function inventoryRoutes(app: FastifyInstance) {
  // Items with stock here (the current branch), in the central warehouse, value, next expiry and alerts.
  app.get('/inventory/items', clinic({ module: M }, async (db, ctx) => {
    const rows = (await db.query(
      `SELECT i.*,
              (SELECT coalesce(sum(qty), 0) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id = $1)
                + (SELECT coalesce(sum(qty), 0) FROM stock_movements m WHERE m.item_id = i.id AND m.branch_id = $1 AND m.batch_id IS NULL) AS here,
              (SELECT coalesce(sum(qty), 0) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id IS NULL)
                + (SELECT coalesce(sum(qty), 0) FROM stock_movements m WHERE m.item_id = i.id AND m.branch_id IS NULL AND m.batch_id IS NULL) AS central,
              (SELECT coalesce(sum(qty * unit_cost), 0) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id = $1) AS value_here,
              (SELECT min(expires_on) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id = $1 AND b.qty > 0) AS next_expiry,
              (SELECT coalesce(sum(qty), 0) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id = $1 AND b.qty > 0
                  AND b.expires_on < current_date + $2::int) AS expiring_qty
         FROM inventory_items i WHERE i.is_active ORDER BY i.name_en`, [ctx.branchId, EXPIRY_DAYS])).rows;
    return rows.map((r) => {
      const here = r2(Number(r.here));
      return {
        id: r.id, sku: r.sku, name_ar: r.name_ar, name_en: r.name_en, unit: r.unit, reorder_level: Number(r.reorder_level),
        here, central: r2(Number(r.central)), value_here: r2(Number(r.value_here)), next_expiry: r.next_expiry, expiring_qty: r2(Number(r.expiring_qty)),
        low: here <= Number(r.reorder_level), short: here < 0,
        supply_product_id: r.supply_product_id, auto_reorder: r.auto_reorder, reorder_packs: r.reorder_packs == null ? null : Number(r.reorder_packs),
      };
    });
  }));

  app.post('/inventory/items', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = itemBody.parse(req.body);
    const dup = (await db.query('SELECT 1 FROM inventory_items WHERE sku = $1', [b.sku])).rowCount;
    if (dup) throw conflict('sku_taken', 'An item with this code already exists');
    const row = (await db.query(
      `INSERT INTO inventory_items (tenant_id, sku, name_ar, name_en, unit, reorder_level) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [ctx.tenantId, b.sku, b.name_ar, b.name_en, b.unit, b.reorder_level])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.item_create', entity: 'inventory_item', entityId: row.id, after: row });
    reply.status(201);
    return row;
  }));

  app.put('/inventory/items/:id', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const before = await item(db, id);
    const b = itemBody.partial().extend({ is_active: z.boolean().optional() }).parse(req.body);
    const row = (await db.query(
      `UPDATE inventory_items SET sku = coalesce($2, sku), name_ar = coalesce($3, name_ar), name_en = coalesce($4, name_en), unit = coalesce($5, unit),
              reorder_level = coalesce($6, reorder_level), is_active = coalesce($7, is_active) WHERE id = $1 RETURNING *`,
      [id, b.sku ?? null, b.name_ar ?? null, b.name_en ?? null, b.unit ?? null, b.reorder_level ?? null, b.is_active ?? null])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.item_update', entity: 'inventory_item', entityId: id, before, after: row });
    return row;
  }));

  // Batches of one item at a place, with expiry.
  app.get('/inventory/items/:id/batches', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await item(db, id);
    const q = z.object({ place: placeSchema.default(ctx.branchId) }).parse(req.query);
    const p = await place(db, ctx, q.place);
    return {
      on_hand: await onHand(db, id, p),
      batches: (await db.query(
        `SELECT id, batch_no, expires_on, unit_cost, qty, received_at FROM stock_batches
          WHERE item_id = $1 AND branch_id IS NOT DISTINCT FROM $2 AND qty > 0 ORDER BY expires_on NULLS LAST, received_at`, [id, p])).rows
        .map((b) => ({ ...b, qty: Number(b.qty), unit_cost: Number(b.unit_cost) })),
    };
  }));

  app.get('/inventory/items/:id/movements', clinic({ module: M }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    await item(db, id);
    return (await db.query(
      `SELECT m.id, m.kind, m.qty, m.unit_cost, m.ref_type, m.ref_id, m.note, m.created_at, m.branch_id, br.name AS place_name,
              b.batch_no, u.name AS by_name, c.description AS charge_description, c.tooth AS charge_tooth
         FROM stock_movements m LEFT JOIN branches br ON br.id = m.branch_id LEFT JOIN stock_batches b ON b.id = m.batch_id
         LEFT JOIN users u ON u.id = m.created_by LEFT JOIN charges c ON m.ref_type = 'charge' AND c.id = m.ref_id
        WHERE m.item_id = $1 ORDER BY m.created_at DESC LIMIT 200`, [id])).rows.map((m) => ({ ...m, qty: Number(m.qty) }));
  }));

  // Goods received: a new batch with cost and expiry (FR-INV-01).
  app.post('/inventory/receive', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = z.object({
      item_id: z.string().uuid(), place: placeSchema.default(ctx.branchId), qty: z.number().positive(), unit_cost: z.number().min(0),
      batch_no: z.string().trim().max(60).optional(), expires_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), note: z.string().max(300).optional(),
    }).parse(req.body);
    await item(db, b.item_id);
    const p = await place(db, ctx, b.place);
    const batch = await receive(db, ctx, { itemId: b.item_id, place: p, qty: b.qty, unitCost: b.unit_cost, batchNo: b.batch_no, expiresOn: b.expires_on, note: b.note });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.receive', entity: 'inventory_item', entityId: b.item_id, after: batch });
    reply.status(201);
    return { batch, on_hand: await onHand(db, b.item_id, p) };
  }));

  // Transfer between branches or to/from the central warehouse; batches keep their cost and expiry (FR-INV-03).
  app.post('/inventory/transfers', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = z.object({ item_id: z.string().uuid(), from: placeSchema, to: placeSchema, qty: z.number().positive(), note: z.string().max(300).optional() })
      .refine((x) => x.from !== x.to, 'Pick two different places').parse(req.body);
    await item(db, b.item_id);
    const from = await place(db, ctx, b.from), to = await place(db, ctx, b.to);
    const ref = crypto.randomUUID();
    const out = await take(db, ctx, { itemId: b.item_id, place: from, qty: b.qty, kind: 'transfer_out', refType: 'transfer', refId: ref, note: b.note });
    for (const t of out) {
      await receive(db, ctx, { itemId: b.item_id, place: to, qty: t.qty, unitCost: t.unit_cost, batchNo: t.batch_no, expiresOn: t.expires_on, kind: 'transfer_in', refType: 'transfer', refId: ref, note: b.note });
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.transfer', entity: 'inventory_item', entityId: b.item_id, after: { from: b.from, to: b.to, qty: b.qty } });
    reply.status(201);
    return { from: await onHand(db, b.item_id, from), to: await onHand(db, b.item_id, to) };
  }));

  // Stock count: what is on the shelf replaces what the system expected (FR-INV-03).
  app.post('/inventory/counts', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = z.object({
      place: placeSchema.default(ctx.branchId),
      lines: z.array(z.object({ item_id: z.string().uuid(), counted: z.number().min(0) })).min(1).max(500),
      note: z.string().max(300).optional(),
    }).parse(req.body);
    const p = await place(db, ctx, b.place);
    const results = [];
    for (const l of b.lines) {
      await item(db, l.item_id);
      results.push({ item_id: l.item_id, ...(await count(db, ctx, l.item_id, p, l.counted, b.note)) });
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.count', entity: 'branch', entityId: p, after: results });
    reply.status(201);
    return results;
  }));

  // Write off an expired or damaged quantity.
  app.post('/inventory/write-offs', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = z.object({ item_id: z.string().uuid(), place: placeSchema.default(ctx.branchId), qty: z.number().positive(), note: z.string().trim().min(3).max(300) }).parse(req.body);
    await item(db, b.item_id);
    const p = await place(db, ctx, b.place);
    await take(db, ctx, { itemId: b.item_id, place: p, qty: b.qty, kind: 'adjust', refType: 'write_off', note: b.note });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.write_off', entity: 'inventory_item', entityId: b.item_id, after: b, reason: b.note });
    reply.status(201);
    return { on_hand: await onHand(db, b.item_id, p) };
  }));

  // Alerts for the current branch: at or under the reorder level, expiring within 30 days, expired (FR-INV-03).
  app.get('/inventory/alerts', clinic({ module: M }, async (db, ctx) => {
    const low = (await db.query(
      `SELECT i.id, i.sku, i.name_ar, i.name_en, i.unit, i.reorder_level, x.here FROM inventory_items i,
              LATERAL (SELECT (SELECT coalesce(sum(qty), 0) FROM stock_batches b WHERE b.item_id = i.id AND b.branch_id = $1)
                            + (SELECT coalesce(sum(qty), 0) FROM stock_movements m WHERE m.item_id = i.id AND m.branch_id = $1 AND m.batch_id IS NULL) AS here) x
        WHERE i.is_active AND x.here <= i.reorder_level ORDER BY i.name_en`, [ctx.branchId])).rows
      .map((r) => ({ ...r, reorder_level: Number(r.reorder_level), here: Number(r.here) }));
    const expiring = (await db.query(
      `SELECT b.id AS batch_id, i.id, i.sku, i.name_ar, i.name_en, i.unit, b.batch_no, b.expires_on, b.qty, (b.expires_on < current_date) AS expired
         FROM stock_batches b JOIN inventory_items i ON i.id = b.item_id
        WHERE b.branch_id = $1 AND b.qty > 0 AND b.expires_on < current_date + $2::int ORDER BY b.expires_on`, [ctx.branchId, EXPIRY_DAYS])).rows
      .map((r) => ({ ...r, qty: Number(r.qty) }));
    return { low, expiring };
  }));

  // Bill of materials per procedure (FR-INV-02).
  app.get('/procedures/:id/materials', clinic({ module: M }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    return (await db.query(
      `SELECT pm.item_id, pm.qty, i.sku, i.name_ar, i.name_en, i.unit FROM procedure_materials pm JOIN inventory_items i ON i.id = pm.item_id
        WHERE pm.procedure_id = $1 ORDER BY i.name_en`, [id])).rows.map((r) => ({ ...r, qty: Number(r.qty) }));
  }));

  app.put('/procedures/:id/materials', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const pr = (await db.query('SELECT id FROM procedures WHERE id = $1', [id])).rows[0];
    if (!pr) throw badRequest('invalid_procedure', 'Procedure not found');
    const { materials } = z.object({ materials: z.array(z.object({ item_id: z.string().uuid(), qty: z.number().positive() })).max(50) }).parse(req.body);
    const before = (await db.query('SELECT item_id, qty FROM procedure_materials WHERE procedure_id = $1', [id])).rows;
    await db.query('DELETE FROM procedure_materials WHERE procedure_id = $1', [id]);
    for (const m of materials) {
      await item(db, m.item_id);
      await db.query('INSERT INTO procedure_materials (tenant_id, procedure_id, item_id, qty) VALUES ($1,$2,$3,$4) ON CONFLICT (procedure_id, item_id) DO UPDATE SET qty = EXCLUDED.qty',
        [ctx.tenantId, id, m.item_id, m.qty]);
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inventory.bom', entity: 'procedure', entityId: id, before, after: materials });
    return { ok: true };
  }));
}
