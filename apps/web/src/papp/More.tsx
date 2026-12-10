/** Profiles, language, privacy and data requests (FR-MOB-06/07), and the printable summary (FR-MED-10). */
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useApp } from '../app-context';
import type { Key } from '../i18n';
import { Icon, LogoMark } from '../icons';
import { papi } from './api';
import { dateIn, Frame, usePatient, useProfile } from './PatientApp';

export function MoreTab() {
  const { t, locale, setLocale, fail, toast } = useApp();
  const { me, reload, signOut } = usePatient();
  const { p, base } = useProfile();
  const nav = useNavigate();
  const [name, setName] = useState(me.account.name ?? '');
  const [deleting, setDeleting] = useState(false);
  const lang = async (l: 'ar' | 'en') => { localStorage.setItem('holool.plocale', l); setLocale(l); papi('/me', { method: 'PATCH', body: { locale: l } }).catch(() => {}); };
  const saveName = async () => { try { await papi('/me', { method: 'PATCH', body: { name } }); toast(t('saved')); reload(); } catch (e) { fail(e); } };
  const del = async () => { try { await papi('/me/delete', { method: 'POST', body: {} }); signOut(); } catch (e) { fail(e); } };
  return (
    <Frame title={t('pa_tabMore')}>
      <div className="card rows">
        {me.profiles.map((x) => (
          <button key={x.id} className={`prof-row ${x.id === p.id ? 'on' : ''}`} onClick={() => nav(`/app/p/${x.id}/home`)}>
            <span className="av sm">{x.first_name.slice(0, 1)}</span>
            <div className="grow"><b>{x.name}</b><div className="small muted">{x.clinic} · {t(x.relation === 'self' ? 'pa_me' : 'pa_family')}</div></div>
            {x.id === p.id && <Icon name="check" size="sm" />}
          </button>
        ))}
      </div>
      <div className="card rows">
        <Link to={`${base}/privacy`} className="prof-row"><span className="it"><Icon name="security" /></span><b className="grow">{t('pa_privacy')}</b><span className="flip"><Icon name="chevron" size="sm" /></span></Link>
        <Link to="/app/export" className="prof-row"><span className="it"><Icon name="reports" /></span><b className="grow">{t('pa_export')}</b><span className="flip"><Icon name="chevron" size="sm" /></span></Link>
        <div className="prof-row"><span className="it"><Icon name="globe" /></span><b className="grow">{t('pa_language')}</b>
          <div className="seg"><button className={locale === 'ar' ? 'on' : ''} onClick={() => lang('ar')}>العربية</button><button className={locale === 'en' ? 'on' : ''} onClick={() => lang('en')}>English</button></div>
        </div>
      </div>
      <div className="card stack" style={{ gap: 8 }}>
        <label className="lbl">{t('pa_yourName')}<input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <div className="row"><span className="grow small muted" dir="ltr">{me.account.mobile}</span><button className="btn btn-outline btn-sm" onClick={saveName}>{t('save')}</button></div>
      </div>
      <button className="btn btn-outline" onClick={signOut}><Icon name="logout" size="sm" />{t('signOut')}</button>
      {!deleting ? <button className="btn btn-outline danger-t" onClick={() => setDeleting(true)}>{t('pa_deleteAccount')}</button> : (
        <div className="card stack" style={{ gap: 8 }}>
          <p className="small" style={{ margin: 0 }}>{t('pa_deleteLead')}</p>
          <div className="row"><button className="btn btn-danger grow" onClick={del}>{t('pa_deleteConfirm')}</button><button className="btn btn-outline" onClick={() => setDeleting(false)}>{t('cancel')}</button></div>
        </div>
      )}
      <p className="caption muted" style={{ textAlign: 'center' }}><span className="logo"><LogoMark /><span>HOLOOL</span></span></p>
    </Frame>
  );
}

interface Privacy { marketing: boolean; recording: boolean; sharing: boolean; share_medical: boolean; requests: { id: string; kind: 'export' | 'deletion'; status: string; created_at: string }[] }

export function PrivacyPage() {
  const { t, locale, fail, toast } = useApp();
  const { reload } = usePatient();
  const { p, base } = useProfile();
  const [v, setV] = useState<Privacy | null>(null);
  const load = () => papi<Privacy>(`/p/${p.id}/privacy`).then(setV).catch(fail);
  useEffect(() => { load(); }, [p.id]);
  const set = async (k: keyof Privacy, val: boolean) => {
    try { await papi(`/p/${p.id}/privacy`, { method: 'PUT', body: { [k]: val } }); setV((x) => x && { ...x, [k]: val }); if (k === 'share_medical') reload(); } catch (e) { fail(e); }
  };
  const ask = async (kind: 'export' | 'deletion') => { try { await papi(`/p/${p.id}/data-requests`, { body: { kind } }); toast(t('pa_sent')); load(); } catch (e) { fail(e); } };
  const Toggle = ({ k, label, lead }: { k: keyof Privacy; label: Key; lead?: Key }) => (
    <label className="prof-row toggle">
      <div className="grow"><b>{t(label)}</b>{lead && <div className="small muted">{t(lead)}</div>}</div>
      <input type="checkbox" role="switch" checked={!!v?.[k]} onChange={(e) => set(k, e.target.checked)} />
    </label>
  );
  return (
    <Frame title={t('pa_privacy')} back={`${base}/more`}>
      {v && (<>
        <div className="card rows">
          {p.relation === 'self' && <Toggle k="share_medical" label="pa_shareMedical" lead="pa_shareMedicalLead" />}
          <Toggle k="marketing" label="pa_c_marketing" />
          <Toggle k="recording" label="pa_c_recording" />
          <Toggle k="sharing" label="pa_c_sharing" />
        </div>
        <span className="lbl">{t('pa_requests')}</span>
        <div className="card stack" style={{ gap: 8 }}>
          <button className="btn btn-outline" onClick={() => ask('export')}>{t('pa_reqExport')}</button>
          <button className="btn btn-outline danger-t" onClick={() => ask('deletion')}>{t('pa_reqDeletion')}</button>
          {v.requests.length > 0 && (
            <div className="rows">
              {v.requests.map((r) => <div key={r.id}><span className="grow small">{t(r.kind === 'export' ? 'pa_reqExport' : 'pa_reqDeletion')} · {dateIn(r.created_at, locale)}</span>
                <span className={`chip ${r.status === 'done' ? 'chip-mint' : r.status === 'refused' ? 'chip-danger' : ''}`}>{t(`pa_req_${r.status}` as Key)}</span></div>)}
            </div>
          )}
        </div>
      </>)}
    </Frame>
  );
}

interface Export {
  account: { mobile: string; name: string | null }; generated_at: string;
  entries: { kind: string; label: string; detail: string | null; data: any; entry_date: string | null; subject_patient_id: string | null }[];
  clinics: { clinic: string; relation: string; patient_id: string; patient: { first_name: string; last_name: string; record_no: string; birth_date: string | null };
    items: { kind: string; label: string; detail: string | null; source: string }[];
    rx: { id: string; signed_at: string; dentist_name: string; items: { name_ar: string; name_en: string; dose: string; frequency: string; duration_days: number }[] }[];
    visits: { starts_at: string; dentist: string; procedure_ar: string | null; procedure_en: string | null; timezone: string }[] }[];
}

/** FR-MED-10: everything on one printable page, to take to any doctor. */
export function ExportPage() {
  const { t, locale, pick, fail } = useApp();
  const [x, setX] = useState<Export | null>(null);
  useEffect(() => { papi<Export>('/export').then(setX).catch(fail); }, []);
  if (!x) return null;
  const own = x.entries.filter((e) => !e.subject_patient_id);
  return (
    <div className="print-wrap">
      <div className="print-bar no-print"><Link className="btn btn-outline btn-sm" to="/app">{t('pa_back')}</Link><span className="grow" /><button className="btn btn-ink btn-sm" onClick={() => print()}>{t('pa_print')}</button></div>
      <div className="sheet export-sheet">
        <div className="sheet-hd"><div className="grow"><div className="sheet-clinic">{x.account.name ?? x.clinics[0]?.patient.first_name}</div><div className="sheet-sub" dir="ltr">{x.account.mobile}</div></div>
          <div className="sheet-dr sheet-sub">{t('pa_generated')} {dateIn(x.generated_at, locale)}</div></div>
        {own.length > 0 && (<section><b>{t('pa_myEntries')}</b><ul className="sheet-items">{own.map((e, i) => <li key={i}>{t(`pa_k_${e.kind}` as Key)}: {e.label}{e.data?.value ? ` — ${e.data.value} ${e.data.unit ?? ''}` : ''}{e.detail ? ` (${e.detail})` : ''}{e.entry_date ? ` · ${e.entry_date}` : ''}</li>)}</ul></section>)}
        {x.clinics.map((c, i) => (
          <section key={i} className="stack" style={{ gap: '2mm' }}>
            <div className="sheet-pt"><b>{c.clinic}</b><span>{c.patient.first_name} {c.patient.last_name}</span><span className="sheet-k">{t('recordNo')}</span><span>{c.patient.record_no}</span></div>
            {c.items.length > 0 && <ul className="sheet-items">{c.items.map((m, j) => <li key={j}>{t(`pa_k_${m.kind}` as Key)}: {m.label}{m.detail ? ` (${m.detail})` : ''}{m.source === 'patient' ? ` · ${t('pa_reported')}` : ''}</li>)}</ul>}
            {c.rx.length > 0 && <div><b>{t('pa_meds')}</b><ul className="sheet-items">{c.rx.flatMap((r) => r.items.map((it, j) => <li key={r.id + j}>{pick(it)} — {it.dose}, {it.frequency}, {it.duration_days} {t('days')} <span className="sheet-sub">({r.dentist_name}, {dateIn(r.signed_at, locale)})</span></li>))}</ul></div>}
            {c.visits.length > 0 && <div><b>{t('pa_past')}</b><ul className="sheet-items">{c.visits.map((v, j) => <li key={j}>{dateIn(v.starts_at, locale, undefined, v.timezone)} — {(locale === 'ar' ? v.procedure_ar : v.procedure_en) ?? ''} · {v.dentist}</li>)}</ul></div>}
          </section>
        ))}
        <div className="sheet-ft"><span className="sheet-brand"><LogoMark /> HOLOOL Dental</span></div>
      </div>
    </div>
  );
}

interface ChatMsg { id: string; kind: 'in' | 'out'; channel: string; body: string; author_name: string | null; author_kind: string; created_at: string }

/** FRD 17 / LOY-INBOX: the patient writes to the clinic; it joins their thread in the clinic's inbox. */
export function ChatPage() {
  const { t, locale, fail } = useApp();
  const { p, base } = useProfile();
  const [msgs, setMsgs] = useState<ChatMsg[] | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const load = () => papi<{ messages: ChatMsg[] }>(`/p/${p.id}/chat`).then((r) => setMsgs(r.messages)).catch(fail);
    load();
    const h = setInterval(load, 10_000);
    return () => clearInterval(h);
  }, [p.id]);
  const time = (iso: string) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  return (
    <Frame title={t('pa_chat')} back={`${base}/home`}>
      <p className="small muted" style={{ margin: 0 }}>{t('pa_chatLead')}</p>
      <div className="card">
        {msgs && msgs.length === 0 && <p className="muted small" style={{ margin: 0 }}>{t('pa_chatEmpty')}</p>}
        <ol className="thread" aria-live="polite">
          {msgs?.map((m) => (
            <li key={m.id} className={`msg ${m.kind === 'in' ? 'mine' : ''}`}>
              <div className="caption"><b>{m.kind === 'in' ? t('wc_you') : m.author_name ?? p.clinic}</b> <span className="muted num">{time(m.created_at)}</span></div>
              <p style={{ margin: '4px 0 0', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{m.body}</p>
            </li>
          ))}
        </ol>
      </div>
      <form className="row" style={{ gap: 8 }} onSubmit={async (e) => {
        e.preventDefault(); if (!text.trim()) return; setBusy(true);
        try { setMsgs((await papi<{ messages: ChatMsg[] }>(`/p/${p.id}/chat`, { body: { text } })).messages); setText(''); } catch (x) { fail(x); } finally { setBusy(false); }
      }}>
        <input className="input grow" aria-label={t('wc_write')} placeholder={t('wc_write')} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn btn-ink" disabled={busy || !text.trim()}>{t('ib_send')}</button>
      </form>
    </Frame>
  );
}
