/**
 * The partner portal (FR-PKG-14, FR-PRT-01..05): an outside lab or aligner company is its own tenant
 * with its own subscription. It sees only the cases connected clinics assign to it — row security
 * (migration 020) shows it those rows and nothing of the patient beyond the label on the case.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, limitReached, notFound } from '../lib/errors.js';
import { config } from '../config.js';
import { manualMove, partnerStats, STAGES } from '../domain/lab.js';
import { withinLimit } from '../domain/limits.js';
import { usage } from '../services/usage.js';
import { addComment, addFile, caseNeedsDesign, caseParts, getCase, logEvent, moveStage, readFile, summarize, tickStep, type Actor, type CaseRow } from '../services/lab.js';

const PORTAL = 'PRT-PORTAL', FLOW = 'PRT-FLOW', COMMS = 'PRT-COMMS';
const uuid = z.string().uuid();

/** A partner-portal route: a signed-in user of a partner tenant, with the module checks of any route. */
function partner<T>(opts: { module: string | string[]; ownerOnly?: boolean }, h: (db: Db, ctx: ClinicCtx, req: FastifyRequest, reply: FastifyReply) => Promise<T>) {
  return clinic(opts, async (db, ctx, req, reply) => {
    const kind = (await db.query('SELECT kind FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0]?.kind;
    if (kind !== 'partner') throw forbidden('partners_only', 'This is the partner portal');
    return h(db, ctx, req, reply);
  });
}

async function actor(db: Db, ctx: ClinicCtx): Promise<Actor> {
  const u = (await db.query('SELECT name FROM users WHERE id = $1', [ctx.userId])).rows[0];
  return { userId: ctx.userId, tenantId: ctx.tenantId, party: 'partner', name: u.name };
}

async function partnerCase(db: Db, ctx: ClinicCtx, id: string): Promise<CaseRow> {
  const c = await getCase(db, id);
  if (c.partner_id !== ctx.tenantId) throw notFound('Lab case not found');
  return c;
}

// Never the patient's id, phone or file (FR-PRT-02): only the label set when the case was assigned.
const CASE_COLS = `l.id, l.number, l.product_type, l.material, l.work, l.teeth, l.shade, l.due_date, l.stage, l.stage_at, l.notes,
  l.patient_ref, l.dentist_name, l.cost, l.invoice_ref, l.assigned_at, l.delivered_at, l.remake_of, l.remake_reason, pl.clinic_name, l.tenant_id AS clinic_id`;

async function view(db: Db, id: string) {
  const c = (await db.query(
    `SELECT ${CASE_COLS}, r.number AS remake_of_number FROM lab_cases l
       JOIN partner_links pl ON pl.tenant_id = l.tenant_id AND pl.partner_tenant_id = l.partner_id AND pl.status = 'active'
       LEFT JOIN lab_cases r ON r.id = l.remake_of AND r.partner_id = l.partner_id
      WHERE l.id = $1`, [id])).rows[0];
  if (!c) throw notFound('Lab case not found');
  const parts = await caseParts(db, id);
  // The partner reads the people of the clinic only as names on what they wrote.
  const followers = (await db.query('SELECT DISTINCT author_id AS user_id, author_name AS name FROM lab_case_comments WHERE case_id = $1 AND party = $2', [id, 'clinic'])).rows;
  return { ...c, cost: Number(c.cost), ...parts, followers };
}

export async function partnerRoutes(app: FastifyInstance) {
  app.addContentTypeParser(['application/octet-stream', 'application/pdf', 'image/jpeg', 'image/png', 'model/stl', 'model/obj', 'application/ply', 'application/zip',
    'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'],
  { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 }, (_req, body, done) => done(null, body));

  // Before signing in: who is inviting, so the join page can say so (FR-PKG-15).
  app.get('/invites/:token', async (req) => {
    const { token } = req.params as { token: string };
    const hash = createHash('sha256').update(token).digest('hex');
    const l = await withPlatform(async (db) => (await db.query(
      `SELECT clinic_name, name, email, kind FROM partner_links WHERE token_hash = $1 AND status = 'invited'`, [hash])).rows[0]);
    if (!l) throw notFound('This invitation is no longer open');
    return l;
  });

  // FR-PRT-01: the signed-in partner takes the invitation; its package limits the clinics it can serve (FR-PKG-12).
  app.post('/links/accept', partner({ module: PORTAL, ownerOnly: true }, async (db, ctx, req) => {
    const { token } = z.object({ token: z.string().min(10).max(100) }).parse(req.body);
    const used = await usage(db, ctx.tenantId);
    if (!withinLimit(ctx.ent.limits, 'connected_clinics', used.connected_clinics, 1)) throw limitReached('connected_clinics', []);
    const hash = createHash('sha256').update(token).digest('hex');
    // The clinic's row is not the partner's to read until it is accepted, so the hand-over runs at platform level.
    const link = await withPlatform(async (pdb) => {
      const l = (await pdb.query(`SELECT id, tenant_id, clinic_name FROM partner_links WHERE token_hash = $1 AND status = 'invited' FOR UPDATE`, [hash])).rows[0];
      if (!l) throw notFound('This invitation is no longer open');
      const dup = (await pdb.query(`SELECT 1 FROM partner_links WHERE tenant_id = $1 AND partner_tenant_id = $2 AND status = 'active'`, [l.tenant_id, ctx.tenantId])).rowCount;
      if (dup) throw conflict('already_connected', 'You are already connected to this clinic');
      await pdb.query(`UPDATE partner_links SET partner_tenant_id = $2, status = 'active', accepted_at = now(), token_hash = NULL WHERE id = $1`, [l.id, ctx.tenantId]);
      await audit(pdb, { tenantId: l.tenant_id, actorKind: 'partner', actorId: ctx.userId, action: 'partner.accept', entity: 'partner_link', entityId: l.id, after: { partner_tenant_id: ctx.tenantId } });
      return l;
    });
    return { id: link.id, clinic_name: link.clinic_name };
  }));

  app.get('/clinics', partner({ module: PORTAL }, async (db, ctx) => {
    const links = (await db.query(`SELECT id, tenant_id AS clinic_id, clinic_name, kind, status, accepted_at, revoked_at FROM partner_links ORDER BY status, clinic_name`)).rows;
    const cases = (await db.query('SELECT tenant_id, assigned_at, delivered_at, remake_of, stage FROM lab_cases WHERE partner_id = $1', [ctx.tenantId])).rows;
    return links.map((l) => ({ ...l, ...partnerStats(l.status === 'active' ? cases.filter((c) => c.tenant_id === l.clinic_id) : []) }));
  }));

  app.get('/cases', partner({ module: PORTAL }, async (db, ctx, req) => {
    const q = z.object({ stage: z.enum(STAGES).optional(), clinic_id: uuid.optional(), closed: z.coerce.boolean().default(false) }).parse(req.query);
    return (await db.query(
      `SELECT ${CASE_COLS},
              (SELECT count(*)::int FROM lab_case_steps s WHERE s.case_id = l.id AND s.kind = 'production') AS steps,
              (SELECT count(*)::int FROM lab_case_steps s WHERE s.case_id = l.id AND s.kind = 'production' AND s.done_at IS NOT NULL) AS steps_done
         FROM lab_cases l JOIN partner_links pl ON pl.tenant_id = l.tenant_id AND pl.partner_tenant_id = l.partner_id AND pl.status = 'active'
        WHERE l.partner_id = $1 AND ($2::text IS NULL OR l.stage = $2) AND ($3::uuid IS NULL OR l.tenant_id = $3)
          AND ($4 OR $2::text IS NOT NULL OR l.stage IN ('new', 'design', 'approval', 'production'))
        ORDER BY l.due_date NULLS LAST, l.assigned_at DESC LIMIT 500`,
      [ctx.tenantId, q.stage ?? null, q.clinic_id ?? null, q.closed])).rows.map((r) => ({ ...r, cost: Number(r.cost) }));
  }));

  app.get('/cases/:id', partner({ module: PORTAL }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await partnerCase(db, ctx, id);
    return view(db, id);
  }));

  app.get('/cases/:id/files/:fileId', partner({ module: PORTAL }, async (db, ctx, req, reply) => {
    const { id, fileId } = req.params as { id: string; fileId: string };
    const c = await partnerCase(db, ctx, id);
    const f = await readFile(db, c, fileId, await actor(db, ctx));
    return reply.header('content-disposition', `attachment; filename="${encodeURIComponent(f.name)}"`).header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store').type(f.mime).send(f.body);
  }));

  // FR-LFL-01, FR-PRT-03: designs (with the design workflow) and finished outputs into the same case.
  app.post('/cases/:id/files', partner({ module: PORTAL }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await partnerCase(db, ctx, id);
    const q = z.object({ slot: z.enum(['design', 'output', 'voice', 'other']), name: z.string().min(1).max(200) }).parse(req.query);
    if (q.slot === 'design' && !ctx.modules.has(FLOW)) throw forbidden('module_not_subscribed', 'Your package does not include the design workflow', { modules: [FLOW] });
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('empty_file', 'Send the file as the request body');
    const f = await addFile(db, c, await actor(db, ctx), { slot: q.slot, name: q.name, body: req.body,
      mime: typeof req.headers['content-type'] === 'string' && req.headers['content-type'] !== 'application/octet-stream' ? req.headers['content-type'] : undefined });
    reply.status(201);
    return { ...f, case: await view(db, id) };
  }));

  // The partner starts work: design for designed products, production for the rest.
  app.post('/cases/:id/start', partner({ module: PORTAL }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await partnerCase(db, ctx, id);
    const { stage } = z.object({ stage: z.enum(['design', 'production']) }).parse(req.body);
    const err = manualMove(c.stage, stage, { needsDesign: await caseNeedsDesign(db, c), party: 'partner' });
    if (err) throw conflict(err, `A case in ${c.stage} cannot move to ${stage}`);
    await moveStage(db, c, stage, await actor(db, ctx));
    return view(db, id);
  }));

  app.post('/cases/:id/steps/:stepId', partner({ module: [PORTAL, FLOW] }, async (db, ctx, req) => {
    const { id, stepId } = req.params as { id: string; stepId: string };
    const c = await partnerCase(db, ctx, id);
    const { done } = z.object({ done: z.boolean() }).parse(req.body);
    await tickStep(db, c, stepId, done, await actor(db, ctx));
    return view(db, id);
  }));

  // FR-PRT-05: the partner's invoice sets the case cost, which the dentist's commission deducts (FR-COM-02).
  app.post('/cases/:id/invoice', partner({ module: PORTAL }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await partnerCase(db, ctx, id);
    const q = z.object({ amount: z.coerce.number().min(0).max(1_000_000), ref: z.string().trim().min(1).max(80), name: z.string().min(1).max(200).optional() }).parse(req.query);
    if (['fitted', 'cancelled'].includes(c.stage)) throw conflict('case_closed', 'This case is closed');
    const a = await actor(db, ctx);
    if (Buffer.isBuffer(req.body) && req.body.length) await addFile(db, c, a, { slot: 'invoice', name: q.name ?? `${q.ref}.pdf`, body: req.body });
    await db.query('UPDATE lab_cases SET cost = $2, invoice_ref = $3, updated_at = now() WHERE id = $1', [id, q.amount, q.ref]);
    await logEvent(db, c, a, 'invoice', { amount: q.amount, ref: q.ref, before: Number(c.cost) });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'partner', actorId: ctx.userId, action: 'lab_case.invoice', entity: 'lab_case', entityId: id, after: { amount: q.amount, ref: q.ref } });
    reply.status(201);
    return view(db, id);
  }));

  app.post('/cases/:id/comments', partner({ module: [PORTAL, COMMS] }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await partnerCase(db, ctx, id);
    const b = z.object({
      body: z.string().max(4000).default(''), tooth: z.string().regex(/^\d{2}$/).nullable().optional(),
      pin: z.object({ file_id: uuid, x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullable().optional(),
      mentions: z.array(uuid).max(20).default([]), voice_file_id: uuid.nullable().optional(),
    }).refine((x) => x.body.trim() || x.voice_file_id, { message: 'Write something or record a voice note' }).parse(req.body);
    await addComment(db, c, await actor(db, ctx), b, { translate: true });
    reply.status(201);
    return view(db, id);
  }));

  app.post('/cases/:id/summary', partner({ module: [PORTAL, COMMS] }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await partnerCase(db, ctx, id);
    const locale = (await db.query('SELECT locale FROM users WHERE id = $1', [ctx.userId])).rows[0]?.locale === 'en' ? 'en' : 'ar';
    const r = await summarize(db, c, await actor(db, ctx), locale);
    if (!r) throw conflict('ai_unavailable', 'AI is not configured');
    return r;
  }));
}
