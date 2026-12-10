/**
 * Insurance — FRD 11.2–11.6: payers and their rules, patient policies, eligibility (RCM-ELIG), the
 * insurance share on plans, claims and pre-authorisations checked before sending (RCM-SCRUB), the claim
 * rails (RCM-RAILS), the denial queue and appeals (RCM-DENY) and the insurance coordinator (RCM-AIC).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { blocking, denialRate, estimateShare, type PayerRules } from '../domain/insurance.js';
import { AiUnavailable, aiProvider, logUsage } from '../services/ai.js';
import { patientContext } from '../services/clinical-context.js';
import {
  applyDecision, attachXrays, checkEligibility, loadClaim, primaryPolicy, recordPayment, reprice, rescrub, submitClaim, usedThisYear,
} from '../services/insurance.js';
import { nextNumber } from '../services/numbering.js';
import { enqueue } from '../services/outbox.js';
import { visiblePatient } from '../services/patients.js';
import { RAILS_BY_COUNTRY, type RailSettings } from '../services/rails.js';

const RAILS = 'RCM-RAILS';
const list = z.array(z.string().max(40)).max(100);
const rulesBody = z.object({
  coverage: z.record(z.string(), z.number().min(0).max(100)).optional(),
  copay_pct: z.number().min(0).max(100).optional(),
  annual_limit: z.number().min(0).nullable().optional(),
  xray_required: list.optional(), preauth_required: list.optional(), narrative_required: list.optional(), exclusions: list.optional(),
  preauth_over: z.number().min(0).nullable().optional(),
  frequency: z.array(z.object({ match: z.string().max(40), months: z.number().int().min(1).max(120), max: z.number().int().min(1).max(50) })).max(50).optional(),
  waiting_days: z.record(z.string(), z.number().int().min(0).max(3650)).optional(),
  dev_deny: list.optional(),
});
const payerBody = z.object({
  name: z.string().trim().min(2).max(120), rail: z.enum(['nphies', 'eclaimlink', 'shafafiya', 'uhia', 'tpa', 'manual']),
  payer_code: z.string().max(60).nullable().optional(), rules: rulesBody.default({}), policy_text: z.string().max(100_000).nullable().optional(), is_active: z.boolean().default(true),
});
const policyBody = z.object({
  payer_id: z.string().uuid(), member_no: z.string().trim().min(2).max(60), policy_no: z.string().max(60).nullable().optional(), class: z.string().max(40).nullable().optional(),
  valid_from: z.string().date().nullable().optional(), valid_to: z.string().date().nullable().optional(), is_active: z.boolean().default(true),
});
const n2 = (v: unknown) => (v == null ? null : Number(v));
const mod = (ctx: ClinicCtx, m: string) => ctx.ent.modules.has(m);
const need = (ctx: ClinicCtx, m: string) => { if (!mod(ctx, m)) throw forbidden('module_not_granted', `${m} is not in your package`); };

async function claimOr404(db: Db, ctx: ClinicCtx, id: string) {
  const c = await loadClaim(db, id);
  if (!c) throw notFound('Claim not found');
  await visiblePatient(db, ctx, c.patient_id);
  return c;
}
async function claimView(db: Db, ctx: ClinicCtx, id: string) {
  const c = await claimOr404(db, ctx, id);
  const payments = (await db.query('SELECT amount, reference, paid_at FROM claim_payments WHERE claim_id = $1 ORDER BY created_at', [id])).rows.map((p) => ({ ...p, amount: Number(p.amount) }));
  const { rules: _r, ...rest } = c;
  return { ...rest, payments, age_days: Math.floor((Date.now() - new Date(c.submitted_at ?? c.created_at).getTime()) / 86_400_000), clean: !blocking(c.issues) };
}

export async function insuranceRoutes(app: FastifyInstance) {
  // ── Payers and their rules (owner)
  app.get('/payers', clinic({ module: RAILS }, async (db) => {
    const t = (await db.query('SELECT country FROM tenants WHERE id = app_tenant()')).rows[0];
    const payers = (await db.query(
      `SELECT py.*, (SELECT count(*)::int FROM patient_policies pp WHERE pp.payer_id = py.id AND pp.is_active) AS members FROM payers py ORDER BY py.is_active DESC, py.name`)).rows;
    return { rails: RAILS_BY_COUNTRY[t?.country] ?? RAILS_BY_COUNTRY.OTHER, payers };
  }));
  app.post('/payers', clinic({ module: RAILS, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = payerBody.parse(req.body);
    const row = (await db.query(
      `INSERT INTO payers (tenant_id, name, rail, payer_code, rules, policy_text, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, name) DO NOTHING RETURNING *`,
      [ctx.tenantId, b.name, b.rail, b.payer_code ?? null, JSON.stringify(b.rules), b.policy_text ?? null, b.is_active])).rows[0];
    if (!row) throw conflict('payer_exists', 'A payer with this name exists');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payer.create', entity: 'payer', entityId: row.id, after: { ...b, policy_text: undefined } });
    reply.status(201);
    return row;
  }));
  app.put('/payers/:id', clinic({ module: RAILS, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = payerBody.parse(req.body);
    const before = (await db.query('SELECT name, rail, payer_code, rules, is_active FROM payers WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Payer not found');
    const row = (await db.query(
      'UPDATE payers SET name = $2, rail = $3, payer_code = $4, rules = $5, policy_text = $6, is_active = $7 WHERE id = $1 RETURNING *',
      [id, b.name, b.rail, b.payer_code ?? null, JSON.stringify(b.rules), b.policy_text ?? null, b.is_active])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'payer.update', entity: 'payer', entityId: id, before, after: { ...b, policy_text: undefined } });
    return row;
  }));

  // ── The clinic's own connection to each rail (owner; secrets never come back)
  app.get('/settings/rails', clinic({ module: RAILS, ownerOnly: true }, async (db, ctx) => {
    const t = (await db.query('SELECT country, rails FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const rails = (t.rails ?? {}) as Record<string, RailSettings>;
    return {
      available: RAILS_BY_COUNTRY[t.country] ?? RAILS_BY_COUNTRY.OTHER,
      rails: Object.fromEntries(Object.entries(rails).map(([k, v]) => [k, { ...v, token: v.token ? '••••' : '', password: v.password ? '••••' : '' }])),
    };
  }));
  app.put('/settings/rails', clinic({ module: RAILS, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.record(z.enum(['nphies', 'eclaimlink', 'shafafiya']), z.object({
      endpoint: z.string().url().optional().or(z.literal('')), token: z.string().max(4000).optional(), login: z.string().max(200).optional(),
      password: z.string().max(400).optional(), license: z.string().max(60).optional(), sender_id: z.string().max(60).optional(),
    })).parse(req.body);
    const old = ((await db.query('SELECT rails FROM tenants WHERE id = $1 FOR UPDATE', [ctx.tenantId])).rows[0].rails ?? {}) as Record<string, RailSettings>;
    const keep = (v: string | undefined, prev: string | undefined) => (v === undefined || v === '••••' ? prev : v || undefined);
    const next = { ...old };
    for (const [k, v] of Object.entries(b)) next[k] = { ...old[k], ...v, endpoint: v.endpoint || undefined, token: keep(v.token, old[k]?.token), password: keep(v.password, old[k]?.password) };
    await db.query('UPDATE tenants SET rails = $2 WHERE id = $1', [ctx.tenantId, JSON.stringify(next)]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.rails', entity: 'tenant', entityId: ctx.tenantId, after: { rails: Object.keys(next) } });
    return { ok: true };
  }));

  // ── Patient policies
  app.get('/patients/:id/policies', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const rows = (await db.query(
      `SELECT pp.*, py.name AS payer_name, py.rail FROM patient_policies pp JOIN payers py ON py.id = pp.payer_id WHERE pp.patient_id = $1 ORDER BY pp.is_active DESC, pp.created_at`, [id])).rows;
    return Promise.all(rows.map(async (r) => ({ ...r, used: await usedThisYear(db, r.id) })));
  }));
  app.post('/patients/:id/policies', clinic({ module: RAILS }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = policyBody.parse(req.body);
    if (!(await db.query('SELECT 1 FROM payers WHERE id = $1 AND is_active', [b.payer_id])).rowCount) throw badRequest('invalid_payer', 'Choose an active payer');
    const row = (await db.query(
      `INSERT INTO patient_policies (tenant_id, patient_id, payer_id, member_no, policy_no, class, valid_from, valid_to, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [ctx.tenantId, id, b.payer_id, b.member_no, b.policy_no ?? null, b.class ?? null, b.valid_from ?? null, b.valid_to ?? null, b.is_active])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'policy.create', entity: 'patient_policy', entityId: row.id, after: b });
    reply.status(201);
    return row;
  }));
  app.put('/policies/:pid', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { pid } = req.params as { pid: string };
    const p = (await db.query('SELECT * FROM patient_policies WHERE id = $1', [pid])).rows[0];
    if (!p) throw notFound('Policy not found');
    await visiblePatient(db, ctx, p.patient_id);
    const b = policyBody.parse(req.body);
    const row = (await db.query(
      `UPDATE patient_policies SET payer_id = $2, member_no = $3, policy_no = $4, class = $5, valid_from = $6, valid_to = $7, is_active = $8, eligibility = NULL, checked_at = NULL
        WHERE id = $1 RETURNING *`, [pid, b.payer_id, b.member_no, b.policy_no ?? null, b.class ?? null, b.valid_from ?? null, b.valid_to ?? null, b.is_active])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'policy.update', entity: 'patient_policy', entityId: pid, before: p, after: b });
    return row;
  }));

  // FR-ELG-01: check now (the worker also checks before each visit).
  app.post('/policies/:pid/eligibility', clinic({ module: 'RCM-ELIG' }, async (db, ctx, req) => {
    const { pid } = req.params as { pid: string };
    const { appointment_id } = z.object({ appointment_id: z.string().uuid().optional() }).parse(req.body ?? {});
    const p = (await db.query('SELECT patient_id FROM patient_policies WHERE id = $1', [pid])).rows[0];
    if (!p) throw notFound('Policy not found');
    await visiblePatient(db, ctx, p.patient_id);
    return checkEligibility(db, ctx.tenantId, pid, { appointmentId: appointment_id, userId: ctx.userId });
  }));

  // FR-AIC-01: questions about the patient's policy, answered from the policy document.
  app.post('/policies/:pid/ask', clinic({ module: 'RCM-AIC' }, async (db, ctx, req) => {
    const { pid } = req.params as { pid: string };
    const b = z.object({ question: z.string().trim().min(3).max(500), locale: z.enum(['ar', 'en']).default('ar') }).parse(req.body);
    const p = (await db.query(
      `SELECT pp.patient_id, pp.class, pp.valid_from, pp.valid_to, py.name, py.rules, py.policy_text FROM patient_policies pp JOIN payers py ON py.id = pp.payer_id WHERE pp.id = $1`, [pid])).rows[0];
    if (!p) throw notFound('Policy not found');
    await visiblePatient(db, ctx, p.patient_id);
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable();
    const used = await usedThisYear(db, pid);
    const context = `<payer>${p.name}${p.class ? `, class ${p.class}` : ''}; valid ${p.valid_from ?? '?'} to ${p.valid_to ?? '?'}; used this year: ${used}</payer>\n<rules>\n${JSON.stringify(p.rules)}\n</rules>\n<policy_document>\n${p.policy_text ?? '(no policy document saved)'}\n</policy_document>`;
    const r = await ai.insuranceText({ task: 'question', context, question: b.question, locale: b.locale });
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'insurance_question', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: pid });
    return { answer: r.text, sources: r.sources };
  }));

  // ── FR-ELG-02, FR-TPL-03, FR-AIC-02: insurance and patient share of each plan option
  app.get('/plans/:planId/insurance', clinic({ module: 'RCM-ELIG' }, async (db, ctx, req) => {
    const { planId } = req.params as { planId: string };
    const plan = (await db.query('SELECT patient_id FROM treatment_plans WHERE id = $1', [planId])).rows[0];
    if (!plan) throw notFound('Plan not found');
    await visiblePatient(db, ctx, plan.patient_id);
    return planEstimate(db, planId, plan.patient_id);
  }));
  app.post('/plans/:planId/insurance/send', clinic({ module: 'RCM-ELIG' }, async (db, ctx, req) => {
    const { planId } = req.params as { planId: string };
    const { channel } = z.object({ channel: z.enum(['whatsapp', 'sms']).default('whatsapp') }).parse(req.body ?? {});
    const plan = (await db.query('SELECT tp.patient_id, tp.title FROM treatment_plans tp WHERE tp.id = $1', [planId])).rows[0];
    if (!plan) throw notFound('Plan not found');
    const p = await visiblePatient(db, ctx, plan.patient_id);
    if (!p.mobile) throw badRequest('no_mobile', 'The patient has no mobile number');
    const est = await planEstimate(db, planId, plan.patient_id);
    if (!est.policy) throw badRequest('no_policy', 'The patient has no active insurance policy');
    const t = (await db.query('SELECT name, currency FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
    const lines = est.options.map((o) => `${o.label}: ${o.patient} ${t.currency}`).join(' · ');
    await enqueue(db, { tenantId: ctx.tenantId, channel, template: 'insurance_estimate', recipient: p.mobile, patientId: p.id,
      payload: { locale: p.locale, name: p.first_name, clinic: t.name, payer: est.policy.payer_name, plan: plan.title, lines } });
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'plan.insurance_sent', entity: 'treatment_plan', entityId: planId, after: { lines } });
    return { ok: true };
  }));

  // ── Claims and pre-authorisations
  app.get('/patients/:id/claimable', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(
      `SELECT c.id, c.description, c.tooth, c.amount, c.posted_at, pr.code, pr.name_ar, pr.name_en FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id
        WHERE c.patient_id = $1 AND NOT EXISTS (SELECT 1 FROM claim_items ci JOIN claims cl ON cl.id = ci.claim_id WHERE ci.charge_id = c.id AND cl.status <> 'closed')
        ORDER BY c.posted_at DESC`, [id])).rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  }));

  app.post('/patients/:id/claims', clinic({ module: RAILS }, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const b = z.object({
      kind: z.enum(['claim', 'preauth']).default('claim'), policy_id: z.string().uuid().optional(),
      charge_ids: z.array(z.string().uuid()).max(50).optional(), plan_item_ids: z.array(z.string().uuid()).max(50).optional(),
    }).parse(req.body ?? {});
    const policy = b.policy_id
      ? (await db.query('SELECT pp.*, py.rail FROM patient_policies pp JOIN payers py ON py.id = pp.payer_id WHERE pp.id = $1 AND pp.patient_id = $2', [b.policy_id, id])).rows[0]
      : await primaryPolicy(db, id);
    if (!policy) throw badRequest('no_policy', 'The patient has no active insurance policy');
    let lines: { charge_id: string | null; plan_item_id: string | null; procedure_id: string | null; code: string; category: string; description: string; tooth: string | null; service_date: string; amount: number; dentist: string | null }[];
    if (b.kind === 'preauth') {
      if (!b.plan_item_ids?.length) throw badRequest('nothing_to_claim', 'Choose the planned procedures');
      lines = (await db.query(
        `SELECT NULL AS charge_id, pi.id AS plan_item_id, pr.id AS procedure_id, pr.code, pr.category, pr.name_en AS description, pi.tooth, current_date::text AS service_date,
                (pi.fee - pi.discount) AS amount, tp.dentist_id AS dentist
           FROM plan_items pi JOIN plan_options po ON po.id = pi.option_id JOIN treatment_plans tp ON tp.id = po.plan_id JOIN procedures pr ON pr.id = pi.procedure_id
          WHERE pi.id = ANY($1::uuid[]) AND tp.patient_id = $2`, [b.plan_item_ids, id])).rows;
    } else {
      lines = (await db.query(
        `SELECT c.id AS charge_id, c.plan_item_id, pr.id AS procedure_id, coalesce(pr.code, 'GEN') AS code, coalesce(pr.category, 'checkup') AS category, c.description, c.tooth,
                c.posted_at::date::text AS service_date, c.amount, coalesce(tp.dentist_id, c.posted_by) AS dentist
           FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id LEFT JOIN plan_items pi ON pi.id = c.plan_item_id
           LEFT JOIN plan_options po ON po.id = pi.option_id LEFT JOIN treatment_plans tp ON tp.id = po.plan_id
          WHERE c.patient_id = $1 AND ($2::uuid[] IS NULL OR c.id = ANY($2::uuid[]))
            AND NOT EXISTS (SELECT 1 FROM claim_items ci JOIN claims cl ON cl.id = ci.claim_id WHERE ci.charge_id = c.id AND cl.status <> 'closed')
          ORDER BY c.posted_at`, [id, b.charge_ids ?? null])).rows;
    }
    if (!lines.length) throw badRequest('nothing_to_claim', 'Nothing to claim');
    const number = await nextNumber(db, ctx.tenantId, b.kind);
    const claim = (await db.query(
      `INSERT INTO claims (tenant_id, number, patient_id, policy_id, payer_id, branch_id, dentist_id, kind, total, claimed, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,0,$9) RETURNING id`,
      [ctx.tenantId, number, id, policy.id, policy.payer_id, ctx.branchId, lines[0].dentist, b.kind, ctx.userId])).rows[0];
    for (const l of lines) {
      await db.query(
        `INSERT INTO claim_items (tenant_id, claim_id, charge_id, plan_item_id, procedure_id, code, category, description, tooth, service_date, amount, claimed)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0)`,
        [ctx.tenantId, claim.id, l.charge_id, l.plan_item_id, l.procedure_id, l.code, l.category, l.description, l.tooth, l.service_date, Number(l.amount)]);
    }
    await reprice(db, claim.id);
    await attachXrays(db, claim.id);
    await rescrub(db, claim.id);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: `${b.kind}.create`, entity: 'claim', entityId: claim.id, after: { number, lines: lines.length } });
    reply.status(201);
    return claimView(db, ctx, claim.id);
  }));

  app.get('/claims', clinic({ module: RAILS }, async (db, ctx, req) => {
    const q = z.object({ status: z.string().max(40).optional(), patient_id: z.string().uuid().optional() }).parse(req.query);
    const statuses = q.status?.split(',') ?? null;
    const rows = (await db.query(
      `SELECT c.id, c.number, c.kind, c.status, c.total, c.claimed, c.approved, c.paid, c.issues, c.denial_code, c.denial_reason, c.appeal_status,
              c.created_at, c.submitted_at, c.decided_at, py.name AS payer_name, py.rail, p.id AS patient_id, p.first_name, p.last_name, u.name AS dentist_name
         FROM claims c JOIN payers py ON py.id = c.payer_id JOIN patients p ON p.id = c.patient_id LEFT JOIN users u ON u.id = c.dentist_id
        WHERE ($1::text[] IS NULL OR c.status = ANY($1)) AND ($2::uuid IS NULL OR c.patient_id = $2) AND ($3 OR c.branch_id = ANY($4::uuid[]))
        ORDER BY c.created_at DESC LIMIT 300`, [statuses, q.patient_id ?? null, ctx.isOwner, ctx.visibleBranchIds])).rows;
    return rows.map((r) => ({ ...r, total: Number(r.total), claimed: Number(r.claimed), approved: n2(r.approved), paid: Number(r.paid), clean: !blocking(r.issues) }));
  }));

  app.get('/claims/:cid', clinic({ module: RAILS }, async (db, ctx, req) => claimView(db, ctx, (req.params as { cid: string }).cid)));

  const draftOnly = async (db: Db, ctx: ClinicCtx, cid: string) => {
    const c = await claimOr404(db, ctx, cid);
    if (c.status !== 'draft') throw conflict('claim_sent', 'This claim was already sent');
    return c;
  };

  app.put('/claims/:cid', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    await draftOnly(db, ctx, cid);
    const b = z.object({ preauth_ref: z.string().max(80).nullable().optional() }).parse(req.body);
    if (b.preauth_ref !== undefined) await db.query('UPDATE claims SET preauth_ref = $2 WHERE id = $1', [cid, b.preauth_ref || null]);
    await rescrub(db, cid);
    return claimView(db, ctx, cid);
  }));

  app.put('/claims/:cid/items/:itemId', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid, itemId } = req.params as { cid: string; itemId: string };
    const c = await draftOnly(db, ctx, cid);
    const b = z.object({ tooth: z.string().regex(/^\d{2}$/).nullable().optional(), image_ids: z.array(z.string().uuid()).max(6).optional() }).parse(req.body);
    if (b.image_ids?.length) {
      const ok = (await db.query('SELECT count(*)::int AS n FROM images WHERE id = ANY($1::uuid[]) AND patient_id = $2 AND deleted_at IS NULL', [b.image_ids, c.patient_id])).rows[0].n;
      if (ok !== b.image_ids.length) throw badRequest('invalid_image', 'Attach this patient\'s images only');
    }
    const r = await db.query(
      `UPDATE claim_items SET tooth = CASE WHEN $3 THEN $4 ELSE tooth END, image_ids = coalesce($5::uuid[], image_ids) WHERE id = $1 AND claim_id = $2`,
      [itemId, cid, b.tooth !== undefined, b.tooth ?? null, b.image_ids ?? null]);
    if (!r.rowCount) throw notFound('Item not found');
    await rescrub(db, cid);
    return claimView(db, ctx, cid);
  }));

  app.delete('/claims/:cid/items/:itemId', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid, itemId } = req.params as { cid: string; itemId: string };
    const c = await draftOnly(db, ctx, cid);
    if (c.items.length === 1) throw badRequest('last_item', 'A claim needs at least one procedure; discard the claim instead');
    await db.query('DELETE FROM claim_items WHERE id = $1 AND claim_id = $2', [itemId, cid]);
    await reprice(db, cid);
    await rescrub(db, cid);
    return claimView(db, ctx, cid);
  }));

  app.delete('/claims/:cid', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    await draftOnly(db, ctx, cid);
    await db.query('DELETE FROM claims WHERE id = $1', [cid]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.discard', entity: 'claim', entityId: cid });
    return { ok: true };
  }));

  // FR-CLM-02: the narrative drafted from the record; the dentist edits and approves it.
  app.post('/claims/:cid/narrative', clinic({ module: 'RCM-SCRUB' }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await draftOnly(db, ctx, cid);
    const { locale } = z.object({ locale: z.enum(['ar', 'en']).default('en') }).parse(req.body ?? {});
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable();
    const context = `<record>\n${await patientContext(db, c.patient_id)}\n</record>\n<claim>\n${c.items.map((i) => `Procedure: ${i.code} ${i.description}${i.tooth ? ` tooth ${i.tooth}` : ''} on ${String(i.service_date).slice(0, 10)}; radiographs attached: ${i.images.length}`).join('\n')}\n</claim>`;
    const r = await ai.insuranceText({ task: 'narrative', context, locale });
    await db.query(`UPDATE claims SET narrative = $2, narrative_status = 'draft' WHERE id = $1`, [cid, r.text.slice(0, 8000)]);
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'claim_narrative', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: cid });
    await rescrub(db, cid);
    return claimView(db, ctx, cid);
  }));
  app.put('/claims/:cid/narrative', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    await draftOnly(db, ctx, cid);
    const b = z.object({ text: z.string().trim().min(10).max(8000), approve: z.boolean().default(true) }).parse(req.body);
    await db.query('UPDATE claims SET narrative = $2, narrative_status = $3 WHERE id = $1', [cid, b.text, b.approve ? 'approved' : 'draft']);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.narrative', entity: 'claim', entityId: cid, after: { approved: b.approve } });
    await rescrub(db, cid);
    return claimView(db, ctx, cid);
  }));

  // FR-CLM-01: a claim with blocking issues is not sent (when the clinic has the scrubber).
  app.post('/claims/:cid/submit', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    await draftOnly(db, ctx, cid);
    const issues = await rescrub(db, cid);
    if (mod(ctx, 'RCM-SCRUB') && blocking(issues)) throw conflict('claim_not_clean', 'Fix the issues before sending', { issues });
    const r = await submitClaim(db, ctx.tenantId, cid);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.submit', entity: 'claim', entityId: cid, after: r });
    return claimView(db, ctx, cid);
  }));

  // The payer's answer entered by hand (rails without an API, or a paper remittance).
  app.post('/claims/:cid/decision', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await claimOr404(db, ctx, cid);
    if (!['submitted', 'appealed', 'approved', 'partial', 'rejected'].includes(c.status)) throw conflict('claim_not_sent', 'Send the claim first');
    const b = z.object({
      items: z.array(z.object({ id: z.string().uuid(), approved: z.number().min(0), denial_code: z.string().max(40).nullable().optional() })).min(1),
      denial_reason: z.string().max(500).nullable().optional(), preauth_ref: z.string().max(80).optional(),
    }).parse(req.body);
    for (const x of b.items) {
      const it = c.items.find((i) => i.id === x.id);
      if (!it) throw badRequest('invalid_item', 'Unknown claim item');
      if (x.approved > it.claimed + 0.001) throw badRequest('approved_too_high', 'Approved is more than was claimed');
    }
    const ok = b.items.filter((x) => x.approved > 0).length;
    const full = b.items.every((x) => x.approved >= (c.items.find((i) => i.id === x.id)!.claimed - 0.001));
    await applyDecision(db, ctx.tenantId, cid, {
      status: ok === 0 ? 'rejected' : full ? 'approved' : 'partial',
      items: b.items.map((x) => ({ id: x.id, approved: x.approved, denial_code: x.approved > 0 && x.approved >= c.items.find((i) => i.id === x.id)!.claimed - 0.001 ? null : (x.denial_code ?? 'DENIED') })),
      denial_code: b.items.find((x) => x.denial_code)?.denial_code ?? null, denial_reason: b.denial_reason ?? null,
    }, ctx.userId);
    if (c.kind === 'preauth' && b.preauth_ref) await db.query('UPDATE claims SET preauth_ref = $2 WHERE id = $1', [cid, b.preauth_ref]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.decision', entity: 'claim', entityId: cid, after: b });
    return claimView(db, ctx, cid);
  }));

  // FR-RAIL-01: payment reconciliation entered by hand.
  app.post('/claims/:cid/payments', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await claimOr404(db, ctx, cid);
    if (!['approved', 'partial', 'paid'].includes(c.status)) throw conflict('claim_not_approved', 'Record payments on approved claims');
    const b = z.object({ amount: z.number().positive(), reference: z.string().max(80).optional() }).parse(req.body);
    if (c.paid + b.amount > (c.approved ?? 0) + 0.001) throw badRequest('payment_too_high', 'More than the payer approved');
    await recordPayment(db, ctx.tenantId, cid, b.amount, b.reference ?? null, ctx.userId);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.payment', entity: 'claim', entityId: cid, after: b });
    return claimView(db, ctx, cid);
  }));

  app.post('/claims/:cid/close', clinic({ module: RAILS }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await claimOr404(db, ctx, cid);
    if (!['rejected', 'partial', 'approved', 'paid'].includes(c.status)) throw conflict('claim_open', 'This claim is still with the payer');
    await db.query(`UPDATE claims SET status = 'closed' WHERE id = $1`, [cid]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.close', entity: 'claim', entityId: cid });
    return claimView(db, ctx, cid);
  }));

  // ── FR-DEN-01..03: denials, appeals, report
  app.get('/denials', clinic({ module: 'RCM-DENY' }, async (db, ctx) => {
    const rows = (await db.query(
      `SELECT c.id, c.number, c.status, c.claimed, c.approved, c.denial_code, c.denial_reason, c.appeal_status, c.decided_at, c.submitted_at,
              py.name AS payer_name, p.id AS patient_id, p.first_name, p.last_name, u.name AS dentist_name
         FROM claims c JOIN payers py ON py.id = c.payer_id JOIN patients p ON p.id = c.patient_id LEFT JOIN users u ON u.id = c.dentist_id
        WHERE c.kind = 'claim' AND (c.status IN ('rejected', 'partial') OR (c.status = 'appealed'))
          AND ($1 OR c.branch_id = ANY($2::uuid[]))
        ORDER BY c.decided_at`, [ctx.isOwner, ctx.visibleBranchIds])).rows;
    return rows.map((r) => ({
      ...r, claimed: Number(r.claimed), approved: n2(r.approved), denied: Number(r.claimed) - Number(r.approved ?? 0),
      age_days: Math.floor((Date.now() - new Date(r.decided_at ?? r.submitted_at).getTime()) / 86_400_000),
    }));
  }));

  app.post('/claims/:cid/appeal/draft', clinic({ module: 'RCM-DENY' }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await claimOr404(db, ctx, cid);
    if (!['rejected', 'partial'].includes(c.status)) throw conflict('not_denied', 'Only denied claims are appealed');
    const { locale } = z.object({ locale: z.enum(['ar', 'en']).default('en') }).parse(req.body ?? {});
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable();
    const payer = (await db.query('SELECT policy_text FROM payers WHERE id = $1', [c.payer_id])).rows[0];
    const context = `<record>\n${await patientContext(db, c.patient_id)}\n</record>\n<claim>\nClaim ${c.number} to ${c.payer_name}, member ${c.member_no}\n${c.items.map((i) => `Procedure: ${i.code} ${i.description}${i.tooth ? ` tooth ${i.tooth}` : ''} on ${String(i.service_date).slice(0, 10)}, claimed ${i.claimed}, approved ${i.approved ?? 0}${i.denial_code ? `, denied ${i.denial_code}` : ''}; radiographs: ${i.images.length}`).join('\n')}\nDenial: ${c.denial_code ?? ''} ${c.denial_reason ?? ''}\n${c.narrative ? `Narrative sent: ${c.narrative}` : ''}\n</claim>\n<policy_document>\n${(payer?.policy_text ?? '').slice(0, 40_000)}\n</policy_document>`;
    const r = await ai.insuranceText({ task: 'appeal', context, locale });
    await db.query(`UPDATE claims SET appeal_letter = $2, appeal_status = 'draft' WHERE id = $1`, [cid, r.text.slice(0, 10_000)]);
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'claim_appeal', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: cid });
    // The suggested fix, from the denial reason (FR-DEN-02).
    return { ...(await claimView(db, ctx, cid)), suggestion: suggestFix(c.denial_code) };
  }));

  app.post('/claims/:cid/appeal', clinic({ module: 'RCM-DENY' }, async (db, ctx, req) => {
    const { cid } = req.params as { cid: string };
    const c = await claimOr404(db, ctx, cid);
    if (!['rejected', 'partial'].includes(c.status)) throw conflict('not_denied', 'Only denied claims are appealed');
    const b = z.object({ letter: z.string().trim().min(20).max(10_000) }).parse(req.body);
    // The user edits and submits it (FR-DEN-02); the claim goes back to the payer for review.
    await db.query(`UPDATE claims SET appeal_letter = $2, appeal_status = 'submitted', status = 'appealed' WHERE id = $1`, [cid, b.letter]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'claim.appeal', entity: 'claim', entityId: cid });
    return claimView(db, ctx, cid);
  }));

  app.get('/reports/denials', clinic({ module: 'RCM-DENY' }, async (db, ctx, req) => {
    const q = z.object({ by: z.enum(['payer', 'reason', 'dentist']).default('payer'), months: z.coerce.number().int().min(1).max(24).default(6) }).parse(req.query);
    const key = q.by === 'payer' ? 'py.name' : q.by === 'dentist' ? "coalesce(u.name, '—')" : "coalesce(ci.denial_code, c.denial_code, '—')";
    const rows = (await db.query(
      `SELECT ${key} AS key, count(DISTINCT c.id)::int AS claims,
              count(DISTINCT c.id) FILTER (WHERE ci.denial_code IS NOT NULL)::int AS denied,
              coalesce(sum(ci.claimed), 0)::float AS amount, coalesce(sum(ci.claimed - coalesce(ci.approved, 0)) FILTER (WHERE ci.denial_code IS NOT NULL), 0)::float AS denied_amount
         FROM claims c JOIN claim_items ci ON ci.claim_id = c.id JOIN payers py ON py.id = c.payer_id LEFT JOIN users u ON u.id = c.dentist_id
        WHERE c.kind = 'claim' AND c.decided_at IS NOT NULL AND c.decided_at >= now() - make_interval(months => $1) AND ($2 OR c.branch_id = ANY($3::uuid[]))
          ${q.by === 'reason' ? 'AND ci.denial_code IS NOT NULL' : ''}
        GROUP BY 1`, [q.months, ctx.isOwner, ctx.visibleBranchIds])).rows;
    const totals = (await db.query(
      `SELECT count(*)::int AS claims, count(*) FILTER (WHERE status IN ('rejected', 'partial') OR appeal_status IS NOT NULL)::int AS denied
         FROM claims WHERE kind = 'claim' AND decided_at >= now() - make_interval(months => $1)`, [q.months])).rows[0];
    return { by: q.by, rows: denialRate(rows), totals: { ...totals, rate: totals.claims ? Math.round((totals.denied / totals.claims) * 1000) / 10 : 0 } };
  }));

  // The insurance summary for the revenue page: what payers owe, by age.
  app.get('/insurance/summary', clinic({ module: RAILS }, async (db, ctx) => {
    const r = (await db.query(
      `SELECT coalesce(sum(coalesce(approved, claimed) - paid) FILTER (WHERE status IN ('submitted', 'approved', 'partial', 'appealed') AND kind = 'claim'), 0)::float AS receivable,
              count(*) FILTER (WHERE status = 'draft')::int AS drafts,
              count(*) FILTER (WHERE status = 'submitted')::int AS waiting,
              count(*) FILTER (WHERE status IN ('rejected', 'partial'))::int AS denied
         FROM claims WHERE ($1 OR branch_id = ANY($2::uuid[]))`, [ctx.isOwner, ctx.visibleBranchIds])).rows[0];
    return r;
  }));
}

/** FR-DEN-02: the usual fix for each denial reason. */
export function suggestFix(code: string | null) {
  switch (code) {
    case 'MEDICAL_NECESSITY': return 'attach_evidence';
    case 'NO_PREAUTH': return 'get_preauth';
    case 'NOT_COVERED': return 'bill_patient';
    case 'INACTIVE': return 'update_policy';
    case 'MISSING_XRAY': return 'attach_xray';
    default: return 'review';
  }
}

/** The plan's options split into insurance and patient shares, from the primary policy (FR-ELG-02, FR-AIC-02). */
export async function planEstimate(db: Db, planId: string, patientId: string) {
  const policy = await primaryPolicy(db, patientId);
  const opts = (await db.query(
    `SELECT po.id, po.label, po.position, pi.id AS item_id, pi.tooth, pi.status, (pi.fee - pi.discount)::float AS amount, pr.code, pr.category, pr.name_ar, pr.name_en
       FROM plan_options po JOIN plan_items pi ON pi.option_id = po.id JOIN procedures pr ON pr.id = pi.procedure_id
      WHERE po.plan_id = $1 AND pi.status <> 'cancelled' ORDER BY po.position, pi.phase, pi.id`, [planId])).rows;
  const used = policy ? await usedThisYear(db, policy.id) : 0;
  const rules: PayerRules = policy?.rules ?? {};
  const byOption = new Map<string, typeof opts>();
  for (const o of opts) byOption.set(o.id, [...(byOption.get(o.id) ?? []), o]);
  return {
    policy: policy ? { id: policy.id, payer_name: policy.payer_name, member_no: policy.member_no, eligibility: policy.eligibility, checked_at: policy.checked_at, used, annual_limit: rules.annual_limit ?? null } : null,
    options: [...byOption.values()].map((items) => {
      const e = policy ? estimateShare(items.map((i) => ({ code: i.code, category: i.category, amount: i.amount })), rules, { used, policy: { valid_from: policy.valid_from } })
        : { lines: items.map((i) => ({ insurance: 0, patient: i.amount, covered_pct: 0, reason: null })), insurance: 0, patient: Math.round(items.reduce((s, i) => s + i.amount, 0) * 100) / 100, limit_left: null };
      return {
        id: items[0].id, label: items[0].label, insurance: e.insurance, patient: e.patient, limit_left: e.limit_left,
        items: items.map((i, n) => ({ id: i.item_id, tooth: i.tooth, name_ar: i.name_ar, name_en: i.name_en, amount: i.amount, insurance: e.lines[n].insurance, patient: e.lines[n].patient, covered_pct: e.lines[n].covered_pct, reason: e.lines[n].reason })),
      };
    }),
  };
}
