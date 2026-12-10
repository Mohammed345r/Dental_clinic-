/**
 * Case package for CAD software and labs (FR-SCN-02, IMG-SCAN): the chosen scans (STL/PLY/OBJ),
 * photos and radiographs in their original files, plus the lab prescription as text and JSON, in one ZIP
 * that exocad, 3Shape, inLab or any lab can open. The patient is named by initials and record number only.
 * The design comes back as an ordinary STL/PLY/OBJ upload into the patient's imaging (kind "scan").
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { zip, type ZipEntry } from '../lib/zip.js';
import { visiblePatient } from '../services/patients.js';
import { RADIOGRAPH } from './images.js';

const RESTORATIONS = ['crown', 'bridge', 'veneer', 'inlay_onlay', 'implant_crown', 'implant_bridge', 'denture', 'night_guard', 'aligner', 'surgical_guide', 'other'] as const;
const EN: Record<(typeof RESTORATIONS)[number], string> = {
  crown: 'Crown', bridge: 'Bridge', veneer: 'Veneer', inlay_onlay: 'Inlay / onlay', implant_crown: 'Implant crown', implant_bridge: 'Implant bridge',
  denture: 'Denture', night_guard: 'Night guard', aligner: 'Aligner', surgical_guide: 'Surgical guide', other: 'Other',
};

export const caseRxSchema = z.object({
  restoration: z.enum(RESTORATIONS),
  teeth: z.array(z.number().int().min(11).max(85)).min(1).max(32),
  material: z.string().trim().max(120).optional(),
  shade: z.string().trim().max(40).optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().max(2000).optional(),
});

const safe = (s: string) => s.replace(/[^\p{L}\p{N}._ -]+/gu, '_').slice(0, 120) || 'file';

export async function scanRoutes(app: FastifyInstance) {
  app.post('/patients/:id/case-package', clinic({ module: 'IMG-SCAN' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ image_ids: z.array(z.string().uuid()).min(1).max(40), rx: caseRxSchema }).parse(req.body);
    const p = await visiblePatient(db, ctx, id);
    const imgs = (await db.query(
      `SELECT id, kind, format, original_key, original_name, taken_at, teeth, device FROM images
        WHERE patient_id = $1 AND id = ANY($2) AND deleted_at IS NULL ORDER BY taken_at`, [id, b.image_ids])).rows;
    if (imgs.length !== new Set(b.image_ids).size) throw badRequest('image_not_found', 'An image is not in this patient file');
    if (!imgs.some((i) => i.kind === 'scan' || ['stl', 'ply', 'obj'].includes(i.format)) && !imgs.some((i) => i.kind.endsWith('photo')))
      throw badRequest('nothing_to_send', 'Pick at least one scan or photo');

    const meta = (await db.query(
      `SELECT t.name AS clinic, br.name AS branch, br.phone, u.name AS dentist, t.tooth_numbering
         FROM tenants t, branches br, users u WHERE t.id = $1 AND br.id = $2 AND u.id = $3`, [ctx.tenantId, ctx.branchId, ctx.userId])).rows[0];
    const initials = `${p.first_name?.[0] ?? ''}${p.last_name?.[0] ?? ''}`.toUpperCase();
    const ref = `${p.record_no ?? id.slice(0, 8)}`;
    const folder = (i: { kind: string; format: string }) =>
      ['stl', 'ply', 'obj'].includes(i.format) || i.kind === 'scan' ? 'scans' : RADIOGRAPH.has(i.kind) || i.kind === 'cbct' ? 'radiographs' : 'photos';

    const entries: ZipEntry[] = [];
    const files = [];
    for (const i of imgs) {
      const name = `${folder(i)}/${safe(i.original_name)}`;
      entries.push({ name, data: await storage.get(i.original_key), date: new Date(i.taken_at) });
      files.push({ file: name, kind: i.kind, format: i.format, taken_at: i.taken_at, teeth: i.teeth, device: i.device });
    }
    const rx = {
      case: { patient: `${initials} · ${ref}`, clinic: meta.clinic, branch: meta.branch, phone: meta.phone, dentist: meta.dentist, created_at: new Date().toISOString() },
      prescription: { ...b.rx, restoration_label: EN[b.rx.restoration], tooth_numbering: meta.tooth_numbering },
      files,
    };
    const text = [
      `CASE PRESCRIPTION`, ``,
      `Patient:      ${rx.case.patient}`, `Clinic:       ${meta.clinic} — ${meta.branch}${meta.phone ? ` (${meta.phone})` : ''}`, `Dentist:      ${meta.dentist}`,
      `Restoration:  ${EN[b.rx.restoration]}`, `Teeth (${meta.tooth_numbering}): ${b.rx.teeth.join(', ')}`,
      ...(b.rx.material ? [`Material:     ${b.rx.material}`] : []), ...(b.rx.shade ? [`Shade:        ${b.rx.shade}`] : []),
      ...(b.rx.due_date ? [`Due:          ${b.rx.due_date}`] : []), ...(b.rx.notes ? [``, `Notes:`, b.rx.notes] : []),
      ``, `Files:`, ...files.map((f) => `  ${f.file}  (${f.kind}, ${String(f.taken_at instanceof Date ? f.taken_at.toISOString() : f.taken_at).slice(0, 10)})`),
      ``, `Send the design back as STL, PLY or OBJ; the clinic adds it to the patient file.`, ``,
    ].join('\r\n');
    entries.unshift({ name: 'prescription.txt', data: text }, { name: 'case.json', data: JSON.stringify(rx, null, 2) });

    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'case_package.export', entity: 'patient', entityId: id,
      after: { images: imgs.map((i) => i.id), rx: b.rx } });
    const out = zip(entries);
    reply.header('content-type', 'application/zip')
      .header('content-disposition', `attachment; filename="case-${safe(ref)}-${new Date().toISOString().slice(0, 10)}.zip"`);
    return reply.send(out);
  }));
}
