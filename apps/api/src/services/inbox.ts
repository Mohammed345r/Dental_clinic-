/**
 * Omnichannel inbox (LOY-INBOX, FRD 16.1).
 *
 * FR-OMN-01/02: every message from WhatsApp, SMS, Messenger, Instagram, the website chat and the patient app
 * lands in one thread per patient. WhatsApp and SMS match the patient by the (verified) number; a sender we
 * cannot match is a lead until someone links them. A number typed into the website chat is not verified, so it
 * is only offered as a match, never linked on its own.
 * FR-OMN-05: the website chat and Messenger can start with the bot, which answers only with approved templates
 * and hands over to a person when asked or after two turns; every handover is an event in the thread.
 * FR-OMN-07: each agent reply records how long the contact waited; closing records the resolution time.
 */
import type { Db } from '../db/pool.js';
import { config } from '../config.js';
import { enqueueReturning } from './outbox.js';
import { tenantEntitlements } from './access.js';

export type InboxChannel = 'whatsapp' | 'sms' | 'messenger' | 'instagram' | 'webchat' | 'app';
export const INBOX_CHANNELS: InboxChannel[] = ['whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app'];

const variants = (phone: string) => {
  const d = phone.replace(/[^0-9]/g, '');
  return [`+${d}`, d];
};

/** Which clinic an inbound message is for: the connected channel, else the clinic that last wrote to that number. */
export async function routeTenant(db: Db, m: { channel: InboxChannel; to?: string; from: string }): Promise<{ tenantId: string; channelId: string | null } | null> {
  if (m.to) {
    const ch = (await db.query('SELECT id, tenant_id FROM inbox_channels WHERE channel = $1 AND external_id = $2 AND active', [m.channel, m.to])).rows[0];
    if (ch) return { tenantId: ch.tenant_id, channelId: ch.id };
  }
  if (m.channel !== 'whatsapp' && m.channel !== 'sms') return null;
  const [plus, bare] = variants(m.from);
  const last = (await db.query(
    `SELECT tenant_id FROM outbox WHERE recipient IN ($1, $2) AND tenant_id IS NOT NULL AND patient_id IS NOT NULL AND status = 'sent'
      ORDER BY sent_at DESC LIMIT 1`, [plus, bare])).rows[0];
  if (last) return { tenantId: last.tenant_id, channelId: null };
  const owners = (await db.query(`SELECT DISTINCT tenant_id FROM patients WHERE mobile IN ($1, $2) AND is_active`, [plus, bare])).rows;
  return owners.length === 1 ? { tenantId: owners[0].tenant_id, channelId: null } : null;
}

export async function inboxOn(db: Db, tenantId: string) {
  const ent = await tenantEntitlements(db, tenantId);
  return ent.access !== 'none' && ent.modules.has('LOY-INBOX');
}

interface Conv {
  id: string; tenant_id: string; patient_id: string | null; branch_id: string | null; contact_name: string | null; contact_phone: string | null;
  handles: Record<string, { id: string; via: string }>; status: string; handler: 'bot' | 'agent'; assignee_id: string | null; team_role_id: string | null;
  last_channel: string | null; opened_at: Date; first_reply_at: Date | null; awaiting_since: Date | null; bot_turns: number;
}

async function patientByPhone(db: Db, tenantId: string, phone: string) {
  const [plus, bare] = variants(phone);
  return (await db.query(
    'SELECT id, first_name, last_name FROM patients WHERE tenant_id = $1 AND mobile IN ($2, $3) AND is_active ORDER BY created_at LIMIT 1',
    [tenantId, plus, bare])).rows[0] as { id: string; first_name: string; last_name: string } | undefined;
}

async function firstBranch(db: Db, patientId: string) {
  return (await db.query('SELECT branch_id FROM patient_branches WHERE patient_id = $1 LIMIT 1', [patientId])).rows[0]?.branch_id ?? null;
}

/** The patient's thread, made on first use. */
export type { Conv };
export async function threadForPatient(db: Db, tenantId: string, patientId: string): Promise<Conv> {
  const found = (await db.query('SELECT * FROM conversations WHERE tenant_id = $1 AND patient_id = $2', [tenantId, patientId])).rows[0];
  if (found) return found;
  const p = (await db.query('SELECT first_name, last_name, mobile FROM patients WHERE id = $1', [patientId])).rows[0];
  return (await db.query(
    `INSERT INTO conversations (tenant_id, patient_id, branch_id, contact_name, contact_phone, status) VALUES ($1,$2,$3,$4,$5,'closed') RETURNING *`,
    [tenantId, patientId, await firstBranch(db, patientId), `${p.first_name} ${p.last_name}`, p.mobile])).rows[0];
}

/** FR-OMN-02: a lead linked to a patient joins the patient's thread (merged if they already had one). Returns the thread kept. */
export async function linkPatient(db: Db, conv: Conv, patientId: string, by: { id: string; name: string } | null): Promise<string> {
  const other = (await db.query('SELECT id FROM conversations WHERE tenant_id = $1 AND patient_id = $2 AND id <> $3', [conv.tenant_id, patientId, conv.id])).rows[0];
  if (other) {
    await db.query('UPDATE conversation_messages SET conversation_id = $2 WHERE conversation_id = $1', [conv.id, other.id]);
    await db.query('UPDATE conversation_resolutions SET conversation_id = $2 WHERE conversation_id = $1', [conv.id, other.id]);
    await db.query(
      `UPDATE conversations o SET handles = o.handles || c.handles, unread = o.unread + c.unread,
              status = CASE WHEN c.status <> 'closed' THEN c.status ELSE o.status END,
              awaiting_since = LEAST(o.awaiting_since, c.awaiting_since),
              last_message_at = GREATEST(o.last_message_at, c.last_message_at),
              last_preview = CASE WHEN c.last_message_at > coalesce(o.last_message_at, '-infinity') THEN c.last_preview ELSE o.last_preview END,
              last_channel = CASE WHEN c.last_message_at > coalesce(o.last_message_at, '-infinity') THEN c.last_channel ELSE o.last_channel END
         FROM conversations c WHERE o.id = $1 AND c.id = $2`, [other.id, conv.id]);
    await db.query('DELETE FROM conversations WHERE id = $1', [conv.id]);
    await event(db, conv.tenant_id, other.id, 'merged', by, { from: conv.id });
    return other.id;
  }
  const p = (await db.query('SELECT first_name, last_name, mobile FROM patients WHERE id = $1', [patientId])).rows[0];
  await db.query(
    `UPDATE conversations SET patient_id = $2, contact_name = $3, contact_phone = coalesce(contact_phone, $4), branch_id = coalesce(branch_id, $5) WHERE id = $1`,
    [conv.id, patientId, `${p.first_name} ${p.last_name}`, p.mobile, await firstBranch(db, patientId)]);
  await event(db, conv.tenant_id, conv.id, 'linked', by, { patient_id: patientId });
  return conv.id;
}

export async function event(db: Db, tenantId: string, convId: string, kind: string, by: { id: string; name: string } | null, detail: Record<string, unknown> = {}) {
  await db.query(
    `INSERT INTO conversation_messages (tenant_id, conversation_id, kind, channel, author_kind, author_id, author_name, detail)
     VALUES ($1,$2,'event','internal',$3,$4,$5,$6)`,
    [tenantId, convId, by ? 'agent' : 'system', by?.id ?? null, by?.name ?? null, JSON.stringify({ kind, ...detail })]);
}

/**
 * One inbound message. `patientId` is given when the sender is known for sure (the patient app);
 * `phone` is trusted for WhatsApp and SMS only.
 */
export async function receive(db: Db, m: {
  tenantId: string; channel: InboxChannel; text: string; phone?: string; handle?: { id: string; via: string }; name?: string;
  patientId?: string; visitor?: string; ref?: string; convId?: string; bot?: boolean; handled?: string;
}) {
  const trusted = m.channel === 'whatsapp' || m.channel === 'sms';
  let patient = m.patientId ?? null;
  if (!patient && trusted && m.phone) patient = (await patientByPhone(db, m.tenantId, m.phone))?.id ?? null;

  let conv: Conv | undefined;
  if (m.convId) conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [m.convId])).rows[0];
  if (!conv && patient) conv = await threadForPatient(db, m.tenantId, patient);
  if (!conv && m.handle) conv = (await db.query(`SELECT * FROM conversations WHERE tenant_id = $1 AND handles -> $2 ->> 'id' = $3`, [m.tenantId, m.channel, m.handle.id])).rows[0];
  if (!conv && trusted && m.phone) conv = (await db.query('SELECT * FROM conversations WHERE tenant_id = $1 AND patient_id IS NULL AND contact_phone = ANY($2)', [m.tenantId, variants(m.phone)])).rows[0];
  if (!conv) {
    conv = (await db.query(
      `INSERT INTO conversations (tenant_id, contact_name, contact_phone, handles, handler) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [m.tenantId, m.name ?? null, m.phone ?? null, JSON.stringify(m.handle ? { [m.channel]: m.handle } : {}), m.bot ? 'bot' : 'agent'])).rows[0] as Conv;
  } else if (m.handle && !conv.handles?.[m.channel]) {
    await db.query(`UPDATE conversations SET handles = handles || $2 WHERE id = $1`, [conv.id, JSON.stringify({ [m.channel]: m.handle })]);
  }
  if (patient && !conv.patient_id) conv = { ...conv, id: await linkPatient(db, conv, patient, null) };

  const preview = m.text.slice(0, 140);
  const msg = (await db.query(
    `INSERT INTO conversation_messages (tenant_id, conversation_id, kind, channel, body, author_kind, author_name, external_ref, visitor, detail)
     VALUES ($1,$2,'in',$3,$4,'contact',$5,$6,$7,$8) RETURNING id, created_at`,
    [m.tenantId, conv.id, m.channel, m.text, m.name ?? conv.contact_name, m.ref ?? null, m.visitor ?? null, JSON.stringify(m.handled ? { handled: m.handled } : {})])).rows[0];
  // A reply the reminder system already understood ("confirm") needs no one; anything else waits for an answer.
  const waits = !m.handled;
  conv = (await db.query(
    `UPDATE conversations SET
        opened_at = CASE WHEN status = 'closed' AND $3 THEN now() ELSE opened_at END,
        first_reply_at = CASE WHEN status = 'closed' AND $3 THEN NULL ELSE first_reply_at END,
        status = CASE WHEN $3 THEN 'open' ELSE status END,
        unread = unread + CASE WHEN $3 THEN 1 ELSE 0 END,
        awaiting_since = CASE WHEN $3 THEN coalesce(awaiting_since, now()) ELSE awaiting_since END,
        last_channel = $2, last_message_at = now(), last_preview = $4
      WHERE id = $1 RETURNING *`, [conv.id, m.channel, waits, preview])).rows[0] as Conv;

  if (waits && conv.handler === 'bot') await botTurn(db, conv, m.text, m.channel, m.visitor);
  return { conversation_id: conv.id, message_id: msg.id as string };
}

async function fill(db: Db, conv: Conv, body: string) {
  const t = (await db.query('SELECT name, slug FROM tenants WHERE id = $1', [conv.tenant_id])).rows[0];
  const first = conv.patient_id ? (await db.query('SELECT first_name FROM patients WHERE id = $1', [conv.patient_id])).rows[0]?.first_name : conv.contact_name?.split(' ')[0];
  return body.replaceAll('{name}', first ?? '').replaceAll('{clinic}', t.name).replaceAll('{booking_link}', `${config.publicWebUrl}/book/${t.slug}`).replace(/\s+([،,.!])/g, '$1').trim();
}

const HUMAN = /\b(agent|human|person|someone|staff)\b|موظف|حد يرد|كلم حد|بني آدم|إنسان|حد من العيادة/i;

/** FR-OMN-05: the bot answers from approved templates, and hands over to a person when asked or after two turns. */
async function botTurn(db: Db, conv: Conv, text: string, channel: InboxChannel, visitor?: string) {
  const handOver = async (reason: string) => {
    await db.query(`UPDATE conversations SET handler = 'agent' WHERE id = $1`, [conv.id]);
    await event(db, conv.tenant_id, conv.id, 'handoff', null, { from: 'bot', to: 'agent', reason });
  };
  if (HUMAN.test(text)) return handOver('asked');
  if (conv.bot_turns >= 2) return handOver('turns');
  const templates = (await db.query('SELECT id, title, body FROM reply_templates WHERE tenant_id = $1 AND active AND use_for_bot ORDER BY created_at', [conv.tenant_id])).rows;
  if (!templates.length) return handOver('no_template');
  const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
  const pick = conv.bot_turns === 0 ? templates[0]
    : templates.map((t) => ({ t, n: `${t.title} ${t.body}`.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w: string) => words.has(w)).length }))
      .sort((a, b) => b.n - a.n)[0].t;
  await deliver(db, conv, { channel, body: await fill(db, conv, pick.body), author: { kind: 'bot' }, templateId: pick.id, visitor });
  await db.query('UPDATE conversations SET bot_turns = bot_turns + 1 WHERE id = $1', [conv.id]);
}

/** Sends a reply on a channel and records it in the thread. */
export async function deliver(db: Db, conv: Conv, r: {
  channel: InboxChannel; body: string; author: { kind: 'agent' | 'bot'; id?: string; name?: string }; templateId?: string | null; visitor?: string | null;
}) {
  let outboxId: number | null = null;
  if (r.channel === 'whatsapp' || r.channel === 'sms') {
    const to = conv.patient_id ? (await db.query('SELECT mobile FROM patients WHERE id = $1', [conv.patient_id])).rows[0]?.mobile ?? conv.contact_phone : conv.contact_phone;
    if (!to) throw Object.assign(new Error('no_phone'), { code: 'no_phone' });
    const locale = conv.patient_id ? (await db.query('SELECT locale FROM patients WHERE id = $1', [conv.patient_id])).rows[0]?.locale : 'ar';
    outboxId = await enqueueReturning(db, { tenantId: conv.tenant_id, channel: r.channel, template: 'inbox_reply', recipient: to, patientId: conv.patient_id, payload: { text: r.body, locale } });
  } else if (r.channel === 'messenger' || r.channel === 'instagram') {
    const h = conv.handles?.[r.channel];
    if (!h) throw Object.assign(new Error('no_handle'), { code: 'no_handle' });
    outboxId = await enqueueReturning(db, { tenantId: conv.tenant_id, channel: r.channel, template: 'inbox_reply', recipient: `meta:${h.via}:${h.id}`, patientId: conv.patient_id, payload: { text: r.body } });
  } else if (r.channel === 'webchat' && !r.visitor) {
    r.visitor = (await db.query(`SELECT visitor FROM conversation_messages WHERE conversation_id = $1 AND visitor IS NOT NULL ORDER BY id DESC LIMIT 1`, [conv.id])).rows[0]?.visitor ?? null;
    if (!r.visitor) throw Object.assign(new Error('no_handle'), { code: 'no_handle' });
  }
  const agent = r.author.kind === 'agent';
  const waited = agent && conv.awaiting_since ? Math.max(0, Math.round((Date.now() - new Date(conv.awaiting_since).getTime()) / 1000)) : null;
  const row = (await db.query(
    `INSERT INTO conversation_messages (tenant_id, conversation_id, kind, channel, body, author_kind, author_id, author_name, template_id, outbox_id, visitor, response_seconds)
     VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, created_at`,
    [conv.tenant_id, conv.id, r.channel, r.body, r.author.kind, r.author.id ?? null, r.author.name ?? null, r.templateId ?? null, outboxId, r.visitor ?? null, waited])).rows[0];
  await db.query(
    `UPDATE conversations SET last_channel = $2, last_message_at = now(), last_preview = $3,
            awaiting_since = CASE WHEN $4 THEN NULL ELSE awaiting_since END,
            first_reply_at = CASE WHEN $4 THEN coalesce(first_reply_at, now()) ELSE first_reply_at END,
            unread = CASE WHEN $4 THEN 0 ELSE unread END
      WHERE id = $1`, [conv.id, r.channel, r.body.slice(0, 140), agent]);
  return row;
}

/** FR-OMN-07: closing records the spell for the resolution-time report. */
export async function closeConversation(db: Db, conv: Conv) {
  if (conv.status === 'closed') return;
  await db.query(
    `INSERT INTO conversation_resolutions (tenant_id, conversation_id, agent_id, channel, opened_at, first_reply_seconds)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [conv.tenant_id, conv.id, conv.assignee_id, conv.last_channel, conv.opened_at,
     conv.first_reply_at ? Math.round((new Date(conv.first_reply_at).getTime() - new Date(conv.opened_at).getTime()) / 1000) : null]);
  await db.query(`UPDATE conversations SET status = 'closed', awaiting_since = NULL, unread = 0 WHERE id = $1`, [conv.id]);
}

/** The thread: inbox messages plus the reminders and notices the clinic sent the patient (FR-OMN-05 keeps the full history). */
export async function thread(db: Db, conv: Conv) {
  const own = (await db.query(
    `SELECT m.id::text, m.kind, m.channel, m.body, m.author_kind, m.author_id, coalesce(m.author_name, u.name) AS author_name, m.template_id,
            m.response_seconds, m.detail, m.created_at, o.status AS delivery_status, o.delivery
       FROM conversation_messages m LEFT JOIN users u ON u.id = m.author_id LEFT JOIN outbox o ON o.id = m.outbox_id
      WHERE m.conversation_id = $1 ORDER BY m.id`, [conv.id])).rows;
  const sent = conv.patient_id ? (await db.query(
    `SELECT 'o' || id AS id, 'out' AS kind, channel, coalesce(body, '') AS body, 'system' AS author_kind, NULL::uuid AS author_id, NULL AS author_name,
            NULL::uuid AS template_id, NULL::int AS response_seconds, jsonb_build_object('template', template) AS detail, sent_at AS created_at, status AS delivery_status, delivery
       FROM outbox WHERE patient_id = $1 AND status = 'sent' AND channel IN ('whatsapp', 'sms') AND template <> 'inbox_reply'
      ORDER BY sent_at DESC LIMIT 50`, [conv.patient_id])).rows : [];
  return [...own, ...sent].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
}
