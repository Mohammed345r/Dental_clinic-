/**
 * Patient file — PLT-HIS / PLT-SHARED (FR-TEN-03, FR-USR-03, FR-SEC-03).
 * The first clinical resource on the platform; it shows the pattern every module follows:
 * module guard → branch visibility → limit check → audit.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clinic } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { assertWithinLimit } from '../services/usage.js';

const M = 'PLT-HIS';
const patientBody = z.object({
  first_name: z.string().min(1).max(80),
  last_name: z.string().min(1).max(80),
  mobile: z.string().regex(/^\+?[0-9]{8,15}$/).optional(),
  birth_date: z.coerce.date().optional(),
  sex: z.enum(['M', 'F']).optional(),
  locale: z.enum(['ar', 'en']).default('ar'),
});

const VISIBLE = `EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($1::uuid[]))`;

export async function patientRoutes(app: FastifyInstance) {
  app.get('/', clinic({ module: M }, async (db, ctx, req) => {
    const q = z.object({ q: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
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
    await assertWithinLimit(db, ctx.tenantId, ctx.ent.limits, 'active_patients');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ctx.tenantId]);
    const n = (await db.query('SELECT count(*)::int + 1 AS n FROM patients WHERE tenant_id = $1', [ctx.tenantId])).rows[0].n;
    const row = (await db.query(
      `INSERT INTO patients (tenant_id, record_no, first_name, last_name, mobile, birth_date, sex, locale)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [ctx.tenantId, String(n).padStart(6, '0'), b.first_name, b.last_name, b.mobile ?? null, b.birth_date ?? null, b.sex ?? null, b.locale])).rows[0];
    await db.query('INSERT INTO patient_branches (patient_id, tenant_id, branch_id) VALUES ($1,$2,$3)', [row.id, ctx.tenantId, ctx.branchId]);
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
    // FR-SEC-03: every read of a patient file is audited.
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.read', entity: 'patient', entityId: id });
    return row;
  }));

  app.put('/:id', clinic({ module: M }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = patientBody.parse(req.body);
    const before = (await db.query(`SELECT p.* FROM patients p WHERE p.id = $2 AND ($3 OR ${VISIBLE})`, [ctx.visibleBranchIds, id, ctx.isOwner])).rows[0];
    if (!before) throw notFound('Patient not found');
    const after = (await db.query(
      `UPDATE patients SET first_name=$2, last_name=$3, mobile=$4, birth_date=$5, sex=$6, locale=$7 WHERE id=$1 RETURNING *`,
      [id, b.first_name, b.last_name, b.mobile ?? null, b.birth_date ?? null, b.sex ?? null, b.locale])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'patient.update', entity: 'patient', entityId: id, before, after });
    return after;
  }));
}
