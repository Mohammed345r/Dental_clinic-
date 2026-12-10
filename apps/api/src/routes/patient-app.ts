/**
 * The patient app's API (FRD 17), under /v1/patient.
 *
 * One account per mobile number for every HOLOOL clinic, signed in with a one-time code (FR-MOB-01). The
 * account opens clinic records through patient_links: its own record in each clinic it joined (invitation
 * link or QR from the clinic, or booking: FR-MOB-02), and the records of family members it pays for
 * (FR-MOB-03/05, FR-FAM-01). Every per-clinic call names a link (/p/:link/...), runs inside that clinic's
 * tenant transaction, and only offers what the clinic's package includes (17.2).
 *
 * The patient's own medical entries (FR-MED-03/04) live on the account and are copied, marked
 * patient-reported, into the clinics the patient shares their file with (FR-MED-05/06); the clinic's AI
 * checks read them from there (FR-MED-07/08).
 */
import { afterBooking } from '../services/intelligence.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { wallClock } from '../domain/time.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { rateLimit } from '../lib/rate-limit.js';
import { storage } from '../lib/storage.js';
import { signToken, verifyToken } from '../lib/tokens.js';
import { tenantEntitlements, type Entitlements } from '../services/access.js';
import { AiUnavailable, aiProvider, logUsage } from '../services/ai.js';
import { newReferralCode, pointsBalance, tagReferral } from '../services/loyalty.js';
import { scheduleVisitMessages, sendNow } from '../services/outbox.js';
import { createPatient, linkPatientToBranch } from '../services/patients.js';
import { walletBalance, walletMove } from '../services/wallet.js';
import { receive, threadForPatient } from '../services/inbox.js';
import { account as patientAccount } from './billing.js';
import { applyReply, bookableBranch, bookableDentists, bookableProcedure, publicVisit, slotsFor, VISIT } from './engagement.js';
import { fileUrl } from './images.js';
import { acceptBody, acceptPlan, planView } from './plans.js';
import { rxView } from './rx.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const r2 = (n: number) => Math.round(n * 100) / 100;
const mobileSchema = z.string().trim().regex(/^\+[0-9]{8,15}$/, 'Mobile in international format, e.g. +201001234567');

/** What the app shows for a clinic, by the module behind it (17.2). */
const FEATURES: Record<string, string> = {
  booking: 'ENG-BOOK', file: 'PLT-HIS', medications: 'CLN-RX', consents: 'CLN-RX', plans: 'TPL-PLAN', payments: 'RCM-BILL',
  wallet: 'LOY-WALLET', family: 'LOY-FAMILY', referrals: 'LOY-REFER', images: 'IMG-CLOUD', chat: 'LOY-INBOX',
};
const featuresOf = (ent: Entitlements) => ent.access === 'none' ? [] : Object.entries(FEATURES).filter(([, m]) => ent.modules.has(m)).map(([f]) => f);

// ───────────────────────────── Sessions

interface Acct { id: string; mobile: string; name: string | null; locale: 'ar' | 'en'; sid: string }

async function accountFrom(req: FastifyRequest): Promise<Acct> {
  const h = req.headers.authorization;
  const claims = h?.startsWith('Bearer ') ? await verifyToken(h.slice(7)) : null;
  if (!claims || claims.kind !== 'patient') throw unauthorized();
  const a = await withPlatform(async (db) => {
    const r = (await db.query(
      `SELECT a.id, a.mobile, a.name, a.locale FROM patient_sessions s JOIN patient_accounts a ON a.id = s.account_id
        WHERE s.id = $1 AND s.account_id = $2 AND s.revoked_at IS NULL`, [claims.sid, claims.sub])).rows[0];
    if (r) await db.query('UPDATE patient_sessions SET last_seen_at = now() WHERE id = $1', [claims.sid]);
    return r;
  });
  if (!a) throw unauthorized('Session ended');
  return { ...a, sid: claims.sid };
}
const patient = <T>(h: (a: Acct, req: FastifyRequest, reply: FastifyReply) => Promise<T>) =>
  async (req: FastifyRequest, reply: FastifyReply) => h(await accountFrom(req), req, reply);

interface Link { id: string; tenant_id: string; patient_id: string; relation: 'self' | 'family'; share_medical: boolean }
interface Ctx { a: Acct; link: Link; ent: Entitlements }

/** One clinic record the account may open, inside that clinic's transaction, if the clinic offers `feature`. */
function profile<T>(feature: keyof typeof FEATURES | null, h: (db: Db, c: Ctx, req: FastifyRequest, reply: FastifyReply) => Promise<T>, opts: { write?: boolean } = {}) {
  return patient(async (a, req, reply) => {
    const { link: id } = req.params as { link: string };
    if (!z.string().uuid().safeParse(id).success) throw notFound('Profile not found');
    const link = (await withPlatform((db) => db.query(
      'SELECT id, tenant_id, patient_id, relation, share_medical FROM patient_links WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL', [id, a.id]))).rows[0] as Link | undefined;
    if (!link) throw notFound('Profile not found');
    return withTenant(link.tenant_id, async (db) => {
      const ent = await tenantEntitlements(db, link.tenant_id);
      if (ent.access === 'none') throw forbidden('clinic_unavailable', 'This clinic is not on HOLOOL any more');
      if (opts.write && ent.access !== 'full') throw forbidden('clinic_read_only', 'The clinic cannot take changes from the app right now');
      if (feature && !ent.modules.has(FEATURES[feature])) throw forbidden('feature_unavailable', 'Your clinic does not offer this in the app', { feature });
      return h(db, { a, link, ent }, req, reply);
    });
  });
}

// ───────────────────────────── Linking records to the account

/** A payer's account also opens the family members' records (FR-FAM-01, FR-MOB-03); kept in step on every read. */
async function syncFamilyLinks(accountId: string) {
  const selfs = (await withPlatform((db) => db.query(
    `SELECT l.tenant_id, l.patient_id FROM patient_links l WHERE l.account_id = $1 AND l.relation = 'self' AND l.revoked_at IS NULL`, [accountId]))).rows;
  for (const s of selfs) {
    await withTenant(s.tenant_id, async (db) => {
      const members = (await db.query(
        `SELECT m.id FROM families f JOIN patients m ON m.family_id = f.id WHERE f.payer_patient_id = $1 AND m.id <> $1 AND m.is_active`, [s.patient_id])).rows.map((r) => r.id);
      await db.query(
        `UPDATE patient_links SET revoked_at = now() WHERE account_id = $1 AND tenant_id = $2 AND relation = 'family' AND revoked_at IS NULL AND NOT (patient_id = ANY($3::uuid[]))`,
        [accountId, s.tenant_id, members]);
      for (const m of members) {
        await db.query(
          `INSERT INTO patient_links (tenant_id, account_id, patient_id, relation, linked_via) SELECT $1,$2,$3,'family','family'
            WHERE NOT EXISTS (SELECT 1 FROM patient_links WHERE account_id = $2 AND patient_id = $3 AND revoked_at IS NULL)`, [s.tenant_id, accountId, m]);
      }
    });
  }
}

async function linkSelf(db: Db, tenantId: string, accountId: string, patientId: string, via: 'invite' | 'booking') {
  const r = (await db.query(
    `INSERT INTO patient_links (tenant_id, account_id, patient_id, relation, linked_via) SELECT $1,$2,$3,'self',$4
      WHERE NOT EXISTS (SELECT 1 FROM patient_links WHERE account_id = $2 AND patient_id = $3 AND revoked_at IS NULL) RETURNING id`,
    [tenantId, accountId, patientId, via])).rows[0];
  if (r) await audit(db, { tenantId, actorKind: 'patient', actorId: patientId, action: 'patient_app.link', entity: 'patient', entityId: patientId, after: { via } });
  return r?.id ?? (await db.query('SELECT id FROM patient_links WHERE account_id = $1 AND patient_id = $2 AND revoked_at IS NULL', [accountId, patientId])).rows[0].id;
}

// ───────────────────────────── The patient's own entries, copied to the clinics they share with

const ENTRY_KINDS = ['condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination'] as const;
const entryBody = z.object({
  kind: z.enum(ENTRY_KINDS),
  label: z.string().trim().min(1).max(200),
  term: z.string().trim().max(60).optional(),
  detail: z.string().trim().max(2000).optional(),
  severity: z.enum(['low', 'moderate', 'high']).nullable().optional(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  data: z.object({ value: z.string().max(60).optional(), unit: z.string().max(30).optional(), reference_range: z.string().max(60).optional(),
    reaction: z.string().max(200).optional(), dental_alert: z.string().max(400).optional() }).default({}),
  file_ref: z.string().max(200).optional(),          // from /entries/read
  via_ai: z.boolean().default(false),
  subject_link: z.string().uuid().optional(),         // a family member's profile
});
const normTerm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '').slice(0, 60) || 'other';

/** Bring every linked clinic's copy of the account's entries in line with the file (FR-MED-05/06). */
async function syncEntries(accountId: string, reactivate: string[] = []) {
  const { links, entries } = await withPlatform(async (db) => ({
    links: (await db.query('SELECT id, tenant_id, patient_id, relation, share_medical FROM patient_links WHERE account_id = $1 AND revoked_at IS NULL', [accountId])).rows as Link[],
    entries: (await db.query('SELECT * FROM patient_entries WHERE account_id = $1 AND deleted_at IS NULL AND NOT hidden', [accountId])).rows,
  }));
  for (const l of links) {
    const want = entries.filter((e) => e.subject_patient_id ? e.subject_patient_id === l.patient_id : l.relation === 'self' && l.share_medical);
    await withTenant(l.tenant_id, async (db) => {
      await db.query(
        `UPDATE medical_items SET is_active = false WHERE patient_id = $1 AND patient_entry_id IS NOT NULL AND is_active AND NOT (patient_entry_id = ANY($2::uuid[]))`,
        [l.patient_id, want.map((e) => e.id)]);
      for (const e of want) {
        const data = { ...e.data, entry_date: e.entry_date, file: e.file_name, via_ai: e.via_ai };
        await db.query(
          `INSERT INTO medical_items (tenant_id, patient_id, kind, term, label, detail, severity, source, recorded_by, patient_entry_id, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'patient',$8,$9,$10)
           ON CONFLICT (patient_entry_id, patient_id) WHERE patient_entry_id IS NOT NULL DO UPDATE
             SET kind = EXCLUDED.kind, term = EXCLUDED.term, label = EXCLUDED.label, detail = EXCLUDED.detail, severity = EXCLUDED.severity, data = EXCLUDED.data,
                 is_active = medical_items.is_active OR $11,
                 verified_by = CASE WHEN medical_items.label = EXCLUDED.label AND medical_items.detail IS NOT DISTINCT FROM EXCLUDED.detail THEN medical_items.verified_by END`,
          [l.tenant_id, l.patient_id, e.kind, e.term, e.label, e.detail, e.severity, accountId, e.id, JSON.stringify(data), reactivate.includes(e.id)]);
      }
    });
  }
}

// ───────────────────────────── Routes

export async function patientAppRoutes(app: FastifyInstance) {
  app.addContentTypeParser(['application/octet-stream', 'application/pdf', 'image/jpeg', 'image/png', 'application/dicom'],
    { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  // ── Sign-in by one-time code (FR-MOB-01)
  app.post('/auth/start', async (req) => {
    const b = z.object({ mobile: mobileSchema, locale: z.enum(['ar', 'en']).default('ar') }).parse(req.body);
    rateLimit(`p-otp:${b.mobile}`, 5, 60 * 60_000);
    rateLimit(`p-otp-ip:${req.ip}`, 20, 60 * 60_000);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const token = randomBytes(24).toString('base64url');
    await withPlatform((db) => db.query(
      `INSERT INTO patient_otps (mobile, token_hash, code_hash, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')`, [b.mobile, sha(token), sha(code)]));
    await sendNow({ channel: 'sms', to: b.mobile, text: b.locale === 'ar' ? `كود الدخول لتطبيق HOLOOL: ${code}. صالح 10 دقايق. ماتديهوش لحد.` : `Your HOLOOL code: ${code}. Valid for 10 minutes. Do not share it.` });
    return { challenge: token, to: `${b.mobile.slice(0, 4)}•••••${b.mobile.slice(-3)}` };
  });

  app.post('/auth/verify', async (req) => {
    const b = z.object({ challenge: z.string().min(10).max(100), code: z.string().regex(/^\d{6}$/), device: z.string().max(200).optional(), locale: z.enum(['ar', 'en']).optional() }).parse(req.body);
    const out = await withPlatform(async (db) => {
      const ch = (await db.query('SELECT * FROM patient_otps WHERE token_hash = $1 FOR UPDATE', [sha(b.challenge)])).rows[0];
      if (!ch || ch.used_at || new Date(ch.expires_at) < new Date() || ch.attempts >= 5) return { error: 'code_expired' as const };
      if (ch.code_hash !== sha(b.code)) {
        await db.query('UPDATE patient_otps SET attempts = attempts + 1 WHERE id = $1', [ch.id]);
        return { error: 'wrong_code' as const };
      }
      await db.query('UPDATE patient_otps SET used_at = now() WHERE id = $1', [ch.id]);
      const acct = (await db.query(
        `INSERT INTO patient_accounts (mobile, locale) VALUES ($1, $2) ON CONFLICT (mobile) DO UPDATE SET mobile = EXCLUDED.mobile RETURNING id, (xmax = 0) AS created`,
        [ch.mobile, b.locale ?? 'ar'])).rows[0];
      const s = (await db.query('INSERT INTO patient_sessions (account_id, device) VALUES ($1,$2) RETURNING id', [acct.id, b.device ?? null])).rows[0];
      return { token: await signToken({ sid: s.id, sub: acct.id, kind: 'patient' }), created: acct.created as boolean };
    });
    if ('error' in out) throw badRequest(out.error!, out.error === 'wrong_code' ? 'The code is not right' : 'The code expired; ask for a new one');
    return out;
  });

  app.post('/auth/logout', patient(async (a) => {
    await withPlatform((db) => db.query('UPDATE patient_sessions SET revoked_at = now() WHERE id = $1', [a.sid]));
    return { ok: true };
  }));

  // ── The account and its profiles (FR-MOB-02/03)
  app.get('/me', patient(async (a) => {
    await syncFamilyLinks(a.id);
    const links = (await withPlatform((db) => db.query(
      `SELECT l.id, l.tenant_id, l.patient_id, l.relation, l.share_medical, t.name AS clinic, t.slug, t.currency,
              p.first_name, p.last_name, p.record_no, p.birth_date, f.payer_patient_id = p.id AS is_payer
         FROM patient_links l JOIN tenants t ON t.id = l.tenant_id JOIN patients p ON p.id = l.patient_id LEFT JOIN families f ON f.id = p.family_id
        WHERE l.account_id = $1 AND l.revoked_at IS NULL ORDER BY t.name, l.relation DESC, p.first_name`, [a.id]))).rows;
    const ents = new Map<string, Entitlements>();
    for (const l of links) if (!ents.has(l.tenant_id)) ents.set(l.tenant_id, await withPlatform((db) => tenantEntitlements(db, l.tenant_id)));
    return {
      account: { id: a.id, mobile: a.mobile, name: a.name, locale: a.locale },
      profiles: links.filter((l) => ents.get(l.tenant_id)!.access !== 'none').map((l) => ({
        id: l.id, clinic: l.clinic, slug: l.slug, currency: l.currency, relation: l.relation, is_payer: !!l.is_payer, share_medical: l.share_medical,
        name: `${l.first_name} ${l.last_name}`, first_name: l.first_name, record_no: l.record_no, birth_date: l.birth_date,
        features: featuresOf(ents.get(l.tenant_id)!), read_only: ents.get(l.tenant_id)!.access !== 'full',
      })),
    };
  }));

  app.patch('/me', patient(async (a, req) => {
    const b = z.object({ name: z.string().trim().min(1).max(120).optional(), locale: z.enum(['ar', 'en']).optional() }).parse(req.body);
    await withPlatform((db) => db.query('UPDATE patient_accounts SET name = coalesce($2, name), locale = coalesce($3, locale) WHERE id = $1', [a.id, b.name ?? null, b.locale ?? null]));
    return { ok: true };
  }));

  // Invitation link or QR the clinic made for this patient's record (FR-MOB-02).
  app.post('/join/:token', patient(async (a, req) => {
    const { token } = req.params as { token: string };
    const inv = (await withPlatform((db) => db.query(
      `UPDATE patient_invites SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING tenant_id, patient_id`, [sha(token)]))).rows[0];
    if (!inv) throw notFound('This invitation is not valid any more; ask the clinic for a new one');
    const id = await withTenant(inv.tenant_id, (db) => linkSelf(db, inv.tenant_id, a.id, inv.patient_id, 'invite'));
    await syncFamilyLinks(a.id);
    await syncEntries(a.id);
    return { profile: id };
  }));

  // The clinic's own QR at reception: join as a new or existing patient (matched by verified mobile and first name).
  app.get('/clinics/:slug', patient(async (_a, req) => {
    const t = (await withPlatform((db) => db.query("SELECT id, name, slug FROM tenants WHERE slug = $1 AND kind = 'clinic'", [(req.params as { slug: string }).slug]))).rows[0];
    if (!t) throw notFound('Clinic not found');
    const ent = await withPlatform((db) => tenantEntitlements(db, t.id));
    if (!ent.modules.has('ENG-BOOK') || ent.access !== 'full') throw forbidden('app_closed', 'This clinic does not use the patient app');
    return { name: t.name, slug: t.slug };
  }));
  app.post('/clinics/:slug/join', patient(async (a, req) => {
    const b = z.object({ first_name: z.string().trim().min(1).max(80), last_name: z.string().trim().min(1).max(80), ref: z.string().trim().max(20).optional(),
      locale: z.enum(['ar', 'en']).default('ar') }).parse(req.body);
    const t = (await withPlatform((db) => db.query("SELECT id FROM tenants WHERE slug = $1 AND kind = 'clinic'", [(req.params as { slug: string }).slug]))).rows[0];
    if (!t) throw notFound('Clinic not found');
    const id = await withTenant(t.id, async (db) => {
      const ent = await tenantEntitlements(db, t.id);
      if (!ent.modules.has('ENG-BOOK') || ent.access !== 'full') throw forbidden('app_closed', 'This clinic does not use the patient app');
      const p = await findOrCreatePatient(db, t.id, ent, a, b);
      return linkSelf(db, t.id, a.id, p.id, 'booking');
    });
    await syncFamilyLinks(a.id);
    await syncEntries(a.id);
    return { profile: id };
  }));

  // ── Home (per profile)
  app.get('/p/:link/home', profile(null, async (db, c) => {
    const p = (await db.query('SELECT first_name, last_name, record_no FROM patients WHERE id = $1', [c.link.patient_id])).rows[0];
    const visits = (await db.query(`${VISIT} WHERE a.patient_id = $1 AND upper(a.during) > now() AND a.status IN ('booked', 'confirmed', 'arrived', 'in_chair') ORDER BY lower(a.during) LIMIT 3`, [c.link.patient_id])).rows;
    const has = (m: string) => c.ent.modules.has(m);
    return {
      patient: p, features: featuresOf(c.ent),
      next: visits.map((v) => ({ id: v.id, ...publicVisit(v) })),
      balance: has('RCM-BILL') ? (await patientAccount(db, c.link.patient_id)).totals.balance : null,
      wallet: has('LOY-WALLET') ? await walletBalance(db, c.link.patient_id) : null,
      points: has('LOY-FAMILY') ? await pointsBalance(db, c.link.patient_id) : null,
      pending: {
        consents: has('CLN-RX') ? (await db.query('SELECT count(*)::int AS n FROM consents WHERE patient_id = $1 AND signed_at IS NULL AND link_token IS NOT NULL', [c.link.patient_id])).rows[0].n : 0,
        plans: has('TPL-PLAN') ? (await db.query(`SELECT count(*)::int AS n FROM treatment_plans WHERE patient_id = $1 AND status = 'presented'`, [c.link.patient_id])).rows[0].n : 0,
      },
    };
  }));

  // ── Chat with the clinic (FRD 17, LOY-INBOX): joins the patient's thread in the clinic's inbox.
  const chatMessages = async (db: Db, patientId: string) => {
    const c = (await db.query('SELECT id FROM conversations WHERE patient_id = $1', [patientId])).rows[0];
    if (!c) return [];
    return (await db.query(
      `SELECT m.id::text AS id, m.kind, m.channel, m.body, CASE WHEN m.author_kind = 'agent' THEN m.author_name END AS author_name, m.author_kind, m.created_at
         FROM conversation_messages m WHERE m.conversation_id = $1 AND m.kind IN ('in', 'out') ORDER BY m.id DESC LIMIT 100`, [c.id])).rows.reverse();
  };
  app.get('/p/:link/chat', profile('chat', async (db, c) => ({ messages: await chatMessages(db, c.link.patient_id) })));
  app.post('/p/:link/chat', profile('chat', async (db, c, req, reply) => {
    const b = z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body);
    rateLimit(`app-chat:${c.a.id}`, 30, 10 * 60_000);
    await threadForPatient(db, c.link.tenant_id, c.link.patient_id);
    await receive(db, { tenantId: c.link.tenant_id, channel: 'app', text: b.text, patientId: c.link.patient_id, name: c.a.name ?? undefined });
    reply.status(201);
    return { messages: await chatMessages(db, c.link.patient_id) };
  }, { write: true }));

  // ── Visits and booking (ENG-BOOK)
  app.get('/p/:link/visits', profile(null, async (db, c) => (await db.query(
    `${VISIT} WHERE a.patient_id = $1 ORDER BY lower(a.during) DESC LIMIT 50`, [c.link.patient_id])).rows.map((v) => ({
    id: v.id, ...publicVisit(v), can_change: ['booked', 'confirmed'].includes(v.status) && new Date(v.starts_at) > new Date(),
  }))));

  app.post('/p/:link/visits/:id/:action', profile('booking', async (db, c, req) => {
    const { id, action } = req.params as { id: string; action: string };
    if (action !== 'cancel' && action !== 'reschedule' && action !== 'confirm') throw notFound();
    const v = (await db.query(`${VISIT} WHERE a.id = $1 AND a.patient_id = $2`, [id, c.link.patient_id])).rows[0];
    if (!v) throw notFound('Visit not found');
    await applyReply(db, v, action, 'link');
    const after = (await db.query(`${VISIT} WHERE a.id = $1`, [id])).rows[0];
    return { id, ...publicVisit(after) };
  }, { write: true }));

  app.get('/p/:link/booking', profile('booking', async (db) => {
    const branches = (await db.query(`SELECT id, name, city, timezone, online_booking FROM branches WHERE is_active AND (online_booking->>'enabled')::boolean ORDER BY created_at`)).rows;
    const services = (await db.query(
      `SELECT pr.id, pr.name_ar, pr.name_en, pr.category, pr.default_minutes, pl.branch_id, pl.price
         FROM procedures pr JOIN price_list pl ON pl.procedure_id = pr.id WHERE pr.is_active AND pr.online_bookable ORDER BY pr.category, pr.name_en`)).rows;
    return Promise.all(branches.map(async (b) => ({
      id: b.id, name: b.name, city: b.city, timezone: b.timezone, horizon_days: b.online_booking.horizon_days,
      services: services.filter((s) => s.branch_id === b.id).map(({ branch_id: _b, ...s }) => s),
      dentists: (await bookableDentists(db, b.id)).map(({ id, name, specialty }) => ({ id, name, specialty })),
    })));
  }));

  app.get('/p/:link/booking/slots', profile('booking', async (db, _c, req) => {
    const q = z.object({ branch_id: z.string().uuid(), procedure_id: z.string().uuid(), dentist_id: z.string().uuid().optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
    const b = await bookableBranch(db, q.branch_id);
    const p = await bookableProcedure(db, q.procedure_id);
    const slots = await slotsFor(db, b, p, q.date, q.dentist_id);
    const seen = new Set<string>();
    return slots.filter((s) => q.dentist_id || (!seen.has(s.starts_at) && seen.add(s.starts_at))).map(({ starts_at, dentist_id, dentist_name }) => ({ starts_at, dentist_id, dentist_name }));
  }));

  app.post('/p/:link/booking', profile('booking', async (db, c, req, reply) => {
    const b = z.object({ branch_id: z.string().uuid(), procedure_id: z.string().uuid(), dentist_id: z.string().uuid().optional(), starts_at: z.coerce.date(),
      replaces: z.string().uuid().optional() }).parse(req.body);
    rateLimit(`p-book:${c.a.id}`, 10, 60 * 60_000);
    const br = await bookableBranch(db, b.branch_id);
    const p = await bookableProcedure(db, b.procedure_id);
    const slot = (await slotsFor(db, br, p, wallClock(b.starts_at, br.timezone).ymd, b.dentist_id)).find((s) => s.starts_at === b.starts_at.toISOString());
    if (!slot) throw conflict('slot_taken', 'This time is no longer free. Please pick another.');
    // Rescheduling from the app: book the new time, then cancel the old one in the same transaction.
    if (b.replaces) {
      const old = (await db.query(`${VISIT} WHERE a.id = $1 AND a.patient_id = $2`, [b.replaces, c.link.patient_id])).rows[0];
      if (!old) throw notFound('Visit not found');
      await applyReply(db, old, 'cancel', 'link');
    }
    await linkPatientToBranch(db, c.link.tenant_id, c.link.patient_id, br.id);
    const end = new Date(b.starts_at.getTime() + p.default_minutes * 60_000);
    const id = (await db.query(
      `INSERT INTO appointments (tenant_id, branch_id, patient_id, dentist_id, chair, during, category, procedure_id, source, reply_token)
       VALUES ($1,$2,$3,$4,$5,tstzrange($6,$7),$8,$9,'online',$10) RETURNING id`,
      [c.link.tenant_id, br.id, c.link.patient_id, slot.dentist_id, slot.chair, b.starts_at, end, p.category, p.id, randomBytes(18).toString('base64url')])).rows[0].id;
    if (c.ent.modules.has('ENG-REM')) await scheduleVisitMessages(db, id);
    await afterBooking(db, id, c.ent);
    await audit(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: c.link.patient_id, action: 'appointment.book_app', entity: 'appointment', entityId: id,
      after: { branch: br.id, dentist: slot.dentist_id, starts_at: b.starts_at, procedure: p.id, replaces: b.replaces ?? null } });
    reply.status(201);
    return { id, ...publicVisit((await db.query(`${VISIT} WHERE a.id = $1`, [id])).rows[0]) };
  }, { write: true }));

  // ── Medical file as the clinic keeps it (FR-MED-01/02), and the patient's own entries
  app.get('/p/:link/file', profile('file', async (db, c) => {
    const pid = c.link.patient_id;
    const items = (await db.query(
      `SELECT m.id, m.kind, m.label, m.detail, m.severity, m.source, m.recorded_at, m.data, m.patient_entry_id, m.verified_by IS NOT NULL AS verified
         FROM medical_items m WHERE m.patient_id = $1 AND m.is_active AND m.kind <> 'note' ORDER BY m.kind, m.recorded_at DESC`, [pid])).rows;
    const notes = (await db.query(
      `SELECT n.id, n.body, n.signed_at, u.name AS dentist FROM clinical_notes n JOIN users u ON u.id = n.author_id
        WHERE n.patient_id = $1 AND n.shared_with_patient AND n.signed_at IS NOT NULL ORDER BY n.signed_at DESC LIMIT 30`, [pid])).rows;
    const images = c.ent.modules.has('IMG-CLOUD') ? (await db.query(
      `SELECT id, kind, taken_at, teeth, format, preview_key IS NOT NULL AS has_preview FROM images WHERE patient_id = $1 AND deleted_at IS NULL ORDER BY taken_at DESC LIMIT 60`, [pid])).rows
      .map((i) => ({ ...i, thumb: i.has_preview ? fileUrl(i.id, 'thumb') : null, preview: i.has_preview ? fileUrl(i.id, 'preview') : null })) : [];
    await audit(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: pid, action: 'patient_app.read_file', entity: 'patient', entityId: pid });
    return { clinic: items.filter((i) => i.source === 'clinic'), reported: items.filter((i) => i.source === 'patient'), notes, images };
  }));

  app.get('/entries', patient(async (a, req) => {
    const { subject } = z.object({ subject: z.string().uuid().optional() }).parse(req.query);
    const subj = subject ? await subjectOf(a, subject) : null;
    return (await withPlatform((db) => db.query(
      `SELECT id, kind, term, label, detail, severity, data, entry_date, file_name, file_type, via_ai, hidden, created_at
         FROM patient_entries WHERE account_id = $1 AND deleted_at IS NULL AND subject_patient_id IS NOT DISTINCT FROM $2 ORDER BY kind, coalesce(entry_date, created_at::date) DESC`,
      [a.id, subj?.patient_id ?? null]))).rows;
  }));

  // FR-MED-04: read an uploaded file into proposed entries; nothing is saved until the patient confirms.
  app.post('/entries/read', patient(async (a, req) => {
    const q = z.object({ name: z.string().min(1).max(200) }).parse(req.query);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('empty_file', 'Send the file as the request body');
    rateLimit(`p-read:${a.id}`, 20, 24 * 60 * 60_000);
    const type = String(req.headers['content-type'] ?? 'application/octet-stream');
    const ref = `${randomUUID()}`;
    await storage.put(`patients/${a.id}/uploads/${ref}`, req.body, type);
    await withPlatform((db) => db.query('UPDATE patient_accounts SET locale = locale WHERE id = $1', [a.id]));
    const ai = aiProvider();
    const readable = type === 'application/pdf' || type.startsWith('image/');
    if (!ai || !readable) return { file_ref: `${ref}|${q.name}|${type}`, summary: null, entries: [], ai: false };
    try {
      const r = await ai.readHealthDocument({ body: req.body, type, name: q.name, locale: a.locale });
      await withPlatform((db) => logUsage(db, { tenantId: null, feature: 'patient_document', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens }));
      return { file_ref: `${ref}|${q.name}|${type}`, summary: r.summary, entries: r.entries, ai: true };
    } catch (e) {
      if (e instanceof AiUnavailable) return { file_ref: `${ref}|${q.name}|${type}`, summary: null, entries: [], ai: false };
      req.log.warn({ err: e }, 'patient document read failed');
      return { file_ref: `${ref}|${q.name}|${type}`, summary: null, entries: [], ai: false };
    }
  }));

  app.post('/entries', patient(async (a, req, reply) => {
    const list = z.object({ entries: z.array(entryBody).min(1).max(40) }).parse(req.body).entries;
    const ids: string[] = [];
    for (const b of list) {
      const subj = b.subject_link ? await subjectOf(a, b.subject_link) : null;
      let file: { key: string; name: string; type: string } | null = null;
      if (b.file_ref) {
        const [ref, name, type] = b.file_ref.split('|');
        if (!z.string().uuid().safeParse(ref).success) throw badRequest('bad_file', 'Upload the file again');
        file = { key: `patients/${a.id}/uploads/${ref}`, name: name ?? 'file', type: type ?? 'application/octet-stream' };
      }
      const row = (await withPlatform((db) => db.query(
        `INSERT INTO patient_entries (account_id, subject_tenant_id, subject_patient_id, kind, term, label, detail, severity, data, entry_date, file_key, file_name, file_type, via_ai)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [a.id, subj?.tenant_id ?? null, subj?.patient_id ?? null, b.kind, normTerm(b.term || b.label), b.label, b.detail ?? null, b.severity ?? null,
         JSON.stringify(b.data), b.entry_date ?? null, file?.key ?? null, file?.name ?? null, file?.type ?? null, b.via_ai]))).rows[0];
      ids.push(row.id);
    }
    await syncEntries(a.id, ids);
    reply.status(201);
    return { ids };
  }));

  app.patch('/entries/:id', patient(async (a, req) => {
    const { id } = req.params as { id: string };
    const b = entryBody.partial().extend({ hidden: z.boolean().optional() }).parse(req.body);
    const r = await withPlatform((db) => db.query(
      `UPDATE patient_entries SET label = coalesce($3, label), detail = coalesce($4, detail), severity = coalesce($5, severity), hidden = coalesce($6, hidden),
              entry_date = coalesce($7, entry_date), data = CASE WHEN $8::jsonb IS NULL THEN data ELSE $8::jsonb END
        WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL RETURNING id`,
      [id, a.id, b.label ?? null, b.detail ?? null, b.severity ?? null, b.hidden ?? null, b.entry_date ?? null, b.data ? JSON.stringify(b.data) : null]));
    if (!r.rowCount) throw notFound('Entry not found');
    await syncEntries(a.id, b.hidden === false ? [id] : []);
    return { ok: true };
  }));

  app.delete('/entries/:id', patient(async (a, req) => {
    const r = await withPlatform((db) => db.query('UPDATE patient_entries SET deleted_at = now() WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL', [(req.params as { id: string }).id, a.id]));
    if (!r.rowCount) throw notFound('Entry not found');
    await syncEntries(a.id);
    return { ok: true };
  }));

  app.get('/entries/:id/file', patient(async (a, req, reply) => {
    const e = (await withPlatform((db) => db.query('SELECT file_key, file_name, file_type FROM patient_entries WHERE id = $1 AND account_id = $2 AND file_key IS NOT NULL', [(req.params as { id: string }).id, a.id]))).rows[0];
    if (!e) throw notFound('File not found');
    reply.header('content-type', e.file_type).header('content-disposition', `inline; filename="${encodeURIComponent(e.file_name)}"`);
    return reply.send(await storage.get(e.file_key));
  }));

  // ── Medications, plans, consents
  app.get('/p/:link/medications', profile('medications', async (db, c) => {
    const ids = (await db.query(`SELECT id FROM prescriptions WHERE patient_id = $1 AND status = 'signed' ORDER BY signed_at DESC LIMIT 30`, [c.link.patient_id])).rows;
    return Promise.all(ids.map((r) => rxView(db, r.id)));
  }));

  app.get('/p/:link/plans', profile('plans', async (db, c) => {
    const ids = (await db.query(`SELECT id FROM treatment_plans WHERE patient_id = $1 AND status IN ('presented', 'accepted', 'in_progress', 'completed') ORDER BY created_at DESC LIMIT 20`, [c.link.patient_id])).rows;
    return Promise.all(ids.map((r) => planView(db, r.id)));
  }));

  app.post('/p/:link/plans/:planId/accept', profile('plans', async (db, c, req) => {
    const { planId } = req.params as { planId: string };
    const p = (await db.query('SELECT patient_id, status FROM treatment_plans WHERE id = $1', [planId])).rows[0];
    if (!p || p.patient_id !== c.link.patient_id) throw notFound('Plan not found');
    if (p.status !== 'presented') throw conflict('invalid_transition', 'Ask the clinic to share this plan with you first');
    const b = acceptBody.parse({ ...(req.body as object), device: 'patient app' });
    return acceptPlan(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: c.link.patient_id }, planId, b, 'app');
  }, { write: true }));

  app.get('/p/:link/consents', profile('consents', async (db, c) => (await db.query(
    `SELECT c.id, t.title_ar, t.title_en, c.created_at, c.signed_at, CASE WHEN c.signed_at IS NULL THEN c.link_token END AS token
       FROM consents c JOIN consent_templates t ON t.id = c.template_id WHERE c.patient_id = $1 ORDER BY c.created_at DESC LIMIT 30`, [c.link.patient_id])).rows));

  // ── Money: account, wallet, family, referrals
  app.get('/p/:link/account', profile('payments', async (db, c) => patientAccount(db, c.link.patient_id)));

  app.get('/p/:link/wallet', profile('wallet', async (db, c) => ({
    ...(await walletBalance(db, c.link.patient_id)),
    points: c.ent.modules.has('LOY-FAMILY') ? await pointsBalance(db, c.link.patient_id) : null,
    movements: (await db.query(
      `SELECT id, kind, amount, status, note, created_at FROM wallet_movements WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 100`, [c.link.patient_id])).rows
      .map((m) => ({ ...m, amount: Number(m.amount), note: m.kind === 'referral' ? null : m.note })),
  })));

  app.get('/p/:link/family', profile('family', async (db, c) => {
    const f = (await db.query('SELECT f.id, f.name, f.payer_patient_id FROM patients p JOIN families f ON f.id = p.family_id WHERE p.id = $1', [c.link.patient_id])).rows[0];
    if (!f) return { family: null, members: [] };
    const payer = f.payer_patient_id === c.link.patient_id;
    const members = (await db.query('SELECT id, first_name, last_name FROM patients WHERE family_id = $1 AND is_active ORDER BY first_name', [f.id])).rows;
    return {
      family: { name: f.name, payer },
      members: await Promise.all(members.map(async (m) => ({
        first_name: m.first_name, last_name: m.last_name, is_payer: m.id === f.payer_patient_id, me: m.id === c.link.patient_id,
        // FR-FAM-01: only the payer sees the members' balances.
        ...(payer || m.id === c.link.patient_id ? {
          balance: c.ent.modules.has('RCM-BILL') ? (await patientAccount(db, m.id)).totals.balance : null,
          wallet: (await walletBalance(db, m.id)).available, points: (await pointsBalance(db, m.id)).points,
        } : {}),
      }))),
    };
  }));

  // FR-FAM-05: move wallet money between family members; recorded on both wallets.
  app.post('/p/:link/wallet/transfer', profile('family', async (db, c, req) => {
    const b = z.object({ to: z.string().uuid(), amount: z.number().positive().max(1_000_000) }).parse(req.body);
    const to = (await withPlatform((pdb) => pdb.query('SELECT patient_id, tenant_id FROM patient_links WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL', [b.to, c.a.id]))).rows[0];
    if (!to || to.tenant_id !== c.link.tenant_id || to.patient_id === c.link.patient_id) throw notFound('Pick a family member at the same clinic');
    const fam = (await db.query('SELECT family_id FROM patients WHERE id = ANY($1::uuid[])', [[c.link.patient_id, to.patient_id]])).rows;
    if (fam.length !== 2 || !fam[0].family_id || fam[0].family_id !== fam[1].family_id) throw forbidden('not_family', 'Transfers are only between members of one family');
    await db.query('SELECT 1 FROM patients WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[c.link.patient_id, to.patient_id]]);
    const owner = (await db.query('SELECT id FROM users WHERE is_owner LIMIT 1')).rows[0].id;
    const amount = r2(b.amount);
    await walletMove(db, { tenantId: c.link.tenant_id, patientId: c.link.patient_id, kind: 'transfer', amount: -amount, userId: owner, note: `app → ${to.patient_id}` });
    await walletMove(db, { tenantId: c.link.tenant_id, patientId: to.patient_id, kind: 'transfer', amount, userId: owner, note: `app ← ${c.link.patient_id}` });
    await audit(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: c.link.patient_id, action: 'wallet.transfer', entity: 'patient', entityId: to.patient_id, after: { amount, via: 'app' } });
    return walletBalance(db, c.link.patient_id);
  }, { write: true }));

  // FR-RFP-01/04: a personal link and code, and what it earned.
  app.get('/p/:link/referral', profile('referrals', async (db, c) => {
    let code = (await db.query('SELECT referral_code FROM patients WHERE id = $1', [c.link.patient_id])).rows[0].referral_code as string | null;
    if (!code) code = await newReferralCode(db, c.link.patient_id);
    const t = (await db.query('SELECT slug, referral_reward FROM tenants WHERE id = $1', [c.link.tenant_id])).rows[0];
    const referred = (await db.query(
      `SELECT first_name, created_at, referral_rewarded_at IS NOT NULL AS rewarded FROM patients WHERE referred_by = $1 ORDER BY created_at DESC`, [c.link.patient_id])).rows;
    const earned = Number((await db.query(`SELECT coalesce(sum(amount), 0) AS s FROM wallet_movements WHERE patient_id = $1 AND kind = 'referral' AND status = 'posted'`, [c.link.patient_id])).rows[0].s);
    return { code, link: `${config.publicWebUrl}/book/${t.slug}?ref=${code}`, reward: Number(t.referral_reward), referred, earned };
  }));

  // ── Privacy (FR-MOB-06/07, FR-MED-06)
  app.get('/p/:link/privacy', profile(null, async (db, c) => {
    const p = (await db.query('SELECT consent_marketing_at, consent_recording_at, consent_sharing_at FROM patients WHERE id = $1', [c.link.patient_id])).rows[0];
    const requests = (await db.query('SELECT id, kind, status, note, created_at, closed_at FROM data_requests WHERE patient_id = $1 ORDER BY created_at DESC', [c.link.patient_id])).rows;
    return { marketing: !!p.consent_marketing_at, recording: !!p.consent_recording_at, sharing: !!p.consent_sharing_at, share_medical: c.link.share_medical, requests };
  }));

  app.put('/p/:link/privacy', profile(null, async (db, c, req) => {
    const b = z.object({ marketing: z.boolean().optional(), recording: z.boolean().optional(), sharing: z.boolean().optional(), share_medical: z.boolean().optional() }).parse(req.body);
    const set = (v: boolean | undefined) => v === undefined ? null : v;
    await db.query(
      `UPDATE patients SET consent_marketing_at = CASE WHEN $2::boolean IS NULL THEN consent_marketing_at WHEN $2 THEN coalesce(consent_marketing_at, now()) END,
                           consent_recording_at = CASE WHEN $3::boolean IS NULL THEN consent_recording_at WHEN $3 THEN coalesce(consent_recording_at, now()) END,
                           consent_sharing_at = CASE WHEN $4::boolean IS NULL THEN consent_sharing_at WHEN $4 THEN coalesce(consent_sharing_at, now()) END
        WHERE id = $1`, [c.link.patient_id, set(b.marketing), set(b.recording), set(b.sharing)]);
    if (b.share_medical !== undefined) await db.query('UPDATE patient_links SET share_medical = $2 WHERE id = $1', [c.link.id, b.share_medical]);
    await audit(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: c.link.patient_id, action: 'patient.consents', entity: 'patient', entityId: c.link.patient_id, after: b });
    return { ok: true };
  }));

  app.post('/p/:link/data-requests', profile(null, async (db, c, req, reply) => {
    const b = z.object({ kind: z.enum(['export', 'deletion']), note: z.string().max(1000).optional() }).parse(req.body);
    const open = (await db.query(`SELECT id FROM data_requests WHERE patient_id = $1 AND kind = $2 AND status = 'open'`, [c.link.patient_id, b.kind])).rows[0];
    if (open) return { id: open.id, existing: true };
    const r = (await db.query('INSERT INTO data_requests (tenant_id, patient_id, account_id, kind, note) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [c.link.tenant_id, c.link.patient_id, c.a.id, b.kind, b.note ?? null])).rows[0];
    await audit(db, { tenantId: c.link.tenant_id, actorKind: 'patient', actorId: c.link.patient_id, action: `data_request.${b.kind}`, entity: 'patient', entityId: c.link.patient_id });
    reply.status(201);
    return { id: r.id };
  }));

  // FR-MOB-07: an account with no clinic left to keep records can be deleted outright; otherwise each clinic decides.
  app.post('/me/delete', patient(async (a) => {
    await withPlatform(async (db) => {
      await db.query('UPDATE patient_accounts SET deletion_requested_at = now() WHERE id = $1', [a.id]);
      await db.query('UPDATE patient_entries SET deleted_at = now() WHERE account_id = $1 AND deleted_at IS NULL', [a.id]);
    });
    await syncEntries(a.id);
    const links = (await withPlatform((db) => db.query('SELECT id, tenant_id, patient_id FROM patient_links WHERE account_id = $1 AND revoked_at IS NULL AND relation = $2', [a.id, 'self']))).rows;
    for (const l of links) {
      await withTenant(l.tenant_id, async (db) => {
        await db.query(`INSERT INTO data_requests (tenant_id, patient_id, account_id, kind, note) SELECT $1,$2,$3,'deletion','Account deletion from the app'
          WHERE NOT EXISTS (SELECT 1 FROM data_requests WHERE patient_id = $2 AND kind = 'deletion' AND status = 'open')`, [l.tenant_id, l.patient_id, a.id]);
      });
    }
    await withPlatform(async (db) => {
      await db.query('UPDATE patient_links SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL', [a.id]);
      await db.query('UPDATE patient_sessions SET revoked_at = now() WHERE account_id = $1', [a.id]);
    });
    return { ok: true, clinics_notified: links.length };
  }));

  // FR-MED-10: everything the account can see, for the printable summary.
  app.get('/export', patient(async (a) => {
    const entries = (await withPlatform((db) => db.query(
      `SELECT kind, label, detail, severity, data, entry_date, file_name, subject_patient_id, created_at FROM patient_entries WHERE account_id = $1 AND deleted_at IS NULL ORDER BY kind, entry_date DESC NULLS LAST`, [a.id]))).rows;
    const links = (await withPlatform((db) => db.query('SELECT id, tenant_id, patient_id, relation FROM patient_links WHERE account_id = $1 AND revoked_at IS NULL', [a.id]))).rows;
    const clinics = [];
    for (const l of links) {
      clinics.push(await withTenant(l.tenant_id, async (db) => {
        const ent = await tenantEntitlements(db, l.tenant_id);
        const t = (await db.query('SELECT name FROM tenants WHERE id = $1', [l.tenant_id])).rows[0];
        const p = (await db.query('SELECT first_name, last_name, record_no, birth_date FROM patients WHERE id = $1', [l.patient_id])).rows[0];
        const items = (await db.query(`SELECT kind, label, detail, severity, source, recorded_at FROM medical_items WHERE patient_id = $1 AND is_active AND kind <> 'note' ORDER BY kind`, [l.patient_id])).rows;
        const rx = ent.modules.has('CLN-RX') ? await Promise.all((await db.query(`SELECT id FROM prescriptions WHERE patient_id = $1 AND status = 'signed' ORDER BY signed_at DESC LIMIT 10`, [l.patient_id])).rows.map((r) => rxView(db, r.id))) : [];
        const visits = (await db.query(`${VISIT} WHERE a.patient_id = $1 AND a.status = 'completed' ORDER BY lower(a.during) DESC LIMIT 20`, [l.patient_id])).rows.map(publicVisit);
        await audit(db, { tenantId: l.tenant_id, actorKind: 'patient', actorId: l.patient_id, action: 'patient_app.export', entity: 'patient', entityId: l.patient_id });
        return { clinic: t.name, relation: l.relation, patient_id: l.patient_id, patient: p, items, rx, visits };
      }));
    }
    return { account: { mobile: a.mobile, name: a.name }, generated_at: new Date().toISOString(), entries, clinics };
  }));
}

async function subjectOf(a: Acct, linkId: string) {
  const l = (await withPlatform((db) => db.query(
    `SELECT tenant_id, patient_id, relation FROM patient_links WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL`, [linkId, a.id]))).rows[0];
  if (!l) throw notFound('Profile not found');
  // FR-MED-09: the payer manages family members' files; the account holder's own file has no subject.
  return l.relation === 'family' ? l as { tenant_id: string; patient_id: string } : null;
}

async function findOrCreatePatient(db: Db, tenantId: string, ent: Entitlements, a: Acct, b: { first_name: string; last_name: string; ref?: string; locale: 'ar' | 'en' }) {
  const same = (await db.query(
    `SELECT id FROM patients WHERE mobile = $1 AND is_active AND lower(first_name) = lower($2) ORDER BY created_at LIMIT 1`, [a.mobile, b.first_name])).rows[0];
  if (same) return same as { id: string };
  const branch = (await db.query('SELECT id FROM branches WHERE is_active ORDER BY created_at LIMIT 1')).rows[0];
  const p = await createPatient(db, tenantId, branch.id, ent.limits, { first_name: b.first_name, last_name: b.last_name, mobile: a.mobile, locale: b.locale });
  if (b.ref && ent.modules.has('LOY-REFER')) await tagReferral(db, p.id, b.ref);
  await audit(db, { tenantId, actorKind: 'patient', actorId: p.id, action: 'patient.register_app', entity: 'patient', entityId: p.id });
  return p as { id: string };
}
