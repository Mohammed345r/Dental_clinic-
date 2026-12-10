import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { PageTop } from '../Shell';
import { Icon } from '../icons';

const HOUR_CHOICES = [72, 48, 24, 12, 6, 3, 2, 1];
const SLOT_CHOICES = [5, 10, 15, 20, 30, 60];

interface Reminders { reminder_hours: number[]; reminder_channel: 'whatsapp' | 'sms' }
interface BookingSettings { enabled: boolean; slot_minutes: number; buffer_minutes: number; lead_hours: number; horizon_days: number; deposit: { amount: number } | null }
interface Booking {
  settings: BookingSettings; available: boolean; link: string;
  procedures: { id: string; code: string; name_ar: string; name_en: string; default_minutes: number; online_bookable: boolean; price: string | null }[];
  dentists: { id: string; name: string; specialty: string | null; online_bookable: boolean; has_hours: boolean }[];
}

/** Owner settings: reminder timing (FR-REM-01) and online booking for the current branch (FR-BOOK-02). */
export function SettingsPage() {
  const { t, me } = useApp();
  return (
    <>
      <PageTop title={t('settings')} sub={me!.branch.name} />
      <div className="grid">
        <RemindersCard />
        <OnlineBookingCard key={me!.branch.id} />
        <SecurityCard />
        <BranchesCard />
      </div>
    </>
  );
}

function RemindersCard() {
  const { t, toast, fail, readOnly, can } = useApp();
  const [r, setR] = useState<Reminders | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Reminders>('/clinic/settings/reminders').then(setR).catch(fail); }, []);
  if (!r) return null;
  const toggle = (h: number) => setR({ ...r, reminder_hours: r.reminder_hours.includes(h) ? r.reminder_hours.filter((x) => x !== h) : [...r.reminder_hours, h] });
  const save = async () => {
    setBusy(true);
    try { setR(await api('/clinic/settings/reminders', { method: 'PUT', body: r })); toast(t('saved')); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const off = readOnly || !can('ENG-REM');
  return (
    <section className="card c5 stack" aria-labelledby="rem-t">
      <div className="row"><div className="it"><Icon name="notifications" /></div><h2 id="rem-t" className="card-t grow">{t('reminders')}</h2></div>
      {!can('ENG-REM') && <div className="banner warning">{t('remindersNotInPackage')}</div>}
      <p className="muted small">{t('remindersLead')}</p>
      <div className="stack" style={{ gap: 8 }}>
        <span className="lbl">{t('hoursBefore')} <span className="caption muted">· {t('maxThree')}</span></span>
        <div className="hrs">
          {HOUR_CHOICES.map((h) => {
            const on = r.reminder_hours.includes(h);
            return <button key={h} type="button" aria-pressed={on} className={on ? 'on' : ''} disabled={off || (!on && r.reminder_hours.length >= 3)} onClick={() => toggle(h)}>{h}</button>;
          })}
        </div>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <span className="lbl">{t('channel')}</span>
        <div className="seg" role="radiogroup" aria-label={t('channel')}>
          {(['whatsapp', 'sms'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={r.reminder_channel === c} className={r.reminder_channel === c ? 'on' : ''} disabled={off} onClick={() => setR({ ...r, reminder_channel: c })}>{t(`ch_${c}`)}</button>
          ))}
        </div>
      </div>
      <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} disabled={busy || off} onClick={save}>{t('save')}</button>
    </section>
  );
}

function OnlineBookingCard() {
  const { t, pick, toast, fail, readOnly, money } = useApp();
  const [b, setB] = useState<Booking | null>(null);
  const [s, setS] = useState<BookingSettings | null>(null);
  const [procs, setProcs] = useState<Set<string>>(new Set());
  const [dents, setDents] = useState<Set<string>>(new Set());
  const [slug, setSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<Booking>('/clinic/online-booking').then((r) => {
    setB(r); setS(r.settings);
    setProcs(new Set(r.procedures.filter((p) => p.online_bookable).map((p) => p.id)));
    setDents(new Set(r.dentists.filter((d) => d.online_bookable).map((d) => d.id)));
    setSlug(r.link.split('/').pop() ?? '');
  }).catch(fail);
  useEffect(() => { load(); }, []);
  if (!b || !s) return null;

  const off = readOnly || !b.available;
  const oldSlug = b.link.split('/').pop();
  const link = b.link.replace(/[^/]+$/, slug);
  const flip = (set: Set<string>, id: string, put: (x: Set<string>) => void) => { const n = new Set(set); n.has(id) ? n.delete(id) : n.add(id); put(n); };
  const num = (k: keyof BookingSettings) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setS({ ...s, [k]: Number(e.target.value) });
  const save = async () => {
    setBusy(true);
    try {
      await api('/clinic/online-booking', { method: 'PUT', body: { settings: s, procedure_ids: [...procs], dentist_ids: [...dents], ...(slug !== oldSlug ? { slug } : {}) } });
      toast(t('saved')); await load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const copy = () => navigator.clipboard?.writeText(link).then(() => toast(t('copied')));

  return (
    <section className="card c7 stack" aria-labelledby="ob-t">
      <div className="row">
        <div className="it"><Icon name="calendar-check" /></div>
        <h2 id="ob-t" className="card-t grow">{t('onlineBooking')}</h2>
        <span className="small muted">{t('openInBranch')}</span>
        <button type="button" role="switch" className="switch" aria-checked={s.enabled} aria-label={t('openInBranch')} disabled={off} onClick={() => setS({ ...s, enabled: !s.enabled })} />
      </div>
      {!b.available && <div className="banner warning">{t('notInPackage')}</div>}
      <p className="muted small">{t('onlineBookingLead')}</p>
      <div className="stack" style={{ gap: 6 }}>
        <span className="lbl">{t('bookingLink')}</span>
        <div className="row" style={{ gap: 8 }}>
          <code className="input ltr grow" style={{ display: 'flex', alignItems: 'center', overflow: 'hidden', whiteSpace: 'nowrap' }}>{link}</code>
          <button type="button" className="btn btn-outline btn-sm" onClick={copy}>{t('copy')}</button>
        </div>
        <label className="lbl small">{t('publicSlug')}
          <input className="input ltr" disabled={off} value={slug} pattern="[a-z0-9][a-z0-9\-]{2,39}" onChange={(e) => setSlug(e.target.value.toLowerCase())} />
        </label>
      </div>
      <div className="grid" style={{ gap: 12 }}>
        <label className="lbl c6">{t('slotMinutes')}
          <select className="input" disabled={off} value={s.slot_minutes} onChange={num('slot_minutes')}>{SLOT_CHOICES.map((n) => <option key={n} value={n}>{n}</option>)}</select>
        </label>
        <label className="lbl c6">{t('bufferMinutes')}<input className="input" type="number" min={0} max={60} disabled={off} value={s.buffer_minutes} onChange={num('buffer_minutes')} /></label>
        <label className="lbl c6">{t('leadHours')}<input className="input" type="number" min={0} max={168} disabled={off} value={s.lead_hours} onChange={num('lead_hours')} /></label>
        <label className="lbl c6">{t('horizonDays')}<input className="input" type="number" min={1} max={180} disabled={off} value={s.horizon_days} onChange={num('horizon_days')} /></label>
        <label className="lbl c6">{t('depositAmount')}
          <input className="input" type="number" min={0} step="any" disabled={off} value={s.deposit?.amount ?? ''}
            onChange={(e) => setS({ ...s, deposit: Number(e.target.value) > 0 ? { amount: Number(e.target.value) } : null })} />
        </label>
      </div>
      <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
        <legend className="lbl" style={{ marginBottom: 6 }}>{t('bookableServices')}</legend>
        <div className="checks">
          {b.procedures.map((p) => (
            <label key={p.id}><input type="checkbox" disabled={off} checked={procs.has(p.id)} onChange={() => flip(procs, p.id, setProcs)} />{pick(p)}
              <span className="caption muted">{p.price !== null ? money(p.price) : ''}</span></label>
          ))}
        </div>
      </fieldset>
      <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
        <legend className="lbl" style={{ marginBottom: 6 }}>{t('bookableDentists')}</legend>
        <div className="checks">
          {b.dentists.map((d) => (
            <label key={d.id}><input type="checkbox" disabled={off} checked={dents.has(d.id)} onChange={() => flip(dents, d.id, setDents)} />{d.name}
              {!d.has_hours && <span className="caption" style={{ color: 'var(--warning)' }}>{t('noHoursHere')}</span>}</label>
          ))}
        </div>
      </fieldset>
      <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} disabled={busy || off} onClick={save}>{t('save')}</button>
    </section>
  );
}

interface Branch { id: string; name: string; city: string | null; address: string | null; phone: string | null; chairs: number; is_active: boolean }

/** Branch details (FR-TEN-02); address and phone go on printed documents. */
function BranchesCard() {
  const { t, fail, toast, reload, readOnly } = useApp();
  const [list, setList] = useState<Branch[]>([]);
  const [edit, setEdit] = useState<Branch | null>(null);
  const load = () => api<Branch[]>('/clinic/branches').then(setList).catch(fail);
  useEffect(() => { load(); }, []);
  async function save(e: React.FormEvent) {
    e.preventDefault(); if (!edit) return;
    const { name, city, address, phone, chairs } = edit;
    try {
      await api(`/clinic/branches/${edit.id}`, { method: 'PUT', body: { name, city: city || undefined, address: address || undefined, phone: phone || undefined, chairs } });
      toast(t('saved')); setEdit(null); load(); reload();
    } catch (x) { fail(x); }
  }
  return (
    <section className="card c12 stack" aria-labelledby="br-t">
      <h2 className="card-t" id="br-t">{t('branchesTitle')}</h2>
      <p className="caption muted">{t('branchesHint')}</p>
      <div className="rows">{list.map((b) => edit?.id === b.id ? (
        <form key={b.id} className="stack" style={{ padding: '12px 0' }} onSubmit={save}>
          <div className="row">
            <label className="lbl grow">{t('name')}<input className="input" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
            <label className="lbl grow">{t('city')}<input className="input" value={edit.city ?? ''} onChange={(e) => setEdit({ ...edit, city: e.target.value })} /></label>
            <label className="lbl" style={{ width: 120 }}>{t('chairs')}<input className="input" type="number" min={0} max={100} value={edit.chairs} onChange={(e) => setEdit({ ...edit, chairs: Number(e.target.value) })} /></label>
          </div>
          <div className="row">
            <label className="lbl grow">{t('branchAddress')}<input className="input" value={edit.address ?? ''} onChange={(e) => setEdit({ ...edit, address: e.target.value })} /></label>
            <label className="lbl grow">{t('branchPhone')}<input className="input ltr" dir="ltr" type="tel" value={edit.phone ?? ''} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} /></label>
          </div>
          <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setEdit(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
        </form>
      ) : (
        <div key={b.id}>
          <Icon name="branches" />
          <span className="grow"><b>{b.name}</b>
            <span className="caption muted" style={{ display: 'block' }}>{[b.address, b.city, b.phone].filter(Boolean).join(' · ') || '—'} · {b.chairs} {t('chairs')}</span></span>
          {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => setEdit(b)}>{t('edit')}</button>}
        </div>
      ))}</div>
    </section>
  );
}

/** FR-SEC-01/02: the owner can require a second factor for everyone, and sets the inactivity sign-out. */
function SecurityCard() {
  const { t, fail, toast, readOnly } = useApp();
  const [s, setS] = useState<{ require_2fa: boolean; session_timeout_min: number; staff: { total: number; with_app: number; with_mobile: number } } | null>(null);
  useEffect(() => { api<typeof s>('/clinic/security').then(setS).catch(fail); }, []);
  if (!s) return null;
  async function save(next: { require_2fa: boolean; session_timeout_min: number }) {
    try { const r = await api<typeof next>('/clinic/security', { method: 'PUT', body: next }); setS({ ...s!, ...r }); toast(t('saved')); } catch (x) { fail(x); }
  }
  return (
    <section className="card c12 stack" aria-labelledby="sec-t">
      <h2 className="card-t" id="sec-t">{t('securityTitle')}</h2>
      <div className="row" style={{ alignItems: 'flex-start', gap: 24, flexWrap: 'wrap' }}>
        <div className="row grow" style={{ alignItems: 'flex-start', gap: 12, minWidth: 280 }}>
          <button type="button" role="switch" className="switch" aria-checked={s.require_2fa} aria-label={t('require2fa')} disabled={readOnly} onClick={() => save({ require_2fa: !s.require_2fa, session_timeout_min: s.session_timeout_min })} />
          <span><b>{t('require2fa')}</b><span className="caption muted" style={{ display: 'block' }}>{t('require2faHint')}</span>
            <span className="caption" style={{ display: 'block' }}>{t('staffWithApp')} <b className="num">{s.staff.with_app}</b> / <span className="num">{s.staff.total}</span> · {t('staffWithMobile')} <b className="num">{s.staff.with_mobile}</b></span></span>
        </div>
        <label className="lbl" style={{ width: 220 }}>{t('sessionTimeout')}
          <select className="input" value={s.session_timeout_min} disabled={readOnly} onChange={(e) => save({ require_2fa: s.require_2fa, session_timeout_min: Number(e.target.value) })}>
            {[10, 15, 30, 60, 120, 240, 480].map((m) => <option key={m} value={m}>{m < 60 ? `${m} ${t('minutesUnit')}` : `${m / 60} ${t('hoursUnit')}`}</option>)}
          </select>
        </label>
      </div>
    </section>
  );
}
