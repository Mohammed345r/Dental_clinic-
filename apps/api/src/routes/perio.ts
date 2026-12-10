/**
 * Perio charting (FRD 5.2). One draft exam per patient at a time; finishing it freezes it. Spoken entry
 * is parsed here and returned as changes for the screen to show and confirm (FR-PER-02); the screen
 * then saves the whole chart. Each exam is compared with the last finished one (FR-PER-03).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { conflict, notFound } from '../lib/errors.js';
import { parsePerio, perioDataSchema, summarize, worsened, type PerioData } from '../domain/perio.js';
import { visiblePatient } from '../services/patients.js';

const M = { module: 'CLN-PERIO' };
const COLS = `e.id, e.patient_id, e.status, e.data, e.summary, e.note, e.created_at, e.updated_at, e.finalized_at, u.name AS examiner`;

async function loadExam(db: Db, ctx: ClinicCtx, id: string) {
  const e = (await db.query(`SELECT ${COLS} FROM perio_exams e JOIN users u ON u.id = e.examiner_id WHERE e.id = $1`, [id])).rows[0];
  if (!e) throw notFound('Perio exam not found');
  await visiblePatient(db, ctx, e.patient_id);
  return e;
}

/** The exam with the last finished exam before it and the sites that got worse. */
async function withComparison(db: Db, e: Record<string, any>) {
  const prev = (await db.query(
    `SELECT id, data, summary, finalized_at FROM perio_exams
      WHERE patient_id = $1 AND status = 'final' AND id <> $2 AND finalized_at < coalesce($3, now()) ORDER BY finalized_at DESC LIMIT 1`,
    [e.patient_id, e.id, e.finalized_at])).rows[0] ?? null;
  return { ...e, previous: prev, worsened: prev ? worsened(prev.data, e.data) : [] };
}

export async function perioRoutes(app: FastifyInstance) {
  app.get('/patients/:id/perio', clinic(M, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    return (await db.query(`SELECT e.id, e.status, e.summary, e.created_at, e.finalized_at, u.name AS examiner
                              FROM perio_exams e JOIN users u ON u.id = e.examiner_id WHERE e.patient_id = $1 ORDER BY e.created_at DESC`, [id])).rows;
  }));

  // Start an exam: missing teeth come from the odontogram. An open draft is returned instead of a second one.
  app.post('/patients/:id/perio', clinic(M, async (db, ctx, req, reply) => {
    const { id } = req.params as { id: string };
    await visiblePatient(db, ctx, id);
    const open = (await db.query(`SELECT id FROM perio_exams WHERE patient_id = $1 AND status = 'draft'`, [id])).rows[0];
    if (open) return withComparison(db, await loadExam(db, ctx, open.id));
    const missing = (await db.query(
      `SELECT DISTINCT tooth FROM chart_entries WHERE patient_id = $1 AND superseded_at IS NULL AND condition IN ('missing', 'implant') AND state <> 'planned'`,
      [id])).rows.map((r) => r.tooth as string);
    const data: PerioData = Object.fromEntries(missing.filter((t) => perioDataSchema.safeParse({ [t]: {} }).success).map((t) => [t, { missing: true, sites: {} }]));
    const e = (await db.query(
      `INSERT INTO perio_exams (tenant_id, patient_id, branch_id, examiner_id, data, summary) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [ctx.tenantId, id, ctx.branchId, ctx.userId, JSON.stringify(data), JSON.stringify(summarize(data))])).rows[0];
    reply.status(201);
    return withComparison(db, await loadExam(db, ctx, e.id));
  }));

  app.get('/perio/:id', clinic(M, async (db, ctx, req) => withComparison(db, await loadExam(db, ctx, (req.params as { id: string }).id))));

  // The screen saves the whole chart after each change (debounced).
  app.patch('/perio/:id', clinic(M, async (db, ctx, req) => {
    const e = await loadExam(db, ctx, (req.params as { id: string }).id);
    if (e.status !== 'draft') throw conflict('exam_final', 'A finished exam cannot be changed');
    const b = z.object({ data: perioDataSchema.optional(), note: z.string().max(2000).nullable().optional() }).parse(req.body);
    const data = b.data ?? e.data;
    await db.query(`UPDATE perio_exams SET data = $2, summary = $3, note = $4, updated_at = now() WHERE id = $1`,
      [e.id, JSON.stringify(data), JSON.stringify(summarize(data)), b.note !== undefined ? b.note : e.note]);
    return withComparison(db, await loadExam(db, ctx, e.id));
  }));

  // FR-PER-02: what was heard, as changes to confirm. `tooth`/`side` carry on from the last phrase.
  app.post('/perio/parse', clinic(M, async (_db, _ctx, req) => {
    const b = z.object({ text: z.string().min(1).max(1000), tooth: z.string().optional(), side: z.enum(['B', 'L']).optional() }).parse(req.body);
    return parsePerio(b.text, { tooth: b.tooth, side: b.side });
  }));

  app.post('/perio/:id/finalize', clinic(M, async (db, ctx, req) => {
    const e = await loadExam(db, ctx, (req.params as { id: string }).id);
    if (e.status !== 'draft') throw conflict('exam_final', 'This exam is already finished');
    await db.query(`UPDATE perio_exams SET status = 'final', finalized_at = now(), updated_at = now() WHERE id = $1`, [e.id]);
    const done = await withComparison(db, await loadExam(db, ctx, e.id));
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'perio.finalize', entity: 'patient', entityId: e.patient_id,
      after: { exam: e.id, summary: e.summary, worsened: done.worsened.length } });
    return done;
  }));

  app.delete('/perio/:id', clinic(M, async (db, ctx, req) => {
    const e = await loadExam(db, ctx, (req.params as { id: string }).id);
    if (e.status !== 'draft') throw conflict('exam_final', 'A finished exam cannot be removed');
    await db.query('DELETE FROM perio_exams WHERE id = $1', [e.id]);
    return { ok: true };
  }));
}
