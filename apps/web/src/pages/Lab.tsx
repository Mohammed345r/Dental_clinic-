/**
 * Lab cases (FRD 12.2, OPS-LAB): every job from sent to fitted with its steps, dates and who recorded them,
 * flagged when late or when the fitting visit is close (FR-LAB-01/02), and remakes with a reason.
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { CaseWorkspace, PRODUCTS } from './LabCase';

export interface LabRow {
  id: string; number: string; patient_id: string; lab_name: string; work: string; teeth: string[]; shade: string | null; due_date: string | null;
  status: 'sent' | 'at_lab' | 'returned' | 'fitted' | 'cancelled'; cost: number; remake_of: string | null; created_at: string;
  first_name: string; last_name: string; dentist_name: string; fit_at: string | null; flag: 'overdue' | 'fit_soon' | null;
}
interface LabCase extends LabRow {
  fit_appointment_id: string | null; invoice_ref: string | null; notes: string | null; remake_reason: string | null; remake_of_number: string | null; remakes: number;
  plan_item_id: string | null; events: { status: string; note: string | null; at: string; by_name: string | null }[];
}
export const LS_TONE: Record<string, string> = { sent: 'chip-blue', at_lab: 'chip-violet', returned: 'chip-mint', fitted: '', cancelled: '' };
const NEXT: Record<string, string[]> = { sent: ['at_lab', 'returned'], at_lab: ['returned'], returned: ['fitted'], fitted: [], cancelled: [] };

export function LabPage() {
  const { t, fail } = useApp();
  const [params, setParams] = useSearchParams();
  const status = (params.get('status') as 'open' | 'late' | 'all') ?? 'open';
  const [rows, setRows] = useState<LabRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => api<LabRow[]>(`/clinic/lab-cases?status=${status}`).then(setRows).catch(fail);
  useEffect(() => { load(); }, [status]);
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('lab')}</h1><p className="muted small">{t('lab_lead')}</p></div></header>
      <section className="card stack">
        <div className="row">
          {(['open', 'late', 'all'] as const).map((s) => <button key={s} className={`btn btn-sm ${status === s ? 'btn-ink' : 'btn-outline'}`} onClick={() => setParams({ status: s }, { replace: true })}>{t(`lab_${s}`)}</button>)}
        </div>
        {rows?.length === 0 ? <div className="empty">{t('lab_none')}</div> : rows && <LabTable rows={rows} onOpen={setOpen} withPatient />}
      </section>
      {open && <LabCaseDialog id={open} onClose={() => { setOpen(null); load(); }} />}
    </>
  );
}

export function LabTable({ rows, onOpen, withPatient }: { rows: LabRow[]; onOpen: (id: string) => void; withPatient?: boolean }) {
  const { t, locale, money } = useApp();
  return (
    <table className="tbl">
      <thead><tr><th>#</th>{withPatient && <th>{t('patient')}</th>}<th>{t('lab_work')}</th><th>{t('lab_name')}</th><th>{t('lab_due')}</th><th>{t('lab_fit')}</th><th>{t('status')}</th><th className="end">{t('lab_cost')}</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.id} className="clickable" onClick={() => onOpen(r.id)}>
          <td className="num">{r.number}{r.remake_of && <span className="chip chip-warning" style={{ marginInlineStart: 6 }}>{t('lab_remake')}</span>}</td>
          {withPatient && <td>{r.first_name} {r.last_name}<div className="caption muted">{r.dentist_name}</div></td>}
          <td>{r.work}{r.teeth.length > 0 && <span className="num muted"> · {r.teeth.join(', ')}</span>}{r.shade && <span className="muted small"> · {r.shade}</span>}</td>
          <td className="small">{r.lab_name}</td>
          <td className="small" style={{ whiteSpace: 'nowrap' }}>{r.due_date ? fmtDate(r.due_date, locale) : '—'}</td>
          <td className="small" style={{ whiteSpace: 'nowrap' }}>{r.fit_at ? fmtDate(r.fit_at, locale) : '—'}</td>
          <td style={{ whiteSpace: 'nowrap' }}><span className={`chip ${LS_TONE[r.status]}`}>{t(`ls_${r.status}` as Key)}</span>
            {r.flag && <span className="chip chip-danger" style={{ marginInlineStart: 6 }}>{t(`lf_${r.flag}` as Key)}</span>}</td>
          <td className="end num">{money(r.cost)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

/** One case: its steps, the next step, cost and dates, and a remake. */
export function LabCaseDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, locale, money, fail, toast, readOnly } = useApp();
  const [c, setC] = useState<LabCase | null>(null);
  const [editing, setEditing] = useState(false);
  const [remaking, setRemaking] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<LabCase>(`/clinic/lab-cases/${id}`).then(setC).catch(fail); }, [id]);
  const step = async (status: string) => {
    setBusy(true);
    try { setC(await api<LabCase>(`/clinic/lab-cases/${id}/status`, { method: 'POST', body: { status } })); toast(t('saved')); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  if (!c) return null;
  return (
    <Dialog title={`${t('lab')} ${c.number}`} onClose={onClose} wide>
      <div className="stack">
        <div className="row small">
          <span className={`chip ${LS_TONE[c.status]}`}>{t(`ls_${c.status}` as Key)}</span>
          {c.flag && <span className="chip chip-danger">{t(`lf_${c.flag}` as Key)}</span>}
          <span className="grow"><Link to={`/patients/${c.patient_id}?tab=lab`} onClick={onClose}>{c.first_name} {c.last_name}</Link><span className="muted"> · {c.dentist_name}</span></span>
          {c.remake_of_number && <span className="chip chip-warning">{t('lab_remakeOf')} {c.remake_of_number} · {t(`rr_${c.remake_reason}` as Key)}</span>}
        </div>
        <div className="kv">
          <div><div className="caption muted">{t('lab_work')}</div><b>{c.work}</b>{c.teeth.length > 0 && <div className="num muted small">{c.teeth.join(', ')}{c.shade && ` · ${c.shade}`}</div>}</div>
          <div><div className="caption muted">{t('lab_name')}</div><b>{c.lab_name}</b>{c.invoice_ref && <div className="muted small num">{c.invoice_ref}</div>}</div>
          <div><div className="caption muted">{t('lab_due')}</div><b>{c.due_date ? fmtDate(c.due_date, locale) : '—'}</b><div className="muted small">{t('lab_fit')}: {c.fit_at ? fmtDate(c.fit_at, locale) : '—'}</div></div>
          <div><div className="caption muted">{t('lab_cost')}</div><b className="num">{money(c.cost)}</b></div>
        </div>

        <div className="domain">
          <h3>{t('lab_steps')}</h3>
          <ol className="steps">{c.events.map((e, i) => (
            <li key={i} className="row small">
              <span className={`chip ${LS_TONE[e.status] ?? ''}`}>{t(`ls_${e.status}` as Key)}</span>
              <span className="grow muted">{e.note}</span>
              <span className="muted">{fmtDate(e.at, locale)} · {new Date(e.at).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' })} · {e.by_name}</span>
            </li>
          ))}</ol>
        </div>
        {c.notes && <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</p>}

        {!readOnly && (
          <div className="row end">
            {['sent', 'at_lab'].includes(c.status) && <button className="btn btn-outline danger-t" disabled={busy} onClick={() => step('cancelled')}>{t('lsa_cancelled')}</button>}
            {['returned', 'fitted'].includes(c.status) && <button className="btn btn-outline" onClick={() => setRemaking(true)}>{t('lab_remake')}</button>}
            {c.status !== 'cancelled' && <button className="btn btn-outline" onClick={() => setEditing(true)}>{t('edit')}</button>}
            {NEXT[c.status].map((s) => <button key={s} className="btn btn-ink" disabled={busy} onClick={() => step(s)}><Icon name="check" size="sm" />{t(`lsa_${s}` as Key)}</button>)}
          </div>
        )}
      </div>
      {editing && <LabForm patientId={c.patient_id} initial={c} onClose={() => setEditing(false)} onSaved={(x) => { setEditing(false); setC(x); }} />}
      {remaking && <RemakeDialog c={c} onClose={() => setRemaking(false)} onDone={(x) => { setRemaking(false); setC(x); }} />}
    </Dialog>
  );
}

interface PlanItemLite { id: string; code: string; name_ar: string; name_en: string; tooth: string | null; status: string }

/** New case (or edit): the lab, the work, the planned procedure it is for, due date and fitting visit. */
export function LabForm({ patientId, initial, onClose, onSaved }: { patientId: string; initial?: LabCase; onClose: () => void; onSaved: (c: LabCase) => void }) {
  const { t, locale, pick, fail, toast } = useApp();
  const [items, setItems] = useState<PlanItemLite[]>([]);
  const [visits, setVisits] = useState<{ id: string; starts_at: string; procedure_ar: string | null; procedure_en: string | null; dentist_name: string }[]>([]);
  const [x, setX] = useState({
    lab_name: initial?.lab_name ?? '', work: initial?.work ?? '', teeth: initial?.teeth.join(', ') ?? '', shade: initial?.shade ?? '',
    due_date: initial?.due_date?.slice(0, 10) ?? '', fit_appointment_id: initial?.fit_appointment_id ?? '', cost: String(initial?.cost ?? ''),
    invoice_ref: initial?.invoice_ref ?? '', notes: initial?.notes ?? '', plan_item_id: initial?.plan_item_id ?? '',
    product_type: (initial as { product_type?: string } | undefined)?.product_type ?? 'crown', material: (initial as { material?: string | null } | undefined)?.material ?? '',
  });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const from = new Date().toISOString(), to = new Date(Date.now() + 60 * 86_400_000).toISOString();
    api<typeof visits>(`/clinic/schedule/appointments?from=${from}&to=${to}&patient_id=${patientId}`).then((v) => setVisits(v.filter((a: any) => !['cancelled', 'no_show'].includes(a.status)))).catch(() => undefined);
    if (!initial) api<{ status: string; options: { items: PlanItemLite[] }[] }[]>(`/clinic/patients/${patientId}/plans`)
      .then((ps) => setItems(ps.filter((p) => p.status === 'accepted').flatMap((p) => p.options.flatMap((o) => o.items.filter((i) => i.status === 'planned'))))).catch(() => undefined);
  }, []);
  const set = (k: keyof typeof x) => (e: { target: { value: string } }) => setX({ ...x, [k]: e.target.value });
  return (
    <Dialog title={initial ? `${t('edit')} ${initial.number}` : t('lab_new')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        const body = {
          lab_name: x.lab_name, work: x.work, teeth: x.teeth.split(/[,،\s]+/).filter(Boolean), shade: x.shade || null, due_date: x.due_date || null,
          fit_appointment_id: x.fit_appointment_id || null, cost: Number(x.cost) || 0, invoice_ref: x.invoice_ref || null, notes: x.notes || null,
          ...(initial ? {} : { plan_item_id: x.plan_item_id || null, product_type: x.product_type, material: x.material || null }),
        };
        try {
          const r = await api<LabCase>(initial ? `/clinic/lab-cases/${initial.id}` : `/clinic/patients/${patientId}/lab-cases`, { method: initial ? 'PUT' : 'POST', body });
          toast(t('saved')); onSaved(r);
        } catch (err) { fail(err); } finally { setBusy(false); }
      }}>
        {!initial && items.length > 0 && (
          <label className="lbl">{t('lab_forItem')}<select className="input" value={x.plan_item_id} onChange={(e) => {
            const it = items.find((i) => i.id === e.target.value);
            setX({ ...x, plan_item_id: e.target.value, work: it && !x.work ? pick(it) : x.work, teeth: it?.tooth && !x.teeth ? it.tooth : x.teeth });
          }}>
            <option value="">{t('lab_noItem')}</option>
            {items.map((i) => <option key={i.id} value={i.id}>{pick(i)}{i.tooth ? ` · ${i.tooth}` : ''}</option>)}
          </select></label>
        )}
        {!initial && (
          <div className="row">
            <label className="lbl grow">{t('lw_product')}<select className="input" value={x.product_type} onChange={set('product_type')}>
              {PRODUCTS.map((p) => <option key={p} value={p}>{t(`lp_${p}` as Key)}</option>)}</select></label>
            <label className="lbl grow">{t('lw_material')}<input className="input" placeholder="Zirconia" value={x.material} onChange={set('material')} /></label>
          </div>
        )}
        <div className="row">
          <label className="lbl grow">{t('lab_name')}<input className="input" required minLength={2} value={x.lab_name} onChange={set('lab_name')} /></label>
          <label className="lbl grow">{t('lab_work')}<input className="input" required minLength={2} value={x.work} onChange={set('work')} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('lab_teeth')}<input className="input ltr" placeholder="16, 17" value={x.teeth} onChange={set('teeth')} /></label>
          <label className="lbl grow">{t('lab_shade')}<input className="input ltr" placeholder="A2" value={x.shade} onChange={set('shade')} /></label>
          <label className="lbl grow">{t('lab_due')}<input className="input" type="date" value={x.due_date} onChange={set('due_date')} /></label>
        </div>
        <label className="lbl">{t('lab_fit')}<select className="input" value={x.fit_appointment_id} onChange={set('fit_appointment_id')}>
          <option value="">{t('lab_noFit')}</option>
          {visits.map((v) => <option key={v.id} value={v.id}>{fmtDate(v.starts_at, locale)} {new Date(v.starts_at).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' })} · {v.procedure_ar ? pick({ name_ar: v.procedure_ar, name_en: v.procedure_en ?? v.procedure_ar }) : ''} · {v.dentist_name}</option>)}
        </select></label>
        <div className="row">
          <label className="lbl grow">{t('lab_cost')}<input className="input num" type="number" min={0} step="0.01" value={x.cost} onChange={set('cost')} /></label>
          <label className="lbl grow">{t('lab_invoice')}<input className="input ltr" value={x.invoice_ref} onChange={set('invoice_ref')} /></label>
        </div>
        <label className="lbl">{t('note')}<textarea className="input" rows={2} value={x.notes} onChange={set('notes')} /></label>
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy}>{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function RemakeDialog({ c, onClose, onDone }: { c: LabCase; onClose: () => void; onDone: (x: LabCase) => void }) {
  const { t, fail, toast } = useApp();
  const [reason, setReason] = useState('fit');
  const [note, setNote] = useState('');
  const [due, setDue] = useState('');
  const [cost, setCost] = useState('0');
  return (
    <Dialog title={`${t('lab_remake')} · ${c.number}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try { onDone(await api<LabCase>(`/clinic/lab-cases/${c.id}/remake`, { method: 'POST', body: { reason, note: note || undefined, due_date: due || null, cost: Number(cost) || 0 } })); toast(t('saved')); }
        catch (err) { fail(err); }
      }}>
        <label className="lbl">{t('lab_reason')}<select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
          {['fit', 'shade', 'contact', 'breakage', 'other'].map((r) => <option key={r} value={r}>{t(`rr_${r}` as Key)}</option>)}</select></label>
        <label className="lbl">{t('note')}<input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row">
          <label className="lbl grow">{t('lab_due')}<input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
          <label className="lbl grow">{t('lab_cost')}<input className="input num" type="number" min={0} value={cost} onChange={(e) => setCost(e.target.value)} /></label>
        </div>
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('lab_remake')}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** The patient's lab cases, on their file. */
export function LabTab({ patientId }: { patientId: string }) {
  const { t, fail, readOnly, can } = useApp();
  const [rows, setRows] = useState<LabRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = () => api<LabRow[]>(`/clinic/lab-cases?patient_id=${patientId}`).then(setRows).catch(fail);
  useEffect(() => { load(); }, [patientId]);
  return (
    <section className="card stack">
      <div className="row"><h2 className="card-t grow">{t('lab')}</h2>
        {!readOnly && <button className="btn btn-ink" onClick={() => setCreating(true)}><Icon name="plus" size="sm" />{t('lab_new')}</button>}</div>
      {rows?.length === 0 ? <div className="empty">{t('lab_none')}</div> : rows && <LabTable rows={rows} onOpen={setOpen} />}
      {open && (can('LAB-WS') ? <CaseWorkspace side="clinic" id={open} onClose={() => { setOpen(null); load(); }} />
        : <LabCaseDialog id={open} onClose={() => { setOpen(null); load(); }} />)}
      {creating && <LabForm patientId={patientId} onClose={() => setCreating(false)} onSaved={(c) => { setCreating(false); load(); setOpen(c.id); }} />}
    </section>
  );
}
