/** Day view by chair or by dentist, booking, status moves and the waiting room (FR-SCH-01..03). */
import { NoShowChip } from './FollowUp';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, api } from '../api';
import { useApp } from '../app-context';
import { Dialog, PageTop } from '../Shell';
import { Icon } from '../icons';
import { fmtDate, fmtTime, minutesIn, ymdIn, zonedToUtc, type Key } from '../i18n';
import { PatientPicker, type PatientLite } from '../ui';

/** FR-NSH-01: the booking's risk against the clinic's threshold. */
export const nsLevel = (a: Pick<Appt, 'noshow_risk' | 'noshow_threshold'>) => {
  if (a.noshow_risk == null) return null;
  const th = a.noshow_threshold ?? 0.35;
  return a.noshow_risk >= th ? 'high' : a.noshow_risk >= th * 0.6 ? 'medium' : 'low';
};

export interface Appt {
  id: string; patient_id: string; dentist_id: string; chair: number; starts_at: string; ends_at: string;
  category: string; status: string; note: string | null; cancel_reason: string | null; arrived_at: string | null;
  patient_name: string; record_no: string; dentist_name: string; procedure_ar: string | null; procedure_en: string | null;
  waiting_minutes?: number; procedure_id?: string | null;
  noshow_risk?: number | null; noshow_threshold?: number | null; noshow_factors?: { factors: { key: string; weight: number }[] } | null;
  source?: string; confirmed_via?: 'clinic' | 'reply' | 'link' | null; reschedule_requested_at?: string | null;
}
export interface Dentist { id: string; name: string; specialty: string | null; hours: { day: number; from: string; to: string }[] | null }
interface Procedure { id: string; code: string; name_ar: string; name_en: string; category: string; default_minutes: number; price: string | null }

const NEXT: Record<string, string[]> = {
  booked: ['confirmed', 'arrived', 'no_show', 'cancelled'],
  confirmed: ['arrived', 'no_show', 'cancelled'],
  arrived: ['in_chair', 'completed', 'cancelled'],
  in_chair: ['completed'],
};
const TONE: Record<string, string> = {
  checkup: 'sky', restorative: 'sky', endo: 'sky', hygiene: 'mint', pediatric: 'mint', cosmetic: 'mint',
  surgery: 'amber', prosthetic: 'violet', ortho: 'violet',
};
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** The week starts on Saturday, as in Egypt and the Gulf. */
const weekStart = (ymd: string) => { const wd = new Date(`${ymd}T12:00:00Z`).getUTCDay(); return addDays(ymd, -((wd + 1) % 7)); };

export function SchedulePage() {
  const { me, t, locale, fail, readOnly, toast } = useApp();
  const tz = me!.branch.timezone;
  const [day, setDay] = useState(() => ymdIn(new Date(), tz));
  const [by, setBy] = useState<'chair' | 'dentist'>('dentist');
  const [view, setView] = useState<'day' | 'week' | 'list'>('day');
  const [drag, setDrag] = useState<{ id: string; grabMin: number } | null>(null);
  const [appts, setAppts] = useState<Appt[]>([]);
  const [queue, setQueue] = useState<Appt[]>([]);
  const [dentists, setDentists] = useState<Dentist[] | null>(null);
  const [chairs, setChairs] = useState<number[]>([]);
  const [booking, setBooking] = useState<Partial<{ chair: number; dentist_id: string; time: string }> | null>(null);
  const [open, setOpen] = useState<Appt | null>(null);
  const [profile, setProfile] = useState(false);
  const [tick, setTick] = useState(0);
  const [params, setParams] = useSearchParams();
  // "New appointment" on the home page opens the booking form here.
  useEffect(() => { if (params.get('book') && dentists?.length && !readOnly) { setBooking({}); setParams({}, { replace: true }); } }, [dentists]);

  async function load() {
    try {
      const first = view === 'week' ? weekStart(day) : day;
      const from = zonedToUtc(first, '00:00', tz), to = zonedToUtc(addDays(first, view === 'week' ? 7 : 1), '00:00', tz);
      const [a, q, d, c] = await Promise.all([
        api<Appt[]>(`/clinic/schedule/appointments?from=${from.toISOString()}&to=${to.toISOString()}`),
        api<Appt[]>('/clinic/schedule/queue'),
        api<Dentist[]>('/clinic/schedule/dentists'),
        api<number[]>('/clinic/schedule/chairs'),
      ]);
      setAppts(a); setQueue(q); setDentists(d); setChairs(c);
    } catch (e) { fail(e); }
  }
  useEffect(() => { load(); }, [day, view, me!.branch.id]);
  useEffect(() => { const h = setInterval(() => setTick((x) => x + 1), 60_000); return () => clearInterval(h); }, []);

  const all = appts.filter((a) => a.status !== 'cancelled');
  const visible = view === 'week' ? all.filter((a) => ymdIn(new Date(a.starts_at), tz) === day) : all;
  const asks = visible.filter((a) => a.reschedule_requested_at && ['booked', 'confirmed'].includes(a.status));
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  // Axis: 9:00–21:00 by default, stretched to fit the day's visits and working hours.
  const [axisFrom, axisTo] = useMemo(() => {
    let lo = 9 * 60, hi = 21 * 60;
    for (const a of visible) { lo = Math.min(lo, minutesIn(a.starts_at, tz)); hi = Math.max(hi, minutesIn(a.ends_at, tz) || 24 * 60); }
    for (const d of dentists ?? []) for (const h of d.hours ?? []) if (h.day === weekday) { lo = Math.min(lo, toMin(h.from)); hi = Math.max(hi, toMin(h.to)); }
    return [Math.floor(lo / 60) * 60, Math.min(24 * 60, Math.ceil(hi / 60) * 60)];
  }, [visible, dentists, weekday]);
  const span = axisTo - axisFrom;
  const pct = (m: number) => `${(((m - axisFrom) / span) * 100).toFixed(3)}%`;
  const hours = Array.from({ length: span / 60 }, (_, i) => axisFrom + i * 60);
  const isToday = day === ymdIn(new Date(), tz);
  const nowMin = minutesIn(new Date(), tz);
  void tick;

  const rows = by === 'chair'
    ? chairs.map((c) => ({ key: `c${c}`, title: `${t('chair')} ${c}`, sub: '', items: visible.filter((a) => a.chair === c), chair: c, dentist: undefined as Dentist | undefined }))
    : (dentists ?? []).map((d) => ({ key: d.id, title: d.name, sub: d.specialty ?? '', items: visible.filter((a) => a.dentist_id === d.id), chair: undefined, dentist: d }));

  const movable = (a: Appt) => !readOnly && ['booked', 'confirmed'].includes(a.status);
  async function move(a: Appt, startsAt: Date, target: { chair?: number; dentist_id?: string }) {
    if (startsAt.getTime() === new Date(a.starts_at).getTime() && (target.chair ?? a.chair) === a.chair && (target.dentist_id ?? a.dentist_id) === a.dentist_id) return;
    try {
      await api(`/clinic/schedule/appointments/${a.id}`, { method: 'PATCH', body: { starts_at: startsAt.toISOString(), ...target } });
      toast(`${t('moved')} · ${a.patient_name} → ${fmtTime(startsAt, locale, tz)}`);
    } catch (e) { fail(e); }
    load();
  }
  function trackMinute(e: { currentTarget: Element; clientX: number }) {
    const r = e.currentTarget.getBoundingClientRect();
    let x = (e.clientX - r.left) / r.width;
    if (document.documentElement.dir === 'rtl') x = 1 - x;
    return axisFrom + x * span;
  }
  // Pointer drag (mouse and touch): drop on a timeline row (new time, dentist or chair) or on a week day (same time).
  const dragProps = usePointerDrag(movable, (a, grabMin, target, clientX) => {
    if (target.dataset.drop === 'day') return move(a, zonedToUtc(target.dataset.day!, hm(minutesIn(a.starts_at, tz)), tz), {});
    const row = rows.find((r) => r.key === target.dataset.key);
    if (!row) return;
    const m = Math.max(axisFrom, Math.round((trackMinute({ currentTarget: target, clientX }) - grabMin) / 15) * 15);
    move(a, zonedToUtc(day, hm(m), tz), by === 'chair' ? { chair: row.chair } : { dentist_id: row.dentist!.id });
  }, setDrag);

  function clickTrack(e: React.MouseEvent<HTMLDivElement>, row: (typeof rows)[number]) {
    if (readOnly || e.target !== e.currentTarget) return;
    const m = Math.round(trackMinute(e) / 15) * 15;
    setBooking({ chair: row.chair, dentist_id: row.dentist?.id, time: hm(Math.min(m, axisTo - 15)) });
  }

  return (
    <>
      <PageTop title={t('schedule')} sub={`${me!.branch.name} · ${fmtDate(`${day}T12:00:00Z`, locale)}`}
        action={<div className="row">
          <div className="datenav">
            <button className="btn btn-sm btn-outline icon-btn" aria-label="‹" onClick={() => setDay(addDays(day, -1))}><Icon name="chevron" size="sm" className="back" /></button>
            <input className="input" type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} aria-label={t('date')} />
            <button className="btn btn-sm btn-outline icon-btn" aria-label="›" onClick={() => setDay(addDays(day, 1))}><Icon name="chevron" size="sm" className="flip" /></button>
            {!isToday && <button className="btn btn-sm btn-outline" onClick={() => setDay(ymdIn(new Date(), tz))}>{t('today')}</button>}
          </div>
          <button className="btn btn-ink" disabled={readOnly || !dentists?.length} onClick={() => setBooking({})}><Icon name="plus" size="sm" />{t('book')}</button>
        </div>} />

      {dentists && dentists.length === 0 && (
        <div className="banner info"><Icon name="clinic" /><span className="grow">{t('noDentists')}</span>
          {me!.user.is_owner && <button className="btn btn-sm btn-ink" onClick={() => setProfile(true)}>{t('makeMeDentist')}</button>}
        </div>
      )}

      {asks.length > 0 && (
        <div className="banner warning" role="status"><Icon name="appointments" />
          <span className="grow">{t('rescheduleBanner')}</span>
          {asks.slice(0, 3).map((a) => <button key={a.id} className="btn btn-sm btn-outline" onClick={() => setOpen(a)}>{a.patient_name}</button>)}
        </div>
      )}

      <div className="grid">
        <section className="card stack c8" style={{ gridColumn: view === 'week' ? 'span 12' : 'span 9' }}>
          <div className="hd-row">
            <h2 className="card-t">{fmtDate(`${day}T12:00:00Z`, locale)}</h2>
            <span className="chip chip-sky dot">{t('catCheckup')}</span>
            <span className="chip chip-mint dot">{t('catHygiene')}</span>
            <span className="chip chip-warning dot">{t('catSurgery')}</span>
            <span className="chip chip-violet dot">{t('catOrtho')}</span>
            {view === 'day' && (
              <div className="seg" style={{ marginInlineStart: 8 }}>
                <button className={by === 'dentist' ? 'on' : ''} onClick={() => setBy('dentist')}>{t('byDentist')}</button>
                <button className={by === 'chair' ? 'on' : ''} onClick={() => setBy('chair')}>{t('byChair')}</button>
              </div>
            )}
            <div className="seg" role="tablist" aria-label={t('view')}>
              {(['day', 'week', 'list'] as const).map((v) => (
                <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{t(`view_${v}` as Key)}</button>
              ))}
            </div>
          </div>
          {view === 'week' && <WeekGrid start={weekStart(day)} appts={all} day={day} tz={tz} drag={drag} dragProps={dragProps}
            onDay={(d) => { setDay(d); setView('day'); }} onOpen={setOpen}
            />}
          {view === 'list' && (visible.length === 0 ? null : (
            <table className="tbl">
              <thead><tr><th>{t('time')}</th><th>{t('patient')}</th><th>{t('dentist')}</th><th>{t('chair')}</th><th>{t('procedure')}</th><th>{t('status')}</th></tr></thead>
              <tbody>{visible.map((a) => (
                <tr key={a.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(a)}>
                  <td className="num">{fmtTime(a.starts_at, locale, tz)}</td>
                  <td><b>{a.patient_name}</b> <span className="muted small ltr">{a.record_no}</span></td>
                  <td>{a.dentist_name}</td><td className="num">{a.chair}</td>
                  <td><span className={`chip dot chip-${TONE[a.category] === 'amber' ? 'warning' : TONE[a.category] ?? 'sky'}`}>{(locale === 'ar' ? a.procedure_ar : a.procedure_en) ?? t(`cat_${a.category}` as Key)}</span></td>
                  <td><span className="chip">{t(`st_${a.status}` as Key)}</span></td>
                </tr>
              ))}</tbody>
            </table>
          ))}
          {view === 'day' && <div className="tlw">
            <div className="tl" style={{ minWidth: 176 + hours.length * 104 }}>
              <div className="tl-axis">{hours.map((h) => <span key={h}>{hm(h)}</span>)}</div>
              {rows.map((row, ri) => {
                const wh = row.dentist?.hours?.filter((h) => h.day === weekday) ?? null;
                return (
                  <div className="tl-row" key={row.key}>
                    <div className="tl-who">
                      <span className="av sm">{by === 'chair' ? row.chair : row.title.split(' ').map((s) => s[0]).slice(0, 2).join('')}</span>
                      <div><b>{row.title}</b>{row.sub && <span>{row.sub}</span>}</div>
                    </div>
                    <div className={`tl-track ${drag ? 'droppable' : ''}`} style={{ ['--hours' as string]: hours.length }} onClick={(e) => clickTrack(e, row)}
                      data-drop="row" data-key={row.key}
                      title={readOnly ? undefined : t('book')}>
                      {wh && row.dentist?.hours?.length ? offBlocks(wh, axisFrom, axisTo).map(([a, b]) => (
                        <div key={a} className="off" style={{ insetInlineStart: pct(a), width: pct(axisFrom + b - a) }} />
                      )) : null}
                      {isToday && nowMin >= axisFrom && nowMin <= axisTo && <div className="nowline" style={{ insetInlineStart: pct(nowMin) }}>{ri === 0 && <span className="chip chip-ink" dir="ltr">{hm(nowMin)}</span>}</div>}
                      {row.items.map((a) => {
                        const s = minutesIn(a.starts_at, tz), e = minutesIn(a.ends_at, tz) || 24 * 60;
                        const cls = a.status === 'completed' || a.status === 'no_show' ? 'done' : a.status === 'in_chair' ? 'now-ap' : a.status === 'arrived' ? 'arrived' : '';
                        const proc = (locale === 'ar' ? a.procedure_ar : a.procedure_en) ?? '';
                        return (
                          <button key={a.id} className={`ap ${TONE[a.category] ?? 'sky'} ${cls} ${drag?.id === a.id ? 'dragging' : ''}`}
                            {...dragProps(a, (x) => x * (e - s))} data-movable={movable(a) || undefined}
                            style={{ insetInlineStart: pct(s), width: `calc(${pct(axisFrom + e - s)} - 4px)` }} onClick={() => dragProps.wasDrag() || setOpen(a)}
                            aria-label={`${a.patient_name} ${fmtTime(a.starts_at, locale, tz)}`}>
                            <b>{a.reschedule_requested_at && <i className="ap-flag" title={t('rescheduleRequested')} />}{nsLevel(a) === 'high' && ['booked', 'confirmed'].includes(a.status) && <i className="ap-flag ns" title={t('ns_high')} />}{a.patient_name}</b>
                            <span>{a.source === 'online' && <>{t('online')} · </>}{fmtTime(a.starts_at, locale, tz)} · {by === 'chair' ? a.dentist_name : `${t('chair')} ${a.chair}`}</span>
                            {proc && <span>{proc}</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>}
          {view === 'day' && !readOnly && visible.some(movable) && <p className="caption muted">{t('dragHint')}</p>}
          {visible.length === 0 && view !== 'week' && <div className="empty">{t('noVisits')}</div>}
        </section>

        <aside className="card stack" style={{ gridColumn: view === 'week' ? 'span 12' : 'span 3', alignSelf: 'start' }}>
          <div className="row"><h2 className="card-t grow">{t('waiting')}</h2><span className="chip chip-blue">{queue.length}</span></div>
          {queue.length === 0 ? <div className="muted small">{t('noneWaiting')}</div> : (
            <div className="rows">{queue.map((q) => (
              <button key={q.id} className="qi" onClick={() => setOpen(q)}>
                <span className="av sm">{q.patient_name.split(' ').map((s) => s[0]).slice(0, 2).join('')}</span>
                <div className="grow"><b>{q.patient_name}</b><span className="caption muted">{q.dentist_name} · {t('chair')} {q.chair}</span></div>
                <span className={`chip ${q.waiting_minutes! > 15 ? 'chip-warning' : 'chip-mint'}`}><span className="num">{q.waiting_minutes}</span> {t('minShort')}</span>
              </button>
            ))}</div>
          )}
        </aside>
      </div>

      {booking && dentists && <BookDialog init={booking} day={day} dentists={dentists} chairs={chairs}
        onClose={() => setBooking(null)} onSaved={() => { setBooking(null); load(); }} />}
      {open && <ApptDialog appt={open} onClose={() => setOpen(null)} onChanged={() => { setOpen(null); load(); }} />}
      {profile && <DentistProfileDialog onClose={() => setProfile(false)} onSaved={() => { setProfile(false); load(); }} />}
    </>
  );
}

/** Shaded spans outside the dentist's working hours that day. */
function offBlocks(hours: { from: string; to: string }[], lo: number, hi: number): [number, number][] {
  const spans = hours.map((h) => [toMin(h.from), toMin(h.to)] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let cur = lo;
  for (const [a, b] of spans) { if (a > cur) out.push([cur, a]); cur = Math.max(cur, b); }
  if (cur < hi) out.push([cur, hi]);
  if (spans.length === 0) return [[lo, hi]];
  return out;
}

export function BookDialog({ init, day, dentists, chairs, onClose, onSaved }: {
  init: Partial<{ chair: number; dentist_id: string; time: string; patient: PatientLite }>; day: string; dentists: Dentist[]; chairs: number[];
  onClose: () => void; onSaved: (appt: { id: string }) => void;
}) {
  const { me, t, locale, pick, fail, toast } = useApp();
  const [patient, setPatient] = useState<PatientLite | null>(init.patient ?? null);
  const [procs, setProcs] = useState<Procedure[]>([]);
  const [f, setF] = useState({
    dentist_id: init.dentist_id ?? dentists[0]?.id ?? '', chair: init.chair ?? chairs[0] ?? 1,
    date: day, time: init.time ?? '10:00', procedure_id: '', minutes: 30, note: '',
  });
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Procedure[]>('/clinic/procedures').then(setProcs).catch(fail); }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!patient) return;
    setBusy(true);
    try {
      const appt = await api<{ id: string }>('/clinic/schedule/appointments', { method: 'POST', body: {
        patient_id: patient.id, dentist_id: f.dentist_id, chair: Number(f.chair),
        starts_at: zonedToUtc(f.date, f.time, me!.branch.timezone).toISOString(), minutes: Number(f.minutes),
        procedure_id: f.procedure_id || undefined, note: f.note || undefined,
      } });
      toast(t('saved')); onSaved(appt);
    } catch (err) { fail(err); } finally { setBusy(false); }
  }
  return (
    <Dialog title={t('book')} onClose={onClose}>
      <form className="form two" onSubmit={submit}>
        {!init.patient && <div className="lbl" style={{ gridColumn: '1 / -1' }}>{t('patient')}<PatientPicker value={patient} onPick={setPatient} /></div>}
        <label className="lbl">{t('dentist')}
          <select className="input" value={f.dentist_id} onChange={(e) => setF({ ...f, dentist_id: e.target.value })}>
            {dentists.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select></label>
        <label className="lbl">{t('chair')}
          <select className="input" value={f.chair} onChange={(e) => setF({ ...f, chair: Number(e.target.value) })}>
            {chairs.map((c) => <option key={c} value={c}>{t('chair')} {c}</option>)}
          </select></label>
        <label className="lbl">{t('date')}<input className="input" type="date" required value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
        <label className="lbl">{t('time')}<input className="input" type="time" step={300} required value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></label>
        <label className="lbl">{t('procedure')} <span className="muted caption">{t('optional')}</span>
          <select className="input" value={f.procedure_id} onChange={(e) => {
            const p = procs.find((x) => x.id === e.target.value);
            setF({ ...f, procedure_id: e.target.value, minutes: p?.default_minutes ?? f.minutes });
          }}>
            <option value="">—</option>
            {procs.map((p) => <option key={p.id} value={p.id}>{pick(p)}</option>)}
          </select></label>
        <label className="lbl">{t('minutes')}<input className="input" type="number" min={5} max={480} step={5} value={f.minutes} onChange={(e) => setF({ ...f, minutes: Number(e.target.value) })} /></label>
        <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('note')}<input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
        <div className="acts" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || !patient}>{t('book')}</button>
        </div>
      </form>
      <span className="caption muted">{fmtDate(`${f.date}T12:00:00Z`, locale)} · {me!.branch.timezone}</span>
    </Dialog>
  );
}

function ApptDialog({ appt, onClose, onChanged }: { appt: Appt; onClose: () => void; onChanged: () => void }) {
  const { me, t, locale, fail, toast, readOnly, can } = useApp();
  const tz = me!.branch.timezone;
  const [reason, setReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [busy, setBusy] = useState(false);
  const proc = (locale === 'ar' ? appt.procedure_ar : appt.procedure_en);
  const movable = !readOnly && ['booked', 'confirmed'].includes(appt.status);
  const [mv, setMv] = useState({ date: ymdIn(new Date(appt.starts_at), tz), time: hm(minutesIn(appt.starts_at, tz)), chair: appt.chair });

  async function reschedule(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/clinic/schedule/appointments/${appt.id}`, { method: 'PATCH', body: { starts_at: zonedToUtc(mv.date, mv.time, tz).toISOString(), chair: mv.chair } });
      toast(t('moved')); onChanged();
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  async function move(status: string) {
    if (status === 'cancelled' && !cancelling) { setCancelling(true); return; }
    setBusy(true);
    try {
      await api(`/clinic/schedule/appointments/${appt.id}/status`, { method: 'POST', body: { status, reason: status === 'cancelled' ? reason : undefined, expected_status: appt.status } });
      toast(t(`st_${status}` as Key)); onChanged();
    } catch (e) {
      fail(e);
      if (e instanceof ApiError && e.code === 'offline_queued') onClose(); // kept on this device; the banner shows it waiting
    } finally { setBusy(false); }
  }
  return (
    <Dialog title={appt.patient_name} onClose={onClose}>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <span className="chip chip-blue">{t(`st_${appt.status}` as Key)}</span>
        {appt.status === 'confirmed' && appt.confirmed_via && <span className="small muted">{t('confirmedBy')} {t(`via_${appt.confirmed_via}` as Key)}</span>}
        {appt.source === 'online' && <span className="chip chip-violet">{t('online')}</span>}
        {appt.reschedule_requested_at && <span className="chip chip-warning dot">{t('rescheduleRequested')}</span>}
        {['booked', 'confirmed'].includes(appt.status) && <NoShowChip risk={appt.noshow_risk ?? null} level={nsLevel(appt)} factors={appt.noshow_factors?.factors} />}
        <span className="grow" /><span className="muted ltr small">{appt.record_no}</span>
      </div>
      <div className="rows small">
        <div><span className="muted grow">{t('time')}</span><b>{fmtTime(appt.starts_at, locale, tz)} – {fmtTime(appt.ends_at, locale, tz)}</b></div>
        <div><span className="muted grow">{t('dentist')}</span><b>{appt.dentist_name}</b></div>
        <div><span className="muted grow">{t('chair')}</span><b>{appt.chair}</b></div>
        {proc && <div><span className="muted grow">{t('procedure')}</span><b>{proc}</b></div>}
        {appt.note && <div><span className="muted grow">{t('note')}</span><span>{appt.note}</span></div>}
        {appt.cancel_reason && <div><span className="muted grow">{t('cancelReason')}</span><span>{appt.cancel_reason}</span></div>}
      </div>
      {movable && !cancelling && (
        <form className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }} onSubmit={reschedule}>
          <label className="lbl">{t('date')}<input className="input" type="date" required value={mv.date} onChange={(e) => setMv({ ...mv, date: e.target.value })} /></label>
          <label className="lbl">{t('time')}<input className="input" type="time" step={300} required value={mv.time} onChange={(e) => setMv({ ...mv, time: e.target.value })} /></label>
          <label className="lbl">{t('chair')}<select className="input" value={mv.chair} onChange={(e) => setMv({ ...mv, chair: Number(e.target.value) })}>
            {Array.from({ length: me!.branch.chairs }, (_, i) => i + 1).map((c) => <option key={c} value={c}>{c}</option>)}
          </select></label>
          <button className="btn btn-sm btn-outline" disabled={busy}>{t('moveVisit')}</button>
        </form>
      )}
      {cancelling && (
        <label className="lbl">{t('cancelReason')}<input className="input" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      )}
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {can('PLT-HIS') && <Link className="btn btn-sm btn-outline" to={`/patients/${appt.patient_id}`}>{t('openFile')}</Link>}
        <span className="grow" />
        {!readOnly && (NEXT[appt.status] ?? []).map((s) => (
          <button key={s} className={`btn btn-sm ${s === 'cancelled' || s === 'no_show' ? 'btn-outline' : 'btn-ink'}`}
            disabled={busy || (s === 'cancelled' && cancelling && reason.trim().length < 2)} onClick={() => move(s)}>{t(`do_${s}` as Key)}</button>
        ))}
      </div>
    </Dialog>
  );
}

function DentistProfileDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { me, t, fail } = useApp();
  const [f, setF] = useState({ license_number: '', specialty: '' });
  return (
    <Dialog title={t('makeMeDentist')} onClose={onClose}>
      <form className="form" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(`/clinic/users/${me!.user.id}/dentist-profile`, { method: 'PUT', body: f }); onSaved(); } catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('licenseNo')}<input className="input ltr" required value={f.license_number} onChange={(e) => setF({ ...f, license_number: e.target.value })} /></label>
        <label className="lbl">{t('specialty')}<input className="input" required value={f.specialty} onChange={(e) => setF({ ...f, specialty: e.target.value })} /></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}

/** Week view (FR-SCH-01): one column per day; drag a visit to another day to keep its time. */
function WeekGrid({ start, appts, day, tz, drag, dragProps, onDay, onOpen }: {
  start: string; appts: Appt[]; day: string; tz: string; drag: { id: string } | null; dragProps: DragProps;
  onDay: (d: string) => void; onOpen: (a: Appt) => void;
}) {
  const { t, locale } = useApp();
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const today = ymdIn(new Date(), tz);
  return (
    <div className="wk" role="grid">
      {days.map((d) => {
        const items = appts.filter((a) => ymdIn(new Date(a.starts_at), tz) === d);
        const l = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`));
        return (
          <div key={d} role="gridcell" className={`wk-col ${d === today ? 'today' : ''} ${d === day ? 'sel' : ''} ${drag ? 'droppable' : ''}`}
            data-drop="day" data-day={d}>
            <button className="wk-h" onClick={() => onDay(d)}><b>{l}</b><span className="chip">{items.length}</span></button>
            {items.map((a) => {
              const cls = a.status === 'completed' || a.status === 'no_show' ? 'done' : a.status === 'in_chair' ? 'now-ap' : '';
              return (
                <button key={a.id} className={`wk-ap ap ${TONE[a.category] ?? 'sky'} ${cls} ${drag?.id === a.id ? 'dragging' : ''}`}
                  {...dragProps(a, () => 0)} data-movable={dragProps.can(a) || undefined} onClick={() => dragProps.wasDrag() || onOpen(a)}>
                  <span className="num">{fmtTime(a.starts_at, locale, tz)}</span>
                  <b>{a.patient_name}</b>
                  <span>{a.dentist_name}</span>
                </button>
              );
            })}
            {items.length === 0 && <span className="caption muted" style={{ textAlign: 'center', padding: 8 }}>{t('noVisitsShort')}</span>}
          </div>
        );
      })}
    </div>
  );
}

type DragProps = ReturnType<typeof usePointerDrag>;
/**
 * Moves a visit by pointer (mouse, pen or touch). The card follows the pointer; on release the
 * drop target under it ([data-drop]) gets the visit. A press without movement stays a click.
 */
function usePointerDrag(
  can: (a: Appt) => boolean,
  onDrop: (a: Appt, grabMin: number, target: HTMLElement, clientX: number) => void,
  onState: (d: { id: string; grabMin: number } | null) => void,
) {
  const justDragged = useRef(false);
  const targetAt = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop]') ?? null;
  const props = (a: Appt, grab: (fraction: number) => number) => (can(a) ? {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      const el = e.currentTarget, x0 = e.clientX, y0 = e.clientY;
      const r = el.getBoundingClientRect();
      let f = (x0 - r.left) / r.width;
      if (document.documentElement.dir === 'rtl') f = 1 - f;
      const grabMin = grab(Math.min(1, Math.max(0, f)));
      let moved = false, over: HTMLElement | null = null;
      // Listen on the window: the card itself stops taking pointer events while it follows the pointer.
      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - x0, dy = ev.clientY - y0;
        if (!moved) {
          if (Math.hypot(dx, dy) < 6) return;
          moved = true; el.style.pointerEvents = 'none'; el.style.zIndex = '10';
          onState({ id: a.id, grabMin });
        }
        ev.preventDefault();
        el.style.transform = `translate(${dx}px, ${dy}px)`;
        const t = targetAt(ev.clientX, ev.clientY);
        if (t !== over) { over?.classList.remove('over'); t?.classList.add('over'); over = t; }
      };
      const finish = (ev: PointerEvent, drop: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (!moved) return;
        justDragged.current = true; setTimeout(() => { justDragged.current = false; }, 0);
        const t = drop ? targetAt(ev.clientX, ev.clientY) : null;
        el.style.transform = ''; el.style.pointerEvents = ''; el.style.zIndex = '';
        over?.classList.remove('over');
        onState(null);
        if (t) onDrop(a, grabMin, t, ev.clientX);
      };
      const onUp = (ev: PointerEvent) => finish(ev, true);
      const onCancel = (ev: PointerEvent) => finish(ev, false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
  } : {});
  return Object.assign(props, { wasDrag: () => justDragged.current, can });
}
