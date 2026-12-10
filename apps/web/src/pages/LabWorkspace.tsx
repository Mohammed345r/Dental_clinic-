/**
 * The digital lab workspace (FRD 15.1, 15.3, 15.2): every case on a board by stage or in a list,
 * filtered by dentist, branch, partner, product, stage and due date, with late and at-risk work
 * flagged (FR-LWS-03/04/06); the partners the clinic works with (FR-PRT-01/04/06); and the
 * owner's production checklists (FR-LFL-04).
 */
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { CaseWorkspace, PRODUCTS, STAGE_TONE, useStepLabel } from './LabCase';
import { LabPage } from './Lab';

const BOARD = ['new', 'design', 'approval', 'production', 'delivered'] as const;
const STAGES = [...BOARD, 'fitted', 'cancelled'] as const;

interface BoardRow {
  id: string; number: string; patient_id: string; product_type: string; material: string | null; work: string; teeth: string[]; shade: string | null;
  due_date: string | null; stage: string; stage_at: string; lab_name: string; partner_id: string | null; remake_of: string | null; first_name: string; last_name: string;
  dentist_name: string; branch_name: string; fit_at: string | null; flag: string | null; comments: number; steps: number; steps_done: number;
}

export function LabRoute() {
  const { can } = useApp();
  return can('LAB-WS') ? <LabWorkspacePage /> : <LabPage />;
}

function LabWorkspacePage() {
  const { t, can, me } = useApp();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') ?? 'board';
  const set = (k: string, v: string | null) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); };
  const tabs = ['board', 'list', ...(can('LAB-PARTNER') ? ['partners'] : []), ...(can('LAB-FLOW') && me?.user.is_owner ? ['checklists'] : [])];
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('lab')}</h1><p className="muted small">{t('lw_lead')}</p></div></header>
      <div className="tabs" role="tablist" style={{ marginBottom: 'var(--space-4)' }}>
        {tabs.map((k) => <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => set('view', k)}>{t(`lw_${k}` as Key)}</button>)}
      </div>
      {(view === 'board' || view === 'list') && <Cases view={view} />}
      {view === 'partners' && <Partners />}
      {view === 'checklists' && <Checklists />}
      {params.get('case') && <CaseWorkspace side="clinic" id={params.get('case')!} onClose={() => set('case', null)} />}
    </>
  );
}

function Cases({ view }: { view: string }) {
  const { t, locale, fail, me, can } = useApp();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<BoardRow[] | null>(null);
  const [partners, setPartners] = useState<{ id: string; name: string }[]>([]);
  const [dentists, setDentists] = useState<{ id: string; name: string }[]>([]);
  const f = (k: string) => params.get(k) ?? '';
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); };
  const q = ['dentist_id', 'branch_id', 'partner_id', 'product_type', 'stage', 'due', 'closed'].filter((k) => f(k)).map((k) => `${k}=${encodeURIComponent(f(k))}`).join('&');
  const load = () => api<{ cases: BoardRow[]; partners: { id: string; name: string }[] }>(`/clinic/lab/board?${q}`).then((r) => { setRows(r.cases); setPartners(r.partners); }).catch(fail);
  useEffect(() => { load(); }, [q, params.get('case')]);
  useEffect(() => { api<{ id: string; name: string }[]>('/clinic/lab/people').then(setDentists).catch(() => undefined); }, []);
  const open = (id: string) => set('case', id);

  return (
    <section className="card stack">
      <div className="row wrap">
        {dentists.length > 0 && <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('dentist')} value={f('dentist_id')} onChange={(e) => set('dentist_id', e.target.value)}>
          <option value="">{t('lw_allDentists')}</option>{dentists.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select>}
        {(me?.branches.length ?? 0) > 1 && <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('branch')} value={f('branch_id')} onChange={(e) => set('branch_id', e.target.value)}>
          <option value="">{t('lw_allBranches')}</option>{me!.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>}
        {can('LAB-PARTNER') && partners.length > 0 && <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('lw_partners')} value={f('partner_id')} onChange={(e) => set('partner_id', e.target.value)}>
          <option value="">{t('lw_allPartners')}</option>{partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
        <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('lw_product')} value={f('product_type')} onChange={(e) => set('product_type', e.target.value)}>
          <option value="">{t('lw_allProducts')}</option>{PRODUCTS.map((p) => <option key={p} value={p}>{t(`lp_${p}` as Key)}</option>)}</select>
        {view === 'list' && <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('status')} value={f('stage')} onChange={(e) => set('stage', e.target.value)}>
          <option value="">{t('lw_allStages')}</option>{STAGES.map((s) => <option key={s} value={s}>{t(`lst_${s}` as Key)}</option>)}</select>}
        <select className="input input-sm" style={{ width: 'auto' }} aria-label={t('lab_due')} value={f('due')} onChange={(e) => set('due', e.target.value)}>
          <option value="">{t('lw_anyDue')}</option>{['overdue', 'week', 'flagged'].map((d) => <option key={d} value={d}>{t(`lw_due_${d}` as Key)}</option>)}</select>
        {view === 'list' && <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={f('closed') === 'true'} onChange={(e) => set('closed', e.target.checked ? 'true' : '')} />{t('lw_showClosed')}</label>}
      </div>

      {!rows ? null : view === 'board' ? (
        <div className="lab-board">{BOARD.map((s) => {
          const col = rows.filter((r) => r.stage === s);
          return (
            <div key={s} className="lab-col" aria-label={t(`lst_${s}` as Key)}>
              <h3><span className={`chip ${STAGE_TONE[s]}`}>{t(`lst_${s}` as Key)}</span><span className="muted num">{col.length}</span></h3>
              {col.map((r) => (
                <button key={r.id} className={`lab-card${r.flag ? ' flagged' : ''}`} onClick={() => open(r.id)}>
                  <span className="row" style={{ gap: 6 }}><b className="num grow">{r.number}</b>{r.remake_of && <span className="chip chip-warning">{t('lab_remake')}</span>}</span>
                  <span>{r.first_name} {r.last_name}</span>
                  <span className="muted">{t(`lp_${r.product_type}` as Key)}{r.teeth.length > 0 && <span className="num"> · {r.teeth.join(', ')}</span>}{r.shade && <span className="ltr"> · {r.shade}</span>}</span>
                  <span className="caption muted">{r.lab_name} · {r.dentist_name}</span>
                  {s === 'production' && r.steps > 0 && <span className="bar" title={`${r.steps_done}/${r.steps}`}><i style={{ width: `${(100 * r.steps_done) / r.steps}%` }} /></span>}
                  <span className="row caption" style={{ gap: 6 }}>
                    <span className="grow">{r.due_date ? fmtDate(r.due_date, locale) : '—'}</span>
                    {r.comments > 0 && <span className="muted"><Icon name="messages" size="sm" /> {r.comments}</span>}
                    {r.flag && <span className="chip chip-danger">{t(`lf_${r.flag}` as Key)}</span>}
                  </span>
                </button>
              ))}
            </div>
          );
        })}</div>
      ) : rows.length === 0 ? <div className="empty">{t('lw_empty')}</div> : (
        <table className="tbl">
          <thead><tr><th>#</th><th>{t('patient')}</th><th>{t('lw_product')}</th><th>{t('lab_name')}</th><th>{t('lab_due')}</th><th>{t('lab_fit')}</th><th>{t('status')}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => open(r.id)}>
              <td className="num">{r.number}{r.remake_of && <span className="chip chip-warning" style={{ marginInlineStart: 6 }}>{t('lab_remake')}</span>}</td>
              <td>{r.first_name} {r.last_name}<div className="caption muted">{r.dentist_name} · {r.branch_name}</div></td>
              <td>{t(`lp_${r.product_type}` as Key)}{r.material && <span className="muted small"> · {r.material}</span>}<div className="caption muted num">{r.teeth.join(', ')}{r.shade && ` · ${r.shade}`}</div></td>
              <td className="small">{r.lab_name}</td>
              <td className="small" style={{ whiteSpace: 'nowrap' }}>{r.due_date ? fmtDate(r.due_date, locale) : '—'}</td>
              <td className="small" style={{ whiteSpace: 'nowrap' }}>{r.fit_at ? fmtDate(r.fit_at, locale) : '—'}</td>
              <td style={{ whiteSpace: 'nowrap' }}><span className={`chip ${STAGE_TONE[r.stage]}`}>{t(`lst_${r.stage}` as Key)}</span>
                {r.flag && <span className="chip chip-danger" style={{ marginInlineStart: 6 }}>{t(`lf_${r.flag}` as Key)}</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

interface PartnerRow {
  id: string; partner_tenant_id: string | null; name: string; email: string; kind: string; status: 'invited' | 'active' | 'revoked'; invited_at: string; accepted_at: string | null;
  cases: number; open: number; turnaround_days: number | null; remake_rate: number | null; subscription: string | null;
}

function Partners() {
  const { t, locale, fail, toast, readOnly, me } = useApp();
  const [rows, setRows] = useState<PartnerRow[] | null>(null);
  const [inviting, setInviting] = useState(false);
  const [revoking, setRevoking] = useState<PartnerRow | null>(null);
  const load = () => api<PartnerRow[]>('/clinic/lab/partners').then(setRows).catch(fail);
  useEffect(() => { load(); }, []);
  const owner = !!me?.user.is_owner && !readOnly;
  return (
    <section className="card stack">
      <div className="row"><p className="muted small grow" style={{ margin: 0 }}>{t('lpa_lead')}</p>
        {owner && <button className="btn btn-ink" onClick={() => setInviting(true)}><Icon name="plus" size="sm" />{t('lpa_invite')}</button>}</div>
      {rows?.length === 0 ? <div className="empty">{t('lpa_none')}</div> : rows && (
        <table className="tbl">
          <thead><tr><th>{t('lpa_name')}</th><th>{t('status')}</th><th className="end">{t('lpa_cases')}</th><th className="end">{t('lpa_openCases')}</th><th className="end">{t('lpa_turnaround')}</th><th className="end">{t('lpa_remakeRate')}</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td><b>{r.name}</b> <span className="chip">{t(`lpk_${r.kind}` as Key)}</span><div className="caption muted ltr" style={{ textAlign: 'start' }}>{r.email}</div></td>
              <td><span className={`chip ${r.status === 'active' ? 'chip-mint' : r.status === 'invited' ? 'chip-blue' : ''}`}>{t(`lpa_status_${r.status}` as Key)}</span>
                {r.subscription && r.subscription !== 'active' && <span className="chip chip-warning" style={{ marginInlineStart: 6 }}>{t(`lpa_sub_${r.subscription}` as Key)}</span>}
                <div className="caption muted">{fmtDate(r.accepted_at ?? r.invited_at, locale)}</div></td>
              <td className="end num">{r.cases}</td>
              <td className="end num">{r.open}</td>
              <td className="end num">{r.turnaround_days == null ? '—' : `${r.turnaround_days} ${t('lpa_days')}`}</td>
              <td className="end num">{r.remake_rate == null ? '—' : `${r.remake_rate}%`}</td>
              <td className="end">{owner && r.status !== 'revoked' && <button className="btn btn-sm btn-outline danger-t" onClick={() => setRevoking(r)}>{t('lpa_revoke')}</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {inviting && <InviteDialog onClose={() => { setInviting(false); load(); }} />}
      {revoking && (
        <Dialog title={`${t('lpa_revoke')} · ${revoking.name}`} onClose={() => setRevoking(null)}>
          <div className="stack">
            <p>{t('lpa_revokeConfirm')}</p>
            <div className="row end">
              <button className="btn btn-outline" onClick={() => setRevoking(null)}>{t('cancel')}</button>
              <button className="btn btn-danger" onClick={async () => {
                try { const r = await api<{ returned: number }>(`/clinic/lab/partners/${revoking.id}/revoke`, { method: 'POST', body: {} }); toast(`${r.returned} ${t('lpa_returned')}`); setRevoking(null); load(); }
                catch (x) { fail(x); }
              }}>{t('lpa_revoke')}</button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function InviteDialog({ onClose }: { onClose: () => void }) {
  const { t, fail } = useApp();
  const [x, setX] = useState({ name: '', email: '', kind: 'lab' });
  const [link, setLink] = useState<string | null>(null);
  return (
    <Dialog title={t('lpa_invite')} onClose={onClose}>
      {link ? (
        <div className="stack">
          <p className="small">{t('lpa_invited')}</p>
          <div className="row"><input className="input ltr" readOnly value={link} onFocus={(e) => e.target.select()} />
            <button className="btn btn-outline" onClick={() => navigator.clipboard?.writeText(link)}>{t('lpa_copy')}</button></div>
          <div className="row end"><button className="btn btn-ink" onClick={onClose}>{t('done')}</button></div>
        </div>
      ) : (
        <form className="stack" onSubmit={async (e) => {
          e.preventDefault();
          try { setLink((await api<{ link: string }>('/clinic/lab/partners', { method: 'POST', body: x })).link); } catch (err) { fail(err); }
        }}>
          <label className="lbl">{t('lpa_name')}<input className="input" required minLength={2} value={x.name} onChange={(e) => setX({ ...x, name: e.target.value })} /></label>
          <label className="lbl">{t('email')}<input className="input ltr" type="email" required value={x.email} onChange={(e) => setX({ ...x, email: e.target.value })} /></label>
          <label className="lbl">{t('lpa_kind')}<select className="input" value={x.kind} onChange={(e) => setX({ ...x, kind: e.target.value })}>
            {['lab', 'aligners', 'other'].map((k) => <option key={k} value={k}>{t(`lpk_${k}` as Key)}</option>)}</select></label>
          <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('lpa_invite')}</button></div>
        </form>
      )}
    </Dialog>
  );
}

interface Tpl { product_type: string; steps: { name: string; kind: 'design' | 'production' }[]; custom: boolean }

function Checklists() {
  const { t, fail, toast } = useApp();
  const label = useStepLabel();
  const [tpls, setTpls] = useState<Tpl[] | null>(null);
  const [product, setProduct] = useState('crown');
  const [steps, setSteps] = useState<Tpl['steps']>([]);
  useEffect(() => { api<Tpl[]>('/clinic/lab/step-templates').then(setTpls).catch(fail); }, []);
  const cur = tpls?.find((x) => x.product_type === product);
  useEffect(() => { if (cur) setSteps(cur.steps.map((s) => ({ ...s, name: label(s.name) }))); }, [product, tpls]);
  const save = async (body: { steps: Tpl['steps'] | null }) => {
    try {
      const r = await api<Tpl>(`/clinic/lab/step-templates/${product}`, { method: 'PUT', body });
      setTpls(tpls!.map((x) => (x.product_type === product ? r : x))); toast(t('saved'));
    } catch (x) { fail(x); }
  };
  const move = (i: number, d: number) => { const s = [...steps]; const [x] = s.splice(i, 1); s.splice(i + d, 0, x); setSteps(s); };
  if (!tpls) return null;
  return (
    <section className="card stack">
      <p className="muted small" style={{ margin: 0 }}>{t('lck_lead')}</p>
      <div className="row wrap">{tpls.map((x) => (
        <button key={x.product_type} className={`btn btn-sm ${product === x.product_type ? 'btn-ink' : 'btn-outline'}`} onClick={() => setProduct(x.product_type)}>
          {t(`lp_${x.product_type}` as Key)}{x.custom && ' •'}
        </button>
      ))}</div>
      <div className="row"><h3 className="grow" style={{ margin: 0 }}>{t(`lp_${product}` as Key)}</h3><span className={`chip ${cur?.custom ? 'chip-violet' : ''}`}>{cur?.custom ? t('lck_custom') : t('lck_default')}</span></div>
      <div className="stack" style={{ gap: 8 }}>{steps.map((s, i) => (
        <div key={i} className="step-edit">
          <input className="input input-sm" aria-label={t('name')} value={s.name} onChange={(e) => setSteps(steps.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <select className="input input-sm" aria-label={t('lpa_kind')} value={s.kind} onChange={(e) => setSteps(steps.map((x, j) => (j === i ? { ...x, kind: e.target.value as 'design' | 'production' } : x)))}>
            <option value="design">{t('lstep_kind_design')}</option><option value="production">{t('lstep_kind_production')}</option></select>
          <button className="btn btn-sm btn-outline" disabled={i === 0} aria-label="↑" onClick={() => move(i, -1)}>↑</button>
          <button className="btn btn-sm btn-outline" disabled={i === steps.length - 1} aria-label="↓" onClick={() => move(i, 1)}>↓</button>
          <button className="btn btn-sm btn-outline danger-t" aria-label={t('lck_remove')} onClick={() => setSteps(steps.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}</div>
      <div className="row">
        <button className="btn btn-sm btn-outline" onClick={() => setSteps([...steps, { name: '', kind: 'production' }])}><Icon name="plus" size="sm" />{t('lck_add')}</button>
        <span className="grow" />
        {cur?.custom && <button className="btn btn-sm btn-outline" onClick={() => save({ steps: null })}>{t('lck_reset')}</button>}
        <button className="btn btn-sm btn-ink" disabled={steps.some((s) => !s.name.trim())} onClick={() => save({ steps: steps.map((s) => ({ name: s.name.trim(), kind: s.kind })) })}>{t('save')}</button>
      </div>
    </section>
  );
}
