/**
 * Clinic home, laid out as the design system's ClinicDashboard: four figure cards, today's chairs
 * one row per dentist, the patient in the chair on the jaw overview, and who is waiting.
 * Each figure shows only to users with its module (the API returns null otherwise).
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { warmToday } from '../offline';
import { api } from '../api';
import { useApp } from '../app-context';
import { Icon } from '../icons';
import { fmtTime, minutesIn, ymdIn, zonedToUtc, type Key } from '../i18n';
import { JawOverview, jawMarks, type ChartEntry, type JawMark } from '../odontogram';
import type { Appt } from './Schedule';

interface Dash {
  today: { total: number; done: number; here: number; coming: number } | null;
  revenue: { month: string; amount: number; previous: number; series: number[] } | null;
  plans: { accepted: number; declined: number; waiting: number; rate: number | null } | null;
  owing: { patients: number; amount: number } | null;
  lab?: { open: number; overdue: number; fit_soon: number } | null;
}
interface Dentist { id: string; name: string; specialty: string | null }

const TONE: Record<string, string> = {
  checkup: 'sky', restorative: 'sky', endo: 'sky', hygiene: 'mint', pediatric: 'mint', cosmetic: 'mint',
  surgery: 'amber', prosthetic: 'violet', ortho: 'violet',
};
const initials = (s: string) => s.replace(/^د\.\s*|^Dr\.?\s*/i, '').split(' ').map((w) => w[0]).slice(0, 2).join('');
const hm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
const addDay = (ymd: string) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

export function HomePage() {
  const { me, t, locale, can, money, fail, readOnly, toast } = useApp();
  const m = me!;
  const tz = m.branch.timezone;
  const nav = useNavigate();
  const [dash, setDash] = useState<Dash | null>(null);
  const [appts, setAppts] = useState<Appt[]>([]);
  const [queue, setQueue] = useState<Appt[]>([]);
  const [dentists, setDentists] = useState<Dentist[]>([]);
  const [chart, setChart] = useState<ChartEntry[] | null>(null);
  const [q, setQ] = useState('');
  const [refunds, setRefunds] = useState<{ id: string; patient_id: string; patient_name: string; amount: number; refund_method: string; note: string; created_by_name: string }[]>([]);
  const loadRefunds = () => { if (m.user.is_owner && can('LOY-WALLET')) api<typeof refunds>('/clinic/wallet/refunds').then(setRefunds).catch(() => setRefunds([])); };
  useEffect(loadRefunds, [m.branch.id]);
  async function decide(id: string, approve: boolean) {
    try { await api(`/clinic/wallet/refunds/${id}/decide`, { method: 'POST', body: { approve } }); toast(t('saved')); } catch (e) { fail(e); }
    loadRefunds();
  }
  const [, setTick] = useState(0);
  const sched = can('OPS-SCHED');

  useEffect(() => {
    (async () => {
      try {
        setDash(await api<Dash>('/clinic/dashboard'));
        if (!sched) return;
        const day = ymdIn(new Date(), tz);
        const [a, w, d] = await Promise.all([
          api<Appt[]>(`/clinic/schedule/appointments?from=${zonedToUtc(day, '00:00', tz).toISOString()}&to=${zonedToUtc(addDay(day), '00:00', tz).toISOString()}`),
          api<Appt[]>('/clinic/schedule/queue'),
          api<Dentist[]>('/clinic/schedule/dentists'),
        ]);
        setAppts(a.filter((x) => x.status !== 'cancelled')); setQueue(w); setDentists(d);
        warmToday(a.filter((x) => x.status !== 'cancelled').map((x) => x.patient_id), can);
      } catch (e) { fail(e); }
    })();
    const h = setInterval(() => setTick((x) => x + 1), 60_000);
    return () => clearInterval(h);
  }, [m.branch.id]);

  // The patient in the chair: the one seated most recently.
  const seated = appts.filter((a) => a.status === 'in_chair').sort((a, b) => b.starts_at.localeCompare(a.starts_at))[0] ?? null;
  useEffect(() => {
    setChart(null);
    if (seated && can('CLN-ODO')) api<{ entries: ChartEntry[] }>(`/clinic/patients/${seated.patient_id}/chart`).then((r) => setChart(r.entries)).catch(() => setChart([]));
  }, [seated?.id]);
  // The tooth being treated now: a planned tooth for the visit's procedure, when the chart has one.
  const nowTooth = seated && chart ? chart.find((e) => e.state === 'planned' && e.procedure_id && e.procedure_id === seated.procedure_id)?.tooth ?? null : null;
  const marks = useMemo(() => (chart ? jawMarks(chart, nowTooth) : {}), [chart, nowTooth]);
  const has = (k: JawMark) => Object.values(marks).includes(k);

  // Timeline axis: the day's visits, at least 9:00–13:00, in whole hours.
  const [from, to] = useMemo(() => {
    let lo = 9 * 60, hi = 13 * 60;
    for (const a of appts) { lo = Math.min(lo, minutesIn(a.starts_at, tz)); hi = Math.max(hi, minutesIn(a.ends_at, tz) || 24 * 60); }
    return [Math.floor(lo / 60) * 60, Math.min(24 * 60, Math.ceil(hi / 60) * 60)];
  }, [appts]);
  const span = to - from;
  const pct = (x: number) => `${(((x - from) / span) * 100).toFixed(3)}%`;
  const hours = Array.from({ length: span / 60 }, (_, i) => from + i * 60);
  const nowMin = minutesIn(new Date(), tz);
  const rows = dentists.map((d) => ({ d, items: appts.filter((a) => a.dentist_id === d.id) })).filter((r) => r.items.length || dentists.length <= 4);

  // Waiting row: who arrived, then who is due next and not here yet.
  const next = appts.filter((a) => ['booked', 'confirmed'].includes(a.status) && minutesIn(a.starts_at, tz) >= nowMin - 30)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const waitRow = [...queue, ...next].slice(0, 4);

  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(new Date()));
  const today = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz }).format(new Date());
  const monthName = (ym: string) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', { month: 'long', timeZone: 'UTC' }).format(new Date(`${ym}-15T12:00:00Z`));
  const prevMonth = (ym: string) => { const d = new Date(`${ym}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };

  function search(e: FormEvent) { e.preventDefault(); nav(`/patients${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`); }
  const r = dash?.revenue;
  const change = r && r.previous > 0 ? Math.round(((r.amount - r.previous) / r.previous) * 100) : null;
  const maxBar = r ? Math.max(...r.series, 1) : 1;

  return (
    <>
      <header className="top">
        <div className="grow"><h1>{t(hour < 12 ? 'morning' : 'evening')} {m.user.name}</h1><p>{today}</p></div>
        {can('PLT-HIS') && (
          <form className="field" role="search" onSubmit={search}>
            <Icon name="search" size="sm" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('searchAny')} aria-label={t('searchAny')} />
          </form>
        )}
        {sched && <Link to="/schedule?book=1" className={`btn btn-ink ${readOnly ? 'disabled' : ''}`} aria-disabled={readOnly}><Icon name="plus" size="sm" />{t('newAppt')}</Link>}
      </header>

      {m.user.is_owner && <SetupCard />}

      {refunds.length > 0 && (
        <section className="card stack" aria-label={t('refundsWaiting')}>
          <div className="row"><h3 className="card-t grow">{t('refundsWaiting')}</h3><span className="chip chip-warning">{refunds.length}</span></div>
          <div className="rows">{refunds.map((r) => (
            <div key={r.id} className="row">
              <div className="grow"><Link to={`/patients/${r.patient_id}?tab=billing`}><b>{r.patient_name}</b></Link>
                <span className="muted small" style={{ display: 'block' }}>{t(`m_${r.refund_method}` as Key)} · {r.note} · {r.created_by_name}</span></div>
              <b className="num">{money(-r.amount)}</b>
              <button className="btn btn-sm btn-outline danger-t" disabled={readOnly} onClick={() => decide(r.id, false)}>{t('reject')}</button>
              <button className="btn btn-sm btn-ink" disabled={readOnly} onClick={() => decide(r.id, true)}>{t('approve')} {money(-r.amount)}</button>
            </div>
          ))}</div>
        </section>
      )}

      {dash?.lab && dash.lab.overdue + dash.lab.fit_soon > 0 && (
        <div className="banner warning" role="status">
          <Icon name="tooth" size="sm" />
          <b className="grow">{t('lab_alert')}</b>
          {dash.lab.overdue > 0 && <span className="chip chip-danger">{t('lf_overdue')} {dash.lab.overdue}</span>}
          {dash.lab.fit_soon > 0 && <span className="chip chip-warning">{t('lf_fit_soon')} {dash.lab.fit_soon}</span>}
          <Link to="/lab?status=late" className="btn btn-sm btn-outline">{t('lab_review')}</Link>
        </div>
      )}

      <div className="bento">
        {dash?.today && (
          <div className="card mint k c3">
            <h3 className="card-t">{t('todayAppts')}</h3>
            <div className="fig num">{dash.today.total}</div>
            <div className="split">
              <div><b className="num">{dash.today.done}</b>{t('doneShort')}</div>
              <div><b className="num">{dash.today.here}</b>{t('inClinic')}</div>
              <div><b className="num">{dash.today.coming}</b>{t('stillComing')}</div>
            </div>
          </div>
        )}
        {r && (
          <div className="card k c3">
            <h3 className="card-t">{t('revenueOf')} {monthName(r.month)}</h3>
            <div className="fig num">{money(r.amount)}</div>
            <div className="ft">
              {change === null ? <span className="muted">{t('noPrevious')}</span> : (
                <><span className="link" style={{ textDecoration: 'none' }}>{t(change >= 0 ? 'upBy' : 'downBy')} <span dir="ltr">{Math.abs(change)}%</span></span>{' '}
                  <span className="muted">{t('fromMonth')} {monthName(prevMonth(r.month))}</span></>
              )}
            </div>
            <div className="bars" aria-hidden="true">
              {r.series.map((v, i) => <i key={i} className={i === r.series.length - 1 ? 'on' : ''} style={{ height: `${Math.max(8, (v / maxBar) * 100)}%` }} />)}
            </div>
          </div>
        )}
        {dash?.plans && (
          <div className="card k c3">
            <h3 className="card-t">{t('plansAccepted')}</h3>
            <div className="fig num">{dash.plans.rate === null ? '—' : <span dir="ltr">{dash.plans.rate}%</span>}</div>
            <div className="ft muted">{dash.plans.rate === null && !dash.plans.waiting ? t('plansNone') : <><span className="num">{dash.plans.waiting}</span> {t('plansWaiting')}</>}</div>
            <div className="meter"><i style={{ width: `${dash.plans.rate ?? 0}%` }} /></div>
          </div>
        )}
        {dash?.owing && (
          <div className="card dark k c3">
            <h3 className="card-t">{t('owingTitle')}</h3>
            <div className="fig num">{dash.owing.patients}</div>
            <div className="ft muted">{t('owingOn')} {money(dash.owing.amount)}</div>
            <div style={{ marginTop: 'auto' }}><Link to="/patients?owing=1" className="btn btn-brand btn-sm">{t('reviewOwing')}</Link></div>
          </div>
        )}

        {sched && (
          <section className="card c8">
            <div className="hd-row">
              <h3 className="card-t">{t('chairsToday')}</h3>
              <span className="chip chip-sky dot">{t('catCheckup')}</span>
              <span className="chip chip-mint dot">{t('catHygiene')}</span>
              <span className="chip chip-warning dot">{t('catSurgery')}</span>
              <span className="chip chip-violet dot">{t('catOrtho')}</span>
            </div>
            {rows.length === 0 ? <div className="empty">{t('noVisits')}</div> : (
              <div className="tlw home-tl">
                <div className="tl" style={{ minWidth: 176 + hours.length * 64 }}>
                  <div className="tl-axis">{hours.map((h) => <span key={h}>{hm(h)}</span>)}</div>
                  {rows.map(({ d, items }, ri) => (
                    <div className="tl-row" key={d.id}>
                      <div className="tl-who">
                        <span className="av sm">{initials(d.name)}</span>
                        <div><b>{d.name}</b>{d.specialty && <span>{d.specialty}</span>}</div>
                      </div>
                      <div className="tl-track" style={{ ['--hours' as string]: hours.length }}>
                        {nowMin >= from && nowMin <= to && (
                          <div className="nowline" style={{ insetInlineStart: pct(nowMin) }}>
                            {ri === 0 && <span className="chip chip-ink" dir="ltr">{hm(nowMin)}</span>}
                          </div>
                        )}
                        {items.map((a) => {
                          const s = minutesIn(a.starts_at, tz), e = minutesIn(a.ends_at, tz) || 24 * 60;
                          const cls = a.status === 'completed' || a.status === 'no_show' ? 'done' : a.status === 'in_chair' ? 'now-ap' : '';
                          const proc = (locale === 'ar' ? a.procedure_ar : a.procedure_en) ?? '';
                          return (
                            <Link key={a.id} to={`/patients/${a.patient_id}`} className={`ap ${TONE[a.category] ?? 'sky'} ${cls}`}
                              style={{ insetInlineStart: pct(s), width: `calc(${pct(from + e - s)} - 4px)` }}>
                              <b>{a.patient_name}</b>
                              <span>{proc || `${t('chair')} ${a.chair}`}</span>
                            </Link>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {sched && (
          <section className="card chair c4">
            {seated ? (
              <>
                <div className="who">
                  <span className="av lg light">{initials(seated.patient_name)}</span>
                  <div className="grow"><b>{seated.patient_name}</b><span>{t('onChair')} {seated.chair} {t('withDr')} {seated.dentist_name}</span></div>
                  {nowTooth && <span className="chip chip-blue">{t('toothN')} {nowTooth}</span>}
                </div>
                {chart && (
                  <>
                    <div className="odo-w"><JawOverview marks={marks} tag={nowTooth} label={t('od_title' as Key)} /></div>
                    <div className="lg">
                      {has('now') && <span className="chip chip-ink">{t('lgNow')}</span>}
                      <span className="chip chip-mint dot">{t('lgOk')}</span>
                      <span className="chip chip-sky dot">{t('lgPlan')}</span>
                      <span className="chip chip-danger dot">{t('lgNeed')}</span>
                    </div>
                  </>
                )}
                <div className="acts">
                  <Link className="btn btn-ink btn-sm" to={`/patients/${seated.patient_id}${can('CLN-ODO') ? '?tab=chart' : ''}`}>{t('openFile')}</Link>
                  {can('TPL-PLAN') && <Link className="btn btn-outline btn-sm" to={`/patients/${seated.patient_id}?tab=plans`}>{t('treatmentPlan')}</Link>}
                </div>
              </>
            ) : (
              <div className="empty stack" style={{ margin: 'auto 0' }}>
                <Icon name="clinic" />
                <b>{t('chairEmpty')}</b>
                <span className="muted small">{t('chairEmptyHint')}</span>
              </div>
            )}
          </section>
        )}

        {sched && (
          <section className="card wait c12">
            <h3 className="card-t">{t('waiting')}</h3>
            {waitRow.length === 0 && <span className="muted small">{t('nobodyNext')}</span>}
            {waitRow.map((a) => {
              const arrived = a.status === 'arrived';
              const mins = a.waiting_minutes ?? 0;
              return (
                <Link key={a.id} className="wp" to={`/patients/${a.patient_id}`}>
                  <span className="av sm">{initials(a.patient_name)}</span>
                  <div><b>{a.patient_name}</b>{a.dentist_name}، {fmtTime(a.starts_at, locale, tz)}</div>
                  {!arrived ? <span className="chip">{t('notArrived')}</span>
                    : mins > 15 ? <span className="chip chip-warning">{t('waitingFor')} <span className="num">{mins}</span> {t('minShort')}</span>
                      : <span className="chip chip-mint">{t('arrivedChip')}</span>}
                </Link>
              );
            })}
            <Link to="/schedule" className="link" style={{ marginInlineStart: 'auto' }}>{t('allAppts')}</Link>
          </section>
        )}
      </div>
    </>
  );
}

type Setup = { steps: { key: string; done: boolean }[]; done: number; dismissed: boolean; demo_patients: number; trial: boolean };
const STEP_LINK: Record<string, string> = {
  branches: '/settings#branches', chairs: '/settings#branches', price_list: '/settings#prices', users: '/team',
  roles: '/roles', templates: '/settings#reminders', first_appointment: '/schedule?book=1',
};

/** FR-TRI-01/02: what a new clinic still has to set up, and demo data to try things on. */
function SetupCard() {
  const { t, fail, toast, readOnly, me } = useApp();
  const [s, setS] = useState<Setup | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<Setup>('/clinic/setup').then(setS).catch(fail);
  useEffect(() => { load(); }, []);
  if (!s || s.dismissed || (s.done === s.steps.length && !s.demo_patients)) return null;
  const pct = Math.round((s.done / s.steps.length) * 100);
  async function demo(load_: boolean) {
    setBusy(true);
    try {
      const r = await api<{ patients: number; appointments?: number }>('/clinic/demo-data', { method: load_ ? 'POST' : 'DELETE' });
      toast(load_ ? `${t('demoLoaded')} · ${r.patients}` : t('demoCleared'));
      await load();
    } catch (x) { fail(x); } finally { setBusy(false); }
  }
  async function dismiss() { try { await api('/clinic/setup/dismiss', { method: 'POST' }); setS({ ...s!, dismissed: true }); } catch (x) { fail(x); } }
  return (
    <section className="card stack" aria-labelledby="setup-t">
      <div className="row" style={{ gap: 12 }}>
        <div className="it"><Icon name="clinic" /></div>
        <div className="grow"><h2 className="card-t" id="setup-t">{t('setupTitle')}</h2>
          <span className="caption muted"><bdi dir="ltr" className="num">{s.done} / {s.steps.length}</bdi> · {t('setupHint')}</span></div>
        {!me?.support && <button className="btn btn-sm" onClick={dismiss}>{t('setupHide')}</button>}
      </div>
      <div className="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={t('setupTitle')}><i style={{ width: `${pct}%` }} /></div>
      <div className="setup-steps">
        {s.steps.map((x) => (
          <Link key={x.key} to={STEP_LINK[x.key]} className={x.done ? 'done' : ''}>
            <span className="tick" aria-hidden="true">{x.done && <Icon name="check" size="sm" />}</span>
            <b className="small">{t(`setup_${x.key}` as Key)}</b>
            <span className="sr-only">{x.done ? t('setupDone') : ''}</span>
          </Link>
        ))}
      </div>
      {(s.trial || s.demo_patients > 0) && (
        <div className="banner info"><Icon name="patients" />
          <span className="grow">{s.demo_patients ? <>{t('demoOn')} <b className="num">{s.demo_patients}</b></> : t('demoOffer')}</span>
          <button className="btn btn-sm btn-outline" disabled={busy || readOnly} onClick={() => demo(!s.demo_patients)}>{t(s.demo_patients ? 'demoClear' : 'demoLoad')}</button>
        </div>
      )}
    </section>
  );
}
