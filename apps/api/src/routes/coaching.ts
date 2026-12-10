/**
 * Ambient coaching (LOY-COACH, FRD 16.2).
 *
 * FR-CCH-01: only scribe sessions are analysed, and a scribe session exists only with the patient's recorded consent.
 * FR-CCH-02: each visit gets a score for how the plan was explained, unanswered questions, and which points were
 * covered; outcomes (accepted or declined) come from the patient's plans around the visit.
 * FR-CCH-03: a review is read by the person reviewed and the Clinic Owner, nobody else.
 * FR-CCH-04: managers see branch trends only, and only where at least two people were reviewed, so a
 * trend never stands in for one person's reviews.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withTenant } from '../db/tx.js';
import { clinic } from '../http/guards.js';
import { notFound } from '../lib/errors.js';
import { aiProvider, AiUnavailable, COACH_THEMES, logUsage } from '../services/ai.js';
import { tenantEntitlements } from '../services/access.js';

const M = { module: 'LOY-COACH' };
const MIN_PEOPLE = 2;

/** Outcome of the plans presented around the visit (30 days either side). */
const OUTCOME = `
  CASE
    WHEN EXISTS (SELECT 1 FROM treatment_plans tp WHERE tp.patient_id = r.patient_id AND tp.status IN ('accepted', 'completed')
                   AND coalesce(tp.accepted_at, tp.created_at) BETWEEN r.visit_at - interval '1 day' AND r.visit_at + interval '30 days') THEN 'accepted'
    WHEN EXISTS (SELECT 1 FROM treatment_plans tp WHERE tp.patient_id = r.patient_id AND tp.status = 'declined'
                   AND tp.created_at BETWEEN r.visit_at - interval '30 days' AND r.visit_at + interval '30 days') THEN 'declined'
    WHEN EXISTS (SELECT 1 FROM treatment_plans tp WHERE tp.patient_id = r.patient_id AND tp.status IN ('draft', 'presented')
                   AND tp.created_at BETWEEN r.visit_at - interval '30 days' AND r.visit_at + interval '30 days') THEN 'pending'
    ELSE 'none' END`;

/** Reviews one signed scribe session. Safe to call twice: the second call does nothing. */
export async function reviewSession(db: Db, tenantId: string, sessionId: string, locale: 'ar' | 'en') {
  const s = (await db.query(
    `SELECT s.id, s.patient_id, s.branch_id, s.dentist_id, s.transcript, coalesce(s.ended_at, s.created_at) AS visit_at
       FROM scribe_sessions s WHERE s.id = $1 AND s.status = 'signed' AND s.consent_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM coaching_reviews r WHERE r.session_id = s.id)`, [sessionId])).rows[0];
  if (!s || s.transcript.trim().length < 40) return null;
  const ai = aiProvider();
  if (!ai) throw new AiUnavailable('AI is not configured');
  const plans = (await db.query(
    `SELECT tp.title, tp.status, string_agg(DISTINCT pr.name_en, ', ') AS items
       FROM treatment_plans tp LEFT JOIN plan_options po ON po.plan_id = tp.id LEFT JOIN plan_items pi ON pi.option_id = po.id LEFT JOIN procedures pr ON pr.id = pi.procedure_id
      WHERE tp.patient_id = $1 AND tp.created_at BETWEEN $2::timestamptz - interval '30 days' AND $2::timestamptz + interval '1 day'
      GROUP BY tp.id ORDER BY tp.created_at DESC LIMIT 3`, [s.patient_id, s.visit_at])).rows;
  const plan = plans.map((p) => `${p.title} (${p.status}): ${p.items ?? ''}`).join('\n');
  try {
    const r = await ai.coachVisit({ transcript: s.transcript, plan, locale });
    await logUsage(db, { tenantId, feature: 'coach_visit', model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, entityId: s.id });
    const themes = Object.fromEntries(COACH_THEMES.map((k) => [k, !!r.themes[k]]));
    return (await db.query(
      `INSERT INTO coaching_reviews (tenant_id, session_id, patient_id, branch_id, subject_id, visit_at, score, summary, strengths, improvements, unanswered, themes, model)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [tenantId, s.id, s.patient_id, s.branch_id, s.dentist_id, s.visit_at, Math.max(1, Math.min(5, Math.round(r.score))), r.summary,
       r.strengths.slice(0, 5), r.improvements.slice(0, 5), r.unanswered.slice(0, 8), JSON.stringify(themes), r.model])).rows[0].id as string;
  } catch (e) {
    if (e instanceof AiUnavailable) throw e;
    await db.query(
      `INSERT INTO coaching_reviews (tenant_id, session_id, patient_id, branch_id, subject_id, visit_at, status, error) VALUES ($1,$2,$3,$4,$5,$6,'failed',$7)`,
      [tenantId, s.id, s.patient_id, s.branch_id, s.dentist_id, s.visit_at, (e as Error).message.slice(0, 300)]);
    return null;
  }
}

/** After a scribe note is signed: review it when the clinic has coaching. Runs after the commit; never fails the signing. */
export function reviewAfterSign(tenantId: string, sessionId: string, locale: 'ar' | 'en') {
  void withTenant(tenantId, async (db) => {
    const ent = await tenantEntitlements(db, tenantId);
    if (!ent.modules.has('LOY-COACH') || !aiProvider()) return;
    await reviewSession(db, tenantId, sessionId, locale);
  }).catch(() => undefined);
}

const reviewCols = `r.id, r.session_id, r.subject_id, u.name AS subject, r.branch_id, b.name AS branch, r.visit_at, r.status, r.score, r.summary,
  r.strengths, r.improvements, r.unanswered, r.themes, r.read_at, r.created_at, ${OUTCOME} AS outcome`;

/** What was said in visits that ended in acceptance versus a decline (FR-CCH-02). */
function compare(rows: { outcome: string; themes: Record<string, boolean>; score: number | null }[]) {
  const side = (o: string) => {
    const xs = rows.filter((r) => r.outcome === o && r.score != null);
    return {
      visits: xs.length,
      avg_score: xs.length ? Math.round((xs.reduce((a, r) => a + (r.score ?? 0), 0) / xs.length) * 10) / 10 : null,
      themes: Object.fromEntries(COACH_THEMES.map((k) => [k, xs.length ? Math.round((xs.filter((r) => r.themes?.[k]).length / xs.length) * 100) : null])),
    };
  };
  return { accepted: side('accepted'), declined: side('declined') };
}

async function reviewsOf(db: Db, subjectId: string, q: { from: string; to: string }) {
  const rows = (await db.query(
    `SELECT ${reviewCols} FROM coaching_reviews r JOIN users u ON u.id = r.subject_id JOIN branches b ON b.id = r.branch_id
      WHERE r.subject_id = $1 AND r.visit_at >= $2::date AND r.visit_at < $3::date + 1 ORDER BY r.visit_at DESC`,
    [subjectId, q.from, q.to])).rows;
  const done = rows.filter((r) => r.status === 'done');
  const decided = done.filter((r) => r.outcome === 'accepted' || r.outcome === 'declined');
  return {
    reviews: rows,
    totals: {
      visits: done.length,
      avg_score: done.length ? Math.round((done.reduce((a, r) => a + r.score, 0) / done.length) * 10) / 10 : null,
      acceptance: decided.length ? Math.round((decided.filter((r) => r.outcome === 'accepted').length / decided.length) * 100) : null,
    },
    compare: compare(done),
  };
}

const range = z.object({ from: z.string().date(), to: z.string().date() });

export async function coachingRoutes(app: FastifyInstance) {
  // FR-CCH-03: my own feedback.
  app.get('/coaching/mine', clinic(M, async (db, ctx, req) => reviewsOf(db, ctx.userId, range.parse(req.query))));

  app.post('/coaching/reviews/:id/read', clinic(M, async (db, ctx, req) => {
    const r = (await db.query('UPDATE coaching_reviews SET read_at = coalesce(read_at, now()) WHERE id = $1 AND subject_id = $2 RETURNING id', [(req.params as { id: string }).id, ctx.userId])).rows[0];
    if (!r) throw notFound('Review not found');
    return { ok: true };
  }));

  // FR-CCH-03: the owner reads anyone's; nobody else reads another person's.
  app.get('/coaching/people', clinic({ ...M, ownerOnly: true }, async (db, _ctx, req) => {
    const q = range.parse(req.query);
    const rows = (await db.query(
      `SELECT r.subject_id, u.name AS subject, r.score, r.themes, ${OUTCOME} AS outcome
         FROM coaching_reviews r JOIN users u ON u.id = r.subject_id
        WHERE r.status = 'done' AND r.visit_at >= $1::date AND r.visit_at < $2::date + 1`, [q.from, q.to])).rows;
    const people = new Map<string, { subject_id: string; subject: string; visits: number; scores: number[]; accepted: number; declined: number }>();
    for (const r of rows) {
      const p = people.get(r.subject_id) ?? { subject_id: r.subject_id, subject: r.subject, visits: 0, scores: [] as number[], accepted: 0, declined: 0 };
      p.visits++; p.scores.push(r.score);
      if (r.outcome === 'accepted') p.accepted++; else if (r.outcome === 'declined') p.declined++;
      people.set(r.subject_id, p);
    }
    return {
      people: [...people.values()].map(({ scores, ...p }) => ({
        ...p, avg_score: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10,
        acceptance: p.accepted + p.declined ? Math.round((p.accepted / (p.accepted + p.declined)) * 100) : null,
      })).sort((a, b) => a.subject.localeCompare(b.subject)),
    };
  }));

  app.get('/coaching/people/:id', clinic({ ...M, ownerOnly: true }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) throw notFound('User not found');
    const u = (await db.query('SELECT id, name FROM users WHERE id = $1', [id])).rows[0];
    if (!u) throw notFound('User not found');
    return { user: u, ...(await reviewsOf(db, id, range.parse(req.query))) };
  }));

  // FR-CCH-04: branch trends. No review, transcript or name; a branch shows only once two people were reviewed there.
  app.get('/coaching/trends', clinic(M, async (db, ctx, req) => {
    const q = range.parse(req.query);
    const branches = ctx.isOwner ? null : ctx.visibleBranchIds;
    const rows = (await db.query(
      `SELECT r.branch_id, b.name AS branch, r.subject_id, r.score, r.themes, r.unanswered, ${OUTCOME} AS outcome
         FROM coaching_reviews r JOIN branches b ON b.id = r.branch_id
        WHERE r.status = 'done' AND r.visit_at >= $1::date AND r.visit_at < $2::date + 1 AND ($3::uuid[] IS NULL OR r.branch_id = ANY($3))`,
      [q.from, q.to, branches])).rows;
    const by = new Map<string, typeof rows>();
    for (const r of rows) by.set(r.branch_id, [...(by.get(r.branch_id) ?? []), r]);
    const out: Record<string, unknown>[] = [];
    for (const [branchId, xs] of by) {
      const people = new Set(xs.map((x) => x.subject_id)).size;
      if (people < MIN_PEOPLE) { out.push({ branch_id: branchId, branch: xs[0].branch, hidden: true, people }); continue; }
      const decided = xs.filter((x) => x.outcome === 'accepted' || x.outcome === 'declined');
      const questions = new Map<string, number>();
      for (const x of xs) for (const u of x.unanswered as string[]) {
        const k = u.trim().replace(/[?؟.!]+$/, '').toLowerCase();
        if (k) questions.set(k, (questions.get(k) ?? 0) + 1);
      }
      out.push({
        branch_id: branchId, branch: xs[0].branch, hidden: false, people, visits: xs.length,
        avg_score: Math.round((xs.reduce((a, x) => a + x.score, 0) / xs.length) * 10) / 10,
        acceptance: decided.length ? Math.round((decided.filter((x) => x.outcome === 'accepted').length / decided.length) * 100) : null,
        common_questions: [...questions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([text, count]) => ({ text, count })),
        compare: compare(xs),
      });
    }
    return { min_people: MIN_PEOPLE, branches: out };
  }));

  // Reviews signed visits that have none yet (after the module is switched on, or after an AI outage).
  app.post('/coaching/run', clinic({ ...M, ownerOnly: true }, async (db, ctx, req) => {
    const { locale } = z.object({ locale: z.enum(['ar', 'en']).default('ar') }).parse(req.body ?? {});
    const ids = (await db.query(
      `SELECT s.id FROM scribe_sessions s WHERE s.status = 'signed' AND NOT EXISTS (SELECT 1 FROM coaching_reviews r WHERE r.session_id = s.id)
        ORDER BY s.created_at DESC LIMIT 20`)).rows.map((r) => r.id);
    let reviewed = 0;
    for (const id of ids) if (await reviewSession(db, ctx.tenantId, id, locale)) reviewed++;
    return { reviewed, pending: ids.length - reviewed };
  }));
}
