/**
 * Patient file — PLT-HIS / PLT-SHARED (FR-TEN-03, FR-USR-03, FR-SEC-03).
 * The first clinical resource on the platform; it shows the pattern every module follows:
 * module guard → branch visibility → limit check → audit.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { forbidden, notFound } from '../lib/errors.js';
import { BALANCES } from './dashboard.js';
import { createPatient } from '../services/patients.js';

const M = 'PLT-HIS';
const patientBody = z.object({
  first_name: z.string().min(1).max(80),
  last_name: z.string().min(1).max(80),
  mobile: z.string().regex(/^\+?[0-9]{8,15}$/).optional(),
  birth_date: z.coerce.date().optional(),
  sex: z.enum(['M', 'F']).optional(),
  locale: z.enum(['ar', 'en']).default('ar'),
  nationality: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),   // KSA VAT: citizens are zero-rated
});

const VISIBLE = `EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($1::uuid[]))`;

export async function patientRoutes(app: FastifyInstance) {
  app.get('/', clinic({ module: M }, async (db, ctx, req) => {
    const q = z.object({ q: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), owing: z.enum(['1']).optional() }).parse(req.query);
    if (q.owing) {
      // Patients who owe the clinic, largest balance first (the home page's "unpaid balances" card).
      if (!ctx.modules.has('RCM-BILL')) throw forbidden('module_not_granted', 'You do not have access to billing');
      return (await db.query(`
        SELECT p.id, p.record_no, p.first_name, p.last_name, p.mobile, p.birth_date, p.sex, round(b.balance, 2)::float AS balance
          FROM patients p JOIN (${BALANCES}) b ON b.patient_id = p.id
         WHERE p.is_active AND b.balance > 0 AND ($2 OR ${VISIBLE})
         ORDER BY b.balance DESC LIMIT $3`, [ctx.visibleBranchIds, ctx.isOwner, q.limit])).rows;
    }
    const { rows } = await db.query(`
      SELECT p.id, p.record_no, p.first_name, p.last_name, p.mobile, p.birth_date, p.sex
        FROM patients p
       WHERE p.is_active
         AND (($2 OR ${VISIBLE})
              AND ($3::text IS NULL OR p.first_name || ' ' || p.last_name ILIKE '%' || $3 || '%' OR p.mobile LIKE $3 || '%' OR p.record_no = $3)
              -- An exact mobile, record or national-ID match finds the patient's shared file from any branch,
              -- so a returning patient is booked into this branch instead of being registered twice.
              OR $3::text IS NOT NULL AND (p.mobile = $3 OR p.record_no = $3 OR p.national_id = $3))
       ORDER BY p.created_at DESC LIMIT $4`, [ctx.visibleBranchIds, ctx.isOwner, q.q ?? null, q.limit]);
    return rows;
  }));

  app.post('/', clinic({ module: M }, async (db, ctx, req, reply) => {
    const b = patientBody.parse(req.body);
    const row = await createPatient(db, ctx.tenantId, ctx.branchId, ctx.ent.limits, b);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.create', entity: 'patient', entityId: row.id, after: row });
    reply.status(201);
    return row;
  }));

  app.get('/:id', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const row = (await db.query(
      `SELECT p.*, array(SELECT branch_id FROM patient_branches WHERE patient_id = p.id) AS branch_ids
         FROM patients p WHERE p.id = $2 AND ($3 OR ${VISIBLE})`, [ctx.visibleBranchIds, id, ctx.isOwner])).rows[0];
    if (!row) throw notFound('Patient not found');
    // FR-SEC-03: every read of a patient file is audited. The app keeping today's files for offline use
    // (FR-OFF-01) is still a read by this user, recorded under its own name so it is not mistaken for opening the file.
    const action = req.headers['x-holool-prefetch'] === 'offline' ? 'patient.offline_copy' : 'patient.read';
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action, entity: 'patient', entityId: id });
    return row;
  }));

  app.put('/:id', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = patientBody.parse(req.body);
    const before = (await db.query(`SELECT p.* FROM patients p WHERE p.id = $2 AND ($3 OR ${VISIBLE})`, [ctx.visibleBranchIds, id, ctx.isOwner])).rows[0];
    if (!before) throw notFound('Patient not found');
    const after = (await db.query(
      `UPDATE patients SET first_name=$2, last_name=$3, mobile=$4, birth_date=$5, sex=$6, locale=$7, nationality = CASE WHEN $8 THEN $9 ELSE nationality END WHERE id=$1 RETURNING *`,
      [id, b.first_name, b.last_name, b.mobile ?? null, b.birth_date ?? null, b.sex ?? null, b.locale, b.nationality !== undefined, b.nationality ?? null])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.update', entity: 'patient', entityId: id, before, after });
    return after;
  }));
}
