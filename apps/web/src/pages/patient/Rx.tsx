/** E-prescribing with live safety checks (FR-RX-01..06) and e-consent (FR-RX-07/08). */
import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import { SignaturePad } from '../../ui';
import type { Patient } from '../PatientFile';

interface Drug { id: string; generic: string; name_en: string; name_ar: string; form: string; strength: string; classes: string[] }
interface RxAlert { code: string; severity: 'high' | 'moderate' | 'low'; blocking: boolean; reason_en: string; reason_ar: string; source: { kind: string; label: string; date: string | null } | null; alternatives: string[] }
interface RxItem { id: string; drug_id: string; name_en: string; name_ar: string; strength: string; dose: string; frequency: string; duration_days: number; instructions: string | null; alerts: RxAlert[]; override_reason: string | null }
interface Rx { id: string; status: 'draft' | 'signed'; dentist_id: string; dentist_name: string; created_at: string; signed_at: string | null; items: RxItem[] }
interface Template { id: string; title_ar: string; title_en: string }
interface Consent { id: string; title_ar: string; title_en: string; body: string; created_at: string; signed_at: string | null; signer_name: string | null; device: string | null; by_link: boolean }

export function RxTab({ patient, onChange }: { patient: Patient; onChange: () => void }) {
  const { t, me, locale, fail, toast, readOnly } = useApp();
  const [list, setList] = useState<Rx[] | null>(null);
  const load = () => api<Rx[]>(`/clinic/patients/${patient.id}/prescriptions`).then(setList).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

  async function newRx() {
    try { await api(`/clinic/patients/${patient.id}/prescriptions`, { method: 'POST', body: {} }); load(); } catch (e) { fail(e); }
  }
  async function sign(rx: Rx) {
    try { await api(`/clinic/prescriptions/${rx.id}/sign`, { method: 'POST', body: {} }); toast(t('saved')); load(); onChange(); } catch (e) { fail(e); }
  }
  async function removeItem(rx: Rx, it: RxItem) {
    try { await api(`/clinic/prescriptions/${rx.id}/items/${it.id}`, { method: 'DELETE' }); load(); } catch (e) { fail(e); }
  }
  const hasDraft = list?.some((r) => r.status === 'draft' && r.dentist_id === me!.user.id);

  return (
    <div className="grid">
      <section className="stack" style={{ gridColumn: 'span 8' }}>
        <div className="row"><span className="grow" />
          {!hasDraft && <button className="btn btn-ink" disabled={readOnly} onClick={newRx}><Icon name="plus" size="sm" />{t('newRx')}</button>}</div>
        {list?.length === 0 && <div className="card empty">{t('noRx')}</div>}
        {list?.map((rx) => (
          <div key={rx.id} className="card stack">
            <div className="hd-row">
              <h2 className="card-t">{rx.dentist_name}</h2>
              <span className={`chip ${rx.status === 'signed' ? 'chip-mint' : ''}`}>{t(`rs_${rx.status}` as Key)}</span>
              <span className="caption muted">{fmtDate(rx.signed_at ?? rx.created_at, locale)}</span>
              {rx.status === 'signed' && <a className="btn btn-sm btn-outline" href={`/print/rx/${rx.id}`} target="_blank" rel="noopener">{t('print')}</a>}
              {!readOnly && rx.status === 'draft' && rx.dentist_id === me!.user.id &&
                <button className="btn btn-sm btn-ink" disabled={!rx.items.length} onClick={() => sign(rx)}>{t('sign')}</button>}
            </div>
            {rx.items.length > 0 && (
              <div className="rows">{rx.items.map((it) => (
                <div key={it.id}>
                  <div className="grow">
                    <b>{locale === 'ar' ? it.name_ar : it.name_en}</b> <span className="muted ltr small">{it.strength}</span>
                    <div className="small">{it.dose} · {it.frequency} · {it.duration_days} {t('dayUnit')}{it.instructions ? ` · ${it.instructions}` : ''}</div>
                    {it.alerts.length > 0 && <div className="caption" style={{ color: 'var(--warning)' }}>
                      {it.alerts.map((a) => (locale === 'ar' ? a.reason_ar : a.reason_en)).join(' · ')}{it.override_reason ? ` — ${it.override_reason}` : ''}</div>}
                  </div>
                  {!readOnly && rx.status === 'draft' && <button className="btn btn-sm btn-outline" onClick={() => removeItem(rx, it)}>{t('remove')}</button>}
                </div>
              ))}</div>
            )}
            {!readOnly && rx.status === 'draft' && rx.dentist_id === me!.user.id && <AddDrug rx={rx} onAdded={load} />}
          </div>
        ))}
      </section>
      <Consents patient={patient} />
    </div>
  );
}

function AddDrug({ rx, onAdded }: { rx: Rx; onAdded: () => void }) {
  const { t, locale, fail, toast } = useApp();
  const [q, setQ] = useState('');
  const [drugs, setDrugs] = useState<Drug[]>([]);
  const [drug, setDrug] = useState<Drug | null>(null);
  const [alerts, setAlerts] = useState<RxAlert[]>([]);
  const [f, setF] = useState({ dose: '', frequency: '', duration_days: 5, instructions: '', override_reason: '' });
  useEffect(() => {
    if (drug) return;
    const h = setTimeout(() => api<Drug[]>(`/clinic/drugs?q=${encodeURIComponent(q)}`).then((r) => setDrugs(r.slice(0, 8))).catch(fail), 200);
    return () => clearTimeout(h);
  }, [q, drug]);

  async function choose(d: Drug) {
    setDrug(d); setAlerts([]);
    try { setAlerts((await api<{ alerts: RxAlert[] }>(`/clinic/prescriptions/${rx.id}/check`, { method: 'POST', body: { drug_id: d.id } })).alerts); } catch (e) { fail(e); }
  }
  const blocking = alerts.some((a) => a.blocking);
  async function submit(e: FormEvent) {
    e.preventDefault(); if (!drug) return;
    try {
      await api(`/clinic/prescriptions/${rx.id}/items`, { method: 'POST', body: {
        drug_id: drug.id, dose: f.dose, frequency: f.frequency, duration_days: Number(f.duration_days),
        instructions: f.instructions || undefined, override_reason: f.override_reason || undefined,
      } });
      toast(t('saved')); setDrug(null); setQ(''); setAlerts([]); setF({ dose: '', frequency: '', duration_days: 5, instructions: '', override_reason: '' }); onAdded();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'rx_blocked') setAlerts(err.details?.alerts ?? alerts);
      fail(err);
    }
  }

  return (
    <form className="domain stack" onSubmit={submit}>
      {!drug ? (
        <>
          <input className="input" placeholder={t('searchDrug')} aria-label={t('searchDrug')} value={q} onChange={(e) => setQ(e.target.value)} />
          {drugs.length > 0 && <div className="picklist">{drugs.map((d) => (
            <button type="button" key={d.id} onClick={() => choose(d)}>
              <b className="grow">{locale === 'ar' ? d.name_ar : d.name_en}</b><span className="muted ltr">{d.strength} · {d.form}</span>
            </button>
          ))}</div>}
        </>
      ) : (
        <>
          <div className="row">
            <b className="grow">{locale === 'ar' ? drug.name_ar : drug.name_en} <span className="muted ltr small">{drug.strength}</span></b>
            <button type="button" className="btn btn-sm btn-outline" onClick={() => { setDrug(null); setAlerts([]); }}>{t('clear')}</button>
          </div>
          {alerts.map((a, i) => (
            <div key={i} className={`rx-alert ${a.severity}`} role="alert">
              <b>{locale === 'ar' ? a.reason_ar : a.reason_en}</b>
              {a.source && <small>{t('source')}: {a.source.label}{a.source.date ? ` · ${fmtDate(a.source.date, locale)}` : ''}{a.source.kind === 'patient' ? ` · ${t('unverified')}` : ''}</small>}
              {a.alternatives.length > 0 && <small>{t('saferChoice')}: <span className="ltr">{a.alternatives.join(', ')}</span></small>}
              {a.blocking && <small><b>{t('blocking')}</b></small>}
            </div>
          ))}
          <div className="form two">
            <label className="lbl">{t('dose')}<input className="input" required placeholder={locale === 'ar' ? 'قرص واحد' : '1 tablet'} value={f.dose} onChange={(e) => setF({ ...f, dose: e.target.value })} /></label>
            <label className="lbl">{t('frequency')}<input className="input" required placeholder={locale === 'ar' ? 'كل 8 ساعات' : 'every 8 hours'} value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value })} /></label>
            <label className="lbl">{t('days')}<input className="input" type="number" min={1} max={365} required value={f.duration_days} onChange={(e) => setF({ ...f, duration_days: Number(e.target.value) })} /></label>
            <label className="lbl">{t('instructions')}<input className="input" value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} /></label>
            {blocking && <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('overrideReason')}
              <input className="input" required minLength={5} value={f.override_reason} onChange={(e) => setF({ ...f, override_reason: e.target.value })} /></label>}
          </div>
          <button className={`btn ${blocking ? 'btn-danger' : 'btn-ink'}`} style={{ alignSelf: 'flex-end' }}>{t('addDrug')}</button>
        </>
      )}
    </form>
  );
}

function Consents({ patient }: { patient: Patient }) {
  const { t, locale, pick, fail, toast, readOnly } = useApp();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [list, setList] = useState<Consent[]>([]);
  const [tpl, setTpl] = useState('');
  const [signing, setSigning] = useState<Consent | null>(null);
  const load = () => api<Consent[]>(`/clinic/patients/${patient.id}/consents`).then(setList).catch(fail);
  useEffect(() => {
    api<Template[]>('/clinic/consent-templates').then((r) => { setTemplates(r); setTpl(r[0]?.id ?? ''); }).catch(fail);
    load();
  }, [patient.id]);
  const title = (c: { title_ar: string; title_en: string }) => pick({ name_ar: c.title_ar, name_en: c.title_en });

  async function create(channel: 'tablet' | 'link') {
    try {
      const c = await api<Consent>(`/clinic/patients/${patient.id}/consents`, { method: 'POST', body: { template_id: tpl, channel } });
      await load();
      if (channel === 'tablet') {
        const t2 = templates.find((x) => x.id === tpl)!;
        setSigning({ ...c, title_ar: t2.title_ar, title_en: t2.title_en, by_link: false });
      } else toast(patient.mobile ? t('linkSent') : t('saved'));
    } catch (e) { fail(e); }
  }

  return (
    <aside className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
      <h2 className="card-t">{t('consents')}</h2>
      {!readOnly && templates.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <select className="input" value={tpl} onChange={(e) => setTpl(e.target.value)} aria-label={t('newConsent')}>
            {templates.map((x) => <option key={x.id} value={x.id}>{title(x)}</option>)}
          </select>
          <div className="row">
            <button className="btn btn-sm btn-ink grow" onClick={() => create('tablet')}>{t('onTablet')}</button>
            <button className="btn btn-sm btn-outline grow" onClick={() => create('link')}>{t('byLink')}</button>
          </div>
        </div>
      )}
      {list.length === 0 ? <div className="muted small">{t('nothingYet')}</div> : (
        <div className="rows small">{list.map((c) => (
          <div key={c.id}>
            <div className="grow"><b>{title(c)}</b>
              <div className="caption muted">{c.signed_at ? `${c.signer_name} · ${fmtDate(c.signed_at, locale)}` : fmtDate(c.created_at, locale)}</div></div>
            {c.signed_at ? <><span className="chip chip-mint">{t('signed')}</span><a className="btn btn-sm btn-outline" href={`/print/consent/${c.id}`} target="_blank" rel="noopener">{t('print')}</a></>
              : !readOnly ? <button className="btn btn-sm btn-outline" onClick={() => setSigning(c)}>{t('onTablet')}</button>
              : <span className="chip chip-warning">{t('awaitingSignature')}</span>}
          </div>
        ))}</div>
      )}
      {signing && <SignConsent consent={signing} patient={patient} title={title(signing)} onClose={() => setSigning(null)} onSigned={() => { setSigning(null); load(); toast(t('signed')); }} />}
    </aside>
  );
}

function SignConsent({ consent, patient, title, onClose, onSigned }: { consent: Consent; patient: Patient; title: string; onClose: () => void; onSigned: () => void }) {
  const { t, fail } = useApp();
  const [signer, setSigner] = useState(`${patient.first_name} ${patient.last_name}`);
  const [sig, setSig] = useState<string | null>(null);
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); if (!sig) return;
        try { await api(`/clinic/consents/${consent.id}/sign`, { method: 'POST', body: { signer_name: signer, signature: sig, device: 'clinic tablet' } }); onSigned(); } catch (err) { fail(err); }
      }}>
        <div className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto', background: 'var(--surface-100)', padding: 12, borderRadius: 'var(--radius-md)' }}>{consent.body}</div>
        <label className="lbl">{t('signerName')}<input className="input" required minLength={2} value={signer} onChange={(e) => setSigner(e.target.value)} /></label>
        <SignaturePad onChange={setSig} />
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink" disabled={!sig}>{t('signed')}</button></div>
      </form>
    </Dialog>
  );
}
