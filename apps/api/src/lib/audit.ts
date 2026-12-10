import type { Db } from '../db/pool.js';
import { requestContext } from './request-context.js';
import { emitFromAudit } from '../services/webhooks.js';

export interface AuditEntry {
  tenantId: string | null;
  actorKind: 'user' | 'platform' | 'system' | 'patient' | 'partner';
  actorId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

/** Written inside the same transaction as the change it records. */
export async function audit(db: Db, e: AuditEntry) {
  await db.query(
    `INSERT INTO audit_log (tenant_id, actor_kind, actor_id, action, entity, entity_id, before, after, reason, via_support)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [e.tenantId, e.actorKind, e.actorId, e.action, e.entity, e.entityId ?? null,
     e.before === undefined ? null : JSON.stringify(e.before),
     e.after === undefined ? null : JSON.stringify(e.after), e.reason ?? null, requestContext.getStore()?.viaSupport ?? null],
  );
  // FR-API-01: audited changes that are API events go to the apps installed in this clinic.
  if (e.tenantId) await emitFromAudit(db, { tenantId: e.tenantId, action: e.action, entity: e.entity, entityId: e.entityId, after: e.after });
}
