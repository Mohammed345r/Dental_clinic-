/**
 * Open API & app marketplace — PLT-API (FR-API-01/02).
 * OAuth 2.0 authorization code flow (PKCE optional) for apps HOLOOL certified; the clinic owner installs them,
 * sees the data each can reach, and removes them. The API itself lives under /v1/open, described by /v1/open/openapi.json.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { clinic, openApi, platform } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { withPlatform } from '../db/tx.js';
import type { Db } from '../db/pool.js';
import { ACCESS_TTL_S, CODE_TTL_S, EVENTS, REFRESH_TTL_S, SCOPES } from '../domain/open-api.js';
import { createPatient } from '../services/patients.js';
import { OPENAPI } from './open-api-doc.js';

const M = { module: 'PLT-API' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const scopeSchema = z.enum(SCOPES);

/** OAuth errors use the RFC 6749 shape. */
function oauthError(reply: FastifyReply, code: string, description: string, status = 400) {
  reply.status(status);
  return { error: code, error_description: description };
}

async function issue(db: Db, tenantId: string, installationId: string, scopes: string[]) {
  const access = token('hol_at'), refresh = token('hol_rt');
  await db.query(
    `INSERT INTO oauth_tokens (tenant_id, installation_id, kind, token_hash, expires_at) VALUES
       ($1,$2,'access',$3, now() + make_interval(secs => $5)), ($1,$2,'refresh',$4, now() + make_interval(secs => $6))`,
    [tenantId, installationId, sha(access), sha(refresh), ACCESS_TTL_S, REFRESH_TTL_S]);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
}

/** client_id and client_secret from the body or HTTP Basic, as RFC 6749 §2.3.1 allows. */
function clientAuth(req: FastifyRequest, body: Record<string, string>) {
  const h = req.headers.authorization;
  if (h?.startsWith('Basic ')) {
    const [id, secret] = Buffer.from(h.slice(6), 'base64').toString().split(':');
    return { id: decodeURIComponent(id ?? ''), secret: decodeURIComponent(secret ?? '') };
  }
  return { id: body.client_id ?? '', secret: body.client_secret ?? '' };
}

// ───────────────────────────── OAuth endpoints (public)
export async function oauthRoutes(app: FastifyInstance) {
  // RFC 6749 sends the token request as a form.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.post('/token', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    reply.header('cache-control', 'no-store');
    const c = clientAuth(req, body);
    return withPlatform(async (db) => {
      const a = (await db.query('SELECT * FROM api_apps WHERE client_id = $1', [c.id])).rows[0];
      if (!a || a.secret_hash !== sha(c.secret)) return oauthError(reply, 'invalid_client', 'Unknown client or wrong secret', 401);
      if (a.status !== 'certified') return oauthError(reply, 'unauthorized_client', 'This app is not certified');

      if (body.grant_type === 'authorization_code') {
        const code = (await db.query(
          `SELECT c.*, i.scopes, i.status AS inst_status, i.app_id FROM oauth_codes c JOIN app_installations i ON i.id = c.installation_id
            WHERE c.code_hash = $1 FOR UPDATE OF c`, [sha(body.code ?? '')])).rows[0];
        if (!code || code.app_id !== a.id || code.used_at || new Date(code.expires_at) < new Date() || code.inst_status !== 'active')
          return oauthError(reply, 'invalid_grant', 'The code is not valid');
        if (code.redirect_uri !== body.redirect_uri) return oauthError(reply, 'invalid_grant', 'redirect_uri does not match');
        if (code.code_challenge) {
          const v = body.code_verifier ?? '';
          if (createHash('sha256').update(v).digest('base64url') !== code.code_challenge) return oauthError(reply, 'invalid_grant', 'code_verifier does not match');
        }
        await db.query('UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1', [code.code_hash]);
        return issue(db, code.tenant_id, code.installation_id, code.scopes);
      }
      if (body.grant_type === 'refresh_token') {
        const r = (await db.query(
          `SELECT t.*, i.scopes, i.status AS inst_status, i.app_id FROM oauth_tokens t JOIN app_installations i ON i.id = t.installation_id
            WHERE t.token_hash = $1 AND t.kind = 'refresh' FOR UPDATE OF t`, [sha(body.refresh_token ?? '')])).rows[0];
        if (!r || r.app_id !== a.id || r.revoked_at || new Date(r.expires_at) < new Date() || r.inst_status !== 'active')
          return oauthError(reply, 'invalid_grant', 'The refresh token is not valid');
        await db.query('UPDATE oauth_tokens SET revoked_at = now() WHERE id = $1', [r.id]); // rotation: each refresh token works once
        return issue(db, r.tenant_id, r.installation_id, r.scopes);
      }
      return oauthError(reply, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
    });
  });

  // RFC 7009: always 200, whether or not the token was known.
  app.post('/revoke', async (req) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const c = clientAuth(req, body);
    await withPlatform(async (db) => {
      const a = (await db.query('SELECT id, secret_hash FROM api_apps WHERE client_id = $1', [c.id])).rows[0];
      if (!a || a.secret_hash !== sha(c.secret)) return;
      await db.query(
        `UPDATE oauth_tokens t SET revoked_at = now() FROM app_installations i
          WHERE t.installation_id = i.id AND i.app_id = $2 AND t.token_hash = $1 AND t.revoked_at IS NULL`, [sha(body.token ?? ''), a.id]);
    });
    return { ok: true };
  });
}

// ───────────────────────────── Clinic: marketplace, consent, installed apps (FR-API-02)
const APP_PUBLIC = `a.id, a.client_id, a.name, a.developer, a.website, a.description_ar, a.description_en, a.category, a.scopes, a.webhook_url IS NOT NULL AS has_webhooks, a.certified_at`;

export async function clinicAppRoutes(app: FastifyInstance) {
  app.get('/apps/marketplace', clinic(M, async (db) => (await db.query(
    `SELECT ${APP_PUBLIC}, i.id AS installation_id FROM api_apps a
       LEFT JOIN app_installations i ON i.app_id = a.id AND i.status = 'active'
      WHERE a.status = 'certified' ORDER BY a.name`)).rows));

  app.get('/apps/installed', clinic(M, async (db) => (await db.query(
    `SELECT ${APP_PUBLIC}, a.id AS app_id, a.scopes AS app_scopes, i.id, i.scopes, i.installed_at, i.last_used_at, i.requests::int, u.name AS installed_by_name, a.status AS app_status,
            (SELECT count(*) FROM webhook_deliveries d WHERE d.installation_id = i.id AND d.status = 'sent')::int AS delivered,
            (SELECT count(*) FROM webhook_deliveries d WHERE d.installation_id = i.id AND d.status = 'failed')::int AS failed,
            (SELECT count(*) FROM webhook_deliveries d WHERE d.installation_id = i.id AND d.status = 'pending')::int AS pending
       FROM app_installations i JOIN api_apps a ON a.id = i.app_id LEFT JOIN users u ON u.id = i.installed_by
      WHERE i.status = 'active' ORDER BY i.installed_at DESC`)).rows));

  app.get('/apps/installed/:id/deliveries', clinic({ ...M, ownerOnly: true }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    return (await db.query(
      `SELECT id, event, status, attempts, last_status, last_error, created_at, sent_at, payload FROM webhook_deliveries WHERE installation_id = $1 ORDER BY id DESC LIMIT 50`, [id])).rows;
  }));

  const authQ = z.object({
    client_id: z.string().min(8).max(80), redirect_uri: z.string().url().max(500), scope: z.string().max(500).default(''),
    state: z.string().max(500).optional(), code_challenge: z.string().min(43).max(128).optional(), code_challenge_method: z.enum(['S256']).optional(),
  });
  /** Checks the request and returns what the consent screen shows. */
  async function consent(db: Db, q: z.infer<typeof authQ>) {
    const a = (await db.query(`SELECT ${APP_PUBLIC}, a.redirect_uris, a.status FROM api_apps a WHERE a.client_id = $1`, [q.client_id])).rows[0];
    if (!a || a.status !== 'certified') throw notFound('This app is not in the marketplace');
    if (!a.redirect_uris.includes(q.redirect_uri)) throw badRequest('invalid_redirect_uri', 'The return address is not registered for this app');
    const asked = q.scope ? q.scope.split(/[\s,]+/).filter(Boolean) : a.scopes;
    for (const s of asked) if (!scopeSchema.safeParse(s).success || !a.scopes.includes(s)) throw badRequest('invalid_scope', `The app cannot ask for ${s}`);
    if (q.code_challenge && q.code_challenge_method !== 'S256') throw badRequest('invalid_request', 'Only S256 code challenges are accepted');
    const { redirect_uris: _r, status: _s, ...pub } = a;
    return { app: pub, scopes: asked as string[], events: Object.entries(EVENTS).filter(([, sc]) => asked.includes(sc)).map(([e]) => e) };
  }
  app.get('/oauth/consent', clinic({ ...M, ownerOnly: true }, async (db, _ctx, req) => consent(db, authQ.parse(req.query))));

  // The owner allows: the app is installed (or its grant replaced) and gets a one-time code back at its address.
  app.post('/oauth/authorize', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const q = authQ.parse(req.body);
    const c = await consent(db, q);
    const prev = (await db.query(`SELECT id, scopes FROM app_installations WHERE app_id = $1 AND status = 'active'`, [c.app.id])).rows[0];
    const inst = prev
      ? (await db.query('UPDATE app_installations SET scopes = $2 WHERE id = $1 RETURNING id', [prev.id, c.scopes])).rows[0]
      : (await db.query('INSERT INTO app_installations (tenant_id, app_id, scopes, installed_by) VALUES ($1,$2,$3,$4) RETURNING id', [ctx.tenantId, c.app.id, c.scopes, ctx.userId])).rows[0];
    const code = token('hol_code');
    await db.query(`INSERT INTO oauth_codes (code_hash, tenant_id, installation_id, redirect_uri, code_challenge, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6))`,
      [sha(code), ctx.tenantId, inst.id, q.redirect_uri, q.code_challenge ?? null, CODE_TTL_S]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: prev ? 'app.regrant' : 'app.install', entity: 'app_installation', entityId: inst.id,
      before: prev ? { scopes: prev.scopes } : undefined, after: { app: c.app.name, scopes: c.scopes } });
    const u = new URL(q.redirect_uri);
    u.searchParams.set('code', code);
    if (q.state) u.searchParams.set('state', q.state);
    return { redirect_to: u.toString(), installation_id: inst.id };
  }));

  // Removing an app ends every token it holds at once.
  app.post('/apps/installed/:id/remove', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const i = (await db.query(`SELECT i.*, a.name FROM app_installations i JOIN api_apps a ON a.id = i.app_id WHERE i.id = $1 AND i.status = 'active'`, [id])).rows[0];
    if (!i) throw notFound('App not installed');
    await db.query(`UPDATE app_installations SET status = 'removed', removed_at = now(), removed_by = $2 WHERE id = $1`, [id, ctx.userId]);
    await db.query('UPDATE oauth_tokens SET revoked_at = now() WHERE installation_id = $1 AND revoked_at IS NULL', [id]);
    await db.query(`UPDATE webhook_deliveries SET status = 'failed', last_error = 'removed' WHERE installation_id = $1 AND status = 'pending'`, [id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'app.remove', entity: 'app_installation', entityId: id, before: { app: i.name, scopes: i.scopes } });
    return { ok: true };
  }));
}

// ───────────────────────────── The open API (FR-API-01)
const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), starting_after: z.string().uuid().optional() });
function paged<T extends { id: string }>(rows: T[], limit: number) {
  const more = rows.length > limit;
  const data = more ? rows.slice(0, limit) : rows;
  return { data, has_more: more, next_cursor: more ? data[data.length - 1].id : null };
}
const PATIENT = `p.id, p.record_no, p.first_name, p.last_name, p.mobile, p.email, p.birth_date, p.sex, p.locale, p.is_active, p.created_at`;
const APPT = `a.id, a.patient_id, a.branch_id, a.dentist_id, u.name AS dentist_name, a.chair, lower(a.during) AS starts_at, upper(a.during) AS ends_at,
  a.category, a.procedure_id, a.status, a.source, a.cancel_reason, a.created_at`;
const num = (r: Record<string, unknown>, keys: string[]) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, r[k] == null ? null : Number(r[k])])) });

export async function openApiRoutes(app: FastifyInstance) {
  app.get('/openapi.json', async () => OPENAPI);

  app.get('/me', openApi(null, async (db, ctx) => {
    const t = (await db.query('SELECT id, name FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const branches = (await db.query('SELECT id, name, city, timezone FROM branches WHERE is_active ORDER BY created_at')).rows;
    return { clinic: t, branches, scopes: ctx.scopes, installation_id: ctx.installationId };
  }));

  app.get('/patients', openApi('patients.read', async (db, _ctx, req) => {
    const q = page.extend({ q: z.string().max(80).optional(), mobile: z.string().max(20).optional(), created_since: z.string().datetime({ offset: true }).optional() }).parse(req.query);
    const rows = (await db.query(
      `SELECT ${PATIENT} FROM patients p
        WHERE ($2::uuid IS NULL OR (p.created_at, p.id) > (SELECT created_at, id FROM patients WHERE id = $2))
          AND ($3::text IS NULL OR (p.first_name || ' ' || p.last_name) ILIKE '%' || $3 || '%' OR p.record_no = $3)
          AND ($4::text IS NULL OR p.mobile = $4) AND ($5::timestamptz IS NULL OR p.created_at >= $5)
        ORDER BY p.created_at, p.id LIMIT $1`, [q.limit + 1, q.starting_after ?? null, q.q ?? null, q.mobile ?? null, q.created_since ?? null])).rows;
    return paged(rows, q.limit);
  }));
  app.get('/patients/:id', openApi('patients.read', async (db, _ctx, req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const p = (await db.query(`SELECT ${PATIENT}, array(SELECT branch_id FROM patient_branches WHERE patient_id = p.id) AS branch_ids FROM patients p WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw notFound('Patient not found');
    return p;
  }));
  app.post('/patients', openApi('patients.write', async (db, ctx, req, reply) => {
    const b = z.object({
      branch_id: z.string().uuid(), first_name: z.string().trim().min(1).max(80), last_name: z.string().trim().min(1).max(80),
      mobile: z.string().regex(/^\+?[0-9]{8,15}$/).optional(), birth_date: z.coerce.date().optional(), sex: z.enum(['M', 'F']).optional(), locale: z.enum(['ar', 'en']).default('ar'),
    }).parse(req.body);
    if (!(await db.query('SELECT 1 FROM branches WHERE id = $1 AND is_active', [b.branch_id])).rowCount) throw badRequest('invalid_branch', 'Branch not found');
    if (b.mobile && (await db.query('SELECT 1 FROM patients WHERE mobile = $1', [b.mobile])).rowCount) throw conflict('patient_exists', 'A patient with this mobile exists: look them up instead');
    const row = await createPatient(db, ctx.tenantId, b.branch_id, ctx.ent.limits, b);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'system', actorId: null, action: 'patient.create', entity: 'patient', entityId: row.id, after: { ...row, via_app: ctx.appId } });
    reply.status(201);
    return (await db.query(`SELECT ${PATIENT} FROM patients p WHERE p.id = $1`, [row.id])).rows[0];
  }));

  app.get('/appointments', openApi('appointments.read', async (db, _ctx, req) => {
    const q = page.extend({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }), patient_id: z.string().uuid().optional(), branch_id: z.string().uuid().optional() }).parse(req.query);
    if (new Date(q.to).getTime() - new Date(q.from).getTime() > 93 * 86_400_000) throw badRequest('range_too_long', 'Ask for at most 93 days at a time');
    const rows = (await db.query(
      `SELECT ${APPT} FROM appointments a JOIN users u ON u.id = a.dentist_id
        WHERE a.during && tstzrange($2, $3) AND ($4::uuid IS NULL OR a.patient_id = $4) AND ($5::uuid IS NULL OR a.branch_id = $5)
          AND ($6::uuid IS NULL OR (lower(a.during), a.id) > (SELECT lower(during), id FROM appointments WHERE id = $6))
        ORDER BY lower(a.during), a.id LIMIT $1`, [q.limit + 1, q.from, q.to, q.patient_id ?? null, q.branch_id ?? null, q.starting_after ?? null])).rows;
    return paged(rows, q.limit);
  }));
  app.get('/appointments/:id', openApi('appointments.read', async (db, _ctx, req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const a = (await db.query(`SELECT ${APPT} FROM appointments a JOIN users u ON u.id = a.dentist_id WHERE a.id = $1`, [id])).rows[0];
    if (!a) throw notFound('Appointment not found');
    return a;
  }));

  const INVOICE = `i.id, i.number, i.kind, i.patient_id, i.branch_id, i.total, i.reason, i.original_invoice_id, i.issued_at`;
  app.get('/invoices', openApi('invoices.read', async (db, _ctx, req) => {
    const q = page.extend({ patient_id: z.string().uuid().optional(), issued_since: z.string().datetime({ offset: true }).optional() }).parse(req.query);
    const rows = (await db.query(
      `SELECT ${INVOICE} FROM invoices i
        WHERE ($2::uuid IS NULL OR i.patient_id = $2) AND ($3::timestamptz IS NULL OR i.issued_at >= $3)
          AND ($4::uuid IS NULL OR (i.issued_at, i.id) > (SELECT issued_at, id FROM invoices WHERE id = $4))
        ORDER BY i.issued_at, i.id LIMIT $1`, [q.limit + 1, q.patient_id ?? null, q.issued_since ?? null, q.starting_after ?? null])).rows;
    return paged(rows.map((r) => num(r, ['total']) as typeof r), q.limit);
  }));
  app.get('/invoices/:id', openApi('invoices.read', async (db, _ctx, req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const i = (await db.query(`SELECT ${INVOICE} FROM invoices i WHERE i.id = $1`, [id])).rows[0];
    if (!i) throw notFound('Invoice not found');
    const lines = (await db.query('SELECT id, description, tooth, procedure_id, amount, posted_at FROM charges WHERE invoice_id = $1 ORDER BY posted_at', [id])).rows;
    return { ...num(i, ['total']), lines: lines.map((l) => num(l, ['amount'])) };
  }));

  // Clinical events: signed notes and procedures done. The medical history stays out of the API.
  app.get('/patients/:id/clinical', openApi('clinical.read', async (db, _ctx, req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    if (!(await db.query('SELECT 1 FROM patients WHERE id = $1', [id])).rowCount) throw notFound('Patient not found');
    const notes = (await db.query('SELECT id, appointment_id, branch_id, author_id, source, body, signed_at FROM clinical_notes WHERE patient_id = $1 ORDER BY signed_at DESC LIMIT 100', [id])).rows;
    const procedures = (await db.query(
      `SELECT c.id, c.procedure_id, pr.code, c.description, c.tooth, c.posted_at AS done_at, c.branch_id FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id
        WHERE c.patient_id = $1 AND c.procedure_id IS NOT NULL ORDER BY c.posted_at DESC LIMIT 200`, [id])).rows;
    return { notes, procedures };
  }));
}

// ───────────────────────────── Admin: register and certify apps (FR-API-02)
export async function adminAppRoutes(app: FastifyInstance) {
  const body = z.object({
    name: z.string().trim().min(2).max(80), developer: z.string().trim().min(2).max(120), website: z.string().url().max(300).nullable().default(null),
    description_ar: z.string().trim().max(1000).default(''), description_en: z.string().trim().max(1000).default(''),
    category: z.enum(['marketing', 'accounting', 'imaging', 'communication', 'analytics', 'lab', 'other']).default('other'),
    redirect_uris: z.array(z.string().url().max(500)).min(1).max(10), scopes: z.array(scopeSchema).min(1),
    webhook_url: z.string().url().max(500).nullable().default(null),
  });
  const view = `a.id, a.client_id, a.name, a.developer, a.website, a.description_ar, a.description_en, a.category, a.redirect_uris, a.scopes, a.webhook_url, a.status, a.certified_at, a.created_at,
    (SELECT count(*) FROM app_installations i WHERE i.app_id = a.id AND i.status = 'active')::int AS installs`;
  app.get('/apps', platform({}, async (db) => (await db.query(`SELECT ${view} FROM api_apps a ORDER BY a.created_at DESC`)).rows));
  app.post('/apps', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = body.parse(req.body);
    const clientId = `hol_${randomBytes(9).toString('base64url')}`;
    const secret = token('hol_cs');
    const webhookSecret = token('whsec');
    const row = (await db.query(
      `INSERT INTO api_apps (client_id, secret_hash, name, developer, website, description_ar, description_en, category, redirect_uris, scopes, webhook_url, webhook_secret)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [clientId, sha(secret), b.name, b.developer, b.website, b.description_ar, b.description_en, b.category, b.redirect_uris, b.scopes, b.webhook_url, webhookSecret])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'app.register', entity: 'api_app', entityId: row.id, after: b });
    reply.status(201);
    // The secrets are shown this once; only the client secret's hash is kept.
    return { ...(await db.query(`SELECT ${view} FROM api_apps a WHERE a.id = $1`, [row.id])).rows[0], client_secret: secret, webhook_secret: webhookSecret };
  }));
  app.put('/apps/:id', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = body.parse(req.body);
    const r = await db.query(
      `UPDATE api_apps SET name=$2, developer=$3, website=$4, description_ar=$5, description_en=$6, category=$7, redirect_uris=$8, scopes=$9, webhook_url=$10 WHERE id = $1`,
      [id, b.name, b.developer, b.website, b.description_ar, b.description_en, b.category, b.redirect_uris, b.scopes, b.webhook_url]);
    if (!r.rowCount) throw notFound('App not found');
    // A clinic never keeps more than the app may now ask for.
    await db.query(`UPDATE app_installations SET scopes = ARRAY(SELECT unnest(scopes) INTERSECT SELECT unnest($2::text[])) WHERE app_id = $1 AND status = 'active'`, [id, b.scopes]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'app.update', entity: 'api_app', entityId: id, after: b });
    return (await db.query(`SELECT ${view} FROM api_apps a WHERE a.id = $1`, [id])).rows[0];
  }));
  app.post('/apps/:id/status', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { status } = z.object({ status: z.enum(['certified', 'suspended', 'draft']) }).parse(req.body);
    const r = await db.query(`UPDATE api_apps SET status = $2, certified_at = CASE WHEN $2 = 'certified' THEN now() ELSE certified_at END WHERE id = $1`, [id, status]);
    if (!r.rowCount) throw notFound('App not found');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: `app.${status}`, entity: 'api_app', entityId: id });
    return (await db.query(`SELECT ${view} FROM api_apps a WHERE a.id = $1`, [id])).rows[0];
  }));
  app.post('/apps/:id/rotate-secret', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const secret = token('hol_cs');
    const r = await db.query('UPDATE api_apps SET secret_hash = $2 WHERE id = $1', [id, sha(secret)]);
    if (!r.rowCount) throw notFound('App not found');
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'app.rotate_secret', entity: 'api_app', entityId: id });
    return { client_secret: secret };
  }));
}
