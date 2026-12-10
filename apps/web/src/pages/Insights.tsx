/**
 * Insights (FRD 10.3, 10.4, 10.6): KPI dashboards with the previous period (BI-KPI), branches ranked side
 * by side with Excel and Power BI export and reporting API keys (BI-GROUP), and the 52-week cash forecast
 * with what-if scenarios (BI-FCST, owner).
 */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, session } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';

const KPIS = ['production', 'collections', 'new_patients', 'case_acceptance', 'chair_utilisation', 'no_show_rate', 'avg_treatment_value', 'recall_rate'] as const;
type KpiKey = (typeof KPIS)[number];
type Kpis = Record<KpiKey, number | null>;
interface KpiResp { scope: 'own' | 'all'; current: Kpis; previous: Kpis; previous_period: { from: string; to: string }; change: Record<KpiKey, number | null>; series: { unit: string; points: { bucket: string; production: number; collections: number | null }[] } }
interface BranchRow { rank: number; branch_id: string; branch: string; current: Kpis; change: Record<KpiKey, number | null> }

const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => iso(new Date(Date.now() - n * 86_400_000));
const MONEY: KpiKey[] = ['production', 'collections', 'avg_treatment_value'];
const PCT: KpiKey[] = ['case_acceptance', 'chair_utilisation', 'no_show_rate', 'recall_rate'];
/** For these, going down is good news. */
const LOWER_BETTER: KpiKey[] = ['no_show_rate'];

export function useFmtKpi() {
  const { money } = useApp();
  return (k: KpiKey, v: number | null) => (v === null ? '—' : MONEY.includes(k) ? money(v) : PCT.includes(k) ? `${v}%` : String(v));
}

async function download(path: string, name: string, fail: (e: unknown) => void) {
  const r = await fetch(`/v1/clinic${path}`, { headers: { authorization: `Bearer ${session.token}`, 'x-branch-id': session.branch ?? '' } });
  if (!r.ok) return fail(new Error(String(r.status)));
  const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; a.click();
}

function Range({ value, onChange }: { value: { from: string; to: string }; onChange: (v: { from: string; to: string }) => void }) {
  const { t } = useApp();
  const presets: [Key, () => { from: string; to: string }][] = [
    ['r_7', () => ({ from: daysAgo(6), to: iso(new Date()) })], ['r_30', () => ({ from: daysAgo(29), to: iso(new Date()) })],
    ['r_90', () => ({ from: daysAgo(89), to: iso(new Date()) })], ['r_month', () => ({ from: `${iso(new Date()).slice(0, 7)}-01`, to: iso(new Date()) })],
  ];
  const active = presets.find(([, f]) => { const r = f(); return r.from === value.from && r.to === value.to; })?.[0];
  return (
    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      {presets.map(([k, f]) => <button key={k} className={`btn btn-sm ${active === k ? 'btn-ink' : 'btn-outline'}`} onClick={() => onChange(f())}>{t(k)}</button>)}
      <input className="input" type="date" value={value.from} max={value.to} onChange={(e) => onChange({ ...value, from: e.target.value })} aria-label={t('from')} />
      <input className="input" type="date" value={value.to} min={value.from} onChange={(e) => onChange({ ...value, to: e.target.value })} aria-label={t('to')} />
    </div>
  );
}

export function InsightsPage() {
  const { t, can, me } = useApp();
  const [params, setParams] = useSearchParams();
  const owner = me!.user.is_owner;
  const tabs = (['kpi', 'branches', 'forecast'] as const).filter((x) => (x === 'kpi' ? can('BI-KPI') : x === 'branches' ? can('BI-GROUP') : can('BI-FCST') && owner));
  const tab = tabs.find((x) => x === params.get('tab')) ?? tabs[0];
  const label = { kpi: 'in_kpi', branches: 'in_branches', forecast: 'in_forecast' } as const;
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('insights')}</h1><p className="muted small">{t('in_lead')}</p></div></header>
      <nav className="tabs" role="tablist">
        {tabs.map((x) => <button key={x} role="tab" aria-selected={tab === x} className={tab === x ? 'on' : ''} onClick={() => setParams({ tab: x }, { replace: true })}>{t(label[x])}</button>)}
      </nav>
      {tab === 'kpi' && <KpiTab />}
      {tab === 'branches' && <BranchesTab />}
      {tab === 'forecast' && <ForecastTab />}
    </>
  );
}

// ───────────────────────────── KPIs

function Delta({ k, v }: { k: KpiKey; v: number | null }) {
  const { t } = useApp();
  if (v === null) return <span className="muted">{t('k_noPrev')}</span>;
  const good = LOWER_BETTER.includes(k) ? v <= 0 : v >= 0;
  return (
    <span><span className={good ? 'ok-t' : 'danger-t'} style={{ fontWeight: 600 }}>{v > 0 ? '▲' : v < 0 ? '▼' : '•'} <span dir="ltr">{Math.abs(v)}%</span></span>{' '}
      <span className="muted">{t('k_vsPrev')}</span></span>
  );
}

function KpiTab() {
  const { t, fail, can, me, pick, money, locale } = useApp();
  const fmt = useFmtKpi();
  const [range, setRange] = useState({ from: daysAgo(29), to: iso(new Date()) });
  const [branch, setBranch] = useState('current');
  const [dentist, setDentist] = useState('');
  const [proc, setProc] = useState('');
  const [dentists, setDentists] = useState<{ id: string; name: string }[]>([]);
  const [procs, setProcs] = useState<{ id: string; name_ar: string; name_en: string }[]>([]);
  const [r, setR] = useState<KpiResp | null>(null);
  const wide = me!.user.is_owner || can('BI-GROUP');
  useEffect(() => {
    api<{ id: string; name: string }[]>('/clinic/schedule/dentists').then(setDentists).catch(() => undefined);
    api<{ id: string; name_ar: string; name_en: string }[]>('/clinic/procedures').then(setProcs).catch(() => undefined);
  }, []);
  useEffect(() => {
    const q = new URLSearchParams({ from: range.from, to: range.to, branch_id: branch });
    if (dentist) q.set('dentist_id', dentist);
    if (proc) q.set('procedure_id', proc);
    api<KpiResp>(`/clinic/kpi?${q}`).then(setR).catch(fail);
  }, [range.from, range.to, branch, dentist, proc]);
  const max = r ? Math.max(1, ...r.series.points.map((p) => Math.max(p.production, p.collections ?? 0))) : 1;

  return (
    <div className="stack">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <Range value={range} onChange={setRange} />
        <div className="grow" />
        {wide && me!.branches.length > 1 && (
          <select className="input" style={{ width: 'auto' }} value={branch} onChange={(e) => setBranch(e.target.value)} aria-label={t('branch')}>
            <option value="current">{me!.branch.name}</option>
            <option value="all">{t('allBranches')}</option>
            {me!.branches.filter((b) => b.id !== me!.branch.id).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
        {r?.scope !== 'own' && (
          <select className="input" style={{ width: 'auto' }} value={dentist} onChange={(e) => setDentist(e.target.value)} aria-label={t('dentist')}>
            <option value="">{t('anyDentist')}</option>
            {dentists.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        )}
        <select className="input" style={{ width: 'auto', maxWidth: 220 }} value={proc} onChange={(e) => setProc(e.target.value)} aria-label={t('procedure')}>
          <option value="">{t('anyProcedure')}</option>
          {procs.map((p) => <option key={p.id} value={p.id}>{pick(p)}</option>)}
        </select>
      </div>
      {r?.scope === 'own' && <p className="muted small" style={{ margin: 0 }}>{t('k_own')}</p>}
      {r && (
        <>
          <div className="grid">
            {KPIS.map((k) => (
              <div key={k} className="card c3 kc">
                <h3 className="card-t">{t(`k_${k}` as Key)}</h3>
                <div className="fig num" style={{ fontSize: 30, lineHeight: '38px' }}>{fmt(k, r.current[k])}</div>
                <div className="small"><Delta k={k} v={r.change[k]} /></div>
                <div className="muted small">{fmtDate(r.previous_period.from, locale)} – {fmtDate(r.previous_period.to, locale)}: <span className="num">{fmt(k, r.previous[k])}</span></div>
              </div>
            ))}
          </div>
          <section className="card stack">
            <div className="row"><h2 className="card-t grow">{t('k_trend')}</h2>
              <div className="legend"><span><i style={{ background: 'var(--primary)' }} />{t('k_production')}</span>{r.series.points.some((p) => p.collections !== null) && <span><i style={{ background: 'var(--brand-strong)', opacity: 0.35 }} />{t('k_collections')}</span>}</div>
            </div>
            {!r.series.points.length ? <p className="muted" style={{ margin: 0 }}>{t('k_noData')}</p> : (
              <>
                <div className="bars tall" role="img" aria-label={t('k_trend')}>
                  {r.series.points.map((p) => (
                    <span key={p.bucket} className="g" title={`${fmtDate(p.bucket, locale)} · ${money(p.production)}${p.collections !== null ? ` · ${money(p.collections)}` : ''}`}>
                      <i className="on" style={{ height: `${Math.max(2, (p.production / max) * 100)}%` }} />
                      {p.collections !== null && <i className="alt" style={{ height: `${Math.max(2, (p.collections / max) * 100)}%` }} />}
                    </span>
                  ))}
                </div>
                <div className="row muted small" style={{ justifyContent: 'space-between' }}>
                  <span>{fmtDate(r.series.points[0].bucket, locale)}</span><span>{fmtDate(r.series.points[r.series.points.length - 1].bucket, locale)}</span>
                </div>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

// ───────────────────────────── branches, export and API keys

interface ApiKey { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null; revoked_at: string | null; created_by: string }

function BranchesTab() {
  const { t, fail, toast, me, locale, readOnly } = useApp();
  const fmt = useFmtKpi();
  const owner = me!.user.is_owner;
  const [range, setRange] = useState({ from: daysAgo(29), to: iso(new Date()) });
  const [rows, setRows] = useState<{ branches: BranchRow[]; total: { current: Kpis; change: Record<KpiKey, number | null> } } | null>(null);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  useEffect(() => { api(`/clinic/kpi/branches?from=${range.from}&to=${range.to}`).then(setRows).catch(fail); }, [range.from, range.to]);
  const loadKeys = () => owner && api<ApiKey[]>('/clinic/api-keys').then(setKeys).catch(fail);
  useEffect(() => { loadKeys(); }, []);
  const cols: KpiKey[] = ['production', 'collections', 'new_patients', 'case_acceptance', 'chair_utilisation', 'no_show_rate'];
  const cell = (k: KpiKey, v: number | null, ch: number | null) => (
    <td key={k} className="num">{fmt(k, v)}{ch !== null && <div className={`small ${(LOWER_BETTER.includes(k) ? ch <= 0 : ch >= 0) ? 'ok-t' : 'danger-t'}`} dir="ltr">{ch > 0 ? '+' : ''}{ch}%</div>}</td>
  );

  return (
    <div className="stack">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Range value={range} onChange={setRange} />
        <div className="grow" />
        <button className="btn btn-outline" onClick={() => download(`/kpi/export?from=${range.from}&to=${range.to}`, `kpi-${range.from}-${range.to}.csv`, fail)}><Icon name="download" size="sm" />{t('k_export')}</button>
      </div>
      <section className="card">
        <table className="tbl">
          <thead><tr><th>{t('k_rank')}</th><th>{t('branch')}</th>{cols.map((k) => <th key={k} className="num">{t(`k_${k}` as Key)}</th>)}</tr></thead>
          <tbody>
            {rows?.branches.map((b) => (
              <tr key={b.branch_id}><td><span className={`chip ${b.rank === 1 ? 'chip-mint' : ''}`}>#{b.rank}</span></td><td style={{ fontWeight: 600 }}>{b.branch}</td>{cols.map((k) => cell(k, b.current[k], b.change[k]))}</tr>
            ))}
            {rows && (
              <tr style={{ background: 'var(--surface-100)' }}><td /><td style={{ fontWeight: 700 }}>{t('k_total')}</td>{cols.map((k) => cell(k, rows.total.current[k], rows.total.change[k]))}</tr>
            )}
          </tbody>
        </table>
      </section>
      {owner && (
        <div className="grid">
          <section className="card stack c6">
            <h2 className="card-t">{t('k_datasets')}</h2>
            <p className="muted small" style={{ margin: 0 }}>{t('k_datasetsLead')}</p>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {(['charges', 'receipts', 'appointments', 'plans', 'patients'] as const).map((d) => (
                <button key={d} className="btn btn-outline btn-sm" onClick={() => download(`/export/${d}?from=${range.from}&to=${range.to}`, `${d}-${range.from}-${range.to}.csv`, fail)}>
                  <Icon name="download" size="sm" />{t(`ds_${d}` as Key)}
                </button>
              ))}
            </div>
          </section>
          <section className="card stack c6">
            <div className="row"><h2 className="card-t grow">{t('apiKeys')}</h2>
              {!readOnly && <button className="btn btn-outline btn-sm" onClick={() => { setNaming(true); setName(''); }}><Icon name="plus" size="sm" />{t('apiKey_new')}</button>}</div>
            <p className="muted small" style={{ margin: 0 }}>{t('apiKeys_lead')}</p>
            {!keys.length ? <p className="muted small" style={{ margin: 0 }}>{t('apiKey_none')}</p> : (
              <div className="rows small">{keys.map((k) => (
                <div key={k.id}>
                  <div className="grow"><b>{k.name}</b> <span className="muted ltr">{k.prefix}…</span>
                    <div className="muted">{t('apiKey_used')}: {k.last_used_at ? fmtDate(k.last_used_at, locale) : t('apiKey_never')}</div></div>
                  {k.revoked_at ? <span className="chip">{t('apiKey_revoked')}</span> : !readOnly && (
                    <button className="btn btn-outline btn-sm" onClick={async () => { try { await api(`/clinic/api-keys/${k.id}`, { method: 'DELETE' }); loadKeys(); } catch (e) { fail(e); } }}>{t('apiKey_revoke')}</button>
                  )}
                </div>
              ))}</div>
            )}
          </section>
        </div>
      )}
      {naming && (
        <Dialog title={t('apiKey_new')} onClose={() => { setNaming(false); setNewKey(null); }}>
          {newKey ? (
            <div className="stack">
              <p className="small" style={{ margin: 0 }}>{t('apiKey_once')}</p>
              <code className="input ltr" style={{ wordBreak: 'break-all', userSelect: 'all' }}>{newKey}</code>
              <div className="row end">
                <button className="btn btn-outline" onClick={() => { void navigator.clipboard?.writeText(newKey); toast(t('copied')); }}>{t('copy')}</button>
                <button className="btn btn-ink" onClick={() => { setNaming(false); setNewKey(null); }}>{t('close')}</button>
              </div>
            </div>
          ) : (
            <form className="stack" onSubmit={async (e) => {
              e.preventDefault();
              try { const r = await api<{ key: string }>('/clinic/api-keys', { method: 'POST', body: { name } }); setNewKey(r.key); loadKeys(); } catch (err) { fail(err); }
            }}>
              <label className="lbl">{t('name')}<input className="input" required minLength={2} value={name} onChange={(e) => setName(e.target.value)} placeholder="Power BI" /></label>
              <div className="row end"><button type="button" className="btn btn-outline" onClick={() => setNaming(false)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
            </form>
          )}
        </Dialog>
      )}
    </div>
  );
}

// ───────────────────────────── forecast

interface Params { add_chairs?: number; add_dentists?: number; price_change_pct?: number; extra_cost_month?: number; dentist_cost_month?: number; chair_cost_month?: number }
interface Week { week: number; starts: string; in: Record<string, number>; out: Record<string, number>; total_in: number; total_out: number; net: number; balance: number }
interface Result { id: string | null; name: string; params: Params; weeks: Week[]; totals: { in: number; out: number; net: number }; lowest: { week: number; starts: string; balance: number } | null }
interface Fc { start: string; run_rate: number; capacity: { chairs: number; dentists: number }; results: Result[]; scenarios?: { id: string; name: string; params: Params }[] }
interface Cost { id: string; label: string; amount: number; every: 'week' | 'month'; branch: string | null }

function NetBars({ weeks }: { weeks: Week[] }) {
  const { money, locale, t } = useApp();
  const max = Math.max(1, ...weeks.map((w) => Math.abs(w.net)));
  return (
    <div>
      <div className="bars tall split" role="img" aria-label={t('fc_net')}>
        {weeks.map((w) => (
          <span key={w.week} className="g" title={`${t('fc_weekOf')} ${fmtDate(w.starts, locale)} · ${t('fc_in')} ${money(w.total_in)} · ${t('fc_out')} ${money(w.total_out)} · ${t('fc_net')} ${money(w.net)}`}>
            <i className={w.net >= 0 ? 'on' : 'neg'} style={{ height: `${Math.max(2, (Math.abs(w.net) / max) * 100)}%` }} />
          </span>
        ))}
      </div>
      <div className="row muted small" style={{ justifyContent: 'space-between' }}><span>{fmtDate(weeks[0]?.starts, locale)}</span><span>{fmtDate(weeks[weeks.length - 1]?.starts, locale)}</span></div>
    </div>
  );
}

function ForecastTab() {
  const { t, fail, toast, money, locale, readOnly } = useApp();
  const [fc, setFc] = useState<Fc | null>(null);
  const [compare, setCompare] = useState<string[]>([]);
  const [costs, setCosts] = useState<Cost[]>([]);
  const [p, setP] = useState<Record<keyof Params, string>>({ add_chairs: '', add_dentists: '1', price_change_pct: '', extra_cost_month: '', dentist_cost_month: '', chair_cost_month: '' });
  const [preview, setPreview] = useState<Result | null>(null);
  const [sname, setSname] = useState('');
  const [costOpen, setCostOpen] = useState(false);
  const load = () => api<Fc>(`/clinic/forecast${compare.length ? `?compare=${compare.join(',')}` : ''}`).then(setFc).catch(fail);
  const loadCosts = () => api<Cost[]>('/clinic/recurring-costs').then(setCosts).catch(fail);
  useEffect(() => { load(); }, [compare.join(',')]);
  useEffect(() => { loadCosts(); }, []);
  const params = useMemo(() => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== '' && !Number.isNaN(Number(v))).map(([k, v]) => [k, Number(v)])) as Params, [p]);
  const base = fc?.results[0];
  const all = [...(fc?.results ?? []), ...(preview ? [preview] : [])];
  const inKeys = ['appointments', 'plans', 'ortho', 'insurance', 'run_rate'];
  const sumBy = (r: Result, side: 'in' | 'out', k: string) => r.weeks.reduce((s, w) => s + (w[side][k] ?? 0), 0);

  return (
    <div className="stack">
      {base && (
        <div className="grid">
          <div className="card c3 kc"><h3 className="card-t">{t('fc_in')}</h3><div className="fig num" style={{ fontSize: 28 }}>{money(base.totals.in)}</div><div className="muted small">{t('fc_weeks')}</div></div>
          <div className="card c3 kc"><h3 className="card-t">{t('fc_out')}</h3><div className="fig num" style={{ fontSize: 28 }}>{money(base.totals.out)}</div><div className="muted small">{t('fc_weeks')}</div></div>
          <div className="card c3 kc"><h3 className="card-t">{t('fc_net')}</h3><div className={`fig num ${base.totals.net < 0 ? 'danger-t' : ''}`} style={{ fontSize: 28 }}>{money(base.totals.net)}</div><div className="muted small">{t('fc_runrate')}: <span className="num">{money(fc!.run_rate)}</span></div></div>
          <div className="card c3 kc"><h3 className="card-t">{t('fc_lowest')}</h3><div className={`fig num ${(base.lowest?.balance ?? 0) < 0 ? 'danger-t' : ''}`} style={{ fontSize: 28 }}>{money(base.lowest?.balance ?? 0)}</div><div className="muted small">{base.lowest && <>{t('fc_weekOf')} {fmtDate(base.lowest.starts, locale)}</>}</div></div>
        </div>
      )}
      <div className="grid">
        <section className="card stack c8">
          <h2 className="card-t">{t('fc_net')} · {t('fc_baseline')}</h2>
          {base && <NetBars weeks={base.weeks} />}
          <table className="tbl small">
            <thead><tr><th>{t('fc_in')}</th>{all.map((r, i) => <th key={i} className="num">{r.name === 'baseline' ? t('fc_baseline') : r.name === 'preview' ? t('fc_preview') : r.name}</th>)}</tr></thead>
            <tbody>
              {inKeys.map((k) => <tr key={k}><td>{t(`src_${k}` as Key)}</td>{all.map((r, i) => <td key={i} className="num">{money(sumBy(r, 'in', k))}</td>)}</tr>)}
              {['recurring', 'lab', 'scenario'].map((k) => <tr key={k}><td className="muted">− {t(`out_${k}` as Key)}</td>{all.map((r, i) => <td key={i} className="num muted">{money(sumBy(r, 'out', k))}</td>)}</tr>)}
              <tr style={{ fontWeight: 700 }}><td>{t('fc_net')}</td>{all.map((r, i) => <td key={i} className={`num ${r.totals.net < 0 ? 'danger-t' : ''}`}>{money(r.totals.net)}</td>)}</tr>
              <tr><td className="muted">{t('fc_lowest')}</td>{all.map((r, i) => <td key={i} className="num muted">{money(r.lowest?.balance ?? 0)}</td>)}</tr>
            </tbody>
          </table>
          <p className="muted small" style={{ margin: 0 }}>{t('fc_note')}</p>
        </section>
        <div className="stack c4">
          <section className="card stack">
            <h2 className="card-t">{t('fc_scenarios')}</h2>
            {fc?.scenarios?.map((s) => (
              <label key={s.id} className="row small" style={{ gap: 8 }}>
                <input type="checkbox" checked={compare.includes(s.id)} onChange={(e) => setCompare(e.target.checked ? [...compare, s.id] : compare.filter((x) => x !== s.id))} />
                <span className="grow">{s.name}</span>
                {!readOnly && <button className="btn btn-outline btn-sm" aria-label={t('remove')} onClick={async (e) => { e.preventDefault(); try { await api(`/clinic/forecast/scenarios/${s.id}`, { method: 'DELETE' }); setCompare(compare.filter((x) => x !== s.id)); load(); } catch (err) { fail(err); } }}>×</button>}
              </label>
            ))}
            <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
              <b className="small">{t('fc_new')}</b>
              <div className="row">
                <label className="lbl grow">{t('fc_addDentists')}<input className="input num" type="number" min={0} value={p.add_dentists} onChange={(e) => setP({ ...p, add_dentists: e.target.value })} /></label>
                <label className="lbl grow">{t('fc_addChairs')}<input className="input num" type="number" min={0} value={p.add_chairs} onChange={(e) => setP({ ...p, add_chairs: e.target.value })} /></label>
              </div>
              <div className="row">
                <label className="lbl grow">{t('fc_dentistCost')}<input className="input num" type="number" min={0} value={p.dentist_cost_month} onChange={(e) => setP({ ...p, dentist_cost_month: e.target.value })} /></label>
                <label className="lbl grow">{t('fc_chairCost')}<input className="input num" type="number" min={0} value={p.chair_cost_month} onChange={(e) => setP({ ...p, chair_cost_month: e.target.value })} /></label>
              </div>
              <div className="row">
                <label className="lbl grow">{t('fc_price')}<input className="input num" type="number" min={-50} max={100} value={p.price_change_pct} onChange={(e) => setP({ ...p, price_change_pct: e.target.value })} /></label>
                <label className="lbl grow">{t('fc_extraCost')}<input className="input num" type="number" min={0} value={p.extra_cost_month} onChange={(e) => setP({ ...p, extra_cost_month: e.target.value })} /></label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn btn-outline btn-sm" onClick={async () => { try { const r = await api<Fc>('/clinic/forecast/preview', { method: 'POST', body: { params } }); setPreview(r.results[1]); } catch (e) { fail(e); } }}>{t('fc_try')}</button>
                <input className="input grow" placeholder={t('name')} value={sname} onChange={(e) => setSname(e.target.value)} style={{ minWidth: 0 }} />
                <button className="btn btn-ink btn-sm" disabled={readOnly || sname.trim().length < 2} onClick={async () => {
                  try { const s = await api<{ id: string }>('/clinic/forecast/scenarios', { method: 'POST', body: { name: sname.trim(), params } }); setSname(''); setPreview(null); setCompare([...compare, s.id]); toast(t('saved')); } catch (e) { fail(e); }
                }}>{t('fc_save')}</button>
              </div>
            </div>
          </section>
          <section className="card stack">
            <div className="row"><h2 className="card-t grow">{t('fc_costs')}</h2>{!readOnly && <button className="btn btn-outline btn-sm" onClick={() => setCostOpen(true)}><Icon name="plus" size="sm" />{t('fc_costNew')}</button>}</div>
            {!costs.length ? <p className="muted small" style={{ margin: 0 }}>{t('fc_noCosts')}</p> : (
              <div className="rows small">{costs.map((c) => (
                <div key={c.id}><span className="grow">{c.label} <span className="muted">· {c.branch ?? t('fc_wholeClinic')}</span></span>
                  <span className="num">{money(c.amount)} / {t(`fc_every_${c.every}` as Key)}</span>
                  {!readOnly && <button className="btn btn-outline btn-sm" aria-label={t('remove')} onClick={async () => { try { await api(`/clinic/recurring-costs/${c.id}`, { method: 'DELETE' }); loadCosts(); load(); } catch (e) { fail(e); } }}>×</button>}
                </div>
              ))}</div>
            )}
          </section>
        </div>
      </div>
      {costOpen && <CostDialog onClose={() => setCostOpen(false)} onSaved={() => { setCostOpen(false); loadCosts(); load(); }} />}
    </div>
  );
}

function CostDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t, fail, me } = useApp();
  const [x, setX] = useState({ label: '', amount: '', every: 'month', branch_id: '' });
  return (
    <Dialog title={t('fc_costNew')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try { await api('/clinic/recurring-costs', { method: 'POST', body: { label: x.label, amount: Number(x.amount), every: x.every, branch_id: x.branch_id || null } }); onSaved(); } catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('fc_label')}<input className="input" required minLength={2} value={x.label} onChange={(e) => setX({ ...x, label: e.target.value })} /></label>
        <div className="row">
          <label className="lbl grow">{t('amount')}<input className="input num" type="number" min={1} required value={x.amount} onChange={(e) => setX({ ...x, amount: e.target.value })} /></label>
          <label className="lbl grow">{t('fc_every')}<select className="input" value={x.every} onChange={(e) => setX({ ...x, every: e.target.value })}>
            <option value="month">{t('fc_every_month')}</option><option value="week">{t('fc_every_week')}</option></select></label>
        </div>
        {me!.branches.length > 1 && (
          <label className="lbl">{t('branch')}<select className="input" value={x.branch_id} onChange={(e) => setX({ ...x, branch_id: e.target.value })}>
            <option value="">{t('fc_wholeClinic')}</option>{me!.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
        )}
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}
