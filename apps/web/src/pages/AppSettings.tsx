/** Settings cards for the patient app: reception QR (FR-MOB-02), points and referral rewards (FR-FAM-02/03, FR-RFP-03),
 *  the referral report (FR-RFP-04) and the patients' data requests (FR-MOB-07). */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { Icon } from '../icons';
import { fmtDate, type Key } from '../i18n';
import { useQr } from './Print';

export function PatientAppCard() {
  const { t, toast, fail } = useApp();
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => {
    api<{ link: string }>('/clinic/online-booking').then((r) => setLink(`${location.origin}/app/c/${r.link.split('/book/')[1]}`)).catch(fail);
  }, []);
  const qr = useQr(link);
  if (!link) return null;
  return (
    <section className="card c5 stack" id="patient-app" aria-labelledby="pa-t">
      <div className="row"><div className="it"><Icon name="patients" /></div><h2 id="pa-t" className="card-t grow">{t('pa_title')}</h2></div>
      <p className="muted small">{t('pa_joinLead')}</p>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        {qr && <div className="qr-box" dangerouslySetInnerHTML={{ __html: qr }} />}
        <div className="grow stack" style={{ gap: 8 }}>
          <div className="code-box ltr">{link}</div>
          <button className="btn btn-outline btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => { navigator.clipboard?.writeText(link); toast(t('pa_copied')); }}>{t('pa_share')}</button>
        </div>
      </div>
    </section>
  );
}

interface Loyalty { enabled: boolean; points_per_100: number; points_per_visit: number; points_per_review: number; money_per_point: number; expiry_days: number | null }

export function LoyaltyCard() {
  const { t, toast, fail, readOnly, me, money } = useApp();
  const [l, setL] = useState<Loyalty | null>(null);
  const [reward, setReward] = useState(0);
  const [mods, setMods] = useState({ loyalty: false, referrals: false });
  useEffect(() => {
    api<{ loyalty: Loyalty; referral_reward: number; modules: { loyalty: boolean; referrals: boolean } }>('/clinic/settings/loyalty')
      .then((r) => { setL(r.loyalty); setReward(r.referral_reward); setMods(r.modules); }).catch(fail);
  }, []);
  if (!l || (!mods.loyalty && !mods.referrals)) return null;
  const off = readOnly || !me!.user.is_owner;
  const num = (k: keyof Loyalty, label: Key, step = 1) => (
    <label className="lbl">{t(label)}<input className="input" type="number" min={0} step={step} disabled={off || !l.enabled} value={(l[k] as number | null) ?? ''}
      onChange={(e) => setL({ ...l, [k]: e.target.value === '' ? null : Number(e.target.value) })} /></label>
  );
  const save = async () => {
    try { await api('/clinic/settings/loyalty', { method: 'PUT', body: { ...(mods.loyalty ? { loyalty: { ...l, expiry_days: l.expiry_days || null } } : {}), ...(mods.referrals ? { referral_reward: reward } : {}) } }); toast(t('saved')); } catch (e) { fail(e); }
  };
  return (
    <section className="card c5 stack" id="loyalty" aria-labelledby="loy-t">
      <div className="row"><div className="it"><Icon name="payments" /></div><h2 id="loy-t" className="card-t grow">{t('pa_loyalty')}</h2></div>
      <p className="muted small">{t('pa_loyaltyLead')}</p>
      {mods.loyalty && (<>
        <label className="row small"><input type="checkbox" disabled={off} checked={l.enabled} onChange={(e) => setL({ ...l, enabled: e.target.checked })} />{t('pa_loyaltyOn')}</label>
        <div className="form-grid">
          {num('points_per_100', 'pa_per100', 0.5)}
          {num('points_per_visit', 'pa_perVisit')}
          {num('money_per_point', 'pa_moneyPerPoint', 0.01)}
          <label className="lbl">{t('pa_expiryDays')}<input className="input" type="number" min={30} placeholder={t('pa_never')} disabled={off || !l.enabled} value={l.expiry_days ?? ''} onChange={(e) => setL({ ...l, expiry_days: e.target.value ? Number(e.target.value) : null })} /></label>
        </div>
        {l.enabled && l.points_per_100 > 0 && <p className="caption muted">1000 → {l.points_per_100 * 10} {t('pa_points')} = {money(l.points_per_100 * 10 * l.money_per_point)}</p>}
      </>)}
      {mods.referrals && <label className="lbl">{t('pa_referralReward')}<input className="input" type="number" min={0} disabled={off} value={reward} onChange={(e) => setReward(Number(e.target.value))} /></label>}
      <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} disabled={off} onClick={save}>{t('save')}</button>
    </section>
  );
}

export function ReferralReportCard() {
  const { t, fail, money } = useApp();
  const [r, setR] = useState<{ referrers: { id: string; name: string; record_no: string; referred: number; converted: number; earned: number }[]; totals: { referred: number; converted: number; paid: number } } | null>(null);
  useEffect(() => { api('/clinic/referral-program').then(setR).catch(fail); }, []);
  if (!r) return null;
  return (
    <section className="card c7 stack" id="referrals" aria-labelledby="rfp-t">
      <div className="row"><div className="it"><Icon name="patients" /></div><h2 id="rfp-t" className="card-t grow">{t('pa_referralReport')}</h2></div>
      <div className="row" style={{ gap: 24 }}>
        <div><span className="muted small">{t('pa_referred')}</span><div className="fig num" style={{ fontSize: 28 }}>{r.totals.referred}</div></div>
        <div><span className="muted small">{t('pa_converted')}</span><div className="fig num" style={{ fontSize: 28 }}>{r.totals.converted}</div></div>
        <div><span className="muted small">{t('pa_paid')}</span><div className="fig num" style={{ fontSize: 28 }}>{money(r.totals.paid)}</div></div>
      </div>
      {r.referrers.length > 0 && (
        <table className="tbl"><thead><tr><th>{t('pa_referrers')}</th><th>{t('pa_referred')}</th><th>{t('pa_converted')}</th><th>{t('pa_paid')}</th></tr></thead>
          <tbody>{r.referrers.map((x) => <tr key={x.id}><td>{x.name} <span className="caption muted ltr">{x.record_no}</span></td><td className="num">{x.referred}</td><td className="num">{x.converted}</td><td className="num">{money(x.earned)}</td></tr>)}</tbody>
        </table>
      )}
    </section>
  );
}

export function DataRequestsCard() {
  const { t, locale, fail, toast, readOnly } = useApp();
  const [list, setList] = useState<{ id: string; kind: string; status: string; patient: string; record_no: string; patient_id: string; created_at: string }[] | null>(null);
  const load = () => api('/clinic/data-requests').then(setList).catch(fail);
  useEffect(() => { load(); }, []);
  const close = async (id: string, status: 'done' | 'refused') => { try { await api(`/clinic/data-requests/${id}/close`, { method: 'POST', body: { status } }); toast(t('saved')); load(); } catch (e) { fail(e); } };
  if (!list) return null;
  return (
    <section className="card c5 stack" id="data-requests" aria-labelledby="dr-t">
      <div className="row"><div className="it"><Icon name="security" /></div><h2 id="dr-t" className="card-t grow">{t('pa_dataRequests')}</h2>{list.length > 0 && <span className="chip chip-warning">{list.length}</span>}</div>
      {!list.length ? <p className="muted small">{t('pa_noRequests')}</p> : (
        <div className="rows">
          {list.map((r) => (
            <div key={r.id}>
              <div className="grow"><a className="link" href={`/patients/${r.patient_id}`}>{r.patient}</a> <span className="caption muted ltr">{r.record_no}</span>
                <div className="caption muted">{t(r.kind === 'export' ? 'pa_reqExport' : 'pa_reqDeletion')} · {fmtDate(r.created_at, locale)}</div></div>
              {!readOnly && <button className="btn btn-ink btn-sm" onClick={() => close(r.id, 'done')}>{t('pa_markDone')}</button>}
              {!readOnly && <button className="btn btn-outline btn-sm" onClick={() => close(r.id, 'refused')}>{t('pa_refuse')}</button>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
