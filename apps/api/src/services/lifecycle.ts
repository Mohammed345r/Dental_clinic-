import type { Db } from '../db/pool.js';
import { advance } from '../domain/lifecycle.js';
import { audit } from '../lib/audit.js';

/** Moves every subscription along the 3.4 lifecycle. Idempotent; safe to run every few minutes. */
export async function runLifecycle(db: Db, now: Date) {
  const { rows } = await db.query(
    `SELECT tenant_id, state, trial_ends_at, current_period_end, past_due_since, grace_days
       FROM subscriptions WHERE state IN ('trial', 'active', 'past_due') FOR UPDATE`);
  const changes: { tenant_id: string; from: string; to: string }[] = [];
  for (const s of rows) {
    // Apply at most a couple of steps per run (trial → past_due → suspended can both be due).
    let cur = { ...s };
    for (let i = 0; i < 3; i++) {
      const next = advance(cur, now);
      if (!next) break;
      cur = { ...cur, ...next };
    }
    if (cur.state === s.state) continue;
    await db.query(
      'UPDATE subscriptions SET state = $2, past_due_since = $3, updated_at = now() WHERE tenant_id = $1',
      [s.tenant_id, cur.state, cur.past_due_since]);
    await audit(db, { tenantId: s.tenant_id, actorKind: 'system', actorId: null, action: 'subscription.state', entity: 'subscription', entityId: s.tenant_id, before: { state: s.state }, after: { state: cur.state } });
    if (cur.state === 'past_due' || cur.state === 'suspended') {
      await db.query(`INSERT INTO outbox (tenant_id, channel, template, recipient, payload)
                      SELECT $1, 'email', $2, u.email, '{}' FROM users u WHERE u.tenant_id = $1 AND u.is_owner AND u.email IS NOT NULL`,
        [s.tenant_id, `subscription_${cur.state}`]);
    }
    changes.push({ tenant_id: s.tenant_id, from: s.state, to: cur.state });
  }
  return { changed: changes.length, changes };
}
