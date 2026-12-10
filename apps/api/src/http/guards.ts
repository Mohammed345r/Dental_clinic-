import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { conflict, forbidden, unauthorized } from '../lib/errors.js';
import { verifyToken } from '../lib/tokens.js';
import { requestContext } from '../lib/request-context.js';
import { tenantEntitlements, userAccess, type Entitlements, type UserAccess } from '../services/access.js';

export interface ClinicCtx extends UserAccess {
  tenantId: string;
  userId: string;
  sessionId: string;
  ent: Entitlements;
  /** Set when HOLOOL support works in the clinic under the owner's consent (FR-ACC-03). */
  support: { userId: string; readOnly: boolean; until: string } | null;
}
export interface PlatformCtx { userId: string; role: 'admin' | 'support'; sessionId: string }

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : null;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Clinic-app route. Opens one tenant transaction for the whole request, checks the
 * session, the subscription state and — when `module` is given — the access rule.
 */
export function clinic<T>(
  opts: { module?: string | string[]; ownerOnly?: boolean },
  handler: (db: Db, ctx: ClinicCtx, req: FastifyRequest, reply: FastifyReply) => Promise<T>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req);
    const claims = token ? await verifyToken(token) : null;
    if (!claims || claims.kind !== 'tenant' || !claims.tid) throw unauthorized();
    const tenantId = claims.tid;

    return withTenant(tenantId, async (db) => {
      const s = (await db.query(
        `SELECT s.id, s.last_seen_at, s.support_user_id, s.expires_at, u.is_active, u.is_owner, t.session_timeout_min,
                c.scope AS support_scope, (c.revoked_at IS NOT NULL OR c.expires_at <= now()) AS consent_over
           FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = u.tenant_id
           LEFT JOIN support_consents c ON c.id = s.support_consent_id
          WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL`, [claims.sid, claims.sub])).rows[0];
      if (!s || !s.is_active) throw unauthorized('Session ended');
      // FR-ACC-03: a support session ends with the consent, whichever comes first.
      if (s.support_user_id && (s.consent_over || (s.expires_at && new Date(s.expires_at) <= new Date()))) {
        await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [s.id]);
        throw unauthorized('Support access ended');
      }
      if (s.support_user_id && s.support_scope !== 'full' && !READ_METHODS.has(req.method)) {
        throw forbidden('support_read_only', 'Support can only look: the owner gave read-only access');
      }
      // FR-SEC-02 inactivity timeout
      if (Date.now() - new Date(s.last_seen_at).getTime() > s.session_timeout_min * 60_000) {
        await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [s.id]);
        throw unauthorized('Session timed out');
      }
      await db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [s.id]);

      const ent = await tenantEntitlements(db, tenantId);
      if (ent.access === 'none') throw forbidden('subscription_cancelled', 'The subscription is cancelled');
      if (ent.access === 'read_only' && !READ_METHODS.has(req.method)) {
        throw forbidden('subscription_suspended', 'The subscription is suspended: the clinic is read-only until it is paid');
      }

      const branchHeader = req.headers['x-branch-id'];
      const ua = await userAccess(db, tenantId, claims.sub, s.is_owner, ent, typeof branchHeader === 'string' ? branchHeader : undefined);
      if (!ua) throw forbidden('no_branch_access', 'You have no role in this branch');

      if (opts.ownerOnly && !ua.isOwner) throw forbidden('owner_only', 'Only the Clinic Owner can do this');
      if (opts.module) {
        const needed = Array.isArray(opts.module) ? opts.module : [opts.module];
        const missing = needed.filter((m) => !ua.modules.has(m));
        if (missing.length) {
          const notSubscribed = missing.filter((m) => !ent.modules.has(m));
          throw notSubscribed.length
            ? forbidden('module_not_subscribed', 'Your package does not include this module', { modules: notSubscribed })
            : forbidden('module_not_granted', 'Your role does not include this module', { modules: missing });
        }
      }
      const support = s.support_user_id ? { userId: s.support_user_id, readOnly: s.support_scope !== 'full', until: new Date(s.expires_at).toISOString() } : null;
      // FR-OFF-02: a change sent again (after a dropped answer, or from the offline queue) answers as the first time did.
      // The answer is stored in the same transaction as the change, so either both happened or neither did.
      const idem = !READ_METHODS.has(req.method) && typeof req.headers['idempotency-key'] === 'string' && /^[\w-]{8,100}$/.test(req.headers['idempotency-key'])
        ? `${tenantId}:${req.headers['idempotency-key']}` : null;
      if (idem) {
        const prev = (await db.query('SELECT status, body, method, url FROM idempotency_keys WHERE key = $1 AND user_id = $2', [idem, claims.sub])).rows[0];
        if (prev) {
          if (prev.method !== req.method || prev.url !== req.url) throw conflict('idempotency_key_reused', 'This key was used for another change');
          reply.status(prev.status).header('idempotent-replay', 'true');
          return prev.body ? JSON.parse(prev.body) : null;
        }
      }
      const result = await requestContext.run({ viaSupport: s.support_user_id ?? null },
        () => handler(db, { ...ua, tenantId, userId: claims.sub, sessionId: s.id, ent, support }, req, reply));
      if (idem && !reply.sent && (result === undefined || result === null || typeof result === 'object') && !Buffer.isBuffer(result)) {
        await db.query('INSERT INTO idempotency_keys (key, tenant_id, user_id, method, url, status, body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
          [idem, tenantId, claims.sub, req.method, req.url, reply.statusCode, result == null ? '' : JSON.stringify(result)]);
      }
      return result;
    });
  };
}

/** Admin-console route. */
export function platform<T>(
  opts: { role?: 'admin' },
  handler: (db: Db, ctx: PlatformCtx, req: FastifyRequest, reply: FastifyReply) => Promise<T>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req);
    const claims = token ? await verifyToken(token) : null;
    if (!claims || claims.kind !== 'platform') throw unauthorized();
    return withPlatform(async (db) => {
      const s = (await db.query(
        `SELECT s.id, p.role, p.is_active FROM sessions s JOIN platform_users p ON p.id = s.user_id
          WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL`, [claims.sid, claims.sub])).rows[0];
      if (!s || !s.is_active) throw unauthorized('Session ended');
      if (opts.role === 'admin' && s.role !== 'admin') throw forbidden('admin_only', 'Platform Admin only');
      return handler(db, { userId: claims.sub, role: s.role, sessionId: s.id }, req, reply);
    });
  };
}

export interface OpenApiCtx { tenantId: string; installationId: string; appId: string; scopes: string[]; ent: Entitlements }

/**
 * Open API route (PLT-API, FR-API-01): an OAuth access token issued to an installed, certified app.
 * The work runs as the clinic (row-level security), limited to the scopes the owner granted.
 */
export function openApi<T>(
  scope: string | null,
  handler: (db: Db, ctx: OpenApiCtx, req: FastifyRequest, reply: FastifyReply) => Promise<T>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req);
    if (!token) throw unauthorized('Send an access token: Authorization: Bearer <token>');
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(token).digest('hex');
    const t = await withPlatform(async (db) => (await db.query(
      `SELECT t.tenant_id, t.installation_id, i.app_id, i.scopes FROM oauth_tokens t
         JOIN app_installations i ON i.id = t.installation_id JOIN api_apps a ON a.id = i.app_id
        WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > now()
          AND i.status = 'active' AND a.status = 'certified'`, [hash])).rows[0]);
    if (!t) throw unauthorized('The access token is not valid');
    return withTenant(t.tenant_id, async (db) => {
      const ent = await tenantEntitlements(db, t.tenant_id);
      if (!ent.modules.has('PLT-API')) throw forbidden('module_not_subscribed', 'This clinic has no open API in its package');
      if (ent.access === 'none') throw forbidden('subscription_cancelled', 'The subscription is cancelled');
      if (ent.access === 'read_only' && !READ_METHODS.has(req.method)) throw forbidden('subscription_read_only', 'The clinic is read-only');
      if (scope && !t.scopes.includes(scope)) throw forbidden('insufficient_scope', `This needs the ${scope} scope`);
      await db.query('UPDATE app_installations SET last_used_at = now(), requests = requests + 1 WHERE id = $1', [t.installation_id]);
      return handler(db, { tenantId: t.tenant_id, installationId: t.installation_id, appId: t.app_id, scopes: t.scopes, ent }, req, reply);
    });
  };
}
