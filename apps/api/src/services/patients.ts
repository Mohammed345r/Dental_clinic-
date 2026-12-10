import type { Db } from '../db/pool.js';
import type { ClinicCtx } from '../http/guards.js';
import { notFound } from '../lib/errors.js';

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
