/**
 * Patient engagement: replies to reminders (FR-REM-02), the clinic's message log and
 * settings (FR-REM-01/03), and online booking (FR-BOOK-01..03).
 */
import { afterBooking } from '../services/intelligence.js';
import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { rateLimit } from '../lib/rate-limit.js';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { config } from '../config.js';
import { parseReply, type ReplyAction } from '../domain/messages.js';
import { firstPerTime, freeSlots, type Slot } from '../domain/slots.js';
import { hhmmToMinutes, wallClock, zonedToUtc } from '../domain/time.js';
import { tenantEntitlements } from '../services/access.js';
import { scheduleVisitMessages, visitNotice } from '../services/outbox.js';
import { metaSignatureOk, parseWhatsappWebhook, whatsappTargets } from '../services/messaging.js';
import { inboxFromPhone } from './inbox.js';
import { tagReferral } from '../services/loyalty.js';
import { createPatient, linkPatientToBranch } from '../services/patients.js';
import { changeStatus } from './schedule.js';
import { randomBytes } from 'node:crypto';

// ───────────────────────────── Replies (FR-REM-02)

export const VISIT = `
  SELECT a.id, a.tenant_id, a.status, lower(a.during) AS starts_at, upper(a.during) AS ends_at, a.reschedule_requested_at, a.confirmed_via,
         t.name AS clinic, b.name AS branch, b.timezone, u.name AS dentist, pr.name_ar AS procedure_ar, pr.name_en AS procedure_en, p.locale
    FROM appointments a JOIN tenants t ON t.id = a.tenant_id JOIN branches b ON b.id = a.branch_id JOIN users u ON u.id = a.dentist_id
    JOIN patients p ON p.id = a.patient_id LEFT JOIN procedures pr ON pr.id = a.procedure_id`;

export const publicVisit = (v: Record<string, unknown>) => ({
  clinic: v.clinic, branch: v.branch, timezone: v.timezone, dentist: v.dentist, starts_at: v.starts_at, ends_at: v.ends_at,
  procedure_ar: v.procedure_ar, procedure_en: v.procedure_en, status: v.status, locale: v.locale,
  reschedule_requested: !!v.reschedule_requested_at,
});

/** Applies a patient's answer. Repeating an answer is harmless. */
export async function applyReply(db: Db, v: { id: string; tenant_id: string; status: string; starts_at: Date }, action: ReplyAction, via: 'reply' | 'link') {
  if (new Date(v.starts_at).getTime() < Date.now()) throw conflict('visit_passed', 'This visit has already started or passed');
  const who = { tenantId: v.tenant_id, actorKind: 'patient' as const, actorId: null, reminders: true };
  if (action === 'confirm') {
    if (v.status === 'booked') await changeStatus(db, who, v, 'confirmed', undefined, via);
    else if (v.status !== 'confirmed') throw conflict('visit_closed', 'This visit can no longer be confirmed');
  } else if (action === 'cancel') {
    if (['booked', 'confirmed'].includes(v.status)) await changeStatus(db, who, v, 'cancelled', `Patient cancelled (${via})`, via);
    else if (v.status !== 'cancelled') throw conflict('visit_closed', 'This visit can no longer be cancelled');
  } else {
    if (!['booked', 'confirmed'].includes(v.status)) throw conflict('visit_closed', 'This visit can no longer be changed');
    const r = await db.query('UPDATE appointments SET reschedule_requested_at = now() WHERE id = $1 AND reschedule_requested_at IS NULL', [v.id]);
    if (r.rowCount) {
      await audit(db, { tenantId: v.tenant_id, actorKind: 'patient', actorId: null, action: 'appointment.reschedule_request', entity: 'appointment', entityId: v.id, after: { via } });
      await visitNotice(db, v.id, 'reschedule_ack');
    }
  }
}

const secretOk = (got: unknown) => {
  const a = Buffer.from(String(got ?? '')), b = Buffer.from(config.inboundHookSecret);
  return a.length === b.length && timingSafeEqual(a, b);
};

export async function replyRoutes(app: FastifyInstance) {
  // The link in every reminder (/r/:token in the web app).
  app.get('/visits/:token', async (req) => {
    const { token } = req.params as { token: string };
    return withPlatform(async (db) => {
      const v = (await db.query(`${VISIT} WHERE a.reply_token = $1`, [token])).rows[0];
      if (!v) throw notFound('Visit not found');
      return publicVisit(v);
    });
  });

  app.post('/visits/:token', async (req) => {
    const { token } = req.params as { token: string };
    const { action } = z.object({ action: z.enum(['confirm', 'cancel', 'reschedule']) }).parse(req.body);
    return withPlatform(async (db) => {
      const v = (await db.query(`${VISIT} WHERE a.reply_token = $1 FOR UPDATE OF a`, [token])).rows[0];
      if (!v) throw notFound('Visit not found');
      await applyReply(db, v, action, 'link');
      return publicVisit((await db.query(`${VISIT} WHERE a.id = $1`, [v.id])).rows[0]);
    });
  });
}

/** A patient's reply, matched to the most recent visit message sent to that number for a visit still ahead. */
export async function handleInbound(rawFrom: string, text: string) {
  const from = rawFrom.startsWith('+') ? rawFrom : `+${rawFrom}`;
  return withPlatform(async (db) => {
    const v = (await db.query(`
      ${VISIT}
       WHERE a.id = (SELECT o.appointment_id FROM outbox o JOIN appointments x ON x.id = o.appointment_id
                      WHERE o.recipient IN ($1, $2) AND o.status = 'sent' AND o.template IN ('appt_confirmation', 'appt_reminder')
                        AND x.status IN ('booked', 'confirmed') AND lower(x.during) > now()
                      ORDER BY o.sent_at DESC LIMIT 1)
       FOR UPDATE OF a`, [from, rawFrom])).rows[0];
    if (!v) return { matched: false };
    const action = parseReply(text);
    // A reply it did not understand also goes to the clinic's inbox (LOY-INBOX), when the clinic has one.
    if (!action) {
      await audit(db, { tenantId: v.tenant_id, actorKind: 'patient', actorId: null, action: 'message.reply_unread', entity: 'appointment', entityId: v.id, after: { text: text.slice(0, 500) } });
      return { matched: true, understood: false };
    }
    await applyReply(db, v, action, 'reply');
    return { matched: true, understood: true, action };
  });
}

/** Delivery receipts from the gateway: delivered, read or failed. */
async function applyStatuses(statuses: { ref: string; status: string; error?: string }[]) {
  if (!statuses.length) return;
  await withPlatform(async (db) => {
    for (const s of statuses) {
      if (s.status === 'failed') {
        await db.query(`UPDATE outbox SET status = 'failed', last_error = $2 WHERE provider_ref = $1`, [s.ref, (s.error ?? 'failed at the gateway').slice(0, 300)]);
      } else if (s.status === 'delivered' || s.status === 'read') {
        await db.query(`UPDATE outbox SET delivery = CASE WHEN delivery = 'read' THEN 'read' ELSE $2 END, delivered_at = coalesce(delivered_at, now())
                         WHERE provider_ref = $1`, [s.ref, s.status]);
      }
    }
  });
}

export async function hookRoutes(app: FastifyInstance) {
  // Generic inbound from an SMS gateway: { channel, from, text } with the shared secret.
  app.post('/inbound-message', async (req) => {
    if (!secretOk(req.headers['x-hook-secret'])) throw unauthorized('Bad hook secret');
    const b = z.object({ channel: z.enum(['whatsapp', 'sms']), from: z.string().min(6).max(20), to: z.string().max(40).optional(), text: z.string().max(2000) }).parse(req.body);
    const r = await handleInbound(b.from, b.text);
    const inbox = await inboxFromPhone({ channel: b.channel, from: b.from, to: b.to, text: b.text, handled: r.understood ? (r as { action?: string }).action : undefined });
    return inbox ? { ...r, conversation_id: inbox.conversation_id } : r;
  });

  // WhatsApp Cloud API webhook. Meta checks the URL once with a GET, then POSTs signed events.
  app.get('/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q['hub.mode'] === 'subscribe' && config.whatsappVerifyToken && q['hub.verify_token'] === config.whatsappVerifyToken) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    throw forbidden('bad_verify_token', 'Wrong verify token');
  });
  await app.register(async (sub) => {
    // The signature covers the exact bytes, so this route keeps the raw body.
    sub.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      (req as unknown as { raw_body: Buffer }).raw_body = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString('utf8') || '{}')); } catch (e) { done(e as Error, undefined); }
    });
    sub.post('/whatsapp', async (req) => {
      const raw = (req as unknown as { raw_body: Buffer }).raw_body;
      if (!config.whatsappAppSecret || !metaSignatureOk(raw, req.headers['x-hub-signature-256'] as string | undefined, config.whatsappAppSecret)) {
        throw unauthorized('Bad signature');
      }
      const { texts, statuses } = parseWhatsappWebhook(req.body);
      for (const m of whatsappTargets(req.body)) {
        const r = await handleInbound(m.from, m.text);
        await inboxFromPhone({ channel: 'whatsapp', from: m.from, to: m.to, text: m.text, ref: m.ref, name: m.name, handled: r.understood ? (r as { action?: string }).action : undefined });
      }
      await applyStatuses(statuses);
      return { ok: true, replies: texts.length, statuses: statuses.length };
    });
  });
}

// ───────────────────────────── Clinic: message log and settings

const bookingSettings = z.object({
  enabled: z.boolean(),
  slot_minutes: z.number().int().refine((n) => [5, 10, 15, 20, 30, 60].includes(n), 'Use 5, 10, 15, 20, 30 or 60'),
  buffer_minutes: z.number().int().min(0).max(60),
  lead_hours: z.number().int().min(0).max(168),
  horizon_days: z.number().int().min(1).max(180),
  // TODO(ENG-BOOK): collect the deposit through the payment provider at booking.
  deposit: z.object({ amount: z.number().positive() }).nullable(),
});

export async function engagementRoutes(app: FastifyInstance) {
  app.get('/messages', clinic({ module: 'ENG-REM' }, async (db, ctx, req) => {
    const q = z.object({ patient_id: z.string().uuid().optional(), status: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
    const rows = (await db.query(`
      SELECT o.id, o.channel, o.template, o.recipient, o.status, o.send_after, o.sent_at, o.attempts, o.last_error, o.body,
             o.patient_id, o.appointment_id, p.first_name || ' ' || p.last_name AS patient_name
        FROM outbox o LEFT JOIN patients p ON p.id = o.patient_id
       WHERE o.tenant_id = $1 AND o.patient_id IS NOT NULL
         AND ($2::uuid IS NULL OR o.patient_id = $2) AND ($3::text IS NULL OR o.status = $3)
         AND ($5 OR EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = o.patient_id AND pb.branch_id = ANY($6::uuid[])))
       ORDER BY coalesce(o.sent_at, o.send_after) DESC LIMIT $4`,
      [ctx.tenantId, q.patient_id ?? null, q.status ?? null, q.limit, ctx.isOwner, ctx.visibleBranchIds])).rows;
    const used = (await db.query(`SELECT count(*)::int AS n FROM outbox WHERE tenant_id = $1 AND counted AND sent_at >= date_trunc('month', now())`, [ctx.tenantId])).rows[0].n;
    return { messages: rows, month: { used, limit: ctx.ent.limits.messages ?? 0, unlimited: ctx.ent.limits.messages === null } };
  }));

  app.get('/settings/reminders', clinic({ ownerOnly: true }, async (db, ctx) =>
    (await db.query('SELECT reminder_hours, reminder_channel FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0]));

  app.put('/settings/reminders', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({
      reminder_hours: z.array(z.number().int().min(1).max(168)).max(3).transform((a) => [...new Set(a)].sort((x, y) => y - x)),
      reminder_channel: z.enum(['whatsapp', 'sms']),
    }).parse(req.body);
    const before = (await db.query('SELECT reminder_hours, reminder_channel FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    await db.query('UPDATE tenants SET reminder_hours = $2, reminder_channel = $3 WHERE id = $1', [ctx.tenantId, b.reminder_hours, b.reminder_channel]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.reminders', entity: 'tenant', entityId: ctx.tenantId, before, after: b });
    return b; // applies to visits booked from now on
  }));

  // Online booking for the current branch (FR-BOOK-02).
  app.get('/online-booking', clinic({ ownerOnly: true }, async (db, ctx) => {
    const br = (await db.query('SELECT online_booking FROM branches WHERE id = $1', [ctx.branchId])).rows[0];
    const t = (await db.query('SELECT slug FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const procedures = (await db.query(
      `SELECT pr.id, pr.code, pr.name_ar, pr.name_en, pr.default_minutes, pr.online_bookable, pl.price
         FROM procedures pr LEFT JOIN price_list pl ON pl.procedure_id = pr.id AND pl.branch_id = $1
        WHERE pr.is_active ORDER BY pr.category, pr.code`, [ctx.branchId])).rows;
    const dentists = (await db.query(
      `SELECT u.id, u.name, dp.specialty, coalesce(dp.online_bookable, false) AS online_bookable,
              coalesce(jsonb_array_length(dp.working_hours -> $2), 0) > 0 AS has_hours
         FROM user_branch_roles ubr JOIN users u ON u.id = ubr.user_id JOIN roles r ON r.id = ubr.role_id
         LEFT JOIN dentist_profiles dp ON dp.user_id = u.id
        WHERE ubr.branch_id = $1 AND u.is_active AND (r.template_key = 'dentist' OR dp.user_id IS NOT NULL) ORDER BY u.name`,
      [ctx.branchId, String(ctx.branchId)])).rows;
    return { settings: br.online_booking, procedures, dentists, available: ctx.ent.modules.has('ENG-BOOK'), link: `${config.publicWebUrl}/book/${t.slug}` };
  }));

  app.put('/online-booking', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    if (!ctx.ent.modules.has('ENG-BOOK')) throw forbidden('module_not_in_package', 'Online booking is not in your package');
    const b = z.object({
      settings: bookingSettings, procedure_ids: z.array(z.string().uuid()), dentist_ids: z.array(z.string().uuid()),
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/, 'Use 3–40 lowercase letters, digits and dashes').optional(),
    }).parse(req.body);
    if (b.slug) await db.query('UPDATE tenants SET slug = $2 WHERE id = $1', [ctx.tenantId, b.slug]); // taken → 409 duplicate
    const before = (await db.query('SELECT online_booking FROM branches WHERE id = $1', [ctx.branchId])).rows[0].online_booking;
    await db.query('UPDATE branches SET online_booking = $2 WHERE id = $1', [ctx.branchId, JSON.stringify(b.settings)]);
    // Services and dentists are clinic-wide switches; hours decide the branch.
    await db.query('UPDATE procedures SET online_bookable = (id = ANY($1::uuid[])) WHERE tenant_id = $2', [b.procedure_ids, ctx.tenantId]);
    await db.query('UPDATE dentist_profiles SET online_bookable = (user_id = ANY($1::uuid[])) WHERE tenant_id = $2', [b.dentist_ids, ctx.tenantId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.online_booking', entity: 'branch', entityId: ctx.branchId, before, after: b });
    return { ok: true };
  }));
}

// ───────────────────────────── Public online booking (FR-BOOK-01/03)

async function bookingTenant(slug: string) {
  const t = await withPlatform(async (db) => {
    const row = (await db.query('SELECT id, name, slug, kind, currency FROM tenants WHERE slug = $1', [slug])).rows[0];
    if (!row || row.kind !== 'clinic') return null;
    return { ...row, ent: await tenantEntitlements(db, row.id) };
  });
  if (!t) throw notFound('Clinic not found');
  // Suspended clinics close online booking (FRD 3.4 table).
  if (!t.ent.modules.has('ENG-BOOK') || t.ent.access !== 'full') throw forbidden('booking_closed', 'Online booking is closed for this clinic');
  return t;
}

export async function bookableBranch(db: Db, branchId: string) {
  const b = (await db.query('SELECT id, name, city, timezone, chairs, online_booking FROM branches WHERE id = $1 AND is_active', [branchId])).rows[0];
  if (!b || !b.online_booking.enabled) throw notFound('Online booking is not open in this branch');
  return b;
}

export async function bookableDentists(db: Db, branchId: string) {
  return (await db.query(
    `SELECT u.id, u.name, dp.specialty, dp.working_hours -> $2 AS hours
       FROM user_branch_roles ubr JOIN users u ON u.id = ubr.user_id JOIN dentist_profiles dp ON dp.user_id = u.id
      WHERE ubr.branch_id = $1 AND u.is_active AND dp.online_bookable AND jsonb_array_length(coalesce(dp.working_hours -> $2, '[]')) > 0
      ORDER BY u.name`, [branchId, String(branchId)])).rows as { id: string; name: string; specialty: string | null; hours: { day: number; from: string; to: string }[] }[];
}

export async function slotsFor(db: Db, branch: { id: string; timezone: string; chairs: number; online_booking: z.infer<typeof bookingSettings> },
  procedure: { default_minutes: number }, date: string, dentistId?: string): Promise<Slot[]> {
  const s = branch.online_booking;
  const tz = branch.timezone;
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  const dayStart = zonedToUtc(date, 0, tz), dayEnd = zonedToUtc(date, 24 * 60, tz);
  let dentists = await bookableDentists(db, branch.id);
  if (dentistId) dentists = dentists.filter((d) => d.id === dentistId);
  if (!dentists.length) return [];
  const ids = dentists.map((d) => d.id);
  const pad = 60 * 60_000; // bookings just outside the day still matter for the buffer
  const busy = (await db.query(
    `SELECT dentist_id AS who, lower(during) AS s, upper(during) AS e FROM appointments
      WHERE dentist_id = ANY($1::uuid[]) AND status NOT IN ('cancelled', 'no_show') AND during && tstzrange($2, $3)
     UNION ALL
     SELECT user_id, lower(during), upper(during) FROM dentist_leaves WHERE user_id = ANY($1::uuid[]) AND during && tstzrange($2, $3)`,
    [ids, new Date(dayStart.getTime() - pad), new Date(dayEnd.getTime() + pad)])).rows;
  const chairRows = (await db.query(
    `SELECT chair, lower(during) AS s, upper(during) AS e FROM appointments
      WHERE branch_id = $1 AND status NOT IN ('cancelled', 'no_show') AND during && tstzrange($2, $3)`, [branch.id, dayStart, dayEnd])).rows;
  const chairBusy: { start: number; end: number }[][] = Array.from({ length: branch.chairs }, () => []);
  for (const r of chairRows) chairBusy[r.chair - 1]?.push({ start: +new Date(r.s), end: +new Date(r.e) });
  const now = Date.now();
  return freeSlots({
    at: (m) => zonedToUtc(date, m, tz).getTime(),
    dentists: dentists.map((d) => ({
      id: d.id, name: d.name,
      hours: d.hours.filter((h) => h.day === dow).map((h) => ({ from: hhmmToMinutes(h.from), to: hhmmToMinutes(h.to) })),
      busy: busy.filter((b) => b.who === d.id).map((b) => ({ start: +new Date(b.s), end: +new Date(b.e) })),
    })),
    chairs: branch.chairs, chairBusy,
    durationMin: procedure.default_minutes, stepMin: s.slot_minutes, bufferMin: s.buffer_minutes,
    earliest: now + s.lead_hours * 3_600_000, latest: now + s.horizon_days * 86_400_000,
  });
}

export async function bookableProcedure(db: Db, id: string) {
  const p = (await db.query('SELECT id, name_ar, name_en, category, default_minutes FROM procedures WHERE id = $1 AND is_active AND online_bookable', [id])).rows[0];
  if (!p) throw badRequest('not_bookable', 'This service cannot be booked online');
  return p;
}

const bookBody = z.object({
  branch_id: z.string().uuid(), procedure_id: z.string().uuid(), dentist_id: z.string().uuid().optional(),
  starts_at: z.coerce.date(),
  first_name: z.string().trim().min(1).max(80), last_name: z.string().trim().min(1).max(80),
  mobile: z.string().regex(/^\+[0-9]{8,15}$/, 'Mobile in international format, e.g. +201001234567'),
  locale: z.enum(['ar', 'en']).default('ar'),
  ref: z.string().trim().max(20).optional(),
});

export async function bookingRoutes(app: FastifyInstance) {
  app.get('/book/:slug', async (req) => {
    const t = await bookingTenant((req.params as { slug: string }).slug);
    return withTenant(t.id, async (db) => {
      const branches = (await db.query('SELECT id, name, city, timezone, online_booking FROM branches WHERE is_active AND (online_booking->>\'enabled\')::boolean ORDER BY created_at')).rows;
      const services = (await db.query(
        `SELECT pr.id, pr.name_ar, pr.name_en, pr.category, pr.default_minutes, pl.branch_id, pl.price
           FROM procedures pr JOIN price_list pl ON pl.procedure_id = pr.id WHERE pr.is_active AND pr.online_bookable ORDER BY pr.category, pr.name_en`)).rows;
      return {
        clinic: t.name, slug: t.slug, currency: t.currency,
        branches: await Promise.all(branches.map(async (b) => ({
          id: b.id, name: b.name, city: b.city, timezone: b.timezone,
          horizon_days: b.online_booking.horizon_days, deposit: b.online_booking.deposit,
          services: services.filter((s) => s.branch_id === b.id).map(({ branch_id: _b, ...s }) => s),
          dentists: (await bookableDentists(db, b.id)).map(({ id, name, specialty }) => ({ id, name, specialty })),
        }))),
      };
    });
  });

  app.get('/book/:slug/slots', async (req) => {
    const t = await bookingTenant((req.params as { slug: string }).slug);
    const q = z.object({
      branch_id: z.string().uuid(), procedure_id: z.string().uuid(), dentist_id: z.string().uuid().optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }).parse(req.query);
    return withTenant(t.id, async (db) => {
      const b = await bookableBranch(db, q.branch_id);
      const p = await bookableProcedure(db, q.procedure_id);
      const slots = await slotsFor(db, b, p, q.date, q.dentist_id);
      return (q.dentist_id ? slots : firstPerTime(slots)).map(({ starts_at, dentist_id, dentist_name }) => ({ starts_at, dentist_id, dentist_name }));
    });
  });

  // NFR: limited per address (all public routes) and per mobile number. TODO(NFR): a CAPTCHA once bots show up.
  app.post('/book/:slug', async (req, reply) => {
    const t = await bookingTenant((req.params as { slug: string }).slug);
    const b = bookBody.parse(req.body);
    rateLimit(`book-mobile:${b.mobile}`, 5, 60 * 60_000);
    return withTenant(t.id, async (db) => {
      const br = await bookableBranch(db, b.branch_id);
      const p = await bookableProcedure(db, b.procedure_id);
      const date = wallClock(b.starts_at, br.timezone).ymd;
      const slot = (await slotsFor(db, br, p, date, b.dentist_id)).find((s) => s.starts_at === b.starts_at.toISOString());
      if (!slot) throw conflict('slot_taken', 'This time is no longer free. Please pick another.');
      // The same mobile is the same patient in this clinic (FR-TEN-03: one file per patient).
      let patient = (await db.query('SELECT id FROM patients WHERE mobile = $1 AND is_active ORDER BY created_at LIMIT 1', [b.mobile])).rows[0];
      if (!patient) {
        patient = await createPatient(db, t.id, br.id, t.ent.limits, { first_name: b.first_name, last_name: b.last_name, mobile: b.mobile, locale: b.locale });
        if (b.ref && t.ent.modules.has('LOY-REFER')) await tagReferral(db, patient.id, b.ref); // FR-RFP-02
      } else await linkPatientToBranch(db, t.id, patient.id, br.id);
      const end = new Date(b.starts_at.getTime() + p.default_minutes * 60_000);
      const id = (await db.query(
        `INSERT INTO appointments (tenant_id, branch_id, patient_id, dentist_id, chair, during, category, procedure_id, source, reply_token)
         VALUES ($1,$2,$3,$4,$5,tstzrange($6,$7),$8,$9,'online',$10) RETURNING id`,
        [t.id, br.id, patient.id, slot.dentist_id, slot.chair, b.starts_at, end, p.category, p.id, randomBytes(18).toString('base64url')])).rows[0].id;
      if (t.ent.modules.has('ENG-REM')) await scheduleVisitMessages(db, id); // FR-BOOK-03
      await afterBooking(db, id, t.ent);
      await audit(db, { tenantId: t.id, actorKind: 'patient', actorId: patient.id, action: 'appointment.book_online', entity: 'appointment', entityId: id,
        after: { branch: br.id, dentist: slot.dentist_id, starts_at: b.starts_at, procedure: p.id } });
      const v = (await db.query(`${VISIT} WHERE a.id = $1`, [id])).rows[0];
      const token = (await db.query('SELECT reply_token FROM appointments WHERE id = $1', [id])).rows[0].reply_token;
      reply.status(201);
      return { ...publicVisit(v), token, deposit: br.online_booking.deposit };
    });
  });
}
