/**
 * Device bridge (FRD 6.2, IMG-BRIDGE).
 *
 * A small agent on a clinic computer watches the folders the imaging software exports to (every sensor,
 * panoramic, scanner and CAD program can export DICOM, image or STL/PLY/OBJ files: FR-BRG-03) and uploads
 * each new file into the patient open at that chair (FR-BRG-01). It pairs with a one-time code from the
 * clinic's settings and then authenticates with its own token. When the internet or the server is down,
 * or no patient is open at the chair, the agent keeps the file and retries; the file's hash is its
 * client_ref, so a retry never makes a second image (FR-CLD-02).
 *
 * The Admin keeps the device list (device_models); the clinic picks its devices per chair (chair_devices).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { clinic, platform } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { tenantEntitlements } from '../services/access.js';
import { visiblePatient } from '../services/patients.js';
import { ingestImage, KINDS } from './images.js';

const M = { module: 'IMG-BRIDGE' };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const DEVICE_KINDS = ['sensor', 'panoramic', 'cbct', 'intraoral_camera', 'intraoral_scanner', 'cad'] as const;

// ───────────────────────────── Clinic: agents, devices per chair, the open patient

export async function bridgeRoutes(app: FastifyInstance) {
  app.get('/bridge', clinic(M, async (db, ctx) => {
    const agents = (await db.query(
      `SELECT a.id, a.name, a.branch_id, b.name AS branch, a.version, a.os, a.paired_at, a.last_seen_at, a.queued, u.name AS paired_by,
              a.last_seen_at > now() - interval '2 minutes' AS online
         FROM bridge_agents a JOIN branches b ON b.id = a.branch_id JOIN users u ON u.id = a.paired_by
        WHERE a.revoked_at IS NULL AND a.branch_id = ANY($1) ORDER BY a.paired_at`, [ctx.visibleBranchIds])).rows;
    const chairs = (await db.query(
      `SELECT c.id, c.branch_id, c.chair, c.agent_id, c.watch_folder, d.id AS device_id, d.kind, d.vendor, d.model, d.default_kind
         FROM chair_devices c JOIN device_models d ON d.id = c.device_model_id WHERE c.branch_id = ANY($1) ORDER BY c.chair, d.kind`, [ctx.visibleBranchIds])).rows;
    const focus = (await db.query(
      `SELECT f.branch_id, f.chair, f.patient_id, p.first_name || ' ' || p.last_name AS patient, f.kind, f.teeth, f.set_at, u.name AS set_by
         FROM chair_focus f JOIN patients p ON p.id = f.patient_id JOIN users u ON u.id = f.set_by WHERE f.branch_id = ANY($1)`, [ctx.visibleBranchIds])).rows;
    const devices = (await db.query(`SELECT id, kind, vendor, model, protocols, integration, default_kind, folder_hint FROM device_models WHERE is_active ORDER BY kind, vendor, model`)).rows;
    const branch = (await db.query('SELECT id, chairs FROM branches WHERE id = $1', [ctx.branchId])).rows[0];
    return { agents, chairs, focus, devices, branch };
  }));

  // A one-time code typed into the agent on the clinic computer. Ten minutes, one use.
  app.post('/bridge/pairing', clinic(M, async (db, ctx, _req, reply) => {
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    await db.query(`INSERT INTO bridge_pairings (code_hash, tenant_id, branch_id, created_by, expires_at) VALUES ($1,$2,$3,$4, now() + interval '10 minutes')`,
      [hash(code), ctx.tenantId, ctx.branchId, ctx.userId]);
    reply.status(201);
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_in: 600, server: config.publicWebUrl };
  }));

  app.delete('/bridge/agents/:id', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const r = await db.query('UPDATE bridge_agents SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL AND branch_id = ANY($2) RETURNING name', [id, ctx.visibleBranchIds]);
    if (!r.rowCount) throw notFound('Agent not found');
    await db.query('UPDATE chair_devices SET agent_id = NULL WHERE agent_id = $1', [id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'bridge.revoke', entity: 'bridge_agent', entityId: id, before: r.rows[0] });
    return { ok: true };
  }));

  // FR-BRG-03: which device sits at which chair, served by which agent, exporting to which folder.
  app.post('/bridge/chairs', clinic(M, async (db, ctx, req, reply) => {
    const b = z.object({
      chair: z.number().int().min(1).max(99), device_model_id: z.string().uuid(),
      agent_id: z.string().uuid().nullable().default(null), watch_folder: z.string().trim().max(400).nullable().default(null),
    }).parse(req.body);
    const branch = (await db.query('SELECT chairs FROM branches WHERE id = $1', [ctx.branchId])).rows[0];
    if (b.chair > branch.chairs) throw badRequest('no_such_chair', 'This branch has fewer chairs');
    if (!(await db.query('SELECT 1 FROM device_models WHERE id = $1 AND is_active', [b.device_model_id])).rowCount) throw notFound('Device not in the list');
    if (b.agent_id && !(await db.query('SELECT 1 FROM bridge_agents WHERE id = $1 AND branch_id = $2 AND revoked_at IS NULL', [b.agent_id, ctx.branchId])).rowCount) throw notFound('Agent not found in this branch');
    const r = (await db.query(
      `INSERT INTO chair_devices (tenant_id, branch_id, chair, device_model_id, agent_id, watch_folder) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (branch_id, chair, device_model_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, watch_folder = EXCLUDED.watch_folder RETURNING id`,
      [ctx.tenantId, ctx.branchId, b.chair, b.device_model_id, b.agent_id, b.watch_folder])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'bridge.chair', entity: 'chair_device', entityId: r.id, after: b });
    reply.status(201);
    return r;
  }));

  app.delete('/bridge/chairs/:id', clinic(M, async (db, ctx, req) => {
    const r = await db.query('DELETE FROM chair_devices WHERE id = $1 AND branch_id = ANY($2)', [(req.params as { id: string }).id, ctx.visibleBranchIds]);
    if (!r.rowCount) throw notFound();
    return { ok: true };
  }));

  // FR-BRG-01: "this patient is in chair 2": captures from chair 2's devices go to their file.
  app.put('/bridge/focus', clinic({ module: 'IMG-CLOUD' }, async (db, ctx, req) => {
    const b = z.object({ chair: z.number().int().min(1).max(99), patient_id: z.string().uuid(), kind: z.enum(KINDS).nullable().default(null),
      teeth: z.array(z.number().int().min(11).max(85)).max(32).default([]) }).parse(req.body);
    await visiblePatient(db, ctx, b.patient_id);
    await db.query(
      `INSERT INTO chair_focus (tenant_id, branch_id, chair, patient_id, kind, teeth, set_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (branch_id, chair) DO UPDATE SET patient_id = $4, kind = $5, teeth = $6, set_by = $7, set_at = now()`,
      [ctx.tenantId, ctx.branchId, b.chair, b.patient_id, b.kind, b.teeth, ctx.userId]);
    return { ok: true };
  }));
  app.get('/bridge/focus', clinic({ module: 'IMG-CLOUD' }, async (db, ctx) => (await db.query(
    `SELECT f.chair, f.patient_id, p.first_name || ' ' || p.last_name AS patient, f.kind, f.teeth, f.set_at,
            EXISTS (SELECT 1 FROM chair_devices c WHERE c.branch_id = f.branch_id AND c.chair = f.chair) AS has_devices
       FROM chair_focus f JOIN patients p ON p.id = f.patient_id WHERE f.branch_id = $1 ORDER BY f.chair`, [ctx.branchId])).rows));
  app.delete('/bridge/focus/:chair', clinic({ module: 'IMG-CLOUD' }, async (db, ctx, req) => {
    await db.query('DELETE FROM chair_focus WHERE branch_id = $1 AND chair = $2', [ctx.branchId, Number((req.params as { chair: string }).chair)]);
    return { ok: true };
  }));
}

// ───────────────────────────── The agent's own API (/v1/bridge)

interface Agent { id: string; tenant_id: string; branch_id: string; name: string }
async function agentFrom(req: FastifyRequest): Promise<Agent> {
  const h = req.headers.authorization;
  const token = h?.startsWith('Bridge ') ? h.slice(7) : null;
  if (!token) throw unauthorized('Bridge token required');
  const a = (await withPlatform((db) => db.query('SELECT id, tenant_id, branch_id, name FROM bridge_agents WHERE token_hash = $1 AND revoked_at IS NULL', [hash(token)]))).rows[0];
  if (!a) throw unauthorized('This agent is not paired (or was removed)');
  return a;
}

async function agentConfig(db: Db, a: Agent) {
  const watches = (await db.query(
    `SELECT c.chair, c.watch_folder AS folder, d.kind, d.vendor, d.model, d.default_kind
       FROM chair_devices c JOIN device_models d ON d.id = c.device_model_id WHERE c.agent_id = $1 AND c.watch_folder IS NOT NULL ORDER BY c.chair`, [a.id])).rows;
  const t = (await db.query('SELECT t.name AS clinic, b.name AS branch FROM tenants t, branches b WHERE t.id = $1 AND b.id = $2', [a.tenant_id, a.branch_id])).rows[0];
  return { agent: { id: a.id, name: a.name }, clinic: t.clinic, branch: t.branch, watches };
}

export async function agentRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/pair', async (req, reply) => {
    const b = z.object({ code: z.string().transform((s) => s.replace(/\D/g, '')).pipe(z.string().length(8)), name: z.string().trim().min(1).max(80),
      version: z.string().max(40).optional(), os: z.string().max(80).optional() }).parse(req.body);
    const p = (await withPlatform((db) => db.query(
      `UPDATE bridge_pairings SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING tenant_id, branch_id, created_by`, [hash(b.code)]))).rows[0];
    if (!p) throw forbidden('bad_pairing_code', 'The code is wrong or expired; make a new one in the clinic settings');
    const token = randomBytes(32).toString('base64url');
    const a = await withTenant(p.tenant_id, async (db) => {
      const row = (await db.query(
        `INSERT INTO bridge_agents (tenant_id, branch_id, name, token_hash, version, os, paired_by, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now()) RETURNING id, tenant_id, branch_id, name`,
        [p.tenant_id, p.branch_id, b.name, hash(token), b.version ?? null, b.os ?? null, p.created_by])).rows[0];
      await audit(db, { tenantId: p.tenant_id, actorKind: 'user', actorId: p.created_by, action: 'bridge.pair', entity: 'bridge_agent', entityId: row.id, after: { name: b.name, os: b.os } });
      return { row, cfg: await agentConfig(db, row) };
    });
    reply.status(201);
    return { token, ...a.cfg };
  });

  // Heartbeat and configuration: the agent calls this every minute.
  app.get('/config', async (req) => {
    const a = await agentFrom(req);
    const q = z.object({ queued: z.coerce.number().int().min(0).max(100_000).default(0), version: z.string().max(40).optional() }).parse(req.query);
    return withTenant(a.tenant_id, async (db) => {
      await db.query('UPDATE bridge_agents SET last_seen_at = now(), queued = $2, version = coalesce($3, version) WHERE id = $1', [a.id, q.queued, q.version ?? null]);
      return agentConfig(db, a);
    });
  });

  // One captured file, from one chair.
  app.post('/images', async (req, reply) => {
    const a = await agentFrom(req);
    const q = z.object({ chair: z.coerce.number().int().min(1).max(99), name: z.string().min(1).max(200), client_ref: z.string().min(8).max(120),
      taken_at: z.coerce.date().optional() }).parse(req.query);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('empty_file', 'Send the file as the request body');
    const body = req.body;
    return withTenant(a.tenant_id, async (db) => {
      const ent = await tenantEntitlements(db, a.tenant_id);
      if (ent.access !== 'full') throw forbidden('subscription_not_active', 'The clinic subscription does not allow new images now');
      if (!ent.modules.has('IMG-BRIDGE')) throw forbidden('module_not_subscribed', 'Your package does not include the device bridge', { modules: ['IMG-BRIDGE'] });
      const dev = (await db.query(
        `SELECT d.vendor, d.model, d.default_kind FROM chair_devices c JOIN device_models d ON d.id = c.device_model_id WHERE c.agent_id = $1 AND c.chair = $2 ORDER BY c.created_at LIMIT 1`,
        [a.id, q.chair])).rows[0];
      // Same file again (retry after a drop, or the agent restarted): the first image answers.
      const seen = (await db.query('SELECT id, patient_id FROM images WHERE client_ref = $1', [q.client_ref])).rows[0];
      if (seen) return { id: seen.id, patient_id: seen.patient_id, duplicate: true };
      const f = (await db.query('SELECT patient_id, kind, teeth, set_by FROM chair_focus WHERE branch_id = $1 AND chair = $2', [a.branch_id, q.chair])).rows[0];
      if (!f) throw conflict('no_patient_open', 'No patient is open at this chair; the agent keeps the file until one is');
      const kind = f.kind ?? (dev && dev.default_kind !== 'other' ? dev.default_kind : undefined);
      const r = await ingestImage(db, { tenantId: a.tenant_id, userId: f.set_by, branchId: a.branch_id, ent }, f.patient_id, body, {
        name: q.name, kind, teeth: f.teeth.length ? f.teeth : undefined, client_ref: q.client_ref, source: 'bridge',
        device: dev ? `${dev.vendor} ${dev.model}` : a.name, taken_at: q.taken_at,
      });
      await db.query('UPDATE images SET agent_id = $2, chair = $3 WHERE id = $1 AND agent_id IS NULL', [r.id, a.id, q.chair]);
      await db.query('UPDATE bridge_agents SET last_seen_at = now() WHERE id = $1', [a.id]);
      reply.status(r.duplicate ? 200 : 201);
      return { id: r.id, patient_id: f.patient_id, duplicate: r.duplicate };
    });
  });
}

// ───────────────────────────── Admin: the device list (FR-BRG-03)

const deviceSchema = z.object({
  kind: z.enum(DEVICE_KINDS), vendor: z.string().trim().min(1).max(80), model: z.string().trim().min(1).max(120),
  protocols: z.array(z.enum(['folder', 'dicom', 'twain', 'stl', 'ply', 'obj', 'vendor_api'])).min(1),
  integration: z.enum(['open', 'vendor']).default('open'), default_kind: z.enum(KINDS).default('other'),
  folder_hint: z.string().trim().max(300).nullable().default(null), notes: z.string().trim().max(1000).nullable().default(null), is_active: z.boolean().default(true),
});

export async function adminDeviceRoutes(app: FastifyInstance) {
  app.get('/devices', platform({}, async (db) => (await db.query(
    `SELECT d.*, (SELECT count(*) FROM chair_devices c WHERE c.device_model_id = d.id)::int AS in_use FROM device_models d ORDER BY d.kind, d.vendor, d.model`)).rows));
  app.post('/devices', platform({ role: 'admin' }, async (db, ctx, req, reply) => {
    const b = deviceSchema.parse(req.body);
    const r = (await db.query(
      `INSERT INTO device_models (kind, vendor, model, protocols, integration, default_kind, folder_hint, notes, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [b.kind, b.vendor, b.model, b.protocols, b.integration, b.default_kind, b.folder_hint, b.notes, b.is_active])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'device.create', entity: 'device_model', entityId: r.id, after: b });
    reply.status(201);
    return r;
  }));
  app.put('/devices/:id', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = deviceSchema.parse(req.body);
    const before = (await db.query('SELECT * FROM device_models WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Device not found');
    const r = (await db.query(
      `UPDATE device_models SET kind = $2, vendor = $3, model = $4, protocols = $5, integration = $6, default_kind = $7, folder_hint = $8, notes = $9, is_active = $10
        WHERE id = $1 RETURNING *`,
      [id, b.kind, b.vendor, b.model, b.protocols, b.integration, b.default_kind, b.folder_hint, b.notes, b.is_active])).rows[0];
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'device.update', entity: 'device_model', entityId: id, before, after: b });
    return r;
  }));
}
