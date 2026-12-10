import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withPlatform } from '../db/tx.js';
import { unauthorized } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { signToken } from '../lib/tokens.js';
import { audit } from '../lib/audit.js';
import { badRequest } from '../lib/errors.js';
import { clinic } from '../http/guards.js';

const loginBody = z.object({
  login: z.string().min(3),          // email or mobile
  password: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance) {
  // Clinic staff sign-in. Login is looked up across tenants (email / mobile are unique).
  app.post('/login', async (req) => {
    const body = loginBody.parse(req.body);
    return withPlatform(async (db) => {
      const u = (await db.query(
        `SELECT u.id, u.tenant_id, u.password_hash, u.is_active, u.name, u.locale, t.kind
           FROM users u JOIN tenants t ON t.id = u.tenant_id
          WHERE lower(u.email) = lower($1) OR u.mobile = $1`, [body.login])).rows[0];
      if (!u || !u.is_active || !(await verifyPassword(body.password, u.password_hash))) {
        throw unauthorized('Wrong login or password');
      }
      // TODO(FR-SEC-01): second factor when the tenant requires it or the user enabled it.
      const sid = (await db.query(
        `INSERT INTO sessions (tenant_id, user_id, kind) VALUES ($1, $2, 'tenant') RETURNING id`,
        [u.tenant_id, u.id])).rows[0].id;
      await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'session.login', entity: 'user', entityId: u.id });
      return {
        token: await signToken({ sid, sub: u.id, kind: 'tenant', tid: u.tenant_id }),
        user: { id: u.id, name: u.name, locale: u.locale, tenantKind: u.kind },
      };
    });
  });

  app.post('/admin/login', async (req) => {
    const body = loginBody.parse(req.body);
    return withPlatform(async (db) => {
      const p = (await db.query('SELECT * FROM platform_users WHERE lower(email) = lower($1)', [body.login])).rows[0];
      if (!p || !p.is_active || !(await verifyPassword(body.password, p.password_hash))) throw unauthorized('Wrong login or password');
      const sid = (await db.query(`INSERT INTO sessions (user_id, kind) VALUES ($1, 'platform') RETURNING id`, [p.id])).rows[0].id;
      await audit(db, { tenantId: null, actorKind: 'platform', actorId: p.id, action: 'session.login', entity: 'platform_user', entityId: p.id });
      return { token: await signToken({ sid, sub: p.id, kind: 'platform' }), user: { id: p.id, name: p.name, role: p.role } };
    });
  });

  app.post('/logout', clinic({}, async (db, ctx) => {
    await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [ctx.sessionId]);
    return { ok: true };
  }));

  // FR-USR-01: an invited user sets a password with the invite token.
  app.post('/accept-invite', async (req) => {
    const body = z.object({ token: z.string().min(16), password: z.string().min(8) }).parse(req.body);
    return withPlatform(async (db) => {
      const u = (await db.query('SELECT id, tenant_id FROM users WHERE invite_token = $1 AND is_active', [body.token])).rows[0];
      if (!u) throw badRequest('invalid_invite', 'This invite link is not valid');
      await db.query('UPDATE users SET password_hash = $2, invite_token = NULL WHERE id = $1', [u.id, await hashPassword(body.password)]);
      await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'user.accept_invite', entity: 'user', entityId: u.id });
      return { ok: true };
    });
  });
}
