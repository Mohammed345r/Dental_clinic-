/**
 * Finance (FRD 11.8, 12.5, 12.6): dentist commission schemes and monthly statements with the payroll export
 * (OPS-COMM), the true cost and margin of each procedure (OPS-COST), and ortho revenue recognised over the
 * treatment (RCM-ORTHO). A dentist who is not the owner sees only their own statement.
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, session } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { Stat } from '../ui';

const thisMonth = () => new Date().toISOString().slice(0, 7);
const TABS = ['commission', 'margin', 'ortho'] as const;

export function FinancePage() {
  const { t, can, me } = useApp();
  const [params, setParams] = useSearchParams();
  const owner = me!.user.is_owner;
  const tabs = TABS.filter((x) => (x === 'commission' ? can('OPS-COMM') : x === 'margin' ? can('OPS-COST') && owner : can('RCM-ORTHO') && owner));
  const tab = tabs.find((x) => x === params.get('tab')) ?? tabs[0];
  const label: Record<(typeof TABS)[number], Key> = { commission: 'fin_commission', margin: 'fin_margin', ortho: 'fin_ortho' };
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('finance')}</h1><p className="muted small">{t('fin_lead')}</p></div></header>
      <nav className="tabs" role="tablist">
        {tabs.map((x) => <button key={x} role="tab" aria-selected={tab === x} className={tab === x ? 'on' : ''} onClick={() => setParams({ tab: x }, { replace: true })}>{t(label[x])}</button>)}
      </nav>
      {tab === 'commission' && <Commission />}
      {tab === 'margin' && <Margin />}
      {tab === 'ortho' && <OrthoReport />}
    </>
  );
}

// ───────────────────────────── commission

interface SchemeRow { dentist_id: string; name: string; basis: string | null; pct: number | null; salary: number | null; per_procedure: Record<string, number> | null; deduct_lab: boolean | null }
interface Line { kind: string; date: string; patient: string | null; ref: string | null; description: string; code: string | null; name_ar?: string | null; name_en?: string | null; tooth?: number | null; fee: number; collected: number | null; lab: number; base: number; share: number }
interface Statement {
  dentist_id: string; name: string; month: string; scheme: { basis: string; pct: number } | null; lines: Line[];
  totals: { procedures: number; production: number; collected: number | null; lab: number; base: number; salary: number; share: number };
  closed: { at: string; by: string } | null;
}

function Commission() {
  const { t, money, fail, toast, readOnly, me, locale, pick } = useApp();
  const owner = me!.user.is_owner;
  const [schemes, setSchemes] = useState<SchemeRow[]>([]);
  const [dentist, setDentist] = useState(me!.user.id);
  const [month, setMonth] = useState(thisMonth());
  const [st, setSt] = useState<Statement | null>(null);
  const [editing, setEditing] = useState<SchemeRow | null>(null);
  const loadSchemes = () => owner && api<SchemeRow[]>('/clinic/commission/schemes').then((s) => { setSchemes(s); if (!s.some((x) => x.dentist_id === dentist) && s[0]) setDentist(s[0].dentist_id); }).catch(fail);
  const load = () => api<Statement>(`/clinic/commission/statement?month=${month}${owner ? `&dentist_id=${dentist}` : ''}`).then(setSt).catch(fail);
  useEffect(() => { loadSchemes(); }, []);
  useEffect(() => { load(); }, [dentist, month]);
  const exportCsv = async () => {
    const r = await fetch(`/v1/clinic/commission/export?month=${month}`, { headers: { authorization: `Bearer ${session.token}`, 'x-branch-id': session.branch ?? '' } });
    if (!r.ok) return fail(new Error(String(r.status)));
    const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = `commission-${month}.csv`; a.click();
  };
  const basisLabel = (s: { basis: string | null; pct: number | null; salary: number | null }) =>
    !s.basis ? t('cm_noScheme') : `${t(`cb_${s.basis}` as Key)}${s.basis !== 'per_procedure' ? ` ${s.pct}%` : ''}${s.basis === 'salary_plus' ? ` + ${money(s.salary ?? 0)}` : ''}`;

  return (
    <div className="grid">
      {owner && (
        <section className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
          <h2 className="card-t">{t('cm_schemes')}</h2>
          <div className="rows small">{schemes.map((s) => (
            <div key={s.dentist_id} className={dentist === s.dentist_id ? 'on' : ''}>
              <button className="link grow" style={{ all: 'unset', cursor: 'pointer', flex: 1, fontWeight: dentist === s.dentist_id ? 600 : 400 }} onClick={() => setDentist(s.dentist_id)}>
                {s.name}<span className="muted" style={{ display: 'block' }}>{basisLabel(s)}</span></button>
              {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => setEditing(s)}>{t('edit')}</button>}
            </div>
          ))}</div>
        </section>
      )}
      <section className="card stack" style={{ gridColumn: owner ? 'span 8' : 'span 12' }}>
        <div className="row">
          <h2 className="card-t grow">{t('cm_statement')}{st && ` · ${st.name}`}</h2>
          <input className="input" style={{ width: 170 }} type="month" aria-label={t('cm_month')} value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          {owner && <button className="btn btn-outline" onClick={exportCsv}><Icon name="download" size="sm" />{t('cm_export')}</button>}
        </div>
        {st && <>
          <div className="row small">
            {st.scheme ? <span className="chip">{basisLabel({ basis: st.scheme.basis, pct: st.scheme.pct, salary: st.totals.salary })}</span> : <span className="chip chip-warning">{t('cm_noScheme')}</span>}
            {st.closed && <span className="chip chip-mint">{t('cm_closed')} · {fmtDate(st.closed.at, locale)} · {st.closed.by}</span>}
          </div>
          <div className="kv">
            <Stat label={t('cm_production')} value={money(st.totals.production)} />
            {st.totals.collected !== null ? <Stat label={t('cm_collected')} value={money(st.totals.collected)} /> : <Stat label={t('cm_lab')} value={money(st.totals.lab)} />}
            <Stat label={t('cm_base')} value={money(st.totals.base)} />
            <Stat label={t('cm_share')} value={money(st.totals.share)} tone="success" />
          </div>
          {st.lines.length === 0 ? <div className="empty">{t('cm_empty')}</div> : (
            <table className="tbl">
              <thead><tr><th>{t('date')}</th><th>{t('patient')}</th><th>{t('procedure')}</th><th className="end">{t('mg_fee')}</th>{st.totals.collected !== null && <th className="end">{t('cm_collected')}</th>}<th className="end">{t('cm_lab')}</th><th className="end">{t('cm_share')}</th></tr></thead>
              <tbody>{st.lines.map((l, i) => (
                <tr key={i}>
                  <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{l.kind === 'salary' || l.kind === 'ortho' ? '' : fmtDate(l.date, locale)}</td>
                  <td className="small">{l.patient ?? '—'}{l.ref && <span className="muted num"> · {l.ref}</span>}</td>
                  <td className="small">{l.kind !== 'procedure' && <span className="chip" style={{ marginInlineEnd: 6 }}>{t(`ck_${l.kind}` as Key)}</span>}{l.kind === 'salary' ? '' : l.name_ar ? `${pick({ name_ar: l.name_ar, name_en: l.name_en ?? l.description })}${l.tooth ? ` #${l.tooth}` : ''}` : l.description}</td>
                  <td className="end num">{l.fee ? money(l.fee) : '—'}</td>
                  {st.totals.collected !== null && <td className="end num">{l.collected === null ? '—' : money(l.collected)}</td>}
                  <td className="end num">{l.lab ? money(l.lab) : '—'}</td>
                  <td className="end num"><b>{money(l.share)}</b></td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {owner && !readOnly && !st.closed && month < thisMonth() && (
            <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} onClick={async () => {
              try { await api('/clinic/commission/statements/close', { method: 'POST', body: { dentist_id: dentist, month } }); toast(t('saved')); load(); } catch (e) { fail(e); }
            }}>{t('cm_close')}</button>
          )}
        </>}
      </section>
      {editing && <SchemeDialog s={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); loadSchemes(); load(); }} />}
    </div>
  );
}

function SchemeDialog({ s, onClose, onSaved }: { s: SchemeRow; onClose: () => void; onSaved: () => void }) {
  const { t, fail, toast } = useApp();
  const [basis, setBasis] = useState(s.basis ?? 'production');
  const [pct, setPct] = useState(String(s.pct ?? 30));
  const [salary, setSalary] = useState(String(s.salary ?? 0));
  const [deduct, setDeduct] = useState(s.deduct_lab ?? true);
  const [per, setPer] = useState<[string, string][]>(Object.entries(s.per_procedure ?? {}).filter(([k]) => k !== 'default').map(([k, v]) => [k, String(v)]));
  const [perDefault, setPerDefault] = useState(String(s.per_procedure?.default ?? ''));
  return (
    <Dialog title={`${t('cm_edit')} · ${s.name}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        const per_procedure = Object.fromEntries([...per.filter(([k, v]) => k.trim() && v !== '').map(([k, v]) => [k.trim().toUpperCase(), Number(v)]), ...(perDefault !== '' ? [['default', Number(perDefault)]] : [])]);
        try { await api(`/clinic/commission/schemes/${s.dentist_id}`, { method: 'PUT', body: { basis, pct: Number(pct) || 0, salary: Number(salary) || 0, per_procedure, deduct_lab: deduct } }); toast(t('saved')); onSaved(); }
        catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('cm_basis')}<select className="input" value={basis} onChange={(e) => setBasis(e.target.value)}>
          {['production', 'collection', 'per_procedure', 'salary_plus'].map((b) => <option key={b} value={b}>{t(`cb_${b}` as Key)}</option>)}</select></label>
        {basis !== 'per_procedure' && <div className="row">
          <label className="lbl grow">{t('cm_pct')}<input className="input num" type="number" min={0} max={100} step="0.5" value={pct} onChange={(e) => setPct(e.target.value)} /></label>
          {basis === 'salary_plus' && <label className="lbl grow">{t('cm_salary')}<input className="input num" type="number" min={0} value={salary} onChange={(e) => setSalary(e.target.value)} /></label>}
        </div>}
        {basis !== 'per_procedure' && <label className="row small"><input type="checkbox" checked={deduct} onChange={(e) => setDeduct(e.target.checked)} />{t('cm_deductLab')}</label>}
        {basis === 'per_procedure' && <>
          <h3 className="caption muted">{t('cm_perProc')}</h3>
          {per.map(([k, v], i) => (
            <div key={i} className="row">
              <input className="input ltr" style={{ width: 160 }} placeholder="CRN-ZR" aria-label="code" value={k} onChange={(e) => setPer(per.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))} />
              <input className="input num grow" type="number" min={0} aria-label={t('amount')} value={v} onChange={(e) => setPer(per.map((x, j) => (j === i ? [x[0], e.target.value] : x)))} />
              <button type="button" className="btn btn-sm btn-outline" aria-label={t('cl_remove')} onClick={() => setPer(per.filter((_, j) => j !== i))}>×</button>
            </div>
          ))}
          <button type="button" className="btn btn-sm btn-outline" style={{ alignSelf: 'flex-start' }} onClick={() => setPer([...per, ['', '']])}><Icon name="plus" size="sm" />{t('cm_perProc')}</button>
          <label className="lbl">{t('cm_perDefault')}<input className="input num" type="number" min={0} value={perDefault} onChange={(e) => setPerDefault(e.target.value)} /></label>
        </>}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── cost and margin

interface MarginRow { key: string; label: string; name_ar?: string | null; name_en?: string | null; count: number; fee: number; materials: number; lab: number; dentist: number; chair: number; cost: number; margin: number; margin_pct: number }

function Margin() {
  const { t, money, pick, fail, toast, readOnly } = useApp();
  const first = `${thisMonth()}-01`;
  const [by, setBy] = useState<'procedure' | 'dentist' | 'branch'>('procedure');
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [r, setR] = useState<{ chair_hour: number; rows: MarginRow[]; total: MarginRow | null } | null>(null);
  const [chair, setChair] = useState('');
  const load = () => api<NonNullable<typeof r>>(`/clinic/reports/margin?by=${by}&from=${from}&to=${to}`).then((x) => { setR(x); setChair(String(x.chair_hour || '')); }).catch(fail);
  useEffect(() => { load(); }, [by, from, to]);
  const cells = (x: MarginRow) => <>
    <td className="end num">{x.count}</td><td className="end num">{money(x.fee)}</td><td className="end num">{money(x.materials)}</td><td className="end num">{money(x.lab)}</td>
    <td className="end num">{money(x.dentist)}</td><td className="end num">{money(x.chair)}</td>
    <td className="end num"><b style={{ color: x.margin < 0 ? 'var(--danger)' : undefined }}>{money(x.margin)}</b><span className="muted small" style={{ display: 'block' }} dir="ltr">{x.margin_pct}%</span></td>
  </>;
  return (
    <div className="stack">
      <section className="card row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label className="lbl" style={{ width: 200 }}>{t('mg_chairHour')}<input className="input num" type="number" min={0} disabled={readOnly} value={chair} onChange={(e) => setChair(e.target.value)} /></label>
        <button className="btn btn-outline" disabled={readOnly} onClick={async () => { try { await api('/clinic/settings/costing', { method: 'PUT', body: { chair_hour: Number(chair) || 0 } }); toast(t('saved')); load(); } catch (e) { fail(e); } }}>{t('save')}</button>
        <span className="muted small grow">{t('mg_chairHint')}</span>
      </section>
      <section className="card stack">
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {(['procedure', 'dentist', 'branch'] as const).map((b) => <button key={b} className={`btn btn-sm ${by === b ? 'btn-ink' : 'btn-outline'}`} onClick={() => setBy(b)}>{t(`mg_by_${b}`)}</button>)}
          <span className="grow" />
          <label className="row small">{t('mg_from')}<input className="input input-sm" type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
          <label className="row small">{t('mg_to')}<input className="input input-sm" type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
        </div>
        {r && (r.rows.length === 0 ? <div className="empty">{t('nothingYet')}</div> : (
          <table className="tbl">
            <thead><tr><th /><th className="end">{t('mg_count')}</th><th className="end">{t('mg_fee')}</th><th className="end">{t('mg_materials')}</th><th className="end">{t('mg_lab')}</th><th className="end">{t('mg_dentist')}</th><th className="end">{t('mg_chair')}</th><th className="end">{t('mg_margin')}</th></tr></thead>
            <tbody>
              {r.rows.map((x) => <tr key={x.key}><td>{x.name_ar ? pick({ name_ar: x.name_ar, name_en: x.name_en ?? x.label }) : x.label}</td>{cells(x)}</tr>)}
              {r.total && <tr style={{ fontWeight: 600 }}><td>{t('mg_total')}</td>{cells(r.total)}</tr>}
            </tbody>
          </table>
        ))}
      </section>
    </div>
  );
}

// ───────────────────────────── ortho revenue

function OrthoReport() {
  const { t, money, fail } = useApp();
  const [month, setMonth] = useState(thisMonth());
  const [r, setR] = useState<{ rows: { id: string; number: string; patient: string; patient_id: string; dentist_name: string; title: string; status: string; contract_value: number; billed: number; recognised: number; deferred: number }[]; totals: { contract_value: number; billed: number; recognised: number; deferred: number } } | null>(null);
  useEffect(() => { api<NonNullable<typeof r>>(`/clinic/reports/ortho?month=${month}`).then(setR).catch(fail); }, [month]);
  return (
    <section className="card stack">
      <div className="row"><p className="muted small grow">{t('or_lead')}</p>
        <input className="input" style={{ width: 170 }} type="month" aria-label={t('cm_month')} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></div>
      {r && <div className="kv">
        <Stat label={t('or_value')} value={money(r.totals.contract_value)} />
        <Stat label={t('or_billed')} value={money(r.totals.billed)} />
        <Stat label={t('or_recognised')} value={money(r.totals.recognised)} tone="success" />
        <Stat label={t('or_deferred')} value={money(r.totals.deferred)} />
      </div>}
      {r && (r.rows.length === 0 ? <div className="empty">{t('or_none')}</div> : (
        <table className="tbl">
          <thead><tr><th>#</th><th>{t('patient')}</th><th>{t('status')}</th><th className="end">{t('or_value')}</th><th className="end">{t('or_billed')}</th><th className="end">{t('or_recognised')}</th><th className="end">{t('or_deferred')}</th></tr></thead>
          <tbody>{r.rows.map((x) => (
            <tr key={x.id}>
              <td className="num">{x.number}</td>
              <td><Link to={`/patients/${x.patient_id}?tab=ortho`}>{x.patient}</Link><div className="caption muted">{x.title} · {x.dentist_name}</div></td>
              <td><span className={`chip ${x.status === 'active' ? 'chip-blue' : x.status === 'completed' ? 'chip-mint' : ''}`}>{t(`os_${x.status}` as Key)}</span></td>
              <td className="end num">{money(x.contract_value)}</td><td className="end num">{money(x.billed)}</td><td className="end num">{money(x.recognised)}</td><td className="end num">{money(x.deferred)}</td>
            </tr>
          ))}</tbody>
        </table>
      ))}
    </section>
  );
}
