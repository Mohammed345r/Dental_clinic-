/**
 * The partner portal (FR-PKG-14, FR-PRT-01..05): an outside lab or aligner company signs in to its
 * own account and sees only the cases connected clinics assign to it — the same case page as the
 * clinic, from the partner's side — and the clinics it is connected to with its turnaround and
 * remake rate. The join page takes a clinic's invitation, with a sign-in or a partner trial (FR-PKG-15).
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, session } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { errorText } from '../i18n-errors';
import { Icon, LogoMark } from '../icons';
import { CaseWorkspace, STAGE_TONE } from './LabCase';

const OPEN = ['new', 'design', 'approval', 'production'] as const;
interface PCase {
  id: string; number: string; product_type: string; material: string | null; work: string; teeth: string[]; shade: string | null; due_date: string | null;
  stage: string; patient_ref: string | null; dentist_name: string | null; clinic_name: string; clinic_id: string; cost: number; remake_of: string | null; steps: number; steps_done: number;
}

export function PartnerCasesPage() {
  const { t, locale, fail } = useApp();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<PCase[] | null>(null);
  const [clinics, setClinics] = useState<{ clinic_id: string; clinic_name: string; status: string }[]>([]);
  const clinic = params.get('clinic') ?? '', closed = params.get('closed') === 'true', open = params.get('case');
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); };
  const load = () => api<PCase[]>(`/partner/cases?${clinic ? `clinic_id=${clinic}&` : ''}${closed ? 'closed=true' : ''}`).then(setRows).catch(fail);
  useEffect(() => { load(); }, [clinic, closed, open]);
  useEffect(() => { api<typeof clinics>('/partner/clinics').then((c) => setClinics(c.filter((x) => x.status === 'active'))).catch(() => undefined); }, []);
  const cols = closed ? [...OPEN, 'delivered', 'fitted'] : OPEN;
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('prt_cases')}</h1><p className="muted small">{t('prt_casesLead')}</p></div></header>
      <section className="card stack">
        <div className="row wrap">
          {clinics.length > 1 && <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('prt_clinics')} value={clinic} onChange={(e) => set('clinic', e.target.value)}>
            <option value="">{t('prt_allClinics')}</option>{clinics.map((c) => <option key={c.clinic_id} value={c.clinic_id}>{c.clinic_name}</option>)}</select>}
          <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={closed} onChange={(e) => set('closed', e.target.checked ? 'true' : '')} />{t('lw_showClosed')}</label>
        </div>
        {rows?.length === 0 ? <div className="empty">{t('prt_noCases')}</div> : rows && (
          <div className="lab-board" style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(200px, 1fr))` }}>{cols.map((s) => {
            const col = rows.filter((r) => r.stage === s);
            return (
              <div key={s} className="lab-col">
                <h3><span className={`chip ${STAGE_TONE[s]}`}>{t(`lst_${s}` as Key)}</span><span className="muted num">{col.length}</span></h3>
                {col.map((r) => {
                  const late = r.due_date && r.due_date.slice(0, 10) < new Date().toISOString().slice(0, 10) && OPEN.includes(r.stage as typeof OPEN[number]);
                  return (
                    <button key={r.id} className={`lab-card${late ? ' flagged' : ''}`} onClick={() => set('case', r.id)}>
                      <span className="row" style={{ gap: 6 }}><b className="num grow">{r.number}</b>{r.remake_of && <span className="chip chip-warning">{t('lab_remake')}</span>}</span>
                      <span>{r.clinic_name}</span>
                      <span className="muted">{t(`lp_${r.product_type}` as Key)}{r.teeth.length > 0 && <span className="num"> · {r.teeth.join(', ')}</span>}{r.shade && <span className="ltr"> · {r.shade}</span>}</span>
                      <span className="caption muted">{r.patient_ref} · {r.dentist_name}</span>
                      {s === 'production' && r.steps > 0 && <span className="bar"><i style={{ width: `${(100 * r.steps_done) / r.steps}%` }} /></span>}
                      <span className="row caption" style={{ gap: 6 }}><span className="grow">{r.due_date ? fmtDate(r.due_date, locale) : '—'}</span>{late && <span className="chip chip-danger">{t('lf_overdue')}</span>}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}</div>
        )}
      </section>
      {open && <CaseWorkspace side="partner" id={open} onClose={() => set('case', '')} />}
    </>
  );
}

interface PClinic { id: string; clinic_id: string; clinic_name: string; kind: string; status: string; accepted_at: string | null; cases: number; open: number; turnaround_days: number | null; remake_rate: number | null }

export function PartnerClinicsPage() {
  const { t, locale, fail, toast, readOnly, me } = useApp();
  const [rows, setRows] = useState<PClinic[] | null>(null);
  const [code, setCode] = useState('');
  const load = () => api<PClinic[]>('/partner/clinics').then(setRows).catch(fail);
  useEffect(() => { load(); }, []);
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('prt_clinics')}</h1><p className="muted small">{t('prt_clinicsLead')}</p></div></header>
      <section className="card stack">
        {me?.user.is_owner && !readOnly && (
          <form className="row" onSubmit={async (e) => {
            e.preventDefault();
            const token = code.trim().split('/').pop() ?? '';
            try { const r = await api<{ clinic_name: string }>('/partner/links/accept', { method: 'POST', body: { token } }); toast(`${t('prt_connected')} ${r.clinic_name}`); setCode(''); load(); } catch (x) { fail(x); }
          }}>
            <input className="input ltr grow" placeholder={t('prt_acceptToken')} aria-label={t('prt_acceptToken')} value={code} onChange={(e) => setCode(e.target.value)} />
            <button className="btn btn-ink" disabled={code.trim().length < 10}>{t('prt_accept')}</button>
          </form>
        )}
        {rows?.length === 0 ? <div className="empty">{t('prt_noClinics')}</div> : rows && (
          <table className="tbl">
            <thead><tr><th>{t('prt_clinics')}</th><th>{t('status')}</th><th className="end">{t('lpa_cases')}</th><th className="end">{t('lpa_openCases')}</th><th className="end">{t('lpa_turnaround')}</th><th className="end">{t('lpa_remakeRate')}</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id} className={r.status === 'active' ? 'clickable' : ''}>
                <td>{r.status === 'active' ? <Link to={`/?clinic=${r.clinic_id}`}><b>{r.clinic_name}</b></Link> : <b>{r.clinic_name}</b>}</td>
                <td><span className={`chip ${r.status === 'active' ? 'chip-mint' : ''}`}>{t(`lpa_status_${r.status}` as Key)}</span>{r.accepted_at && <div className="caption muted">{fmtDate(r.accepted_at, locale)}</div>}</td>
                <td className="end num">{r.cases}</td><td className="end num">{r.open}</td>
                <td className="end num">{r.turnaround_days == null ? '—' : `${r.turnaround_days} ${t('lpa_days')}`}</td>
                <td className="end num">{r.remake_rate == null ? '—' : `${r.remake_rate}%`}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </>
  );
}

const INVITE_KEY = 'holool.partnerInvite';
/** After signing in from an invitation, come back to it. */
export const pendingInvite = () => sessionStorage.getItem(INVITE_KEY);

export function PartnerJoinPage() {
  const { token } = useParams<{ token: string }>();
  const { t, locale, me, reload, setLocale } = useApp();
  const nav = useNavigate();
  const [inv, setInv] = useState<{ clinic_name: string; name: string; email: string } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [pkgs, setPkgs] = useState<{ slug: string; name_ar: string; name_en: string; trial_days: number }[]>([]);
  const [x, setX] = useState({ clinicName: '', ownerName: '', email: '', mobile: '', password: '', country: 'EG' as 'EG' | 'SA' | 'AE' | 'OTHER' });
  useEffect(() => {
    api<typeof inv>(`/partner/invites/${token}`).then((i) => { setInv(i); setX((v) => ({ ...v, clinicName: i!.name, email: i!.email })); })
      .catch((e) => setErr(e instanceof ApiError ? errorText(e, locale) : t('error')));
    api<typeof pkgs>('/public/packages?audience=partner').then(setPkgs).catch(() => undefined);
  }, [token]);
  const accept = async () => {
    setBusy(true); setErr('');
    try { await api('/partner/links/accept', { method: 'POST', body: { token } }); sessionStorage.removeItem(INVITE_KEY); nav('/clinics', { replace: true }); }
    catch (e) { setErr(e instanceof ApiError ? errorText(e, locale) : t('error')); } finally { setBusy(false); }
  };
  const pkg = pkgs.find((p) => p.trial_days > 0) ?? pkgs[0];
  const currency = ({ EG: 'EGP', SA: 'SAR', AE: 'AED', OTHER: 'USD' } as const)[x.country];

  return (
    <div className="auth-wrap" style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 'var(--space-5)' }}>
      <div className="card stack" style={{ width: 'min(560px, 100%)' }}>
        <div className="row"><span className="logo grow"><LogoMark /><span>HOLOOL Dental</span></span>
          <button className="btn btn-sm btn-outline" onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}>{locale === 'ar' ? 'English' : 'العربية'}</button></div>
        <h1 style={{ margin: 0, fontSize: 26, lineHeight: '34px' }}>{t('prt_join')}</h1>
        {inv && <p style={{ margin: 0 }}><b>{inv.clinic_name}</b> {t('prt_invitesYou')}</p>}
        {err && <div className="banner danger" role="alert">{err}</div>}
        {inv && me?.tenant.kind === 'partner' && (
          <button className="btn btn-ink" disabled={busy} onClick={accept}><Icon name="check" size="sm" />{t('prt_accept')}</button>
        )}
        {inv && me && me.tenant.kind !== 'partner' && <div className="banner warning">{t('prt_signedAsClinic')}</div>}
        {inv && !me && (
          <>
            <div className="domain stack">
              <p className="small" style={{ margin: 0 }}>{t('prt_haveAccount')}</p>
              <button className="btn btn-outline" onClick={() => { sessionStorage.setItem(INVITE_KEY, token!); nav('/', { replace: true }); }}>{t('signIn')}</button>
            </div>
            {pkg && (
              <form className="domain stack" onSubmit={async (e) => {
                e.preventDefault(); setBusy(true); setErr('');
                try {
                  const r = await api<{ token: string }>('/public/signup', { method: 'POST', body: {
                    package: pkg.slug, mode: 'trial', cycle: 'monthly', currency, branches: 1, locale, ...x,
                  } });
                  session.setToken(r.token); await reload();
                  await api('/partner/links/accept', { method: 'POST', body: { token } });
                  nav('/clinics', { replace: true });
                } catch (e2) { setErr(e2 instanceof ApiError ? errorText(e2, locale) : t('error')); } finally { setBusy(false); }
              }}>
                <h2 style={{ margin: 0, fontSize: 18 }}>{t('prt_subscribe')}</h2>
                <p className="caption muted" style={{ margin: 0 }}><b>{locale === 'ar' ? pkg.name_ar : pkg.name_en}</b><br />{t('prt_subscribeHint')}</p>
                <div className="row">
                  <label className="lbl grow">{t('prt_labName')}<input className="input" required minLength={2} value={x.clinicName} onChange={(e) => setX({ ...x, clinicName: e.target.value })} /></label>
                  <label className="lbl grow">{t('prt_ownerName')}<input className="input" required minLength={2} value={x.ownerName} onChange={(e) => setX({ ...x, ownerName: e.target.value })} /></label>
                </div>
                <div className="row">
                  <label className="lbl grow">{t('email')}<input className="input ltr" type="email" required value={x.email} onChange={(e) => setX({ ...x, email: e.target.value })} /></label>
                  <label className="lbl grow">{t('mobile')}<input className="input ltr" required pattern="\+?[0-9]{8,15}" value={x.mobile} onChange={(e) => setX({ ...x, mobile: e.target.value })} /></label>
                </div>
                <div className="row">
                  <label className="lbl grow">{t('password')}<input className="input ltr" type="password" required minLength={8} autoComplete="new-password" value={x.password} onChange={(e) => setX({ ...x, password: e.target.value })} /></label>
                  <label className="lbl grow">{t('country')}<select className="input" value={x.country} onChange={(e) => setX({ ...x, country: e.target.value as typeof x.country })}>
                    {(['EG', 'SA', 'AE', 'OTHER'] as const).map((c) => <option key={c} value={c}>{t(`country_${c}` as Key)}</option>)}</select></label>
                </div>
                <button className="btn btn-ink" disabled={busy}>{t('prt_startTrial')}</button>
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
}
