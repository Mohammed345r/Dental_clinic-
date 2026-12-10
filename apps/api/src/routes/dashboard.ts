/**
 * The clinic home (design system ClinicDashboard): four figures for the current branch.
 * Each figure is sent only to users who hold its module.
 */
import type { FastifyInstance } from 'fastify';
import { clinic } from '../http/guards.js';
import { wallClock, zonedToUtc } from '../domain/time.js';
import { labFlag } from '../domain/operations.js';

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Balance per patient: charges − credit notes − payments. */
export const BALANCES = `
  SELECT p.id AS patient_id,
         coalesce((SELECT sum(amount - insurance_share) FROM charges c WHERE c.patient_id = p.id), 0)
       - coalesce((SELECT sum(total) FROM invoices i WHERE i.patient_id = p.id AND i.kind = 'credit_note'), 0)
       - coalesce((SELECT sum(total) FROM receipts r WHERE r.patient_id = p.id), 0)
       + coalesce((SELECT sum(amount) FROM wallet_movements w WHERE w.patient_id = p.id AND w.kind = 'overpayment' AND w.status = 'posted'), 0) AS balance
    FROM patients p`;

export async function dashboardRoutes(app: FastifyInstance) {
  app.get('/dashboard', clinic({}, async (db, ctx) => {
    const br = (await db.query('SELECT timezone FROM branches WHERE id = $1', [ctx.branchId])).rows[0];
    const tz: string = br.timezone;
    const today = wallClock(new Date(), tz).ymd;
    const dayStart = zonedToUtc(today, 0, tz), dayEnd = zonedToUtc(today, 24 * 60, tz);
    const out: Record<string, unknown> = { today: null, revenue: null, plans: null, owing: null };

    if (ctx.modules.has('OPS-SCHED')) {
      const r = (await db.query(
        `SELECT count(*) FILTER (WHERE status NOT IN ('cancelled'))::int AS total,
                count(*) FILTER (WHERE status IN ('completed', 'no_show'))::int AS done,
                count(*) FILTER (WHERE status IN ('arrived', 'in_chair'))::int AS here,
                count(*) FILTER (WHERE status IN ('booked', 'confirmed'))::int AS coming
           FROM appointments WHERE branch_id = $1 AND during && tstzrange($2, $3)`, [ctx.branchId, dayStart, dayEnd])).rows[0];
      out.today = r;
    }
    if (ctx.modules.has('RCM-BILL')) {
      // Six calendar months in the branch's timezone, oldest first.
      const [y, m] = today.split('-').map(Number);
      const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(Date.UTC(y, m - 1 - (5 - i), 1)); return d.toISOString().slice(0, 7); });
      const edges = [...months, (() => { const d = new Date(Date.UTC(y, m, 1)); return d.toISOString().slice(0, 7); })()].map((ym) => zonedToUtc(`${ym}-01`, 0, tz));
      const sums: number[] = [];
      for (let i = 0; i < 6; i++) {
        sums.push(Number((await db.query('SELECT coalesce(sum(total), 0) AS s FROM receipts WHERE branch_id = $1 AND received_at >= $2 AND received_at < $3',
          [ctx.branchId, edges[i], edges[i + 1]])).rows[0].s));
      }
      out.revenue = { month: months[5], amount: r2(sums[5]), previous: r2(sums[4]), series: sums.map(r2) };
      const ow = (await db.query(
        `SELECT count(*)::int AS patients, coalesce(sum(balance), 0) AS amount FROM (${BALANCES}
          WHERE p.is_active AND ($2 OR EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($1::uuid[])))) b
          WHERE balance > 0`, [ctx.visibleBranchIds, ctx.isOwner])).rows[0];
      out.owing = { patients: ow.patients, amount: r2(Number(ow.amount)) };
    }
    if (ctx.modules.has('OPS-LAB')) {
      // FR-LAB-02: work not back from the lab after its due date, or with the fitting two days away.
      const open = (await db.query(
        `SELECT l.status, l.due_date, lower(a.during) AS fit_at FROM lab_cases l
           LEFT JOIN appointments a ON a.id = l.fit_appointment_id AND a.status NOT IN ('cancelled', 'no_show')
          WHERE l.branch_id = $1 AND l.status IN ('sent', 'at_lab')`, [ctx.branchId])).rows;
      const flags = open.map((c) => labFlag(c));
      out.lab = { open: open.length, overdue: flags.filter((f) => f === 'overdue').length, fit_soon: flags.filter((f) => f === 'fit_soon' || f === 'at_risk').length };
    }
    if (ctx.modules.has('TPL-PLAN')) {
      const r = (await db.query(
        `SELECT count(*) FILTER (WHERE status IN ('accepted', 'completed'))::int AS accepted,
                count(*) FILTER (WHERE status = 'declined')::int AS declined,
                count(*) FILTER (WHERE status = 'presented')::int AS waiting
           FROM treatment_plans WHERE branch_id = $1 AND created_at > now() - interval '90 days' AND status <> 'draft' AND status <> 'cancelled'`,
        [ctx.branchId])).rows[0];
      const decided = r.accepted + r.declined + r.waiting;
      out.plans = { ...r, rate: decided ? Math.round((r.accepted / decided) * 100) : null };
    }
    return out;
  }));
}
