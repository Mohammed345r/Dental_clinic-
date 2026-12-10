/**
 * Treatment plans (TPL-PLAN: FR-TPL-01, 02, 04, 05) and completing procedures
 * (CLN-ODO: FR-ODO-03 → chart + billing FR-BIL-01).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { deductMaterials } from '../services/inventory.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { isValidFdi, normaliseSurfaces } from '../domain/odontogram.js';
import { discountNeedsApproval, optionTotals } from '../domain/plan-rules.js';
import { visiblePatient } from '../services/patients.js';
import { writeChart } from './patient-file.js';
import { assertSurgicalAck } from '../services/predictions.js';

const itemSchema = z.object({
  procedure_id: z.string().uuid(),
  tooth: z.string().optional(),
  surfaces: z.array(z.string()).default([]),
  phase: z.number().int().min(1).max(20).default(1),
  session: z.number().int().min(1).max(50).default(1),
  discount: z.number().min(0).default(0),
});
const planBody = z.object({
  title: z.string().min(1).max(120),
  options: z.array(z.object({ label: z.string().min(1).max(80), items: z.array(itemSchema).min(1).max(100) })).min(1).max(3), // FR-TPL-02
});

async function procedure(db: Db, id: string) {
  const p = (await db.query('SELECT * FROM procedures WHERE id = $1 AND is_active', [id])).rows[0];
  if (!p) throw badRequest('invalid_procedure', 'Procedure not found');
  return p;
}

async function branchPrice(db: Db, branchId: string, procedureId: string): Promise<number> {
  const r = (await db.query('SELECT price FROM price_list WHERE branch_id = $1 AND procedure_id = $2', [branchId, procedureId])).rows[0];
  if (!r) throw badRequest('no_price', 'This procedure has no price in this branch\'s price list');
  return Number(r.price);
}

export async function planView(db: Db, planId: string) {
  const plan = (await db.query(
    `SELECT tp.*, u.name AS dentist_name FROM treatment_plans tp JOIN users u ON u.id = tp.dentist_id WHERE tp.id = $1`, [planId])).rows[0];
  if (!plan) throw notFound('Plan not found');
  const options: any[] = (await db.query(`SELECT * FROM plan_options WHERE plan_id = $1 ORDER BY position`, [planId])).rows;
  const items = (await db.query(
    `SELECT i.*, pr.code, pr.name_ar, pr.name_en, pr.category FROM plan_items i JOIN procedures pr ON pr.id = i.procedure_id
      WHERE i.option_id = ANY($1::uuid[]) ORDER BY i.phase, i.session, i.tooth NULLS FIRST`, [options.map((o) => o.id)])).rows
    .map((i) => ({ ...i, fee: Number(i.fee), discount: Number(i.discount) }));
  return {
    ...plan,
    options: options.map((o) => {
      const its = items.filter((i) => i.option_id === o.id);
      return { ...o, items: its, totals: optionTotals(its), pending_discounts: its.filter((i) => i.discount_status === 'pending').length };
    }),
  };
}

async function writeOptions(db: Db, ctx: ClinicCtx, planId: string, branchId: string, options: z.infer<typeof planBody>['options']) {
  const limitPct = Number((await db.query('SELECT discount_approval_pct FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0].discount_approval_pct);
  for (const [i, o] of options.entries()) {
    const optId = (await db.query('INSERT INTO plan_options (tenant_id, plan_id, label, position) VALUES ($1,$2,$3,$4) RETURNING id',
      [ctx.tenantId, planId, o.label, i + 1])).rows[0].id;
    for (const it of o.items) {
      const p = await procedure(db, it.procedure_id);
      if (it.tooth && !isValidFdi(it.tooth)) throw badRequest('invalid_tooth', `${it.tooth} is not an FDI tooth number`);
      if (p.chart_condition && !it.tooth && p.category !== 'ortho') throw badRequest('tooth_required', `${p.name_en} needs a tooth`);
      const fee = await branchPrice(db, branchId, it.procedure_id);
      if (it.discount > fee) throw badRequest('discount_too_high', 'A discount cannot exceed the fee');
      const status = discountNeedsApproval(fee, it.discount, limitPct) && !ctx.modules.has('TPL-DISC') ? 'pending'
        : it.discount > 0 ? 'approved' : 'none';
      await db.query(
        `INSERT INTO plan_items (tenant_id, option_id, phase, session, procedure_id, tooth, surfaces, fee, discount, discount_status, discount_approved_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [ctx.tenantId, optId, it.phase, it.session, it.procedure_id, it.tooth ?? null,
         p.chart_condition ? normaliseSurfaces(p.chart_condition, it.surfaces) : [], fee, it.discount, status,
         status === 'approved' ? ctx.userId : null]);
    }
  }
}

/** Mark a plan item (or an ad-hoc procedure) done: chart → done, charge posted (FR-ODO-03, FR-BIL-01). */
async function completeProcedure(db: Db, ctx: ClinicCtx, patientId: string, x: {
  procedure_id: string; tooth: string | null; surfaces: string[]; amount: number; plan_item_id: string | null;
}) {
  const p = await procedure(db, x.procedure_id);
  if (p.chart_condition && x.tooth) {
    if (x.plan_item_id) await db.query('UPDATE chart_entries SET superseded_at = now() WHERE plan_item_id = $1 AND superseded_at IS NULL', [x.plan_item_id]);
    await writeChart(db, ctx, patientId, { tooth: x.tooth, surfaces: x.surfaces, condition: p.chart_condition, state: 'done', procedure_id: p.id, plan_item_id: x.plan_item_id });
  }
  const charge = (await db.query(
    `INSERT INTO charges (tenant_id, patient_id, branch_id, plan_item_id, procedure_id, description, tooth, amount, posted_by, dentist_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, coalesce((SELECT tp.dentist_id FROM plan_items pi JOIN plan_options po ON po.id = pi.option_id
       JOIN treatment_plans tp ON tp.id = po.plan_id WHERE pi.id = $4), $9)) RETURNING *`,
    [ctx.tenantId, patientId, ctx.branchId, x.plan_item_id, p.id, p.name_en, x.tooth, x.amount, ctx.userId])).rows[0];
  // The lab work made for this procedure now belongs to it (its cost comes off the commission and the margin).
  if (x.plan_item_id) await db.query('UPDATE lab_cases SET charge_id = $2 WHERE plan_item_id = $1 AND charge_id IS NULL', [x.plan_item_id, charge.id]);
  // FR-ODO-05: the procedure's bill of materials leaves the branch stock.
  if (ctx.ent.modules.has('OPS-INV')) await deductMaterials(db, { tenantId: ctx.tenantId, userId: ctx.userId, branchId: ctx.branchId }, p.id, charge.id);
  return charge;
}

export const acceptBody = z.object({
  option_id: z.string().uuid(), signer_name: z.string().min(2).max(120),
  signature: z.string().min(20).max(200_000), device: z.string().max(200).optional(),
});

/** FR-PLAN: one option accepted and signed, at the clinic or by the patient in the app. */
export async function acceptPlan(db: Db, who: { tenantId: string; actorKind: 'user' | 'patient'; actorId: string }, planId: string,
  b: z.infer<typeof acceptBody>, channel: 'clinic' | 'app') {
  const p = await planView(db, planId);
  if (!['draft', 'presented'].includes(p.status)) throw conflict('invalid_transition', 'This plan is not open for acceptance');
  const opt = p.options.find((o: { id: string }) => o.id === b.option_id) as any;
  if (!opt) throw notFound('Option not found');
  if (opt.pending_discounts) throw conflict('discount_pending', 'A discount on this option is waiting for approval');
  await db.query(
    `UPDATE treatment_plans SET status = 'accepted', accepted_option_id = $2, accepted_at = now(), acceptance = $3 WHERE id = $1`,
    [planId, b.option_id, JSON.stringify({ signer_name: b.signer_name, signature: b.signature, device: b.device ?? null, channel, recorded_by: who.actorId })]);
  await db.query(`UPDATE plan_items SET status = 'cancelled' WHERE option_id IN (SELECT id FROM plan_options WHERE plan_id = $1 AND id <> $2)`, [planId, b.option_id]);
  // Accepted items appear on the chart as planned, linked to the plan (FR-ODO-03). Chart entries made from the
  // patient's own acceptance are recorded under the plan's dentist, who planned them.
  const chartCtx = { tenantId: who.tenantId, userId: who.actorKind === 'user' ? who.actorId : p.dentist_id } as ClinicCtx;
  for (const it of opt.items) {
    if (it.tooth && it.status === 'planned') {
      const pr = await procedure(db, it.procedure_id);
      if (pr.chart_condition) await writeChart(db, chartCtx, p.patient_id, { tooth: it.tooth, surfaces: it.surfaces, condition: pr.chart_condition, state: 'planned', procedure_id: pr.id, plan_item_id: it.id });
    }
  }
  await audit(db, { tenantId: who.tenantId, actorKind: who.actorKind, actorId: who.actorId, action: 'plan.accept', entity: 'treatment_plan', entityId: planId,
    after: { option_id: b.option_id, signer_name: b.signer_name, totals: opt.totals, channel } });
  return planView(db, planId);
}

export async function planRoutes(app: FastifyInstance) {
  app.get('/procedures', clinic({}, async (db, ctx) => (await db.query(
    `SELECT pr.id, pr.code, pr.name_ar, pr.name_en, pr.category, pr.chart_condition, pr.per_surface, pr.default_minutes, pl.price
       FROM procedures pr LEFT JOIN price_list pl ON pl.procedure_id = pr.id AND pl.branch_id = $1
      WHERE pr.is_active ORDER BY pr.category, pr.code`, [ctx.branchId])).rows.map((r) => ({ ...r, price: r.price === null ? null : Number(r.price) }))));

  // Branch price list (owner).
  app.put('/procedures/:id/price', clinic({ ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { price } = z.object({ price: z.number().min(0) }).parse(req.body);
    await procedure(db, id);
    const before = (await db.query('SELECT price FROM price_list WHERE branch_id = $1 AND procedure_id = $2', [ctx.branchId, id])).rows[0];
    await db.query(`INSERT INTO price_list (tenant_id, branch_id, procedure_id, price) VALUES ($1,$2,$3,$4)
                    ON CONFLICT (branch_id, procedure_id) DO UPDATE SET price = $4`, [ctx.tenantId, ctx.branchId, id, price]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'price.update', entity: 'procedure', entityId: id, before, after: { price, branch_id: ctx.branchId } });
    return { ok: true };
  }));

  app.get('/patients/:id/plans', clinic({ module: 'TPL-PLAN' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const ids = (await db.query('SELECT id FROM treatment_plans WHERE patient_id = $1 ORDER BY created_at DESC', [id])).rows;
    return Promise.all(ids.map((r) => planView(db, r.id)));
  }));

  app.post('/patients/:id/plans', clinic({ module: 'TPL-PLAN' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = planBody.parse(req.body);
    const planId = (await db.query(
      'INSERT INTO treatment_plans (tenant_id, patient_id, branch_id, dentist_id, title) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [ctx.tenantId, id, ctx.branchId, ctx.userId, b.title])).rows[0].id;
    await writeOptions(db, ctx, planId, ctx.branchId, b.options);
    const view = await planView(db, planId);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'plan.create', entity: 'treatment_plan', entityId: planId, after: b });
    reply.status(201);
    return view;
  }));

  app.put('/plans/:planId', clinic({ module: 'TPL-PLAN' }, async (db, ctx, req) => {
    const { planId } = req.params as { planId: string };
    const before = await planView(db, planId);
    await visiblePatient(db, ctx, before.patient_id);
    if (!['draft', 'presented'].includes(before.status)) throw conflict('plan_locked', 'An accepted plan cannot be edited'); // FR-TPL-04
    const b = planBody.parse(req.body);
    await db.query('DELETE FROM plan_options WHERE plan_id = $1', [planId]);
    await db.query('UPDATE treatment_plans SET title = $2, status = \'draft\' WHERE id = $1', [planId, b.title]);
    await writeOptions(db, ctx, planId, before.branch_id, b.options);
    const after = await planView(db, planId);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'plan.update', entity: 'treatment_plan', entityId: planId, before, after });
    return after;
  }));

  app.post('/plans/:planId/present', clinic({ module: 'TPL-PLAN' }, async (db, ctx, req) => {
    const { planId } = req.params as { planId: string };
    const p = await planView(db, planId);
    await visiblePatient(db, ctx, p.patient_id);
    if (p.status !== 'draft') throw conflict('invalid_transition', 'Only a draft can be presented');
    await db.query(`UPDATE treatment_plans SET status = 'presented' WHERE id = $1`, [planId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'plan.present', entity: 'treatment_plan', entityId: planId });
    // TODO(ENG-BOOK): push the plan to the patient app for acceptance there.
    return planView(db, planId);
  }));

  // FR-TPL-05: a discount above the owner's limit needs a user with Discount approval.
  app.post('/plan-items/:itemId/discount', clinic({ module: 'TPL-DISC' }, async (db, ctx, req) => {
    const { itemId } = req.params as { itemId: string };
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const r = await db.query(
      `UPDATE plan_items SET discount_status = $2, discount_approved_by = $3, discount = CASE WHEN $2 = 'rejected' THEN 0 ELSE discount END
        WHERE id = $1 AND discount_status = 'pending' RETURNING *`, [itemId, approve ? 'approved' : 'rejected', ctx.userId]);
    if (!r.rowCount) throw notFound('No pending discount on this item');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: approve ? 'discount.approve' : 'discount.reject', entity: 'plan_item', entityId: itemId, after: r.rows[0] });
    return r.rows[0];
  }));

  // FR-TPL-04: the patient accepts one option by e-signature; prices lock.
  app.post('/plans/:planId/accept', clinic({ module: 'TPL-PLAN' }, async (db, ctx, req) => {
    const { planId } = req.params as { planId: string };
    const b = acceptBody.parse(req.body);
    const p = await planView(db, planId);
    await visiblePatient(db, ctx, p.patient_id);
    return acceptPlan(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId }, planId, b, 'clinic');
  }));

  app.post('/plan-items/:itemId/complete', clinic({ module: 'CLN-ODO' }, async (db, ctx, req) => {
    const { itemId } = req.params as { itemId: string };
    const it = (await db.query(
      `SELECT i.*, tp.id AS plan_id, tp.status AS plan_status, tp.patient_id, tp.accepted_option_id
         FROM plan_items i JOIN plan_options o ON o.id = i.option_id JOIN treatment_plans tp ON tp.id = o.plan_id
        WHERE i.id = $1 FOR UPDATE OF i`, [itemId])).rows[0];
    if (!it) throw notFound('Plan item not found');
    await visiblePatient(db, ctx, it.patient_id);
    if (it.plan_status !== 'accepted' || it.accepted_option_id !== it.option_id) throw conflict('plan_not_accepted', 'Only items of an accepted option can be completed');
    if (it.status !== 'planned') throw conflict('already_done', 'This item is already done or cancelled');
    await assertSurgicalAck(db, ctx.tenantId, it.patient_id, itemId, ctx.ent.modules); // FR-SUR-03
    await db.query(`UPDATE plan_items SET status = 'done', completed_at = now(), completed_by = $2 WHERE id = $1`, [itemId, ctx.userId]);
    const charge = await completeProcedure(db, ctx, it.patient_id, {
      procedure_id: it.procedure_id, tooth: it.tooth, surfaces: it.surfaces, amount: Number(it.fee) - Number(it.discount), plan_item_id: itemId,
    });
    const left = (await db.query(`SELECT count(*)::int AS n FROM plan_items WHERE option_id = $1 AND status = 'planned'`, [it.option_id])).rows[0].n;
    if (left === 0) await db.query(`UPDATE treatment_plans SET status = 'completed' WHERE id = $1`, [it.plan_id]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'procedure.complete', entity: 'plan_item', entityId: itemId, after: { charge_id: charge.id, amount: charge.amount } });
    return { item_id: itemId, charge, plan_completed: left === 0 };
  }));

  // A procedure done outside any plan (e.g. emergency extraction) — branch price (FR-BIL-01).
  app.post('/patients/:id/procedures', clinic({ module: 'CLN-ODO' }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({ procedure_id: z.string().uuid(), tooth: z.string().optional(), surfaces: z.array(z.string()).default([]) }).parse(req.body);
    if (b.tooth && !isValidFdi(b.tooth)) throw badRequest('invalid_tooth', `${b.tooth} is not an FDI tooth number`);
    const price = await branchPrice(db, ctx.branchId, b.procedure_id);
    const charge = await completeProcedure(db, ctx, id, { procedure_id: b.procedure_id, tooth: b.tooth ?? null, surfaces: b.surfaces, amount: price, plan_item_id: null });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'procedure.complete', entity: 'patient', entityId: id, after: { charge_id: charge.id, procedure_id: b.procedure_id, tooth: b.tooth } });
    reply.status(201);
    return { charge };
  }));
}
