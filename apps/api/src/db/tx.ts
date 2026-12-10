import type { Db } from './pool.js';
import { pool } from './pool.js';

/**
 * Every database access goes through one of these helpers. They open a transaction
 * and set the row-level-security context for it (see migrations/001_core.sql), so a
 * query that forgets its tenant filter still cannot read another tenant's rows.
 */
async function run<T>(settings: Record<string, string>, fn: (db: Db) => Promise<T>): Promise<T> {
  const db: Db = await pool.connect();
  const after: (() => void)[] = [];
  db.afterCommit = (f) => { after.push(f); };
  try {
    await db.query('BEGIN');
    for (const [k, v] of Object.entries(settings)) {
      await db.query('SELECT set_config($1, $2, true)', [k, v]);
    }
    const result = await fn(db);
    await db.query('COMMIT');
    delete db.afterCommit;
    for (const f of after) { try { f(); } catch { /* background work logs its own errors */ } }
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    delete db.afterCommit;
    db.release();
  }
}

/** Work inside one tenant. */
export const withTenant = <T>(tenantId: string, fn: (db: Db) => Promise<T>) =>
  run({ 'app.tenant_id': tenantId, 'app.platform': 'off' }, fn);

/** Platform-level work: package builder, tenant list, sign-up provisioning, login lookup. */
export const withPlatform = <T>(fn: (db: Db) => Promise<T>) =>
  run({ 'app.tenant_id': '', 'app.platform': 'on' }, fn);

/** Public data only (catalog, published packages). No tenant rows are visible. */
export const withPublic = <T>(fn: (db: Db) => Promise<T>) =>
  run({ 'app.tenant_id': '', 'app.platform': 'off' }, fn);
