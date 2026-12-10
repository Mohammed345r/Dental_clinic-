/**
 * Imaging (FRD 6.2, 6.3). Upload keeps the original and makes previews; every branch the user works in
 * sees the patient's images (FR-CLD-01). Files are fetched by <img> tags, which cannot send a bearer
 * token, so the API hands out links signed for ten minutes instead of exposing storage.
 */
import type { FastifyInstance } from 'fastify';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { prepare } from '../services/imaging.js';
import { visiblePatient } from '../services/patients.js';
import { assertWithinLimit } from '../services/usage.js';

export const KINDS = ['bitewing', 'periapical', 'panoramic', 'cephalometric', 'intraoral_photo', 'extraoral_photo', 'cbct', 'scan', 'other'] as const;
const VARIANTS = ['preview', 'thumb', 'original'] as const;
type Variant = typeof VARIANTS[number];
const LINK_TTL_S = 600;

const sign = (id: string, v: Variant, exp: number) => createHmac('sha256', config.jwtSecret).update(`img:${id}:${v}:${exp}`).digest('base64url');
export function fileUrl(id: string, v: Variant, now = Date.now()) {
  // Rounded so a page reload within the same window gets the same URL and the browser cache holds.
  const exp = Math.ceil(now / 1000 / 300) * 300 + LINK_TTL_S;
  return `/v1/files/images/${id}/${v}?exp=${exp}&sig=${sign(id, v, exp)}`;
}

const annotation = z.discriminatedUnion('type', [
  z.object({ type: z.literal('line'), id: z.string(), x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), label: z.string().max(80).optional() }),
  z.object({ type: z.literal('arrow'), id: z.string(), x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), label: z.string().max(80).optional() }),
  z.object({ type: z.literal('text'), id: z.string(), x: z.number(), y: z.number(), label: z.string().min(1).max(200) }),
  z.object({ type: z.literal('angle'), id: z.string(), x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), x3: z.number(), y3: z.number() }),
]);

const COLS = `i.id, i.patient_id, i.branch_id, b.name AS branch, i.kind, i.taken_at, i.teeth, i.original_name, i.format, i.bytes, i.width, i.height,
  i.pixel_spacing_mm, i.dicom, i.source, i.device, i.annotations, i.note, i.created_at, i.preview_key IS NOT NULL AS has_preview, u.name AS uploaded_by_name`;
const view = (r: Record<string, any>) => ({
  ...r, pixel_spacing_mm: r.pixel_spacing_mm === null ? null : Number(r.pixel_spacing_mm), bytes: Number(r.bytes),
  urls: { original: fileUrl(r.id, 'original'), ...(r.has_preview ? { preview: fileUrl(r.id, 'preview'), thumb: fileUrl(r.id, 'thumb') } : {}) },
});

async function loadImage(db: Db, ctx: ClinicCtx, id: string) {
  const r = (await db.query(`SELECT ${COLS} FROM images i JOIN branches b ON b.id = i.branch_id LEFT JOIN users u ON u.id = i.uploaded_by
                              WHERE i.id = $1 AND i.deleted_at IS NULL`, [id])).rows[0];
  if (!r) throw notFound('Image not found');
  await visiblePatient(db, ctx, r.patient_id);
  return r;
}

/** Store one file for a patient. Shared by the upload route and the bridge agent (6.2). */
export async function ingestImage(db: Db, ctx: Pick<ClinicCtx, 'tenantId' | 'userId' | 'branchId' | 'ent'>, patientId: string, body: Buffer, m: {
  name: string; kind?: string; taken_at?: Date; teeth?: number[]; client_ref?: string; source?: 'upload' | 'bridge' | 'camera'; device?: string; note?: string;
}) {
  if (m.client_ref) {
    const same = (await db.query('SELECT id FROM images WHERE client_ref = $1', [m.client_ref])).rows[0];
    if (same) return { id: same.id as string, duplicate: true };
  }
  const p = await prepare(body, m.name);
  const twin = (await db.query('SELECT id FROM images WHERE patient_id = $1 AND sha256 = $2 AND deleted_at IS NULL', [patientId, p.sha256])).rows[0];
  if (twin) return { id: twin.id as string, duplicate: true };
  await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'storage_gb', body.length / 1e9);

  const id = randomUUID();
  const dir = `${ctx.tenantId}/images/${id}`;
  const ext = { dicom: 'dcm', jpeg: 'jpg', png: 'png', tiff: 'tif', stl: 'stl', ply: 'ply', obj: 'obj' }[p.format];
  await storage.put(`${dir}/original.${ext}`, body, 'application/octet-stream');
  if (p.preview) await storage.put(`${dir}/preview`, p.preview.body, p.preview.type);
  if (p.thumb) await storage.put(`${dir}/thumb`, p.thumb, 'image/jpeg');
  await db.query(
    `INSERT INTO images (id, tenant_id, patient_id, branch_id, kind, taken_at, teeth, original_key, original_name, format, bytes, sha256,
                         preview_key, thumb_key, width, height, pixel_spacing_mm, dicom, source, device, client_ref, note, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
    [id, ctx.tenantId, patientId, ctx.branchId, m.kind ?? p.suggestedKind ?? 'other',
     m.taken_at ?? (p.dicom?.study_date ? dicomDate(p.dicom.study_date) : new Date()), m.teeth ?? [],
     `${dir}/original.${ext}`, m.name.slice(0, 200), p.format, body.length, p.sha256,
     p.preview ? `${dir}/preview` : null, p.thumb ? `${dir}/thumb` : null, p.width, p.height, p.pixelSpacingMm,
     p.dicom ? JSON.stringify(p.dicom) : null, m.source ?? 'upload', m.device ?? null, m.client_ref ?? null, m.note ?? null, ctx.userId]);
  await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'image.add', entity: 'patient', entityId: patientId,
    after: { image: id, format: p.format, bytes: body.length, source: m.source ?? 'upload' } });
  return { id, duplicate: false };
}

function dicomDate(s: string) {
  const m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00Z`) : null;
  return d && !Number.isNaN(d.getTime()) && d.getTime() <= Date.now() ? d : new Date();
}

export async function imageRoutes(app: FastifyInstance) {
  // Raw file bodies for this plugin only: the file is the body, its facts are in the query.
  app.addContentTypeParser(['application/octet-stream', 'application/dicom', 'image/jpeg', 'image/png', 'image/tiff', 'model/stl', 'model/obj', 'application/ply'],
    { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 }, (_req, body, done) => done(null, body));

  const IMG = { module: 'IMG-CLOUD' };

  app.post('/patients/:id/images', clinic(IMG, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const q = z.object({
      name: z.string().min(1).max(200), kind: z.enum(KINDS).optional(), taken_at: z.coerce.date().optional(),
      teeth: z.string().optional().transform((s) => s ? s.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 11 && n <= 85) : undefined),
      client_ref: z.string().max(120).optional(), source: z.enum(['upload', 'camera']).optional(), note: z.string().max(500).optional(),
    }).parse(req.query);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('empty_file', 'Send the file as the request body');
    const r = await ingestImage(db, ctx, id, req.body, q);
    reply.status(r.duplicate ? 200 : 201);
    return { ...view(await loadImage(db, ctx, r.id)), duplicate: r.duplicate };
  }));

  app.get('/patients/:id/images', clinic(IMG, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const rows = (await db.query(`SELECT ${COLS} FROM images i JOIN branches b ON b.id = i.branch_id LEFT JOIN users u ON u.id = i.uploaded_by
                                   WHERE i.patient_id = $1 AND i.deleted_at IS NULL ORDER BY i.taken_at DESC, i.created_at DESC`, [id])).rows;
    return rows.map(view);
  }));

  app.get('/images/:id', clinic(IMG, async (db, ctx, req) => view(await loadImage(db, ctx, (req.params as { id: string }).id))));

  app.patch('/images/:id', clinic(IMG, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const before = await loadImage(db, ctx, id);
    const b = z.object({
      kind: z.enum(KINDS).optional(), taken_at: z.coerce.date().optional(), note: z.string().max(500).nullable().optional(),
      teeth: z.array(z.number().int().min(11).max(85)).max(32).optional(),
      annotations: z.array(annotation).max(200).optional(),
      pixel_spacing_mm: z.number().positive().max(5).nullable().optional(), // calibration on a known length
    }).parse(req.body);
    const sets: string[] = [], vals: unknown[] = [id];
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined) continue;
      vals.push(k === 'annotations' ? JSON.stringify(v) : v);
      sets.push(`${k} = $${vals.length}`);
    }
    if (sets.length) await db.query(`UPDATE images SET ${sets.join(', ')} WHERE id = $1`, vals);
    const changed = Object.keys(b).filter((k) => k !== 'annotations');
    if (changed.length) await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'image.update', entity: 'image', entityId: id,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, (b as Record<string, unknown>)[k]])) });
    return view(await loadImage(db, ctx, id));
  }));

  // Images are part of the medical record: removed from view, kept in storage, with a reason.
  app.delete('/images/:id', clinic(IMG, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const img = await loadImage(db, ctx, id);
    const { reason } = z.object({ reason: z.string().min(3) }).parse(req.query);
    await db.query('UPDATE images SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [id, ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'image.remove', entity: 'patient', entityId: img.patient_id, after: { image: id }, reason });
    return { ok: true };
  }));
}

/** Signed file links (no session): /v1/files/images/:id/:variant?exp&sig */
export async function fileRoutes(app: FastifyInstance) {
  app.get('/images/:id/:variant', async (req, reply) => {
    const { id, variant } = req.params as { id: string; variant: Variant };
    const { exp, sig } = req.query as { exp?: string; sig?: string };
    const e = Number(exp);
    if (!VARIANTS.includes(variant) || !sig || !Number.isFinite(e) || e < Date.now() / 1000) return reply.status(403).send({ error: 'link_expired' });
    const want = Buffer.from(sign(id, variant, e)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return reply.status(403).send({ error: 'bad_signature' });
    const r = (await withPlatform((db) => db.query('SELECT original_key, preview_key, thumb_key, original_name, format FROM images WHERE id = $1 AND deleted_at IS NULL', [id]))).rows[0];
    const key = r && { original: r.original_key, preview: r.preview_key, thumb: r.thumb_key }[variant];
    if (!key) return reply.status(404).send({ error: 'not_found' });
    const body = await storage.get(key);
    const type = variant === 'thumb' ? 'image/jpeg'
      : variant === 'preview' ? (body[0] === 0x89 ? 'image/png' : 'image/jpeg')
      : { dicom: 'application/dicom', jpeg: 'image/jpeg', png: 'image/png', tiff: 'image/tiff', stl: 'model/stl', ply: 'application/ply', obj: 'model/obj' }[r.format as string] ?? 'application/octet-stream';
    reply.header('cache-control', 'private, max-age=600').header('x-content-type-options', 'nosniff').type(type);
    if (variant === 'original') reply.header('content-disposition', `attachment; filename="${encodeURIComponent(r.original_name)}"`);
    return reply.send(body);
  });
}
