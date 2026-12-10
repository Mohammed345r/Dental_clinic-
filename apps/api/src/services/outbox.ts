/**
 * The message queue (FR-REM-01..03). Rows are written in the same transaction as the change
 * that causes them, then the worker sends what is due: retried with backoff, skipped when the
 * visit no longer stands, and stopped at the package's monthly message limit.
 */
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { config } from '../config.js';
import { AFTERCARE, render, type Locale } from '../domain/messages.js';
import { fmtVisit } from '../domain/time.js';
import { tenantEntitlements } from './access.js';
import { randomBytes } from 'node:crypto';

export type Channel = 'email' | 'sms' | 'whatsapp' | 'push' | 'in_app' | 'messenger' | 'instagram';
const COUNTED: Channel[] = ['sms', 'whatsapp'];
const MAX_ATTEMPTS = 5;

export interface Provider {
  /** `auth` carries the clinic's page token for Messenger and Instagram replies. */
  send(m: { channel: Channel; to: string; text: string; auth?: { token: string } }): Promise<{ ref: string }>;
}

/** Development provider: keeps what it "sent" in memory; recipients ending in 0000 fail (for tests). */
export const devProvider: Provider & { sent: { channel: Channel; to: string; text: string }[] } = {
  sent: [],
  async send(m) {
    if (m.to.endsWith('0000')) throw new Error('gateway rejected the number');
    this.sent.push(m);
    // Local development has no gateway: print what would have gone out (sign-in codes included).
    if (!process.env.VITEST) console.log(`[dev ${m.channel} → ${m.to}] ${m.text.replace(/\n/g, ' ⏎ ')}`);
    return { ref: `dev-${randomBytes(6).toString('hex')}` };
  },
};
// TODO(ENG-REM): WhatsApp Cloud API and SMS gateways per country (Vodafone/Infobip EG, Unifonic SA/AE), chosen by tenant country.
let provider: Provider = devProvider;
export const setProvider = (p: Provider) => { provider = p; };

/**
 * Sends straight away, outside the queue: one-time sign-in and reset codes must not sit in the
 * outbox table in clear text, and are useless if they arrive late.
 */
export const sendNow = (m: { channel: Channel; to: string; text: string }) => provider.send(m);

export async function enqueue(db: Db, m: {
  tenantId: string | null; channel: Channel; template: string; recipient: string; payload: Record<string, unknown>;
  sendAfter?: Date; patientId?: string | null; appointmentId?: string | null;
}) {
  await db.query(
    `INSERT INTO outbox (tenant_id, channel, template, recipient, payload, send_after, patient_id, appointment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [m.tenantId, m.channel, m.template, m.recipient, JSON.stringify(m.payload), m.sendAfter ?? new Date(), m.patientId ?? null, m.appointmentId ?? null]);
}

/** Like enqueue, for the clinic's own messages, returning the row id (a partner may queue but not read the outbox). */
export async function enqueueReturning(db: Db, m: Parameters<typeof enqueue>[1]): Promise<number> {
  return Number((await db.query(
    `INSERT INTO outbox (tenant_id, channel, template, recipient, payload, send_after, patient_id, appointment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [m.tenantId, m.channel, m.template, m.recipient, JSON.stringify(m.payload), m.sendAfter ?? new Date(), m.patientId ?? null, m.appointmentId ?? null])).rows[0].id);
}

/** Everything a patient message about one visit needs, formatted in the branch's timezone and the patient's language. */
async function visitContext(db: Db, appointmentId: string) {
  const a = (await db.query(`
    SELECT a.id, a.tenant_id, a.patient_id, a.status, lower(a.during) AS starts_at, a.reply_token, a.category,
           p.first_name, p.mobile, p.locale, b.name AS branch, b.timezone, t.name AS clinic, t.slug, t.reminder_hours, t.reminder_channel,
           u.name AS dentist, pr.name_ar AS proc_ar, pr.name_en AS proc_en, pr.recall_months
      FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN branches b ON b.id = a.branch_id
      JOIN tenants t ON t.id = a.tenant_id JOIN users u ON u.id = a.dentist_id LEFT JOIN procedures pr ON pr.id = a.procedure_id
     WHERE a.id = $1`, [appointmentId])).rows[0];
  if (!a) return null;
  if (!a.reply_token) {
    a.reply_token = randomBytes(18).toString('base64url');
    await db.query('UPDATE appointments SET reply_token = $2 WHERE id = $1', [a.id, a.reply_token]);
  }
  const locale: Locale = a.locale === 'en' ? 'en' : 'ar';
  return {
    a, locale,
    payload: {
      locale, first_name: a.first_name, clinic: a.clinic, branch: a.branch, dentist: a.dentist,
      when: fmtVisit(new Date(a.starts_at), a.timezone, locale),
      procedure: locale === 'ar' ? a.proc_ar : a.proc_en,
      link: `${config.publicWebUrl}/r/${a.reply_token}`,
      book_link: `${config.publicWebUrl}/book/${a.slug}`,
    },
  };
}

/** On booking or moving: a confirmation now and a reminder N hours before (tenant setting). */
export async function scheduleVisitMessages(db: Db, appointmentId: string, opts: { confirmation?: boolean } = {}) {
  const v = await visitContext(db, appointmentId);
  if (!v?.a.mobile) return 0;
  const { a, payload } = v;
  const start = new Date(a.starts_at).getTime();
  let n = 0;
  const base = { tenantId: a.tenant_id, channel: a.reminder_channel as Channel, recipient: a.mobile, patientId: a.patient_id, appointmentId: a.id };
  if (opts.confirmation !== false) { await enqueue(db, { ...base, template: 'appt_confirmation', payload }); n++; }
  for (const h of a.reminder_hours as number[]) {
    const at = start - h * 3_600_000;
    if (at <= Date.now() + 10 * 60_000) continue; // too close: the confirmation covers it
    await enqueue(db, { ...base, template: 'appt_reminder', payload: { ...payload, hours: h }, sendAfter: new Date(at) });
    n++;
  }
  // A new booking replaces any pending recall for this patient.
  await db.query(`UPDATE outbox SET status = 'cancelled' WHERE patient_id = $1 AND template = 'recall' AND status = 'pending'`, [a.patient_id]);
  return n;
}

export async function cancelVisitMessages(db: Db, appointmentId: string) {
  return (await db.query(`UPDATE outbox SET status = 'cancelled' WHERE appointment_id = $1 AND status = 'pending'`, [appointmentId])).rowCount ?? 0;
}

/** After a completed visit: care instructions for the category, and a recall if the procedure has one. */
export async function afterVisitMessages(db: Db, appointmentId: string) {
  const v = await visitContext(db, appointmentId);
  if (!v?.a.mobile) return;
  const { a, payload } = v;
  const base = { tenantId: a.tenant_id, channel: a.reminder_channel as Channel, recipient: a.mobile, patientId: a.patient_id };
  const care = AFTERCARE[a.category];
  if (care) await enqueue(db, { ...base, appointmentId: a.id, template: 'aftercare', payload: { ...payload, care_ar: care.ar, care_en: care.en }, sendAfter: new Date(Date.now() + 30 * 60_000) });
  if (a.recall_months) {
    const at = new Date(a.starts_at); at.setMonth(at.getMonth() + a.recall_months);
    await enqueue(db, { ...base, template: 'recall', payload: { ...payload, months: a.recall_months }, sendAfter: at });
  }
}

/** A one-off message about a visit (cancellation notice, reschedule acknowledgement). */
export async function visitNotice(db: Db, appointmentId: string, template: string) {
  const v = await visitContext(db, appointmentId);
  if (!v?.a.mobile) return;
  await enqueue(db, { tenantId: v.a.tenant_id, channel: v.a.reminder_channel, recipient: v.a.mobile, patientId: v.a.patient_id, template, payload: v.payload });
}

/** Messages that only make sense while the visit still stands. */
const VISIT_BOUND = new Set(['appt_confirmation', 'appt_reminder']);

function linkFor(template: string, payload: Record<string, unknown>) {
  if (template === 'partner_invite' && payload.token) return `${config.publicWebUrl}/partner/join/${payload.token}`;
  if (template === 'lab_design_ready' && payload.case_id) return `${config.publicWebUrl}/lab?case=${payload.case_id}`;
  if (template === 'staff_invite' && payload.token) return `${config.publicWebUrl}/invite/${payload.token}`;
  if (template === 'app_invite' && payload.token) return `${config.publicWebUrl}/app/join/${payload.token}`;
  if (template === 'payment_link' && payload.token) return `${config.publicWebUrl}/pay/${payload.token}`;
  if (template === 'deposit_request' && payload.token) return `${config.publicWebUrl}/pay/${payload.token}`;
  if (template === 'slot_offer' && payload.token) return `${config.publicWebUrl}/slot/${payload.token}`;
  if (template === 'consent_link' && payload.token) return `${config.publicWebUrl}/consent/${payload.token}`;
  return payload.link;
}

/** "lab:patient:<case id>" → the patient's number and name; "lab:dentist:<case id>" → the dentist's. */
async function labRecipient(db: Db, ref: string): Promise<{ recipient: string; payload: Record<string, unknown> } | null> {
  const [, who, caseId] = ref.split(':');
  if (!/^[0-9a-f-]{36}$/.test(caseId ?? '')) return null;
  const c = (await db.query(
    `SELECT p.first_name, p.mobile, p.locale, u.name AS dentist, u.mobile AS dentist_mobile, u.locale AS dentist_locale, t.name AS clinic, t.slug
       FROM lab_cases l JOIN patients p ON p.id = l.patient_id JOIN users u ON u.id = l.dentist_id JOIN tenants t ON t.id = l.tenant_id
      WHERE l.id = $1`, [caseId])).rows[0];
  if (!c) return null;
  if (who === 'patient') return c.mobile ? { recipient: c.mobile, payload: { first_name: c.first_name, locale: c.locale, clinic: c.clinic, book_link: `${config.publicWebUrl}/book/${c.slug}` } } : null;
  if (who === 'dentist') return c.dentist_mobile ? { recipient: c.dentist_mobile, payload: { dentist: c.dentist, locale: c.dentist_locale } } : null;
  return null;
}

/** Sends what is due. Safe to run from several processes (SKIP LOCKED). */
export async function processOutbox(limit = 50) {
  return withPlatform(async (db) => {
    const rows = (await db.query(
      `SELECT o.*, a.status AS appt_status FROM outbox o LEFT JOIN appointments a ON a.id = o.appointment_id
        WHERE o.status = 'pending' AND o.send_after <= now()
        ORDER BY o.send_after LIMIT $1 FOR UPDATE OF o SKIP LOCKED`, [limit])).rows;
    const result = { sent: 0, failed: 0, skipped: 0, retried: 0 };
    const sentThisMonth = new Map<string, number>();
    const limits = new Map<string, number | null | undefined>();
    for (const r of rows) {
      if (r.appointment_id && VISIT_BOUND.has(r.template) && !['booked', 'confirmed'].includes(r.appt_status)) {
        await db.query(`UPDATE outbox SET status = 'skipped', last_error = 'visit no longer booked' WHERE id = $1`, [r.id]);
        result.skipped++; continue;
      }
      // Only patient messages count; platform messages to the owner or staff (welcome, invites) are free.
      const counted = COUNTED.includes(r.channel) && r.tenant_id !== null && r.patient_id !== null;
      if (counted) {
        if (!limits.has(r.tenant_id)) {
          limits.set(r.tenant_id, (await tenantEntitlements(db, r.tenant_id)).limits.messages);
          sentThisMonth.set(r.tenant_id, (await db.query(
            `SELECT count(*)::int AS n FROM outbox WHERE tenant_id = $1 AND counted AND sent_at >= date_trunc('month', now())`, [r.tenant_id])).rows[0].n);
        }
        const max = limits.get(r.tenant_id);
        if (max !== null && (max === undefined || sentThisMonth.get(r.tenant_id)! >= max)) {
          await db.query(`UPDATE outbox SET status = 'failed', last_error = 'limit_reached' WHERE id = $1`, [r.id]);
          result.failed++; continue;
        }
      }
      // Lab messages name their receiver by role ("lab:patient:<case>"): the partner that queued it cannot read who that is.
      if (r.recipient.startsWith('lab:')) {
        const to = await labRecipient(db, r.recipient);
        if (!to) {
          await db.query(`UPDATE outbox SET status = 'failed', last_error = 'no_recipient' WHERE id = $1`, [r.id]);
          result.failed++; continue;
        }
        r.recipient = to.recipient; r.payload = { ...r.payload, ...to.payload };
        await db.query('UPDATE outbox SET recipient = $2, payload = $3 WHERE id = $1', [r.id, r.recipient, JSON.stringify(r.payload)]);
      }
      // Messenger and Instagram replies go through the clinic's page ("meta:<inbox channel>:<user id>").
      let auth: { token: string } | undefined;
      let to = r.recipient;
      if (r.recipient.startsWith('meta:')) {
        const [, channelId, psid] = r.recipient.split(':');
        const ch = (await db.query('SELECT access_token FROM inbox_channels WHERE id = $1 AND active', [channelId])).rows[0];
        if (!ch) {
          await db.query(`UPDATE outbox SET status = 'failed', last_error = 'channel_disconnected' WHERE id = $1`, [r.id]);
          result.failed++; continue;
        }
        to = psid; auth = ch.access_token ? { token: ch.access_token } : undefined;
      }
      const payload = { ...r.payload, link: linkFor(r.template, r.payload) };
      const text = render(r.template, payload, payload.locale === 'en' ? 'en' : 'ar');
      try {
        const { ref } = await provider.send({ channel: r.channel, to, text, auth });
        await db.query(`UPDATE outbox SET status = 'sent', sent_at = now(), provider_ref = $2, body = $3, counted = $4, attempts = attempts + 1 WHERE id = $1`,
          [r.id, ref, text, counted]);
        if (counted) sentThisMonth.set(r.tenant_id, sentThisMonth.get(r.tenant_id)! + 1);
        result.sent++;
      } catch (e) {
        const attempts = r.attempts + 1;
        const done = attempts >= MAX_ATTEMPTS;
        await db.query(
          `UPDATE outbox SET attempts = $2, last_error = $3, body = $4, status = $5, send_after = now() + make_interval(mins => $6) WHERE id = $1`,
          [r.id, attempts, (e as Error).message.slice(0, 300), text, done ? 'failed' : 'pending', 2 ** attempts]);
        if (done) result.failed++; else result.retried++;
      }
    }
    return result;
  });
}

/** Runs the worker in this process. */
export function startOutboxWorker(intervalMs: number, log: (e: unknown) => void) {
  let busy = false;
  const h = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await processOutbox(); } catch (e) { log(e); } finally { busy = false; }
  }, intervalMs);
  h.unref();
  return () => clearInterval(h);
}
