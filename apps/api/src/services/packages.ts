import type { Db } from '../db/pool.js';

/** A package version with its modules, as shown on the website and in the builder. */
export async function packageView(db: Db, where: string, params: unknown[]) {
  const { rows } = await db.query(`
    SELECT p.id, p.slug, p.audience, p.visibility, p.display_order, p.recommended, p.is_archived,
           pv.id AS version_id, pv.version, pv.name_ar, pv.name_en, pv.tagline_ar, pv.tagline_en,
           pv.target_segment, pv.trial_days, pv.limits, pv.prices, pv.yearly_discount_pct,
           coalesce(array_agg(pvm.module_code ORDER BY pvm.module_code) FILTER (WHERE pvm.module_code IS NOT NULL), '{}') AS modules
      FROM packages p
      JOIN package_versions pv ON pv.id = p.current_version_id
      LEFT JOIN package_version_modules pvm ON pvm.package_version_id = pv.id
     WHERE ${where}
     GROUP BY p.id, pv.id
     ORDER BY p.display_order, pv.name_en`, params);
  return rows.map((r) => ({ ...r, yearly_discount_pct: Number(r.yearly_discount_pct) }));
}
