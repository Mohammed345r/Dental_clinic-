/** Scheduling — OPS-SCHED (FR-SCH-01..03). Appointments are per branch, chair and dentist. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { linkPatientToBranch, visiblePatient } from '../services/patients.js';
import { afterVisit } from '../services/loyalty.js';
import { afterBooking, offerFreedSlot } from '../services/intelligence.js';
import { afterVisitMessages, cancelVisitMessages, scheduleVisitMessages, visitNotice } from '../services/outbox.js';

const M = 'OPS-SCHED';
const CATEGORIES = ['checkup', 'hygiene', 'restorative', 'endo', 'ortho', 'surgery', 'prosthetic', 'cosmetic', 'pediatric'] as const;

/** Allowed status moves (FR-SCH-02). */
export const NEXT: Record<string, string[]> = {
  booked: ['confirmed', 'arrived', 'no_show', 'cancelled'],
  confirmed: ['arrived', 'no_show', 'cancelled'],
  arrived: ['in_chair', 'completed', 'cancelled'],
  in_chair: ['completed'],
  completed: [], no_show: [], cancelled: [],
};

const APPT_SELECT = `
  SELECT a.id, a.branch_id, a.patient_id, a.dentist_id, a.chair, lower(a.during) AS starts_at, upper(a.during) AS ends_at,
         a.category, a.procedure_id, a.note, a.status, a.cancel_reason, a.arrived_at, a.seated_at, a.source,
         a.confirmed_via, a.reschedule_requested_at, a.noshow_risk::float AS noshow_risk, a.noshow_factors, (SELECT (t.noshow->>'threshold')::float FROM tenants t WHERE t.id = a.tenant_id) AS noshow_threshold,
         p.first_name || ' ' || p.last_name AS patient_name, p.record_no, u.name AS dentist_name,
         pr.name_ar AS procedure_ar, pr.name_en AS procedure_en
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id
    JOIN users u ON u.id = a.dentist_id
    LEFT JOIN procedures pr ON pr.id = a.procedure_id`;

async function bookableDentist(db: Db, branchId: string, dentistId: string) {
  const ok = (await db.query(
    `SELECT 1 FROM user_branch_roles ubr JOIN users u ON u.id = ubr.user_id JOIN roles r ON r.id = ubr.role_id
      WHERE ubr.branch_id = $1 AND ubr.user_id = $2 AND u.is_active
        AND (r.template_key = 'dentist' OR EXISTS (SELECT 1 FROM dentist_profiles dp WHERE dp.user_id = u.id))`,
    [branchId, dentistId])).rowCount;
  if (!ok) throw badRequest('not_a_dentist_here', 'This dentist does not work in this branch');
}

/** Working hours and leaves block slots (FR-SCH-02). No hours set for the branch = not restricted yet. */
async function assertDentistAvailable(db: Db, branchId: string, dentistId: string, start: Date, end: Date) {
  const leave = (await db.query(`SELECT 1 FROM dentist_leaves WHERE user_id = $1 AND during && tstzrange($2, $3)`, [dentistId, start, end])).rowCount;
  if (leave) throw conflict('dentist_on_leave', 'The dentist is on leave at this time');
  const r = (await db.query(`
    WITH b AS (SELECT timezone FROM branches WHERE id = $2),
         hours AS (SELECT jsonb_array_elements(dp.working_hours -> $2::text) AS h FROM dentist_profiles dp WHERE dp.user_id = $1),
         slot AS (SELECT ($3::timestamptz AT TIME ZONE b.timezone) AS s, ($4::timestamptz AT TIME ZONE b.timezone) AS e FROM b)
    SELECT (SELECT count(*) FROM hours)::int AS defined,
           EXISTS (SELECT 1 FROM hours, slot
                    WHERE (h->>'day')::int = extract(dow FROM slot.s)::int
                      AND slot.s::date = slot.e::date
                      AND (h->>'from')::time <= slot.s::time AND (h->>'to')::time >= slot.e::time) AS inside`,
    [dentistId, branchId, start, end])).rows[0];
  if (r.defined > 0 && !r.inside) throw conflict('outside_working_hours', 'Outside the dentist\'s working hours in this branch');
}

async function assertChair(db: Db, branchId: string, chair: number) {
  const chairs = (await db.query('SELECT chairs FROM branches WHERE id = $1', [branchId])).rows[0]?.chairs ?? 0;
  if (chair > chairs) throw badRequest('invalid_chair', `This branch has ${chairs} chairs`);
}

async function loadAppt(db: Db, ctx: ClinicCtx, id: string) {
  const a = (await db.query(`${APPT_SELECT} WHERE a.id = $1 AND a.branch_id = $2`, [id, ctx.branchId])).rows[0];
  if (!a) throw notFound('Appointment not found');
  return a;
}

const bookBody = z.object({
  patient_id: z.string().uuid(),
  dentist_id: z.string().uuid(),
  chair: z.number().int().min(1),
  starts_at: z.coerce.date(),
  minutes: z.number().int().min(5).max(480).optional(),
  procedure_id: z.string().uuid().optional(),
  category: z.enum(CATEGORIES).optional(),
  note: z.string().max(500).optional(),
});

export async function scheduleRoutes(app: FastifyInstance) {
  // Day / week / list view for the current branch (FR-SCH-01).
  app.get('/appointments', clinic({ module: M }, async (db, ctx, req) => {
    const q = z.object({
      from: z.coerce.date(), to: z.coerce.date(),
      dentist_id: z.string().uuid().optional(), patient_id: z.string().uuid().optional(),
    }).refine((x) => x.to > x.from && x.to.getTime() - x.from.getTime() <= 62 * 86_400_000, 'Range must be positive and at most 62 days')
      .parse(req.query);
    return (await db.query(`${APPT_SELECT}
      WHERE a.branch_id = $1 AND a.during && tstzrange($2, $3)
        AND ($4::uuid IS NULL OR a.dentist_id = $4) AND ($5::uuid IS NULL OR a.patient_id = $5)
      ORDER BY lower(a.during), a.chair`, [ctx.branchId, q.from, q.to, q.dentist_id ?? null, q.patient_id ?? null])).rows;
  }));

  app.get('/dentists', clinic({ module: M }, async (db, ctx) => (await db.query(`
    SELECT u.id, u.name, dp.specialty, dp.working_hours -> $2 AS hours
      FROM user_branch_roles ubr JOIN users u ON u.id = ubr.user_id JOIN roles r ON r.id = ubr.role_id
      LEFT JOIN dentist_profiles dp ON dp.user_id = u.id
     WHERE ubr.branch_id = $1 AND u.is_active AND (r.template_key = 'dentist' OR dp.user_id IS NOT NULL)
     ORDER BY u.name`, [ctx.branchId, String(ctx.branchId)])).rows));

  app.get('/chairs', clinic({ module: M }, async (db, ctx) => {
    const n = (await db.query('SELECT chairs FROM branches WHERE id = $1', [ctx.branchId])).rows[0].chairs;
    return Array.from({ length: n }, (_, i) => i + 1);
  }));

  app.post('/appointments', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = bookBody.parse(req.body);
    await visiblePatientOrSameTenant(db, ctx, b.patient_id);
    await bookableDentist(db, ctx.branchId, b.dentist_id);
    await assertChair(db, ctx.branchId, b.chair);
    const proc = b.procedure_id ? (await db.query('SELECT category, default_minutes FROM procedures WHERE id = $1 AND is_active', [b.procedure_id])).rows[0] : null;
    if (b.procedure_id && !proc) throw badRequest('invalid_procedure', 'Procedure not found');
    const minutes = b.minutes ?? proc?.default_minutes ?? 30;
    const end = new Date(b.starts_at.getTime() + minutes * 60_000);
    await assertDentistAvailable(db, ctx.branchId, b.dentist_id, b.starts_at, end);
    const id = (await db.query(
      `INSERT INTO appointments (tenant_id, branch_id, patient_id, dentist_id, chair, during, category, procedure_id, note, created_by)
       VALUES ($1,$2,$3,$4,$5,tstzrange($6,$7),$8,$9,$10,$11) RETURNING id`,
      [ctx.tenantId, ctx.branchId, b.patient_id, b.dentist_id, b.chair, b.starts_at, end,
       b.category ?? proc?.category ?? 'checkup', b.procedure_id ?? null, b.note ?? null, ctx.userId])).rows[0].id;
    await linkPatientToBranch(db, ctx.tenantId, b.patient_id, ctx.branchId);
    if (ctx.ent.modules.has('ENG-REM')) await scheduleVisitMessages(db, id); // FR-REM-01
    await afterBooking(db, id, ctx.ent); // FR-NSH-01/02
    const a = await loadAppt(db, ctx, id);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'appointment.book', entity: 'appointment', entityId: id, after: a });
    reply.status(201);
    return a;
  }));

  // Drag-and-drop move or resize (FR-SCH-01).
  app.patch('/appointments/:id', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({
      starts_at: z.coerce.date().optional(), minutes: z.number().int().min(5).max(480).optional(),
      chair: z.number().int().min(1).optional(), dentist_id: z.string().uuid().optional(), note: z.string().max(500).optional(),
    }).parse(req.body);
    const before = await loadAppt(db, ctx, id);
    if (!['booked', 'confirmed'].includes(before.status)) throw conflict('not_movable', 'Only booked or confirmed visits can be moved');
    const start = b.starts_at ?? new Date(before.starts_at);
    const minutes = b.minutes ?? (new Date(before.ends_at).getTime() - new Date(before.starts_at).getTime()) / 60_000;
    const end = new Date(start.getTime() + minutes * 60_000);
    const dentist = b.dentist_id ?? before.dentist_id;
    const chair = b.chair ?? before.chair;
    if (b.dentist_id) await bookableDentist(db, ctx.branchId, dentist);
    if (b.chair) await assertChair(db, ctx.branchId, chair);
    await assertDentistAvailable(db, ctx.branchId, dentist, start, end);
    await db.query(`UPDATE appointments SET during = tstzrange($2,$3), dentist_id = $4, chair = $5, note = coalesce($6, note),
                            reschedule_requested_at = NULL, status = CASE WHEN $7 THEN 'booked' ELSE status END, confirmed_via = CASE WHEN $7 THEN NULL ELSE confirmed_via END
                      WHERE id = $1`, [id, start, end, dentist, chair, b.note ?? null, start.getTime() !== new Date(before.starts_at).getTime()]);
    // A new time is a new booking for the patient: fresh confirmation and reminders (FR-REM-01).
    if (start.getTime() !== new Date(before.starts_at).getTime() && ctx.ent.modules.has('ENG-REM')) {
      await cancelVisitMessages(db, id);
      await scheduleVisitMessages(db, id);
    }
    const after = await loadAppt(db, ctx, id);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'appointment.move', entity: 'appointment', entityId: id, before, after });
    return after;
  }));

  // confirm · arrive (check in) · seat · complete · no-show · cancel with reason (FR-SCH-02)
  app.post('/appointments/:id/status', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({
      status: z.enum(['confirmed', 'arrived', 'in_chair', 'completed', 'no_show', 'cancelled']),
      reason: z.string().min(2).max(300).optional(),
      // FR-OFF-02: a change made offline says what it saw; if someone else moved the visit since, the user decides.
      expected_status: z.string().max(20).optional(),
    }).parse(req.body);
    const before = await loadAppt(db, ctx, id);
    if (b.expected_status && before.status !== b.expected_status && before.status !== b.status) {
      throw conflict('changed_elsewhere', 'Someone changed this visit while you were offline', { current: before.status, wanted: b.status });
    }
    await changeStatus(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, reminders: ctx.ent.modules.has('ENG-REM') },
      before, b.status, b.reason, 'clinic');
    const after = await loadAppt(db, ctx, id);
    return after;
  }));

  // Live waiting queue (FR-SCH-03).
  app.get('/queue', clinic({ module: M }, async (db, ctx) => (await db.query(`
    ${APPT_SELECT}
     WHERE a.branch_id = $1 AND a.status = 'arrived'
     ORDER BY a.arrived_at`, [ctx.branchId])).rows.map((a) => ({
      ...a, waiting_minutes: Math.max(0, Math.round((Date.now() - new Date(a.arrived_at).getTime()) / 60_000)),
    }))));

  // Leaves (FR-SCH-02): the dentist themself, or anyone with User management.
  app.post('/leaves', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = z.object({ user_id: z.string().uuid(), from: z.coerce.date(), to: z.coerce.date(), reason: z.string().max(200).optional() })
      .refine((x) => x.to > x.from, 'to must be after from').parse(req.body);
    if (b.user_id !== ctx.userId && !ctx.modules.has('PLT-IAM')) throw badRequest('not_allowed', 'You can only add your own leave');
    const clash = (await db.query(
      `SELECT count(*)::int AS n FROM appointments WHERE dentist_id = $1 AND during && tstzrange($2,$3) AND status NOT IN ('cancelled','no_show','completed')`,
      [b.user_id, b.from, b.to])).rows[0].n;
    const row = (await db.query('INSERT INTO dentist_leaves (tenant_id, user_id, during, reason) VALUES ($1,$2,tstzrange($3,$4),$5) RETURNING id',
      [ctx.tenantId, b.user_id, b.from, b.to, b.reason ?? null])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'leave.create', entity: 'user', entityId: b.user_id, after: b });
    reply.status(201);
    return { ...row, appointments_to_move: clash };
  }));
}

/** Booking may be the patient's first visit to this branch, so any patient of the tenant can be booked. */
async function visiblePatientOrSameTenant(db: Db, ctx: ClinicCtx, patientId: string) {
  try { return await visiblePatient(db, ctx, patientId); } catch {
    const p = (await db.query('SELECT id FROM patients WHERE id = $1 AND is_active', [patientId])).rows[0];
    if (!p) throw notFound('Patient not found');
    return p;
  }
}

/**
 * One status move, from the clinic or from the patient's reply (FR-SCH-02, FR-REM-02).
 * Keeps the message queue in step: a cancelled or missed visit stops its reminders, a
 * completed visit gets care instructions and a recall.
 */
export async function changeStatus(
  db: Db, who: { tenantId: string; actorKind: 'user' | 'patient'; actorId: string | null; reminders: boolean },
  before: { id: string; status: string }, status: string, reason: string | undefined, via: 'clinic' | 'reply' | 'link',
) {
  if (!NEXT[before.status]?.includes(status)) throw conflict('invalid_transition', `Cannot go from ${before.status} to ${status}`);
  if (status === 'cancelled' && !reason) throw badRequest('reason_required', 'A cancellation needs a reason');
  await db.query(
    `UPDATE appointments SET status = $2, cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END,
            arrived_at = CASE WHEN $2 = 'arrived' THEN now() ELSE arrived_at END,
            seated_at = CASE WHEN $2 = 'in_chair' THEN now() ELSE seated_at END,
            confirmed_via = CASE WHEN $2 = 'confirmed' THEN $4 ELSE confirmed_via END
      WHERE id = $1`, [before.id, status, reason ?? null, via]);
  if (status === 'cancelled' || status === 'no_show') await cancelVisitMessages(db, before.id);
  if (status === 'cancelled') await offerFreedSlot(db, before.id); // FR-NSH-03
  if (who.reminders && status === 'cancelled' && via === 'clinic') await visitNotice(db, before.id, 'appt_cancelled');
  if (who.reminders && status === 'completed') await afterVisitMessages(db, before.id);
  if (status === 'completed') await afterVisit(db, who.tenantId, before.id, who.actorKind === 'user' ? who.actorId : null); // FR-FAM-03
  await audit(db, { tenantId: who.tenantId, actorKind: who.actorKind, actorId: who.actorId, action: `appointment.${status}`, entity: 'appointment', entityId: before.id,
    before: { status: before.status }, after: { status, via }, reason });
}
