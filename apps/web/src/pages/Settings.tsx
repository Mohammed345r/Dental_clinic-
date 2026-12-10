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
