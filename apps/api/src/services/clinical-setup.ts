import type { Db } from '../db/pool.js';
import { CONSENT_TEMPLATES, CURRENCY_FACTOR, PROCEDURES } from '../domain/clinical-data.js';

/** Starter procedures, price list and consent templates for a new clinic. */
export async function setupClinic(db: Db, tenantId: string, branchIds: string[], currency: string) {
  const factor = CURRENCY_FACTOR[currency] ?? 1;
  for (const p of PROCEDURES) {
    const id = (await db.query(
      `INSERT INTO procedures (tenant_id, code, name_ar, name_en, category, chart_condition, per_surface, default_minutes, online_bookable, recall_months)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [tenantId, p.code, p.ar, p.en, p.category, p.chart ?? null, !!p.perSurface, p.minutes, !!p.online, p.recall ?? null])).rows[0].id;
    for (const b of branchIds) {
      await db.query('INSERT INTO price_list (tenant_id, branch_id, procedure_id, price) VALUES ($1,$2,$3,$4)',
        [tenantId, b, id, Math.round(p.egp * factor)]);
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
