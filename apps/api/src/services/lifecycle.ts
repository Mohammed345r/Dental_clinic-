import type { Db } from '../db/pool.js';
import { advance } from '../domain/lifecycle.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';

const DAY = 86_400_000;

/** Days before the trial ends on which the owner hears from us (FR-TRI-03); set by the platform. */
export async function trialReminderDays(db: Db): Promise<number[]> {
  const v = (await db.query(`SELECT value FROM platform_settings WHERE key = 'trial_reminder_days'`)).rows[0]?.value;
  return Array.isArray(v) ? v.filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => b - a) : [7, 3, 1];
}

function notifyOwner(db: Db, tenantId: string, template: string, extra: Record<string, unknown> = {}) {
  return db.query(
    `INSERT INTO outbox (tenant_id, channel, template, recipient, payload)
     SELECT $1, 'email', $2, u.email,
            jsonb_build_object('name', u.name, 'clinic', t.name, 'locale', u.locale, 'link', $3::text) || $4::jsonb
       FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.tenant_id = $1 AND u.is_owner AND u.email IS NOT NULL`,
    [tenantId, template, `${config.publicWebUrl}/subscription`, JSON.stringify(extra)]);
}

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
      await notifyOwner(db, s.tenant_id, `subscription_${cur.state}`);
    }
    changes.push({ tenant_id: s.tenant_id, from: s.state, to: cur.state });
  }
  const reminded = await trialReminders(db, now);
  return { changed: changes.length, changes, reminded };
}

/**
 * FR-TRI-03: on each configured day before the trial ends, tell the owner once. A reminder
 * that was missed (server down that day) is sent late but only the nearest one, never a burst.
 */
export async function trialReminders(db: Db, now: Date) {
  const days = await trialReminderDays(db);
  if (!days.length) return 0;
  const { rows } = await db.query(
    `SELECT tenant_id, trial_ends_at, trial_reminders_sent FROM subscriptions
      WHERE state = 'trial' AND trial_ends_at > $1 AND trial_ends_at <= $1 + make_interval(days => $2) FOR UPDATE`,
    [now, days[0]]);
  let n = 0;
  for (const s of rows) {
    const left = Math.ceil((new Date(s.trial_ends_at).getTime() - now.getTime()) / DAY);
    const due = days.filter((d) => d >= left && !s.trial_reminders_sent.includes(d));
    if (!due.length) continue;
    await notifyOwner(db, s.tenant_id, 'trial_ending', { days: left });
    await db.query('UPDATE subscriptions SET trial_reminders_sent = trial_reminders_sent || $2::int[] WHERE tenant_id = $1', [s.tenant_id, due]);
    n++;
  }
  return n;
}
