import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { client, makeApp, signupClinic, staff } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { devProvider } from '../src/services/outbox.js';
import { setRateLimits } from '../src/lib/rate-limit.js';
import { base32Decode, base32Encode, hotp, totp } from '../src/lib/totp.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { setRateLimits(false); await app.close(); await pool.end(); });

const lastTo = (to: string) => [...devProvider.sent].reverse().find((m) => m.to === to)!;
const codeIn = (text: string) => text.match(/\b(\d{6})\b/)![1];
const ownerLogin = (id: string) => ({ login: `owner${id}@test.local`, password: 'owner-pass-123' });

describe('one-time codes', () => {
  it('matches the RFC 6238 test vector and round-trips base32', () => {
    // RFC 6238 appendix B, SHA-1, T = 59 s → 94287082 (8 digits); 6 digits → 287082.
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(totp(secret, 59_000)).toBe('287082');
    expect(hotp(secret, 1)).toBe('287082');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
  });
});

describe('two-factor sign-in (FR-SEC-01)', () => {
  it('an authenticator app, once turned on, is asked for at every sign-in; a code works once', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const id = (await owner.get('/v1/clinic/me')).body.user.email.match(/owner(.+)@/)[1];
    expect((await owner.get('/v1/auth/2fa')).body).toMatchObject({ totp: false, required: false });

    const setup = (await owner.post('/v1/auth/2fa/setup')).body;
    expect(setup.otpauth).toContain(`secret=${setup.secret}`);
    expect((await owner.post('/v1/auth/2fa/enable', { enroll: setup.enroll, code: '000000' })).body.error).toBe('wrong_code');
    expect((await owner.post('/v1/auth/2fa/enable', { enroll: setup.enroll, code: totp(setup.secret, Date.now() - 30_000) })).body).toEqual({ totp: true });

    const pub = client(app);
    const l1 = (await pub.post('/v1/auth/login', ownerLogin(id))).body;
    expect(l1).toMatchObject({ mfa_required: true, method: 'totp' });
    expect(l1.token).toBeUndefined();
    expect((await pub.post('/v1/auth/login/verify', { challenge: l1.challenge, code: '123456' })).body.error).toBe('wrong_code');
    const ok = (await pub.post('/v1/auth/login/verify', { challenge: l1.challenge, code: totp(setup.secret) })).body;
    expect(ok.token).toBeTruthy();
    // The challenge is spent, and the same code cannot open a second session.
    expect((await pub.post('/v1/auth/login/verify', { challenge: l1.challenge, code: totp(setup.secret) })).body.error).toBe('challenge_expired');
    const l2 = (await pub.post('/v1/auth/login', ownerLogin(id))).body;
    expect((await pub.post('/v1/auth/login/verify', { challenge: l2.challenge, code: totp(setup.secret) })).body.error).toBe('wrong_code');

    // Lost phone: a code by SMS instead.
    const sms = (await pub.post('/v1/auth/login/resend', { challenge: l2.challenge })).body;
    expect(sms).toMatchObject({ method: 'sms' });
    const mobile = (await client(app, ok.token).get('/v1/clinic/me')).body.user.mobile;
    expect(sms.to).toBe(`${mobile.slice(0, 3)}•••••${mobile.slice(-4)}`);
    const viaSms = (await pub.post('/v1/auth/login/verify', { challenge: l2.challenge, code: codeIn(lastTo(mobile).text) })).body;
    expect(viaSms.token).toBeTruthy();

    // Turning it off needs the password.
    const s2 = client(app, viaSms.token);
    expect((await s2.post('/v1/auth/2fa/disable', { password: 'nope' })).body.error).toBe('wrong_password');
    expect((await s2.post('/v1/auth/2fa/disable', { password: 'owner-pass-123' })).body).toEqual({ totp: false });
    expect((await pub.post('/v1/auth/login', ownerLogin(id))).body.token).toBeTruthy();
    const log = (await s2.get('/v1/clinic/audit?action=user.2fa')).body.map((e: any) => e.action);
    expect(log).toEqual(expect.arrayContaining(['user.2fa_enabled', 'user.2fa_disabled']));
  });

  it('when the clinic requires it, staff without an app get a code by SMS; five wrong codes end the attempt', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const id = (await owner.get('/v1/clinic/me')).body.user.email.match(/owner(.+)@/)[1];
    const rec = await staff(app, t.token, 'receptionist', t.branchIds[0]);
    expect((await client(app, rec.token).put('/v1/clinic/security', { require_2fa: true, session_timeout_min: 30 })).body.error).toBe('owner_only');
    expect((await owner.put('/v1/clinic/security', { require_2fa: true, session_timeout_min: 20 })).body).toEqual({ require_2fa: true, session_timeout_min: 20 });

    const pub = client(app);
    const mobile = (await owner.get('/v1/clinic/me')).body.user.mobile;
    const l = (await pub.post('/v1/auth/login', ownerLogin(id))).body;
    expect(l).toMatchObject({ mfa_required: true, method: 'sms', enroll_suggested: true });
    const code = codeIn(lastTo(mobile).text);
    for (let i = 0; i < 5; i++) expect((await pub.post('/v1/auth/login/verify', { challenge: l.challenge, code: '999999' === code ? '888888' : '999999' })).body.error).toBe('wrong_code');
    expect((await pub.post('/v1/auth/login/verify', { challenge: l.challenge, code })).body.error).toBe('too_many_attempts');

    // A staff member with only an e-mail gets the code by e-mail.
    const email = (await owner.get(`/v1/clinic/users`)).body.find((u: any) => u.id === rec.userId).email;
    const s = (await pub.post('/v1/auth/login', { login: email, password: 'staff-pass-123' })).body;
    expect(s).toMatchObject({ mfa_required: true, method: 'email' });
    expect((await pub.post('/v1/auth/login/verify', { challenge: s.challenge, code: codeIn(lastTo(email).text) })).body.token).toBeTruthy();
  });
});

describe('password reset (FR-ACC-03)', () => {
  it('sends a one-time link, sets the new password and signs every session out', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const me = (await owner.get('/v1/clinic/me')).body.user;
    const pub = client(app);
    const before = devProvider.sent.length;
    expect((await pub.post('/v1/auth/password/forgot', { login: 'nobody@nowhere.test' })).body).toEqual({ ok: true });
    expect(devProvider.sent.length).toBe(before);

    expect((await pub.post('/v1/auth/password/forgot', { login: me.email })).body).toEqual({ ok: true });
    const token = lastTo(me.mobile).text.match(/\/reset\/([\w-]+)/)![1];
    expect((await pub.post('/v1/auth/password/reset', { token, password: 'short' })).body.error).toBe('validation');
    expect((await pub.post('/v1/auth/password/reset', { token, password: 'a-new-pass-456' })).body).toEqual({ ok: true });
    expect((await pub.post('/v1/auth/password/reset', { token, password: 'a-new-pass-456' })).body.error).toBe('invalid_reset');
    expect((await owner.get('/v1/clinic/me')).status).toBe(401);
    expect((await pub.post('/v1/auth/login', { login: me.email, password: 'owner-pass-123' })).status).toBe(401);
    const s = client(app, (await pub.post('/v1/auth/login', { login: me.email, password: 'a-new-pass-456' })).body.token);
    expect((await s.get('/v1/clinic/audit?action=user.password_reset')).body.map((e: any) => e.action)).toContain('user.password_reset');

    // Changing it while signed in keeps this session, ends the others.
    const other = client(app, (await pub.post('/v1/auth/login', { login: me.email, password: 'a-new-pass-456' })).body.token);
    expect((await s.post('/v1/auth/password/change', { current: 'wrong', password: 'third-pass-789' })).body.error).toBe('wrong_password');
    expect((await s.post('/v1/auth/password/change', { current: 'a-new-pass-456', password: 'third-pass-789' })).body).toEqual({ ok: true });
    expect((await s.get('/v1/clinic/me')).status).toBe(200);
    expect((await other.get('/v1/clinic/me')).status).toBe(401);
  });
});

describe('rate limits', () => {
  it('stops guessing a password and flooding public endpoints', async () => {
    const t = await signupClinic(app);
    const me = (await client(app, t.token).get('/v1/clinic/me')).body.user;
    setRateLimits(true);
    try {
      const pub = client(app);
      for (let i = 0; i < 10; i++) expect((await pub.post('/v1/auth/login', { login: me.email, password: 'guess' + i })).status).toBe(401);
      const blocked = await pub.post('/v1/auth/login', { login: me.email, password: 'owner-pass-123' });
      expect(blocked.status).toBe(429);
      expect(blocked.body.details.retry_after).toBeGreaterThan(0);
      for (let i = 0; i < 30; i++) await pub.post('/v1/public/leads', {});
      expect((await pub.post('/v1/public/leads', {})).status).toBe(429);
    } finally { setRateLimits(false); }
  });
});
