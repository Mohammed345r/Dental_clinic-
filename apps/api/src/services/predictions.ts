/**
 * Prediction models over the patient record (FRD §9). `refreshPredictions` gathers each model's inputs,
 * and stores a new score only when the inputs (or the live model version) changed (FR-PRD-02); the
 * previous score is kept as history. Scores are read through `listPredictions`.
 */
import type { Db } from '../db/pool.js';
import { conflict } from '../lib/errors.js';
import {
  ANTIRESORPTIVES, DRY_MOUTH_CONDITIONS, MODELS, XEROSTOMIC, ageAt, cariesRisk, diabetesScreen, inputsHash, latestVersion,
  perioRisk, surgicalRisk, type Antiresorptive, type NerveClass, type Outcome, type PerioExamIn,
} from '../domain/predictions.js';
import type { PerioData, PerioSummary } from '../domain/perio.js';

const STEROIDS = ['corticosteroid', 'prednisolone', 'prednisone', 'dexamethasone', 'hydrocortisone'];
export const PREDICTION_MODULES = MODELS.map((m) => m.code);

export async function activeVersions(db: Db): Promise<Record<string, string>> {
  const rows = (await db.query('SELECT model, version FROM prediction_model_versions WHERE is_active')).rows;
  const out: Record<string, string> = {};
  for (const m of MODELS) out[m.code] = rows.find((r) => r.model === m.code)?.version ?? latestVersion(m.code);
  return out;
}

/** Extractions (and coronectomies) still to be done on a live plan: each gets its own surgical check. */
async function plannedExtractions(db: Db, patientId: string) {
  return (await db.query(
    `SELECT i.id, i.tooth, pr.code
       FROM plan_items i JOIN plan_options o ON o.id = i.option_id JOIN treatment_plans tp ON tp.id = o.plan_id
       JOIN procedures pr ON pr.id = i.procedure_id
      WHERE tp.patient_id = $1 AND i.status = 'planned'
        AND (tp.status IN ('draft', 'presented') OR (tp.status = 'accepted' AND tp.accepted_option_id = o.id))
        AND pr.category = 'surgery' AND (pr.chart_condition = 'missing' OR pr.code = 'CORONECT')
      ORDER BY i.tooth`, [patientId])).rows as { id: string; tooth: string | null; code: string }[];
}

async function gather(db: Db, patientId: string) {
  const p = (await db.query('SELECT birth_date FROM patients WHERE id = $1', [patientId])).rows[0];
  const rf = (await db.query('SELECT * FROM patient_risk_factors WHERE patient_id = $1', [patientId])).rows[0] ?? {};
  const med = (await db.query(
    `SELECT kind, term, label, data FROM medical_items WHERE patient_id = $1 AND is_active AND kind IN ('condition', 'medication') ORDER BY term`,
    [patientId])).rows as { kind: string; term: string; label: string; data: Record<string, string> }[];
  const chart = (await db.query(
    `SELECT tooth, condition, state, recorded_at FROM chart_entries WHERE patient_id = $1 AND superseded_at IS NULL`, [patientId])).rows;
  const findings = (await db.query(
    `SELECT kind, tooth, severity FROM image_findings WHERE patient_id = $1 AND status = 'accepted' ORDER BY tooth NULLS LAST, kind`, [patientId])).rows;
  const exams = (await db.query(
    `SELECT data, summary, coalesce(finalized_at, created_at) AS at FROM perio_exams
      WHERE patient_id = $1 AND status = 'final' ORDER BY coalesce(finalized_at, created_at) DESC LIMIT 2`, [patientId])).rows
    .map((e) => ({ data: e.data as PerioData, summary: e.summary as PerioSummary, at: new Date(e.at).toISOString() })) as PerioExamIn[];
  const cbct = (await db.query(`SELECT count(*)::int AS n FROM images WHERE patient_id = $1 AND kind = 'cbct' AND deleted_at IS NULL`, [patientId])).rows[0].n > 0;
  const nerves = (await db.query(
    `SELECT DISTINCT ON (tooth) tooth, coalesce(class, ai_class) AS class, class IS NOT NULL AS decided
       FROM nerve_assessments WHERE patient_id = $1 AND coalesce(class, ai_class) IS NOT NULL
      ORDER BY tooth, decided_at DESC NULLS LAST, created_at DESC`, [patientId])).rows as { tooth: string; class: NerveClass; decided: boolean }[];
  const cond = (t: string) => med.some((m) => m.kind === 'condition' && m.term === t);
  return { birth: p?.birth_date ?? null, rf, med, chart, findings, exams, cbct, nerves, cond };
}

export interface Computed { model: string; subject: string; version: string; hash: string; outcome: Outcome }

export async function computeAll(db: Db, patientId: string, modules: Set<string>, now = new Date()): Promise<Computed[]> {
  const enabled = MODELS.filter((m) => modules.has(m.code));
  if (!enabled.length) return [];
  const versions = await activeVersions(db);
  const g = await gather(db, patientId);
  const age = ageAt(g.birth, now);
  const diabetes = g.cond('diabetes');
  const out: Computed[] = [];
  const push = (model: string, subject: string, input: unknown, run: (v: string) => Outcome) => {
    const v = versions[model];
    out.push({ model, subject, version: v, hash: inputsHash(v, input), outcome: run(v) });
  };

  if (modules.has('PRD-CARIES')) {
    const threeYears = now.getTime() - 3 * 365.25 * 86400000;
    const lesionTeeth = new Set([
      ...g.chart.filter((c) => c.condition === 'caries' && c.state === 'existing').map((c) => c.tooth),
      ...g.findings.filter((f) => f.kind === 'caries' && f.tooth).map((f) => f.tooth),
    ]);
    const input = {
      ageYears: age, charted: g.chart.length > 0 || g.findings.length > 0, activeLesions: lesionTeeth.size,
      recentRestorations: g.chart.filter((c) => ['filling', 'crown', 'root_canal'].includes(c.condition) && c.state === 'done' && new Date(c.recorded_at).getTime() >= threeYears).length,
      plaquePct: g.exams[0] ? g.exams[0].summary.plaque_pct : null,
      sugar: g.rf.sugar ?? null, fluoride: g.rf.fluoride ?? null,
      dryMouth: g.med.filter((m) => (m.kind === 'medication' && XEROSTOMIC.includes(m.term)) || (m.kind === 'condition' && DRY_MOUTH_CONDITIONS.includes(m.term))).map((m) => m.label),
      diabetes,
    };
    push('PRD-CARIES', '', input, (v) => cariesRisk(input, v));
  }

  if (modules.has('PRD-PERIO')) {
    const input = {
      ageYears: age, exam: g.exams[0] ?? null, previous: g.exams[1] ?? null,
      boneLoss: g.findings.filter((f) => f.kind === 'bone_loss').map((f) => ({ tooth: f.tooth, severity: f.severity })),
      smoking: g.rf.smoking ?? null, cigarettes: g.rf.cigarettes_per_day ?? null, diabetes,
    };
    push('PRD-PERIO', '', input, (v) => perioRisk(input, v));
  }

  if (modules.has('PRD-SURG')) {
    const drugs: Antiresorptive[] = g.med.filter((m) => m.kind === 'medication' && ANTIRESORPTIVES.includes(m.term)).map((m) => ({
      term: m.term, label: m.label, since: m.data?.since ?? null, route: (m.data?.route as Antiresorptive['route']) ?? null,
      indication: (m.data?.indication as Antiresorptive['indication']) ?? null,
    }));
    const steroids = g.med.some((m) => m.kind === 'medication' && STEROIDS.includes(m.term));
    const day = now.toISOString().slice(0, 10);
    for (const it of await plannedExtractions(db, patientId)) {
      const nerve = g.nerves.find((n) => n.tooth === it.tooth) ?? null;
      const input = {
        ageYears: age, tooth: it.tooth, procedure: it.code, drugs, steroids, diabetes, smoking: g.rf.smoking === 'current',
        hasCbct: g.cbct, nerve: nerve ? { class: nerve.class, decided: nerve.decided } : null, at: day,
      };
      // The date moves the drug's years of use; it is part of the inputs only when there is a drug.
      push('PRD-SURG', it.id, drugs.length ? input : { ...input, at: null }, (v) => surgicalRisk(input, v));
    }
  }

  if (modules.has('PRD-SYS')) {
    const input = { ageYears: age, exam: g.exams[0] ?? null, heightCm: g.rf.height_cm ? Number(g.rf.height_cm) : null, weightKg: g.rf.weight_kg ? Number(g.rf.weight_kg) : null, diabetesKnown: diabetes };
    push('PRD-SYS', '', input, (v) => diabetesScreen(input, v));
  }
  return out;
}

/** FR-PRD-02: store what changed; retire scores whose subject is gone (an extraction done or removed). */
export async function refreshPredictions(db: Db, tenantId: string, patientId: string, modules: Set<string>) {
  const computed = await computeAll(db, patientId, modules);
  const current = (await db.query(
    `SELECT id, model, subject, inputs_hash FROM predictions WHERE patient_id = $1 AND superseded_at IS NULL FOR UPDATE`, [patientId])).rows;
  const keep = new Set<string>();
  for (const c of computed) {
    const cur = current.find((r) => r.model === c.model && r.subject === c.subject);
    if (cur && cur.inputs_hash === c.hash) { keep.add(cur.id); continue; }
    if (cur) await db.query('UPDATE predictions SET superseded_at = now() WHERE id = $1', [cur.id]);
    const o = c.outcome;
    const row = (await db.query(
      `INSERT INTO predictions (tenant_id, patient_id, model, version, subject, status, level, value, result, factors, missing, inputs_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [tenantId, patientId, c.model, c.version, c.subject, o.status, o.level, o.value, JSON.stringify(o.result), JSON.stringify(o.factors), o.missing, c.hash])).rows[0];
    keep.add(row.id);
  }
  const stale = current.filter((r) => !keep.has(r.id) && modules.has(r.model) && !computed.some((c) => c.model === r.model && c.subject === r.subject));
  for (const r of stale) await db.query('UPDATE predictions SET superseded_at = now() WHERE id = $1', [r.id]);
}

const PRED_COLS = `p.id, p.model, p.version, p.subject, p.status, p.level, p.value::float AS value, p.result, p.factors, p.missing,
  p.computed_at, p.acknowledged_at, p.ack_note, au.name AS acknowledged_by_name`;

export async function listPredictions(db: Db, patientId: string, userId: string, modules: Set<string>) {
  const rows = (await db.query(
    `SELECT ${PRED_COLS},
            (SELECT json_build_object('agree', f.agree, 'reason', f.reason, 'at', f.created_at) FROM prediction_feedback f
              WHERE f.prediction_id = p.id AND f.user_id = $2) AS my_feedback,
            (SELECT count(*) FILTER (WHERE f.agree)::int FROM prediction_feedback f WHERE f.prediction_id = p.id) AS agreed,
            (SELECT count(*) FILTER (WHERE NOT f.agree)::int FROM prediction_feedback f WHERE f.prediction_id = p.id) AS disagreed,
            (SELECT json_build_object('tooth', i.tooth, 'name_ar', pr.name_ar, 'name_en', pr.name_en)
               FROM plan_items i JOIN procedures pr ON pr.id = i.procedure_id WHERE p.subject <> '' AND i.id::text = p.subject) AS item
       FROM predictions p LEFT JOIN users au ON au.id = p.acknowledged_by
      WHERE p.patient_id = $1 AND p.superseded_at IS NULL AND p.model = ANY($3)
      ORDER BY p.model, p.subject`, [patientId, userId, [...modules]])).rows;
  const history = (await db.query(
    `SELECT p.id, p.model, p.subject, p.version, p.status, p.level, p.value::float AS value, p.computed_at, p.superseded_at
       FROM predictions p WHERE p.patient_id = $1 AND p.superseded_at IS NOT NULL AND p.model = ANY($2)
      ORDER BY p.computed_at DESC LIMIT 40`, [patientId, [...modules]])).rows;
  const labels = Object.fromEntries(MODELS.map((m) => [m.code, m.label]));
  return {
    predictions: rows.map((r) => ({ ...r, label: labels[r.model], history: history.filter((h) => h.model === r.model && h.subject === r.subject).slice(0, 5) })),
  };
}

/** FR-SUR-03: a high-risk surgical alert blocks completing the item until the dentist acknowledges it. */
export async function assertSurgicalAck(db: Db, tenantId: string, patientId: string, itemId: string, modules: Set<string>) {
  if (!modules.has('PRD-SURG')) return;
  await refreshPredictions(db, tenantId, patientId, new Set(['PRD-SURG']));
  const p = (await db.query(
    `SELECT id, level, status, result, acknowledged_at FROM predictions
      WHERE patient_id = $1 AND model = 'PRD-SURG' AND subject = $2 AND superseded_at IS NULL`, [patientId, itemId])).rows[0];
  if (p && p.result?.requires_ack && !p.acknowledged_at) {
    // The request rolls back, so the score is recomputed the next time the risk tab is opened.
    throw conflict('surgical_alert_unacknowledged', 'A high-risk surgical alert must be acknowledged before this procedure is marked done', { model: 'PRD-SURG', subject: itemId });
  }
}
