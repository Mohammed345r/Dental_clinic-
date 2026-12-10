import type { Db } from '../db/pool.js';
import { CONSENT_TEMPLATES, CURRENCY_FACTOR, PROCEDURES, STARTER_BOM, STARTER_ITEMS } from '../domain/clinical-data.js';

/** Starter procedures, price list and consent templates for a new clinic. */
export async function setupClinic(db: Db, tenantId: string, branchIds: string[], currency: string) {
  const factor = CURRENCY_FACTOR[currency] ?? 1;
  const procIds: Record<string, string> = {};
  for (const p of PROCEDURES) {
    const id = procIds[p.code] = (await db.query(
      `INSERT INTO procedures (tenant_id, code, name_ar, name_en, category, chart_condition, per_surface, default_minutes, online_bookable, recall_months)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [tenantId, p.code, p.ar, p.en, p.category, p.chart ?? null, !!p.perSurface, p.minutes, !!p.online, p.recall ?? null])).rows[0].id;
    for (const b of branchIds) {
      await db.query('INSERT INTO price_list (tenant_id, branch_id, procedure_id, price) VALUES ($1,$2,$3,$4)',
        [tenantId, b, id, Math.round(p.egp * factor)]);
    }
  }
  // Starter supplies (no stock yet) and their use per procedure; the clinic edits both.
  const itemIds: Record<string, string> = {};
  for (const i of STARTER_ITEMS) {
    itemIds[i.sku] = (await db.query(
      'INSERT INTO inventory_items (tenant_id, sku, name_ar, name_en, unit, reorder_level) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [tenantId, i.sku, i.ar, i.en, i.unit, i.reorder])).rows[0].id;
  }
  for (const [code, lines] of Object.entries(STARTER_BOM)) {
    for (const [sku, qty] of lines) {
      await db.query('INSERT INTO procedure_materials (tenant_id, procedure_id, item_id, qty) VALUES ($1,$2,$3,$4)', [tenantId, procIds[code], itemIds[sku], qty]);
    }
  }
  for (const c of CONSENT_TEMPLATES) {
    await db.query(
      `INSERT INTO consent_templates (tenant_id, procedure_category, title_ar, title_en, body_ar, body_en) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenantId, c.category, c.title_ar, c.title_en, c.body_ar, c.body_en]);
  }
}

/** A new branch starts with the price list of the tenant's first branch. */
export async function copyPriceList(db: Db, tenantId: string, newBranchId: string) {
  await db.query(
    `INSERT INTO price_list (tenant_id, branch_id, procedure_id, price)
     SELECT tenant_id, $2, procedure_id, price FROM price_list
      WHERE branch_id = (SELECT id FROM branches WHERE tenant_id = $1 AND id <> $2 ORDER BY created_at LIMIT 1)`,
    [tenantId, newBranchId]);
}
