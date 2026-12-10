/**
 * Practice intelligence — FRD domain 06: KPI dashboards (BI-KPI), morning huddle (BI-HUDDLE),
 * missed-treatment list (BI-MISSED), cash forecast with what-if (BI-FCST), no-show settings, waitlist
 * and smart fill (BI-NOSHOW), group roll-up, data export and reporting API keys (BI-GROUP).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import { clinic, type ClinicCtx } from '../http/guards.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { rateLimit } from '../lib/rate-limit.js';
import { change, previousPeriod } from '../domain/intelligence.js';
import { fmtVisit } from '../domain/time.js';
import { huddle, kpiSeries, kpis, missedList, runForecast, sha, type KpiFilter } from '../services/intelligence.js';
import { enqueue, scheduleVisitMessages } from '../services/outbox.js';
import { linkPatientToBranch, visiblePatient } from '../services/patients.js';
import { tenantEntitlements } from '../services/access.js';
import { config } from '../config.js';

const KPI = 'BI-KPI', HUD = 'BI-HUDDLE', MIS = 'BI-MISSED', FC = 'BI-FCST', NS = 'BI-NOSHOW', GRP = 'BI-GROUP';
const ymd = z.string().date();
const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`;
const KPI_KEYS = ['production', 'collections', 'new_patients', 'case_acceptance', 'chair_utilisation', 'no_show_rate', 'avg_treatment_value', 'recall_rate'] as const;

async function tzOf(db: Db, branchId: string) {
  return (await db.query('SELECT timezone FROM branches WHERE id = $1', [branchId])).rows[0]?.timezone ?? 'Africa/Cairo';
}
const isDentist = async (db: Db, userId: string) => !!(await db.query('SELECT 1 FROM dentist_profiles WHERE user_id = $1', [userId])).rowCount;

/** Owners and group roll-up see every branch; everyone else the branch they are working in. */
function branchScope(ctx: ClinicCtx, branch: string | undefined) {
  const wide = ctx.isOwner || ctx.modules.has(GRP);
  if (!branch || branch === 'current') return [ctx.branchId];
  if (branch === 'all') { if (!wide) throw forbidden('group_only', 'Seeing all branches needs Group roll-up'); return ctx.visibleBranchIds; }
  if (!ctx.visibleBranchIds.includes(branch) || (!wide && branch !== ctx.branchId)) throw forbidden('no_branch_access', 'You have no access to this branch');
  return [branch];
}

function csv(reply: FastifyReply, name: string, header: string[], rows: unknown[][]) {
  reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}.csv"`);
  return '﻿' + [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n');
}

async function compare(db: Db, f: KpiFilter) {
  const prev = previousPeriod(f.from, f.to);
  const [cur, before] = [await kpis(db, f), await kpis(db, { ...f, from: prev.from, to: prev.to })];
  return {
    current: cur, previous: before, previous_period: { from: prev.from, to: prev.to },
    change: Object.fromEntries(KPI_KEYS.map((k) => [k, change(cur[k], before[k])])),
  };
}

const DATASETS: Record<string, { sql: string; cols: string[] }> = {
  charges: {
    sql: `SELECT c.posted_at, b.name AS branch, p.record_no, c.description, pr.code, c.tooth, c.amount, c.insurance_share, u.name AS dentist
            FROM charges c JOIN branches b ON b.id = c.branch_id JOIN patients p ON p.id = c.patient_id LEFT JOIN procedures pr ON pr.id = c.procedure_id LEFT JOIN users u ON u.id = c.dentist_id
           WHERE c.posted_at >= $1 AND c.posted_at < $2 AND c.branch_id = ANY($3::uuid[]) ORDER BY c.posted_at`,
    cols: ['posted_at', 'branch', 'record_no', 'description', 'code', 'tooth', 'amount', 'insurance_share', 'dentist'],
  },
  receipts: {
    sql: `SELECT r.received_at, b.name AS branch, r.number, p.record_no, r.total,
                 (SELECT string_agg(method || ':' || amount, ' ') FROM payments x WHERE x.receipt_id = r.id) AS methods
            FROM receipts r JOIN branches b ON b.id = r.branch_id JOIN patients p ON p.id = r.patient_id
           WHERE r.received_at >= $1 AND r.received_at < $2 AND r.branch_id = ANY($3::uuid[]) ORDER BY r.received_at`,
    cols: ['received_at', 'branch', 'number', 'record_no', 'total', 'methods'],
  },
  appointments: {
    sql: `SELECT lower(a.during) AS starts_at, b.name AS branch, p.record_no, u.name AS dentist, a.chair, a.category, pr.code, a.status, a.source, a.noshow_risk,
                 extract(epoch FROM upper(a.during) - lower(a.during))::int / 60 AS minutes
            FROM appointments a JOIN branches b ON b.id = a.branch_id JOIN patients p ON p.id = a.patient_id JOIN users u ON u.id = a.dentist_id LEFT JOIN procedures pr ON pr.id = a.procedure_id
           WHERE lower(a.during) >= $1 AND lower(a.during) < $2 AND a.branch_id = ANY($3::uuid[]) ORDER BY lower(a.during)`,
    cols: ['starts_at', 'branch', 'record_no', 'dentist', 'chair', 'category', 'code', 'status', 'source', 'noshow_risk', 'minutes'],
  },
  plans: {
    sql: `SELECT tp.created_at, b.name AS branch, p.record_no, u.name AS dentist, tp.title, tp.status, tp.accepted_at,
                 (SELECT sum(fee - discount) FROM plan_items WHERE option_id = tp.accepted_option_id) AS accepted_value
            FROM treatment_plans tp JOIN branches b ON b.id = tp.branch_id JOIN patients p ON p.id = tp.patient_id JOIN users u ON u.id = tp.dentist_id
           WHERE tp.created_at >= $1 AND tp.created_at < $2 AND tp.branch_id = ANY($3::uuid[]) ORDER BY tp.created_at`,
    cols: ['created_at', 'branch', 'record_no', 'dentist', 'title', 'status', 'accepted_at', 'accepted_value'],
  },
  patients: {
    // No names or phone numbers leave through an export: the record number is the key.
    sql: `SELECT p.created_at, p.record_no, p.sex, extract(year FROM age(p.birth_date))::int AS age,
                 (SELECT string_agg(b.name, '; ') FROM patient_branches pb JOIN branches b ON b.id = pb.branch_id WHERE pb.patient_id = p.id) AS branches
            FROM patients p WHERE p.created_at >= $1 AND p.created_at < $2
             AND EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($3::uuid[])) ORDER BY p.created_at`,
    cols: ['created_at', 'record_no', 'sex', 'age', 'branches'],
  },
};

async function branchRows(db: Db, branchIds: string[], from: string, to: string) {
  const out = [];
  for (const b of (await db.query('SELECT id, name, timezone FROM branches WHERE id = ANY($1::uuid[]) ORDER BY name', [branchIds])).rows) {
    const r = await compare(db, { from, to, branchIds: [b.id], tz: b.timezone });
    out.push({ branch_id: b.id, branch: b.name, ...r });
  }
  return out.sort((a, b) => b.current.production - a.current.production).map((r, i) => ({ rank: i + 1, ...r }));
}

export async function intelligenceRoutes(app: FastifyInstance) {
  // ── KPIs (FR-KPI-01..03)
  const kpiQuery = z.object({
    from: ymd, to: ymd, branch_id: z.string().optional(), dentist_id: z.string().uuid().optional(), procedure_id: z.string().uuid().optional(),
  }).refine((q) => q.to >= q.from, 'to must be on or after from');

  app.get('/kpi', clinic({ module: KPI }, async (db, ctx, req) => {
    const q = kpiQuery.parse(req.query);
    let dentist = q.dentist_id ?? null;
    // FR-KPI-03: a dentist sees their own figures unless they also hold Group roll-up.
    const own = !ctx.isOwner && !ctx.modules.has(GRP) && await isDentist(db, ctx.userId);
    if (own) dentist = ctx.userId;
    const f: KpiFilter = { from: q.from, to: q.to, branchIds: branchScope(ctx, q.branch_id), dentistId: dentist, procedureId: q.procedure_id ?? null, tz: await tzOf(db, ctx.branchId) };
    return { filter: { ...q, dentist_id: dentist }, scope: own ? 'own' : 'all', ...(await compare(db, f)), series: await kpiSeries(db, f) };
  }));

  // FR-GRP-01: every branch side by side, ranked.
  app.get('/kpi/branches', clinic({ module: GRP }, async (db, ctx, req) => {
    const q = z.object({ from: ymd, to: ymd }).parse(req.query);
    const rows = await branchRows(db, ctx.visibleBranchIds, q.from, q.to);
    const total = await compare(db, { from: q.from, to: q.to, branchIds: ctx.visibleBranchIds, tz: await tzOf(db, ctx.branchId) });
    return { branches: rows, total };
  }));

  // FR-GRP-02: Excel (CSV) export of the branch table, and raw datasets for Power BI.
  app.get('/kpi/export', clinic({ module: GRP }, async (db, ctx, req, reply) => {
    const q = z.object({ from: ymd, to: ymd }).parse(req.query);
    const rows = await branchRows(db, ctx.visibleBranchIds, q.from, q.to);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'kpi.export', entity: 'tenant', entityId: ctx.tenantId, after: q });
    return csv(reply, `kpi-${q.from}-${q.to}`, ['rank', 'branch', ...KPI_KEYS, ...KPI_KEYS.map((k) => `${k}_change_pct`)],
      rows.map((r) => [r.rank, r.branch, ...KPI_KEYS.map((k) => r.current[k]), ...KPI_KEYS.map((k) => r.change[k])]));
  }));

  app.get('/export/:dataset', clinic({ module: GRP, ownerOnly: true }, async (db, ctx, req, reply) => {
    const { dataset } = req.params as { dataset: string };
    const ds = DATASETS[dataset];
    if (!ds) throw notFound('Unknown dataset');
    const q = z.object({ from: ymd, to: ymd }).parse(req.query);
    const rows = (await db.query(ds.sql, [q.from, `${q.to}T23:59:59.999Z`, ctx.visibleBranchIds])).rows;
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'data.export', entity: 'tenant', entityId: ctx.tenantId, after: { dataset, ...q, rows: rows.length } });
    return csv(reply, `${dataset}-${q.from}-${q.to}`, ds.cols, rows.map((r) => ds.cols.map((c) => (r[c] instanceof Date ? r[c].toISOString() : r[c]))));
  }));

  // Reporting API keys: shown once, stored as a hash, revocable.
  app.get('/api-keys', clinic({ module: GRP, ownerOnly: true }, async (db) => (await db.query(
    `SELECT k.id, k.name, k.prefix, k.scopes, k.created_at, k.last_used_at, k.revoked_at, u.name AS created_by
       FROM api_keys k JOIN users u ON u.id = k.created_by ORDER BY k.created_at DESC`)).rows));
  app.post('/api-keys', clinic({ module: GRP, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = z.object({ name: z.string().trim().min(2).max(80) }).parse(req.body);
    const key = `hk_${randomBytes(24).toString('base64url')}`;
    const row = (await db.query(`INSERT INTO api_keys (tenant_id, name, prefix, key_hash, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, prefix, scopes, created_at`,
      [ctx.tenantId, b.name, key.slice(0, 10), sha(key), ctx.userId])).rows[0];
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'api_key.create', entity: 'api_key', entityId: row.id, after: { name: b.name } });
    reply.status(201);
    return { ...row, key };
  }));
  app.delete('/api-keys/:id', clinic({ module: GRP, ownerOnly: true }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const r = (await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id', [id])).rows[0];
    if (!r) throw notFound('Key not found');
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'api_key.revoke', entity: 'api_key', entityId: id });
    return { ok: true };
  }));

  // ── Morning huddle (FR-HUD-01/02)
  app.get('/huddle', clinic({ module: HUD }, async (db, ctx, req) => {
    const q = z.object({ date: ymd.optional() }).parse(req.query);
    return huddle(db, ctx.branchId, q.date);
  }));
  app.get('/settings/huddle', clinic({ module: HUD, ownerOnly: true }, async (db) => {
    const t = (await db.query('SELECT huddle FROM tenants WHERE id = app_tenant()')).rows[0];
    const roles = (await db.query('SELECT id, name_ar, name_en FROM roles WHERE is_active ORDER BY is_owner DESC, name_en')).rows;
    return { ...t.huddle, available_roles: roles };
  }));
  app.put('/settings/huddle', clinic({ module: HUD, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ send: z.boolean(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), roles: z.array(z.string().uuid()).max(20) }).parse(req.body);
    const ok = (await db.query('SELECT count(*)::int AS n FROM roles WHERE id = ANY($1::uuid[])', [b.roles])).rows[0].n;
    if (ok !== b.roles.length) throw badRequest('invalid_role', 'Unknown role');
    if (b.send && !b.roles.length) throw badRequest('roles_required', 'Pick who receives the huddle');
    await db.query('UPDATE tenants SET huddle = $2 WHERE id = $1', [ctx.tenantId, JSON.stringify(b)]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.huddle', entity: 'tenant', entityId: ctx.tenantId, after: b });
    return b;
  }));

  // ── Missed treatment (FR-MIS-01/02)
  app.get('/missed', clinic({ module: MIS }, async (db, ctx, req) => {
    const q = z.object({ dentist_id: z.string().uuid().optional(), branch_id: z.string().optional() }).parse(req.query);
    return missedList(db, { branchIds: branchScope(ctx, q.branch_id), dentistId: q.dentist_id ?? null });
  }));
  app.post('/missed/:patientId/outreach', clinic({ module: MIS }, async (db, ctx, req, reply) => {
    const { patientId } = req.params as { patientId: string };
    const b = z.object({
      channel: z.enum(['whatsapp', 'sms', 'call']), outcome: z.enum(['no_answer', 'will_book', 'booked', 'not_now', 'declined']).optional(),
      note: z.string().max(500).optional(), plan_id: z.string().uuid().optional(),
    }).parse(req.body);
    const p = await visiblePatient(db, ctx, patientId);
    if (b.channel !== 'call') {
      if (!p.mobile) throw badRequest('no_mobile', 'The patient has no mobile number');
      const t = (await db.query('SELECT name, slug FROM tenants WHERE id = $1', [ctx.tenantId])).rows[0];
      const items = (await db.query(
        `SELECT string_agg(CASE WHEN $2 = 'en' THEN pr.name_en ELSE pr.name_ar END, '، ' ORDER BY pi.phase, pi.session) AS s
           FROM treatment_plans tp JOIN plan_items pi ON pi.option_id = coalesce(tp.accepted_option_id, (SELECT id FROM plan_options WHERE plan_id = tp.id AND position = 1))
           JOIN procedures pr ON pr.id = pi.procedure_id
          WHERE tp.patient_id = $1 AND tp.status IN ('presented', 'accepted') AND pi.status = 'planned' AND ($3::uuid IS NULL OR tp.id = $3)`,
        [patientId, p.locale, b.plan_id ?? null])).rows[0].s;
      await enqueue(db, { tenantId: ctx.tenantId, channel: b.channel, template: 'treatment_followup', recipient: p.mobile, patientId,
        payload: { locale: p.locale, first_name: p.first_name, clinic: t.name, items: items ?? '', book_link: `${config.publicWebUrl}/book/${t.slug}` } });
    }
    const row = (await db.query(
      `INSERT INTO treatment_outreach (tenant_id, patient_id, plan_id, channel, outcome, note, by_user) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, channel, outcome, at`,
      [ctx.tenantId, patientId, b.plan_id ?? null, b.channel, b.outcome ?? null, b.note ?? null, ctx.userId])).rows[0];
    reply.status(201);
    return row;
  }));

  // ── No-show settings, waitlist and smart fill (FR-NSH-01..03)
  const nsBody = z.object({ threshold: z.number().min(0.05).max(0.95), extra_reminder: z.boolean(), deposit: z.boolean(), deposit_amount: z.number().min(0).max(100_000) });
  app.get('/settings/noshow', clinic({ module: NS, ownerOnly: true }, async (db) => (await db.query('SELECT noshow FROM tenants WHERE id = app_tenant()')).rows[0].noshow));
  app.put('/settings/noshow', clinic({ module: NS, ownerOnly: true }, async (db, ctx, req) => {
    const b = nsBody.parse(req.body);
    if (b.deposit && b.deposit_amount <= 0) throw badRequest('deposit_amount_required', 'Set the deposit amount');
    await db.query('UPDATE tenants SET noshow = $2 WHERE id = $1', [ctx.tenantId, JSON.stringify(b)]);
    await audit(db, { tenantId: ctx.tenantId, actorKind: 'user', actorId: ctx.userId, action: 'settings.noshow', entity: 'tenant', entityId: ctx.tenantId, after: b });
    return b;
  }));

  app.get('/waitlist', clinic({ module: NS }, async (db, ctx) => (await db.query(
    `SELECT w.id, w.patient_id, p.first_name || ' ' || p.last_name AS patient, p.record_no, p.mobile IS NOT NULL AS has_mobile,
            w.dentist_id, u.name AS dentist, w.procedure_id, pr.name_ar AS procedure_ar, pr.name_en AS procedure_en,
            w.minutes, w.earliest::text, w.latest::text, w.note, w.created_at,
            (SELECT count(*) FROM slot_offer_sends s WHERE s.waitlist_id = w.id)::int AS offers
       FROM waitlist w JOIN patients p ON p.id = w.patient_id LEFT JOIN users u ON u.id = w.dentist_id LEFT JOIN procedures pr ON pr.id = w.procedure_id
      WHERE w.branch_id = $1 AND w.status = 'waiting' ORDER BY w.created_at`, [ctx.branchId])).rows));
  app.post('/waitlist', clinic({ module: NS }, async (db, ctx, req, reply) => {
    const b = z.object({
      patient_id: z.string().uuid(), dentist_id: z.string().uuid().nullable().optional(), procedure_id: z.string().uuid().nullable().optional(),
      minutes: z.number().int().min(5).max(480).optional(), earliest: ymd.optional(), latest: ymd.nullable().optional(), note: z.string().max(300).optional(),
    }).parse(req.body);
    await visiblePatient(db, ctx, b.patient_id);
    const minutes = b.minutes ?? (b.procedure_id ? (await db.query('SELECT default_minutes FROM procedures WHERE id = $1', [b.procedure_id])).rows[0]?.default_minutes : null) ?? 30;
    try {
      const row = (await db.query(
        `INSERT INTO waitlist (tenant_id, branch_id, patient_id, dentist_id, procedure_id, minutes, earliest, latest, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::date, current_date),$8,$9,$10) RETURNING id`,
        [ctx.tenantId, ctx.branchId, b.patient_id, b.dentist_id ?? null, b.procedure_id ?? null, minutes, b.earliest ?? null, b.latest ?? null, b.note ?? null, ctx.userId])).rows[0];
      reply.status(201);
      return row;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw conflict('already_waiting', 'This patient is already on the waitlist');
      throw e;
    }
  }));
  app.delete('/waitlist/:id', clinic({ module: NS }, async (db, ctx, req) => {
    const { id } = req.params as { id: string };
    const r = (await db.query(`UPDATE waitlist SET status = 'removed' WHERE id = $1 AND branch_id = $2 AND status = 'waiting' RETURNING id`, [id, ctx.branchId])).rows[0];
    if (!r) throw notFound('Not on the waitlist');
    return { ok: true };
  }));
  app.get('/slot-offers', clinic({ module: NS }, async (db, ctx) => (await db.query(
    `SELECT o.id, lower(o.during) AS starts_at, o.status, o.created_at, u.name AS dentist, o.chair,
            (SELECT count(*) FROM slot_offer_sends s WHERE s.offer_id = o.id)::int AS sent,
            (SELECT p.first_name || ' ' || p.last_name FROM waitlist w JOIN patients p ON p.id = w.patient_id WHERE w.id = o.taken_by) AS taken_by
       FROM slot_offers o JOIN users u ON u.id = o.dentist_id
      WHERE o.branch_id = $1 ORDER BY o.created_at DESC LIMIT 30`, [ctx.branchId])).rows));

  // ── Cash forecast and what-if (FR-FCS-01/02)
  const scenario = z.object({
    add_chairs: z.number().int().min(0).max(50).optional(), add_dentists: z.number().int().min(0).max(50).optional(),
    price_change_pct: z.number().min(-50).max(100).optional(), extra_cost_month: z.number().min(0).max(10_000_000).optional(),
    dentist_cost_month: z.number().min(0).max(10_000_000).optional(), chair_cost_month: z.number().min(0).max(10_000_000).optional(),
  });
  const fcScope = async (db: Db, ctx: ClinicCtx, branch?: string) => ({ branchIds: branchScope(ctx, branch ?? 'all'), tz: await tzOf(db, ctx.branchId) });

  app.get('/forecast', clinic({ module: FC, ownerOnly: true }, async (db, ctx, req) => {
    const q = z.object({ branch_id: z.string().optional(), compare: z.string().optional() }).parse(req.query);
    const ids = (q.compare ?? '').split(',').filter((x) => /^[0-9a-f-]{36}$/.test(x));
    const saved = (await db.query('SELECT id, name, params FROM forecast_scenarios ORDER BY created_at')).rows;
    const chosen = saved.filter((s) => ids.includes(s.id));
    const out = await runForecast(db, await fcScope(db, ctx, q.branch_id), [{ id: null, name: 'baseline', params: {} }, ...chosen]);
    return { ...out, scenarios: saved };
  }));
  app.post('/forecast/preview', clinic({ module: FC, ownerOnly: true }, async (db, ctx, req) => {
    const b = z.object({ branch_id: z.string().optional(), params: scenario }).parse(req.body);
    return runForecast(db, await fcScope(db, ctx, b.branch_id), [{ id: null, name: 'baseline', params: {} }, { id: null, name: 'preview', params: b.params }]);
  }));
  app.post('/forecast/scenarios', clinic({ module: FC, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = z.object({ name: z.string().trim().min(2).max(80), params: scenario }).parse(req.body);
    const row = (await db.query('INSERT INTO forecast_scenarios (tenant_id, name, params, created_by) VALUES ($1,$2,$3,$4) RETURNING id, name, params',
      [ctx.tenantId, b.name, JSON.stringify(b.params), ctx.userId])).rows[0];
    reply.status(201);
    return row;
  }));
  app.delete('/forecast/scenarios/:id', clinic({ module: FC, ownerOnly: true }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    if (!(await db.query('DELETE FROM forecast_scenarios WHERE id = $1', [id])).rowCount) throw notFound('Scenario not found');
    return { ok: true };
  }));
  app.get('/recurring-costs', clinic({ module: FC, ownerOnly: true }, async (db) => (await db.query(
    `SELECT c.id, c.label, c.amount::float, c.every, c.starts_on::text, c.ends_on::text, c.branch_id, b.name AS branch
       FROM recurring_costs c LEFT JOIN branches b ON b.id = c.branch_id ORDER BY c.amount DESC`)).rows));
  app.post('/recurring-costs', clinic({ module: FC, ownerOnly: true }, async (db, ctx, req, reply) => {
    const b = z.object({
      label: z.string().trim().min(2).max(80), amount: z.number().positive().max(100_000_000), every: z.enum(['week', 'month']).default('month'),
      starts_on: ymd.optional(), ends_on: ymd.nullable().optional(), branch_id: z.string().uuid().nullable().optional(),
    }).parse(req.body);
    if (b.branch_id && !ctx.visibleBranchIds.includes(b.branch_id)) throw badRequest('invalid_branch', 'Unknown branch');
    const row = (await db.query(
      `INSERT INTO recurring_costs (tenant_id, branch_id, label, amount, every, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5,coalesce($6::date, current_date),$7) RETURNING id`,
      [ctx.tenantId, b.branch_id ?? null, b.label, b.amount, b.every, b.starts_on ?? null, b.ends_on ?? null])).rows[0];
    reply.status(201);
    return row;
  }));
  app.delete('/recurring-costs/:id', clinic({ module: FC, ownerOnly: true }, async (db, _ctx, req) => {
    const { id } = req.params as { id: string };
    if (!(await db.query('DELETE FROM recurring_costs WHERE id = $1', [id])).rowCount) throw notFound('Cost not found');
    return { ok: true };
  }));
}

/** FR-NSH-03: the waiting patient's side of a slot offer. No sign-in: the token is the key. */
export async function publicSlotRoutes(app: FastifyInstance) {
  const find = (token: string) => withPlatform(async (db) => (await db.query(
    'SELECT offer_id, waitlist_id, tenant_id FROM slot_offer_sends WHERE token_hash = $1', [sha(token)])).rows[0]);
  const view = async (db: Db, offerId: string, waitlistId: string) => (await db.query(
    `SELECT o.*, lower(o.during) AS starts_at, upper(o.during) AS ends_at, b.name AS branch, b.timezone, t.name AS clinic, u.name AS dentist,
            p.first_name, p.locale, w.patient_id, w.status AS wait_status, s.answer, pr.name_ar AS procedure_ar, pr.name_en AS procedure_en
       FROM slot_offers o JOIN branches b ON b.id = o.branch_id JOIN tenants t ON t.id = o.tenant_id JOIN users u ON u.id = o.dentist_id
       JOIN slot_offer_sends s ON s.offer_id = o.id AND s.waitlist_id = $2 JOIN waitlist w ON w.id = s.waitlist_id JOIN patients p ON p.id = w.patient_id
       LEFT JOIN procedures pr ON pr.id = o.procedure_id
      WHERE o.id = $1`, [offerId, waitlistId])).rows[0];
  const shape = (v: Record<string, any>, mine: boolean) => {
    const late = new Date(v.starts_at).getTime() < Date.now() + 30 * 60_000;
    return {
      clinic: v.clinic, branch: v.branch, dentist: v.dentist, first_name: v.first_name, starts_at: v.starts_at, timezone: v.timezone,
      procedure_ar: v.procedure_ar, procedure_en: v.procedure_en,
      when: fmtVisit(new Date(v.starts_at), v.timezone, v.locale === 'en' ? 'en' : 'ar'),
      status: mine ? 'yours' : v.status !== 'open' || late ? 'taken' : v.answer === 'declined' ? 'declined' : 'open',
    };
  };

  app.get('/slot/:token', async (req) => {
    const { token } = req.params as { token: string };
    const s = await find(token);
    if (!s) throw notFound('This offer is not valid');
    return withTenant(s.tenant_id, async (db) => { const v = await view(db, s.offer_id, s.waitlist_id); return shape(v, v.taken_by === s.waitlist_id); });
  });

  app.post('/slot/:token', async (req) => {
    const { token } = req.params as { token: string };
    const b = z.object({ answer: z.enum(['accept', 'decline']) }).parse(req.body);
    rateLimit(`slot:${sha(token)}`, 10, 60 * 60_000);
    const s = await find(token);
    if (!s) throw notFound('This offer is not valid');
    return withTenant(s.tenant_id, async (db) => {
      // Row lock: two patients confirming at the same moment cannot both win.
      const o = (await db.query(`SELECT * FROM slot_offers WHERE id = $1 FOR UPDATE`, [s.offer_id])).rows[0];
      const v = await view(db, s.offer_id, s.waitlist_id);
      if (o.taken_by === s.waitlist_id) return shape(v, true);
      if (b.answer === 'decline') {
        await db.query(`UPDATE slot_offer_sends SET answer = 'declined', answered_at = now() WHERE offer_id = $1 AND waitlist_id = $2`, [s.offer_id, s.waitlist_id]);
        return { ...shape(v, false), status: 'declined' };
      }
      const late = new Date(v.starts_at).getTime() < Date.now() + 30 * 60_000;
      if (o.status !== 'open' || late || v.wait_status !== 'waiting') {
        await db.query(`UPDATE slot_offer_sends SET answer = 'too_late', answered_at = now() WHERE offer_id = $1 AND waitlist_id = $2`, [s.offer_id, s.waitlist_id]);
        if (o.status === 'open' && late) await db.query(`UPDATE slot_offers SET status = 'expired' WHERE id = $1`, [o.id]);
        throw conflict('slot_taken', 'Someone else took this time');
      }
      let apptId: string;
      try {
        apptId = (await db.query(
          `INSERT INTO appointments (tenant_id, branch_id, patient_id, dentist_id, chair, during, category, procedure_id, source, reply_token, waitlist_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'online',$9,$10) RETURNING id`,
          [o.tenant_id, o.branch_id, v.patient_id, o.dentist_id, o.chair, o.during, o.category, o.procedure_id, randomBytes(18).toString('base64url'), s.waitlist_id])).rows[0].id;
      } catch (e) {
        // The clinic booked the time by hand meanwhile.
        if ((e as { code?: string }).code === '23P01') { await db.query(`UPDATE slot_offers SET status = 'expired' WHERE id = $1`, [o.id]); throw conflict('slot_taken', 'Someone else took this time'); }
        throw e;
      }
      await db.query(`UPDATE slot_offers SET status = 'taken', taken_by = $2, appointment_id = $3 WHERE id = $1`, [o.id, s.waitlist_id, apptId]);
      await db.query(`UPDATE slot_offer_sends SET answer = 'accepted', answered_at = now() WHERE offer_id = $1 AND waitlist_id = $2`, [o.id, s.waitlist_id]);
      await db.query(`UPDATE waitlist SET status = 'booked' WHERE id = $1`, [s.waitlist_id]);
      await linkPatientToBranch(db, o.tenant_id, v.patient_id, o.branch_id);
      const ent = await tenantEntitlements(db, o.tenant_id);
      if (ent.modules.has('ENG-REM')) await scheduleVisitMessages(db, apptId);
      await audit(db, { tenantId: o.tenant_id, actorKind: 'patient', actorId: v.patient_id, action: 'appointment.book_waitlist', entity: 'appointment', entityId: apptId,
        after: { offer: o.id, starts_at: v.starts_at } });
      return shape({ ...v, status: 'taken' }, true);
    });
  });
}

/**
 * FR-GRP-02: read-only reporting API for BI tools. `Authorization: Bearer hk_...`.
 * The same figures as the dashboards; datasets carry no patient names or phone numbers.
 */
export async function reportingRoutes(app: FastifyInstance) {
  const keyCtx = async (auth: string | undefined) => {
    const key = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!key.startsWith('hk_')) throw unauthorized('API key required');
    rateLimit(`rep:${sha(key).slice(0, 16)}`, 120, 60_000);
    const k = await withPlatform(async (db) => (await db.query(
      `UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING tenant_id, scopes`, [sha(key)])).rows[0]);
    if (!k) throw unauthorized('Invalid API key');
    return k as { tenant_id: string; scopes: string[] };
  };
  const run = <T>(auth: string | undefined, fn: (db: Db, branchIds: string[], tz: string) => Promise<T>) => keyCtx(auth).then((k) => withTenant(k.tenant_id, async (db) => {
    const ent = await tenantEntitlements(db, k.tenant_id);
    if (!ent.modules.has(GRP) || ent.access === 'none') throw forbidden('module_not_subscribed', 'Your package does not include this module', { modules: [GRP] });
    const br = (await db.query('SELECT id, timezone FROM branches WHERE is_active ORDER BY created_at')).rows;
    return fn(db, br.map((b) => b.id), br[0]?.timezone ?? 'Africa/Cairo');
  }));
  const range = z.object({ from: ymd, to: ymd, branch_id: z.string().uuid().optional() });

  app.get('/branches', (req) => run(req.headers.authorization, async (db) => (await db.query('SELECT id, name, city, chairs, timezone FROM branches WHERE is_active ORDER BY name')).rows));
  app.get('/kpi', (req) => run(req.headers.authorization, async (db, all, tz) => {
    const q = range.parse(req.query);
    if (q.branch_id && !all.includes(q.branch_id)) throw notFound('Unknown branch');
    return compare(db, { from: q.from, to: q.to, branchIds: q.branch_id ? [q.branch_id] : all, tz });
  }));
  app.get('/kpi/branches', (req) => run(req.headers.authorization, async (db, all) => {
    const q = range.parse(req.query);
    return branchRows(db, all, q.from, q.to);
  }));
  app.get('/datasets/:dataset', (req) => run(req.headers.authorization, async (db, all) => {
    const { dataset } = req.params as { dataset: string };
    const ds = DATASETS[dataset];
    if (!ds) throw notFound('Unknown dataset');
    const q = range.extend({ limit: z.coerce.number().int().min(1).max(5000).default(1000), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const rows = (await db.query(`${ds.sql} LIMIT ${q.limit} OFFSET ${q.offset}`, [q.from, `${q.to}T23:59:59.999Z`, q.branch_id ? [q.branch_id] : all])).rows;
    return { dataset, columns: ds.cols, rows, next_offset: rows.length === q.limit ? q.offset + q.limit : null };
  }));
}

