import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { config } from '../config.js';
import { badRequest, forbidden, HttpError, unauthorized } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { signToken } from '../lib/tokens.js';
import { audit } from '../lib/audit.js';
import { rateLimit } from '../lib/rate-limit.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { clinic } from '../http/guards.js';
import { sendNow } from '../services/outbox.js';

const loginBody = z.object({
  login: z.string().min(3),          // email or mobile
  password: z.string().min(1),
});
const password = z.string().min(8).max(200);

const MIN = 60_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ip = (req: FastifyRequest) => req.ip ?? 'unknown';

/** "+20•••••4567", "o•••@demo.local": enough to know where the code went. */
export const maskMobile = (m: string) => `${m.slice(0, 3)}•••••${m.slice(-4)}`;
export const maskEmail = (e: string) => { const [u, d] = e.split('@'); return `${u.slice(0, 1)}•••@${d}`; };

interface LoginUser {
  id: string; tenant_id: string; name: string; locale: 'ar' | 'en'; kind: string; mobile: string | null; email: string | null;
  totp_secret: string | null; totp_enabled_at: Date | null; totp_last_step: string | null; require_2fa: boolean;
}

async function startSession(db: Db, u: LoginUser, how: string) {
  const sid = (await db.query(`INSERT INTO sessions (tenant_id, user_id, kind) VALUES ($1, $2, 'tenant') RETURNING id`, [u.tenant_id, u.id])).rows[0].id;
  await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'session.login', entity: 'user', entityId: u.id, after: { how } });
  return {
    token: await signToken({ sid, sub: u.id, kind: 'tenant', tid: u.tenant_id }),
    user: { id: u.id, name: u.name, locale: u.locale, tenantKind: u.kind },
  };
}

const USER_SQL = `SELECT u.id, u.tenant_id, u.name, u.locale, u.mobile, u.email, u.password_hash, u.is_active,
                         u.totp_secret, u.totp_enabled_at, u.totp_last_step, t.kind, t.require_2fa
                    FROM users u JOIN tenants t ON t.id = u.tenant_id`;

/** A one-time code by SMS (or e-mail when the user has no mobile), sent now, stored only as a hash. */
async function sendCode(db: Db, u: LoginUser, challengeId: string, prefer: 'sms' | 'email') {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const channel = prefer === 'sms' && u.mobile ? 'sms' : u.email ? 'email' : 'sms';
  const to = (channel === 'sms' ? u.mobile : u.email)!;
  await db.query('UPDATE auth_challenges SET code_hash = $2, method = $3, attempts = 0 WHERE id = $1', [challengeId, sha(code), channel]);
  await sendNow({ channel, to, text: u.locale === 'ar'
    ? `كود الدخول لـ HOLOOL Dental: ${code}\nصالح 5 دقايق. متديهوش لأي حد.`
    : `Your HOLOOL Dental sign-in code: ${code}\nValid for 5 minutes. Do not share it.` });
  return { method: channel, to: channel === 'sms' ? maskMobile(to) : maskEmail(to) };
}

export async function authRoutes(app: FastifyInstance) {
  // Clinic staff sign-in. Login is looked up across tenants (email / mobile are unique).
  // FR-SEC-01: a second factor when the user turned on an authenticator app or the clinic requires one.
  app.post('/login', async (req) => {
    const body = loginBody.parse(req.body);
    rateLimit(`login-ip:${ip(req)}`, 30, 15 * MIN);
    rateLimit(`login:${body.login.toLowerCase()}`, 10, 15 * MIN);
    return withPlatform(async (db) => {
      const u = (await db.query(`${USER_SQL} WHERE lower(u.email) = lower($1) OR u.mobile = $1`, [body.login])).rows[0];
      if (!u || !u.is_active || !(await verifyPassword(body.password, u.password_hash))) {
        throw unauthorized('Wrong login or password');
      }
      if (!u.totp_enabled_at && !u.require_2fa) return startSession(db, u, 'password');

      const token = randomBytes(32).toString('base64url');
      const ch = (await db.query(
        `INSERT INTO auth_challenges (user_id, purpose, method, token_hash, expires_at) VALUES ($1, 'login', $2, $3, now() + interval '5 minutes') RETURNING id`,
        [u.id, u.totp_enabled_at ? 'totp' : null, sha(token)])).rows[0];
      const via = u.totp_enabled_at ? { method: 'totp', to: null } : await sendCode(db, u, ch.id, 'sms');
      return { mfa_required: true, challenge: token, ...via, can_sms: Boolean(u.mobile), enroll_suggested: !u.totp_enabled_at };
    });
  });

  app.post('/login/verify', async (req) => {
    const b = z.object({ challenge: z.string().min(20), code: z.string().min(4).max(12) }).parse(req.body);
    rateLimit(`mfa-ip:${ip(req)}`, 30, 15 * MIN);
    // A wrong code must still count against the challenge, so the attempt is saved before the error is thrown.
    const r = await withPlatform(async (db) => {
      const ch = (await db.query(
        `UPDATE auth_challenges SET attempts = attempts + 1 WHERE token_hash = $1 AND purpose = 'login' AND used_at IS NULL AND expires_at > now()
          RETURNING id, user_id, method, code_hash, attempts`, [sha(b.challenge)])).rows[0];
      if (!ch) return { error: 'challenge_expired' as const };
      if (ch.attempts > 5) { await db.query('UPDATE auth_challenges SET used_at = now() WHERE id = $1', [ch.id]); return { error: 'too_many_attempts' as const }; }
      const u: LoginUser = (await db.query(`${USER_SQL} WHERE u.id = $1 AND u.is_active`, [ch.user_id])).rows[0];
      if (!u) return { error: 'challenge_expired' as const };
      let ok = false;
      if (ch.method === 'totp' && u.totp_secret) {
        const step = verifyTotp(u.totp_secret, b.code);
        ok = step !== null && step > Number(u.totp_last_step ?? -1);
        if (ok) await db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [u.id, step]);
      } else if (ch.code_hash) ok = sameHash(sha(b.code.trim()), ch.code_hash);
      if (!ok) {
        await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'session.mfa_failed', entity: 'user', entityId: u.id });
        return { error: 'wrong_code' as const };
      }
      await db.query('UPDATE auth_challenges SET used_at = now() WHERE id = $1', [ch.id]);
      return startSession(db, u, `password+${ch.method}`);
    });
    if ('error' in r) throw new HttpError(401, r.error!, r.error === 'wrong_code' ? 'The code is not right' : 'Sign in again');
    return r;
  });

  // Lost the phone with the authenticator app: get a code by SMS instead (or resend the SMS).
  app.post('/login/resend', async (req) => {
    const b = z.object({ challenge: z.string().min(20) }).parse(req.body);
    rateLimit(`mfa-resend:${b.challenge}`, 3, 15 * MIN);
    rateLimit(`mfa-resend-ip:${ip(req)}`, 10, 15 * MIN);
    return withPlatform(async (db) => {
      const ch = (await db.query(
        `UPDATE auth_challenges SET expires_at = now() + interval '5 minutes' WHERE token_hash = $1 AND purpose = 'login' AND used_at IS NULL AND expires_at > now()
          RETURNING id, user_id`, [sha(b.challenge)])).rows[0];
      if (!ch) throw new HttpError(401, 'challenge_expired', 'Sign in again');
      const u = (await db.query(`${USER_SQL} WHERE u.id = $1`, [ch.user_id])).rows[0];
      return sendCode(db, u, ch.id, 'sms');
    });
  });

  app.post('/admin/login', async (req) => {
    const body = loginBody.parse(req.body);
    rateLimit(`admin-login-ip:${ip(req)}`, 20, 15 * MIN);
    rateLimit(`admin-login:${body.login.toLowerCase()}`, 8, 15 * MIN);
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
    const body = z.object({ token: z.string().min(16), password }).parse(req.body);
    rateLimit(`invite-ip:${ip(req)}`, 20, 15 * MIN);
    return withPlatform(async (db) => {
      const u = (await db.query('SELECT id, tenant_id FROM users WHERE invite_token = $1 AND is_active', [body.token])).rows[0];
      if (!u) throw badRequest('invalid_invite', 'This invite link is not valid');
      await db.query('UPDATE users SET password_hash = $2, invite_token = NULL WHERE id = $1', [u.id, await hashPassword(body.password)]);
      await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'user.accept_invite', entity: 'user', entityId: u.id });
      return { ok: true };
    });
  });

  // ── Password reset (FR-ACC-03). The answer is the same whether or not the login exists.
  app.post('/password/forgot', async (req) => {
    const { login } = z.object({ login: z.string().min(3).max(200) }).parse(req.body);
    rateLimit(`forgot-ip:${ip(req)}`, 10, 15 * MIN);
    rateLimit(`forgot:${login.toLowerCase()}`, 3, 60 * MIN);
    await withPlatform(async (db) => {
      const u = (await db.query(`${USER_SQL} WHERE (lower(u.email) = lower($1) OR u.mobile = $1) AND u.is_active`, [login])).rows[0];
      if (!u) return;
      const token = randomBytes(32).toString('base64url');
      await db.query(`UPDATE auth_challenges SET used_at = now() WHERE user_id = $1 AND purpose = 'password_reset' AND used_at IS NULL`, [u.id]);
      await db.query(`INSERT INTO auth_challenges (user_id, purpose, token_hash, expires_at) VALUES ($1, 'password_reset', $2, now() + interval '30 minutes')`, [u.id, sha(token)]);
      const link = `${config.publicWebUrl}/reset/${token}`;
      const byMobile = Boolean(u.mobile);
      await sendNow({ channel: byMobile ? 'sms' : 'email', to: byMobile ? u.mobile : u.email, text: u.locale === 'ar'
        ? `لتغيير كلمة السر في HOLOOL Dental افتح الرابط ده (صالح 30 دقيقة):\n${link}\nلو مش إنت اللي طلبت، تجاهل الرسالة.`
        : `To reset your HOLOOL Dental password open this link (valid for 30 minutes):\n${link}\nIf you did not ask for this, ignore this message.` });
      await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'user.password_reset_requested', entity: 'user', entityId: u.id });
    });
    return { ok: true };
  });

  app.post('/password/reset', async (req) => {
    const b = z.object({ token: z.string().min(20), password }).parse(req.body);
    rateLimit(`reset-ip:${ip(req)}`, 20, 15 * MIN);
    return withPlatform(async (db) => {
      const ch = (await db.query(
        `UPDATE auth_challenges SET used_at = now() WHERE token_hash = $1 AND purpose = 'password_reset' AND used_at IS NULL AND expires_at > now()
          RETURNING user_id`, [sha(b.token)])).rows[0];
      if (!ch) throw badRequest('invalid_reset', 'This link is not valid or has expired');
      const u = (await db.query('SELECT id, tenant_id FROM users WHERE id = $1 AND is_active', [ch.user_id])).rows[0];
      if (!u) throw badRequest('invalid_reset', 'This link is not valid or has expired');
      await db.query('UPDATE users SET password_hash = $2, invite_token = NULL WHERE id = $1', [u.id, await hashPassword(b.password)]);
      // Everyone signed in as this user is signed out.
      await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [u.id]);
      await audit(db, { tenantId: u.tenant_id, actorKind: 'user', actorId: u.id, action: 'user.password_reset', entity: 'user', entityId: u.id });
      return { ok: true };
    });
  });

  // ── Authenticator app for the signed-in user (FR-SEC-01)
  app.get('/2fa', clinic({}, async (db, ctx) => {
    const u = (await db.query('SELECT u.totp_enabled_at, u.mobile, t.require_2fa FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = $1', [ctx.userId])).rows[0];
    return { totp: Boolean(u.totp_enabled_at), required: u.require_2fa, sms_to: u.mobile ? maskMobile(u.mobile) : null };
  }));

  app.post('/2fa/setup', clinic({}, async (db, ctx) => {
    if (ctx.support) throw forbidden('support_cannot', 'Support cannot change the owner\'s sign-in');
    const u = (await db.query('SELECT email, mobile FROM users WHERE id = $1', [ctx.userId])).rows[0];
    const secret = newTotpSecret();
    const token = randomBytes(32).toString('base64url');
    await withPlatform((pdb) => pdb.query(
      `INSERT INTO auth_challenges (user_id, purpose, method, token_hash, secret, expires_at) VALUES ($1, 'totp_enroll', 'totp', $2, $3, now() + interval '15 minutes')`,
      [ctx.userId, sha(token), secret]));
    return { enroll: token, secret, otpauth: otpauthUrl(secret, u.email ?? u.mobile) };
  }));

  app.post('/2fa/enable', clinic({}, async (db, ctx, req) => {
    if (ctx.support) throw forbidden('support_cannot', 'Support cannot change the owner\'s sign-in');
    const b = z.object({ enroll: z.string().min(20), code: z.string().min(6).max(8) }).parse(req.body);
    rateLimit(`totp-enable:${ctx.userId}`, 10, 15 * MIN);
    const ch = await withPlatform(async (pdb) => (await pdb.query(
      `SELECT id, secret FROM auth_challenges WHERE token_hash = $1 AND user_id = $2 AND purpose = 'totp_enroll' AND used_at IS NULL AND expires_at > now()`,
      [sha(b.enroll), ctx.userId])).rows[0]);
    if (!ch) throw badRequest('challenge_expired', 'Start again');
    const step = verifyTotp(ch.secret, b.code);
    if (step === null) throw badRequest('wrong_code', 'The code is not right');
    await withPlatform((pdb) => pdb.query('UPDATE auth_challenges SET used_at = now() WHERE id = $1', [ch.id]));
    await db.query('UPDATE users SET totp_secret = $2, totp_enabled_at = now(), totp_last_step = $3 WHERE id = $1', [ctx.userId, ch.secret, step]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'user.2fa_enabled', entity: 'user', entityId: ctx.userId });
    return { totp: true };
  }));

  app.post('/2fa/disable', clinic({}, async (db, ctx, req) => {
    if (ctx.support) throw forbidden('support_cannot', 'Support cannot change the owner\'s sign-in');
    const b = z.object({ password: z.string().min(1) }).parse(req.body);
    rateLimit(`totp-disable:${ctx.userId}`, 5, 15 * MIN);
    const u = (await db.query('SELECT password_hash FROM users WHERE id = $1', [ctx.userId])).rows[0];
    if (!(await verifyPassword(b.password, u.password_hash))) throw new HttpError(401, 'wrong_password', 'Wrong password');
    await db.query('UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1', [ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'user.2fa_disabled', entity: 'user', entityId: ctx.userId });
    return { totp: false };
  }));

  // Change one's own password while signed in; other sessions of the user end.
  app.post('/password/change', clinic({}, async (db, ctx, req) => {
    if (ctx.support) throw forbidden('support_cannot', 'Support cannot change the owner\'s sign-in');
    const b = z.object({ current: z.string().min(1), password }).parse(req.body);
    rateLimit(`pw-change:${ctx.userId}`, 5, 15 * MIN);
    const u = (await db.query('SELECT password_hash FROM users WHERE id = $1', [ctx.userId])).rows[0];
    if (!(await verifyPassword(b.current, u.password_hash))) throw new HttpError(401, 'wrong_password', 'Wrong password');
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [ctx.userId, await hashPassword(b.password)]);
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [ctx.userId, ctx.sessionId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'user.password_changed', entity: 'user', entityId: ctx.userId });
    return { ok: true };
  }));
}
