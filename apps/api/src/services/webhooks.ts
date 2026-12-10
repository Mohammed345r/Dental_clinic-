/**
 * Webhooks for installed apps (PLT-API, FR-API-01). Events come from the audit log, so every change that is
 * audited and maps to an event reaches the apps subscribed to it, in the same transaction as the change.
 * Deliveries are signed (HMAC-SHA256 over "timestamp.body") and retried with backoff.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { EVENTS, eventForAction } from '../domain/open-api.js';

const MAX_ATTEMPTS = 8;

export function sign(secret: string, ts: number, body: string) {
  return createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
}

/** Called by audit(): queue the event for every active installation whose app is certified and has the scope. */
export async function emitFromAudit(db: Db, e: { tenantId: string; action: string; entity: string; entityId?: string | null; after?: unknown }) {
  const event = eventForAction(e.action);
  if (!event) return;
  const scope = EVENTS[event];
  const subs = (await db.query(
    `SELECT i.id FROM app_installations i JOIN api_apps a ON a.id = i.app_id
      WHERE i.tenant_id = $1 AND i.status = 'active' AND a.status = 'certified' AND a.webhook_url IS NOT NULL AND $2 = ANY(i.scopes)`,
    [e.tenantId, scope])).rows;
  if (!subs.length) return;
  const after = (e.after ?? {}) as Record<string, unknown>;
  const data: Record<string, unknown> = { object: e.entity, id: e.entityId ?? null };
  const patientId = typeof after.patient_id === 'string' ? after.patient_id : e.entity === 'patient' ? e.entityId : undefined;
  if (patientId) data.patient_id = patientId;
  if (event === 'appointment.status_changed') data.status = e.action.split('.')[1];
  const payload = { id: randomUUID(), event, created_at: new Date().toISOString(), clinic_id: e.tenantId, data };
  for (const s of subs) {
    await db.query('INSERT INTO webhook_deliveries (tenant_id, installation_id, event, payload) VALUES ($1,$2,$3,$4)',
      [e.tenantId, s.id, event, JSON.stringify({ ...payload, id: randomUUID() })]);
  }
}

/** Send what is due. Each row is leased by moving its next attempt forward before the request goes out. */
export async function processWebhooks(send: typeof fetch = fetch) {
  const due = await withPlatform(async (db) => (await db.query(
    `UPDATE webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = now() + make_interval(secs => LEAST(30 * power(2, d.attempts), 21600))
      FROM app_installations i JOIN api_apps a ON a.id = i.app_id
     WHERE d.installation_id = i.id AND d.id IN (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING d.id, d.event, d.payload, d.attempts, i.status AS inst_status, a.status AS app_status, a.webhook_url, a.webhook_secret`)).rows);
  let sent = 0, failed = 0;
  for (const d of due) {
    let ok = false, code: number | null = null, err: string | null = null;
    if (d.inst_status !== 'active' || d.app_status !== 'certified' || !d.webhook_url) err = 'not_installed';
    else {
      const body = JSON.stringify(d.payload);
      const ts = Math.floor(Date.now() / 1000);
      try {
        const r = await send(d.webhook_url, {
          method: 'POST', body, signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', 'user-agent': 'HOLOOL-Webhooks/1', 'x-holool-event': d.event, 'x-holool-delivery': String(d.id),
            'x-holool-signature': `t=${ts},v1=${sign(d.webhook_secret ?? '', ts, body)}` },
        });
        code = r.status; ok = r.ok;
        if (!ok) err = `HTTP ${r.status}`;
      } catch (e) { err = (e as Error).message.slice(0, 200); }
    }
    const final = ok ? 'sent' : (err === 'not_installed' || d.attempts >= MAX_ATTEMPTS) ? 'failed' : 'pending';
    await withPlatform((db) => db.query(
      `UPDATE webhook_deliveries SET status = $2, last_status = $3, last_error = $4, sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1`,
      [d.id, final, code, err]));
    if (ok) sent++; else if (final === 'failed') failed++;
  }
  return { due: due.length, sent, failed };
}
