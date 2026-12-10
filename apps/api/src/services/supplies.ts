/**
 * Supplies marketplace, OPS-MKT (FR-MKT-01..04) with the GTM-SUPPLY bundle (FR-SUP-01/02).
 * Orders go draft → approved → confirmed → shipped → delivered → received; receiving adds the stock.
 * Low stock on an item tied to a catalog product opens a draft order on its own (FR-MKT-02); items set to
 * auto-reorder are approved as well while the month's budget allows (FR-MKT-04).
 */
import type { Db } from '../db/pool.js';
import { badRequest, conflict } from '../lib/errors.js';
import { nextNumber } from './numbering.js';
import { tenantEntitlements } from './access.js';
import { receive, type Place } from './inventory.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
export const OPEN = ['draft', 'approved', 'confirmed', 'shipped', 'delivered'];
type Actor = { kind: 'user' | 'admin' | 'system'; id: string | null };

export async function event(db: Db, tenantId: string, poId: string, kind: string, actor: Actor, detail: Record<string, unknown> = {}) {
  await db.query('INSERT INTO purchase_order_events (tenant_id, po_id, kind, actor_kind, actor_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
    [tenantId, poId, kind, actor.kind, actor.id, JSON.stringify(detail)]);
}

export async function tenantCurrency(db: Db, tenantId: string): Promise<string> {
  return (await db.query('SELECT currency FROM subscriptions WHERE tenant_id = $1', [tenantId])).rows[0]?.currency ?? 'EGP';
}

const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(); };

/** This month: budget, what approved orders cost, the bundle's supplies credit and what is left of it. */
export async function spend(db: Db, tenantId: string) {
  const ent = await tenantEntitlements(db, tenantId);
  const s = (await db.query('SELECT monthly_budget FROM supply_settings WHERE tenant_id = $1', [tenantId])).rows[0];
  const m = (await db.query(
    `SELECT coalesce(sum(total), 0) AS spent, coalesce(sum(credit_used), 0) AS credit_used FROM purchase_orders
      WHERE tenant_id = $1 AND approved_at >= $2 AND status <> 'cancelled'`, [tenantId, monthStart()])).rows[0];
  const credit = Number(ent.limits.supplies_credit ?? 0) || 0;
  const budget = s?.monthly_budget == null ? null : Number(s.monthly_budget);
  const spent = Number(m.spent), creditUsed = Number(m.credit_used);
  return {
    currency: await tenantCurrency(db, tenantId),
    budget, spent: r2(spent), left: budget == null ? null : r2(Math.max(0, budget - spent)),
    credit, credit_used: r2(creditUsed), credit_left: r2(Math.max(0, credit - creditUsed)),
    free_delivery: ent.modules.has('GTM-SUPPLY'),
  };
}

/** Recompute an order's money: lines, delivery (free with the bundle), and credit as it would apply now. */
export async function price(db: Db, tenantId: string, poId: string) {
  const po = (await db.query('SELECT p.*, v.delivery_fee AS v_fee FROM purchase_orders p JOIN supply_vendors v ON v.id = p.vendor_id WHERE p.id = $1', [poId])).rows[0];
  const sub = Number((await db.query('SELECT coalesce(sum(packs * unit_price), 0) AS s FROM purchase_order_lines WHERE po_id = $1', [poId])).rows[0].s);
  const sp = await spend(db, tenantId);
  const fee = sp.free_delivery ? 0 : Number(po.v_fee);
  const credit = Math.min(sp.credit_left, sub + fee);
  const total = r2(sub + fee - credit);
  const over = sp.budget != null && sp.spent + total > sp.budget;
  await db.query('UPDATE purchase_orders SET subtotal = $2, delivery_fee = $3, credit_used = $4, total = $5, over_budget = $6 WHERE id = $1',
    [poId, r2(sub), fee, r2(credit), total, over]);
  return { subtotal: r2(sub), delivery_fee: fee, credit_used: r2(credit), total, over_budget: over };
}

/** Approve (FR-MKT-02: one tap). The money is fixed here: credit is used up and the budget counts it. */
export async function approve(db: Db, tenantId: string, poId: string, actor: Actor, opts: { allowOverBudget: boolean }) {
  const po = (await db.query('SELECT p.*, v.min_order, v.active AS v_active FROM purchase_orders p JOIN supply_vendors v ON v.id = p.vendor_id WHERE p.id = $1 FOR UPDATE OF p', [poId])).rows[0];
  if (po.status !== 'draft') throw conflict('not_draft', 'Only a draft order can be approved');
  if (!po.v_active) throw conflict('vendor_inactive', 'This supplier is not taking orders');
  const lines = Number((await db.query('SELECT count(*) AS n FROM purchase_order_lines WHERE po_id = $1', [poId])).rows[0].n);
  if (!lines) throw badRequest('empty_order', 'Add at least one item');
  const m = await price(db, tenantId, poId);
  if (m.subtotal < Number(po.min_order)) throw badRequest('below_minimum', 'Below the supplier minimum order', { min_order: Number(po.min_order) });
  if (m.over_budget && !opts.allowOverBudget) throw conflict('over_budget', 'This order goes over the monthly supplies budget; the owner can approve it');
  await db.query(`UPDATE purchase_orders SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1`, [poId, actor.kind === 'user' ? actor.id : null]);
  await event(db, tenantId, poId, 'approved', actor, { total: m.total, credit_used: m.credit_used, over_budget: m.over_budget });
  return m;
}

/** Packs to order for a low item: the set reorder quantity, else enough to reach twice the reorder level. */
function packsFor(it: { reorder_packs: string | null; reorder_level: string; here: string; pack_size: string }) {
  if (it.reorder_packs != null) return Number(it.reorder_packs);
  const need = Math.max(Number(it.reorder_level) * 2 - Number(it.here), 1);
  return Math.max(1, Math.ceil(need / Number(it.pack_size)));
}

/**
 * FR-MKT-02/04: for each branch, items at or under their reorder level that are tied to a catalog product and not
 * already on an open order get a draft order per supplier. Auto-reorder items go on their own order and are
 * approved while the month's budget allows; otherwise they wait as a draft marked over budget.
 */
export async function sweep(db: Db, tenantId: string): Promise<{ drafts: number; approved: number }> {
  const ent = await tenantEntitlements(db, tenantId);
  if (!ent.modules.has('OPS-MKT') || ent.access !== 'full') return { drafts: 0, approved: 0 };
  const currency = await tenantCurrency(db, tenantId);
  const low = (await db.query(
    `SELECT i.id, i.reorder_level, i.reorder_packs, i.auto_reorder, b.id AS branch_id, p.id AS product_id, p.vendor_id, p.price, p.pack_size, x.here
       FROM inventory_items i
       JOIN supply_products p ON p.id = i.supply_product_id AND p.active
       JOIN supply_vendors v ON v.id = p.vendor_id AND v.active AND v.currency = $2
       JOIN branches b ON b.tenant_id = i.tenant_id
       CROSS JOIN LATERAL (SELECT (SELECT coalesce(sum(qty), 0) FROM stock_batches s WHERE s.item_id = i.id AND s.branch_id = b.id)
                                + (SELECT coalesce(sum(qty), 0) FROM stock_movements m WHERE m.item_id = i.id AND m.branch_id = b.id AND m.batch_id IS NULL) AS here) x
      WHERE i.tenant_id = $1 AND i.is_active AND i.reorder_level > 0 AND x.here <= i.reorder_level
        AND NOT EXISTS (SELECT 1 FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.po_id
                         WHERE l.item_id = i.id AND o.branch_id IS NOT DISTINCT FROM b.id AND o.status = ANY($3))
      ORDER BY b.id, p.vendor_id`, [tenantId, currency, OPEN])).rows;
  const groups = new Map<string, typeof low>();
  for (const r of low) {
    const k = `${r.branch_id}|${r.vendor_id}|${r.auto_reorder ? 'auto' : 'alert'}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  let drafts = 0, approved = 0;
  for (const [k, rows] of groups) {
    const [branchId, vendorId, source] = k.split('|');
    const number = await nextNumber(db, tenantId, 'po');
    const po = (await db.query(
      `INSERT INTO purchase_orders (tenant_id, number, vendor_id, branch_id, source, currency) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [tenantId, number, vendorId, branchId, source, currency])).rows[0];
    for (const r of rows) {
      await db.query('INSERT INTO purchase_order_lines (tenant_id, po_id, product_id, item_id, packs, unit_price) VALUES ($1,$2,$3,$4,$5,$6)',
        [tenantId, po.id, r.product_id, r.id, packsFor(r), r.price]);
    }
    await event(db, tenantId, po.id, 'created', { kind: 'system', id: null }, { source, items: rows.length });
    const m = await price(db, tenantId, po.id);
    drafts++;
    if (source === 'auto' && !m.over_budget) {
      try { await approve(db, tenantId, po.id, { kind: 'system', id: null }, { allowOverBudget: false }); approved++; } catch { /* stays a draft: below minimum or the like */ }
    }
  }
  return { drafts, approved };
}

/** Every tenant with stock tied to the catalog; the worker calls this on a timer. */
export async function sweepAll(db: Db) {
  const ts = (await db.query('SELECT DISTINCT tenant_id FROM inventory_items WHERE supply_product_id IS NOT NULL')).rows;
  let drafts = 0, approved = 0;
  for (const t of ts) { const r = await sweep(db, t.tenant_id); drafts += r.drafts; approved += r.approved; }
  return { drafts, approved };
}

/** FR-MKT-03: receipt adds the stock, in stock units at the pack price, to the place the order was for. */
export async function receiveOrder(db: Db, tenantId: string, poId: string, userId: string,
  given: { line_id: string; packs?: number; batch_no?: string | null; expires_on?: string | null }[]) {
  const po = (await db.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [poId])).rows[0];
  if (!['approved', 'confirmed', 'shipped', 'delivered'].includes(po.status)) throw conflict('not_receivable', 'This order cannot be received now');
  const lines = (await db.query(
    `SELECT l.*, p.sku, p.name_ar, p.name_en, p.unit, p.pack_size FROM purchase_order_lines l JOIN supply_products p ON p.id = l.product_id WHERE l.po_id = $1`, [poId])).rows;
  const by = new Map(given.map((g) => [g.line_id, g]));
  for (const id of by.keys()) if (!lines.some((l) => l.id === id)) throw badRequest('invalid_line', 'Line not on this order');
  const place: Place = po.branch_id;
  const out = [];
  for (const l of lines) {
    const g = by.get(l.id);
    const packs = g?.packs ?? Number(l.packs);
    let itemId = l.item_id as string | null;
    if (!itemId) {
      // A product bought for the first time becomes a stock item tied to it.
      const ex = (await db.query('SELECT id FROM inventory_items WHERE supply_product_id = $1 OR sku = $2 ORDER BY (supply_product_id = $1) DESC NULLS LAST LIMIT 1', [l.product_id, l.sku])).rows[0];
      itemId = ex?.id ?? (await db.query(
        'INSERT INTO inventory_items (tenant_id, sku, name_ar, name_en, unit, supply_product_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [tenantId, l.sku, l.name_ar, l.name_en, l.unit, l.product_id])).rows[0].id;
      await db.query('UPDATE inventory_items SET supply_product_id = coalesce(supply_product_id, $2) WHERE id = $1', [itemId, l.product_id]);
      await db.query('UPDATE purchase_order_lines SET item_id = $2 WHERE id = $1', [l.id, itemId]);
    }
    if (packs > 0) {
      const units = r2(packs * Number(l.pack_size));
      await receive(db, { tenantId, userId }, { itemId: itemId!, place, qty: units, unitCost: r2(Number(l.unit_price) / Number(l.pack_size)),
        batchNo: g?.batch_no ?? null, expiresOn: g?.expires_on ?? null, refType: 'purchase_order', refId: poId, note: po.number });
      out.push({ item_id: itemId, units });
    }
    await db.query('UPDATE purchase_order_lines SET received_packs = $2, batch_no = $3, expires_on = $4 WHERE id = $1', [l.id, packs, g?.batch_no ?? null, g?.expires_on ?? null]);
  }
  await db.query(`UPDATE purchase_orders SET status = 'received', received_at = now(), received_by = $2, delivered_at = coalesce(delivered_at, now()) WHERE id = $1`, [poId, userId]);
  await event(db, tenantId, poId, 'received', { kind: 'user', id: userId }, { lines: out.length });
  return out;
}
