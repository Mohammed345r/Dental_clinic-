/** HOLOOL platform admin console (FRD 3.1, 3.2, FR-SUB-06, FR-ROLE-05). Its own sign-in and token, apart from clinic sessions. */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { ApiError } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtMoney, type Key } from '../i18n';
import { errorText } from '../i18n-errors';
import { Icon, LogoMark } from '../icons';
import { Dialog, PageTop } from '../Shell';
import { scopeKey } from './Apps';

const TOKEN = 'holool.admin.token';
let adminToken: string | null = localStorage.getItem(TOKEN);
const setAdminToken = (t: string | null) => { adminToken = t; t ? localStorage.setItem(TOKEN, t) : localStorage.removeItem(TOKEN); };

async function adm<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) {
    if (res.status === 401) { setAdminToken(null); window.dispatchEvent(new Event('holool:admin-out')); }
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText, data?.details);
  }
  return data as T;
}

const LIMIT_KEYS = ['branches', 'staff_users', 'chairs', 'active_patients', 'storage_gb', 'ai_scribe_minutes', 'ai_designs', 'smile_simulations', 'messages', 'active_cases_month', 'connected_clinics', 'supplies_credit'] as const;
const CURRENCIES = ['EGP', 'SAR', 'AED', 'USD'] as const;
type Price = { currency: string; cycle: 'monthly' | 'yearly'; amount: number };
interface Pkg {
  id: string; slug: string; audience: 'clinic' | 'partner'; visibility: 'published' | 'hidden' | 'private'; display_order: number; recommended: boolean; is_archived: boolean;
  version: number; name_ar: string; name_en: string; tagline_ar: string; tagline_en: string; target_segment: string; trial_days: number;
  limits: Record<string, number | null>; prices: Price[]; yearly_discount_pct: number; modules: string[];
}
interface Mod { code: string; domain: string; name_ar: string; name_en: string; status: string; kind: string; audience: string; admin_enabled_only: boolean; requires: string[] }

export function AdminApp() {
  const { t, locale, setLocale } = useApp();
  const [signedIn, setSignedIn] = useState(Boolean(adminToken));
  useEffect(() => { const h = () => setSignedIn(false); window.addEventListener('holool:admin-out', h); return () => window.removeEventListener('holool:admin-out', h); }, []);
  if (!signedIn) return <AdminLogin onIn={() => setSignedIn(true)} />;
  const nav: [string, Key, string][] = [['clinics', 'ad_clinics', 'clinic'], ['packages', 'ad_packages', 'payments'], ['addons', 'ad_addons', 'supplies'],
    ['roles', 'ad_roles', 'security'], ['modules', 'ad_modules', 'reports'], ['models', 'adm_models', 'ai-spark'], ['devices', 'ad_devices', 'cloud-sync'], ['leads', 'ad_leads', 'messages'], ['supplies', 'ad_supplies', 'supplies'], ['apps', 'ad_apps', 'link'], ['settings', 'settings', 'settings']];
  return (
    <div className="app">
      <aside className="rail" aria-label={t('adminConsole')}>
        <span className="logo"><LogoMark /><span>{locale === 'ar' ? 'حلول' : 'HOLOOL'}</span><span className="chip chip-blue">{t('adminShort')}</span></span>
        <nav style={{ display: 'contents' }}>
          {nav.map(([to, label, icon]) => (
            <NavLink key={to} to={`/admin/${to}`} className={({ isActive }) => `nv ${isActive ? 'active' : ''}`}><Icon name={icon} />{t(label)}</NavLink>
          ))}
        </nav>
        <button className="btn btn-outline btn-sm" style={{ marginTop: 'auto' }} onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}><Icon name="globe" size="sm" />{t('language')}</button>
        <button className="btn btn-sm" onClick={() => { setAdminToken(null); setSignedIn(false); }}><Icon name="logout" size="sm" className="flip" />{t('signOut')}</button>
      </aside>
      <main className="main">
        <Routes>
          <Route path="clinics" element={<Clinics />} />
          <Route path="packages" element={<Packages />} />
          <Route path="addons" element={<AddonsCoupons />} />
          <Route path="roles" element={<RoleTemplates />} />
          <Route path="modules" element={<Modules />} />
          <Route path="models" element={<PredictionModels />} />
          <Route path="devices" element={<Devices />} />
          <Route path="leads" element={<Leads />} />
          <Route path="supplies" element={<AdminSupplies />} />
          <Route path="apps" element={<AdminApps />} />
          <Route path="settings" element={<PlatformSettings />} />
          <Route path="*" element={<Navigate to="/admin/clinics" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function AdminLogin({ onIn }: { onIn: () => void }) {
  const { t, locale } = useApp();
  const [f, setF] = useState({ login: '', password: '' });
  const [err, setErr] = useState('');
  return (
    <div className="auth">
      <form className="side" onSubmit={async (e) => {
        e.preventDefault(); setErr('');
        try { setAdminToken((await adm<{ token: string }>('/auth/admin/login', { method: 'POST', body: f })).token); onIn(); }
        catch (x) { setErr(x instanceof ApiError ? (x.code === 'unauthorized' ? t('wrongLogin') : errorText(x, locale)) : t('error')); }
      }}>
        <span className="logo"><LogoMark /><span>{t('adminConsole')}</span></span>
        <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('signIn')}</h1><p className="muted">{t('adminSignInLead')}</p></div>
        <label className="lbl">{t('login')}<input className="input ltr" autoComplete="username" required value={f.login} onChange={(e) => setF({ ...f, login: e.target.value })} /></label>
        <label className="lbl">{t('password')}<input className="input" type="password" autoComplete="current-password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        {err && <div className="banner danger" role="alert">{err}</div>}
        <button className="btn btn-ink">{t('signIn')}</button>
      </form>
      <div className="photo" style={{ background: 'var(--brand)' }} role="presentation" />
    </div>
  );
}

/** Loads once, reloads on demand, shows errors as toasts. */
function useAdm<T>(path: string) {
  const { fail } = useApp();
  const [data, setData] = useState<T | null>(null);
  const load = () => adm<T>(path).then(setData).catch(fail);
  useEffect(() => { load(); }, [path]);
  return [data, load] as const;
}

const stateChip: Record<string, string> = { trial: 'chip-blue', active: 'chip-mint', past_due: 'chip-warning', suspended: 'chip-danger', cancelled: '' };

// ───────────────────────────── Clinics (FR-SUB-06)
interface Tenant { id: string; name: string; kind: string; country: string; created_at: string; state: string; billing_cycle: string; currency: string;
  renewal_date: string | null; trial_ends_at: string | null; package: string; branches: number; staff_users: number; active_patients: number; mrr: string | number;
  support: { until: string; scope: 'read' | 'full' } | null }

function Clinics() {
  const { t, locale } = useApp();
  const [rows, load] = useAdm<Tenant[]>('/admin/tenants');
  const [pkgs] = useAdm<Pkg[]>('/admin/packages');
  const [q, setQ] = useState('');
  const [act, setAct] = useState<{ kind: 'extend' | 'suspend' | 'package' | 'support'; tn: Tenant } | null>(null);
  const [pilot, setPilot] = useState<Tenant | null>(null);
  const shown = (rows ?? []).filter((r) => !q || r.name.toLowerCase().includes(q.toLowerCase()));
  const count = (s: string) => (rows ?? []).filter((r) => r.state === s).length;
  const mrr = useMemo(() => {
    const by: Record<string, number> = {};
    for (const r of rows ?? []) by[r.currency] = (by[r.currency] ?? 0) + Number(r.mrr ?? 0);
    return Object.entries(by).filter(([, v]) => v > 0);
  }, [rows]);
  return (
    <>
      <PageTop title={t('ad_clinics')} />
      <div className="grid">
        {[['ad_total', rows?.length ?? 0], ['ss_active', count('active')], ['ss_trial', count('trial')], ['ss_past_due', count('past_due')]].map(([k, v]) => (
          <div key={k as string} className="card c3 stack" style={{ gap: 4 }}><span className="caption muted">{t(k as Key)}</span><b className="num" style={{ fontSize: 28 }}>{v as number}</b></div>
        ))}
        <div className="card c12 row" style={{ gap: 24 }}><span className="caption muted">{t('ad_mrr')}</span>
          {mrr.length ? mrr.map(([c, v]) => <b key={c} className="num">{fmtMoney(v, locale, c)}</b>) : <span className="muted">—</span>}</div>
        <section className="card c12 stack">
          <div className="field" role="search"><Icon name="search" size="sm" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('ad_search')} aria-label={t('ad_search')} /></div>
          <table className="tbl">
            <thead><tr><th>{t('name')}</th><th>{t('ad_country')}</th><th>{t('ad_package')}</th><th>{t('ad_state')}</th><th>{t('ad_renewal')}</th><th className="end">{t('ad_usage')}</th><th className="end">{t('ad_mrr')}</th><th /></tr></thead>
            <tbody>{shown.map((r) => (
              <tr key={r.id}>
                <td><b>{r.name}</b>{r.kind === 'partner' && <span className="chip" style={{ marginInlineStart: 6 }}>{t('aud_partner')}</span>}<div className="caption muted">{fmtDate(r.created_at, locale)}</div></td>
                <td>{r.country}</td>
                <td>{r.package} <span className="caption muted">{t(`cy_${r.billing_cycle}` as Key)}</span></td>
                <td><span className={`chip ${stateChip[r.state] ?? ''}`}>{t(`ss_${r.state}` as Key)}</span>
                  {r.support && <div className="caption" style={{ marginTop: 4 }}><Icon name="support" size="sm" /> {t(r.support.scope === 'full' ? 'supportFull' : 'supportRead')}</div>}</td>
                <td className="small">{fmtDate(r.state === 'trial' ? r.trial_ends_at : r.renewal_date, locale)}</td>
                <td className="end num small">{r.branches} · {r.staff_users} · {r.active_patients}</td>
                <td className="end num">{Number(r.mrr) ? fmtMoney(r.mrr, locale, r.currency) : '—'}</td>
                <td className="end"><div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                  {r.support && <button className="btn btn-sm btn-ink" onClick={() => setAct({ kind: 'support', tn: r })}>{t('ad_openSupport')}</button>}
                  {['trial', 'past_due', 'suspended'].includes(r.state) && <button className="btn btn-sm btn-outline" onClick={() => setAct({ kind: 'extend', tn: r })}>{t('ad_extendTrial')}</button>}
                  <button className="btn btn-sm btn-outline" onClick={() => setAct({ kind: 'package', tn: r })}>{t('ad_changePackage')}</button>
                  {r.kind !== 'partner' && <button className="btn btn-sm btn-outline" onClick={() => setPilot(r)}>{t('prd_pilot')}</button>}
                  {r.state !== 'suspended' && r.state !== 'cancelled' && <button className="btn btn-sm btn-outline danger-t" onClick={() => setAct({ kind: 'suspend', tn: r })}>{t('ad_suspend')}</button>}
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      </div>
      {act && <TenantAction act={act} pkgs={pkgs ?? []} onClose={() => setAct(null)} onDone={() => { setAct(null); load(); }} />}
      {pilot && <PilotModules tn={pilot} onClose={() => setPilot(null)} />}
    </>
  );
}

function TenantAction({ act, pkgs, onClose, onDone }: { act: { kind: 'extend' | 'suspend' | 'package' | 'support'; tn: Tenant }; pkgs: Pkg[]; onClose: () => void; onDone: () => void }) {
  const { t, pick, fail, toast, locale } = useApp();
  const [reason, setReason] = useState('');
  const [days, setDays] = useState(7);
  const [pkg, setPkg] = useState(pkgs.find((p) => p.audience === (act.tn.kind === 'partner' ? 'partner' : 'clinic'))?.id ?? '');
  const title = { extend: t('ad_extendTrial'), suspend: t('ad_suspend'), package: t('ad_changePackage'), support: t('ad_openSupport') }[act.kind];
  return (
    <Dialog title={`${title} · ${act.tn.name}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e: FormEvent) => {
        e.preventDefault();
        if (act.kind === 'support') {
          // FR-ACC-03: the clinic opens in its own tab on a session tied to the owner's consent.
          const w = window.open('about:blank', '_blank');
          try {
            const r = await adm<{ token: string }>(`/admin/tenants/${act.tn.id}/support-session`, { method: 'POST', body: { reason } });
            if (w) w.location.href = `/#support=${encodeURIComponent(r.token)}`;
            onDone();
          } catch (x) { w?.close(); fail(x); }
          return;
        }
        const path = { extend: 'extend-trial', suspend: 'suspend', package: 'change-package' }[act.kind];
        const body = { reason, ...(act.kind === 'extend' ? { days } : {}), ...(act.kind === 'package' ? { package_id: pkg } : {}) };
        try { await adm(`/admin/tenants/${act.tn.id}/${path}`, { method: 'POST', body }); toast(t('saved')); onDone(); } catch (x) { fail(x); }
      }}>
        {act.kind === 'extend' && <label className="lbl">{t('ad_days')}<input className="input" type="number" min={1} max={90} value={days} onChange={(e) => setDays(Number(e.target.value))} /></label>}
        {act.kind === 'package' && <label className="lbl">{t('ad_package')}<select className="input" value={pkg} onChange={(e) => setPkg(e.target.value)}>
          {pkgs.filter((p) => !p.is_archived).map((p) => <option key={p.id} value={p.id}>{pick(p)} · v{p.version}</option>)}</select></label>}
        {act.kind === 'support' && act.tn.support && <div className="banner info"><Icon name="support" /><span className="grow">{t(act.tn.support.scope === 'full' ? 'supportActiveFull' : 'supportActiveRead')} <b>{fmtDate(act.tn.support.until, locale)}</b></span></div>}
        <label className="lbl">{t('reason')}<input className="input" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /><span className="caption muted">{t('ad_reasonHint')}</span></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className={`btn ${act.kind === 'suspend' ? 'btn-danger' : 'btn-ink'}`}>{title}</button></div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── Packages (FR-PKG-04..12)
function Packages() {
  const { t, pick, locale, fail, toast } = useApp();
  const [pkgs, load] = useAdm<Pkg[]>('/admin/packages');
  const [mods] = useAdm<Mod[]>('/admin/modules');
  const [edit, setEdit] = useState<Pkg | 'new' | null>(null);
  const call = async (path: string, body: unknown, msg = t('saved')) => { try { const r = await adm(path, { method: 'POST', body }); toast(msg); load(); return r; } catch (x) { fail(x); } };
  return (
    <>
      <PageTop title={t('ad_packages')} action={<button className="btn btn-ink" onClick={() => setEdit('new')}><Icon name="plus" size="sm" />{t('ad_newPackage')}</button>} />
      <div className="grid">{(pkgs ?? []).filter((p) => !p.is_archived).map((p) => (
        <section key={p.id} className="card c4 stack">
          <div className="hd-row"><h2 className="card-t grow">{pick(p)}</h2>
            {p.recommended && <span className="chip chip-blue">{t('ad_recommended')}</span>}
            <span className={`chip ${p.visibility === 'published' ? 'chip-mint' : p.visibility === 'private' ? 'chip-warning' : ''}`}>{t(`vis_${p.visibility}` as Key)}</span></div>
          <div className="caption muted"><span className="ltr">{p.slug}</span> · {t('ad_version')} {p.version} · {t(`aud_${p.audience}` as Key)} · {p.trial_days} {t('ad_trialDays')}</div>
          <p className="small">{locale === 'ar' ? p.tagline_ar : p.tagline_en}</p>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{p.prices.map((x, i) => <span key={i} className="chip">{fmtMoney(x.amount, locale, x.currency)} / {t(`cy_${x.cycle}` as Key)}</span>)}</div>
          <div className="small">{p.modules.length} {t('ad_modules')} · {LIMIT_KEYS.filter((k) => k in p.limits).slice(0, 4).map((k) => `${t(`lim_${k}` as Key)} ${p.limits[k] ?? '∞'}`).join(' · ')}</div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 'auto' }}>
            <button className="btn btn-sm btn-ink" onClick={() => setEdit(p)}>{t('edit')}</button>
            <select className="input" style={{ width: 'auto', height: 32 }} aria-label={t('ad_state')} value={p.visibility}
              onChange={async (e) => { const r = await call(`/admin/packages/${p.id}/visibility`, { visibility: e.target.value }); if (r?.private_token) prompt(t('ad_privateLink'), `${location.origin}/signup?package=${r.private_token}`); }}>
              {(['published', 'hidden', 'private'] as const).map((v) => <option key={v} value={v}>{t(`vis_${v}` as Key)}</option>)}
            </select>
            <button className="btn btn-sm btn-outline" onClick={() => { const slug = prompt(t('ad_slug'), `${p.slug}-copy`); if (slug) call(`/admin/packages/${p.id}/clone`, { slug }); }}>{t('ad_clone')}</button>
            <button className="btn btn-sm btn-outline danger-t" onClick={() => { if (confirm(`${t('ad_archive')}: ${pick(p)}?`)) call(`/admin/packages/${p.id}/archive`, {}); }}>{t('ad_archive')}</button>
          </div>
        </section>
      ))}</div>
      {edit && mods && <PackageEditor pkg={edit === 'new' ? null : edit} mods={mods} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
    </>
  );
}

function PackageEditor({ pkg, mods, onClose, onSaved }: { pkg: Pkg | null; mods: Mod[]; onClose: () => void; onSaved: () => void }) {
  const { t, pick, locale, toast } = useApp();
  const [f, setF] = useState(() => pkg ? { ...pkg } : {
    slug: '', audience: 'clinic' as const, name_ar: '', name_en: '', tagline_ar: '', tagline_en: '', target_segment: '', trial_days: 14,
    limits: { branches: 1, staff_users: 5, chairs: 2, active_patients: null, messages: 500 } as Record<string, number | null>,
    prices: [{ currency: 'EGP', cycle: 'monthly', amount: 0 }] as Price[], yearly_discount_pct: 0, modules: mods.filter((m) => m.kind === 'core' && m.audience === 'clinic').map((m) => m.code),
    display_order: 99, recommended: false,
  });
  const [applyNow, setApplyNow] = useState(false);
  const [err, setErr] = useState<{ msg: string; list?: string[] } | null>(null);
  const domains = useMemo(() => {
    const by = new Map<string, Mod[]>();
    for (const m of mods.filter((x) => x.audience === f.audience)) by.set(m.domain, [...(by.get(m.domain) ?? []), m]);
    return [...by.entries()];
  }, [mods, f.audience]);
  const toggle = (code: string) => setF({ ...f, modules: f.modules.includes(code) ? f.modules.filter((c) => c !== code) : [...f.modules, code] });
  const setLimit = (k: string, v: string) => {
    const limits = { ...f.limits };
    if (v === '') limits[k] = null; else limits[k] = Number(v);
    setF({ ...f, limits });
  };
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(null);
    const body = { name_ar: f.name_ar, name_en: f.name_en, tagline_ar: f.tagline_ar, tagline_en: f.tagline_en, target_segment: f.target_segment, trial_days: f.trial_days,
      limits: f.limits, prices: f.prices, yearly_discount_pct: f.yearly_discount_pct, modules: f.modules, display_order: f.display_order, recommended: f.recommended };
    try {
      if (pkg) {
        const r = await adm(`/admin/packages/${pkg.id}`, { method: 'PUT', body: { ...body, apply_to_current: applyNow } });
        toast(applyNow ? `${t('saved')} · ${r.subscribers_moved} ${t('ad_moved')}` : t('saved'));
      } else {
        await adm('/admin/packages', { method: 'POST', body: { ...body, slug: f.slug, audience: f.audience } }); toast(t('saved'));
      }
      onSaved();
    } catch (x) {
      if (x instanceof ApiError && x.code === 'package_rules') setErr({ msg: t('ad_rulesBroken'), list: (x.details as { message?: string; code?: string }[]).map((v) => v.message ?? JSON.stringify(v)) });
      else setErr({ msg: x instanceof ApiError ? errorText(x, locale) : t('error') });
    }
  }
  return (
    <Dialog title={pkg ? `${t('ad_editPackage')} · ${pick(pkg)}` : t('ad_newPackage')} onClose={onClose} wide>
      <form className="stack" onSubmit={save}>
        {!pkg && <div className="row">
          <label className="lbl grow">{t('ad_slug')}<input className="input ltr" required pattern="[a-z0-9-]{2,40}" value={f.slug} onChange={(e) => setF({ ...f, slug: e.target.value })} /></label>
          <label className="lbl grow">{t('ad_audience')}<select className="input" value={f.audience} onChange={(e) => setF({ ...f, audience: e.target.value as 'clinic', modules: [] })}>
            <option value="clinic">{t('aud_clinic')}</option><option value="partner">{t('aud_partner')}</option></select></label>
        </div>}
        <div className="row">
          <label className="lbl grow">{t('nameAr')}<input className="input" required value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} /></label>
          <label className="lbl grow">{t('nameEn')}<input className="input ltr" required value={f.name_en} onChange={(e) => setF({ ...f, name_en: e.target.value })} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('ad_tagline')} (ع)<input className="input" value={f.tagline_ar} onChange={(e) => setF({ ...f, tagline_ar: e.target.value })} /></label>
          <label className="lbl grow">{t('ad_tagline')} (EN)<input className="input ltr" value={f.tagline_en} onChange={(e) => setF({ ...f, tagline_en: e.target.value })} /></label>
        </div>
        <div className="row">
          <label className="lbl">{t('ad_trialDays')}<input className="input" type="number" min={0} max={90} value={f.trial_days} onChange={(e) => setF({ ...f, trial_days: Number(e.target.value) })} /></label>
          <label className="lbl">{t('ad_yearlyDiscount')}<input className="input" type="number" min={0} max={100} value={f.yearly_discount_pct} onChange={(e) => setF({ ...f, yearly_discount_pct: Number(e.target.value) })} /></label>
          <label className="row" style={{ gap: 8, alignSelf: 'flex-end', paddingBottom: 10 }}><input type="checkbox" checked={f.recommended} onChange={(e) => setF({ ...f, recommended: e.target.checked })} />{t('ad_recommended')}</label>
        </div>

        <h3>{t('ad_prices')}</h3>
        {f.prices.map((p, i) => (
          <div key={i} className="row">
            <select className="input" style={{ width: 110 }} value={p.currency} onChange={(e) => setF({ ...f, prices: f.prices.map((x, j) => j === i ? { ...x, currency: e.target.value } : x) })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
            <select className="input" style={{ width: 130 }} value={p.cycle} onChange={(e) => setF({ ...f, prices: f.prices.map((x, j) => j === i ? { ...x, cycle: e.target.value as Price['cycle'] } : x) })}>
              <option value="monthly">{t('cy_monthly')}</option><option value="yearly">{t('cy_yearly')}</option></select>
            <input className="input num grow" type="number" min={0} step="any" aria-label={t('ad_value')} value={p.amount} onChange={(e) => setF({ ...f, prices: f.prices.map((x, j) => j === i ? { ...x, amount: Number(e.target.value) } : x) })} />
            <button type="button" className="btn btn-sm btn-outline" aria-label={t('remove')} disabled={f.prices.length === 1} onClick={() => setF({ ...f, prices: f.prices.filter((_, j) => j !== i) })}>×</button>
          </div>
        ))}
        <button type="button" className="btn btn-sm btn-outline" style={{ alignSelf: 'flex-start' }} onClick={() => setF({ ...f, prices: [...f.prices, { currency: 'SAR', cycle: 'monthly', amount: 0 }] })}><Icon name="plus" size="sm" />{t('ad_addPrice')}</button>

        <h3>{t('ad_limits')} <span className="caption muted">{t('ad_limitsHint')}</span></h3>
        <div className="kv" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>{LIMIT_KEYS.filter((k) => f.audience === 'partner' || !['active_cases_month', 'connected_clinics'].includes(k)).map((k) => (
          <label key={k} className="lbl">{t(`lim_${k}` as Key)}<input className="input num" type="number" min={0} placeholder={t('unlimited')} value={f.limits[k] ?? ''} onChange={(e) => setLimit(k, e.target.value)} /></label>
        ))}</div>

        <h3>{t('ad_modules')} <span className="caption muted num">{f.modules.length}</span></h3>
        <div className="stack" style={{ maxHeight: 320, overflow: 'auto', gap: 12 }}>{domains.map(([d, ms]) => (
          <div key={d}><div className="caption muted" style={{ marginBottom: 4 }}>{d}</div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{ms.map((m) => (
              <label key={m.code} className={`chip ${f.modules.includes(m.code) ? 'chip-blue' : ''}`} style={{ cursor: 'pointer' }} title={m.requires.length ? `${t('ad_requires')}: ${m.requires.join(', ')}` : undefined}>
                <input type="checkbox" checked={f.modules.includes(m.code)} onChange={() => toggle(m.code)} style={{ marginInlineEnd: 4 }} />{pick(m)} <span className="ltr caption">{m.code}</span></label>
            ))}</div></div>
        ))}</div>

        {pkg && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={applyNow} onChange={(e) => setApplyNow(e.target.checked)} />{t('ad_applyCurrent')}</label>}
        {err && <div className="banner danger" role="alert">{err.msg}{err.list && <ul style={{ margin: '6px 0 0', paddingInlineStart: 18 }}>{err.list.map((l, i) => <li key={i}>{l}</li>)}</ul>}</div>}
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── Add-ons (FR-PKG-08) and coupons (FR-PKG-09)
function AddonsCoupons() {
  const { t, pick, locale, fail, toast } = useApp();
  const [addons, loadA] = useAdm<any[]>('/admin/addons');
  const [coupons, loadC] = useAdm<any[]>('/admin/coupons');
  const [mods] = useAdm<Mod[]>('/admin/modules');
  const [dlg, setDlg] = useState<'addon' | 'coupon' | null>(null);
  const [a, setA] = useState({ code: '', name_ar: '', name_en: '', type: 'limit', module_code: '', limit_key: 'branches', limit_amount: 1, currency: 'EGP', amount: 0 });
  const today = new Date().toISOString().slice(0, 10);
  const [c, setC] = useState({ code: '', kind: 'percent', value: 10, currency: 'EGP', valid_from: today, valid_to: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10), usage_cap: '' });
  const post = async (path: string, body: unknown, after: () => void) => { try { await adm(path, { method: 'POST', body }); toast(t('saved')); setDlg(null); after(); } catch (x) { fail(x); } };
  return (
    <>
      <PageTop title={t('ad_addons')} action={<div className="row"><button className="btn btn-outline" onClick={() => setDlg('coupon')}>{t('ad_newCoupon')}</button><button className="btn btn-ink" onClick={() => setDlg('addon')}><Icon name="plus" size="sm" />{t('ad_newAddon')}</button></div>} />
      <div className="grid">
        <section className="card c7 stack"><h2 className="card-t">{t('addons')}</h2>
          <table className="tbl"><thead><tr><th>{t('ad_code')}</th><th>{t('name')}</th><th>{t('ad_kind')}</th><th>{t('ad_prices')}</th></tr></thead>
            <tbody>{(addons ?? []).map((x) => <tr key={x.id}><td className="ltr small">{x.code}</td><td>{pick(x)}</td>
              <td className="small">{x.module_code ? <>{t('ad_module')} <span className="ltr">{x.module_code}</span></> : <>{t(`lim_${x.limit_key}` as Key)} +{x.limit_amount}</>}</td>
              <td className="small">{(x.prices as Price[]).map((p) => `${fmtMoney(p.amount, locale, p.currency)}/${t(`cy_${p.cycle}` as Key)}`).join(' · ')}</td></tr>)}</tbody></table>
        </section>
        <section className="card c5 stack"><h2 className="card-t">{t('ad_newCoupon').replace(/^\S+ /, '')}</h2>
          <table className="tbl"><thead><tr><th>{t('ad_code')}</th><th>{t('ad_value')}</th><th>{t('ad_validity')}</th><th className="end">{t('ad_used')}</th></tr></thead>
            <tbody>{(coupons ?? []).map((x) => <tr key={x.id}><td className="ltr small"><b>{x.code}</b></td>
              <td className="num">{x.kind === 'percent' ? `${Number(x.value)}%` : fmtMoney(x.value, locale, x.currency)}</td>
              <td className="small">{fmtDate(x.valid_from, locale)} – {fmtDate(x.valid_to, locale)}</td>
              <td className="end num">{x.used_count}{x.usage_cap ? ` / ${x.usage_cap}` : ''}</td></tr>)}</tbody></table>
        </section>
      </div>
      {dlg === 'addon' && <Dialog title={t('ad_newAddon')} onClose={() => setDlg(null)}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); post('/admin/addons', { code: a.code, name_ar: a.name_ar, name_en: a.name_en,
          ...(a.type === 'module' ? { module_code: a.module_code } : { limit_key: a.limit_key, limit_amount: a.limit_amount }), prices: [{ currency: a.currency, cycle: 'monthly', amount: a.amount }] }, loadA); }}>
          <label className="lbl">{t('ad_code')}<input className="input ltr" required pattern="[A-Z0-9-]{2,40}" value={a.code} onChange={(e) => setA({ ...a, code: e.target.value.toUpperCase() })} /></label>
          <div className="row"><label className="lbl grow">{t('nameAr')}<input className="input" required value={a.name_ar} onChange={(e) => setA({ ...a, name_ar: e.target.value })} /></label>
            <label className="lbl grow">{t('nameEn')}<input className="input ltr" required value={a.name_en} onChange={(e) => setA({ ...a, name_en: e.target.value })} /></label></div>
          <div className="seg" role="radiogroup">{(['limit', 'module'] as const).map((k) => <button key={k} type="button" role="radio" aria-checked={a.type === k} className={a.type === k ? 'on' : ''} onClick={() => setA({ ...a, type: k })}>{t(k === 'limit' ? 'ad_limitAddon' : 'ad_module')}</button>)}</div>
          {a.type === 'module' ? <label className="lbl">{t('ad_module')}<select className="input" required value={a.module_code} onChange={(e) => setA({ ...a, module_code: e.target.value })}><option value="">—</option>
            {(mods ?? []).filter((m) => m.kind !== 'core').map((m) => <option key={m.code} value={m.code}>{pick(m)} · {m.code}</option>)}</select></label>
            : <div className="row"><label className="lbl grow">{t('ad_limits')}<select className="input" value={a.limit_key} onChange={(e) => setA({ ...a, limit_key: e.target.value })}>{LIMIT_KEYS.map((k) => <option key={k} value={k}>{t(`lim_${k}` as Key)}</option>)}</select></label>
              <label className="lbl" style={{ width: 120 }}>+<input className="input" type="number" min={1} value={a.limit_amount} onChange={(e) => setA({ ...a, limit_amount: Number(e.target.value) })} /></label></div>}
          <div className="row"><label className="lbl" style={{ width: 110 }}>{t('currency')}<select className="input" value={a.currency} onChange={(e) => setA({ ...a, currency: e.target.value })}>{CURRENCIES.map((x) => <option key={x}>{x}</option>)}</select></label>
            <label className="lbl grow">{t('cy_monthly')}<input className="input" type="number" min={0} step="any" value={a.amount} onChange={(e) => setA({ ...a, amount: Number(e.target.value) })} /></label></div>
          <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setDlg(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
        </form></Dialog>}
      {dlg === 'coupon' && <Dialog title={t('ad_newCoupon')} onClose={() => setDlg(null)}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); post('/admin/coupons', { code: c.code, kind: c.kind, value: c.value, ...(c.kind === 'fixed' ? { currency: c.currency } : {}),
          valid_from: c.valid_from, valid_to: c.valid_to, ...(c.usage_cap ? { usage_cap: Number(c.usage_cap) } : {}) }, loadC); }}>
          <label className="lbl">{t('ad_code')}<input className="input ltr" required pattern="[A-Z0-9]{3,30}" value={c.code} onChange={(e) => setC({ ...c, code: e.target.value.toUpperCase() })} /></label>
          <div className="row"><label className="lbl grow">{t('ad_kind')}<select className="input" value={c.kind} onChange={(e) => setC({ ...c, kind: e.target.value })}><option value="percent">{t('ad_percent')}</option><option value="fixed">{t('ad_fixed')}</option></select></label>
            <label className="lbl grow">{t('ad_value')}<input className="input" type="number" min={1} max={c.kind === 'percent' ? 100 : undefined} value={c.value} onChange={(e) => setC({ ...c, value: Number(e.target.value) })} /></label>
            {c.kind === 'fixed' && <label className="lbl" style={{ width: 110 }}>{t('currency')}<select className="input" value={c.currency} onChange={(e) => setC({ ...c, currency: e.target.value })}>{CURRENCIES.map((x) => <option key={x}>{x}</option>)}</select></label>}</div>
          <div className="row"><label className="lbl grow">{t('from')}<input className="input" type="date" required value={c.valid_from} onChange={(e) => setC({ ...c, valid_from: e.target.value })} /></label>
            <label className="lbl grow">{t('to')}<input className="input" type="date" required value={c.valid_to} onChange={(e) => setC({ ...c, valid_to: e.target.value })} /></label>
            <label className="lbl" style={{ width: 120 }}>{t('ad_used')} max<input className="input" type="number" min={1} value={c.usage_cap} onChange={(e) => setC({ ...c, usage_cap: e.target.value })} /></label></div>
          <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setDlg(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
        </form></Dialog>}
    </>
  );
}

// ───────────────────────────── Role templates (FR-ROLE-05)
function RoleTemplates() {
  const { t, pick, fail, toast } = useApp();
  const [tpls, load] = useAdm<{ key: string; name_ar: string; name_en: string; is_owner: boolean; modules: string[] }[]>('/admin/role-templates');
  const [mods] = useAdm<Mod[]>('/admin/modules');
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const cur = tpls?.find((x) => x.key === (sel ?? tpls?.find((y) => !y.is_owner)?.key));
  useEffect(() => { if (cur) setDraft(cur.modules); }, [cur?.key, tpls]);
  if (!tpls || !mods || !cur) return null;
  const clinicMods = mods.filter((m) => m.audience === 'clinic');
  return (
    <>
      <PageTop title={t('ad_roles')} sub={t('ad_rolesHint')} />
      <div className="grid">
        <section className="card c4 stack" style={{ alignSelf: 'start' }}>{tpls.filter((x) => !x.is_owner).map((x) => (
          <button key={x.key} className={`qi ${x.key === cur.key ? 'on' : ''}`} onClick={() => setSel(x.key)}><span className="grow" style={{ textAlign: 'start' }}>{pick(x)}</span><span className="caption muted num">{x.modules.length}</span></button>
        ))}</section>
        <section className="card c8 stack">
          <h2 className="card-t">{pick(cur)}</h2>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{clinicMods.map((m) => (
            <label key={m.code} className={`chip ${draft.includes(m.code) ? 'chip-blue' : ''}`} style={{ cursor: 'pointer' }}>
              <input type="checkbox" style={{ marginInlineEnd: 4 }} checked={draft.includes(m.code)} onChange={() => setDraft(draft.includes(m.code) ? draft.filter((c) => c !== m.code) : [...draft, m.code])} />{pick(m)}</label>
          ))}</div>
          <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} onClick={async () => { try { await adm(`/admin/role-templates/${cur.key}`, { method: 'PUT', body: { modules: draft } }); toast(t('saved')); load(); } catch (x) { fail(x); } }}>{t('save')}</button>
        </section>
      </div>
    </>
  );
}

// ───────────────────────────── Module catalog (FR-PKG-01..03), read-only here
function Modules() {
  const { t, pick } = useApp();
  const [mods] = useAdm<Mod[]>('/admin/modules');
  return (
    <>
      <PageTop title={t('ad_modules')} sub={mods ? String(mods.length) : undefined} />
      <section className="card stack"><table className="tbl">
        <thead><tr><th>{t('ad_code')}</th><th>{t('name')}</th><th>{t('ad_domain')}</th><th>{t('ad_kind')}</th><th>{t('ad_status')}</th><th>{t('ad_requires')}</th></tr></thead>
        <tbody>{(mods ?? []).map((m) => <tr key={m.code}><td className="ltr small"><b>{m.code}</b></td><td>{pick(m)}{m.audience === 'partner' && <span className="chip" style={{ marginInlineStart: 6 }}>{t('aud_partner')}</span>}</td>
          <td className="small">{m.domain}</td><td className="small">{m.kind}</td><td><span className={`chip ${m.status === 'NEW' ? 'chip-blue' : m.status === 'BETA' ? 'chip-warning' : ''}`}>{m.status}</span></td>
          <td className="ltr small muted">{m.requires.join(', ') || '—'}</td></tr>)}</tbody>
      </table></section>
    </>
  );
}

// ───────────────────────────── Prediction models (FR-PRD-05/06)
interface ModelVersion { version: string; notes_ar: string; notes_en: string; released_at: string; is_active: boolean; activated_at: string | null; scores: number; insufficient: number; clinics: number; feedback: number; agreement: number | null; accuracy: number | null; outcomes: number }
interface Model { code: string; label: 'live' | 'pilot'; pilot_clinics: number | null; versions: ModelVersion[] }

function PredictionModels() {
  const { t, locale, pick } = useApp();
  const [models, load] = useAdm<Model[]>('/admin/prediction-models');
  const [mods] = useAdm<Mod[]>('/admin/modules');
  const [act, setAct] = useState<{ model: string; v: ModelVersion; back: boolean } | null>(null);
  const name = (code: string) => { const m = mods?.find((x) => x.code === code); return m ? pick(m) : code; };
  return (
    <>
      <PageTop title={t('adm_models')} sub={t('adm_modelsLead')} />
      <div className="stack" style={{ gap: 16 }}>
        {(models ?? []).map((m) => {
          const live = m.versions.find((v) => v.is_active);
          return (
            <section key={m.code} className="card stack" style={{ gap: 10 }}>
              <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <h2 className="card-t grow" style={{ margin: 0 }}>{name(m.code)} <span className="caption muted ltr">{m.code}</span></h2>
                {m.label === 'pilot' && <span className="chip chip-violet">{t('prd_pilot')}</span>}
                {m.pilot_clinics !== null && <span className="chip">{t('adm_pilotClinics')}: <b className="num">{m.pilot_clinics}</b></span>}
              </div>
              {m.label === 'pilot' && <span className="caption muted">{t('adm_pilotHint')}</span>}
              <table className="tbl">
                <thead><tr><th>{t('prd_version')}</th><th>{t('ad_status')}</th><th className="end">{t('adm_scores')}</th><th className="end">{t('adm_clinicsUsing')}</th><th className="end">{t('adm_agreement')}</th><th className="end">{t('adm_accuracy')}</th><th /></tr></thead>
                <tbody>{m.versions.map((v) => {
                  const older = live && new Date(v.released_at) <= new Date(live.released_at) && v.version < live.version;
                  return (
                    <tr key={v.version}>
                      <td><b className="ltr num">{v.version}</b><div className="caption muted">{locale === 'ar' ? v.notes_ar : v.notes_en}</div></td>
                      <td>{v.is_active ? <span className="chip chip-mint">{t('adm_live')}</span> : <span className="caption muted">{fmtDate(v.released_at, locale)}</span>}</td>
                      <td className="end num">{v.scores}{v.insufficient > 0 && <div className="caption muted">{t('prd_insufficient')}: {v.insufficient}</div>}</td>
                      <td className="end num">{v.clinics}</td>
                      <td className="end num">{v.agreement === null ? '—' : `${v.agreement}%`}<div className="caption muted">{v.feedback} {t('prd_votes')}</div></td>
                      <td className="end num">{v.accuracy === null ? '—' : `${v.accuracy}%`}<div className="caption muted">{v.outcomes} {t('adm_outcomes')}</div></td>
                      <td className="end">{!v.is_active && <button className="btn btn-sm btn-outline" onClick={() => setAct({ model: m.code, v, back: !!older })}>{older ? t('adm_rollback') : t('adm_makeLive')}</button>}</td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </section>
          );
        })}
      </div>
      {act && <ActivateVersion act={act} onClose={() => setAct(null)} onDone={() => { setAct(null); load(); }} />}
    </>
  );
}

function ActivateVersion({ act, onClose, onDone }: { act: { model: string; v: ModelVersion; back: boolean }; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [reason, setReason] = useState('');
  const title = `${act.back ? t('adm_rollback') : t('adm_makeLive')} · ${act.v.version}`;
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="stack" onSubmit={async (e: FormEvent) => {
        e.preventDefault();
        try { await adm(`/admin/prediction-models/${act.model}/activate`, { method: 'POST', body: { version: act.v.version, reason } }); toast(t('saved')); onDone(); } catch (x) { fail(x); }
      }}>
        <label className="lbl">{t('reason')}<input className="input" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /><span className="caption muted">{t('ad_reasonHint')}</span></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{title}</button></div>
      </form>
    </Dialog>
  );
}

function PilotModules({ tn, onClose }: { tn: Tenant; onClose: () => void }) {
  const { t, pick, fail, toast } = useApp();
  const [rows, load] = useAdm<{ code: string; name_ar: string; name_en: string; status: string; enabled: boolean }[]>(`/admin/tenants/${tn.id}/pilot-modules`);
  const [reason, setReason] = useState('');
  async function toggle(code: string, enabled: boolean) {
    if (reason.trim().length < 3) { fail(new ApiError(400, 'validation_failed', t('ad_reasonHint'))); return; }
    try { await adm(`/admin/tenants/${tn.id}/pilot-modules`, { method: 'POST', body: { module_code: code, enabled, reason } }); toast(t('saved')); load(); } catch (x) { fail(x); }
  }
  return (
    <Dialog title={`${t('prd_pilot')} · ${tn.name}`} onClose={onClose}>
      <div className="stack">
        <span className="caption muted">{t('adm_pilotHint')}</span>
        <label className="lbl">{t('reason')}<input className="input" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /><span className="caption muted">{t('ad_reasonHint')}</span></label>
        <div className="rows">{(rows ?? []).map((r) => (
          <div key={r.code}><span className="grow">{pick(r)} <span className="caption muted ltr">{r.code}</span></span>
            <label className="row caption" style={{ gap: 6 }}><input type="checkbox" checked={r.enabled} onChange={(e) => toggle(r.code, e.target.checked)} />{r.enabled ? t('adm_live') : '—'}</label></div>
        ))}</div>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('close')}</button></div>
      </div>
    </Dialog>
  );
}

// ───────────────────────────── Imaging device list (FR-BRG-03)
const DKINDS = ['sensor', 'panoramic', 'cbct', 'intraoral_camera', 'intraoral_scanner', 'cad'] as const;
const PROTOS = ['folder', 'dicom', 'twain', 'stl', 'ply', 'obj', 'vendor_api'] as const;
const IKINDS = ['bitewing', 'periapical', 'panoramic', 'cephalometric', 'intraoral_photo', 'extraoral_photo', 'cbct', 'scan', 'other'] as const;
interface Dev { id?: string; kind: string; vendor: string; model: string; protocols: string[]; integration: 'open' | 'vendor'; default_kind: string; folder_hint: string | null; notes: string | null; is_active: boolean; in_use?: number }

function Devices() {
  const { t, fail, toast } = useApp();
  const [rows, load] = useAdm<Dev[]>('/admin/devices');
  const [edit, setEdit] = useState<Dev | null>(null);
  async function save(e: FormEvent) {
    e.preventDefault(); if (!edit) return;
    const { id, in_use: _u, ...body } = edit as Dev & { created_at?: string };
    delete (body as { created_at?: string }).created_at;
    try { await adm(id ? `/admin/devices/${id}` : '/admin/devices', { method: id ? 'PUT' : 'POST', body }); toast(t('saved')); setEdit(null); load(); } catch (x) { fail(x); }
  }
  return (
    <>
      <PageTop title={t('ad_devices')} sub={t('ad_devicesHint')} action={<button className="btn btn-ink" onClick={() => setEdit({ kind: 'sensor', vendor: '', model: '', protocols: ['folder'], integration: 'open', default_kind: 'periapical', folder_hint: null, notes: null, is_active: true })}><Icon name="plus" size="sm" />{t('add')}</button>} />
      <section className="card stack"><table className="tbl">
        <thead><tr><th>{t('ad_kind')}</th><th>{t('brg_device')}</th><th>{t('brg_protocols')}</th><th>{t('ad_devFolder')}</th><th>{t('ad_inUse')}</th><th /></tr></thead>
        <tbody>{(rows ?? []).map((d) => <tr key={d.id} style={d.is_active ? undefined : { opacity: .55 }}>
          <td><span className="chip">{t(`dk_${d.kind}` as Key)}</span></td><td><b>{d.vendor}</b> {d.model}{d.integration === 'vendor' && <span className="chip chip-warning" style={{ marginInlineStart: 6 }}>{t('brg_vendorApi')}</span>}</td>
          <td className="ltr small">{d.protocols.join(', ')}</td><td className="ltr small muted">{d.folder_hint ?? '—'}</td><td className="num">{d.in_use}</td>
          <td><button className="btn btn-sm btn-outline" onClick={() => setEdit(d)}>{t('edit')}</button></td></tr>)}</tbody>
      </table></section>
      {edit && (
        <Dialog title={edit.id ? `${edit.vendor} ${edit.model}` : t('add')} onClose={() => setEdit(null)}>
          <form className="stack" onSubmit={save}>
            <div className="row">
              <label className="lbl grow">{t('ad_kind')}<select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>{DKINDS.map((k) => <option key={k} value={k}>{t(`dk_${k}` as Key)}</option>)}</select></label>
              <label className="lbl grow">{t('ad_devDefault')}<select className="input" value={edit.default_kind} onChange={(e) => setEdit({ ...edit, default_kind: e.target.value })}>{IKINDS.map((k) => <option key={k} value={k}>{t(`ik_${k}` as Key)}</option>)}</select></label>
            </div>
            <div className="row">
              <label className="lbl grow">{t('ad_vendor')}<input className="input" required value={edit.vendor} onChange={(e) => setEdit({ ...edit, vendor: e.target.value })} /></label>
              <label className="lbl grow">{t('ad_model')}<input className="input" required value={edit.model} onChange={(e) => setEdit({ ...edit, model: e.target.value })} /></label>
            </div>
            <fieldset className="row" style={{ flexWrap: 'wrap', gap: 6, border: 0, padding: 0, margin: 0 }}><legend className="lbl">{t('brg_protocols')}</legend>{PROTOS.map((p) => (
              <label key={p} className={`chip ${edit.protocols.includes(p) ? 'chip-blue' : ''}`} style={{ cursor: 'pointer' }}><input type="checkbox" style={{ marginInlineEnd: 4 }} checked={edit.protocols.includes(p)}
                onChange={() => setEdit({ ...edit, protocols: edit.protocols.includes(p) ? edit.protocols.filter((x) => x !== p) : [...edit.protocols, p] })} /><span className="ltr">{p}</span></label>))}</fieldset>
            <label className="lbl">{t('ad_devFolder')}<input className="input ltr" dir="ltr" value={edit.folder_hint ?? ''} onChange={(e) => setEdit({ ...edit, folder_hint: e.target.value || null })} /></label>
            <label className="lbl">{t('ad_devNotes')}<textarea className="input" rows={2} value={edit.notes ?? ''} onChange={(e) => setEdit({ ...edit, notes: e.target.value || null })} /></label>
            <div className="row" style={{ gap: 16 }}>
              <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={edit.integration === 'vendor'} onChange={(e) => setEdit({ ...edit, integration: e.target.checked ? 'vendor' : 'open' })} />{t('brg_vendorApi')}</label>
              <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={edit.is_active} onChange={(e) => setEdit({ ...edit, is_active: e.target.checked })} />{t('ad_devActive')}</label>
            </div>
            <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setEdit(null)}>{t('cancel')}</button><button className="btn btn-ink" disabled={!edit.protocols.length}>{t('save')}</button></div>
          </form>
        </Dialog>
      )}
    </>
  );
}

function Leads() {
  const { t, locale } = useApp();
  const [rows] = useAdm<{ id: string; kind: string; name: string; clinic: string | null; mobile: string | null; email: string | null; country: string | null; message: string | null; created_at: string }[]>('/admin/leads');
  return (
    <>
      <PageTop title={t('ad_leads')} />
      <section className="card stack">{rows?.length === 0 ? <div className="empty muted">{t('ad_noLeads')}</div> : (
        <table className="tbl"><thead><tr><th>{t('date')}</th><th>{t('name')}</th><th>{t('ad_kind')}</th><th>{t('ad_country')}</th><th>{t('contact')}</th><th>{t('message')}</th></tr></thead>
          <tbody>{(rows ?? []).map((r) => <tr key={r.id}><td className="small">{fmtDate(r.created_at, locale)}</td><td><b>{r.name}</b><div className="caption muted">{r.clinic}</div></td>
            <td><span className="chip">{r.kind}</span></td><td>{r.country}</td><td className="small ltr">{[r.mobile, r.email].filter(Boolean).join(' · ')}</td><td className="small">{r.message}</td></tr>)}</tbody></table>
      )}</section>
    </>
  );
}




// ───────────────────────────── Supplies catalog and every clinic's orders (FR-MKT-01, FR-MKT-03, FR-SUP-02)
interface SVendor { id: string; name_ar: string; name_en: string; kind: 'holool' | 'distributor'; currency: string; delivery_days: number; delivery_fee: number; min_order: number; active: boolean; products: number }
interface SProduct { id: string; vendor_id: string; sku: string; name_ar: string; name_en: string; category: string; unit: string; pack_size: number; pack_ar: string | null; pack_en: string | null; price: number; active: boolean }
interface SOrder { id: string; number: string; status: string; currency: string; total: number; clinic: string; branch_name: string | null; branch_city: string | null; vendor_ar: string; vendor_en: string; lines: number;
  approved_at: string | null; expected_on: string | null; carrier: string | null; tracking_ref: string | null }
const SO_CHIP: Record<string, string> = { approved: 'chip-blue', confirmed: 'chip-blue', shipped: 'chip-violet', delivered: 'chip-mint', received: 'chip-mint', cancelled: 'chip-danger' };

function AdminSupplies() {
  const { t, pick, locale, fail, toast } = useApp();
  const [tab, setTab] = useState<'orders' | 'vendors' | 'products'>('orders');
  const [status, setStatus] = useState('open');
  const [orders, loadOrders] = useAdm<SOrder[]>(`/admin/supply-orders?status=${status}`);
  const [vendors, loadVendors] = useAdm<SVendor[]>('/admin/supply-vendors');
  const [vendorId, setVendorId] = useState('');
  const [products, loadProducts] = useAdm<SProduct[]>(`/admin/supply-products${vendorId ? `?vendor_id=${vendorId}` : ''}`);
  const [editV, setEditV] = useState<Partial<SVendor> | null>(null);
  const [editP, setEditP] = useState<Partial<SProduct> | null>(null);
  const [ship, setShip] = useState<{ o: SOrder; status: 'confirmed' | 'shipped' | 'delivered'; carrier: string; tracking_ref: string; expected_on: string } | null>(null);
  const vName = (id: string) => { const v = vendors?.find((x) => x.id === id); return v ? `${pick(v)} · ${v.currency}` : ''; };

  async function move() {
    if (!ship) return;
    try {
      await adm(`/admin/supply-orders/${ship.o.id}/status`, { method: 'POST', body: { status: ship.status, ...(ship.carrier ? { carrier: ship.carrier } : {}), ...(ship.tracking_ref ? { tracking_ref: ship.tracking_ref } : {}), ...(ship.expected_on ? { expected_on: ship.expected_on } : {}) } });
      toast(t('saved')); setShip(null); loadOrders();
    } catch (e) { fail(e); }
  }
  async function saveV(e: FormEvent) {
    e.preventDefault();
    const v = editV!;
    const body = { name_ar: v.name_ar, name_en: v.name_en, kind: v.kind ?? 'distributor', currency: v.currency ?? 'EGP', delivery_days: Number(v.delivery_days ?? 2), delivery_fee: Number(v.delivery_fee ?? 0), min_order: Number(v.min_order ?? 0), active: v.active ?? true };
    try { await adm(v.id ? `/admin/supply-vendors/${v.id}` : '/admin/supply-vendors', { method: v.id ? 'PUT' : 'POST', body }); toast(t('saved')); setEditV(null); loadVendors(); } catch (x) { fail(x); }
  }
  async function saveP(e: FormEvent) {
    e.preventDefault();
    const p = editP!;
    const body = { vendor_id: p.vendor_id, sku: p.sku, name_ar: p.name_ar, name_en: p.name_en, category: p.category || 'general', unit: p.unit || 'pcs', pack_size: Number(p.pack_size ?? 1),
      pack_ar: p.pack_ar || null, pack_en: p.pack_en || null, price: Number(p.price ?? 0), active: p.active ?? true };
    try { await adm(p.id ? `/admin/supply-products/${p.id}` : '/admin/supply-products', { method: p.id ? 'PUT' : 'POST', body }); toast(t('saved')); setEditP(null); loadProducts(); } catch (x) { fail(x); }
  }
  const nextOf: Record<string, ('confirmed' | 'shipped' | 'delivered')[]> = { approved: ['confirmed', 'shipped'], confirmed: ['shipped'], shipped: ['delivered'] };
  const actLabel = { confirmed: 'ads_confirm', shipped: 'ads_ship', delivered: 'ads_deliver' } as const;

  return (
    <>
      <PageTop title={t('ad_supplies')} sub={t('ads_ordersSub')}
        action={tab === 'vendors' ? <button className="btn btn-ink" onClick={() => setEditV({ kind: 'distributor', currency: 'EGP', active: true })}><Icon name="plus" size="sm" />{t('ads_newVendor')}</button>
          : tab === 'products' ? <button className="btn btn-ink" disabled={!vendors?.length} onClick={() => setEditP({ vendor_id: vendorId || vendors![0].id, active: true, pack_size: 1, unit: 'pcs', category: 'general' })}><Icon name="plus" size="sm" />{t('ads_newProduct')}</button> : undefined} />
      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        {(['orders', 'vendors', 'products'] as const).map((k) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{t(`ads_${k}` as Key)}</button>)}
      </div>

      {tab === 'orders' && <section className="card stack">
        <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
          {['open', 'shipped', 'received', 'all'].map((s) => <button key={s} role="tab" aria-selected={status === s} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>{t(s === 'open' ? 'sp_open' : s === 'all' ? 'sp_all' : `sp_st_${s}` as Key)}</button>)}
        </div>
        {orders?.length === 0 ? <div className="empty muted">{t('sp_none')}</div> : (
          <table className="tbl"><thead><tr><th>{t('sp_number')}</th><th>{t('ads_clinic')}</th><th>{t('sp_vendor')}</th><th>{t('status')}</th><th>{t('sp_total')}</th><th>{t('sp_expected')}</th><th /></tr></thead>
            <tbody>{(orders ?? []).map((o) => (
              <tr key={o.id}>
                <td><b className="num" dir="ltr">{o.number}</b><div className="caption muted">{o.approved_at ? fmtDate(o.approved_at, locale) : ''} · {o.lines} {t('sp_lines')}</div></td>
                <td><b>{o.clinic}</b><div className="caption muted">{o.branch_name ?? t('sp_central')}{o.branch_city ? ` · ${o.branch_city}` : ''}</div></td>
                <td>{locale === 'ar' ? o.vendor_ar : o.vendor_en}</td>
                <td><span className={`chip ${SO_CHIP[o.status] ?? ''}`}>{t(`sp_st_${o.status}` as Key)}</span></td>
                <td className="num">{fmtMoney(o.total, locale, o.currency)}</td>
                <td className="small">{o.expected_on ? fmtDate(o.expected_on, locale) : '—'}{o.tracking_ref && <div className="caption muted ltr">{o.carrier} {o.tracking_ref}</div>}</td>
                <td><div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>{(nextOf[o.status] ?? []).map((n) => (
                  <button key={n} className="btn btn-sm btn-outline" onClick={() => setShip({ o, status: n, carrier: o.carrier ?? '', tracking_ref: o.tracking_ref ?? '', expected_on: (o.expected_on ?? '').slice(0, 10) })}>{t(actLabel[n])}</button>
                ))}</div></td>
              </tr>
            ))}</tbody></table>
        )}
      </section>}

      {tab === 'vendors' && <section className="card stack">
        <table className="tbl"><thead><tr><th>{t('name')}</th><th>{t('ads_kind')}</th><th>{t('ads_currency')}</th><th>{t('ads_deliveryDays')}</th><th>{t('ads_deliveryFee')}</th><th>{t('ads_minOrder')}</th><th>{t('ads_products_n')}</th><th>{t('status')}</th></tr></thead>
          <tbody>{(vendors ?? []).map((v) => (
            <tr key={v.id} className="clickable" onClick={() => setEditV(v)}>
              <td><b>{pick(v)}</b></td>
              <td><span className={`chip ${v.kind === 'holool' ? 'chip-blue' : ''}`}>{t(v.kind === 'holool' ? 'sp_holool' : 'sp_distributor')}</span></td>
              <td>{v.currency}</td><td className="num">{v.delivery_days}</td><td className="num">{fmtMoney(v.delivery_fee, locale, v.currency)}</td><td className="num">{fmtMoney(v.min_order, locale, v.currency)}</td>
              <td className="num">{v.products}</td><td>{v.active ? <span className="chip chip-mint">{t('active')}</span> : <span className="chip">{t('inactive')}</span>}</td>
            </tr>
          ))}</tbody></table>
      </section>}

      {tab === 'products' && <section className="card stack">
        <select className="input" style={{ width: 'auto', alignSelf: 'flex-start' }} value={vendorId} onChange={(e) => setVendorId(e.target.value)} aria-label={t('sp_vendor')}>
          <option value="">{t('sp_allVendors')}</option>
          {(vendors ?? []).map((v) => <option key={v.id} value={v.id}>{pick(v)} · {v.currency}</option>)}
        </select>
        <table className="tbl"><thead><tr><th>{t('sp_product')}</th><th>{t('sp_vendor')}</th><th>{t('ads_category')}</th><th>{t('sp_pack')}</th><th>{t('sp_price')}</th><th>{t('status')}</th></tr></thead>
          <tbody>{(products ?? []).map((p) => (
            <tr key={p.id} className="clickable" onClick={() => setEditP(p)}>
              <td><b>{pick(p)}</b><div className="caption muted ltr">{p.sku}</div></td>
              <td className="small">{vName(p.vendor_id)}</td>
              <td>{t(`cat_${p.category}` as Key)}</td>
              <td className="small">{locale === 'ar' ? p.pack_ar : p.pack_en} <span className="muted num">({p.pack_size} {p.unit})</span></td>
              <td className="num">{p.price}</td>
              <td>{p.active ? <span className="chip chip-mint">{t('active')}</span> : <span className="chip">{t('inactive')}</span>}</td>
            </tr>
          ))}</tbody></table>
      </section>}

      {ship && <Dialog title={`${t(actLabel[ship.status])} · ${ship.o.number}`} onClose={() => setShip(null)}>
        <p className="small" style={{ margin: 0 }}><b>{ship.o.clinic}</b> · {ship.o.branch_name ?? t('sp_central')}</p>
        {ship.status !== 'delivered' && <div className="kv" style={{ gridTemplateColumns: '1fr 1fr' }}>
          <label className="lbl">{t('ads_carrier')}<input className="input" value={ship.carrier} onChange={(e) => setShip({ ...ship, carrier: e.target.value })} /></label>
          <label className="lbl">{t('sp_tracking')}<input className="input ltr" value={ship.tracking_ref} onChange={(e) => setShip({ ...ship, tracking_ref: e.target.value })} /></label>
          <label className="lbl">{t('sp_expected')}<input className="input" type="date" value={ship.expected_on} onChange={(e) => setShip({ ...ship, expected_on: e.target.value })} /></label>
        </div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-outline" onClick={() => setShip(null)}>{t('cancel')}</button><button className="btn btn-ink" onClick={move}>{t(actLabel[ship.status])}</button></div>
      </Dialog>}

      {editV && <Dialog title={editV.id ? pick(editV as SVendor) : t('ads_newVendor')} onClose={() => setEditV(null)}>
        <form className="stack" onSubmit={saveV}>
          <div className="kv" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <label className="lbl">{t('ad_nameAr')}<input className="input" required value={editV.name_ar ?? ''} onChange={(e) => setEditV({ ...editV, name_ar: e.target.value })} /></label>
            <label className="lbl">{t('ad_nameEn')}<input className="input" required value={editV.name_en ?? ''} onChange={(e) => setEditV({ ...editV, name_en: e.target.value })} /></label>
            <label className="lbl">{t('ads_kind')}<select className="input" value={editV.kind} onChange={(e) => setEditV({ ...editV, kind: e.target.value as SVendor['kind'] })}><option value="holool">{t('sp_holool')}</option><option value="distributor">{t('sp_distributor')}</option></select></label>
            <label className="lbl">{t('ads_currency')}<select className="input" value={editV.currency} onChange={(e) => setEditV({ ...editV, currency: e.target.value })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            <label className="lbl">{t('ads_deliveryDays')}<input className="input num" type="number" min={0} value={editV.delivery_days ?? 2} onChange={(e) => setEditV({ ...editV, delivery_days: Number(e.target.value) })} /></label>
            <label className="lbl">{t('ads_deliveryFee')}<input className="input num" type="number" min={0} value={editV.delivery_fee ?? 0} onChange={(e) => setEditV({ ...editV, delivery_fee: Number(e.target.value) })} /></label>
            <label className="lbl">{t('ads_minOrder')}<input className="input num" type="number" min={0} value={editV.min_order ?? 0} onChange={(e) => setEditV({ ...editV, min_order: Number(e.target.value) })} /></label>
            <label className="row small" style={{ gap: 6, alignSelf: 'end' }}><input type="checkbox" checked={editV.active ?? true} onChange={(e) => setEditV({ ...editV, active: e.target.checked })} />{t('active')}</label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-outline" onClick={() => setEditV(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
        </form>
      </Dialog>}

      {editP && <Dialog title={editP.id ? pick(editP as SProduct) : t('ads_newProduct')} onClose={() => setEditP(null)}>
        <form className="stack" onSubmit={saveP}>
          <div className="kv" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('sp_vendor')}<select className="input" value={editP.vendor_id} onChange={(e) => setEditP({ ...editP, vendor_id: e.target.value })}>{(vendors ?? []).map((v) => <option key={v.id} value={v.id}>{pick(v)} · {v.currency}</option>)}</select></label>
            <label className="lbl">SKU<input className="input ltr" required value={editP.sku ?? ''} onChange={(e) => setEditP({ ...editP, sku: e.target.value })} /></label>
            <label className="lbl">{t('ads_category')}<input className="input ltr" value={editP.category ?? ''} onChange={(e) => setEditP({ ...editP, category: e.target.value })} /></label>
            <label className="lbl">{t('ad_nameAr')}<input className="input" required value={editP.name_ar ?? ''} onChange={(e) => setEditP({ ...editP, name_ar: e.target.value })} /></label>
            <label className="lbl">{t('ad_nameEn')}<input className="input" required value={editP.name_en ?? ''} onChange={(e) => setEditP({ ...editP, name_en: e.target.value })} /></label>
            <label className="lbl">{t('ads_unit')}<input className="input ltr" value={editP.unit ?? ''} onChange={(e) => setEditP({ ...editP, unit: e.target.value })} /></label>
            <label className="lbl">{t('ads_packSize')}<input className="input num" type="number" min={0.01} step="any" value={editP.pack_size ?? 1} onChange={(e) => setEditP({ ...editP, pack_size: Number(e.target.value) })} /></label>
            <label className="lbl">{t('ads_packAr')}<input className="input" value={editP.pack_ar ?? ''} onChange={(e) => setEditP({ ...editP, pack_ar: e.target.value })} /></label>
            <label className="lbl">{t('ads_packEn')}<input className="input" value={editP.pack_en ?? ''} onChange={(e) => setEditP({ ...editP, pack_en: e.target.value })} /></label>
            <label className="lbl">{t('sp_price')}<input className="input num" type="number" min={0} step="any" required value={editP.price ?? ''} onChange={(e) => setEditP({ ...editP, price: Number(e.target.value) })} /></label>
            <label className="row small" style={{ gap: 6, alignSelf: 'end' }}><input type="checkbox" checked={editP.active ?? true} onChange={(e) => setEditP({ ...editP, active: e.target.checked })} />{t('active')}</label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-outline" onClick={() => setEditP(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
        </form>
      </Dialog>}
    </>
  );
}

// ───────────────────────────── Open API apps: register, certify, suspend (FR-API-01/02)
const APP_SCOPES = ['patients.read', 'patients.write', 'appointments.read', 'invoices.read', 'clinical.read'] as const;
const APP_CATS = ['marketing', 'accounting', 'imaging', 'communication', 'analytics', 'lab', 'other'] as const;
const APP_CHIP: Record<string, string> = { draft: 'chip-warning', certified: 'chip-mint', suspended: 'chip-danger' };
interface ApiApp {
  id: string; client_id: string; name: string; developer: string; website: string | null; description_ar: string; description_en: string; category: string;
  redirect_uris: string[]; scopes: string[]; webhook_url: string | null; status: 'draft' | 'certified' | 'suspended'; certified_at: string | null; created_at: string; installs: number;
}
type AppForm = Omit<Partial<ApiApp>, 'redirect_uris'> & { redirects: string };

function AdminApps() {
  const { t, locale, fail, toast } = useApp();
  const [apps, load] = useAdm<ApiApp[]>('/admin/apps');
  const [edit, setEdit] = useState<AppForm | null>(null);
  const [secrets, setSecrets] = useState<{ name: string; client_id: string; client_secret: string; webhook_secret?: string } | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    const f = edit!;
    const body = { name: f.name, developer: f.developer, website: f.website || null, description_ar: f.description_ar ?? '', description_en: f.description_en ?? '', category: f.category ?? 'other',
      redirect_uris: f.redirects.split(/\s+/).filter(Boolean), scopes: f.scopes ?? [], webhook_url: f.webhook_url || null };
    try {
      const r = await adm<ApiApp & { client_secret?: string; webhook_secret?: string }>(f.id ? `/admin/apps/${f.id}` : '/admin/apps', { method: f.id ? 'PUT' : 'POST', body });
      if (r.client_secret) setSecrets({ name: r.name, client_id: r.client_id, client_secret: r.client_secret, webhook_secret: r.webhook_secret });
      toast(t('saved')); setEdit(null); load();
    } catch (x) { fail(x); }
  }
  async function status(a: ApiApp, s: ApiApp['status']) {
    try { await adm(`/admin/apps/${a.id}/status`, { method: 'POST', body: { status: s } }); toast(t('saved')); load(); } catch (x) { fail(x); }
  }
  async function rotate(a: ApiApp) {
    try { const r = await adm<{ client_secret: string }>(`/admin/apps/${a.id}/rotate-secret`, { method: 'POST' }); setSecrets({ name: a.name, client_id: a.client_id, client_secret: r.client_secret }); } catch (x) { fail(x); }
  }
  const toggle = (s: string) => { const cur = edit!.scopes ?? []; setEdit({ ...edit!, scopes: cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s] }); };

  return (
    <>
      <PageTop title={t('ad_apps')} sub={t('aa_sub')}
        action={<button className="btn btn-ink" onClick={() => setEdit({ category: 'other', scopes: ['patients.read'], redirects: '' })}><Icon name="plus" size="sm" />{t('aa_new')}</button>} />
      <section className="card stack">
        {apps?.length === 0 ? <div className="empty muted">{t('ap_marketNone')}</div> : (
          <table className="tbl"><thead><tr><th>{t('name')}</th><th>{t('aa_category')}</th><th>{t('dv_scopes')}</th><th>{t('aa_installs')}</th><th>{t('status')}</th><th /></tr></thead>
            <tbody>{(apps ?? []).map((a) => (
              <tr key={a.id}>
                <td className="clickable" onClick={() => setEdit({ ...a, redirects: a.redirect_uris.join('\n') })}><b>{a.name}</b><div className="caption muted">{a.developer} · <span className="ltr">{a.client_id}</span></div></td>
                <td>{t(`apc_${a.category}` as Key)}</td>
                <td><div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>{a.scopes.map((s) => <code key={s} className="chip ltr">{s}</code>)}</div>{a.webhook_url && <div className="caption muted"><Icon name="notifications" size="sm" /> webhooks</div>}</td>
                <td className="num">{a.installs}</td>
                <td><span className={`chip ${APP_CHIP[a.status]}`}>{t(`aa_st_${a.status}` as Key)}</span>{a.certified_at && <div className="caption muted">{fmtDate(a.certified_at, locale)}</div>}</td>
                <td><div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  {a.status !== 'certified' && <button className="btn btn-sm btn-outline" onClick={() => status(a, 'certified')}>{t('aa_certify')}</button>}
                  {a.status === 'certified' && <button className="btn btn-sm btn-outline danger-t" onClick={() => status(a, 'suspended')}>{t('aa_suspend')}</button>}
                  <button className="btn btn-sm btn-outline" onClick={() => rotate(a)}>{t('aa_rotate')}</button>
                </div></td>
              </tr>
            ))}</tbody></table>
        )}
      </section>

      {edit && <Dialog title={edit.id ? edit.name! : t('aa_new')} onClose={() => setEdit(null)}>
        <form className="stack" onSubmit={save}>
          <div className="kv" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <label className="lbl">{t('name')}<input className="input" required minLength={2} value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
            <label className="lbl">{t('aa_developer')}<input className="input" required minLength={2} value={edit.developer ?? ''} onChange={(e) => setEdit({ ...edit, developer: e.target.value })} /></label>
            <label className="lbl">{t('aa_website')}<input className="input ltr" type="url" value={edit.website ?? ''} onChange={(e) => setEdit({ ...edit, website: e.target.value })} /></label>
            <label className="lbl">{t('aa_category')}<select className="input" value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })}>{APP_CATS.map((c) => <option key={c} value={c}>{t(`apc_${c}` as Key)}</option>)}</select></label>
            <label className="lbl">{t('aa_descAr')}<textarea className="input" rows={2} value={edit.description_ar ?? ''} onChange={(e) => setEdit({ ...edit, description_ar: e.target.value })} /></label>
            <label className="lbl">{t('aa_descEn')}<textarea className="input" rows={2} value={edit.description_en ?? ''} onChange={(e) => setEdit({ ...edit, description_en: e.target.value })} /></label>
            <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('aa_redirects')}<textarea className="input ltr" rows={2} required value={edit.redirects} onChange={(e) => setEdit({ ...edit, redirects: e.target.value })} /></label>
            <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('aa_webhook')}<input className="input ltr" type="url" value={edit.webhook_url ?? ''} onChange={(e) => setEdit({ ...edit, webhook_url: e.target.value })} /></label>
          </div>
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
            <legend className="lbl">{t('dv_scopes')}</legend>
            {APP_SCOPES.map((s) => <label key={s} className="row small" style={{ gap: 8 }}><input type="checkbox" checked={(edit.scopes ?? []).includes(s)} onChange={() => toggle(s)} /><code className="ltr">{s}</code><span className="muted">{t(scopeKey(s))}</span></label>)}
          </fieldset>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-outline" onClick={() => setEdit(null)}>{t('cancel')}</button><button className="btn btn-ink" disabled={!edit.scopes?.length}>{t('save')}</button></div>
        </form>
      </Dialog>}

      {secrets && <Dialog title={`${t('aa_secrets')} · ${secrets.name}`} onClose={() => setSecrets(null)}>
        <div className="banner warning">{t('aa_secretsNote')}</div>
        <div className="stack secret-box">
          <label className="lbl">Client ID<input className="input ltr" readOnly value={secrets.client_id} onFocus={(e) => e.target.select()} /></label>
          <label className="lbl">{t('aa_clientSecret')}<input className="input ltr" readOnly value={secrets.client_secret} onFocus={(e) => e.target.select()} /></label>
          {secrets.webhook_secret && <label className="lbl">{t('aa_webhookSecret')}<input className="input ltr" readOnly value={secrets.webhook_secret} onFocus={(e) => e.target.select()} /></label>}
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-ink" onClick={() => setSecrets(null)}>{t('aa_done')}</button></div>
      </Dialog>}
    </>
  );
}

// ───────────────────────────── Platform settings (FR-TRI-03)
function PlatformSettings() {
  const { t, fail, toast } = useApp();
  const [v, load] = useAdm<{ trial_reminder_days: number[] }>('/admin/settings');
  const [days, setDays] = useState('');
  useEffect(() => { if (v) setDays((v.trial_reminder_days ?? []).join(', ')); }, [v]);
  async function save(e: FormEvent) {
    e.preventDefault();
    const list = days.split(/[\s,،]+/).filter(Boolean).map(Number);
    try { await adm('/admin/settings', { method: 'PUT', body: { trial_reminder_days: list } }); toast(t('saved')); load(); } catch (x) { fail(x); }
  }
  return (
    <>
      <PageTop title={t('settings')} />
      <form className="card stack" style={{ maxWidth: 560 }} onSubmit={save}>
        <h2 className="card-t">{t('ad_trialReminders')}</h2>
        <p className="caption muted" style={{ margin: 0 }}>{t('ad_trialRemindersHint')}</p>
        <label className="lbl">{t('ad_daysBefore')}<input className="input num" dir="ltr" value={days} onChange={(e) => setDays(e.target.value)} placeholder="7, 3, 1" /></label>
        <div className="acts"><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </>
  );
}
