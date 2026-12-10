/**
 * Prediction models in the patient file (FRD §9) and their management in the admin console (FR-PRD-06).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, platform, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { MODELS } from '../domain/predictions.js';
import { AiUnavailable, aiProvider, logUsage } from '../services/ai.js';
import { storage } from '../lib/storage.js';
import { visiblePatient } from '../services/patients.js';
import { listPredictions, PREDICTION_MODULES, refreshPredictions } from '../services/predictions.js';

/** The prediction models this user can see: the clinic subscribes to them and the role grants them. */
function modelsFor(ctx: ClinicCtx) {
  const mine = new Set(PREDICTION_MODULES.filter((m) => ctx.modules.has(m)));
  if (!mine.size) {
    const subscribed = PREDICTION_MODULES.some((m) => ctx.ent.modules.has(m));
    throw forbidden(subscribed ? 'module_not_granted' : 'module_not_subscribed', 'No prediction model is available', { modules: PREDICTION_MODULES });
  }
  return mine;
}

const riskBody = z.object({
  sugar: z.enum(['low', 'moderate', 'high']).nullable(),
  fluoride: z.enum(['none', 'toothpaste', 'toothpaste_plus']).nullable(),
  smoking: z.enum(['never', 'former', 'current']).nullable(),
  cigarettes_per_day: z.number().int().min(0).max(100).nullable(),
  height_cm: z.number().min(50).max(250).nullable(),
  weight_kg: z.number().min(10).max(350).nullable(),
}).partial();

async function loadPrediction(db: Db, ctx: ClinicCtx, id: string) {
  const p = (await db.query('SELECT * FROM predictions WHERE id = $1', [id])).rows[0];
  if (!p) throw notFound('Score not found');
  await visiblePatient(db, ctx, p.patient_id);
  if (!ctx.modules.has(p.model)) throw forbidden('module_not_granted', 'Your role does not include this model', { modules: [p.model] });
  return p;
}

export async function predictionRoutes(app: FastifyInstance) {
  app.get('/patients/:id/predictions', clinic({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const models = modelsFor(ctx);
    await visiblePatient(db, ctx, id);
    await refreshPredictions(db, ctx.tenantId, id, models);
    const factors = (await db.query('SELECT sugar, fluoride, smoking, cigarettes_per_day, height_cm::float, weight_kg::float, updated_at FROM patient_risk_factors WHERE patient_id = $1', [id])).rows[0] ?? null;
    return { ...(await listPredictions(db, id, ctx.userId, models)), factors };
  }));

  app.put('/patients/:id/risk-factors', clinic({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const models = modelsFor(ctx);
    await visiblePatient(db, ctx, id);
    const b = riskBody.parse(req.body);
    const cols = Object.keys(b) as (keyof typeof b)[];
    if (!cols.length) throw badRequest('nothing_to_change', 'Send at least one field');
    await db.query(
      `INSERT INTO patient_risk_factors (tenant_id, patient_id, ${cols.join(', ')}, updated_by)
       VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')}, $${cols.length + 3})
       ON CONFLICT (patient_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.tenantId, id, ...cols.map((c) => b[c]), ctx.userId]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'risk_factors.update', entity: 'patient', entityId: id, after: b });
    await refreshPredictions(db, ctx.tenantId, id, models);
    return listPredictions(db, id, ctx.userId, models);
  }));

  // FR-PRD-03: agree or disagree, with a reason when disagreeing; one answer per dentist per score.
  app.post('/predictions/:id/feedback', clinic({}, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const p = await loadPrediction(db, ctx, id);
    const b = z.object({ agree: z.boolean(), reason: z.string().trim().max(1000).optional() }).parse(req.body);
    if (!b.agree && (!b.reason || b.reason.length < 3)) throw badRequest('disagree_reason_required', 'Say why you disagree');
    if (p.status !== 'scored') throw conflict('nothing_to_judge', 'There is no score to agree or disagree with');
    await db.query(
      `INSERT INTO prediction_feedback (tenant_id, prediction_id, user_id, agree, reason) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (prediction_id, user_id) DO UPDATE SET agree = EXCLUDED.agree, reason = EXCLUDED.reason, created_at = now()`,
      [ctx.tenantId, id, ctx.userId, b.agree, b.reason ?? null]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'prediction.feedback', entity: 'prediction', entityId: id, after: b });
    return { ok: true };
  }));

  // FR-SUR-03: the dentist acknowledges a high-risk surgical alert before the procedure can be marked done.
  app.post('/predictions/:id/acknowledge', clinic({ module: 'PRD-SURG' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const p = await loadPrediction(db, ctx, id);
    const b = z.object({ note: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
    if (p.model !== 'PRD-SURG' || !p.result?.requires_ack) throw conflict('nothing_to_acknowledge', 'This score has no alert to acknowledge');
    if (p.superseded_at) throw conflict('score_changed', 'The score was recomputed; look at the new one');
    const r = await db.query(
      `UPDATE predictions SET acknowledged_by = $2, acknowledged_at = now(), ack_note = $3 WHERE id = $1 AND acknowledged_at IS NULL RETURNING id`,
      [id, ctx.userId, b.note ?? null]);
    if (!r.rowCount) throw conflict('already_acknowledged', 'Already acknowledged');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'surgical_alert.acknowledge', entity: 'prediction', entityId: id, after: { note: b.note, level: p.level, result: p.result } });
    return { ok: true };
  }));

  // FR-SUR-01: AI proposes the nerve proximity of a lower third molar on a CBCT; the dentist decides.
  app.post('/images/:id/nerve', clinic({ module: 'PRD-SURG' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const { tooth } = z.object({ tooth: z.enum(['38', '48']) }).parse(req.body);
    const img = (await db.query(`SELECT id, patient_id, kind, width, height, preview_key FROM images WHERE id = $1 AND deleted_at IS NULL`, [id])).rows[0];
    if (!img) throw notFound('Image not found');
    await visiblePatient(db, ctx, img.patient_id);
    if (img.kind !== 'cbct') throw badRequest('not_cbct', 'Nerve proximity is read on a CBCT');
    const ai = aiProvider();
    if (!ai) throw new AiUnavailable('AI is not configured');
    if (!img.preview_key) throw conflict('image_not_ready', 'The image has no preview yet');
    const body = await storage.get(img.preview_key);
    const locale = (await db.query('SELECT locale FROM users WHERE id = $1', [ctx.userId])).rows[0]?.locale === 'en' ? 'en' : 'ar';
    let read;
    try { read = await ai.nerveProximity({ body, width: img.width, height: img.height, tooth, locale }); }
    catch (e) { throw conflict('ai_failed', (e as Error).message.slice(0, 300)); }
    const row = (await db.query(
      `INSERT INTO nerve_assessments (tenant_id, patient_id, image_id, tooth, ai_class, ai_confidence, ai_note, ai_model)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (image_id, tooth) DO UPDATE SET ai_class = EXCLUDED.ai_class, ai_confidence = EXCLUDED.ai_confidence,
              ai_note = EXCLUDED.ai_note, ai_model = EXCLUDED.ai_model, created_at = now()
       RETURNING id, tooth, ai_class, ai_confidence::float, ai_note, class`,
      [ctx.tenantId, img.patient_id, id, tooth, read.proximity, read.confidence, read.note, read.model])).rows[0];
    await logUsage(db, { tenantId: ctx.tenantId, feature: 'nerve', model: read.model, inputTokens: read.inputTokens, outputTokens: read.outputTokens, entityId: id });
    return row;
  }));

  app.put('/images/:id/nerve', clinic({ module: 'PRD-SURG' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const b = z.object({ tooth: z.enum(['38', '48']), class: z.enum(['no_contact', 'within_2mm', 'contact']) }).parse(req.body);
    const img = (await db.query(`SELECT id, patient_id, kind FROM images WHERE id = $1 AND deleted_at IS NULL`, [id])).rows[0];
    if (!img) throw notFound('Image not found');
    await visiblePatient(db, ctx, img.patient_id);
    if (img.kind !== 'cbct') throw badRequest('not_cbct', 'Nerve proximity is read on a CBCT');
    const row = (await db.query(
      `INSERT INTO nerve_assessments (tenant_id, patient_id, image_id, tooth, class, decided_by, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (image_id, tooth) DO UPDATE SET class = EXCLUDED.class, decided_by = EXCLUDED.decided_by, decided_at = now()
       RETURNING id, tooth, ai_class, ai_confidence::float, ai_note, class`,
      [ctx.tenantId, img.patient_id, id, b.tooth, b.class, ctx.userId])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'nerve.decide', entity: 'image', entityId: id, after: b });
    return row;
  }));

  app.get('/patients/:id/nerve', clinic({ module: 'PRD-SURG' }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const images = (await db.query(
      `SELECT id, taken_at, teeth FROM images WHERE patient_id = $1 AND kind = 'cbct' AND deleted_at IS NULL ORDER BY taken_at DESC`, [id])).rows;
    const assessments = (await db.query(
      `SELECT n.id, n.image_id, n.tooth, n.ai_class, n.ai_confidence::float, n.ai_note, n.class, n.decided_at, u.name AS decided_by_name
         FROM nerve_assessments n LEFT JOIN users u ON u.id = n.decided_by WHERE n.patient_id = $1 ORDER BY n.created_at DESC`, [id])).rows;
    return { images, assessments };
  }));
}

// ───────────────────────────── Admin (FR-PRD-05/06)

export async function adminPredictionRoutes(app: FastifyInstance) {
  app.get('/prediction-models', platform({}, async (db) => {
    const versions = (await db.query('SELECT * FROM prediction_model_versions ORDER BY model, released_at, version')).rows;
    const usage = (await db.query(`
      SELECT p.model, p.version, count(*)::int AS scores,
             count(*) FILTER (WHERE p.status = 'insufficient')::int AS insufficient,
             count(DISTINCT p.tenant_id)::int AS clinics,
             count(f.id)::int AS feedback, count(f.id) FILTER (WHERE f.agree)::int AS agreed
        FROM predictions p LEFT JOIN prediction_feedback f ON f.prediction_id = p.id
       GROUP BY p.model, p.version`)).rows;
    // Accuracy against what happened next: new caries within a year of a caries score; more pockets of 4 mm+ at the
    // next perio exam after a perio score. Only scores old enough to have an outcome count.
    const accuracy = (await db.query(`
      SELECT model, version, count(*)::int AS n, count(*) FILTER (WHERE predicted = happened)::int AS correct FROM (
        SELECT p.model, p.version, p.level IN ('high', 'extreme') AS predicted,
               EXISTS (SELECT 1 FROM chart_entries c WHERE c.patient_id = p.patient_id AND c.condition = 'caries' AND c.state = 'existing'
                          AND c.recorded_at > p.computed_at AND c.recorded_at <= p.computed_at + interval '365 days') AS happened
          FROM predictions p WHERE p.model = 'PRD-CARIES' AND p.status = 'scored' AND p.computed_at <= now() - interval '180 days'
        UNION ALL
        SELECT p.model, p.version, p.level = 'high',
               (nx.summary->>'sites_pd4')::int > coalesce((pv.summary->>'sites_pd4')::int, 0)
          FROM predictions p
          JOIN LATERAL (SELECT summary FROM perio_exams e WHERE e.patient_id = p.patient_id AND e.status = 'final'
                          AND e.finalized_at <= p.computed_at ORDER BY e.finalized_at DESC LIMIT 1) pv ON true
          JOIN LATERAL (SELECT summary FROM perio_exams e WHERE e.patient_id = p.patient_id AND e.status = 'final'
                          AND e.finalized_at > p.computed_at + interval '90 days' ORDER BY e.finalized_at LIMIT 1) nx ON true
         WHERE p.model = 'PRD-PERIO' AND p.status = 'scored'
      ) x GROUP BY model, version`)).rows;
    const grants = (await db.query('SELECT module_code, count(*)::int AS n FROM tenant_module_grants GROUP BY module_code')).rows;
    return MODELS.map((m) => ({
      code: m.code, label: m.label,
      pilot_clinics: m.label === 'pilot' ? grants.find((g) => g.module_code === m.code)?.n ?? 0 : null,
      versions: versions.filter((v) => v.model === m.code).map((v) => {
        const u = usage.find((x) => x.model === m.code && x.version === v.version);
        const a = accuracy.find((x) => x.model === m.code && x.version === v.version);
        return {
          version: v.version, notes_en: v.notes_en, notes_ar: v.notes_ar, released_at: v.released_at, is_active: v.is_active, activated_at: v.activated_at,
          scores: u?.scores ?? 0, insufficient: u?.insufficient ?? 0, clinics: u?.clinics ?? 0, feedback: u?.feedback ?? 0,
          agreement: u?.feedback ? Math.round((u.agreed / u.feedback) * 1000) / 10 : null,
          accuracy: a?.n ? Math.round((a.correct / a.n) * 1000) / 10 : null, outcomes: a?.n ?? 0,
        };
      }),
    }));
  }));

  // FR-PRD-05: which pilot (Admin-enabled) modules a clinic has; toggled with POST /tenants/:id/pilot-modules.
  app.get('/tenants/:id/pilot-modules', platform({}, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    return (await db.query(
      `SELECT m.code, m.name_ar, m.name_en, m.status, EXISTS (SELECT 1 FROM tenant_module_grants g WHERE g.tenant_id = $1 AND g.module_code = m.code) AS enabled
         FROM modules m WHERE m.admin_enabled_only ORDER BY m.sort_order`, [id])).rows;
  }));

  // FR-PRD-06: make a version live; choosing an earlier one is the rollback. Scores recompute on next read.
  app.post('/prediction-models/:model/activate', platform({ role: 'admin' }, async (db, ctx, req) => {
    const { model } = req.params as { model: string };
    const b = z.object({ version: z.string(), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const v = (await db.query('SELECT * FROM prediction_model_versions WHERE model = $1 AND version = $2', [model, b.version])).rows[0];
    if (!v) throw notFound('Version not found');
    if (v.is_active) throw conflict('already_active', 'This version is already live');
    const before = (await db.query('SELECT version FROM prediction_model_versions WHERE model = $1 AND is_active', [model])).rows[0]?.version ?? null;
    await db.query('UPDATE prediction_model_versions SET is_active = false WHERE model = $1 AND is_active', [model]);
    await db.query('UPDATE prediction_model_versions SET is_active = true, activated_at = now(), activated_by = $3 WHERE model = $1 AND version = $2', [model, b.version, ctx.userId]);
    await audit(db, { tenantId: null, actorKind: 'platform', actorId: ctx.userId, action: 'prediction_model.activate', entity: 'module', entityId: model, before: { version: before }, after: { version: b.version }, reason: b.reason });
    return { ok: true, model, version: b.version, previous: before };
  }));
}

