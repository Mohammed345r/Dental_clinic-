import type { Db } from '../db/pool.js';
import type { ClinicCtx } from '../http/guards.js';
import { notFound } from '../lib/errors.js';
import type { Limits } from '../domain/limits.js';
import { assertWithinLimit } from './usage.js';

/** Loads a patient the user may see (FR-USR-03), or 404. */
export async function visiblePatient(db: Db, ctx: ClinicCtx, patientId: string) {
  const p = (await db.query(
    `SELECT p.* FROM patients p
      WHERE p.id = $1 AND ($2 OR EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($3::uuid[])))`,
    [patientId, ctx.isOwner, ctx.visibleBranchIds])).rows[0];
  if (!p) throw notFound('Patient not found');
  return p;
}

/** A patient seen in a branch becomes visible in that branch (decision 3 in ARCHITECTURE.md). */
export async function linkPatientToBranch(db: Db, tenantId: string, patientId: string, branchId: string) {
  await db.query('INSERT INTO patient_branches (patient_id, tenant_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [patientId, tenantId, branchId]);
}

export function ageYears(birth: string | Date | null): number | null {
  if (!birth) return null;
  const b = new Date(birth);
  const now = new Date();
  let a = now.getFullYear() - b.getFullYear();
  if (now.getMonth() < b.getMonth() || (now.getMonth() === b.getMonth() && now.getDate() < b.getDate())) a--;
  return a;
}

/** New patient file with the next record number, visible in the branch it was opened in. */
export async function createPatient(db: Db, tenantId: string, branchId: string, limits: Limits, f: {
  first_name: string; last_name: string; mobile?: string | null; birth_date?: Date | null; sex?: string | null; locale: string; nationality?: string | null;
}) {
  await assertWithinLimit(db, tenantId, limits, 'active_patients');
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenantId]);
  const n = (await db.query('SELECT count(*)::int + 1 AS n FROM patients WHERE tenant_id = $1', [tenantId])).rows[0].n;
  const row = (await db.query(
    `INSERT INTO patients (tenant_id, record_no, first_name, last_name, mobile, birth_date, sex, locale, nationality)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [tenantId, String(n).padStart(6, '0'), f.first_name, f.last_name, f.mobile ?? null, f.birth_date ?? null, f.sex ?? null, f.locale, f.nationality ?? null])).rows[0];
  await linkPatientToBranch(db, tenantId, row.id, branchId);
  return row;
}
