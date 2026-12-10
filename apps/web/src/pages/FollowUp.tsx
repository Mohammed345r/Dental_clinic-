/**
 * Follow-up (FRD 10.2, 10.5): diagnosed treatment not booked, ranked by value, urgency and chance of
 * acceptance, with outreach from the list (BI-MISSED); the waitlist that freed times are offered to, and
 * the owner's no-show settings (BI-NOSHOW).
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtTime, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { PatientPicker, type PatientLite } from '../ui';

/** FR-NSH-01: the risk at booking, shown where the visit is. Low risk shows nothing. */
export function NoShowChip({ risk, level, factors }: { risk: number | null; level: 'low' | 'medium' | 'high' | null; factors?: { key: string; weight: number }[] }) {
  const { t } = useApp();
  if (risk === null || !level || level === 'low') return null;
  const why = factors?.filter((f) => f.weight > 0).slice(0, 3).map((f) => t(`nsf_${f.key}` as Key)).join('، ');
  return (
    <span className={`chip ${level === 'high' ? 'chip-danger' : 'chip-warning'}`} title={why ? `${t('ns_why')} ${why}` : undefined}>
      {t(level === 'high' ? 'ns_high' : 'ns_medium')} <span dir="ltr" className="num">{Math.round(risk * 100)}%</span>
    </span>
  );
}

export function FollowUpPage() {
  const { t, can, me } = useApp();
  const [params, setParams] = useSearchParams();
  const tabs = (['missed', 'waitlist'] as const).filter((x) => (x === 'missed' ? can('BI-MISSED') : can('BI-NOSHOW')));
  const tab = tabs.find((x) => x === params.get('tab')) ?? tabs[0];
  const [settings, setSettings] = useState(false);
  return (
    <>
      <header className="top">
        <div className="grow"><h1>{t('followup')}</h1><p className="muted small">{t('fu_lead')}</p></div>
        {me!.user.is_owner && can('BI-NOSHOW') && <button className="btn btn-outline" onClick={() => setSettings(true)}>{t('ns_settings')}</button>}
      </header>
      <nav className="tabs" role="tablist">
        {tabs.map((x) => <button key={x} role="tab" aria-selected={tab === x} className={tab === x ? 'on' : ''} onClick={() => setParams({ tab: x }, { replace: true })}>{t(x === 'missed' ? 'fu_missed' : 'fu_waitlist')}</button>)}
      </nav>
      {tab === 'missed' && <Missed />}
      {tab === 'waitlist' && <Waitlist />}
      {settings && <NoShowSettings onClose={() => setSettings(false)} />}
    </>
  );
}

// ───────────────────────────── missed treatment

interface MissedRow {
  plan_id: string; title: string; status: string; patient_id: string; patient: string; record_no: string; dentist: string; has_mobile: boolean;
  value: number; categories: string[]; items_ar: string[]; items_en: string[]; days_since: number; urgency: number; acceptance: number; rank: number;
  last_outcome: string | null; last_contact: string | null; last_channel: string | null;
}

function Missed() {
  const { t, fail, toast, money, locale, readOnly } = useApp();
  const [rows, setRows] = useState<MissedRow[] | null>(null);
  const [call, setCall] = useState<MissedRow | null>(null);
  const load = () => api<MissedRow[]>('/clinic/missed').then(setRows).catch(fail);
  useEffect(() => { load(); }, []);
  const urg = (u: number) => (u >= 0.9 ? ['urg_high', 'chip-danger'] : u >= 0.5 ? ['urg_mid', 'chip-warning'] : ['urg_low', '']) as [Key, string];
  const total = rows?.reduce((s, r) => s + r.value, 0) ?? 0;

  return (
    <section className="card stack">
      {rows && rows.length > 0 && <div className="muted small"><span className="num">{rows.length}</span> · <span className="num">{money(total)}</span></div>}
      {rows && !rows.length && <p className="muted" style={{ margin: 0 }}>{t('fu_none')}</p>}
      {rows && rows.length > 0 && (
        <table className="tbl">
          <thead><tr><th>{t('patient')}</th><th>{t('tab_plans')}</th><th className="num">{t('fu_value')}</th><th>{t('fu_urgency')}</th><th>{t('fu_acceptance')}</th><th>{t('fu_last')}</th><th /></tr></thead>
          <tbody>{rows.map((r) => {
            const [uk, uc] = urg(r.urgency);
            const items = locale === 'ar' ? r.items_ar : r.items_en;
            return (
              <tr key={r.plan_id}>
                <td><Link to={`/patients/${r.patient_id}?tab=plans`} style={{ fontWeight: 600 }}>{r.patient}</Link><div className="muted small">{r.record_no} · {r.dentist}</div></td>
                <td className="small">{r.title}<div className="muted">{items.slice(0, 2).join('، ')}{items.length > 2 ? ` +${items.length - 2}` : ''}</div></td>
                <td className="num" style={{ fontWeight: 600 }}>{money(r.value)}</td>
                <td><span className={`chip ${uc}`}>{t(uk)}</span></td>
                <td><div className="row" style={{ gap: 8 }}><div className="meter" style={{ width: 70 }}><i style={{ width: `${r.acceptance * 100}%` }} /></div><span className="num small" dir="ltr">{Math.round(r.acceptance * 100)}%</span></div></td>
                <td className="small">{r.last_contact ? <>{fmtDate(r.last_contact, locale)}<div className="muted">{t(`ch_${r.last_channel}` as Key)}{r.last_outcome ? ` · ${t(`oc_${r.last_outcome}` as Key)}` : ''}</div></> : <span className="muted">{t('fu_never')}</span>}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{!readOnly && (
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn-outline btn-sm" disabled={!r.has_mobile} onClick={async () => {
                      try { await api(`/clinic/missed/${r.patient_id}/outreach`, { method: 'POST', body: { channel: 'whatsapp', plan_id: r.plan_id } }); toast(t('fu_sent')); load(); } catch (e) { fail(e); }
                    }}><Icon name="messages" size="sm" />{t('fu_remind')}</button>
                    <button className="btn btn-outline btn-sm" onClick={() => setCall(r)}>{t('fu_logCall')}</button>
                  </div>
                )}</td>
              </tr>
            );
          })}</tbody>
        </table>
      )}
      {call && <CallDialog row={call} onClose={() => setCall(null)} onDone={() => { setCall(null); toast(t('fu_logged')); load(); }} />}
    </section>
  );
}

function CallDialog({ row, onClose, onDone }: { row: MissedRow; onClose: () => void; onDone: () => void }) {
  const { t, fail } = useApp();
  const [outcome, setOutcome] = useState('no_answer');
  const [note, setNote] = useState('');
  return (
    <Dialog title={`${t('fu_logCall')} · ${row.patient}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(`/clinic/missed/${row.patient_id}/outreach`, { method: 'POST', body: { channel: 'call', outcome, note: note || undefined, plan_id: row.plan_id } }); onDone(); } catch (err) { fail(err); }
      }}>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="small" style={{ marginBottom: 6 }}>{t('fu_outcome')}</legend>
          <div className="flags">{['no_answer', 'will_book', 'booked', 'not_now', 'declined'].map((o) => (
            <button type="button" key={o} className={`chip ${outcome === o ? 'chip-ink' : ''}`} aria-pressed={outcome === o} onClick={() => setOutcome(o)}>{t(`oc_${o}` as Key)}</button>
          ))}</div>
        </fieldset>
        <label className="lbl">{t('note')}<textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── waitlist

interface WaitRow { id: string; patient_id: string; patient: string; record_no: string; has_mobile: boolean; dentist: string | null; procedure_ar: string | null; procedure_en: string | null; minutes: number; earliest: string; latest: string | null; note: string | null; offers: number }
interface Offer { id: string; starts_at: string; status: 'open' | 'taken' | 'expired'; dentist: string; chair: number; sent: number; taken_by: string | null }

function Waitlist() {
  const { t, fail, locale, me, pick, readOnly } = useApp();
  const tz = me!.branch.timezone;
  const [rows, setRows] = useState<WaitRow[] | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [adding, setAdding] = useState(false);
  const load = () => { api<WaitRow[]>('/clinic/waitlist').then(setRows).catch(fail); api<Offer[]>('/clinic/slot-offers').then(setOffers).catch(fail); };
  useEffect(() => { load(); }, [me!.branch.id]);
  const tone = { open: 'chip-warning', taken: 'chip-mint', expired: '' } as const;

  return (
    <div className="grid">
      <section className="card stack c8">
        <div className="row"><h2 className="card-t grow">{t('fu_waitlist')}</h2>{!readOnly && <button className="btn btn-ink btn-sm" onClick={() => setAdding(true)}><Icon name="plus" size="sm" />{t('wl_add')}</button>}</div>
        <p className="muted small" style={{ margin: 0 }}>{t('wl_how')}</p>
        {rows && !rows.length && <p className="muted" style={{ margin: 0 }}>{t('wl_none')}</p>}
        {rows && rows.length > 0 && (
          <table className="tbl">
            <thead><tr><th>{t('patient')}</th><th>{t('dentist')}</th><th>{t('procedure')}</th><th>{t('wl_from')}</th><th className="num">{t('wl_offers')}</th><th /></tr></thead>
            <tbody>{rows.map((w) => (
              <tr key={w.id}>
                <td><Link to={`/patients/${w.patient_id}`} style={{ fontWeight: 600 }}>{w.patient}</Link><div className="muted small">{w.record_no}{!w.has_mobile && ' · ⚠'}</div></td>
                <td className="small">{w.dentist ?? <span className="muted">{t('wl_anyDentist')}</span>}</td>
                <td className="small">{w.procedure_ar ? pick({ name_ar: w.procedure_ar, name_en: w.procedure_en ?? w.procedure_ar }) : '—'}<div className="muted num">{w.minutes} {t('minutes')}</div></td>
                <td className="small">{fmtDate(w.earliest, locale)}{w.latest && <> – {fmtDate(w.latest, locale)}</>}</td>
                <td className="num">{w.offers}</td>
                <td>{!readOnly && <button className="btn btn-outline btn-sm" onClick={async () => { try { await api(`/clinic/waitlist/${w.id}`, { method: 'DELETE' }); load(); } catch (e) { fail(e); } }}>{t('remove')}</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <section className="card stack c4" style={{ alignSelf: 'start' }}>
        <h2 className="card-t">{t('wl_recent')}</h2>
        {!offers.length ? <p className="muted small" style={{ margin: 0 }}>—</p> : (
          <div className="rows small">{offers.map((o) => (
            <div key={o.id}>
              <div className="grow">{fmtDate(o.starts_at, locale)} · <span className="num">{fmtTime(o.starts_at, locale, tz)}</span><div className="muted">{o.dentist} · {o.taken_by ?? `${o.sent} ${t('wl_offers')}`}</div></div>
              <span className={`chip ${tone[o.status]}`}>{t(`so_${o.status}` as Key)}</span>
            </div>
          ))}</div>
        )}
      </section>
      {adding && <WaitDialog onClose={() => setAdding(false)} onSaved={() => { setAdding(false); load(); }} />}
    </div>
  );
}

function WaitDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t, fail, toast, pick } = useApp();
  const [patient, setPatient] = useState<PatientLite | null>(null);
  const [dentists, setDentists] = useState<{ id: string; name: string }[]>([]);
  const [procs, setProcs] = useState<{ id: string; name_ar: string; name_en: string; default_minutes: number }[]>([]);
  const [x, setX] = useState({ dentist_id: '', procedure_id: '', earliest: '', latest: '', note: '' });
  useEffect(() => {
    api<{ id: string; name: string }[]>('/clinic/schedule/dentists').then(setDentists).catch(() => undefined);
    api<{ id: string; name_ar: string; name_en: string; default_minutes: number }[]>('/clinic/procedures').then(setProcs).catch(() => undefined);
  }, []);
  return (
    <Dialog title={t('wl_add')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        if (!patient) return;
        try {
          await api('/clinic/waitlist', { method: 'POST', body: { patient_id: patient.id, dentist_id: x.dentist_id || null, procedure_id: x.procedure_id || null, earliest: x.earliest || undefined, latest: x.latest || null, note: x.note || undefined } });
          toast(t('saved')); onSaved();
        } catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('patient')}<PatientPicker value={patient} onPick={setPatient} /></label>
        <div className="row">
          <label className="lbl grow">{t('dentist')}<select className="input" value={x.dentist_id} onChange={(e) => setX({ ...x, dentist_id: e.target.value })}>
            <option value="">{t('wl_anyDentist')}</option>{dentists.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
          <label className="lbl grow">{t('procedure')}<select className="input" value={x.procedure_id} onChange={(e) => setX({ ...x, procedure_id: e.target.value })}>
            <option value="">—</option>{procs.map((p) => <option key={p.id} value={p.id}>{pick(p)}</option>)}</select></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('wl_from')}<input className="input" type="date" value={x.earliest} onChange={(e) => setX({ ...x, earliest: e.target.value })} /></label>
          <label className="lbl grow">{t('wl_until')}<input className="input" type="date" value={x.latest} min={x.earliest || undefined} onChange={(e) => setX({ ...x, latest: e.target.value })} /></label>
        </div>
        <label className="lbl">{t('note')}<input className="input" value={x.note} onChange={(e) => setX({ ...x, note: e.target.value })} /></label>
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink" disabled={!patient}>{t('save')}</button></div>
      </form>
    </Dialog>
  );
}

function NoShowSettings({ onClose }: { onClose: () => void }) {
  const { t, fail, toast, can } = useApp();
  const [x, setX] = useState<{ threshold: number; extra_reminder: boolean; deposit: boolean; deposit_amount: number } | null>(null);
  useEffect(() => { api('/clinic/settings/noshow').then(setX).catch(fail); }, []);
  if (!x) return null;
  return (
    <Dialog title={t('ns_settings')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try { await api('/clinic/settings/noshow', { method: 'PUT', body: x }); toast(t('saved')); onClose(); } catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('ns_threshold')}
          <div className="row" style={{ gap: 10 }}><input type="range" min={10} max={80} step={5} value={Math.round(x.threshold * 100)} onChange={(e) => setX({ ...x, threshold: Number(e.target.value) / 100 })} className="grow" />
            <b className="num" dir="ltr">{Math.round(x.threshold * 100)}%</b></div></label>
        <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={x.extra_reminder} onChange={(e) => setX({ ...x, extra_reminder: e.target.checked })} />{t('ns_extra')}</label>
        {can('RCM-EINV') && (
          <>
            <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={x.deposit} onChange={(e) => setX({ ...x, deposit: e.target.checked })} />{t('ns_deposit')}</label>
            {x.deposit && <label className="lbl">{t('ns_depositAmount')}<input className="input num" type="number" min={1} required value={x.deposit_amount || ''} onChange={(e) => setX({ ...x, deposit_amount: Number(e.target.value) })} /></label>}
          </>
        )}
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}
