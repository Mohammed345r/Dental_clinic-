/**
 * Practice intelligence queries (FRD domain 06): KPIs, the morning huddle, the missed-treatment list,
 * the cash forecast, no-show scoring at booking and smart fill of freed slots.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { withPlatform } from '../db/tx.js';
import { config } from '../config.js';
import { fmtVisit, wallClock, zonedToUtc } from '../domain/time.js';
import { birthdayToday, forecast, missedScore, noShowScore, recurringFlows, riskLevel, type Flow, type InKind, type OutKind, type Scenario } from '../domain/intelligence.js';
import { tenantEntitlements } from './access.js';
import { collectedBy } from './operations.js';
import { enqueue, type Channel } from './outbox.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => iso(new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000));

// ───────────────────────────── KPIs (FR-KPI-01/02)

export interface KpiFilter { from: string; to: string; branchIds: string[]; dentistId?: string | null; procedureId?: string | null; tz: string }

/** Open minutes per weekday for a branch: the span of its dentists' hours, or 9:00–17:00 Saturday to Thursday if none are set. */
async function openMinutes(db: Db, branchId: string, dentistId?: string | null) {
  const rows = (await db.query(
    `SELECT dp.user_id, dp.working_hours -> $1::text AS h FROM dentist_profiles dp
      WHERE ($2::uuid IS NULL OR dp.user_id = $2) AND dp.working_hours ? $1::text`, [branchId, dentistId ?? null])).rows;
  const span = new Map<number, { from: number; to: number; sum: number }>();
  const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); };
  for (const r of rows) for (const h of (r.h ?? []) as { day: number; from: string; to: string }[]) {
    const f = mins(h.from), t = mins(h.to);
    const cur = span.get(h.day) ?? { from: f, to: t, sum: 0 };
    span.set(h.day, { from: Math.min(cur.from, f), to: Math.max(cur.to, t), sum: cur.sum + (t - f) });
  }
  if (!span.size) return (dow: number) => (dentistId ? 0 : dow === 5 ? 0 : 480);
  // One dentist: their own hours. A branch: the opening span (every chair could be in use then).
  return (dow: number) => { const s = span.get(dow); return s ? (dentistId ? s.sum : s.to - s.from) : 0; };
}

export async function kpis(db: Db, f: KpiFilter) {
  const a = zonedToUtc(f.from, 0, f.tz), b = zonedToUtc(addDays(f.to, 1), 0, f.tz);
  const d = f.dentistId ?? null, p = f.procedureId ?? null, br = f.branchIds;

  const prod = (await db.query(
    `SELECT coalesce(sum(amount), 0)::float AS v, count(*)::int AS n FROM charges
      WHERE posted_at >= $1 AND posted_at < $2 AND branch_id = ANY($3::uuid[]) AND ($4::uuid IS NULL OR dentist_id = $4) AND ($5::uuid IS NULL OR procedure_id = $5)`,
    [a, b, br, d, p])).rows[0];

  let collections: number;
  if (!d && !p) {
    collections = num((await db.query(
      `SELECT (SELECT coalesce(sum(total), 0) FROM receipts WHERE received_at >= $1 AND received_at < $2 AND branch_id = ANY($3::uuid[]))
            + (SELECT coalesce(sum(cp.amount), 0) FROM claim_payments cp JOIN claims c ON c.id = cp.claim_id
                WHERE cp.paid_at >= $1::date AND cp.paid_at < $2::date AND c.branch_id = ANY($3::uuid[])) AS v`, [a, b, br])).rows[0].v);
  } else {
    // A dentist's or a procedure's collections: payments matched to its charges, oldest first.
    const ch = (await db.query(
      `SELECT id, patient_id FROM charges WHERE posted_at < $1 AND branch_id = ANY($2::uuid[]) AND ($3::uuid IS NULL OR dentist_id = $3) AND ($4::uuid IS NULL OR procedure_id = $4)`,
      [b, br, d, p])).rows;
    const pts = [...new Set(ch.map((c) => c.patient_id as string))];
    const [end, start] = [await collectedBy(db, pts, b.toISOString()), await collectedBy(db, pts, a.toISOString())];
    collections = ch.reduce((s, c) => s + (end.get(c.id) ?? 0) - (start.get(c.id) ?? 0), 0);
  }

  const newPatients = d
    ? (await db.query(
      `SELECT count(*)::int AS n FROM (SELECT DISTINCT ON (patient_id) patient_id, dentist_id, lower(during) AS at FROM appointments
          WHERE status = 'completed' AND branch_id = ANY($3::uuid[]) ORDER BY patient_id, lower(during)) f
        WHERE f.at >= $1 AND f.at < $2 AND f.dentist_id = $4`, [a, b, br, d])).rows[0].n
    : (await db.query(
      `SELECT count(*)::int AS n FROM patients p WHERE p.created_at >= $1 AND p.created_at < $2
          AND EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = p.id AND pb.branch_id = ANY($3::uuid[]))`, [a, b, br])).rows[0].n;

  const plans = (await db.query(
    `SELECT count(*) FILTER (WHERE tp.status IN ('accepted', 'completed'))::int AS accepted, count(*)::int AS total
       FROM treatment_plans tp
      WHERE tp.created_at >= $1 AND tp.created_at < $2 AND tp.branch_id = ANY($3::uuid[]) AND tp.status NOT IN ('draft', 'cancelled')
        AND ($4::uuid IS NULL OR tp.dentist_id = $4)
        AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM plan_options po JOIN plan_items pi ON pi.option_id = po.id WHERE po.plan_id = tp.id AND pi.procedure_id = $5))`,
    [a, b, br, d, p])).rows[0];

  const avg = (await db.query(
    `SELECT avg(v)::float AS v FROM (
       SELECT sum(pi.fee - pi.discount) AS v FROM treatment_plans tp JOIN plan_items pi ON pi.option_id = tp.accepted_option_id
        WHERE tp.accepted_at >= $1 AND tp.accepted_at < $2 AND tp.branch_id = ANY($3::uuid[]) AND ($4::uuid IS NULL OR tp.dentist_id = $4)
          AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM plan_items x WHERE x.option_id = tp.accepted_option_id AND x.procedure_id = $5))
        GROUP BY tp.id) s`, [a, b, br, d, p])).rows[0].v;

  const ap = (await db.query(
    `SELECT count(*) FILTER (WHERE status = 'no_show')::int AS no_show, count(*) FILTER (WHERE status IN ('completed', 'no_show'))::int AS finished,
            coalesce(sum(extract(epoch FROM upper(during) - lower(during)) / 60) FILTER (WHERE status NOT IN ('cancelled', 'no_show')), 0)::float AS minutes
       FROM appointments WHERE lower(during) >= $1 AND lower(during) < $2 AND branch_id = ANY($3::uuid[])
        AND ($4::uuid IS NULL OR dentist_id = $4) AND ($5::uuid IS NULL OR procedure_id = $5)`, [a, b, br, d, p])).rows[0];

  // Capacity: chairs × open minutes for each day (one dentist: their own hours on one chair).
  let capacity = 0;
  const days: number[] = [];
  for (let t = Date.parse(`${f.from}T12:00:00Z`); t <= Date.parse(`${f.to}T12:00:00Z`); t += 86_400_000) days.push(new Date(t).getUTCDay());
  for (const id of br) {
    const chairs = d ? 1 : num((await db.query('SELECT chairs FROM branches WHERE id = $1', [id])).rows[0]?.chairs);
    const open = await openMinutes(db, id, d);
    capacity += days.reduce((s, dow) => s + open(dow) * chairs, 0);
  }

  const recall = (await db.query(
    `SELECT count(*)::int AS due,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM appointments x WHERE x.patient_id = o.patient_id AND x.status <> 'cancelled'
                                             AND x.created_at >= o.send_after - interval '60 days' AND lower(x.during) < o.send_after + interval '60 days'))::int AS back
       FROM outbox o
      WHERE o.template = 'recall' AND o.status IN ('sent', 'cancelled') AND o.send_after >= $1 AND o.send_after < $2
        AND EXISTS (SELECT 1 FROM patient_branches pb WHERE pb.patient_id = o.patient_id AND pb.branch_id = ANY($3::uuid[]))`, [a, b, br])).rows[0];

  return {
    production: r2(num(prod.v)),
    collections: r2(collections),
    new_patients: newPatients as number,
    case_acceptance: plans.total ? Math.round((plans.accepted / plans.total) * 1000) / 10 : null,
    chair_utilisation: capacity ? Math.round((num(ap.minutes) / capacity) * 1000) / 10 : null,
    no_show_rate: ap.finished ? Math.round((ap.no_show / ap.finished) * 1000) / 10 : null,
    avg_treatment_value: avg === null ? null : r2(num(avg)),
    recall_rate: recall.due ? Math.round((recall.back / recall.due) * 1000) / 10 : null,
    procedures: prod.n as number,
  };
}

/** Production and collections by week (ranges up to 120 days) or month, for the trend line. */
export async function kpiSeries(db: Db, f: KpiFilter) {
  const days = Math.round((Date.parse(f.to) - Date.parse(f.from)) / 86_400_000) + 1;
  const unit = days > 120 ? 'month' : 'week';
  const a = zonedToUtc(f.from, 0, f.tz), b = zonedToUtc(addDays(f.to, 1), 0, f.tz);
  const rows = (await db.query(
    `SELECT to_char(date_trunc($6, posted_at AT TIME ZONE $7), 'YYYY-MM-DD') AS bucket, sum(amount)::float AS production FROM charges
      WHERE posted_at >= $1 AND posted_at < $2 AND branch_id = ANY($3::uuid[]) AND ($4::uuid IS NULL OR dentist_id = $4) AND ($5::uuid IS NULL OR procedure_id = $5)
      GROUP BY 1 ORDER BY 1`, [a, b, f.branchIds, f.dentistId ?? null, f.procedureId ?? null, unit, f.tz])).rows;
  const col = f.dentistId || f.procedureId ? [] : (await db.query(
    `SELECT to_char(date_trunc($4, received_at AT TIME ZONE $5), 'YYYY-MM-DD') AS bucket, sum(total)::float AS collections FROM receipts
      WHERE received_at >= $1 AND received_at < $2 AND branch_id = ANY($3::uuid[]) GROUP BY 1`, [a, b, f.branchIds, unit, f.tz])).rows;
  const map = new Map<string, { bucket: string; production: number; collections: number | null }>();
  for (const r of rows) map.set(r.bucket, { bucket: r.bucket, production: r2(r.production), collections: col.length || !(f.dentistId || f.procedureId) ? 0 : null });
  for (const r of col) map.set(r.bucket, { ...(map.get(r.bucket) ?? { bucket: r.bucket, production: 0, collections: 0 }), collections: r2(r.collections) });
  return { unit, points: [...map.values()].sort((x, y) => x.bucket.localeCompare(y.bucket)) };
}

// ───────────────────────────── huddle (FR-HUD-01)

export async function huddle(db: Db, branchId: string, day?: string) {
  const br = (await db.query('SELECT id, name, timezone FROM branches WHERE id = $1', [branchId])).rows[0];
  const date = day ?? wallClock(new Date(), br.timezone).ymd;
  const a = zonedToUtc(date, 0, br.timezone), b = zonedToUtc(addDays(date, 1), 0, br.timezone);
  const visits = (await db.query(
    `SELECT a.id, a.patient_id, lower(a.during) AS starts_at, a.status, a.noshow_risk, a.eligibility_id, a.chair,
            p.first_name || ' ' || p.last_name AS patient, p.record_no, p.birth_date::text AS birth_date, p.mobile,
            u.name AS dentist, pr.name_ar AS procedure_ar, pr.name_en AS procedure_en
       FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users u ON u.id = a.dentist_id LEFT JOIN procedures pr ON pr.id = a.procedure_id
      WHERE a.branch_id = $1 AND lower(a.during) >= $2 AND lower(a.during) < $3 AND a.status <> 'cancelled'
      ORDER BY lower(a.during)`, [branchId, a, b])).rows;
  const ids = [...new Set(visits.map((v) => v.patient_id as string))];
  const t = (await db.query('SELECT t.noshow FROM tenants t JOIN branches b ON b.tenant_id = t.id WHERE b.id = $1', [branchId])).rows[0];
  const threshold = num(t?.noshow?.threshold ?? 0.35);

  const bal = new Map((await db.query(
    `SELECT p.id, coalesce((SELECT sum(amount - insurance_share) FROM charges c WHERE c.patient_id = p.id), 0)
                - coalesce((SELECT sum(total) FROM invoices i WHERE i.patient_id = p.id AND i.kind = 'credit_note'), 0)
                - coalesce((SELECT sum(total) FROM receipts r WHERE r.patient_id = p.id), 0)
                + coalesce((SELECT sum(amount) FROM wallet_movements w WHERE w.patient_id = p.id AND w.kind = 'overpayment' AND w.status = 'posted'), 0) AS v
       FROM patients p WHERE p.id = ANY($1::uuid[])`, [ids])).rows.map((r) => [r.id, r2(num(r.v))]));
  const unsched = new Map((await db.query(
    `SELECT tp.patient_id, sum(pi.fee - pi.discount)::float AS v, count(*)::int AS n
       FROM treatment_plans tp JOIN plan_items pi ON pi.option_id = tp.accepted_option_id
      WHERE tp.patient_id = ANY($1::uuid[]) AND tp.status = 'accepted' AND pi.status = 'planned' GROUP BY tp.patient_id`, [ids])).rows.map((r) => [r.patient_id, { value: r2(r.v), items: r.n }]));
  const recall = new Set((await db.query(
    `SELECT DISTINCT o.patient_id FROM outbox o WHERE o.patient_id = ANY($1::uuid[]) AND o.template = 'recall' AND o.status = 'sent'
        AND NOT EXISTS (SELECT 1 FROM appointments x WHERE x.patient_id = o.patient_id AND x.created_at > o.send_after - interval '1 day' AND lower(x.during) < $2)`,
    [ids, a])).rows.map((r) => r.patient_id));
  const policies = new Map((await db.query(
    `SELECT patient_id, max(checked_at) AS checked FROM patient_policies WHERE patient_id = ANY($1::uuid[]) AND is_active GROUP BY patient_id`, [ids])).rows
    .map((r) => [r.patient_id, r.checked ? new Date(r.checked) : null]));
  const alerts = new Map((await db.query(
    `SELECT patient_id, array_agg(label ORDER BY severity DESC NULLS LAST) AS labels FROM medical_items
      WHERE patient_id = ANY($1::uuid[]) AND is_active AND (severity = 'high' OR kind = 'allergy') GROUP BY patient_id`, [ids])).rows.map((r) => [r.patient_id, r.labels as string[]]));

  const patients = visits.map((v) => {
    const pol = policies.has(v.patient_id);
    const checked = policies.get(v.patient_id);
    const fresh = checked && Date.now() - checked.getTime() < 30 * 86_400_000;
    return {
      appointment_id: v.id, patient_id: v.patient_id, patient: v.patient, record_no: v.record_no, starts_at: v.starts_at, status: v.status,
      dentist: v.dentist, chair: v.chair, procedure_ar: v.procedure_ar, procedure_en: v.procedure_en,
      balance: Math.max(0, bal.get(v.patient_id) ?? 0),
      unscheduled: unsched.get(v.patient_id) ?? null,
      recall_overdue: recall.has(v.patient_id),
      insurance_unverified: pol && !v.eligibility_id && !fresh,
      birthday: birthdayToday(v.birth_date, date),
      noshow: v.noshow_risk === null ? null : { score: num(v.noshow_risk), level: riskLevel(num(v.noshow_risk), threshold) },
      alerts: alerts.get(v.patient_id) ?? [],
    };
  });
  const sum = {
    visits: patients.length,
    owing: patients.filter((x) => x.balance > 0).length, owing_amount: r2(patients.reduce((s, x) => s + x.balance, 0)),
    unscheduled: patients.filter((x) => x.unscheduled).length, unscheduled_value: r2(patients.reduce((s, x) => s + (x.unscheduled?.value ?? 0), 0)),
    recall: patients.filter((x) => x.recall_overdue).length,
    insurance: patients.filter((x) => x.insurance_unverified).length,
    birthdays: patients.filter((x) => x.birthday).length,
    high_risk: patients.filter((x) => x.noshow?.level === 'high').length,
  };
  return { date, branch: br.name, summary: sum, patients };
}

/** FR-HUD-02: at the set time, the briefing goes by WhatsApp to the chosen roles, once a day per branch. */
export async function sendDueHuddles(now = new Date()) {
  return withPlatform(async (db) => {
    const tenants = (await db.query(`SELECT id, name, huddle FROM tenants WHERE (huddle->>'send')::boolean`)).rows;
    let sent = 0;
    for (const t of tenants) {
      const ent = await tenantEntitlements(db, t.id);
      if (!ent.modules.has('BI-HUDDLE') || ent.access === 'none') continue;
      const roles: string[] = t.huddle.roles ?? [];
      if (!roles.length) continue;
      const [hh, mm] = String(t.huddle.time ?? '08:00').split(':').map(Number);
      for (const br of (await db.query('SELECT id, name, timezone FROM branches WHERE tenant_id = $1 AND is_active', [t.id])).rows) {
        const wc = wallClock(now, br.timezone);
        if (wc.minutes < hh * 60 + mm) continue;
        const claimed = (await db.query(`INSERT INTO huddle_sends (tenant_id, branch_id, day) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING day`, [t.id, br.id, wc.ymd])).rowCount;
        if (!claimed) continue;
        const h = await huddle(db, br.id, wc.ymd);
        const to = (await db.query(
          `SELECT DISTINCT u.mobile, u.locale FROM user_branch_roles ubr JOIN users u ON u.id = ubr.user_id
            WHERE ubr.branch_id = $1 AND ubr.role_id = ANY($2::uuid[]) AND u.is_active AND u.mobile IS NOT NULL`, [br.id, roles])).rows;
        const s = h.summary;
        const lines_ar = [`${s.visits} زيارة النهارده`, s.owing && `${s.owing} عليهم فلوس (${s.owing_amount})`, s.unscheduled && `${s.unscheduled} عندهم علاج مش متحجز`,
          s.recall && `${s.recall} فات ميعاد متابعتهم`, s.insurance && `${s.insurance} تأمينهم مش متراجع`, s.birthdays && `${s.birthdays} عيد ميلادهم النهارده`,
          s.high_risk && `${s.high_risk} احتمال غيابهم عالي`].filter(Boolean).join('\n');
        const lines_en = [`${s.visits} visits today`, s.owing && `${s.owing} owe money (${s.owing_amount})`, s.unscheduled && `${s.unscheduled} have unscheduled treatment`,
          s.recall && `${s.recall} overdue for recall`, s.insurance && `${s.insurance} insurance not verified`, s.birthdays && `${s.birthdays} birthdays today`,
          s.high_risk && `${s.high_risk} at high risk of not coming`].filter(Boolean).join('\n');
        for (const u of to) {
          await enqueue(db, { tenantId: t.id, channel: 'whatsapp', template: 'huddle', recipient: u.mobile,
            payload: { locale: u.locale, branch: br.name, date: wc.ymd, lines_ar, lines_en, link: `${config.publicWebUrl}/huddle` } });
        }
        await db.query('UPDATE huddle_sends SET recipients = $3 WHERE branch_id = $1 AND day = $2', [br.id, wc.ymd, to.length]);
        sent++;
      }
    }
    return sent;
  });
}

// ───────────────────────────── missed treatment (FR-MIS-01)

export async function missedList(db: Db, f: { branchIds: string[]; dentistId?: string | null; limit?: number }) {
  const rows = (await db.query(
    `SELECT tp.id AS plan_id, tp.title, tp.status, tp.patient_id, tp.dentist_id, u.name AS dentist,
            coalesce(tp.accepted_at, tp.created_at) AS since, p.first_name || ' ' || p.last_name AS patient, p.record_no, p.mobile,
            sum(pi.fee - pi.discount)::float AS value, array_agg(DISTINCT pr.category) AS categories,
            array_agg(pr.name_ar ORDER BY pi.phase, pi.session) AS items_ar, array_agg(pr.name_en ORDER BY pi.phase, pi.session) AS items_en,
            (SELECT count(*) FROM appointments x WHERE x.patient_id = tp.patient_id AND x.status = 'completed')::int AS completed_visits,
            o.outcome AS last_outcome, o.at AS last_contact, o.channel AS last_channel
       FROM treatment_plans tp
       JOIN patients p ON p.id = tp.patient_id AND p.is_active
       JOIN users u ON u.id = tp.dentist_id
       JOIN plan_options po ON po.plan_id = tp.id AND (tp.accepted_option_id IS NULL OR po.id = tp.accepted_option_id)
       JOIN plan_items pi ON pi.option_id = po.id AND pi.status = 'planned'
       JOIN procedures pr ON pr.id = pi.procedure_id
       LEFT JOIN LATERAL (SELECT outcome, at, channel FROM treatment_outreach t WHERE t.patient_id = tp.patient_id ORDER BY at DESC LIMIT 1) o ON true
      WHERE tp.status IN ('presented', 'accepted') AND tp.branch_id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR tp.dentist_id = $2)
        AND (tp.status = 'accepted' OR po.position = 1)
        AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = tp.patient_id AND a.status IN ('booked', 'confirmed', 'arrived', 'in_chair') AND lower(a.during) > now() - interval '1 hour')
      GROUP BY tp.id, u.name, p.id, o.outcome, o.at, o.channel`, [f.branchIds, f.dentistId ?? null])).rows;
  const out = rows.map((r) => {
    const days = Math.floor((Date.now() - new Date(r.since).getTime()) / 86_400_000);
    const s = missedScore({ value: r2(r.value), categories: r.categories, plan_status: r.status, days_since: days, completed_visits: r.completed_visits, last_outcome: r.last_outcome });
    return { ...r, value: r2(r.value), days_since: days, ...s, mobile: undefined, has_mobile: !!r.mobile };
  }).sort((x, y) => y.rank - x.rank);
  return out.slice(0, f.limit ?? 200);
}

// ───────────────────────────── no-show at booking (FR-NSH-01/02)

/** Scores a new booking and takes the clinic's chosen actions for high risk: one more reminder, a deposit link. */
export async function afterBooking(db: Db, appointmentId: string, ent: { modules: Set<string> }) {
  if (!ent.modules.has('BI-NOSHOW')) return null;
  const a = (await db.query(
    `SELECT a.id, a.tenant_id, a.patient_id, a.branch_id, a.source, a.created_at, lower(a.during) AS starts_at, b.timezone, t.noshow, t.name AS clinic, t.currency,
            p.first_name, p.mobile, p.locale, u.name AS dentist, t.reminder_hours, t.reminder_channel
       FROM appointments a JOIN branches b ON b.id = a.branch_id JOIN tenants t ON t.id = a.tenant_id JOIN patients p ON p.id = a.patient_id JOIN users u ON u.id = a.dentist_id
      WHERE a.id = $1`, [appointmentId])).rows[0];
  if (!a) return null;
  const h = (await db.query(
    `SELECT count(*) FILTER (WHERE status = 'no_show')::int AS no_shows, count(*) FILTER (WHERE status IN ('completed', 'no_show'))::int AS finished,
            count(*) FILTER (WHERE status = 'cancelled'
                               AND EXISTS (SELECT 1 FROM audit_log al WHERE al.entity_id = appointments.id::text AND al.action = 'appointment.cancelled'
                                             AND al.at > lower(appointments.during) - interval '24 hours'))::int AS late_cancels
       FROM appointments WHERE patient_id = $1 AND id <> $2`, [a.patient_id, a.id])).rows[0];
  const start = new Date(a.starts_at);
  const wc = wallClock(start, a.timezone);
  const s = noShowScore({
    no_shows: h.no_shows, finished: h.finished, late_cancels: h.late_cancels,
    lead_days: Math.max(0, (start.getTime() - new Date(a.created_at).getTime()) / 86_400_000),
    weekday: new Date(`${wc.ymd}T12:00:00Z`).getUTCDay(), hour: Math.floor(wc.minutes / 60), source: a.source,
  });
  await db.query('UPDATE appointments SET noshow_risk = $2, noshow_factors = $3 WHERE id = $1', [a.id, s.score, JSON.stringify({ model: s.model, factors: s.factors })]);
  const cfg = a.noshow ?? {};
  const high = s.score >= num(cfg.threshold ?? 0.35);
  const actions: string[] = [];
  if (high && a.mobile) {
    const when = fmtVisit(start, a.timezone, a.locale === 'en' ? 'en' : 'ar');
    // One more reminder three hours before, unless the clinic's own reminders already cover it.
    const at = start.getTime() - 3 * 3_600_000;
    if (cfg.extra_reminder !== false && ent.modules.has('ENG-REM') && at > Date.now() + 10 * 60_000 && !(a.reminder_hours as number[]).includes(3)) {
      const tok = (await db.query('SELECT reply_token FROM appointments WHERE id = $1', [a.id])).rows[0].reply_token;
      await enqueue(db, { tenantId: a.tenant_id, channel: a.reminder_channel as Channel, template: 'appt_reminder', recipient: a.mobile, patientId: a.patient_id, appointmentId: a.id,
        payload: { locale: a.locale, first_name: a.first_name, clinic: a.clinic, dentist: a.dentist, when, hours: 3, link: tok ? `${config.publicWebUrl}/r/${tok}` : undefined }, sendAfter: new Date(at) });
      actions.push('extra_reminder');
    }
    if (cfg.deposit && num(cfg.deposit_amount) > 0 && ent.modules.has('RCM-EINV')) {
      const token = randomBytes(24).toString('base64url');
      const creator = (await db.query('SELECT coalesce($2::uuid, (SELECT id FROM users WHERE tenant_id = $1 AND is_owner LIMIT 1)) AS id',
        [a.tenant_id, (await db.query('SELECT created_by FROM appointments WHERE id = $1', [a.id])).rows[0].created_by])).rows[0].id;
      await db.query(
        `INSERT INTO payment_links (tenant_id, token_hash, patient_id, branch_id, amount, note, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, least($8::timestamptz, now() + interval '7 days'))`,
        [a.tenant_id, sha(token), a.patient_id, a.branch_id, num(cfg.deposit_amount), `deposit:${a.id}`, creator, start]);
      await enqueue(db, { tenantId: a.tenant_id, channel: 'whatsapp', template: 'deposit_request', recipient: a.mobile, patientId: a.patient_id,
        payload: { locale: a.locale, first_name: a.first_name, clinic: a.clinic, when, amount: `${num(cfg.deposit_amount)} ${a.currency}`, token } });
      actions.push('deposit');
    }
  }
  return { ...s, high, actions };
}

// ───────────────────────────── smart fill (FR-NSH-03)

/**
 * A visit in the future was cancelled: offer its time to up to five waiting patients whose window
 * covers the day and who can see that dentist (or any). The first to confirm books it.
 */
export async function offerFreedSlot(db: Db, appointmentId: string) {
  const a = (await db.query(
    `SELECT a.*, lower(a.during) AS starts_at, upper(a.during) AS ends_at, b.timezone, t.name AS clinic, u.name AS dentist
       FROM appointments a JOIN branches b ON b.id = a.branch_id JOIN tenants t ON t.id = a.tenant_id JOIN users u ON u.id = a.dentist_id WHERE a.id = $1`, [appointmentId])).rows[0];
  if (!a || new Date(a.starts_at).getTime() < Date.now() + 2 * 3_600_000) return null;
  const ent = await tenantEntitlements(db, a.tenant_id);
  if (!ent.modules.has('BI-NOSHOW')) return null;
  const day = wallClock(new Date(a.starts_at), a.timezone).ymd;
  const mins = (new Date(a.ends_at).getTime() - new Date(a.starts_at).getTime()) / 60_000;
  const wait = (await db.query(
    `SELECT w.id, w.patient_id, p.first_name, p.mobile, p.locale FROM waitlist w JOIN patients p ON p.id = w.patient_id
      WHERE w.branch_id = $1 AND w.status = 'waiting' AND p.mobile IS NOT NULL AND p.id <> $2
        AND w.earliest <= $3::date AND (w.latest IS NULL OR w.latest >= $3::date)
        AND (w.dentist_id IS NULL OR w.dentist_id = $4) AND w.minutes <= $5
        AND NOT EXISTS (SELECT 1 FROM appointments x WHERE x.patient_id = w.patient_id AND x.status IN ('booked', 'confirmed') AND lower(x.during) > now() AND lower(x.during) <= $6)
      ORDER BY w.created_at LIMIT 5`, [a.branch_id, a.patient_id, day, a.dentist_id, mins, a.starts_at])).rows;
  if (!wait.length) return null;
  const offer = (await db.query(
    `INSERT INTO slot_offers (tenant_id, branch_id, freed_from, dentist_id, chair, during, category, procedure_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [a.tenant_id, a.branch_id, a.id, a.dentist_id, a.chair, a.during, a.category, a.procedure_id])).rows[0];
  for (const w of wait) {
    const token = randomBytes(18).toString('base64url');
    await db.query('INSERT INTO slot_offer_sends (offer_id, waitlist_id, tenant_id, token_hash) VALUES ($1,$2,$3,$4)', [offer.id, w.id, a.tenant_id, sha(token)]);
    await enqueue(db, { tenantId: a.tenant_id, channel: 'whatsapp', template: 'slot_offer', recipient: w.mobile, patientId: w.patient_id,
      payload: { locale: w.locale, first_name: w.first_name, clinic: a.clinic, dentist: a.dentist, when: fmtVisit(new Date(a.starts_at), a.timezone, w.locale === 'en' ? 'en' : 'ar'), token } });
  }
  return { offer_id: offer.id, sent: wait.length };
}

// ───────────────────────────── cash forecast (FR-FCS-01)

export async function forecastInputs(db: Db, f: { branchIds: string[]; tz: string; weeks?: number }) {
  const weeks = f.weeks ?? 52;
  const today = wallClock(new Date(), f.tz).ymd;
  const start = addDays(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 1) % 7)); // weeks start on Saturday
  const horizon = zonedToUtc(addDays(start, weeks * 7), 0, f.tz);
  const br = f.branchIds;
  const inflows: Record<InKind, Flow[]> = { appointments: [], plans: [], ortho: [], insurance: [], run_rate: [] };
  const outflows: Record<OutKind, Flow[]> = { recurring: [], lab: [], scenario: [] };

  // Average value of a completed visit over 90 days: the fallback for a booking with no procedure.
  const visitValue = num((await db.query(
    `SELECT coalesce(sum(c.amount) / nullif((SELECT count(*) FROM appointments a WHERE a.status = 'completed' AND a.branch_id = ANY($1::uuid[]) AND lower(a.during) > now() - interval '90 days'), 0), 0)::float AS v
       FROM charges c WHERE c.branch_id = ANY($1::uuid[]) AND c.posted_at > now() - interval '90 days' AND c.ortho_contract_id IS NULL`, [br])).rows[0].v);
  for (const r of (await db.query(
    `SELECT lower(a.during) AS at, coalesce(pl.price, $3) AS v, coalesce(a.noshow_risk, 0.1) AS risk
       FROM appointments a LEFT JOIN price_list pl ON pl.branch_id = a.branch_id AND pl.procedure_id = a.procedure_id
      WHERE a.branch_id = ANY($1::uuid[]) AND a.status IN ('booked', 'confirmed') AND lower(a.during) > now() AND lower(a.during) < $2`,
    [br, horizon, visitValue])).rows) {
    inflows.appointments.push({ date: iso(new Date(r.at)), amount: r2(num(r.v) * (1 - num(r.risk))) });
  }
  // Accepted treatment not done and not booked: paid over the next twelve weeks, 85% of it.
  const plans = (await db.query(
    `SELECT coalesce(sum(pi.fee - pi.discount), 0)::float AS v FROM treatment_plans tp JOIN plan_items pi ON pi.option_id = tp.accepted_option_id
      WHERE tp.status = 'accepted' AND pi.status = 'planned' AND tp.branch_id = ANY($1::uuid[])`, [br])).rows[0].v;
  for (let w = 0; w < 12; w++) inflows.plans.push({ date: addDays(start, w * 7 + 3), amount: r2((num(plans) * 0.85) / 12) });
  // Ortho instalments not yet billed, on their due dates.
  for (const r of (await db.query(
    `SELECT i.due_date::text AS d, i.amount::float AS v FROM ortho_instalments i JOIN ortho_contracts c ON c.id = i.contract_id
      WHERE c.status = 'active' AND c.branch_id = ANY($1::uuid[]) AND i.charge_id IS NULL AND i.due_date < $2::date`, [br, iso(horizon)])).rows) {
    inflows.ortho.push({ date: r.d, amount: r2(r.v) });
  }
  // Insurance receivables: what is claimed and not paid, 30 days after submission (next week if already late).
  for (const r of (await db.query(
    `SELECT submitted_at, (coalesce(approved, claimed) - paid)::float AS v FROM claims
      WHERE kind = 'claim' AND status IN ('submitted', 'approved', 'partial', 'appealed') AND branch_id = ANY($1::uuid[]) AND coalesce(approved, claimed) > paid`, [br])).rows) {
    const due = new Date(new Date(r.submitted_at ?? Date.now()).getTime() + 30 * 86_400_000);
    inflows.insurance.push({ date: due.getTime() < Date.now() ? addDays(today, 7) : iso(due), amount: r2(r.v) });
  }
  // Run rate: the usual weekly collections over twelve weeks, less ortho instalments (those are counted above).
  const rr = (await db.query(
    `SELECT (SELECT coalesce(sum(total), 0) FROM receipts WHERE branch_id = ANY($1::uuid[]) AND received_at > now() - interval '84 days')::float
          - (SELECT coalesce(sum(amount), 0) FROM charges WHERE branch_id = ANY($1::uuid[]) AND ortho_contract_id IS NOT NULL AND posted_at > now() - interval '84 days')::float AS v`, [br])).rows[0].v;
  const run_rate = r2(Math.max(0, num(rr)) / 12);

  for (const c of (await db.query(
    `SELECT amount::float, every, starts_on::text, ends_on::text FROM recurring_costs WHERE branch_id IS NULL OR branch_id = ANY($1::uuid[])`, [br])).rows) {
    outflows.recurring.push(...recurringFlows({ amount: c.amount, every: c.every, starts_on: c.starts_on, ends_on: c.ends_on }, start, weeks));
  }
  for (const r of (await db.query(
    `SELECT coalesce(due_date, current_date + 7)::text AS d, cost::float AS v FROM lab_cases
      WHERE status IN ('sent', 'at_lab', 'returned') AND cost > 0 AND branch_id = ANY($1::uuid[])`, [br])).rows) {
    outflows.lab.push({ date: r.d < today ? today : r.d, amount: r2(r.v) });
  }
  const cap = (await db.query(
    `SELECT coalesce(sum(chairs), 0)::int AS chairs,
            (SELECT count(DISTINCT ubr.user_id) FROM user_branch_roles ubr JOIN dentist_profiles dp ON dp.user_id = ubr.user_id JOIN users u ON u.id = ubr.user_id
              WHERE ubr.branch_id = ANY($1::uuid[]) AND u.is_active)::int AS dentists
       FROM branches WHERE id = ANY($1::uuid[])`, [br])).rows[0];
  return { input: { start, weeks, inflows, outflows, run_rate, opening: 0 }, capacity: { chairs: cap.chairs, dentists: cap.dentists } };
}

export async function runForecast(db: Db, f: { branchIds: string[]; tz: string }, scenarios: { id: string | null; name: string; params: Scenario }[]) {
  const { input, capacity } = await forecastInputs(db, f);
  return {
    start: input.start, run_rate: input.run_rate, capacity,
    results: scenarios.map((s) => ({ id: s.id, name: s.name, params: s.params, ...forecast(input, s.params, capacity) })),
  };
}
