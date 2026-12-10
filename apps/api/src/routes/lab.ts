/**
 * The digital lab on the clinic side (FRD 15): the workspace board and case page (LAB-WS),
 * design approval and production steps (LAB-FLOW), outside partners (LAB-PARTNER) and the
 * case conversation (LAB-COMMS). The partner's side is in routes/partner.ts.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { config } from '../config.js';
import { labFlag } from '../domain/operations.js';
import { DEFAULT_STEPS, manualMove, OPEN_STAGES, partnerStats, patientRef, PRODUCTS, SLOTS, STAGES, type Product } from '../domain/lab.js';
import { tenantEntitlements } from '../services/access.js';
import { usage } from '../services/usage.js';
import { withinLimit } from '../domain/limits.js';
import { enqueue } from '../services/outbox.js';
import { visiblePatient } from '../services/patients.js';
import {
  addComment, addFile, caseNeedsDesign, caseParts, getCase, logEvent, moveStage, readFile, reviewDesign, seedSteps, summarize, tickStep, type Actor, type CaseRow,
} from '../services/lab.js';

const WS = 'LAB-WS', FLOW = 'LAB-FLOW', PRT = 'LAB-PARTNER', COMMS = 'LAB-COMMS';
const uuid = z.string().uuid();

async function actor(db: Db, ctx: ClinicCtx): Promise<Actor> {
  const u = (await db.query('SELECT name FROM users WHERE id = $1', [ctx.userId])).rows[0];
  return { userId: ctx.userId, tenantId: ctx.tenantId, party: 'clinic', name: u.name };
}

/** The case, if this user may see its patient (FR-USR-03). */
async function clinicCase(db: Db, ctx: ClinicCtx, id: string): Promise<CaseRow> {
  const c = await getCase(db, id);
  if (c.tenant_id !== ctx.tenantId) throw notFound('Lab case not found');
  await visiblePatient(db, ctx, c.patient_id);
  return c;
}

async function workspace(db: Db, ctx: ClinicCtx, id: string) {
  const c = (await db.query(
    `SELECT l.*, p.first_name, p.last_name, p.record_no, u.name AS dentist, lower(a.during) AS fit_at, r.number AS remake_of_number,
            pl.id AS link_id, pl.name AS partner_name, pl.status AS link_status
       FROM lab_cases l JOIN patients p ON p.id = l.patient_id JOIN users u ON u.id = l.dentist_id
       LEFT JOIN appointments a ON a.id = l.fit_appointment_id AND a.status NOT IN ('cancelled', 'no_show')
       LEFT JOIN lab_cases r ON r.id = l.remake_of
       LEFT JOIN partner_links pl ON pl.tenant_id = l.tenant_id AND pl.partner_tenant_id = l.partner_id AND pl.status <> 'invited'
      WHERE l.id = $1 ORDER BY pl.status = 'active' DESC LIMIT 1`, [id])).rows[0];
  const parts = await caseParts(db, id);
  const followers = (await db.query('SELECT f.user_id, u.name FROM lab_case_followers f JOIN users u ON u.id = f.user_id WHERE f.case_id = $1 ORDER BY u.name', [id])).rows;
  const remakes = (await db.query('SELECT id, number, remake_reason, stage FROM lab_cases WHERE remake_of = $1 ORDER BY created_at', [id])).rows;
  return { ...c, cost: Number(c.cost), flag: labFlag(c), ...parts, followers, remakes, following: followers.some((f) => f.user_id === ctx.userId) };
}

/** FR-PKG-15/16: a partner is assignable only with an active subscription and room in its monthly case limit. */
async function partnerState(partnerTenantId: string) {
  return withPlatform(async (pdb) => {
    const ent = await tenantEntitlements(pdb, partnerTenantId);
    const used = await usage(pdb, partnerTenantId);
    return { active: ent.access === 'full', state: ent.state, room: withinLimit(ent.limits, 'active_cases_month', used.active_cases_month, 1) };
  });
}

const sendFile = (reply: FastifyReply, f: { name: string; mime: string; body: Buffer }) =>
  reply.header('content-disposition', `attachment; filename="${encodeURIComponent(f.name)}"`).header('x-content-type-options', 'nosniff')
    .header('cache-control', 'private, no-store').type(f.mime).send(f.body);

export async function labRoutes(app: FastifyInstance) {
  app.addContentTypeParser(['application/octet-stream', 'application/pdf', 'image/jpeg', 'image/png', 'model/stl', 'model/obj', 'application/ply', 'application/zip',
    'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'],
  { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 }, (_req, body, done) => done(null, body));

  // ── FR-LWS-03/04/06: the board and the list, with filters; late and at-risk cases flagged.
  app.get('/lab/board', clinic({ module: WS }, async (db, ctx, req) => {
    const q = z.object({
      dentist_id: uuid.optional(), branch_id: uuid.optional(), partner_id: uuid.optional(), product_type: z.enum(PRODUCTS).optional(),
      stage: z.enum(STAGES).optional(), due: z.enum(['overdue', 'week', 'flagged']).optional(), closed: z.coerce.boolean().default(false),
    }).parse(req.query);
    const rows = (await db.query(
      `SELECT l.id, l.number, l.patient_id, l.product_type, l.material, l.work, l.teeth, l.shade, l.due_date, l.stage, l.stage_at, l.status, l.lab_name,
              l.partner_id, l.remake_of, l.branch_id, l.dentist_id, p.first_name, p.last_name, u.name AS dentist_name, b.name AS branch_name, lower(a.during) AS fit_at,
              (SELECT count(*)::int FROM lab_case_comments m WHERE m.case_id = l.id) AS comments,
              (SELECT count(*)::int FROM lab_case_steps s WHERE s.case_id = l.id AND s.kind = 'production') AS steps,
              (SELECT count(*)::int FROM lab_case_steps s WHERE s.case_id = l.id AND s.kind = 'production' AND s.done_at IS NOT NULL) AS steps_done
         FROM lab_cases l JOIN patients p ON p.id = l.patient_id JOIN users u ON u.id = l.dentist_id JOIN branches b ON b.id = l.branch_id
         LEFT JOIN appointments a ON a.id = l.fit_appointment_id AND a.status NOT IN ('cancelled', 'no_show')
        WHERE ($1 OR l.branch_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR l.dentist_id = $3) AND ($4::uuid IS NULL OR l.branch_id = $4) AND ($5::uuid IS NULL OR l.partner_id = $5)
          AND ($6::text IS NULL OR l.product_type = $6) AND ($7::text IS NULL OR l.stage = $7)
          AND ($8 OR $7::text IS NOT NULL OR l.stage IN ('new', 'design', 'approval', 'production', 'delivered'))
          AND ($9::text IS NULL OR ($9 = 'overdue' AND l.due_date < current_date) OR ($9 = 'week' AND l.due_date < current_date + 7) OR $9 = 'flagged')
        ORDER BY l.due_date NULLS LAST, l.created_at DESC LIMIT 500`,
      [ctx.isOwner, ctx.visibleBranchIds, q.dentist_id ?? null, q.branch_id ?? null, q.partner_id ?? null, q.product_type ?? null, q.stage ?? null, q.closed, q.due ?? null])).rows
      .map((r) => ({ ...r, flag: labFlag(r) }));
    const partners = ctx.modules.has(PRT)
      ? (await db.query(`SELECT DISTINCT ON (partner_tenant_id) partner_tenant_id AS id, name FROM partner_links WHERE partner_tenant_id IS NOT NULL ORDER BY partner_tenant_id, invited_at DESC`)).rows
      : [];
    return { cases: q.due === 'flagged' ? rows.filter((r) => r.flag) : rows, partners };
  }));

  app.get('/lab-cases/:id/workspace', clinic({ module: WS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await clinicCase(db, ctx, id);
    return workspace(db, ctx, id);
  }));

  // FR-LWS-02: the prescription — product, material, shade, teeth, due date.
  app.put('/lab-cases/:id/prescription', clinic({ module: WS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const b = z.object({
      product_type: z.enum(PRODUCTS), material: z.string().trim().max(80).nullable(), shade: z.string().max(20).nullable(),
      teeth: z.array(z.string().regex(/^\d{2}$/)).max(32), due_date: z.string().date().nullable(), notes: z.string().max(2000).nullable(),
    }).parse(req.body);
    if (!OPEN_STAGES.includes(c.stage)) throw conflict('case_closed', 'This case is closed');
    if (b.product_type !== c.product_type) {
      if (!['new', 'design'].includes(c.stage)) throw conflict('design_closed', 'The product cannot change once the design is under review');
      await db.query('UPDATE lab_cases SET product_type = $2 WHERE id = $1', [id, b.product_type]);
      await seedSteps(db, c, b.product_type);
    }
    await db.query('UPDATE lab_cases SET material = $2, shade = $3, teeth = $4, due_date = $5, notes = $6, updated_at = now() WHERE id = $1',
      [id, b.material, b.shade, b.teeth, b.due_date, b.notes]);
    await logEvent(db, c, await actor(db, ctx), 'edited', { product_type: b.product_type, material: b.material, shade: b.shade, teeth: b.teeth, due_date: b.due_date });
    return workspace(db, ctx, id);
  }));

  // FR-LWS-02, FR-LFL-01: files go into slots; every version stays.
  app.post('/lab-cases/:id/files', clinic({ module: WS }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const q = z.object({ slot: z.enum(SLOTS), name: z.string().min(1).max(200), shared: z.enum(['true', 'false']).default('true') }).parse(req.query);
    if (q.slot === 'design' && !ctx.modules.has(FLOW)) throw forbidden('module_not_granted', 'Design upload needs the design workflow', { modules: [FLOW] });
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('empty_file', 'Send the file as the request body');
    const f = await addFile(db, c, await actor(db, ctx), { slot: q.slot, name: q.name, body: req.body, shared: q.shared === 'true',
      mime: typeof req.headers['content-type'] === 'string' && req.headers['content-type'] !== 'application/octet-stream' ? req.headers['content-type'] : undefined });
    reply.status(201);
    return { ...f, case: await workspace(db, ctx, id) };
  }));

  // A radiograph, photo, CBCT or scan already in the patient's imaging goes onto the case without a second upload.
  app.post('/lab-cases/:id/files/from-image', clinic({ module: WS }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const b = z.object({ image_id: uuid, shared: z.boolean().default(true) }).parse(req.body);
    const img = (await db.query('SELECT id, kind, original_key, original_name, format, bytes FROM images WHERE id = $1 AND patient_id = $2 AND deleted_at IS NULL',
      [b.image_id, c.patient_id])).rows[0];
    if (!img) throw notFound('Image not found');
    if ((await db.query('SELECT 1 FROM lab_case_files WHERE case_id = $1 AND image_id = $2', [id, img.id])).rowCount) throw conflict('already_attached', 'This image is already on the case');
    const slot = img.kind === 'cbct' ? 'cbct' : img.kind === 'scan' ? 'scan' : /photo/.test(img.kind) ? 'photo' : 'xray';
    const mime = { dicom: 'application/dicom', jpeg: 'image/jpeg', png: 'image/png', tiff: 'image/tiff', stl: 'model/stl', ply: 'application/ply', obj: 'model/obj' }[img.format as string];
    const f = await addFile(db, c, await actor(db, ctx), { slot, name: img.original_name, bytes: Number(img.bytes), storageKey: img.original_key, imageId: img.id, shared: b.shared, mime });
    reply.status(201);
    return { ...f, case: await workspace(db, ctx, id) };
  }));

  // FR-LWS-05: downloads are part of the history.
  app.get('/lab-cases/:id/files/:fileId', clinic({ module: WS }, async (db, ctx, req, reply) => {
    const { id, fileId } = req.params as { id: string; fileId: string };
    const c = await clinicCase(db, ctx, id);
    return sendFile(reply, await readFile(db, c, fileId, await actor(db, ctx)));
  }));

  // FR-PRT-02: the clinic chooses which files the partner gets.
  app.patch('/lab-cases/:id/files/:fileId', clinic({ module: WS }, async (db, ctx, req) => {
    const { id, fileId } = req.params as { id: string; fileId: string };
    const c = await clinicCase(db, ctx, id);
    const b = z.object({ shared: z.boolean() }).parse(req.body);
    const f = (await db.query(`UPDATE lab_case_files SET shared = $3 WHERE id = $1 AND case_id = $2 AND party = 'clinic' RETURNING name`, [fileId, id, b.shared])).rows[0];
    if (!f) throw notFound('File not found');
    await logEvent(db, c, await actor(db, ctx), b.shared ? 'file_shared' : 'file_hidden', { file_id: fileId, name: f.name });
    return workspace(db, ctx, id);
  }));

  app.post('/lab-cases/:id/stage', clinic({ module: WS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const b = z.object({ stage: z.enum(STAGES), note: z.string().max(500).optional() }).parse(req.body);
    const err = manualMove(c.stage, b.stage, { needsDesign: await caseNeedsDesign(db, c), party: 'clinic' });
    if (err) throw conflict(err, `A case in ${c.stage} cannot move to ${b.stage} by hand`);
    await moveStage(db, c, b.stage, await actor(db, ctx), b.note);
    return workspace(db, ctx, id);
  }));

  app.post('/lab-cases/:id/follow', clinic({ module: WS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await clinicCase(db, ctx, id);
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    if (on) await db.query('INSERT INTO lab_case_followers (tenant_id, case_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [ctx.tenantId, id, ctx.userId]);
    else await db.query('DELETE FROM lab_case_followers WHERE case_id = $1 AND user_id = $2', [id, ctx.userId]);
    return workspace(db, ctx, id);
  }));

  // ── LAB-FLOW: design decision (FR-LFL-02), production steps (FR-LFL-03), checklists (FR-LFL-04)
  app.post('/lab-cases/:id/designs/:fileId/review', clinic({ module: FLOW }, async (db, ctx, req) => {
    const { id, fileId } = req.params as { id: string; fileId: string };
    const c = await clinicCase(db, ctx, id);
    const b = z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().max(1000).optional() }).parse(req.body);
    await reviewDesign(db, c, fileId, b.decision, b.note, await actor(db, ctx));
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: `lab_design.${b.decision}`, entity: 'lab_case', entityId: id, after: { file_id: fileId, note: b.note } });
    return workspace(db, ctx, id);
  }));

  app.post('/lab-cases/:id/steps/:stepId', clinic({ module: FLOW }, async (db, ctx, req) => {
    const { id, stepId } = req.params as { id: string; stepId: string };
    const c = await clinicCase(db, ctx, id);
    const { done } = z.object({ done: z.boolean() }).parse(req.body);
    await tickStep(db, c, stepId, done, await actor(db, ctx));
    return workspace(db, ctx, id);
  }));

  app.get('/lab/step-templates', clinic({ module: FLOW }, async (db, ctx) => {
    const rows = (await db.query('SELECT product_type, steps, updated_at FROM lab_step_templates WHERE tenant_id = $1', [ctx.tenantId])).rows;
    return PRODUCTS.map((p) => {
      const own = rows.find((r) => r.product_type === p);
      return { product_type: p, steps: own?.steps ?? DEFAULT_STEPS[p], custom: !!own, updated_at: own?.updated_at ?? null };
    });
  }));

  app.put('/lab/step-templates/:product', clinic({ module: FLOW, ownerOnly: true }, async (db, ctx, req) => {
    const product = z.enum(PRODUCTS).parse((req.params as { product: string }).product) as Product;
    const b = z.object({
      steps: z.array(z.object({ name: z.string().trim().min(1).max(60), kind: z.enum(['design', 'production']) })).min(1).max(20).nullable(),
    }).parse(req.body);
    if (b.steps && !b.steps.some((s) => s.kind === 'production')) throw badRequest('no_production_step', 'Keep at least one production step');
    if (b.steps && b.steps.some((s, i) => s.kind === 'design' && b.steps!.slice(0, i).some((x) => x.kind === 'production'))) {
      throw badRequest('design_steps_first', 'Design steps come before production steps');
    }
    if (b.steps) {
      await db.query(`INSERT INTO lab_step_templates (tenant_id, product_type, steps, updated_by) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (tenant_id, product_type) DO UPDATE SET steps = $3, updated_by = $4, updated_at = now()`, [ctx.tenantId, product, JSON.stringify(b.steps), ctx.userId]);
    } else {
      await db.query('DELETE FROM lab_step_templates WHERE tenant_id = $1 AND product_type = $2', [ctx.tenantId, product]);
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_steps.update', entity: 'lab_step_template', entityId: null, after: { product, steps: b.steps } });
    return { product_type: product, steps: b.steps ?? DEFAULT_STEPS[product], custom: !!b.steps };
  }));

  // ── LAB-PARTNER (FR-PRT-01, -04, -06; FR-PKG-15/16)
  app.get('/lab/partners', clinic({ module: PRT }, async (db) => {
    const links = (await db.query(
      `SELECT pl.id, pl.partner_tenant_id, pl.name, pl.email, pl.kind, pl.status, pl.invited_at, pl.accepted_at, pl.revoked_at, u.name AS invited_by
         FROM partner_links pl JOIN users u ON u.id = pl.invited_by ORDER BY pl.status = 'revoked', pl.invited_at DESC`)).rows;
    const out = [];
    for (const l of links) {
      const cases = l.partner_tenant_id
        ? (await db.query('SELECT assigned_at, delivered_at, remake_of, stage FROM lab_cases WHERE partner_id = $1', [l.partner_tenant_id])).rows : [];
      const st = l.status === 'active' ? await partnerState(l.partner_tenant_id) : null;
      out.push({ ...l, ...partnerStats(cases), subscription: st ? (st.active ? 'active' : st.state) : null });
    }
    return out;
  }));

  app.post('/lab/partners', clinic({ module: PRT, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = z.object({ name: z.string().trim().min(2).max(120), email: z.string().email().max(200), kind: z.enum(['lab', 'aligners', 'other']).default('lab') }).parse(req.body);
    const clinicName = (await db.query('SELECT name FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].name;
    const token = randomBytes(24).toString('base64url');
    let row;
    try {
      row = (await db.query(
        `INSERT INTO partner_links (tenant_id, clinic_name, name, email, kind, token_hash, invited_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [ctx.tenantId, clinicName, b.name, b.email.toLowerCase(), b.kind, createHash('sha256').update(token).digest('hex'), ctx.userId])).rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw conflict('already_invited', 'This e-mail already has an open invitation');
      throw e;
    }
    // FR-PKG-15: the link signs in an existing partner, or takes a new one to the partner packages first.
    await enqueue(db, { tenantId: ctx.tenantId, channel: 'email', template: 'partner_invite', recipient: b.email, payload: { clinic: clinicName, token, locale: 'ar' } });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'partner.invite', entity: 'partner_link', entityId: row.id, after: { name: b.name, email: b.email } });
    reply.status(201);
    // The owner can also pass the link on by hand, as with staff invitations.
    return { id: row.id, invite_token: token, link: `${config.publicWebUrl}/partner/join/${token}` };
  }));

  // FR-PRT-06: access ends at once; open cases come back to the clinic.
  app.post('/lab/partners/:id/revoke', clinic({ module: PRT, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const l = (await db.query(`UPDATE partner_links SET status = 'revoked', revoked_at = now(), revoked_by = $2, token_hash = NULL
                                WHERE id = $1 AND status <> 'revoked' RETURNING partner_tenant_id, name`, [id, ctx.userId])).rows[0];
    if (!l) throw notFound('Partner not found');
    let returned = 0;
    if (l.partner_tenant_id) {
      const a = await actor(db, ctx);
      const open = (await db.query(`SELECT * FROM lab_cases WHERE partner_id = $1 AND stage = ANY($2)`, [l.partner_tenant_id, OPEN_STAGES.filter((s) => s !== 'delivered')])).rows as CaseRow[];
      for (const c of open) {
        await db.query(`UPDATE lab_cases SET partner_id = NULL, patient_ref = NULL, dentist_name = NULL, assigned_at = NULL, updated_at = now() WHERE id = $1`, [c.id]);
        await logEvent(db, c, a, 'unassigned', { partner: l.name, reason: 'revoked' });
        returned++;
      }
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'partner.revoke', entity: 'partner_link', entityId: id, after: { returned } });
    return { returned };
  }));

  // Assign to a connected partner, move to another, or take back (FR-PKG-15/16).
  app.post('/lab-cases/:id/assign', clinic({ module: PRT }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const { link_id } = z.object({ link_id: uuid.nullable() }).parse(req.body);
    if (!['new', 'design', 'approval', 'production'].includes(c.stage)) throw conflict('case_closed', 'Only work not yet delivered can change hands');
    const a = await actor(db, ctx);
    if (!link_id) {
      if (!c.partner_id) return workspace(db, ctx, id);
      await db.query('UPDATE lab_cases SET partner_id = NULL, patient_ref = NULL, dentist_name = NULL, assigned_at = NULL, updated_at = now() WHERE id = $1', [id]);
      await logEvent(db, c, a, 'unassigned', {});
      return workspace(db, ctx, id);
    }
    const l = (await db.query(`SELECT partner_tenant_id, name, status FROM partner_links WHERE id = $1`, [link_id])).rows[0];
    if (!l) throw notFound('Partner not found');
    if (l.status !== 'active') throw conflict('partner_not_connected', 'This partner has not accepted the invitation');
    if (l.partner_tenant_id === c.partner_id) return workspace(db, ctx, id);
    const st = await partnerState(l.partner_tenant_id);
    if (!st.active) throw conflict('partner_inactive', 'The partner\'s subscription is not active');
    if (!st.room) throw conflict('partner_limit', 'The partner has reached its monthly case limit');
    const p = (await db.query('SELECT first_name, last_name, sex, birth_date FROM patients WHERE id = $1', [c.patient_id])).rows[0];
    const dentist = (await db.query('SELECT name FROM users WHERE id = $1', [c.dentist_id])).rows[0].name;
    await db.query(`UPDATE lab_cases SET partner_id = $2, lab_name = $3, patient_ref = $4, dentist_name = $5, assigned_at = now(), updated_at = now() WHERE id = $1`,
      [id, l.partner_tenant_id, l.name, patientRef(p), dentist]);
    await logEvent(db, c, a, 'assigned', { partner: l.name, from: c.partner_id ? c.lab_name : null });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_case.assign', entity: 'lab_case', entityId: id, after: { partner: l.name } });
    return workspace(db, ctx, id);
  }));

  // ── LAB-COMMS (FR-LCM-01..04)
  const commentBody = z.object({
    body: z.string().max(4000).default(''), tooth: z.string().regex(/^\d{2}$/).nullable().optional(),
    pin: z.object({ file_id: uuid, x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullable().optional(),
    mentions: z.array(uuid).max(20).default([]), mention_partner: z.boolean().default(false), voice_file_id: uuid.nullable().optional(),
  }).refine((b) => b.body.trim() || b.voice_file_id, { message: 'Write something or record a voice note' });

  app.post('/lab-cases/:id/comments', clinic({ module: COMMS }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const b = commentBody.parse(req.body);
    await addComment(db, c, await actor(db, ctx), b, { translate: !!c.partner_id });
    reply.status(201);
    return workspace(db, ctx, id);
  }));

  app.post('/lab-cases/:id/summary', clinic({ module: COMMS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await clinicCase(db, ctx, id);
    const locale = (await db.query('SELECT locale FROM users WHERE id = $1', [ctx.userId])).rows[0]?.locale === 'en' ? 'en' : 'ar';
    const r = await summarize(db, await getCase(db, c.id), await actor(db, ctx), locale);
    if (!r) throw conflict('ai_unavailable', 'AI is not configured');
    return r;
  }));

  // People who can be mentioned on a case: the clinic's active team.
  app.get('/lab/people', clinic({ module: COMMS }, async (db) =>
    (await db.query('SELECT id, name FROM users WHERE is_active ORDER BY name')).rows));
}

