/**
 * Patient medical file and alerts (PLT-HIS: FR-HIS-01/02, FR-MED-05/07) and the
 * odontogram (CLN-ODO: FR-ODO-01..04).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound } from '../lib/errors.js';
import { isValidFdi, normaliseSurfaces, WHOLE_TOOTH } from '../domain/odontogram.js';
import { visiblePatient } from '../services/patients.js';

/** Medical terms that raise a banner on every clinical screen (FR-HIS-02). */
const ALERT_TERMS: Record<string, string> = {
  warfarin: 'anticoagulant', anticoagulant: 'anticoagulant', apixaban: 'anticoagulant', rivaroxaban: 'anticoagulant', clopidogrel: 'anticoagulant',
  bisphosphonate: 'bisphosphonate', alendronate: 'bisphosphonate', zoledronate: 'bisphosphonate',
  pregnancy: 'pregnancy', bleeding_disorder: 'bleeding', diabetes: 'diabetes', heart_disease: 'cardiac', pacemaker: 'cardiac',
};

export async function patientAlerts(db: Db, patientId: string) {
  const { rows } = await db.query(
    `SELECT id, kind, term, label, severity, source, verified_by IS NOT NULL AS verified, recorded_at, nullif(data->>'dental_alert', '') AS reason
       FROM medical_items WHERE patient_id = $1 AND is_active
        AND (kind = 'allergy' OR term = ANY($2::text[]) OR coalesce(data->>'dental_alert', '') <> '')
      ORDER BY kind, recorded_at`, [patientId, Object.keys(ALERT_TERMS)]);
  // FR-MED-08: what the AI found in a file the patient uploaded raises an alert too, marked with its source (FR-MED-07).
  return rows.map((r) => ({ ...r, alert: r.kind === 'allergy' ? 'allergy' : ALERT_TERMS[r.term] ?? 'reported' }));
}

/** What the surgical risk model needs about a medicine (FR-SUR-02): since when, how it is given and why. */
const medData = z.object({
  since: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  route: z.enum(['oral', 'iv', 'sc']).optional(),
  indication: z.enum(['osteoporosis', 'cancer']).optional(),
}).strict();

const itemBody = z.object({
  kind: z.enum(['condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination', 'note']),
  term: z.string().min(2).max(60).regex(/^[a-z0-9_]+$/),
  label: z.string().min(1).max(200),
  detail: z.string().max(2000).optional(),
  severity: z.enum(['low', 'moderate', 'high']).optional(),
  data: medData.optional(),
});

/** The chart as it was at `at` (FR-ODO-04): entries recorded by then and not yet replaced. */
async function chartAt(db: Db, patientId: string, at: Date | null) {
  return (await db.query(`
    SELECT c.id, c.tooth, c.surfaces, c.condition, c.state, c.procedure_id, c.plan_item_id, c.note, c.recorded_at, u.name AS recorded_by
      FROM chart_entries c LEFT JOIN users u ON u.id = c.recorded_by
     WHERE c.patient_id = $1
       AND ($2::timestamptz IS NULL AND c.superseded_at IS NULL
            OR $2::timestamptz IS NOT NULL AND c.recorded_at <= $2 AND (c.superseded_at IS NULL OR c.superseded_at > $2))
     ORDER BY c.tooth, c.recorded_at`, [patientId, at])).rows;
}

export interface ChartWrite { tooth: string; surfaces: string[]; condition: string; state: 'existing' | 'planned' | 'done'; procedure_id?: string | null; plan_item_id?: string | null; note?: string | null }

/**
 * Records one chart entry and retires the entries it replaces. A finding replaces the
 * same finding on the same surfaces; a whole-tooth finding (crown, missing, implant…)
 * replaces the tooth's existing state; "healthy" clears it. Planned items stay until done.
 */
export async function writeChart(db: Db, ctx: ClinicCtx, patientId: string, e: ChartWrite) {
  if (!isValidFdi(e.tooth)) throw badRequest('invalid_tooth', `${e.tooth} is not an FDI tooth number`);
  const surfaces = normaliseSurfaces(e.condition, e.surfaces);
  if (e.condition === 'filling' && surfaces.length === 0) {
    throw badRequest('surfaces_required', 'A filling is recorded per surface');
  }
  if (e.state !== 'planned') {
    await db.query(`
      UPDATE chart_entries SET superseded_at = now()
       WHERE patient_id = $1 AND tooth = $2 AND superseded_at IS NULL AND state <> 'planned'
         AND ($3 = 'healthy' OR $4 OR (condition = $5 AND surfaces && $6::text[]) OR (condition = $5 AND cardinality($6::text[]) = 0)
              OR condition = 'caries' AND surfaces && $6::text[])`,
      [patientId, e.tooth, e.condition, WHOLE_TOOTH.has(e.condition), e.condition, surfaces]);
  }
  if (e.condition === 'healthy') return null;
  return (await db.query(
    `INSERT INTO chart_entries (tenant_id, patient_id, tooth, surfaces, condition, state, procedure_id, plan_item_id, note, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [ctx.tenantId, patientId, e.tooth, surfaces, e.condition, e.state, e.procedure_id ?? null, e.plan_item_id ?? null, e.note ?? null, ctx.userId])).rows[0];
}

export async function patientFileRoutes(app: FastifyInstance) {
  // ── Medical file
  app.get('/:id/medical', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const items = (await db.query(
      `SELECT m.*, (m.verified_by IS NOT NULL) AS verified, u.name AS verified_by_name
         FROM medical_items m LEFT JOIN users u ON u.id = m.verified_by
        WHERE m.patient_id = $1 AND m.is_active ORDER BY m.kind, m.recorded_at DESC`, [id])).rows;
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.read_medical', entity: 'patient', entityId: id });
    return { items, alerts: await patientAlerts(db, id) };
  }));

  app.get('/:id/alerts', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return patientAlerts(db, id);
  }));

  app.post('/:id/medical', clinic({ module: 'PLT-HIS' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = itemBody.parse(req.body);
    // Clinic entries are verified by whoever records them; patient-app entries arrive unverified (FR-MED-05).
    const row = (await db.query(
      `INSERT INTO medical_items (tenant_id, patient_id, kind, term, label, detail, severity, source, verified_by, recorded_by, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'clinic',$8,$8,$9) RETURNING *`,
      [ctx.tenantId, id, b.kind, b.term, b.label, b.detail ?? null, b.severity ?? null, ctx.userId, JSON.stringify(b.data ?? {})])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'medical.add', entity: 'patient', entityId: id, after: row });
    reply.status(201);
    return row;
  }));

  app.post('/:id/medical/:itemId/verify', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id, itemId } = req.params as { id: string; itemId: string };
    await visiblePatient(db, ctx, id);
    const r = await db.query('UPDATE medical_items SET verified_by = $3, verified_at = now() WHERE id = $2 AND patient_id = $1 AND verified_by IS NULL RETURNING *', [id, itemId, ctx.userId]);
    if (!r.rowCount) throw notFound('Entry not found or already verified');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'medical.verify', entity: 'medical_item', entityId: itemId });
    return r.rows[0];
  }));

  app.patch('/:id/medical/:itemId', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id, itemId } = req.params as { id: string; itemId: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({ data: medData }).parse(req.body);
    const r = await db.query(`UPDATE medical_items SET data = data || $3::jsonb WHERE id = $2 AND patient_id = $1 AND is_active RETURNING *`, [id, itemId, JSON.stringify(b.data)]);
    if (!r.rowCount) throw notFound('Entry not found');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'medical.update', entity: 'medical_item', entityId: itemId, after: b.data });
    return r.rows[0];
  }));

  app.delete('/:id/medical/:itemId', clinic({ module: 'PLT-HIS' }, async (db, ctx, req) => {
    const { id, itemId } = req.params as { id: string; itemId: string };
    await visiblePatient(db, ctx, id);
    const r = await db.query('UPDATE medical_items SET is_active = false WHERE id = $2 AND patient_id = $1 AND is_active RETURNING *', [id, itemId]);
    if (!r.rowCount) throw notFound('Entry not found');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'medical.remove', entity: 'medical_item', entityId: itemId, before: r.rows[0] });
    return { ok: true };
  }));

  // ── Odontogram
  app.get('/:id/chart', clinic({ module: 'CLN-ODO' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { at } = z.object({ at: z.coerce.date().optional() }).parse(req.query);
    const p = await visiblePatient(db, ctx, id);
    const numbering = (await db.query('SELECT tooth_numbering FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].tooth_numbering;
    const visits = (await db.query(
      `SELECT DISTINCT date_trunc('day', recorded_at) AS day FROM chart_entries WHERE patient_id = $1 ORDER BY 1 DESC LIMIT 100`, [id])).rows.map((r) => r.day);
    const notes = Object.fromEntries((await db.query('SELECT tooth, note FROM chart_notes WHERE patient_id = $1', [id])).rows.map((r) => [r.tooth, r.note]));
    const last = (await db.query(
      `SELECT max(lower(during)) AS at FROM appointments WHERE patient_id = $1 AND status = 'completed'`, [id])).rows[0].at;
    return { patient_id: p.id, numbering, at: at ?? null, entries: await chartAt(db, id, at ?? null), history_days: visits, notes, last_visit: last };
  }));

  // Tooth notes and the general note ('' as tooth). An empty note deletes it.
  app.put('/:id/chart/notes', clinic({ module: 'CLN-ODO' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const { notes } = z.object({ notes: z.array(z.object({ tooth: z.string().max(2), note: z.string().max(1000) })).max(64) }).parse(req.body);
    for (const n of notes) {
      if (n.tooth && !isValidFdi(n.tooth)) throw badRequest('invalid_tooth', `${n.tooth} is not an FDI tooth number`);
      if (n.note.trim()) {
        await db.query(`INSERT INTO chart_notes (tenant_id, patient_id, tooth, note, updated_by) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (patient_id, tooth) DO UPDATE SET note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [ctx.tenantId, id, n.tooth, n.note.trim(), ctx.userId]);
      } else await db.query('DELETE FROM chart_notes WHERE patient_id = $1 AND tooth = $2', [id, n.tooth]);
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'chart.notes', entity: 'patient', entityId: id, after: notes });
    return { ok: true };
  }));

  const chartBody = z.object({
    entries: z.array(z.object({
      tooth: z.string(), surfaces: z.array(z.string()).default([]),
      condition: z.enum(['caries', 'filling', 'crown', 'missing', 'implant', 'root_canal', 'fracture', 'mobility', 'cosmetic', 'temp_crown', 'healthy']),
      state: z.enum(['existing', 'planned']),
      procedure_id: z.string().uuid().optional(),
      note: z.string().max(500).optional(),
    })).min(1).max(64),
  });

  app.post('/:id/chart', clinic({ module: 'CLN-ODO' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const { entries } = chartBody.parse(req.body);
    const written = [];
    for (const e of entries) written.push(await writeChart(db, ctx, id, e));
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'chart.record', entity: 'patient', entityId: id, after: entries });
    reply.status(201);
    return { entries: await chartAt(db, id, null), written: written.filter(Boolean).length };
  }));

  app.delete('/:id/chart/:entryId', clinic({ module: 'CLN-ODO' }, async (db, ctx, req) => {
    const { id, entryId } = req.params as { id: string; entryId: string };
    await visiblePatient(db, ctx, id);
    const r = await db.query(
      `UPDATE chart_entries SET superseded_at = now() WHERE id = $2 AND patient_id = $1 AND superseded_at IS NULL AND plan_item_id IS NULL RETURNING *`, [id, entryId]);
    if (!r.rowCount) throw notFound('Entry not found, or it belongs to a treatment plan');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'chart.remove', entity: 'chart_entry', entityId: entryId, before: r.rows[0] });
    return { ok: true };
  }));
}
