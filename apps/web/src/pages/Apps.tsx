/** Connected apps (PLT-API, FR-API-01/02): the marketplace, what each installed app reaches, the consent screen, and the public developer docs. */
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { errorText } from '../i18n-errors';
import { Icon } from '../icons';
import { Dialog, PageTop } from '../Shell';
import { PublicFrame } from './Public';

interface MarketApp {
  id: string; client_id: string; name: string; developer: string; website: string | null; description_ar: string; description_en: string; category: string;
  scopes: string[]; has_webhooks: boolean; certified_at: string | null; installation_id: string | null;
}
interface Installed extends Omit<MarketApp, 'installation_id'> {
  app_id: string; app_scopes: string[]; installed_at: string; last_used_at: string | null; requests: number; installed_by_name: string | null; app_status: string;
  delivered: number; failed: number; pending: number;
}
interface Delivery { id: number; event: string; status: string; attempts: number; last_status: number | null; last_error: string | null; created_at: string; sent_at: string | null }

/** A scope in plain words: patients.read → sc_patients_read. */
export const scopeKey = (s: string) => `sc_${s.replace('.', '_')}` as Key;
const DEL_CHIP: Record<string, string> = { sent: 'chip-mint', failed: 'chip-danger', pending: 'chip-warning' };

function AppMark({ name }: { name: string }) {
  return <span className="app-mark" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>;
}

export function AppsPage() {
  const { t, me, locale, fail, toast } = useApp();
  const owner = me!.user.is_owner;
  const [params, setParams] = useSearchParams();
  const view = (params.get('view') ?? 'installed') as 'installed' | 'market';
  const [market, setMarket] = useState<MarketApp[] | null>(null);
  const [installed, setInstalled] = useState<Installed[] | null>(null);
  const [open, setOpen] = useState<Installed | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    api<Installed[]>('/clinic/apps/installed').then(setInstalled).catch(fail);
    api<MarketApp[]>('/clinic/apps/marketplace').then(setMarket).catch(fail);
  }, [tick]);
  const desc = (a: { description_ar: string; description_en: string }) => (locale === 'ar' ? a.description_ar || a.description_en : a.description_en || a.description_ar);

  async function remove(i: Installed) {
    if (!confirm(t('ap_removeQ'))) return;
    try { await api(`/clinic/apps/installed/${i.id}/remove`, { method: 'POST' }); toast(t('ap_removed')); setOpen(null); setTick((n) => n + 1); } catch (x) { fail(x); }
  }

  return (
    <>
      <PageTop title={t('apps')} sub={t('ap_sub')} action={<a className="btn btn-outline" href="/developers" target="_blank" rel="noreferrer"><Icon name="clinical-records" size="sm" />{t('ap_devDocs')}</a>} />
      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        {(['installed', 'market'] as const).map((k) => (
          <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => setParams(k === 'installed' ? {} : { view: k }, { replace: true })}>
            {t(k === 'installed' ? 'ap_installed' : 'ap_market')}{k === 'installed' && installed?.length ? <> · <span className="num">{installed.length}</span></> : null}
          </button>
        ))}
      </div>
      {!owner && <div className="banner">{t('ap_ownerOnly')}</div>}

      {view === 'installed' && (installed?.length === 0 ? <section className="card empty muted">{t('ap_none')}</section> : (
        <div className="app-grid">
          {(installed ?? []).map((i) => (
            <article key={i.id} className="card stack app-card">
              <div className="row" style={{ gap: 12 }}>
                <AppMark name={i.name} />
                <div className="grow"><b>{i.name}</b><div className="caption muted">{t('ap_by')} {i.developer} · {t(`apc_${i.category}` as Key)}</div></div>
                {i.app_status !== 'certified' && <span className="chip chip-danger">{t('ap_suspended')}</span>}
              </div>
              <div>
                <div className="caption muted">{t('ap_reaches')}</div>
                <ul className="scope-list">{i.scopes.map((s) => <li key={s}><Icon name="check" size="sm" />{t(scopeKey(s))}</li>)}</ul>
              </div>
              <div className="app-stats small">
                <span><b className="num">{i.requests}</b> {t('ap_requests')}</span>
                {i.has_webhooks && <span><b className="num">{i.delivered}</b> {t('ap_delivered')}{i.failed > 0 && <> · <span className="danger-t"><b className="num">{i.failed}</b> {t('ap_failed')}</span></>}</span>}
              </div>
              <div className="caption muted">
                {t('ap_installedBy')} {i.installed_by_name ?? '—'} · {fmtDate(i.installed_at, locale)} · {t('ap_lastUsed')}: {i.last_used_at ? fmtDate(i.last_used_at, locale) : t('ap_never')}
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                {owner && i.has_webhooks && <button className="btn btn-sm btn-outline" onClick={() => setOpen(i)}>{t('ap_deliveries')}</button>}
                {owner && <button className="btn btn-sm btn-outline danger-t" onClick={() => remove(i)}>{t('ap_remove')}</button>}
              </div>
            </article>
          ))}
        </div>
      ))}

      {view === 'market' && (market?.length === 0 ? <section className="card empty muted">{t('ap_marketNone')}</section> : (
        <>
          <p className="small muted" style={{ margin: 0 }}>{t('ap_installHow')}</p>
          <div className="app-grid">
            {(market ?? []).map((a) => (
              <article key={a.id} className="card stack app-card">
                <div className="row" style={{ gap: 12 }}>
                  <AppMark name={a.name} />
                  <div className="grow"><b>{a.name}</b><div className="caption muted">{t('ap_by')} {a.developer} · {t(`apc_${a.category}` as Key)}</div></div>
                  {a.installation_id ? <span className="chip chip-mint">{t('ap_isInstalled')}</span> : <span className="chip chip-blue"><Icon name="check" size="sm" />{t('ap_certified')}</span>}
                </div>
                <p className="small" style={{ margin: 0 }}>{desc(a)}</p>
                <div>
                  <div className="caption muted">{t('ap_reaches')}</div>
                  <ul className="scope-list">{a.scopes.map((s) => <li key={s}><Icon name="check" size="sm" />{t(scopeKey(s))}</li>)}</ul>
                  {a.has_webhooks && <div className="caption muted"><Icon name="notifications" size="sm" /> {t('ap_webhooks')}</div>}
                </div>
                {a.website && <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <a className="btn btn-sm btn-outline" href={a.website} target="_blank" rel="noreferrer">{t('ap_visit')}</a>
                </div>}
              </article>
            ))}
          </div>
        </>
      ))}

      {open && <DeliveriesDialog inst={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function DeliveriesDialog({ inst, onClose }: { inst: Installed; onClose: () => void }) {
  const { t, locale, fail, me } = useApp();
  const [rows, setRows] = useState<Delivery[] | null>(null);
  useEffect(() => { api<Delivery[]>(`/clinic/apps/installed/${inst.id}/deliveries`).then(setRows).catch(fail); }, [inst.id]);
  const tz = me!.branch.timezone;
  const when = (iso: string) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(new Date(iso));
  return (
    <Dialog title={`${t('ap_deliveries')} · ${inst.name}`} onClose={onClose}>
      {rows?.length === 0 ? <div className="empty muted">{t('ap_noDeliveries')}</div> : (
        <table className="tbl"><thead><tr><th>{t('ap_event')}</th><th>{t('status')}</th><th>{t('ap_attempts')}</th><th /></tr></thead>
          <tbody>{(rows ?? []).map((d) => (
            <tr key={d.id}>
              <td><code className="ltr">{d.event}</code></td>
              <td><span className={`chip ${DEL_CHIP[d.status] ?? ''}`}>{t(`ap_${d.status === 'sent' ? 'delivered' : d.status}` as Key)}</span>{d.last_error && <div className="caption muted ltr">{d.last_status ?? ''} {d.last_error}</div>}</td>
              <td className="num">{d.attempts}</td>
              <td className="small muted">{when(d.sent_at ?? d.created_at)}</td>
            </tr>
          ))}</tbody></table>
      )}
    </Dialog>
  );
}

interface Consent { app: MarketApp; scopes: string[]; events: string[] }

/** /oauth/authorize: the owner sees what the app asks for and allows or denies it. */
export function OAuthConsentPage() {
  const { t, me, locale } = useApp();
  const [params] = useSearchParams();
  const q = Object.fromEntries(['client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method'].flatMap((k) => (params.get(k) ? [[k, params.get(k)!]] : [])));
  const [c, setC] = useState<Consent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [err, setErr] = useState('');
  const [going, setGoing] = useState(false);
  const show = (e: unknown) => setErr(e instanceof ApiError ? errorText(e, locale) : String(e));
  useEffect(() => {
    if (!me!.user.is_owner) { setErr(t('ap_ownerOnly')); return; }
    api<Consent>(`/clinic/oauth/consent?${new URLSearchParams(q)}`).then((r) => {
      setC(r);
      api<Installed[]>('/clinic/apps/installed').then((l) => setInstalled(l.some((i) => i.app_id === r.app.id))).catch(() => undefined);
    }).catch(show);
  }, []);

  async function allow() {
    setGoing(true);
    try { const r = await api<{ redirect_to: string }>('/clinic/oauth/authorize', { method: 'POST', body: q }); window.location.assign(r.redirect_to); } catch (e) { setGoing(false); show(e); }
  }
  function deny() {
    // RFC 6749 §4.1.2.1: the app learns the owner said no.
    const u = new URL(q.redirect_uri);
    u.searchParams.set('error', 'access_denied');
    if (q.state) u.searchParams.set('state', q.state);
    window.location.assign(u.toString());
  }
  let host = '';
  try { host = new URL(q.redirect_uri).host; } catch { /* shown as invalid by the API */ }

  return (
    <div className="consent">
      <section className="card stack">
        {err ? <><h2 style={{ margin: 0 }}>{t('oc_bad')}</h2><div className="banner warning">{err}</div></> : !c ? null : (
          <>
            <div className="row" style={{ gap: 12 }}>
              <AppMark name={c.app.name} />
              <div className="grow"><h2 style={{ margin: 0 }}>{c.app.name}</h2><div className="caption muted">{t('ap_by')} {c.app.developer} · <span className="chip chip-blue"><Icon name="check" size="sm" />{t('ap_certified')}</span></div></div>
            </div>
            <p style={{ margin: 0 }}><b>{c.app.name}</b> {t('oc_lead')} <b>{me!.tenant.name}</b></p>
            {installed && <div className="banner">{t('oc_regrant')}</div>}
            <div>
              <div className="caption muted">{t('oc_will')}</div>
              <ul className="scope-list">{c.scopes.map((s) => <li key={s}><Icon name="check" size="sm" />{t(scopeKey(s))}</li>)}</ul>
            </div>
            {c.app.has_webhooks && c.events.length > 0 && <div>
              <div className="caption muted">{t('oc_events')}</div>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{c.events.map((e) => <code key={e} className="chip ltr">{e}</code>)}</div>
            </div>}
            <p className="small muted" style={{ margin: 0 }}>{t('oc_never')}</p>
            <p className="caption muted" style={{ margin: 0 }}>{t('oc_redirect')} <span className="ltr">{host}</span></p>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn btn-outline" disabled={going} onClick={deny}>{t('oc_deny')}</button>
              <button className="btn btn-ink" disabled={going} onClick={allow}>{going ? t('oc_going') : t('oc_allow')}</button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

interface Spec {
  info: { title: string; version: string; description: string };
  paths: Record<string, Record<string, { summary: string; security?: { oauth2: string[] }[] }>>;
  webhooks: Record<string, { post: { summary: string } }>;
  components: { securitySchemes: { oauth2: { flows: { authorizationCode: { scopes: Record<string, string> } } } } };
}

/** /developers: the public docs, drawn from the same OpenAPI file the API serves. */
export function DevelopersPage() {
  const { t } = useApp();
  const [spec, setSpec] = useState<Spec | null>(null);
  useEffect(() => { fetch('/v1/open/openapi.json').then((r) => r.json()).then(setSpec).catch(() => undefined); }, []);
  const scopes = spec ? Object.keys(spec.components.securitySchemes.oauth2.flows.authorizationCode.scopes) : [];
  return (
    <PublicFrame title="HOLOOL Dental · Developers" wide>
      <section className="card stack">
        <h1 style={{ margin: 0 }}>{t('dv_title')}</h1>
        <p style={{ margin: 0 }}>{t('dv_lead')}</p>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {spec && <span className="chip ltr">v{spec.info.version}</span>}
          <a className="btn btn-sm btn-outline" href="/v1/open/openapi.json" target="_blank" rel="noreferrer">{t('dv_spec')}</a>
          <span className="caption muted">{t('dv_limits')} {t('dv_register')}</span>
        </div>
      </section>
      <section className="card stack">
        <h3 style={{ margin: 0 }}>{t('dv_flow')}</h3>
        <ol className="dv-steps">
          <li>{t('dv_step1')} <code className="dv-code">/oauth/authorize?client_id=…&amp;redirect_uri=…&amp;scope=patients.read&amp;state=…&amp;code_challenge=…&amp;code_challenge_method=S256</code></li>
          <li>{t('dv_step2')}</li>
          <li>{t('dv_step3')} <code className="ltr">POST /v1/oauth/token</code> <span className="caption muted ltr">grant_type=authorization_code · refresh_token</span></li>
          <li>{t('dv_step4')}</li>
        </ol>
      </section>
      <section className="card stack">
        <h3 style={{ margin: 0 }}>{t('dv_scopes')}</h3>
        <table className="tbl"><tbody>{scopes.map((s) => <tr key={s}><td><code className="ltr">{s}</code></td><td>{t(scopeKey(s))}</td></tr>)}</tbody></table>
      </section>
      <section className="card stack">
        <h3 style={{ margin: 0 }}>{t('dv_endpoints')} <span className="caption muted ltr">/v1/open</span></h3>
        <table className="tbl ltr-tbl"><tbody>{spec && Object.entries(spec.paths).flatMap(([path, ops]) => Object.entries(ops).map(([m, o]) => (
          <tr key={`${m} ${path}`}>
            <td style={{ whiteSpace: 'nowrap' }}><span className={`chip ${m === 'get' ? 'chip-blue' : 'chip-violet'}`}>{m.toUpperCase()}</span></td>
            <td style={{ whiteSpace: 'nowrap' }}><code>{path}</code></td>
            <td className="small">{o.summary}</td>
            <td style={{ whiteSpace: 'nowrap' }}>{(o.security?.[0]?.oauth2 ?? []).map((s) => <code key={s} className="caption">{s}</code>)}</td>
          </tr>
        )))}</tbody></table>
      </section>
      <section className="card stack">
        <h3 style={{ margin: 0 }}>{t('dv_events')}</h3>
        <p className="small" style={{ margin: 0 }}>{t('dv_sign')}</p>
        <code className="dv-code">x-holool-signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</code>
        <table className="tbl ltr-tbl"><tbody>{spec && Object.entries(spec.webhooks).map(([e, w]) => (
          <tr key={e}><td><code>{e}</code></td><td className="small muted">{w.post.summary.replace(`${e} `, '')}</td></tr>
        ))}</tbody></table>
      </section>
    </PublicFrame>
  );
}
