/**
 * Morning huddle (FRD 10.1, BI-HUDDLE): today's patients with what to act on for each — money owed,
 * treatment not booked, overdue recall, insurance not verified, birthdays, no-show risk — and the
 * owner's WhatsApp delivery settings.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtTime, ymdIn } from '../i18n';
import { Dialog } from '../Shell';
import { NoShowChip } from './FollowUp';

interface HPatient {
  appointment_id: string; patient_id: string; patient: string; record_no: string; starts_at: string; status: string; dentist: string; chair: number;
  procedure_ar: string | null; procedure_en: string | null; balance: number; unscheduled: { value: number; items: number } | null;
  recall_overdue: boolean; insurance_unverified: boolean; birthday: boolean; noshow: { score: number; level: 'low' | 'medium' | 'high' | null } | null; alerts: string[];
}
interface Huddle { date: string; branch: string; summary: Record<'visits' | 'owing' | 'owing_amount' | 'unscheduled' | 'unscheduled_value' | 'recall' | 'insurance' | 'birthdays' | 'high_risk', number>; patients: HPatient[] }

export function HuddlePage() {
  const { t, fail, me, locale, money, pick } = useApp();
  const tz = me!.branch.timezone;
  const [date, setDate] = useState(ymdIn(new Date(), tz));
  const [h, setH] = useState<Huddle | null>(null);
  const [settings, setSettings] = useState(false);
  useEffect(() => { api<Huddle>(`/clinic/huddle?date=${date}`).then(setH).catch(fail); }, [date, me!.branch.id]);
  const s = h?.summary;
  const tiles: [string, number | undefined, string | null, string][] = s ? [
    [t('hd_visits'), s.visits, null, ''], [t('hd_owing'), s.owing, s.owing ? money(s.owing_amount) : null, 'danger-t'],
    [t('hd_unscheduled'), s.unscheduled, s.unscheduled ? money(s.unscheduled_value) : null, ''], [t('hd_recall'), s.recall, null, ''],
    [t('hd_insurance'), s.insurance, null, 'warning-t'], [t('hd_highRisk'), s.high_risk, null, 'danger-t'],
  ] : [];

  return (
    <>
      <header className="top">
        <div className="grow"><h1>{t('huddle')}</h1><p className="muted small">{t('hd_lead')}</p></div>
        <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label={t('date')} style={{ width: 'auto' }} />
        {me!.user.is_owner && <button className="btn btn-outline" onClick={() => setSettings(true)}>{t('hd_settings')}</button>}
      </header>
      {h && (
        <div className="stack">
          <div className="grid">
            {tiles.map(([label, n, sub, tone]) => (
              <div key={label} className="card kc" style={{ gridColumn: 'span 2' }}>
                <h3 className="card-t small">{label}</h3>
                <div className={`fig num ${n ? tone : ''}`} style={{ fontSize: 30, lineHeight: '38px' }}>{n ?? 0}</div>
                {sub && <div className="muted small num">{sub}</div>}
              </div>
            ))}
          </div>
          <section className="card">
            {!h.patients.length ? <p className="muted" style={{ margin: 0 }}>{t('hd_none')}</p> : (
              <table className="tbl">
                <thead><tr><th>{t('time')}</th><th>{t('patient')}</th><th>{t('dentist')}</th><th>{t('hd_flags')}</th></tr></thead>
                <tbody>{h.patients.map((p) => (
                  <tr key={p.appointment_id}>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}>{fmtTime(p.starts_at, locale, tz)}</td>
                    <td><Link to={`/patients/${p.patient_id}`} style={{ fontWeight: 600 }}>{p.patient}</Link><div className="muted small">{p.record_no}{p.procedure_ar ? ` · ${pick({ name_ar: p.procedure_ar, name_en: p.procedure_en ?? p.procedure_ar })}` : ''}</div></td>
                    <td className="small">{p.dentist}<div className="muted">{t('chair')} {p.chair}</div></td>
                    <td><div className="flags">
                      {p.alerts.length > 0 && <span className="chip chip-danger" title={p.alerts.join('، ')}>{t('hd_alerts')}: {p.alerts[0]}</span>}
                      {p.balance > 0 && <Link to={`/patients/${p.patient_id}?tab=billing`} className="chip chip-danger">{t('hd_owing')} · <span className="num">{money(p.balance)}</span></Link>}
                      {p.unscheduled && <Link to={`/patients/${p.patient_id}?tab=plans`} className="chip chip-violet">{t('hd_unscheduled')} · <span className="num">{money(p.unscheduled.value)}</span></Link>}
                      {p.recall_overdue && <span className="chip chip-warning">{t('hd_recall')}</span>}
                      {p.insurance_unverified && <Link to={`/patients/${p.patient_id}?tab=insurance`} className="chip chip-warning">{t('hd_insurance')}</Link>}
                      {p.birthday && <span className="chip chip-mint">🎂 {t('hd_birthday')}</span>}
                      <NoShowChip risk={p.noshow?.score ?? null} level={p.noshow?.level ?? null} />
                    </div></td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </section>
        </div>
      )}
      {settings && <HuddleSettings onClose={() => setSettings(false)} />}
    </>
  );
}

function HuddleSettings({ onClose }: { onClose: () => void }) {
  const { t, fail, toast, pick } = useApp();
  const [x, setX] = useState<{ send: boolean; time: string; roles: string[]; available_roles: { id: string; name_ar: string; name_en: string }[] } | null>(null);
  useEffect(() => { api('/clinic/settings/huddle').then(setX).catch(fail); }, []);
  if (!x) return null;
  return (
    <Dialog title={t('hd_settings')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try { await api('/clinic/settings/huddle', { method: 'PUT', body: { send: x.send, time: x.time, roles: x.roles } }); toast(t('saved')); onClose(); } catch (err) { fail(err); }
      }}>
        <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={x.send} onChange={(e) => setX({ ...x, send: e.target.checked })} />{t('hd_send')}</label>
        <label className="lbl">{t('hd_time')}<input className="input" type="time" value={x.time} onChange={(e) => setX({ ...x, time: e.target.value })} style={{ width: 'auto' }} /></label>
        <fieldset className="lbl" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="small" style={{ marginBottom: 6 }}>{t('hd_roles')}</legend>
          <div className="flags">{x.available_roles.map((r) => {
            const on = x.roles.includes(r.id);
            return <button type="button" key={r.id} className={`chip ${on ? 'chip-ink' : ''}`} aria-pressed={on} onClick={() => setX({ ...x, roles: on ? x.roles.filter((i) => i !== r.id) : [...x.roles, r.id] })}>{pick(r)}</button>;
          })}</div>
        </fieldset>
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}
