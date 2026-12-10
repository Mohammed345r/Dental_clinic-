/**
 * Inventory, OPS-INV (FR-INV-01..03, FR-ODO-05). Stock lives in batches, per branch or in the central
 * warehouse (branch NULL). Use goes first-expiry-first-out. A use with nothing left is still recorded,
 * without a batch, as a shortage that the next count settles: clinical work is never blocked by stock.
 */
import type { Db } from '../db/pool.js';
import { badRequest } from '../lib/errors.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
export type Place = string | null; // branch id, or null for the central warehouse

interface Actor { tenantId: string; userId: string | null }

/** Units on hand at a place: batches, less any unsettled shortage. */
export async function onHand(db: Db, itemId: string, place: Place) {
  const r = (await db.query(
    `SELECT (SELECT coalesce(sum(qty), 0) FROM stock_batches WHERE item_id = $1 AND branch_id IS NOT DISTINCT FROM $2) AS batches,
            (SELECT coalesce(-sum(qty), 0) FROM stock_movements WHERE item_id = $1 AND branch_id IS NOT DISTINCT FROM $2 AND batch_id IS NULL) AS shortage`,
    [itemId, place])).rows[0];
  return { batches: r2(Number(r.batches)), shortage: r2(Number(r.shortage)), qty: r2(Number(r.batches) - Number(r.shortage)) };
}

export async function receive(db: Db, a: Actor, x: { itemId: string; place: Place; qty: number; unitCost: number; batchNo?: string | null; expiresOn?: string | null; kind?: 'receive' | 'transfer_in' | 'count'; refType?: string; refId?: string; note?: string }) {
  const batch = (await db.query(
    `INSERT INTO stock_batches (tenant_id, item_id, branch_id, batch_no, expires_on, unit_cost, qty) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [a.tenantId, x.itemId, x.place, x.batchNo ?? null, x.expiresOn ?? null, x.unitCost, x.qty])).rows[0];
  await db.query(
    `INSERT INTO stock_movements (tenant_id, item_id, batch_id, branch_id, kind, qty, unit_cost, ref_type, ref_id, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [a.tenantId, x.itemId, batch.id, x.place, x.kind ?? 'receive', x.qty, x.unitCost, x.refType ?? null, x.refId ?? null, x.note ?? null, a.userId]);
  return batch;
}

/**
 * Take `qty` out of a place, first expiry first (expired batches last: they should be written off, not used).
 * With `allowShort`, what is missing is recorded as a shortage; otherwise it is an error.
 */
export async function take(db: Db, a: Actor, x: { itemId: string; place: Place; qty: number; kind: 'use' | 'transfer_out' | 'count' | 'adjust'; refType?: string; refId?: string; note?: string; allowShort?: boolean }) {
  const batches = (await db.query(
    `SELECT id, qty, unit_cost, batch_no, expires_on FROM stock_batches
      WHERE item_id = $1 AND branch_id IS NOT DISTINCT FROM $2 AND qty > 0
      ORDER BY (expires_on IS NOT NULL AND expires_on < current_date), expires_on NULLS LAST, received_at
      FOR UPDATE`, [x.itemId, x.place])).rows;
  let left = x.qty;
  const taken: { batch_id: string | null; qty: number; unit_cost: number; batch_no: string | null; expires_on: string | null }[] = [];
  for (const b of batches) {
    if (left <= 0) break;
    const q = r2(Math.min(left, Number(b.qty)));
    await db.query('UPDATE stock_batches SET qty = qty - $2 WHERE id = $1', [b.id, q]);
    await db.query(
      `INSERT INTO stock_movements (tenant_id, item_id, batch_id, branch_id, kind, qty, unit_cost, ref_type, ref_id, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [a.tenantId, x.itemId, b.id, x.place, x.kind, -q, b.unit_cost, x.refType ?? null, x.refId ?? null, x.note ?? null, a.userId]);
    taken.push({ batch_id: b.id, qty: q, unit_cost: Number(b.unit_cost), batch_no: b.batch_no, expires_on: b.expires_on });
    left = r2(left - q);
  }
  if (left > 0) {
    if (!x.allowShort) throw badRequest('not_enough_stock', `Only ${r2(x.qty - left)} on hand`, { on_hand: r2(x.qty - left) });
    await db.query(
      `INSERT INTO stock_movements (tenant_id, item_id, batch_id, branch_id, kind, qty, ref_type, ref_id, note, created_by)
       VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9)`,
      [a.tenantId, x.itemId, x.place, x.kind, -left, x.refType ?? null, x.refId ?? null, x.note ?? 'shortage', a.userId]);
    taken.push({ batch_id: null, qty: left, unit_cost: 0, batch_no: null, expires_on: null });
  }
  return taken;
}

/** FR-ODO-05 / FR-INV-02: completing a procedure deducts its bill of materials from the branch. */
export async function deductMaterials(db: Db, a: Actor & { branchId: string }, procedureId: string, chargeId: string) {
  const bom = (await db.query(
    `SELECT pm.item_id, pm.qty FROM procedure_materials pm JOIN inventory_items i ON i.id = pm.item_id WHERE pm.procedure_id = $1 AND i.is_active`, [procedureId])).rows;
  const used: { item_id: string; qty: number; cost: number; short: number }[] = [];
  for (const m of bom) {
    const t = await take(db, a, { itemId: m.item_id, place: a.branchId, qty: Number(m.qty), kind: 'use', refType: 'charge', refId: chargeId, allowShort: true });
    used.push({ item_id: m.item_id, qty: Number(m.qty), cost: r2(t.reduce((s, x) => s + x.qty * x.unit_cost, 0)), short: r2(t.filter((x) => !x.batch_id).reduce((s, x) => s + x.qty, 0)) });
  }
  return used;
}

/** Stock count: record the counted quantity; the difference is booked as a count movement. */
export async function count(db: Db, a: Actor, itemId: string, place: Place, counted: number, note?: string) {
  const h = await onHand(db, itemId, place);
  // Settle any shortage first: the count replaces what the system thought was missing.
  if (h.shortage > 0) {
    await db.query(
      `INSERT INTO stock_movements (tenant_id, item_id, batch_id, branch_id, kind, qty, ref_type, note, created_by) VALUES ($1,$2,NULL,$3,'count',$4,'count',$5,$6)`,
      [a.tenantId, itemId, place, h.shortage, 'shortage settled by count', a.userId]);
  }
  const diff = r2(counted - h.batches);
  if (diff < 0) await take(db, a, { itemId, place, qty: -diff, kind: 'count', refType: 'count', note });
  if (diff > 0) {
    const cost = Number((await db.query('SELECT unit_cost FROM stock_batches WHERE item_id = $1 ORDER BY received_at DESC LIMIT 1', [itemId])).rows[0]?.unit_cost ?? 0);
    await receive(db, a, { itemId, place, qty: diff, unitCost: cost, kind: 'count', refType: 'count', note });
  }
  return { before: h.qty, counted, difference: r2(counted - h.qty) };
}
