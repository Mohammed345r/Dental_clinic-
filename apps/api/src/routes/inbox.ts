/**
 * Omnichannel inbox (LOY-INBOX, FRD 16.1): clinic routes under /v1/clinic, the website chat under
 * /v1/public/chat, and the Messenger / Instagram webhook under /v1/hooks/meta.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { rateLimit } from '../lib/rate-limit.js';
import { config } from '../config.js';
import { aiProvider, AiUnavailable, logUsage } from '../services/ai.js';
import { tenantEntitlements } from '../services/access.js';
import { metaSignatureOk, parseMetaMessaging } from '../services/messaging.js';
import { visiblePatient } from '../services/patients.js';
import { closeConversation, deliver, event, inboxOn, linkPatient, receive, routeTenant, thread, threadForPatient, type Conv, type InboxChannel } from '../services/inbox.js';

const M = { module: 'LOY-INBOX' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function actor(db: Db, ctx: ClinicCtx) {
  const u = (await db.query('SELECT name FROM users WHERE id = $1', [ctx.userId])).rows[0];
  return { id: ctx.userId, name: u?.name ?? '' };
}

/** A user sees conversations of their branches, those not yet given a branch, and those assigned to them. */
const SEES = `($2 OR c.branch_id IS NULL OR c.branch_id = ANY($3::uuid[]) OR c.assignee_id = $4)`;

async function loadConv(db: Db, ctx: ClinicCtx, id: string): Promise<Conv> {
  if (!z.string().uuid().safeParse(id).success) throw notFound('Conversation not found');
  const c = (await db.query(`SELECT c.* FROM conversations c WHERE c.id = $1 AND ${SEES}`, [id, ctx.isOwner, ctx.visibleBranchIds, ctx.userId])).rows[0];
  if (!c) throw notFound('Conversation not found');
  return c;
}

async function view(db: Db, conv: Conv) {
  const c = (await db.query(
    `SELECT c.id, c.patient_id, c.branch_id, b.name AS branch, c.contact_name, c.contact_phone, c.status, c.handler, c.assignee_id, u.name AS assignee,
            c.team_role_id, r.name_ar AS team_ar, r.name_en AS team_en, c.last_channel, c.last_message_at, c.unread, c.opened_at, c.awaiting_since,
            ARRAY(SELECT jsonb_object_keys(c.handles)) AS handle_channels,
            p.record_no, p.mobile, p.locale
       FROM conversations c LEFT JOIN branches b ON b.id = c.branch_id LEFT JOIN users u ON u.id = c.assignee_id
       LEFT JOIN roles r ON r.id = c.team_role_id LEFT JOIN patients p ON p.id = c.patient_id
      WHERE c.id = $1`, [conv.id])).rows[0];
  // A number typed into the website chat is not verified: offered as a match, never linked on its own.
  const suggestion = !c.patient_id && c.contact_phone
    ? (await db.query(
        `SELECT id, first_name || ' ' || last_name AS name, record_no FROM patients WHERE mobile IN ($1, $2) AND is_active LIMIT 1`,
        [`+${c.contact_phone.replace(/[^0-9]/g, '')}`, c.contact_phone.replace(/[^0-9]/g, '')])).rows[0] ?? null
    : null;
  // FR-OMN-02: the channels a reply can go out on.
  const reply_channels: InboxChannel[] = [];
  if (c.mobile || c.contact_phone) reply_channels.push('whatsapp', 'sms');
  for (const h of c.handle_channels as string[]) if (h === 'messenger' || h === 'instagram') reply_channels.push(h);
  const used = (await db.query(`SELECT DISTINCT channel FROM conversation_messages WHERE conversation_id = $1 AND kind = 'in'`, [conv.id])).rows.map((r) => r.channel);
  if (used.includes('webchat')) reply_channels.push('webchat');
  if (c.patient_id && (used.includes('app') || (await db.query('SELECT 1 FROM patient_links WHERE patient_id = $1 AND revoked_at IS NULL', [c.patient_id])).rowCount)) reply_channels.push('app');
  const { handle_channels: _h, mobile: _m, ...rest } = c;
  return { ...rest, lead: !c.patient_id, suggestion, reply_channels, messages: await thread(db, conv) };
}

const listQ = z.object({
  status: z.enum(['open', 'pending', 'closed', 'active', 'all']).default('active'),
  mine: z.enum(['me', 'unassigned', 'all']).default('all'),
  channel: z.enum(['whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app']).optional(),
  leads: z.coerce.boolean().optional(),
  q: z.string().max(80).optional(),
  team_role_id: z.string().uuid().optional(),
});

export async function inboxRoutes(app: FastifyInstance) {
  app.get('/inbox', clinic(M, async (db, ctx, req) => {
    const q = listQ.parse(req.query);
    const rows = (await db.query(
      `SELECT c.id, c.patient_id, c.contact_name, c.contact_phone, c.status, c.handler, c.assignee_id, u.name AS assignee, c.team_role_id,
              c.last_channel, c.last_message_at, c.last_preview, c.unread, c.awaiting_since, c.branch_id, p.record_no
         FROM conversations c LEFT JOIN users u ON u.id = c.assignee_id LEFT JOIN patients p ON p.id = c.patient_id
        WHERE c.last_message_at IS NOT NULL AND ${SEES}
          AND ($1 = 'all' OR ($1 = 'active' AND c.status <> 'closed') OR c.status = $1)
          AND ($5 = 'all' OR ($5 = 'me' AND c.assignee_id = $4) OR ($5 = 'unassigned' AND c.assignee_id IS NULL))
          AND ($6::text IS NULL OR c.last_channel = $6 OR EXISTS (SELECT 1 FROM conversation_messages m WHERE m.conversation_id = c.id AND m.channel = $6))
          AND ($7::boolean IS NULL OR (c.patient_id IS NULL) = $7)
          AND ($8::text IS NULL OR c.contact_name ILIKE '%' || $8 || '%' OR c.contact_phone LIKE '%' || $8 || '%' OR p.record_no ILIKE '%' || $8 || '%')
          AND ($9::uuid IS NULL OR c.team_role_id = $9)
        ORDER BY (c.status = 'closed'), c.last_message_at DESC LIMIT 200`,
      [q.status, ctx.isOwner, ctx.visibleBranchIds, ctx.userId, q.mine, q.channel ?? null, q.leads ?? null, q.q?.trim() || null, q.team_role_id ?? null])).rows;
    return { conversations: rows };
  }));

  app.get('/inbox/count', clinic(M, async (db, ctx) => (await db.query(
    `SELECT count(*) FILTER (WHERE c.unread > 0)::int AS unread,
            count(*) FILTER (WHERE c.assignee_id = $4 AND c.awaiting_since IS NOT NULL)::int AS mine
       FROM conversations c WHERE c.status <> 'closed' AND $1::boolean IS NOT NULL AND ${SEES}`,
    [true, ctx.isOwner, ctx.visibleBranchIds, ctx.userId])).rows[0]));

  // People and teams a conversation can go to (FR-OMN-03).
  app.get('/inbox/agents', clinic(M, async (db) => ({
    agents: (await db.query(`SELECT u.id, u.name FROM users u WHERE u.is_active ORDER BY u.name`)).rows,
    teams: (await db.query(`SELECT id, name_ar, name_en FROM roles WHERE NOT is_owner ORDER BY name_en`)).rows,
  })));

  app.get('/inbox/stats', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const q = z.object({ from: z.string().date(), to: z.string().date() }).parse(req.query);
    const args = [ctx.tenantId, q.from, q.to];
    const replies = (await db.query(
      `SELECT m.author_id AS agent_id, u.name AS agent, m.channel, count(*)::int AS replies,
              round(avg(m.response_seconds))::int AS avg_response_seconds,
              percentile_disc(0.5) WITHIN GROUP (ORDER BY m.response_seconds)::int AS median_response_seconds
         FROM conversation_messages m LEFT JOIN users u ON u.id = m.author_id
        WHERE m.tenant_id = $1 AND m.kind = 'out' AND m.author_kind = 'agent' AND m.response_seconds IS NOT NULL
          AND m.created_at >= $2::date AND m.created_at < $3::date + 1
        GROUP BY GROUPING SETS ((m.author_id, u.name), (m.channel))`, args)).rows;
    const resolved = (await db.query(
      `SELECT r.agent_id, u.name AS agent, r.channel, count(*)::int AS resolved,
              round(avg(extract(epoch FROM r.closed_at - r.opened_at)))::int AS avg_resolution_seconds,
              round(avg(r.first_reply_seconds))::int AS avg_first_reply_seconds
         FROM conversation_resolutions r LEFT JOIN users u ON u.id = r.agent_id
        WHERE r.tenant_id = $1 AND r.closed_at >= $2::date AND r.closed_at < $3::date + 1
        GROUP BY GROUPING SETS ((r.agent_id, u.name), (r.channel))`, args)).rows;
    const byAgent = new Map<string, Record<string, unknown>>();
    const byChannel = new Map<string, Record<string, unknown>>();
    for (const r of replies) {
      if (r.channel) byChannel.set(r.channel, { channel: r.channel, ...byChannel.get(r.channel), replies: r.replies, avg_response_seconds: r.avg_response_seconds, median_response_seconds: r.median_response_seconds });
      else byAgent.set(r.agent_id ?? 'none', { agent_id: r.agent_id, agent: r.agent, ...byAgent.get(r.agent_id ?? 'none'), replies: r.replies, avg_response_seconds: r.avg_response_seconds, median_response_seconds: r.median_response_seconds });
    }
    for (const r of resolved) {
      const v = { resolved: r.resolved, avg_resolution_seconds: r.avg_resolution_seconds, avg_first_reply_seconds: r.avg_first_reply_seconds };
      if (r.channel) byChannel.set(r.channel, { channel: r.channel, ...byChannel.get(r.channel), ...v });
      else if (!r.channel && (r.agent_id || r.agent === null)) byAgent.set(r.agent_id ?? 'none', { agent_id: r.agent_id, agent: r.agent, ...byAgent.get(r.agent_id ?? 'none'), ...v });
    }
    return { agents: [...byAgent.values()], channels: [...byChannel.values()] };
  }));

  // ── Approved reply templates (FR-OMN-04): the owner writes and approves them.
  app.get('/inbox/templates', clinic(M, async (db) => ({
    templates: (await db.query('SELECT id, title, body, locale, use_for_bot, active, created_at FROM reply_templates ORDER BY active DESC, title')).rows,
  })));
  const tplBody = z.object({ title: z.string().trim().min(2).max(80), body: z.string().trim().min(2).max(1000), locale: z.enum(['ar', 'en']).default('ar'), use_for_bot: z.boolean().default(false), active: z.boolean().default(true) });
  app.post('/inbox/templates', clinic({ ...M, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = tplBody.parse(req.body);
    const row = (await db.query(
      `INSERT INTO reply_templates (tenant_id, title, body, locale, use_for_bot, active, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, title, body, locale, use_for_bot, active`,
      [ctx.tenantId, b.title, b.body, b.locale, b.use_for_bot, b.active, ctx.userId])).rows[0];
    reply.status(201);
    return row;
  }));
  app.put('/inbox/templates/:id', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const b = tplBody.parse(req.body);
    const row = (await db.query(
      `UPDATE reply_templates SET title = $2, body = $3, locale = $4, use_for_bot = $5, active = $6, approved_by = $7 WHERE id = $1 RETURNING id, title, body, locale, use_for_bot, active`,
      [(req.params as { id: string }).id, b.title, b.body, b.locale, b.use_for_bot, b.active, ctx.userId])).rows[0];
    if (!row) throw notFound('Template not found');
    return row;
  }));

  // ── Connected channels (FR-OMN-01). The page token is write-only.
  app.get('/inbox/channels', clinic(M, async (db, ctx) => {
    const t = (await db.query('SELECT slug FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    return {
      channels: (await db.query('SELECT id, channel, external_id, label, bot_enabled, active, access_token IS NOT NULL AS has_token, created_at FROM inbox_channels ORDER BY created_at')).rows,
      webchat_link: `${config.publicWebUrl}/chat/${t.slug}`,
      webhook: '/v1/hooks/meta',
    };
  }));
  const chBody = z.object({
    channel: z.enum(['whatsapp', 'sms', 'messenger', 'instagram', 'webchat']), external_id: z.string().trim().min(2).max(120).optional(),
    label: z.string().trim().min(2).max(80), access_token: z.string().min(10).max(1000).optional(), bot_enabled: z.boolean().default(false),
  });
  app.post('/inbox/channels', clinic({ ...M, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = chBody.parse(req.body);
    const slug = (await db.query('SELECT slug FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].slug;
    const external = b.channel === 'webchat' ? slug : b.external_id;
    if (!external) throw badRequest('external_id_required', 'Give the page, account or number id');
    const taken = await withPlatform(async (p) => (await p.query('SELECT tenant_id FROM inbox_channels WHERE channel = $1 AND external_id = $2', [b.channel, external])).rows[0]);
    if (taken) throw conflict('channel_taken', 'This channel is already connected', { yours: taken.tenant_id === ctx.tenantId });
    const row = (await db.query(
      `INSERT INTO inbox_channels (tenant_id, channel, external_id, label, access_token, bot_enabled) VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, channel, external_id, label, bot_enabled, active, access_token IS NOT NULL AS has_token`,
      [ctx.tenantId, b.channel, external, b.label, b.access_token ?? null, b.bot_enabled])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inbox.channel_connect', entity: 'inbox_channel', entityId: row.id, after: { channel: b.channel, external_id: external } });
    reply.status(201);
    return row;
  }));
  app.patch('/inbox/channels/:id', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ label: z.string().trim().min(2).max(80).optional(), bot_enabled: z.boolean().optional(), active: z.boolean().optional(), access_token: z.string().min(10).max(1000).optional() }).parse(req.body);
    const row = (await db.query(
      `UPDATE inbox_channels SET label = coalesce($2, label), bot_enabled = coalesce($3, bot_enabled), active = coalesce($4, active), access_token = coalesce($5, access_token)
        WHERE id = $1 RETURNING id, channel, external_id, label, bot_enabled, active, access_token IS NOT NULL AS has_token`,
      [(req.params as { id: string }).id, b.label ?? null, b.bot_enabled ?? null, b.active ?? null, b.access_token ?? null])).rows[0];
    if (!row) throw notFound('Channel not found');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'inbox.channel_update', entity: 'inbox_channel', entityId: row.id, after: { ...b, access_token: b.access_token ? 'set' : undefined } });
    return row;
  }));

  // ── One conversation
  app.get('/inbox/:id', clinic(M, async (db, ctx, req) => {
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    await db.query('UPDATE conversations SET unread = 0 WHERE id = $1', [conv.id]);
    return view(db, conv);
  }));

  // FR-OMN-03/05: status, branch, agent or team, linking a lead; every hand-over is kept in the thread.
  app.patch('/inbox/:id', clinic(M, async (db, ctx, req) => {
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    const b = z.object({
      status: z.enum(['open', 'pending', 'closed']).optional(),
      assignee_id: z.string().uuid().nullable().optional(),
      team_role_id: z.string().uuid().nullable().optional(),
      branch_id: z.string().uuid().nullable().optional(),
      patient_id: z.string().uuid().optional(),
      contact_name: z.string().trim().min(1).max(120).optional(),
    }).parse(req.body);
    const me = await actor(db, ctx);
    let id = conv.id;
    if (b.patient_id && b.patient_id !== conv.patient_id) {
      if (conv.patient_id) throw conflict('already_linked', 'This conversation belongs to another patient');
      await visiblePatient(db, ctx, b.patient_id);
      id = await linkPatient(db, conv, b.patient_id, me);
    }
    if (b.branch_id !== undefined && b.branch_id !== null && !ctx.isOwner && !ctx.visibleBranchIds.includes(b.branch_id)) throw forbidden('branch_not_visible', 'You cannot move it to that branch');
    if (b.branch_id !== undefined) await db.query('UPDATE conversations SET branch_id = $2 WHERE id = $1', [id, b.branch_id]);
    if (b.contact_name) await db.query('UPDATE conversations SET contact_name = $2 WHERE id = $1 AND patient_id IS NULL', [id, b.contact_name]);
    if (b.assignee_id !== undefined || b.team_role_id !== undefined) {
      const cur = (await db.query('SELECT assignee_id, team_role_id, handler FROM conversations WHERE id = $1', [id])).rows[0];
      if (b.assignee_id) {
        const ok = (await db.query('SELECT name FROM users WHERE id = $1 AND is_active', [b.assignee_id])).rows[0];
        if (!ok) throw badRequest('unknown_agent', 'No such active user');
      }
      const to = b.assignee_id !== undefined ? b.assignee_id : cur.assignee_id;
      const team = b.team_role_id !== undefined ? b.team_role_id : cur.team_role_id;
      await db.query(`UPDATE conversations SET assignee_id = $2, team_role_id = $3, handler = 'agent' WHERE id = $1`, [id, to, team]);
      if (to !== cur.assignee_id || team !== cur.team_role_id || cur.handler === 'bot') {
        await event(db, ctx.tenantId, id, 'handoff', me, { from: cur.handler === 'bot' ? 'bot' : 'agent', from_agent: cur.assignee_id, to_agent: to, team });
      }
    }
    if (b.status) {
      const now = (await db.query('SELECT * FROM conversations WHERE id = $1', [id])).rows[0] as Conv;
      if (b.status === 'closed') await closeConversation(db, now);
      else if (now.status !== b.status) {
        await db.query(`UPDATE conversations SET status = $2, opened_at = CASE WHEN status = 'closed' THEN now() ELSE opened_at END,
                          first_reply_at = CASE WHEN status = 'closed' THEN NULL ELSE first_reply_at END WHERE id = $1`, [id, b.status]);
      }
      if (now.status !== b.status) await event(db, ctx.tenantId, id, 'status', me, { status: b.status });
    }
    return view(db, (await db.query('SELECT * FROM conversations WHERE id = $1', [id])).rows[0]);
  }));

  // Reply on a channel, or an internal note only staff see.
  app.post('/inbox/:id/messages', clinic(M, async (db, ctx, req, reply) => {
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    const b = z.object({
      body: z.string().trim().min(1).max(2000), note: z.boolean().default(false),
      channel: z.enum(['whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app']).optional(), template_id: z.string().uuid().optional(),
    }).parse(req.body);
    const me = await actor(db, ctx);
    if (b.note) {
      await db.query(`INSERT INTO conversation_messages (tenant_id, conversation_id, kind, channel, body, author_kind, author_id, author_name) VALUES ($1,$2,'note','internal',$3,'agent',$4,$5)`,
        [ctx.tenantId, conv.id, b.body, me.id, me.name]);
    } else {
      if (b.template_id && !(await db.query('SELECT 1 FROM reply_templates WHERE id = $1 AND active', [b.template_id])).rowCount) throw badRequest('unknown_template', 'Not an approved template');
      const channel = (b.channel ?? conv.last_channel ?? 'whatsapp') as InboxChannel;
      if (channel === 'app' && !conv.patient_id) throw badRequest('no_handle', 'This contact cannot be reached on that channel');
      try {
        await deliver(db, conv, { channel, body: b.body, author: { kind: 'agent', id: me.id, name: me.name }, templateId: b.template_id ?? null });
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'no_phone' || code === 'no_handle') throw badRequest(code, 'This contact cannot be reached on that channel');
        throw e;
      }
      // Whoever answers an unassigned conversation takes it.
      if (!conv.assignee_id) await db.query(`UPDATE conversations SET assignee_id = $2, handler = 'agent' WHERE id = $1`, [conv.id, me.id]);
    }
    reply.status(201);
    return view(db, (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows[0]);
  }));

  // FR-OMN-04: summary plus suggestions, from approved templates only.
  app.post('/inbox/:id/assist', clinic(M, async (db, ctx, req) => {
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable('AI is not configured');
    const { locale } = z.object({ locale: z.enum(['ar', 'en']).default('ar') }).parse(req.body ?? {});
    const templates = (await db.query('SELECT id, title, body FROM reply_templates WHERE active ORDER BY title')).rows;
    const msgs = (await thread(db, conv)).filter((m) => m.kind !== 'event').slice(-30);
    const text = msgs.map((m) => `${m.kind === 'in' ? 'Contact' : m.kind === 'note' ? 'Note' : m.author_kind === 'system' ? 'Clinic (automatic)' : 'Clinic'} [${m.channel}]: ${m.body}`).join('\n');
    const r = await ai.inboxAssist({ thread: text, templates, locale });
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'inbox_assist', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: conv.id });
    const byId = new Map(templates.map((t) => [t.id, t]));
    const t = (await db.query('SELECT name, slug FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const first = conv.patient_id ? (await db.query('SELECT first_name FROM patients WHERE id = $1', [conv.patient_id])).rows[0]?.first_name : conv.contact_name?.split(' ')[0];
    const fill = (s: string) => s.replaceAll('{name}', first ?? '').replaceAll('{clinic}', t.name).replaceAll('{booking_link}', `${config.publicWebUrl}/book/${t.slug}`).trim();
    return {
      summary: r.summary,
      suggestions: r.template_ids.filter((id) => byId.has(id)).map((id) => ({ template_id: id, title: byId.get(id)!.title, text: fill(byId.get(id)!.body) })),
    };
  }));

  // FR-OMN-06: a payment link sent in the conversation, on its channel.
  app.post('/inbox/:id/payment-link', clinic(M, async (db, ctx, req, reply) => {
    if (!ctx.isOwner && !ctx.modules.has('RCM-BILL')) throw forbidden('module_not_granted', 'Billing is not part of your role', { module: 'RCM-BILL' });
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    if (!conv.patient_id) throw badRequest('lead_not_linked', 'Link the conversation to a patient first');
    const b = z.object({ amount: z.number().positive().max(1_000_000), note: z.string().max(200).optional(), channel: z.enum(['whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app']).optional() }).parse(req.body);
    const t = (await db.query('SELECT name, currency FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const token = randomBytes(24).toString('base64url');
    const link = (await db.query(
      `INSERT INTO payment_links (tenant_id, token_hash, patient_id, branch_id, amount, note, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '7 days') RETURNING id`,
      [ctx.tenantId, sha(token), conv.patient_id, conv.branch_id ?? ctx.branchId, b.amount, b.note ?? null, ctx.userId])).rows[0];
    const url = `${config.publicWebUrl}/pay/${token}`;
    const locale = (await db.query('SELECT locale FROM patients WHERE id = $1', [conv.patient_id])).rows[0]?.locale ?? 'ar';
    const body = locale === 'en' ? `Payment link for ${b.amount} ${t.currency}${b.note ? ` (${b.note})` : ''}: ${url}` : `لينك دفع بمبلغ ${b.amount} ${t.currency}${b.note ? ` (${b.note})` : ''}: ${url}`;
    const me = await actor(db, ctx);
    try {
      await deliver(db, conv, { channel: (b.channel ?? conv.last_channel ?? 'whatsapp') as InboxChannel, body, author: { kind: 'agent', id: me.id, name: me.name } });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'no_phone' || code === 'no_handle') throw badRequest(code, 'This contact cannot be reached on that channel');
      throw e;
    }
    await event(db, ctx.tenantId, conv.id, 'payment_link', me, { amount: b.amount, link_id: link.id });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payment_link.create', entity: 'payment_link', entityId: link.id, after: { amount: b.amount, via: 'inbox' } });
    reply.status(201);
    return view(db, (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows[0]);
  }));

  // FR-OMN-06: a visit booked, moved or cancelled from the conversation is noted in it.
  app.post('/inbox/:id/events', clinic(M, async (db, ctx, req) => {
    const conv = await loadConv(db, ctx, (req.params as { id: string }).id);
    const b = z.object({ kind: z.enum(['appointment_booked', 'appointment_moved', 'appointment_cancelled']), appointment_id: z.string().uuid() }).parse(req.body);
    const a = (await db.query('SELECT id, patient_id, lower(during) AS starts_at, status FROM appointments WHERE id = $1', [b.appointment_id])).rows[0];
    if (!a || a.patient_id !== conv.patient_id) throw badRequest('not_this_patient', "That visit is not this patient's");
    await event(db, ctx.tenantId, conv.id, b.kind, await actor(db, ctx), { appointment_id: a.id, starts_at: a.starts_at, status: a.status });
    return view(db, conv);
  }));

  // Open the patient's thread from the patient file.
  app.post('/patients/:id/conversation', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const c = await threadForPatient(db, ctx.tenantId, id);
    return { id: c.id };
  }));
}

// ───────────────────────────── Website chat (public)

async function chatTenant(slug: string) {
  return withPlatform(async (db) => {
    const t = (await db.query(
      `SELECT t.id, t.name, t.slug FROM tenants t JOIN inbox_channels ch ON ch.tenant_id = t.id AND ch.channel = 'webchat' AND ch.active
        WHERE t.slug = $1 AND t.kind = 'clinic'`, [slug])).rows[0];
    if (!t) throw notFound('Chat not found');
    const ent = await tenantEntitlements(db, t.id);
    if (!ent.modules.has('LOY-INBOX') || ent.access === 'none') throw forbidden('chat_closed', 'This clinic is not taking chats');
    const ch = (await db.query(`SELECT id, bot_enabled FROM inbox_channels WHERE tenant_id = $1 AND channel = 'webchat'`, [t.id])).rows[0];
    return { ...t, bot: ch.bot_enabled as boolean };
  });
}

const visitorMessages = (db: Db, visitor: string) => db.query(
  `SELECT m.id::text AS id, m.kind, m.body, m.author_kind, CASE WHEN m.author_kind = 'agent' THEN m.author_name END AS author_name, m.created_at
     FROM conversation_messages m WHERE m.visitor = $1 AND m.kind IN ('in', 'out') ORDER BY m.id`, [visitor]);

export async function chatPublicRoutes(app: FastifyInstance) {
  app.get('/chat/:slug', async (req) => {
    const t = await chatTenant((req.params as { slug: string }).slug);
    return { clinic: t.name, slug: t.slug };
  });

  // A visitor starts a chat and keeps the token in the browser; they only ever see their own chat.
  app.post('/chat/:slug/start', async (req, reply) => {
    const t = await chatTenant((req.params as { slug: string }).slug);
    const b = z.object({ name: z.string().trim().min(2).max(80), phone: z.string().trim().regex(/^\+?[0-9 ]{8,16}$/).optional(), text: z.string().trim().min(1).max(1000) }).parse(req.body);
    rateLimit(`chat-start:${req.ip}`, 10, 60 * 60_000);
    const token = randomBytes(24).toString('base64url');
    const visitor = sha(token);
    await withTenant(t.id, (db) => receive(db, { tenantId: t.id, channel: 'webchat', text: b.text, name: b.name, phone: b.phone?.replace(/\s/g, ''), visitor, bot: t.bot }));
    reply.status(201);
    return { token, messages: (await withTenant(t.id, (db) => visitorMessages(db, visitor))).rows };
  });

  app.get('/chat/:slug/messages', async (req) => {
    const t = await chatTenant((req.params as { slug: string }).slug);
    const { token } = z.object({ token: z.string().min(20).max(80) }).parse(req.query);
    return { messages: (await withTenant(t.id, (db) => visitorMessages(db, sha(token)))).rows };
  });

  app.post('/chat/:slug/messages', async (req, reply) => {
    const t = await chatTenant((req.params as { slug: string }).slug);
    const b = z.object({ token: z.string().min(20).max(80), text: z.string().trim().min(1).max(1000) }).parse(req.body);
    rateLimit(`chat-msg:${sha(b.token)}`, 30, 10 * 60_000);
    const visitor = sha(b.token);
    return withTenant(t.id, async (db) => {
      const conv = (await db.query('SELECT conversation_id, author_name FROM conversation_messages WHERE visitor = $1 ORDER BY id LIMIT 1', [visitor])).rows[0];
      if (!conv) throw notFound('Chat not found');
      await receive(db, { tenantId: t.id, channel: 'webchat', text: b.text, visitor, convId: conv.conversation_id, name: conv.author_name });
      reply.status(201);
      return { messages: (await visitorMessages(db, visitor)).rows };
    });
  });
}

// ───────────────────────────── Messenger and Instagram webhook

export async function metaHookRoutes(app: FastifyInstance) {
  app.get('/meta', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q['hub.mode'] === 'subscribe' && config.whatsappVerifyToken && q['hub.verify_token'] === config.whatsappVerifyToken) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    throw forbidden('bad_verify_token', 'Wrong verify token');
  });
  await app.register(async (sub) => {
    sub.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      (req as unknown as { raw_body: Buffer }).raw_body = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString('utf8') || '{}')); } catch (e) { done(e as Error, undefined); }
    });
    sub.post('/meta', async (req) => {
      const raw = (req as unknown as { raw_body: Buffer }).raw_body;
      if (!config.whatsappAppSecret || !metaSignatureOk(raw, req.headers['x-hub-signature-256'] as string | undefined, config.whatsappAppSecret)) {
        throw unauthorized('Bad signature');
      }
      let taken = 0;
      for (const m of parseMetaMessaging(req.body)) {
        const route = await withPlatform((db) => routeTenant(db, { channel: m.channel, to: m.to, from: m.from }));
        if (!route) continue;
        const bot = await withPlatform(async (db) => (await db.query('SELECT bot_enabled FROM inbox_channels WHERE id = $1', [route.channelId])).rows[0]?.bot_enabled ?? false);
        await withTenant(route.tenantId, async (db) => {
          if (!(await inboxOn(db, route.tenantId))) return;
          await receive(db, { tenantId: route.tenantId, channel: m.channel, text: m.text, handle: { id: m.from, via: route.channelId! }, ref: m.ref, bot });
          taken++;
        });
      }
      return { ok: true, taken };
    });
  });
}

/** WhatsApp and SMS messages that are not a reply to a visit message, or that it did not understand (FR-OMN-01). */
export async function inboxFromPhone(m: { channel: 'whatsapp' | 'sms'; from: string; to?: string; text: string; ref?: string; name?: string; handled?: string }) {
  const route = await withPlatform((db) => routeTenant(db, { channel: m.channel, to: m.to, from: m.from }));
  if (!route) return null;
  return withTenant(route.tenantId, async (db) => {
    if (!(await inboxOn(db, route.tenantId))) return null;
    return receive(db, { tenantId: route.tenantId, channel: m.channel, text: m.text, phone: m.from, ref: m.ref, name: m.name, handled: m.handled });
  });
}
