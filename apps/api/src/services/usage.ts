import type { Db } from '../db/pool.js';
import { withinLimit, type LimitKey, type Limits } from '../domain/limits.js';
import { limitReached } from '../lib/errors.js';

export async function usage(db: Db, tenantId: string) {
  const r = (await db.query(`
    SELECT (SELECT count(*) FROM branches WHERE tenant_id = $1 AND is_active)::int AS branches,
           (SELECT count(*) FROM users WHERE tenant_id = $1 AND is_active)::int AS staff_users,
           (SELECT coalesce(sum(chairs), 0) FROM branches WHERE tenant_id = $1 AND is_active)::int AS chairs,
           (SELECT count(*) FROM patients WHERE tenant_id = $1 AND is_active AND NOT is_demo)::int AS active_patients,
           (SELECT count(*) FROM outbox WHERE tenant_id = $1 AND counted AND sent_at >= date_trunc('month', now()))::int AS messages,
           (SELECT coalesce(sum(minutes_charged), 0) FROM scribe_sessions WHERE tenant_id = $1 AND ended_at >= date_trunc('month', now()))::int AS ai_scribe_minutes,
           (SELECT count(*) FROM lab_cases WHERE partner_id = $1 AND assigned_at >= date_trunc('month', now()))::int AS active_cases_month,
           (SELECT count(*) FROM partner_links WHERE partner_tenant_id = $1 AND status = 'active')::int AS connected_clinics,
           round((SELECT coalesce(sum(bytes), 0) FROM images WHERE tenant_id = $1 AND deleted_at IS NULL) / 1e9, 6)::float AS storage_gb`, [tenantId])).rows[0];
  return r as Record<LimitKey, number>;
}

/** FR-SUB-04: block only the action that exceeds the limit, and offer the matching add-on. */
export async function assertWithinLimit(db: Db, tenantId: string, limits: Limits, key: LimitKey, adding = 1) {
  const current = (await usage(db, tenantId))[key] ?? 0;
  if (withinLimit(limits, key, current, adding)) return;
  const { rows } = await db.query(
    `SELECT id, code, name_ar, name_en, limit_amount, prices FROM addons WHERE is_active AND limit_key = $1 AND audience = (SELECT kind FROM tenants WHERE id = $2)`,
    [key, tenantId]);
  throw limitReached(key, rows);
}
