/**
 * The patient app (FRD 17), a mobile-first PWA under /app, built on components/PatientApp:
 * one primary "next visit" card, Ice Blue shortcut tiles, the floating pill tab bar.
 * One account (mobile + one-time code) opens every clinic record linked to it, the patient's own and,
 * for the person who pays, the family's; each clinic shows only what its package offers (17.2).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ApiError } from '../api';
import { useApp } from '../app-context';
import { fmtMoney, fmtTime, minutesIn, ymdIn, type Key, type Locale } from '../i18n';
import { errorText } from '../i18n-errors';
import { Icon, LogoMark } from '../icons';
import { papi, psession, type Me, type Profile, type PVisit } from './api';
import { FileTab, MedsPage, PlansPage, ConsentsPage } from './Records';
import { MoneyTab, ReferPage, FamilyPage } from './Money';
import { MoreTab, ExportPage, PrivacyPage, ChatPage } from './More';

interface PCtx { me: Me; reload: () => Promise<void>; signOut: () => void }
const Ctx = createContext<PCtx | null>(null);
export const usePatient = () => useContext(Ctx)!;

/** The profile named in the URL, with helpers bound to it. */
export function useProfile() {
  const { me } = usePatient();
  const { link = '' } = useParams();
  const p = me.profiles.find((x) => x.id === link)!;
  const { locale } = useApp();
  return { p, has: (f: string) => p.features.includes(f), money: (n: number | string | null | undefined) => fmtMoney(n, locale, p.currency), base: `/app/p/${p.id}` };
}

export const dateIn = (iso: string, locale: Locale, o: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }, tz?: string) =>
  new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { ...o, ...(tz ? { timeZone: tz } : {}) }).format(new Date(iso));

export function PatientApp() {
  const { locale, setLocale } = useApp();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!psession.token);

  // Installable on the phone's home screen, opening straight into the app.
  useEffect(() => {
    if (document.querySelector('link[rel=manifest]')) return;
    const l = Object.assign(document.createElement('link'), { rel: 'manifest', href: '/app.webmanifest' });
    document.head.appendChild(l);
  }, []);
  // First visit: follow the phone's language (17.1).
  useEffect(() => {
    if (!localStorage.getItem('holool.plocale')) {
      const l: Locale = navigator.language?.toLowerCase().startsWith('ar') ? 'ar' : 'en';
      localStorage.setItem('holool.plocale', l);
      if (l !== locale) setLocale(l);
    }
  }, []);

  const reload = useCallback(async () => {
    if (!psession.token) { setMe(null); setLoading(false); return; }
    try { setMe(await papi<Me>('/me')); } catch { setMe(null); } finally { setLoading(false); }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    const out = () => setMe(null);
    window.addEventListener('holool:patient-out', out);
    return () => window.removeEventListener('holool:patient-out', out);
  }, []);

  if (loading) return null;
  if (!me) return <SignIn onIn={reload} />;
  const signOut = () => { papi('/auth/logout', { method: 'POST', body: {} }).catch(() => {}); psession.set(null); setMe(null); };
  return (
    <Ctx.Provider value={{ me, reload, signOut }}>
      <Routes>
        <Route path="/app/join/:token" element={<JoinInvite />} />
        <Route path="/app/c/:slug" element={<JoinClinic />} />
        <Route path="/app/export" element={<ExportPage />} />
        <Route path="/app/p/:link/*" element={<ProfileShell />} />
        <Route path="*" element={<Landing />} />
      </Routes>
    </Ctx.Provider>
  );
}

/** Where the app opens: the last profile used, or the first. */
function Landing() {
  const { me } = usePatient();
  const pending = sessionStorage.getItem('holool.pjoin');
  if (pending) { sessionStorage.removeItem('holool.pjoin'); return <Navigate to={pending} replace />; }
  const last = localStorage.getItem('holool.pprofile');
  const p = me.profiles.find((x) => x.id === last) ?? me.profiles[0];
  if (p) return <Navigate to={`/app/p/${p.id}/home`} replace />;
  return <NoProfiles />;
}

export function Frame({ title, back, children, action }: { title?: string; back?: string; children: ReactNode; action?: ReactNode }) {
  const { t } = useApp();
  return (
    <div className="papp">
      <div className="papp-col">
        {title !== undefined && (
          <div className="bar-h">
            {back && <Link className="btn btn-outline btn-icon btn-sm" to={back} aria-label={t('pa_back')}><span className="flip"><Icon name="chevron" size="sm" /></span></Link>}
            <h2>{title}</h2>
            {action}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function NoProfiles() {
  const { t } = useApp();
  const { signOut } = usePatient();
  return (
    <Frame>
      <div className="row"><span className="logo grow"><LogoMark /><span>HOLOOL</span></span><button className="btn btn-outline btn-sm" onClick={signOut}>{t('signOut')}</button></div>
      <div className="card empty"><Icon name="clinic" size="lg" /><b>{t('pa_noProfiles')}</b><p className="muted">{t('pa_noProfilesLead')}</p></div>
    </Frame>
  );
}

// ───────────────────────────── Sign-in (FR-MOB-01)

function SignIn({ onIn }: { onIn: () => Promise<void> }) {
  const { t, locale, setLocale } = useApp();
  const { pathname } = useLocation();
  const [mobile, setMobile] = useState('+20');
  const [ch, setCh] = useState<{ challenge: string; to: string } | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // An invitation or QR opened before signing in is finished right after.
  useEffect(() => { if (/^\/app\/(join|c)\//.test(pathname)) sessionStorage.setItem('holool.pjoin', pathname); }, [pathname]);

  const run = async (f: () => Promise<void>) => {
    setBusy(true); setErr('');
    try { await f(); } catch (e) { setErr(e instanceof ApiError ? errorText(e, locale) : t('error')); } finally { setBusy(false); }
  };
  return (
    <Frame>
      <div className="row">
        <span className="logo grow"><LogoMark /><span>HOLOOL</span></span>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => { const l = locale === 'ar' ? 'en' : 'ar'; localStorage.setItem('holool.plocale', l); setLocale(l); }}><Icon name="globe" size="sm" />{t('language')}</button>
      </div>
      <div className="stack" style={{ gap: 4, marginTop: 24 }}>
        <h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('pa_title')}</h1>
        <p className="muted">{t('pa_signInLead')}</p>
      </div>
      {!ch ? (
        <form className="card stack" onSubmit={(e) => { e.preventDefault(); run(async () => setCh(await papi('/auth/start', { body: { mobile: mobile.replace(/[\s-]/g, ''), locale } }))); }}>
          <label className="lbl">{t('mobile')}
            <input className="input" dir="ltr" inputMode="tel" autoComplete="tel" required value={mobile} onChange={(e) => setMobile(e.target.value)} />
          </label>
          <span className="caption muted">{t('pa_mobileHint')}</span>
          {err && <div className="banner danger" role="alert">{err}</div>}
          <button className="btn btn-ink btn-lg" disabled={busy}>{t('pa_sendCode')}</button>
        </form>
      ) : (
        <form className="card stack" onSubmit={(e) => { e.preventDefault(); run(async () => {
          const r = await papi<{ token: string }>('/auth/verify', { body: { challenge: ch.challenge, code, locale, device: navigator.userAgent.slice(0, 200) } });
          psession.set(r.token); await onIn();
        }); }}>
          <p className="muted">{t('pa_codeSent')} <bdi dir="ltr">{ch.to}</bdi></p>
          <label className="lbl">{t('pa_code')}
            <input className="input code-in" dir="ltr" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" required autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          </label>
          {err && <div className="banner danger" role="alert">{err}</div>}
          <button className="btn btn-ink btn-lg" disabled={busy || code.length !== 6}>{t('pa_verify')}</button>
          <button type="button" className="btn btn-outline" onClick={() => { setCh(null); setCode(''); setErr(''); }}>{t('pa_otherNumber')}</button>
        </form>
      )}
    </Frame>
  );
}

// ───────────────────────────── Linking (FR-MOB-02)

const redeemed = new Set<string>();

function JoinInvite() {
  const { token = '' } = useParams();
  const { t, fail } = useApp();
  const { reload } = usePatient();
  const nav = useNavigate();
  useEffect(() => {
    // An invitation is good once: never send it twice (React runs effects twice in development).
    if (redeemed.has(token)) return;
    redeemed.add(token);
    papi<{ profile: string }>(`/join/${token}`, { method: 'POST', body: {} })
      .then(async (r) => { await reload(); nav(`/app/p/${r.profile}/home`, { replace: true }); })
      .catch((e) => { fail(e); nav('/app', { replace: true }); });
  }, [token]);
  return <Frame><p className="muted" role="status">{t('pa_joining')}</p></Frame>;
}

function JoinClinic() {
  const { slug = '' } = useParams();
  const { t, locale, fail } = useApp();
  const { me, reload } = usePatient();
  const nav = useNavigate();
  const ref = new URLSearchParams(useLocation().search).get('ref') ?? undefined;
  const [clinic, setClinic] = useState<{ name: string } | null>(null);
  const [err, setErr] = useState('');
  const [f, setF] = useState({ first_name: me.account.name?.split(' ')[0] ?? '', last_name: me.account.name?.split(' ').slice(1).join(' ') ?? '' });
  useEffect(() => { papi(`/clinics/${slug}`).then(setClinic).catch((e) => setErr(e instanceof ApiError ? errorText(e, locale) : t('error'))); }, [slug]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const r = await papi<{ profile: string }>(`/clinics/${slug}/join`, { body: { ...f, ref, locale } });
      await reload(); nav(`/app/p/${r.profile}/home`, { replace: true });
    } catch (x) { fail(x); }
  };
  return (
    <Frame title={t('pa_joinClinic')} back="/app">
      {err ? <div className="banner danger">{err}</div> : clinic && (
        <form className="card stack" onSubmit={submit}>
          <b style={{ fontSize: 18 }}>{clinic.name}</b>
          <p className="muted small">{t('pa_joinLead')}</p>
          <label className="lbl">{t('firstName')}<input className="input" required value={f.first_name} onChange={(e) => setF({ ...f, first_name: e.target.value })} /></label>
          <label className="lbl">{t('lastName')}<input className="input" required value={f.last_name} onChange={(e) => setF({ ...f, last_name: e.target.value })} /></label>
          <button className="btn btn-ink btn-lg">{t('pa_join')}</button>
        </form>
      )}
    </Frame>
  );
}

// ───────────────────────────── A profile, with the tab bar

function ProfileShell() {
  const { me } = usePatient();
  const { link = '' } = useParams();
  const { t } = useApp();
  const p = me.profiles.find((x) => x.id === link);
  useEffect(() => { if (p) localStorage.setItem('holool.pprofile', p.id); }, [p?.id]);
  if (!p) return <Navigate to="/app" replace />;
  const tabs: [string, string, Key][] = [
    ['home', 'home', 'pa_tabHome'], ['visits', 'appointments', 'pa_tabVisits'],
    ...(p.features.includes('file') ? [['file', 'clinical-records', 'pa_tabFile'] as [string, string, Key]] : []),
    ...(p.features.includes('payments') || p.features.includes('wallet') ? [['money', 'payments', 'pa_tabMoney'] as [string, string, Key]] : []),
    ['more', 'settings', 'pa_tabMore'],
  ];
  return (
    <>
      <Routes>
        <Route path="home" element={<HomeTab />} />
        <Route path="visits" element={<VisitsTab />} />
        <Route path="book" element={<BookPage />} />
        <Route path="file" element={<FileTab />} />
        <Route path="meds" element={<MedsPage />} />
        <Route path="plans" element={<PlansPage />} />
        <Route path="consents" element={<ConsentsPage />} />
        <Route path="money" element={<MoneyTab />} />
        <Route path="family" element={<FamilyPage />} />
        <Route path="refer" element={<ReferPage />} />
        <Route path="privacy" element={<PrivacyPage />} />
        <Route path="more" element={<MoreTab />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="*" element={<Navigate to="home" replace />} />
      </Routes>
      <nav className="tabbar" aria-label={t('pa_title')}>
        {tabs.map(([to, icon, label]) => (
          <NavLink key={to} to={`/app/p/${p.id}/${to}`} className={({ isActive }) => (isActive ? 'on' : '')} aria-label={t(label)}>
            {({ isActive }) => (<><Icon name={icon} />{isActive && <b>{t(label)}</b>}</>)}
          </NavLink>
        ))}
      </nav>
    </>
  );
}

/** Who this profile is, with a switcher when the account has several. */
export function ProfileHead() {
  const { me } = usePatient();
  const { p } = useProfile();
  const { t } = useApp();
  const nav = useNavigate();
  return (
    <div className="row hi">
      <span className="av lg">{p.first_name.slice(0, 1)}</span>
      <div className="grow">
        <small>{p.clinic}{p.relation === 'family' ? ` · ${t('pa_family')}` : ''}</small>
        <b>{t('pa_hi')} {p.first_name}</b>
      </div>
      {me.profiles.length > 1 && (
        <select className="input switcher" aria-label={t('pa_switch')} value={p.id} onChange={(e) => nav(`/app/p/${e.target.value}/home`)}>
          {me.profiles.map((x) => <option key={x.id} value={x.id}>{x.first_name} · {x.clinic}</option>)}
        </select>
      )}
    </div>
  );
}

// ───────────────────────────── Home

interface Home {
  patient: { first_name: string; last_name: string; record_no: string };
  next: PVisit[]; balance: number | null; wallet: { available: number } | null; points: { points: number } | null;
  pending: { consents: number; plans: number };
}

function HomeTab() {
  const { t, locale, fail } = useApp();
  const { p, has, money, base } = useProfile();
  const [h, setH] = useState<Home | null>(null);
  const load = () => papi<Home>(`/p/${p.id}/home`).then(setH).catch(fail);
  useEffect(() => { setH(null); load(); }, [p.id]);
  const nav = useNavigate();
  const act = async (v: PVisit, action: 'confirm' | 'cancel') => {
    if (action === 'cancel' && !confirm(t('pa_cancelSure'))) return;
    try { await papi(`/p/${p.id}/visits/${v.id}/${action}`, { method: 'POST', body: {} }); load(); } catch (e) { fail(e); }
  };
  const tiles: [string, string, Key][] = [
    ...(has('booking') ? [['book', 'calendar-check', 'pa_bookNow'] as [string, string, Key]] : []),
    ...(has('chat') ? [['chat', 'messages', 'pa_chat'] as [string, string, Key]] : []),
    ...(has('medications') ? [['meds', 'supplies', 'pa_meds'] as [string, string, Key]] : []),
    ...(has('plans') ? [['plans', 'tooth', 'pa_plans'] as [string, string, Key]] : []),
    ...(has('referrals') ? [['refer', 'patients', 'pa_refer'] as [string, string, Key]] : []),
    ...(has('consents') ? [['consents', 'security', 'pa_consents'] as [string, string, Key]] : []),
    ...(has('family') ? [['family', 'branches', 'pa_family'] as [string, string, Key]] : []),
  ];
  const v = h?.next[0];
  return (
    <Frame>
      <ProfileHead />
      {p.read_only && <div className="banner warning">{t('pa_readOnly')}</div>}
      {!h ? <div className="card next skeleton" /> : v ? (
        <div className="card dark next">
          <div className="row"><span className="muted grow" style={{ fontSize: 13 }}>{t('yourVisit')}</span><span className="chip chip-white">{t(`pa_st_${v.status}` as Key)}</span></div>
          <div className="when">{dateIn(v.starts_at, locale, { weekday: 'long', day: 'numeric', month: 'long' }, v.timezone)}<br /><span className="t-brand"><bdi>{fmtTime(v.starts_at, locale, v.timezone)}</bdi></span></div>
          <div className="row doc">
            <span className="av">{v.dentist.replace(/^د\.\s*|^Dr\.?\s*/i, '').slice(0, 1)}</span>
            <div className="grow"><b>{v.dentist}</b><span className="muted">{(locale === 'ar' ? v.procedure_ar : v.procedure_en) ?? ''}{v.procedure_ar ? ' · ' : ''}{v.branch}</span></div>
          </div>
          {!p.read_only && ['booked', 'confirmed'].includes(v.status) && (
            <div className="acts">
              {v.status === 'booked' && <button className="btn btn-brand" onClick={() => act(v, 'confirm')}>{t('pa_confirm')}</button>}
              {has('booking') && <button className="btn btn-on-ink" onClick={() => nav(`${base}/book?replaces=${v.id}`)}>{t('pa_reschedule')}</button>}
            </div>
          )}
        </div>
      ) : (
        <div className="card next mint-card">
          <b>{t('pa_noNext')}</b>
          {has('booking') && !p.read_only && <Link className="btn btn-ink" to={`${base}/book`}>{t('pa_bookNow')}</Link>}
        </div>
      )}
      {h && (h.pending.plans > 0 || h.pending.consents > 0) && (
        <div className="stack" style={{ gap: 8 }}>
          {h.pending.plans > 0 && <Link className="banner info row" to={`${base}/plans`}><Icon name="tooth" size="sm" /><span className="grow">{t('pa_pendingPlans')}</span><b className="num">{h.pending.plans}</b></Link>}
          {h.pending.consents > 0 && <Link className="banner info row" to={`${base}/consents`}><Icon name="security" size="sm" /><span className="grow">{t('pa_pendingConsents')}</span><b className="num">{h.pending.consents}</b></Link>}
        </div>
      )}
      {tiles.length > 0 && (
        <div className={`qa ${tiles.length % 3 === 0 && tiles.length % 4 !== 0 ? 'three' : ''}`}>
          {tiles.map(([to, icon, label]) => <Link key={to} to={`${base}/${to}`}><span className="it"><Icon name={icon} /></span>{t(label)}</Link>)}
        </div>
      )}
      {h && (h.balance !== null || h.wallet || h.points) && (
        <Link to={`${base}/money`} className="card row money-sum">
          {h.balance !== null && <div className="grow"><span className="muted small">{t('pa_balance')}</span><b className="num">{money(h.balance)}</b></div>}
          {h.wallet && <div className="grow"><span className="muted small">{t('pa_wallet')}</span><b className="num">{money(h.wallet.available)}</b></div>}
          {h.points && <div className="grow"><span className="muted small">{t('pa_points')}</span><b className="num">{h.points.points}</b></div>}
        </Link>
      )}
    </Frame>
  );
}

// ───────────────────────────── Visits

function VisitsTab() {
  const { t, locale, fail } = useApp();
  const { p, has, base } = useProfile();
  const [list, setList] = useState<PVisit[] | null>(null);
  const [tab, setTab] = useState<'up' | 'past'>('up');
  const load = () => papi<PVisit[]>(`/p/${p.id}/visits`).then(setList).catch(fail);
  useEffect(() => { load(); }, [p.id]);
  const now = Date.now();
  const shown = (list ?? []).filter((v) => (tab === 'up' ? new Date(v.ends_at).getTime() > now && !['cancelled', 'no_show', 'completed'].includes(v.status) : !(new Date(v.ends_at).getTime() > now && !['cancelled', 'no_show', 'completed'].includes(v.status))));
  if (tab === 'up') shown.reverse();
  const act = async (v: PVisit, action: 'confirm' | 'cancel') => {
    if (action === 'cancel' && !confirm(t('pa_cancelSure'))) return;
    try { await papi(`/p/${p.id}/visits/${v.id}/${action}`, { method: 'POST', body: {} }); load(); } catch (e) { fail(e); }
  };
  return (
    <Frame title={t('pa_tabVisits')} action={has('booking') && !p.read_only ? <Link className="btn btn-ink btn-sm" to={`${base}/book`}><Icon name="plus" size="sm" />{t('pa_bookNow')}</Link> : undefined}>
      <div className="seg full" role="tablist">
        <button role="tab" aria-selected={tab === 'up'} className={tab === 'up' ? 'on' : ''} onClick={() => setTab('up')}>{t('pa_upcoming')}</button>
        <button role="tab" aria-selected={tab === 'past'} className={tab === 'past' ? 'on' : ''} onClick={() => setTab('past')}>{t('pa_past')}</button>
      </div>
      {list && !shown.length && <div className="card empty"><Icon name="appointments" size="lg" /><p>{t('pa_noVisits')}</p></div>}
      <div className="stack" style={{ gap: 10 }}>
        {shown.map((v) => (
          <div key={v.id} className="card visit-c">
            <div className="row">
              <div className="date-b"><b className="num">{dateIn(v.starts_at, locale, { day: 'numeric' }, v.timezone)}</b><span>{dateIn(v.starts_at, locale, { month: 'short' }, v.timezone)}</span></div>
              <div className="grow">
                <b>{(locale === 'ar' ? v.procedure_ar : v.procedure_en) || v.dentist}</b>
                <span className="muted small"><bdi>{fmtTime(v.starts_at, locale, v.timezone)}</bdi> · {v.dentist} · {v.branch}</span>
              </div>
              <span className={`chip ${v.status === 'confirmed' ? 'chip-mint' : v.status === 'cancelled' || v.status === 'no_show' ? 'chip-danger' : ''}`}>{t(`pa_st_${v.status}` as Key)}</span>
            </div>
            {v.can_change && !p.read_only && (
              <div className="row acts-sm">
                {v.status === 'booked' && <button className="btn btn-ink btn-sm" onClick={() => act(v, 'confirm')}>{t('pa_confirm')}</button>}
                {has('booking') && <Link className="btn btn-outline btn-sm" to={`${base}/book?replaces=${v.id}`}>{t('pa_reschedule')}</Link>}
                <button className="btn btn-outline btn-sm danger-t" onClick={() => act(v, 'cancel')}>{t('pa_cancelVisit')}</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </Frame>
  );
}

// ───────────────────────────── Booking (components/PatientApp: days as tall tiles, slots as pills, footer with the price)

interface Service { id: string; name_ar: string; name_en: string; default_minutes: number; price: string | number | null }
interface Branch { id: string; name: string; city: string | null; timezone: string; horizon_days: number; services: Service[]; dentists: { id: string; name: string; specialty: string | null }[] }
interface Slot { starts_at: string; dentist_id: string; dentist_name: string }
type Part = 'am' | 'pm' | 'eve';
const partOf = (m: number): Part => (m < 12 * 60 ? 'am' : m < 17 * 60 ? 'pm' : 'eve');

function BookPage() {
  const { t, locale, pick, fail, toast } = useApp();
  const { p, money, base } = useProfile();
  const replaces = new URLSearchParams(useLocation().search).get('replaces') ?? undefined;
  const nav = useNavigate();
  const [branches, setBranches] = useState<Branch[] | null>(null);
  const [branchId, setBranchId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [dentistId, setDentistId] = useState('');
  const [day, setDay] = useState('');
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [part, setPart] = useState<Part>('am');
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    papi<Branch[]>(`/p/${p.id}/booking`).then((r) => { setBranches(r); if (r.length === 1) setBranchId(r[0].id); }).catch((e) => { setBranches([]); fail(e); });
  }, [p.id]);
  const branch = branches?.find((b) => b.id === branchId);
  useEffect(() => { if (branch?.services.length === 1) setServiceId(branch.services[0].id); }, [branchId]);
  const days = useMemo(() => {
    if (!branch) return [];
    const out: string[] = [];
    for (let i = 0; i < Math.min(branch.horizon_days, 14); i++) out.push(ymdIn(new Date(Date.now() + i * 86_400_000), branch.timezone));
    return [...new Set(out)];
  }, [branch]);
  useEffect(() => { if (days.length && !days.includes(day)) setDay(days[0]); }, [days]);
  useEffect(() => {
    setSlot(null); setSlots(null);
    if (!branch || !serviceId || !day) return;
    const q = new URLSearchParams({ branch_id: branch.id, procedure_id: serviceId, date: day, ...(dentistId ? { dentist_id: dentistId } : {}) });
    papi<Slot[]>(`/p/${p.id}/booking/slots?${q}`).then((r) => {
      setSlots(r);
      const first = r[0] ? partOf(minutesIn(r[0].starts_at, branch.timezone)) : 'am';
      setPart((x) => (r.some((s) => partOf(minutesIn(s.starts_at, branch.timezone)) === x) ? x : first));
    }).catch(() => setSlots([]));
  }, [branchId, serviceId, dentistId, day, nonce]);

  const service = branch?.services.find((s) => s.id === serviceId);
  const book = async () => {
    if (!slot || !branch) return;
    setBusy(true);
    try {
      await papi(`/p/${p.id}/booking`, { body: { branch_id: branch.id, procedure_id: serviceId, dentist_id: dentistId || slot.dentist_id, starts_at: slot.starts_at, replaces } });
      toast(t('pa_booked')); nav(`${base}/home`);
    } catch (e) { fail(e); if (e instanceof ApiError && e.code === 'slot_taken') setNonce((n) => n + 1); } finally { setBusy(false); }
  };
  const dl = (ymd: string) => {
    const d = new Date(`${ymd}T12:00:00Z`);
    const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { ...o, timeZone: 'UTC' }).format(d);
    return { wd: f({ weekday: 'short' }), d: f({ day: 'numeric' }) };
  };
  return (
    <Frame title={t(replaces ? 'pa_rescheduleTitle' : 'pa_bookTitle')} back={`${base}/${replaces ? 'visits' : 'home'}`}>
      {replaces && <div className="banner info">{t('pa_rescheduleNote')}</div>}
      {branches && !branches.length && <div className="card empty"><Icon name="appointments" size="lg" /><p>{t('pa_bookingOff')}</p></div>}
      {branches && branches.length > 0 && (
        <div className="pub-like stack">
          {branches.length > 1 && (
            <label className="lbl">{t('chooseBranch')}
              <select className="input" value={branchId} onChange={(e) => { setBranchId(e.target.value); setServiceId(''); setDentistId(''); }}>
                <option value="" disabled>—</option>
                {branches.map((b) => <option key={b.id} value={b.id}>{b.name}{b.city ? ` — ${b.city}` : ''}</option>)}
              </select>
            </label>
          )}
          {branch && (<>
            <label className="lbl">{t('chooseService')}
              <select className="input" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
                <option value="" disabled>—</option>
                {branch.services.map((s) => <option key={s.id} value={s.id}>{pick(s)} · {s.default_minutes} {t('minutesShort')}</option>)}
              </select>
            </label>
            <label className="lbl">{t('chooseDentist')}
              <select className="input" value={dentistId} onChange={(e) => setDentistId(e.target.value)}>
                <option value="">{t('anyDentist')}</option>
                {branch.dentists.map((d) => <option key={d.id} value={d.id}>{d.name}{d.specialty ? ` — ${d.specialty}` : ''}</option>)}
              </select>
            </label>
          </>)}
          {branch && serviceId && (<>
            <span className="lbl">{t('chooseDay')}</span>
            <div className="days" role="radiogroup" aria-label={t('chooseDay')}>
              {days.map((d) => { const l = dl(d); return (
                <button type="button" key={d} role="radio" aria-checked={d === day} className={d === day ? 'sel' : ''} onClick={() => setDay(d)}><span>{l.wd}</span><b>{l.d}</b></button>
              ); })}
            </div>
            <span className="lbl">{t('chooseTime')}</span>
            {slots === null ? <p className="muted small">…</p> : !slots.length ? <p className="muted small">{t('noSlots')}</p> : (<>
              <div className="seg full" role="tablist">
                {(['am', 'pm', 'eve'] as Part[]).map((x) => {
                  const n = slots.filter((s) => partOf(minutesIn(s.starts_at, branch.timezone)) === x).length;
                  return <button type="button" role="tab" key={x} aria-selected={part === x} className={part === x ? 'on' : ''} disabled={!n} onClick={() => setPart(x)}>{t(`part_${x}` as Key)}</button>;
                })}
              </div>
              <div className="slots" role="radiogroup" aria-label={t('chooseTime')}>
                {slots.filter((s) => partOf(minutesIn(s.starts_at, branch.timezone)) === part).map((s) => (
                  <button type="button" key={s.starts_at + s.dentist_id} role="radio" aria-checked={slot?.starts_at === s.starts_at}
                    className={`slot ${slot?.starts_at === s.starts_at ? 'sel' : ''}`} onClick={() => setSlot(s)} title={s.dentist_name}><bdi>{fmtTime(s.starts_at, locale, branch.timezone)}</bdi></button>
                ))}
              </div>
            </>)}
          </>)}
          <div className="foot">
            <div className="p">{service?.price != null ? <>{t('price')}<b className="num">{money(service.price)}</b></> : null}</div>
            <button className="btn btn-ink btn-lg" disabled={!slot || busy || p.read_only} onClick={book}>
              {slot && branch ? `${t('pa_bookFor')} ${dateIn(slot.starts_at, locale, { weekday: 'short' }, branch.timezone)} ${fmtTime(slot.starts_at, locale, branch.timezone)}` : t('pa_bookFor')}
            </button>
          </div>
        </div>
      )}
    </Frame>
  );
}

export type { Profile };
