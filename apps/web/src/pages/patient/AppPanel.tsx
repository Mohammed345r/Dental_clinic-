/** The patient app from the clinic's side: invite (FR-MOB-02), family (FR-FAM-01..05), points and referrals. */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { Dialog } from '../../Shell';
import { Icon } from '../../icons';
import { PatientPicker, type PatientLite } from '../../ui';
import { useQr } from '../Print';
import { fmtDate } from '../../i18n';

interface Fam { id: string; name: string; payer_patient_id: string; members: { id: string; first_name: string; last_name: string; record_no: string; is_payer: boolean; wallet: number; points: number }[] }
interface AppInfo {
  linked: boolean; links: { relation: string; share_medical: boolean; created_at: string }[]; family: Fam | null;
  consents: { marketing: string | null; recording: string | null; sharing: string | null };
  referral: { code: string | null; referred_by: { id: string; name: string } | null }; points: { points: number; earned: number } | null;
}

export function AppPanel({ patient, onClose }: { patient: { id: string; first_name: string; last_name: string; mobile: string | null }; onClose: () => void }) {
  const { t, can, locale, money, fail, toast, readOnly } = useApp();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [famName, setFamName] = useState(patient.last_name);
  const [adding, setAdding] = useState<PatientLite | null>(null);
  const qr = useQr(link);
  const load = () => api<AppInfo>(`/clinic/patients/${patient.id}/app`).then(setInfo).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

  const invite = async (send?: 'whatsapp' | 'sms') => {
    try { const r = await api<{ link: string }>(`/clinic/patients/${patient.id}/app-invite`, { method: 'POST', body: send ? { send } : {} }); setLink(r.link); if (send) toast(t('pa_sent')); } catch (e) { fail(e); }
  };
  const fam = info?.family;
  const famCall = async (path: string, method: string, body?: object) => { try { await api(path, { method, body }); load(); } catch (e) { fail(e); } };

  return (
    <Dialog title={t('pa_invite')} onClose={onClose} wide>
      {info && (
        <div className="grid">
          <section className="stack" style={{ gridColumn: 'span 6' }}>
            <div className="row"><span className={`chip ${info.linked ? 'chip-mint dot' : ''}`}>{t(info.linked ? 'pa_linked' : 'pa_notLinked')}</span>
              {info.links[0] && <span className="caption muted">{fmtDate(info.links[0].created_at, locale)}</span>}
              {info.links[0] && !info.links[0].share_medical && <span className="chip">{t('pa_shareMedical')} ✕</span>}
            </div>
            {can('ENG-BOOK') && !readOnly && (<>
              <p className="small muted" style={{ margin: 0 }}>{t('pa_inviteLead')}</p>
              {!link ? <button className="btn btn-ink" onClick={() => invite()}><Icon name="plus" size="sm" />{t('pa_invite')}</button> : (
                <div className="row" style={{ alignItems: 'flex-start' }}>
                  {qr && <div className="qr-box" dangerouslySetInnerHTML={{ __html: qr }} />}
                  <div className="grow stack" style={{ gap: 8 }}>
                    <div className="code-box ltr" style={{ wordBreak: 'break-all' }}>{link}</div>
                    <div className="row" style={{ flexWrap: 'wrap' }}>
                      <button className="btn btn-outline btn-sm" onClick={() => { navigator.clipboard?.writeText(link); toast(t('pa_copied')); }}>{t('pa_share')}</button>
                      {patient.mobile && <button className="btn btn-outline btn-sm" onClick={() => invite('whatsapp')}>{t('pa_inviteSend')}</button>}
                      {patient.mobile && <button className="btn btn-outline btn-sm" onClick={() => invite('sms')}>{t('pa_inviteSms')}</button>}
                    </div>
                  </div>
                </div>
              )}
            </>)}
            <div className="rows small">
              <div><span className="grow">{t('pa_c_marketing')}</span><b>{info.consents.marketing ? '✓' : '—'}</b></div>
              <div><span className="grow">{t('pa_c_recording')}</span><b>{info.consents.recording ? '✓' : '—'}</b></div>
              <div><span className="grow">{t('pa_c_sharing')}</span><b>{info.consents.sharing ? '✓' : '—'}</b></div>
              {info.points && <div><span className="grow">{t('pa_points')}</span><b className="num">{info.points.points}</b></div>}
              {info.referral.code && <div><span className="grow">{t('pa_refer')}</span><b className="ltr">{info.referral.code}</b></div>}
              {info.referral.referred_by && <div><span className="grow">{t('pa_referred')} ←</span><b>{info.referral.referred_by.name}</b></div>}
            </div>
          </section>

          {can('LOY-FAMILY') && (
            <section className="stack" style={{ gridColumn: 'span 6' }}>
              <h3 className="card-t">{t('pa_familyCard')}{fam ? ` · ${fam.name}` : ''}</h3>
              {!fam ? (
                readOnly ? <p className="muted small">{t('pa_noFamily')}</p> : (
                  <form className="row" onSubmit={(e) => { e.preventDefault(); famCall('/clinic/families', 'POST', { name: famName, payer_patient_id: patient.id }); }}>
                    <input className="input grow" aria-label={t('pa_familyName')} value={famName} onChange={(e) => setFamName(e.target.value)} required />
                    <button className="btn btn-ink btn-sm">{t('pa_newFamily')}</button>
                  </form>
                )
              ) : (<>
                <div className="rows">
                  {fam.members.map((m) => (
                    <div key={m.id}>
                      <span className="av sm">{m.first_name[0]}</span>
                      <div className="grow"><b>{m.first_name} {m.last_name}</b> {m.is_payer && <span className="chip chip-blue">{t('pa_payer')}</span>}
                        <div className="caption muted num">{t('pa_wallet')} {money(m.wallet)} · {t('pa_points')} {m.points}</div></div>
                      {!readOnly && !m.is_payer && <button className="btn btn-outline btn-sm" onClick={() => famCall(`/clinic/families/${fam.id}`, 'PATCH', { payer_patient_id: m.id })}>{t('pa_makePayer')}</button>}
                      {!readOnly && (!m.is_payer || fam.members.length === 1) && <button className="btn btn-outline btn-sm" onClick={() => famCall(`/clinic/families/${fam.id}/members/${m.id}`, 'DELETE')}>{t('pa_remove')}</button>}
                    </div>
                  ))}
                </div>
                {!readOnly && (
                  <div className="row">
                    <div className="grow"><PatientPicker value={adding} onPick={setAdding} /></div>
                    <button className="btn btn-ink btn-sm" disabled={!adding} onClick={async () => { await famCall(`/clinic/families/${fam.id}/members`, 'POST', { patient_id: adding!.id }); setAdding(null); }}>{t('pa_addMember')}</button>
                  </div>
                )}
              </>)}
            </section>
          )}
        </div>
      )}
      <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-outline" onClick={onClose}>{t('close')}</button></div>
    </Dialog>
  );
}
