/**
 * Operations — FRD 11.8, 12.2, 12.5, 12.6: lab cases and their steps (OPS-LAB), dentist commission schemes,
 * monthly statements and the payroll export (OPS-COMM), true cost and margin per procedure (OPS-COST),
 * and ortho contracts with instalments and recognised revenue (RCM-ORTHO).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { instalmentSchedule, labFlag, recognisedTo } from '../domain/operations.js';
import { nextNumber } from '../services/numbering.js';
import { collectedBy, costLines, groupMargin, monthRange, orthoContracts, postDueInstalments, statement } from '../services/operations.js';
import { visiblePatient } from '../services/patients.js';
import { PRODUCTS, stageFor, type Stage } from '../domain/lab.js';
import { logEvent, seedSteps, type Actor } from '../services/lab.js';

const LAB = 'OPS-LAB', COMM = 'OPS-COMM', COST = 'OPS-COST', ORTHO = 'RCM-ORTHO';
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const ymd = z.string().date();
const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`;
const thisMonth = () => new Date().toISOString().slice(0, 7);

const LAB_FLOW: Record<string, string[]> = { sent: ['at_lab', 'returned', 'cancelled'], at_lab: ['returned', 'cancelled'], returned: ['fitted', 'at_lab'], fitted: [], cancelled: [] };
const labBody = z.object({
  lab_name: z.string().trim().min(2).max(120), work: z.string().trim().min(2).max(200), teeth: z.array(z.string().regex(/^\d{2}$/)).max(32).default([]),
  shade: z.string().max(20).nullable().optional(), due_date: ymd.nullable().optional(), fit_appointment_id: z.string().uuid().nullable().optional(),
  cost: z.number().min(0).max(1_000_000).default(0), invoice_ref: z.string().max(80).nullable().optional(), notes: z.string().max(2000).nullable().optional(),
  plan_item_id: z.string().uuid().nullable().optional(), dentist_id: z.string().uuid().optional(),
  product_type: z.enum(PRODUCTS).optional(), material: z.string().trim().max(80).nullable().optional(),
});
const actorOf = async (db: Db, ctx: ClinicCtx): Promise<Actor> =>
  ({ userId: ctx.userId, tenantId: ctx.tenantId, party: 'clinic', name: (await db.query('SELECT name FROM users WHERE id = $1', [ctx.userId])).rows[0].name });

async function labCase(db: Db, ctx: ClinicCtx, id: string) {
  const c = (await db.query(
    `SELECT l.*, p.first_name, p.last_name, p.record_no, u.name AS dentist_name, lower(a.during) AS fit_at, r.number AS remake_of_number,
            (SELECT count(*)::int FROM lab_cases x WHERE x.remake_of = l.id) AS remakes
       FROM lab_cases l JOIN patients p ON p.id = l.patient_id JOIN users u ON u.id = l.dentist_id
       LEFT JOIN appointments a ON a.id = l.fit_appointment_id AND a.status NOT IN ('cancelled', 'no_show') LEFT JOIN lab_cases r ON r.id = l.remake_of
      WHERE l.id = $1`, [id])).rows[0];
  if (!c) throw notFound('Lab case not found');
  await visiblePatient(db, ctx, c.patient_id);
  const events = (await db.query(
    `SELECT e.status, e.note, e.at, u.name AS by_name FROM lab_case_events e LEFT JOIN users u ON u.id = e.by_user WHERE e.case_id = $1 ORDER BY e.at`, [id])).rows;
  return { ...c, cost: Number(c.cost), flag: labFlag(c), events };
}

async function assertDentist(db: Db, userId: string) {
  const ok = (await db.query(
    `SELECT 1 FROM users u WHERE u.id = $1 AND u.is_active AND (EXISTS (SELECT 1 FROM dentist_profiles dp WHERE dp.user_id = u.id)
       OR EXISTS (SELECT 1 FROM user_branch_roles ubr JOIN roles r ON r.id = ubr.role_id WHERE ubr.user_id = u.id AND r.template_key = 'dentist')
       OR EXISTS (SELECT 1 FROM charges c WHERE c.dentist_id = u.id))`, [userId])).rowCount;
  if (!ok) throw badRequest('not_a_dentist', 'Choose a dentist');
}

export async function operationsRoutes(app: FastifyInstance) {
  // ── Lab cases (FR-LAB-01/02)
  app.get('/lab-cases', clinic({ module: LAB }, async (db, ctx, req) => {
    const q = z.object({ status: z.enum(['open', 'all', 'late']).default('open'), patient_id: z.string().uuid().optional() }).parse(req.query);
    const rows = (await db.query(
      `SELECT l.id, l.number, l.patient_id, l.lab_name, l.work, l.teeth, l.shade, l.due_date, l.status, l.cost, l.remake_of, l.created_at, l.updated_at,
              p.first_name, p.last_name, u.name AS dentist_name, lower(a.during) AS fit_at
         FROM lab_cases l JOIN patients p ON p.id = l.patient_id JOIN users u ON u.id = l.dentist_id
         LEFT JOIN appointments a ON a.id = l.fit_appointment_id AND a.status NOT IN ('cancelled', 'no_show')
        WHERE ($1::uuid IS NULL OR l.patient_id = $1) AND ($2 OR l.branch_id = ANY($3::uuid[]))
          AND ($4 = 'all' OR $1::uuid IS NOT NULL OR l.status IN ('sent', 'at_lab', 'returned'))
        ORDER BY (l.status IN ('fitted', 'cancelled')), l.due_date NULLS LAST, l.created_at DESC LIMIT 300`,
      [q.patient_id ?? null, ctx.isOwner, ctx.visibleBranchIds, q.status])).rows.map((r) => ({ ...r, cost: Number(r.cost), flag: labFlag(r) }));
    return q.status === 'late' ? rows.filter((r) => r.flag) : rows;
  }));

  app.get('/lab-cases/:id', clinic({ module: LAB }, async (db, ctx, req) => labCase(db, ctx, (req.params as { id: string }).id)));

  app.post('/patients/:id/lab-cases', clinic({ module: LAB }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = labBody.parse(req.body);
    let dentist = b.dentist_id ?? ctx.userId;
    if (b.plan_item_id) {
      const pi = (await db.query(
        `SELECT tp.dentist_id FROM plan_items pi JOIN plan_options po ON po.id = pi.option_id JOIN treatment_plans tp ON tp.id = po.plan_id WHERE pi.id = $1 AND tp.patient_id = $2`,
        [b.plan_item_id, id])).rows[0];
      if (!pi) throw badRequest('invalid_plan_item', 'That procedure is not in this patient\'s plans');
      dentist = b.dentist_id ?? pi.dentist_id;
    }
    await assertDentist(db, dentist);
    if (b.fit_appointment_id && !(await db.query('SELECT 1 FROM appointments WHERE id = $1 AND patient_id = $2', [b.fit_appointment_id, id])).rowCount) {
      throw badRequest('invalid_appointment', 'Choose one of this patient\'s visits');
    }
    const charge = b.plan_item_id ? (await db.query('SELECT id FROM charges WHERE plan_item_id = $1', [b.plan_item_id])).rows[0]?.id ?? null : null;
    const number = await nextNumber(db, ctx.tenantId, 'lab');
    const row = (await db.query(
      `INSERT INTO lab_cases (tenant_id, number, patient_id, branch_id, dentist_id, plan_item_id, charge_id, lab_name, work, teeth, shade, due_date, fit_appointment_id, cost, invoice_ref, notes, created_by, product_type, material)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [ctx.tenantId, number, id, ctx.branchId, dentist, b.plan_item_id ?? null, charge, b.lab_name, b.work, b.teeth, b.shade ?? null, b.due_date ?? null,
       b.fit_appointment_id ?? null, b.cost, b.invoice_ref ?? null, b.notes ?? null, ctx.userId, b.product_type ?? 'other', b.material ?? null])).rows[0];
    // FR-LWS-01, FR-LFL-04: the case opens with its product's checklist; whoever opened it and the dentist follow it.
    await seedSteps(db, row, row.product_type);
    await logEvent(db, row, await actorOf(db, ctx), 'created', { product_type: row.product_type }, 'sent');
    await db.query(`INSERT INTO lab_case_followers (tenant_id, case_id, user_id) SELECT $1, $2, unnest($3::uuid[]) ON CONFLICT DO NOTHING`, [ctx.tenantId, row.id, [ctx.userId, dentist]]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_case.create', entity: 'lab_case', entityId: row.id, after: { number, lab: b.lab_name, work: b.work } });
    reply.status(201);
    return labCase(db, ctx, row.id);
  }));

  app.put('/lab-cases/:id', clinic({ module: LAB }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await labCase(db, ctx, id);
    const b = labBody.omit({ plan_item_id: true, dentist_id: true }).parse(req.body);
    if (b.fit_appointment_id && !(await db.query('SELECT 1 FROM appointments WHERE id = $1 AND patient_id = $2', [b.fit_appointment_id, c.patient_id])).rowCount) {
      throw badRequest('invalid_appointment', 'Choose one of this patient\'s visits');
    }
    await db.query(
      `UPDATE lab_cases SET lab_name = $2, work = $3, teeth = $4, shade = $5, due_date = $6, fit_appointment_id = $7, cost = $8, invoice_ref = $9, notes = $10,
              material = CASE WHEN $11 THEN $12 ELSE material END, updated_at = now() WHERE id = $1`,
      [id, b.lab_name, b.work, b.teeth, b.shade ?? null, b.due_date ?? null, b.fit_appointment_id ?? null, b.cost, b.invoice_ref ?? null, b.notes ?? null,
       b.material !== undefined, b.material ?? null]);
    if (b.product_type && b.product_type !== c.product_type) {
      if (!['new', 'design'].includes(c.stage)) throw conflict('design_closed', 'The product cannot change once the design is under review');
      await db.query('UPDATE lab_cases SET product_type = $2 WHERE id = $1', [id, b.product_type]);
      await seedSteps(db, c, b.product_type);
    }
    await logEvent(db, c, await actorOf(db, ctx), 'edited', { due_date: b.due_date ?? null, cost: b.cost, product_type: b.product_type ?? c.product_type });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_case.update', entity: 'lab_case', entityId: id,
      before: { cost: c.cost, due_date: c.due_date, lab_name: c.lab_name }, after: { cost: b.cost, due_date: b.due_date, lab_name: b.lab_name } });
    return labCase(db, ctx, id);
  }));

  // FR-LAB-01: sent → at the lab → returned → fitted, each with its date and who recorded it.
  app.post('/lab-cases/:id/status', clinic({ module: LAB }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ status: z.enum(['at_lab', 'returned', 'fitted', 'cancelled']), note: z.string().max(500).optional() }).parse(req.body);
    const c = await labCase(db, ctx, id);
    if (!LAB_FLOW[c.status].includes(b.status)) throw conflict('invalid_transition', `A case that is ${c.status} cannot become ${b.status}`);
    const stage = stageFor(b.status, c.stage as Stage);
    await db.query(`UPDATE lab_cases SET status = $2, stage = $3, stage_at = CASE WHEN stage = $3 THEN stage_at ELSE now() END,
                           delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE delivered_at END, updated_at = now() WHERE id = $1`, [id, b.status, stage]);
    await logEvent(db, c, await actorOf(db, ctx), 'status', { from: c.stage, to: stage }, b.status, b.note ?? null);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_case.status', entity: 'lab_case', entityId: id, before: { status: c.status }, after: b });
    return labCase(db, ctx, id);
  }));

  // A remake starts from the original case, with a reason (the full workflow is in LAB-FLOW, FR-LFL-05).
  app.post('/lab-cases/:id/remake', clinic({ module: LAB }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ reason: z.enum(['fit', 'shade', 'contact', 'breakage', 'other']), note: z.string().max(500).optional(), due_date: ymd.nullable().optional(), cost: z.number().min(0).default(0) }).parse(req.body);
    const c = await labCase(db, ctx, id);
    if (!['returned', 'fitted'].includes(c.status)) throw conflict('invalid_transition', 'Only work back from the lab can be remade');
    const number = await nextNumber(db, ctx.tenantId, 'lab');
    const row = (await db.query(
      `INSERT INTO lab_cases (tenant_id, number, patient_id, branch_id, dentist_id, plan_item_id, charge_id, lab_name, work, teeth, shade, due_date, cost, notes, remake_of, remake_reason, created_by,
                              product_type, material, partner_id, patient_ref, dentist_name, assigned_at)
       SELECT l.tenant_id, $2, l.patient_id, l.branch_id, l.dentist_id, NULL, NULL, l.lab_name, l.work, l.teeth, l.shade, $3, $4, $5, l.id, $6, $7,
              l.product_type, l.material, pl.partner_tenant_id, CASE WHEN pl.id IS NOT NULL THEN l.patient_ref END, CASE WHEN pl.id IS NOT NULL THEN l.dentist_name END,
              CASE WHEN pl.id IS NOT NULL THEN now() END
         FROM lab_cases l LEFT JOIN partner_links pl ON pl.tenant_id = l.tenant_id AND pl.partner_tenant_id = l.partner_id AND pl.status = 'active'
        WHERE l.id = $1 RETURNING *`,
      [id, number, b.due_date ?? null, b.cost, b.note ?? null, b.reason, ctx.userId])).rows[0];
    // FR-LFL-05: the remake is linked to the original, goes back to the same connected partner, and starts its checklist again.
    await seedSteps(db, row, row.product_type);
    await logEvent(db, row, await actorOf(db, ctx), 'created', { remake_of: c.number, reason: b.reason }, 'sent', `remake: ${b.reason}`);
    await db.query(`INSERT INTO lab_case_followers (tenant_id, case_id, user_id) SELECT $1, $2, user_id FROM lab_case_followers WHERE case_id = $3 ON CONFLICT DO NOTHING`, [ctx.tenantId, row.id, id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'lab_case.remake', entity: 'lab_case', entityId: row.id, after: { of: c.number, ...b } });
    reply.status(201);
    return labCase(db, ctx, row.id);
  }));

  // ── Commission (FR-COM-01..03)
  app.get('/commission/schemes', clinic({ module: COMM, ownerOnly: true }, async (db) => (await db.query(
    `SELECT u.id AS dentist_id, u.name, s.basis, s.pct, s.salary, s.per_procedure, s.deduct_lab, s.updated_at
       FROM users u LEFT JOIN commission_schemes s ON s.dentist_id = u.id
      WHERE u.is_active AND (EXISTS (SELECT 1 FROM dentist_profiles dp WHERE dp.user_id = u.id)
         OR EXISTS (SELECT 1 FROM user_branch_roles ubr JOIN roles r ON r.id = ubr.role_id WHERE ubr.user_id = u.id AND r.template_key = 'dentist')
         OR EXISTS (SELECT 1 FROM charges c WHERE c.dentist_id = u.id) OR s.dentist_id IS NOT NULL)
      ORDER BY u.name`)).rows.map((r) => ({ ...r, pct: r.pct === null ? null : Number(r.pct), salary: r.salary === null ? null : Number(r.salary) }))));

  app.put('/commission/schemes/:dentistId', clinic({ module: COMM, ownerOnly: true }, async (db, ctx, req) => {
    const { dentistId } = req.params as { dentistId: string };
    await assertDentist(db, dentistId);
    const b = z.object({
      basis: z.enum(['production', 'collection', 'per_procedure', 'salary_plus']), pct: z.number().min(0).max(100).default(0),
      salary: z.number().min(0).max(10_000_000).default(0), per_procedure: z.record(z.string().max(40), z.number().min(0).max(1_000_000)).default({}), deduct_lab: z.boolean().default(true),
    }).parse(req.body);
    const before = (await db.query('SELECT basis, pct, salary, per_procedure, deduct_lab FROM commission_schemes WHERE dentist_id = $1', [dentistId])).rows[0] ?? null;
    await db.query(
      `INSERT INTO commission_schemes (tenant_id, dentist_id, basis, pct, salary, per_procedure, deduct_lab, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, dentist_id) DO UPDATE SET basis = $3, pct = $4, salary = $5, per_procedure = $6, deduct_lab = $7, updated_by = $8, updated_at = now()`,
      [ctx.tenantId, dentistId, b.basis, b.pct, b.salary, JSON.stringify(b.per_procedure), b.deduct_lab, ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'commission.scheme', entity: 'user', entityId: dentistId, before, after: b });
    return { ok: true };
  }));

  // The owner sees every dentist; a dentist sees their own statement.
  app.get('/commission/statement', clinic({ module: COMM }, async (db, ctx, req) => {
    const q = z.object({ dentist_id: z.string().uuid().optional(), month: month.default(thisMonth()) }).parse(req.query);
    const dentist = q.dentist_id ?? ctx.userId;
    if (dentist !== ctx.userId && !ctx.isOwner) throw forbidden('owner_only', 'Only the owner sees other dentists\' statements');
    const closed = (await db.query(
      `SELECT s.statement, s.closed_at, u.name AS closed_by FROM commission_statements s JOIN users u ON u.id = s.closed_by WHERE s.dentist_id = $1 AND s.month = $2`,
      [dentist, `${q.month}-01`])).rows[0];
    const name = (await db.query('SELECT name FROM users WHERE id = $1', [dentist])).rows[0]?.name;
    if (closed) return { ...closed.statement, dentist_id: dentist, name, closed: { at: closed.closed_at, by: closed.closed_by } };
    return { ...(await statement(db, dentist, q.month)), dentist_id: dentist, name, closed: null };
  }));

  app.post('/commission/statements/close', clinic({ module: COMM, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ dentist_id: z.string().uuid(), month }).parse(req.body);
    if (b.month >= thisMonth()) throw badRequest('month_open', 'A month can be closed once it has ended');
    const st = await statement(db, b.dentist_id, b.month);
    const r = await db.query(
      `INSERT INTO commission_statements (tenant_id, dentist_id, month, statement, total, closed_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, dentist_id, month) DO NOTHING`,
      [ctx.tenantId, b.dentist_id, `${b.month}-01`, JSON.stringify(st), st.totals.share, ctx.userId]);
    if (!r.rowCount) throw conflict('already_closed', 'This month is already closed');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'commission.close', entity: 'user', entityId: b.dentist_id, after: { month: b.month, total: st.totals.share } });
    return { ok: true, total: st.totals.share };
  }));

  // FR-COM-03: the month for payroll, one row per procedure, for every dentist (CSV, opens in Excel).
  app.get('/commission/export', clinic({ module: COMM, ownerOnly: true }, async (db, ctx, req, reply) => {
    const q = z.object({ month: month.default(thisMonth()) }).parse(req.query);
    const dentists = (await db.query(
      `SELECT DISTINCT u.id, u.name FROM users u JOIN commission_schemes s ON s.dentist_id = u.id ORDER BY u.name`)).rows;
    const out = ['dentist,month,kind,date,patient,ref,description,code,fee,collected,lab,base,share'];
    for (const d of dentists) {
      const closed = (await db.query('SELECT statement FROM commission_statements WHERE dentist_id = $1 AND month = $2', [d.id, `${q.month}-01`])).rows[0];
      const st = closed?.statement ?? await statement(db, d.id, q.month);
      for (const l of st.lines) out.push([d.name, q.month, l.kind, l.date, l.patient, l.ref, l.description, l.code, l.fee, l.collected, l.lab, l.base, l.share].map(esc).join(','));
      out.push([d.name, q.month, 'total', '', '', '', '', '', st.totals.production, st.totals.collected, st.totals.lab, st.totals.base, st.totals.share].map(esc).join(','));
    }
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'commission.export', entity: 'tenant', entityId: ctx.tenantId, after: { month: q.month } });
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="commission-${q.month}.csv"`);
    return '﻿' + out.join('\n');
  }));

  // ── True cost (FR-CST-01/02)
  app.get('/settings/costing', clinic({ module: COST, ownerOnly: true }, async (db) => (await db.query('SELECT costing FROM tenants WHERE id = app_tenant()')).rows[0].costing));
  app.put('/settings/costing', clinic({ module: COST, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ chair_hour: z.number().min(0).max(1_000_000) }).parse(req.body);
    await db.query('UPDATE tenants SET costing = costing || $2::jsonb WHERE id = $1', [ctx.tenantId, JSON.stringify(b)]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.costing', entity: 'tenant', entityId: ctx.tenantId, after: b });
    return b;
  }));

  app.get('/reports/margin', clinic({ module: COST, ownerOnly: true }, async (db, ctx, req) => {
    const q = z.object({ by: z.enum(['procedure', 'dentist', 'branch']).default('procedure'), from: ymd.optional(), to: ymd.optional() }).parse(req.query);
    const r = monthRange(thisMonth());
    const from = q.from ?? r.from;
    const to = q.to ? new Date(new Date(`${q.to}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10) : r.to;
    const { chair_hour, lines } = await costLines(db, { from, to, branchIds: ctx.isOwner ? null : ctx.visibleBranchIds });
    const rows = q.by === 'procedure' ? groupMargin(lines, (l) => l.code ?? l.procedure_id ?? 'other', (l) => l.name_en ?? 'Other')
      : q.by === 'dentist' ? groupMargin(lines, (l) => l.dentist_id ?? '-', (l) => l.dentist_name ?? '—')
        : groupMargin(lines, (l) => l.branch_id, (l) => l.branch_name);
    if (q.by === 'procedure') for (const x of rows) { const l = lines.find((y) => (y.code ?? y.procedure_id ?? 'other') === x.key); Object.assign(x, { name_ar: l?.name_ar ?? null, name_en: l?.name_en ?? null }); }
    const total = groupMargin(lines, () => 'all', () => 'all')[0] ?? null;
    return { by: q.by, from, to: q.to ?? new Date(new Date(`${to}T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10), chair_hour, rows, total };
  }));

  // ── Ortho contracts (FR-ORA-01/02)
  app.get('/patients/:id/ortho', clinic({ module: ORTHO }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return orthoView(db, await orthoContracts(db, { patientId: id }));
  }));

  app.post('/patients/:id/ortho', clinic({ module: ORTHO }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({
      kind: z.enum(['braces', 'aligners']).default('braces'), title: z.string().trim().min(2).max(120), dentist_id: z.string().uuid().optional(),
      contract_value: z.number().positive().max(10_000_000), down_payment: z.number().min(0).default(0), instalments: z.number().int().min(0).max(120),
      months: z.number().int().min(1).max(120), start_date: ymd,
    }).parse(req.body);
    if (b.down_payment > b.contract_value) throw badRequest('down_payment_too_high', 'The down payment is more than the contract');
    const dentist = b.dentist_id ?? ctx.userId;
    await assertDentist(db, dentist);
    const number = await nextNumber(db, ctx.tenantId, 'ortho');
    const c = (await db.query(
      `INSERT INTO ortho_contracts (tenant_id, number, patient_id, branch_id, dentist_id, kind, title, contract_value, down_payment, instalments, months, start_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [ctx.tenantId, number, id, ctx.branchId, dentist, b.kind, b.title, b.contract_value, b.down_payment, b.instalments, b.months, b.start_date, ctx.userId])).rows[0];
    for (const i of instalmentSchedule(b)) {
      await db.query('INSERT INTO ortho_instalments (tenant_id, contract_id, seq, due_date, amount) VALUES ($1,$2,$3,$4,$5)', [ctx.tenantId, c.id, i.seq, i.due_date, i.amount]);
    }
    await postDueInstalments(db, { contractId: c.id });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'ortho.create', entity: 'ortho_contract', entityId: c.id, after: { number, ...b } });
    reply.status(201);
    return orthoView(db, await orthoContracts(db, { patientId: id })).then((v) => v.find((x) => x.id === c.id));
  }));

  app.post('/ortho/:cid/status', clinic({ module: ORTHO }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const b = z.object({ status: z.enum(['completed', 'cancelled']) }).parse(req.body);
    const c = (await db.query('SELECT patient_id, status FROM ortho_contracts WHERE id = $1', [cid])).rows[0];
    if (!c) throw notFound('Contract not found');
    await visiblePatient(db, ctx, c.patient_id);
    if (c.status !== 'active') throw conflict('invalid_transition', 'This contract has ended');
    // Completing bills what is left; cancelling stops the instalments not yet due.
    if (b.status === 'completed') await postDueInstalments(db, { contractId: cid, today: '9999-12-31' });
    else await db.query('DELETE FROM ortho_instalments WHERE contract_id = $1 AND charge_id IS NULL', [cid]);
    await db.query('UPDATE ortho_contracts SET status = $2, ended_on = current_date WHERE id = $1', [cid, b.status]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: `ortho.${b.status}`, entity: 'ortho_contract', entityId: cid });
    return orthoView(db, await orthoContracts(db, { patientId: c.patient_id })).then((v) => v.find((x) => x.id === cid));
  }));

  // FR-ORA-02: every contract's billed, recognised and deferred revenue to the end of a month.
  app.get('/reports/ortho', clinic({ module: ORTHO, ownerOnly: true }, async (db, ctx, req) => {
    const q = z.object({ month: month.default(thisMonth()) }).parse(req.query);
    const rows = (await orthoContracts(db, {})).filter((c) => c.start_date.slice(0, 7) <= q.month).map((c) => {
      const recognised = recognisedTo(c, `${q.month}-01`);
      return { id: c.id, number: c.number, patient: c.patient, patient_id: c.patient_id, dentist_name: c.dentist_name, title: c.title, status: c.status,
        contract_value: c.contract_value, billed: c.billed, recognised, deferred: Math.round((c.billed - recognised) * 100) / 100 };
    });
    const sum = (k: 'contract_value' | 'billed' | 'recognised' | 'deferred') => Math.round(rows.reduce((s, r) => s + r[k], 0) * 100) / 100;
    return { month: q.month, rows, totals: { contract_value: sum('contract_value'), billed: sum('billed'), recognised: sum('recognised'), deferred: sum('deferred') } };
  }));
}

/** Each contract with its instalments, what the patient paid on them, and the balance per case (FR-ORA-01). */
async function orthoView(db: Db, contracts: Awaited<ReturnType<typeof orthoContracts>>) {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const paidOn = await collectedBy(db, [...new Set(contracts.map((c) => c.patient_id as string))], tomorrow);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return Promise.all(contracts.map(async (c) => {
    const inst = (await db.query(
      `SELECT i.seq, i.due_date, i.amount::float AS amount, i.charge_id, i.charge_id IS NOT NULL AS billed FROM ortho_instalments i WHERE i.contract_id = $1 ORDER BY i.seq`, [c.id])).rows;
    const recognised = recognisedTo(c, new Date().toISOString().slice(0, 10));
    // What the patient paid on this contract: their payments go to their oldest charges first.
    const paid = r2(inst.reduce((s, i) => s + (i.charge_id ? paidOn.get(i.charge_id) ?? 0 : 0), 0));
    return {
      ...c, instalments_list: inst.map(({ charge_id: _c, ...i }) => i), scheduled: r2(inst.reduce((s, i) => s + i.amount, 0)),
      paid, balance: r2((c.status === 'cancelled' ? c.billed : c.contract_value) - paid), due_now: r2(c.billed - paid), recognised, deferred: r2(c.billed - recognised),
    };
  }));
}
