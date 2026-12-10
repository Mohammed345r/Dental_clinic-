/**
 * One lab case (FRD 15), the same page for the clinic and the partner: prescription and files
 * (FR-LWS-02), design versions and approval, production steps (FR-LFL-01..04), the conversation
 * with translation, pins, mentions and voice notes (FR-LCM-01..04), and the full history (FR-LWS-05).
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, session } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { RemakeDialog } from './Lab';

export type Side = 'clinic' | 'partner';
export const STAGE_TONE: Record<string, string> = { new: 'chip-blue', design: 'chip-violet', approval: 'chip-warning', production: 'chip-sky', delivered: 'chip-mint', fitted: '', cancelled: '' };
export const PRODUCTS = ['crown', 'bridge', 'veneer', 'implant_crown', 'aligners', 'denture', 'night_guard', 'other'] as const;
const FLOW_STAGES = ['new', 'design', 'approval', 'production', 'delivered', 'fitted'] as const;
const CLINIC_SLOTS = ['scan', 'cbct', 'xray', 'photo', 'dsd', 'prescription', 'other'] as const;
const PARTNER_SLOTS = ['output', 'other'] as const;

interface FileRow {
  id: string; slot: string; name: string; mime: string; bytes: number; version: number; party: 'clinic' | 'partner'; uploaded_by_name: string; shared: boolean;
  image_id: string | null; review: 'pending' | 'approved' | 'rejected' | null; review_note: string | null; reviewed_at: string | null; created_at: string;
}
interface StepRow { id: string; position: number; name: string; kind: 'design' | 'production'; done_at: string | null; done_by_name: string | null; party: string | null }
interface CommentRow {
  id: string; party: 'clinic' | 'partner'; author_id: string; author_name: string; body: string; lang: 'ar' | 'en'; translation: string | null;
  tooth: string | null; pin: { file_id: string; x: number; y: number } | null; mentions: string[]; mention_partner: boolean; voice_file_id: string | null; created_at: string;
}
interface EventRow { kind: string; status: string | null; note: string | null; party: string; by_name: string | null; detail: Record<string, any>; at: string }
export interface CaseView {
  id: string; number: string; product_type: string; material: string | null; work: string; teeth: string[]; shade: string | null; due_date: string | null;
  stage: string; stage_at: string; notes: string | null; cost: number; invoice_ref: string | null; remake_of: string | null; remake_reason: string | null; remake_of_number?: string | null;
  patient_ref: string | null; dentist_name: string | null;
  // clinic side
  patient_id?: string; first_name?: string; last_name?: string; dentist?: string; fit_at?: string | null; flag?: string | null; partner_id?: string | null;
  link_id?: string | null; partner_name?: string | null; lab_name?: string; following?: boolean; remakes?: { id: string; number: string; remake_reason: string; stage: string }[];
  // partner side
  clinic_name?: string;
  files: FileRow[]; steps: StepRow[]; comments: CommentRow[]; events: EventRow[]; followers: { user_id: string; name: string }[];
}

const pathOf = (side: Side, id: string) => side === 'clinic' ? `/clinic/lab-cases/${id}` : `/partner/cases/${id}`;
const viewPath = (side: Side, id: string) => side === 'clinic' ? `/clinic/lab-cases/${id}/workspace` : `/partner/cases/${id}`;
const auth = () => ({ authorization: `Bearer ${session.token}`, ...(session.branch ? { 'x-branch-id': session.branch } : {}) });

async function rawPost<T>(path: string, body: Blob, type?: string): Promise<T> {
  const res = await fetch(`/v1${path}`, { method: 'POST', body, headers: { 'content-type': type || 'application/octet-stream', ...auth() } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText, data.details);
  return data as T;
}
async function fetchBlob(path: string): Promise<Blob> {
  const res = await fetch(`/v1${path}`, { headers: auth() });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new ApiError(res.status, d.error ?? 'error', d.message ?? res.statusText); }
  return res.blob();
}

/** A step name is a key the app translates, or the owner's own words. */
export function useStepLabel() {
  const { t } = useApp();
  return (name: string) => { const k = `lstep_${name}` as Key; const v = t(k); return v === k ? name : v; };
}
const kb = (n: number) => n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

export function CaseWorkspace({ side, id, onClose }: { side: Side; id: string; onClose: () => void }) {
  const { t, locale, money, fail, toast, readOnly, can } = useApp();
  const [c, setC] = useState<CaseView | null>(null);
  const [tab, setTab] = useState<'overview' | 'flow' | 'talk' | 'history'>('overview');
  const [busy, setBusy] = useState(false);
  const [remaking, setRemaking] = useState(false);
  const flow = side === 'clinic' ? can('LAB-FLOW') : can('PRT-FLOW');
  const comms = side === 'clinic' ? can('LAB-COMMS') : can('PRT-COMMS');
  const load = () => api<CaseView>(viewPath(side, id)).then(setC).catch(fail);
  useEffect(() => { load(); }, [id]);
  useEffect(() => { if (c?.stage === 'approval' && side === 'clinic' && flow) setTab('flow'); }, [c?.id]);

  const act = async (path: string, body: unknown, msg = t('saved')) => {
    setBusy(true);
    try { setC(await api<CaseView>(`${pathOf(side, id)}${path}`, { method: 'POST', body })); toast(msg); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  if (!c) return null;
  const closed = ['fitted', 'cancelled'].includes(c.stage);
  const who = side === 'clinic'
    ? <><Link to={`/patients/${c.patient_id}?tab=lab`} onClick={onClose}>{c.first_name} {c.last_name}</Link><span className="muted"> · {c.dentist}</span></>
    : <><b>{c.patient_ref}</b><span className="muted"> · {c.clinic_name} · {c.dentist_name}</span></>;

  return (
    <Dialog title={`${t('lab')} ${c.number}`} onClose={onClose} wide>
      <div className="stack">
        <div className="row small wrap">
          <span className={`chip ${STAGE_TONE[c.stage]}`}>{t(`lst_${c.stage}` as Key)}</span>
          <span className="chip chip-ink">{t(`lp_${c.product_type}` as Key)}</span>
          {c.flag && <span className="chip chip-danger">{t(`lf_${c.flag}` as Key)}</span>}
          {c.remake_of_number && <span className="chip chip-warning">{t('lab_remakeOf')} {c.remake_of_number} · {t(`rr_${c.remake_reason}` as Key)}</span>}
          <span className="grow">{who}</span>
          {side === 'clinic' && !readOnly && (
            <button className={`btn btn-sm ${c.following ? 'btn-ink' : 'btn-outline'}`} aria-pressed={!!c.following} onClick={() => act('/follow', { on: !c.following })}>
              <Icon name="notifications" size="sm" />{c.following ? t('lc_following') : t('lc_follow')}
            </button>
          )}
        </div>

        <ol className="lab-track" aria-label={t('status')}>
          {FLOW_STAGES.map((s, i) => {
            const at = FLOW_STAGES.indexOf(c.stage as typeof FLOW_STAGES[number]);
            return <li key={s} className={c.stage === 'cancelled' ? '' : i < at ? 'done' : i === at ? 'on' : ''}>{t(`lst_${s}` as Key)}</li>;
          })}
        </ol>

        {side === 'clinic' && can('LAB-PARTNER') && <AssignBar c={c} onChange={setC} />}

        <div className="tabs" role="tablist">
          {(['overview', 'flow', ...(comms ? ['talk'] : []), 'history'] as const).map((k) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k as typeof tab)}>
              {t(`lc_${k}` as Key)}{k === 'talk' && c.comments.length > 0 && <span className="muted num"> · {c.comments.length}</span>}
            </button>
          ))}
        </div>

        {tab === 'overview' && <Overview side={side} c={c} onChange={setC} />}
        {tab === 'flow' && <Flow side={side} c={c} flow={flow} onChange={setC} />}
        {tab === 'talk' && <Talk side={side} c={c} onChange={setC} />}
        {tab === 'history' && <History c={c} />}

        {!readOnly && !closed && (
          <div className="row end wrap">
            {side === 'clinic' && <button className="btn btn-outline danger-t" disabled={busy} onClick={() => act('/stage', { stage: 'cancelled' })}>{t('lc_cancelCase')}</button>}
            {side === 'partner' && c.stage === 'new' && (
              c.steps.some((s) => s.kind === 'design')
                ? <button className="btn btn-ink" disabled={busy} onClick={() => act('/start', { stage: 'design' })}>{t('lc_startDesign')}</button>
                : <button className="btn btn-ink" disabled={busy} onClick={() => act('/start', { stage: 'production' })}>{t('lc_startProduction')}</button>
            )}
            {side === 'clinic' && c.stage === 'new' && !c.partner_id && (
              c.steps.some((s) => s.kind === 'design')
                ? <button className="btn btn-outline" disabled={busy} onClick={() => act('/stage', { stage: 'design' })}>{t('lc_startDesign')}</button>
                : <button className="btn btn-outline" disabled={busy} onClick={() => act('/stage', { stage: 'production' })}>{t('lc_startProduction')}</button>
            )}
            {side === 'clinic' && c.stage === 'delivered' && <button className="btn btn-ink" disabled={busy} onClick={() => act('/stage', { stage: 'fitted' })}><Icon name="check" size="sm" />{t('lc_markFitted')}</button>}
          </div>
        )}
        {side === 'clinic' && !readOnly && ['delivered', 'fitted'].includes(c.stage) && (
          <div className="row end"><button className="btn btn-outline" onClick={() => setRemaking(true)}>{t('lab_remake')}</button></div>
        )}
        <p className="caption muted end num">{t('lab_cost')}: {money(c.cost)}{c.invoice_ref && ` · ${c.invoice_ref}`} · {fmtDate(c.stage_at, locale)}</p>
      </div>
      {remaking && <RemakeDialog c={{ id: c.id, number: c.number } as never} onClose={() => setRemaking(false)} onDone={() => { setRemaking(false); toast(t('saved')); onClose(); }} />}
    </Dialog>
  );
}

/** FR-PKG-15/16, FR-PRT-06: send to a connected partner, move to another, or take it back. */
function AssignBar({ c, onChange }: { c: CaseView; onChange: (c: CaseView) => void }) {
  const { t, fail, toast, readOnly } = useApp();
  const [links, setLinks] = useState<{ id: string; name: string; status: string; subscription: string | null; partner_tenant_id: string }[]>([]);
  useEffect(() => { api<typeof links>('/clinic/lab/partners').then((l) => setLinks(l.filter((x) => x.status === 'active'))).catch(() => undefined); }, []);
  const current = links.find((l) => l.partner_tenant_id === c.partner_id);
  const movable = ['new', 'design', 'approval', 'production'].includes(c.stage);
  return (
    <div className="row small wrap">
      <label className="lbl grow" style={{ maxWidth: 360 }}>{t('lc_assign')}
        <select className="input" value={current?.id ?? ''} disabled={readOnly || !movable} onChange={async (e) => {
          try { onChange(await api<CaseView>(`/clinic/lab-cases/${c.id}/assign`, { method: 'POST', body: { link_id: e.target.value || null } })); toast(t('lc_assigned')); } catch (x) { fail(x); }
        }}>
          <option value="">{c.partner_id && !current ? c.partner_name ?? c.lab_name : t('lc_inHouse')}</option>
          {links.map((l) => <option key={l.id} value={l.id} disabled={l.subscription !== 'active'}>{l.name}{l.subscription !== 'active' ? ` · ${t(`lpa_sub_${l.subscription}` as Key)}` : ''}</option>)}
        </select>
      </label>
      {current && current.subscription !== 'active' && <span className="banner warning small">{t('lpa_suspendedHint')}</span>}
    </div>
  );
}

function Overview({ side, c, onChange }: { side: Side; c: CaseView; onChange: (c: CaseView) => void }) {
  const { t, locale, fail, toast, readOnly, can } = useApp();
  const [editing, setEditing] = useState(false);
  const [slot, setSlot] = useState<string>(side === 'clinic' ? 'scan' : 'output');
  const [busy, setBusy] = useState(false);
  const [images, setImages] = useState<{ id: string; kind: string; original_name: string; taken_at: string }[] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const open = !['fitted', 'cancelled'].includes(c.stage);
  const files = c.files.filter((f) => !['design', 'voice', 'invoice'].includes(f.slot) || (f.slot === 'invoice'));

  const upload = async (f: File) => {
    setBusy(true);
    try {
      const q = new URLSearchParams({ slot, name: f.name });
      const r = await rawPost<{ case: CaseView }>(`${pathOf(side, c.id)}/files?${q}`, f, f.type);
      onChange(r.case); toast(t('saved'));
    } catch (x) { fail(x); } finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const download = async (f: FileRow) => {
    try {
      const b = await fetchBlob(`${pathOf(side, c.id)}/files/${f.id}`);
      const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = f.name; a.click();
    } catch (x) { fail(x); }
  };
  const showImages = () => api<typeof images>(`/clinic/patients/${c.patient_id}/images`)
    .then((l) => setImages((l ?? []).filter((i) => !c.files.some((f) => f.image_id === i.id)))).catch(fail);

  return (
    <div className="stack">
      <div className="domain">
        <div className="row"><h3 className="grow">{t('lc_prescription')}</h3>
          {side === 'clinic' && !readOnly && open && <button className="btn btn-sm btn-outline" onClick={() => setEditing(true)}>{t('lc_editRx')}</button>}</div>
        <div className="kv">
          <div><div className="caption muted">{t('lw_product')}</div><b>{t(`lp_${c.product_type}` as Key)}</b>{c.material && <div className="muted small">{c.material}</div>}</div>
          <div><div className="caption muted">{t('lab_teeth')}</div><b className="num">{c.teeth.join(', ') || '—'}</b>{c.shade && <div className="muted small ltr">{c.shade}</div>}</div>
          <div><div className="caption muted">{t('lab_due')}</div><b>{c.due_date ? fmtDate(c.due_date, locale) : '—'}</b>
            {side === 'clinic' && <div className="muted small">{t('lab_fit')}: {c.fit_at ? fmtDate(c.fit_at, locale) : '—'}</div>}</div>
          <div><div className="caption muted">{t('lab_work')}</div><b>{c.work}</b></div>
        </div>
        {c.notes && <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</p>}
      </div>

      <div className="domain">
        <div className="row wrap"><h3 className="grow">{t('lc_files')}</h3>
          {!readOnly && open && (
            <>
              <select className="input input-sm" aria-label={t('lc_slot')} value={slot} onChange={(e) => setSlot(e.target.value)} style={{ width: 'auto' }}>
                {(side === 'clinic' ? CLINIC_SLOTS : PARTNER_SLOTS).map((s) => <option key={s} value={s}>{t(`lsl_${s}` as Key)}</option>)}
              </select>
              <input ref={fileRef} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); }} />
              <button className="btn btn-sm btn-ink" disabled={busy} onClick={() => fileRef.current?.click()}><Icon name="plus" size="sm" />{t('lc_upload')}</button>
              {side === 'clinic' && can('IMG-CLOUD') && <button className="btn btn-sm btn-outline" onClick={showImages}>{t('lc_fromImaging')}</button>}
            </>
          )}
        </div>
        {images && (
          <div className="stack" style={{ gap: 6 }}>
            {images.length === 0 ? <div className="muted small">{t('lc_noImages')}</div> : images.map((i) => (
              <div key={i.id} className="row small">
                <span className="grow">{i.original_name} <span className="muted">· {fmtDate(i.taken_at, locale)}</span></span>
                <button className="btn btn-sm btn-outline" onClick={async () => {
                  try { const r = await api<{ case: CaseView }>(`/clinic/lab-cases/${c.id}/files/from-image`, { method: 'POST', body: { image_id: i.id } }); onChange(r.case); setImages(images.filter((x) => x.id !== i.id)); }
                  catch (x) { fail(x); }
                }}>{t('lc_attach')}</button>
              </div>
            ))}
          </div>
        )}
        {files.length === 0 ? <div className="muted small">{t('lc_noFiles')}</div> : (
          <table className="tbl">
            <tbody>{files.map((f) => (
              <tr key={f.id}>
                <td><span className="chip">{t(`lsl_${f.slot}` as Key)}</span></td>
                <td className="small">{f.name}<div className="caption muted">{kb(f.bytes)} · {t(`lc_party_${f.party}` as Key)} · {f.uploaded_by_name} · {fmtDate(f.created_at, locale)}</div></td>
                {side === 'clinic' && (
                  <td className="small">{f.party === 'clinic'
                    ? <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.shared} disabled={readOnly} onChange={async () => {
                      try { onChange(await api<CaseView>(`/clinic/lab-cases/${c.id}/files/${f.id}`, { method: 'PATCH', body: { shared: !f.shared } })); } catch (x) { fail(x); }
                    }} />{f.shared ? t('lc_shared') : t('lc_hidden')}</label>
                    : <span className="muted">{t('lc_party_partner')}</span>}</td>
                )}
                <td className="end"><button className="btn btn-sm btn-outline" onClick={() => download(f)}>{t('lc_download')}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>

      {side === 'partner' && !readOnly && !['fitted', 'cancelled'].includes(c.stage) && <InvoiceForm c={c} onChange={onChange} />}
      {editing && <RxForm c={c} onClose={() => setEditing(false)} onSaved={(x) => { setEditing(false); onChange(x); }} />}
    </div>
  );
}

function RxForm({ c, onClose, onSaved }: { c: CaseView; onClose: () => void; onSaved: (c: CaseView) => void }) {
  const { t, fail, toast } = useApp();
  const [x, setX] = useState({ product_type: c.product_type, material: c.material ?? '', shade: c.shade ?? '', teeth: c.teeth.join(', '), due_date: c.due_date?.slice(0, 10) ?? '', notes: c.notes ?? '' });
  const set = (k: keyof typeof x) => (e: { target: { value: string } }) => setX({ ...x, [k]: e.target.value });
  const locked = !['new', 'design'].includes(c.stage);
  return (
    <Dialog title={t('lc_editRx')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try {
          onSaved(await api<CaseView>(`/clinic/lab-cases/${c.id}/prescription`, { method: 'PUT', body: {
            product_type: x.product_type, material: x.material || null, shade: x.shade || null, teeth: x.teeth.split(/[,،\s]+/).filter(Boolean), due_date: x.due_date || null, notes: x.notes || null,
          } })); toast(t('saved'));
        } catch (err) { fail(err); }
      }}>
        <div className="row">
          <label className="lbl grow">{t('lw_product')}<select className="input" value={x.product_type} disabled={locked} onChange={set('product_type')}>
            {PRODUCTS.map((p) => <option key={p} value={p}>{t(`lp_${p}` as Key)}</option>)}</select></label>
          <label className="lbl grow">{t('lw_material')}<input className="input" value={x.material} onChange={set('material')} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('lab_teeth')}<input className="input ltr" value={x.teeth} onChange={set('teeth')} /></label>
          <label className="lbl grow">{t('lab_shade')}<input className="input ltr" value={x.shade} onChange={set('shade')} /></label>
          <label className="lbl grow">{t('lab_due')}<input className="input" type="date" value={x.due_date} onChange={set('due_date')} /></label>
        </div>
        <label className="lbl">{t('note')}<textarea className="input" rows={3} value={x.notes} onChange={set('notes')} /></label>
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
      </form>
    </Dialog>
  );
}

/** FR-PRT-05 */
function InvoiceForm({ c, onChange }: { c: CaseView; onChange: (c: CaseView) => void }) {
  const { t, fail, toast } = useApp();
  const [amount, setAmount] = useState(c.cost ? String(c.cost) : '');
  const [ref, setRef] = useState(c.invoice_ref ?? '');
  const [file, setFile] = useState<File | null>(null);
  const pick = useRef<HTMLInputElement>(null);
  return (
    <form className="domain stack" onSubmit={async (e) => {
      e.preventDefault();
      try {
        const q = new URLSearchParams({ amount, ref, ...(file ? { name: file.name } : {}) });
        onChange(await rawPost<CaseView>(`/partner/cases/${c.id}/invoice?${q}`, file ?? new Blob([]), file?.type || 'application/octet-stream')); toast(t('saved'));
      } catch (x) { fail(x); }
    }}>
      <h3>{t('lc_invoice')}</h3>
      <p className="caption muted">{t('lc_invoiceHint')}</p>
      <div className="row wrap">
        <label className="lbl grow">{t('lc_amount')}<input className="input num" type="number" min={0} step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="lbl grow">{t('lc_invoiceRef')}<input className="input ltr" required value={ref} onChange={(e) => setRef(e.target.value)} /></label>
        <div className="lbl grow">{t('lsl_invoice')}
          <div className="row">
            <button type="button" className="btn btn-outline btn-sm" onClick={() => pick.current?.click()}><Icon name="upload" size="sm" />{t('lc_pickFile')}</button>
            <span className="caption muted">{file?.name ?? t('lc_noFile')}</span>
          </div>
          <input ref={pick} type="file" hidden accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </div>
      </div>
      <div className="row end"><button className="btn btn-ink btn-sm">{t('lc_attachInvoice')}</button></div>
    </form>
  );
}

function Flow({ side, c, flow, onChange }: { side: Side; c: CaseView; flow: boolean; onChange: (c: CaseView) => void }) {
  const { t, locale, fail, toast, readOnly } = useApp();
  const label = useStepLabel();
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState<FileRow | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const designs = c.files.filter((f) => f.slot === 'design');
  const canDesign = flow && !readOnly && ['new', 'design', 'approval'].includes(c.stage) && (side === 'partner' || !c.partner_id);
  const call = async (path: string, body: unknown) => {
    setBusy(true);
    try { onChange(await api<CaseView>(`${pathOf(side, c.id)}${path}`, { method: 'POST', body })); toast(t('saved')); } catch (x) { fail(x); } finally { setBusy(false); }
  };
  const download = async (f: FileRow) => {
    try { const b = await fetchBlob(`${pathOf(side, c.id)}/files/${f.id}`); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = f.name; a.click(); } catch (x) { fail(x); }
  };
  return (
    <div className="stack">
      <div className="domain">
        <div className="row"><h3 className="grow">{t('lc_designs')}</h3>
          {canDesign && <>
            <input ref={fileRef} type="file" hidden onChange={async (e) => {
              const f = e.target.files?.[0]; if (!f) return;
              setBusy(true);
              try { onChange((await rawPost<{ case: CaseView }>(`${pathOf(side, c.id)}/files?${new URLSearchParams({ slot: 'design', name: f.name })}`, f, f.type)).case); toast(t('saved')); }
              catch (x) { fail(x); } finally { setBusy(false); e.target.value = ''; }
            }} />
            <button className="btn btn-sm btn-ink" disabled={busy} onClick={() => fileRef.current?.click()}><Icon name="plus" size="sm" />{t('lc_uploadDesign')}</button>
          </>}
        </div>
        {designs.length === 0 ? <div className="muted small">{t('lc_noDesign')}</div> : (
          <ul className="stack" style={{ gap: 8, listStyle: 'none', padding: 0, margin: 0 }}>{designs.map((d) => (
            <li key={d.id} className={`design-v ${d.review ?? 'old'}`}>
              <div className="row small wrap">
                <b className="num">{t('lc_version')}{d.version}</b>
                <span className="grow">{d.name} <span className="muted">· {d.uploaded_by_name} · {fmtDate(d.created_at, locale)}</span></span>
                {d.review && <span className={`chip ${d.review === 'approved' ? 'chip-mint' : d.review === 'rejected' ? 'chip-danger' : 'chip-warning'}`}>{t(`lc_review_${d.review}` as Key)}</span>}
                <button className="btn btn-sm btn-outline" onClick={() => download(d)}>{t('lc_download')}</button>
              </div>
              {d.review_note && <p className="small muted" style={{ margin: '4px 0 0' }}>“{d.review_note}”</p>}
              {side === 'clinic' && flow && !readOnly && d.review === 'pending' && c.stage === 'approval' && (
                <div className="row end" style={{ marginTop: 8 }}>
                  <button className="btn btn-sm btn-outline danger-t" disabled={busy} onClick={() => setRejecting(d)}>{t('lc_reject')}</button>
                  <button className="btn btn-sm btn-ink" disabled={busy} onClick={() => call(`/designs/${d.id}/review`, { decision: 'approved' })}><Icon name="check" size="sm" />{t('lc_approve')}</button>
                </div>
              )}
            </li>
          ))}</ul>
        )}
      </div>

      <div className="domain">
        <h3>{t('lc_checklist')}</h3>
        {['new', 'design', 'approval'].includes(c.stage) && c.steps.some((s) => s.kind === 'design') && <p className="caption muted">{t('lc_noProductionYet')}</p>}
        <ol className="checklist">{c.steps.map((s) => {
          const can = flow && !readOnly && c.stage === 'production' && s.kind === 'production' && (side === 'partner' || !c.partner_id || true);
          return (
            <li key={s.id} className={s.done_at ? 'done' : ''}>
              <label className="row small">
                <input type="checkbox" checked={!!s.done_at} disabled={!can || busy} onChange={() => call(`/steps/${s.id}`, { done: !s.done_at })} />
                <span className="grow">{label(s.name)} {s.kind === 'design' && <span className="chip chip-violet">{t('lstep_kind_design')}</span>}</span>
                {s.done_at && <span className="caption muted">{s.done_by_name} · {t(`lc_party_${s.party ?? 'system'}` as Key)} · {fmtDate(s.done_at, locale)}</span>}
              </label>
            </li>
          );
        })}</ol>
      </div>
      {rejecting && <RejectDialog onClose={() => setRejecting(null)} onReject={async (note) => { await call(`/designs/${rejecting.id}/review`, { decision: 'rejected', note }); setRejecting(null); }} />}
    </div>
  );
}

function RejectDialog({ onClose, onReject }: { onClose: () => void; onReject: (note: string) => void }) {
  const { t } = useApp();
  const [note, setNote] = useState('');
  return (
    <Dialog title={t('lc_reject')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); onReject(note); }}>
        <label className="lbl">{t('lc_rejectWhat')}<textarea className="input" rows={3} required value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row end"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('lc_reject')}</button></div>
      </form>
    </Dialog>
  );
}

/** FR-LCM-01..04 */
function Talk({ side, c, onChange }: { side: Side; c: CaseView; onChange: (c: CaseView) => void }) {
  const { t, locale, fail, readOnly, me } = useApp();
  const [body, setBody] = useState('');
  const [tooth, setTooth] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  const [mentionLab, setMentionLab] = useState(false);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [pin, setPin] = useState<{ file_id: string; x: number; y: number } | null>(null);
  const [pinning, setPinning] = useState(false);
  const [voice, setVoice] = useState<Blob | null>(null);
  const [rec, setRec] = useState<MediaRecorder | null>(null);
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [summary, setSummary] = useState<{ summary: string; open_items: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const chunks = useRef<Blob[]>([]);
  useEffect(() => {
    if (side === 'clinic') api<typeof people>('/clinic/lab/people').then((p) => setPeople(p.filter((x) => x.id !== me?.user.id))).catch(() => undefined);
    else setPeople(c.followers.map((f) => ({ id: f.user_id, name: f.name })));
  }, [c.id]);
  const pictures = c.files.filter((f) => f.mime.startsWith('image/'));
  const fileName = (id: string) => c.files.find((f) => f.id === id)?.name ?? '';
  const mine = (m: CommentRow) => m.party === side;

  const record = async () => {
    if (rec) { rec.stop(); return; }
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(st);
      chunks.current = [];
      r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      r.onstop = () => { setVoice(new Blob(chunks.current, { type: (r.mimeType || 'audio/webm').split(';')[0] })); st.getTracks().forEach((x) => x.stop()); setRec(null); };
      r.start(); setRec(r);
    } catch (x) { fail(x); }
  };
  const send = async () => {
    setBusy(true);
    try {
      let voiceId: string | null = null;
      if (voice) voiceId = (await rawPost<{ id: string }>(`${pathOf(side, c.id)}/files?${new URLSearchParams({ slot: 'voice', name: `voice-${Date.now()}.webm` })}`, voice, voice.type)).id;
      const v = await api<CaseView>(`${pathOf(side, c.id)}/comments`, { method: 'POST', body: {
        body, tooth: tooth || null, pin, mentions, ...(side === 'clinic' ? { mention_partner: mentionLab } : {}), voice_file_id: voiceId,
      } });
      onChange(v); setBody(''); setTooth(''); setMentions([]); setMentionLab(false); setPin(null); setVoice(null);
    } catch (x) { fail(x); } finally { setBusy(false); }
  };
  const play = async (fileId: string) => {
    try { const b = await fetchBlob(`${pathOf(side, c.id)}/files/${fileId}`); new Audio(URL.createObjectURL(b)).play(); } catch (x) { fail(x); }
  };

  return (
    <div className="stack">
      <div className="row">
        <span className="grow" />
        <button className="btn btn-sm btn-outline" disabled={busy || c.comments.length === 0} onClick={async () => {
          setBusy(true);
          try { setSummary(await api(`${pathOf(side, c.id)}/summary`, { method: 'POST', body: {} })); } catch (x) { fail(x); } finally { setBusy(false); }
        }}><Icon name="ai-spark" size="sm" />{t('lc_summary')}</button>
      </div>
      {summary && (
        <div className="banner small"><div className="stack" style={{ gap: 6 }}>
          <span>{summary.summary}</span>
          {summary.open_items.length > 0 && <div><b>{t('lc_openItems')}:</b><ul style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>{summary.open_items.map((o, i) => <li key={i}>{o}</li>)}</ul></div>}
        </div></div>
      )}

      {c.comments.length === 0 ? <div className="empty">{t('lc_noComments')}</div> : (
        <ul className="thread">{c.comments.map((m) => {
          // The other side's words arrive translated; the original is one click away (FR-LCM-03).
          const translated = !mine(m) && !!m.translation && m.lang !== locale;
          const showOrig = shown[m.id] ?? !translated;
          const text = showOrig ? m.body : m.translation!;
          return (
            <li key={m.id} className={`msg ${m.party}${mine(m) ? ' mine' : ''}`}>
              <div className="row caption">
                <b>{m.author_name}</b><span className="chip">{t(`lc_party_${m.party}` as Key)}</span>
                {m.tooth && <span className="chip chip-blue num">{m.tooth}</span>}
                <span className="grow muted">{fmtDate(m.created_at, locale)} {new Date(m.created_at).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' })}</span>
              </div>
              {text && <p style={{ margin: '4px 0', whiteSpace: 'pre-wrap' }} dir="auto">{text}</p>}
              <div className="row caption wrap">
                {m.voice_file_id && <button className="btn btn-sm btn-outline" onClick={() => play(m.voice_file_id!)}><Icon name="play" size="sm" />{t('lsl_voice')}</button>}
                {m.pin && <span className="muted">📍 {t('lc_pinned')} {fileName(m.pin.file_id)} <span className="num">({Math.round(m.pin.x * 100)}%, {Math.round(m.pin.y * 100)}%)</span></span>}
                {m.mention_partner && <span className="chip chip-violet">@{t('lc_party_partner')}</span>}
                {m.mentions.length > 0 && <span className="muted">@ {m.mentions.map((id) => people.find((p) => p.id === id)?.name ?? (id === me?.user.id ? me.user.name : '…')).join('، ')}</span>}
                {m.translation && (
                  <button className="linkish" onClick={() => setShown({ ...shown, [m.id]: !showOrig })}>
                    {showOrig ? t('lc_showTranslation') : t('lc_showOriginal')}
                  </button>
                )}
              </div>
            </li>
          );
        })}</ul>
      )}

      {!readOnly && (
        <form className="domain stack" onSubmit={(e) => { e.preventDefault(); if (body.trim() || voice) send(); }}>
          <textarea className="input" rows={2} placeholder={t('lc_comment')} value={body} onChange={(e) => setBody(e.target.value)} dir="auto" />
          <div className="row wrap small">
            <select className="input input-sm" aria-label={t('lc_tooth')} value={tooth} onChange={(e) => setTooth(e.target.value)} style={{ width: 'auto' }}>
              <option value="">{t('lc_noTooth')}</option>{c.teeth.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            {pictures.length > 0 && <button type="button" className={`btn btn-sm ${pin ? 'btn-ink' : 'btn-outline'}`} onClick={() => setPinning(true)}>📍 {pin ? fileName(pin.file_id) : t('lc_pin')}</button>}
            {people.length > 0 && (
              <select className="input input-sm" aria-label={t('lc_mention')} value="" style={{ width: 'auto' }} onChange={(e) => e.target.value && !mentions.includes(e.target.value) && setMentions([...mentions, e.target.value])}>
                <option value="">@ {t('lc_mention')}</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
            {mentions.map((id) => <button type="button" key={id} className="chip chip-blue" onClick={() => setMentions(mentions.filter((x) => x !== id))}>@{people.find((p) => p.id === id)?.name} ×</button>)}
            {side === 'clinic' && c.partner_id && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={mentionLab} onChange={(e) => setMentionLab(e.target.checked)} />{t('lc_mentionLab')}</label>}
            {typeof MediaRecorder !== 'undefined' && (
              <button type="button" className={`btn btn-sm ${rec ? 'btn-danger' : 'btn-outline'}`} aria-pressed={!!rec} onClick={record}>
                <Icon name="mic" size="sm" />{rec ? t('lc_stopRec') : voice ? t('lc_voiceReady') : t('lc_record')}
              </button>
            )}
            <span className="grow" />
            <button className="btn btn-sm btn-ink" disabled={busy || (!body.trim() && !voice)}>{t('lc_send')}</button>
          </div>
        </form>
      )}
      {pinning && <PinPicker side={side} caseId={c.id} pictures={pictures} onClose={() => setPinning(false)} onPick={(p) => { setPin(p); setPinning(false); }} />}
    </div>
  );
}

function PinPicker({ side, caseId, pictures, onClose, onPick }: { side: Side; caseId: string; pictures: FileRow[]; onClose: () => void; onPick: (p: { file_id: string; x: number; y: number }) => void }) {
  const { t, fail } = useApp();
  const [file, setFile] = useState(pictures[0]?.id ?? '');
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return;
    let u = '';
    fetchBlob(`${pathOf(side, caseId)}/files/${file}`).then((b) => { u = URL.createObjectURL(b); setUrl(u); }).catch(fail);
    return () => { if (u) URL.revokeObjectURL(u); };
  }, [file]);
  return (
    <Dialog title={t('lc_pin')} onClose={onClose} wide>
      <div className="stack">
        <select className="input" value={file} onChange={(e) => setFile(e.target.value)}>{pictures.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
        <p className="caption muted">{t('lc_pinHint')}</p>
        {url && <img src={url} alt="" className="pin-pick" onClick={(e) => {
          const r = (e.target as HTMLImageElement).getBoundingClientRect();
          onPick({ file_id: file, x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) });
        }} />}
      </div>
    </Dialog>
  );
}

function History({ c }: { c: CaseView }) {
  const { t, locale } = useApp();
  const label = useStepLabel();
  const detail = (e: EventRow) => {
    const d = e.detail ?? {};
    if (e.kind === 'stage' || e.kind === 'status') return d.to ? `${d.from ? t(`lst_${d.from}` as Key) + ' ← ' : ''}${t(`lst_${d.to}` as Key)}`.replace(' ← ', locale === 'ar' ? ' ← ' : ' → ') : '';
    if (e.kind === 'upload' || e.kind === 'download') return `${t(`lsl_${d.slot}` as Key)} · ${d.name}${d.version > 1 ? ` (${t('lc_version')}${d.version})` : ''}`;
    if (e.kind.startsWith('step_')) return label(d.step);
    if (e.kind === 'assigned' || e.kind === 'unassigned') return d.partner ?? '';
    if (e.kind === 'invoice') return `${d.ref} · ${d.amount}`;
    if (e.kind.startsWith('design_')) return `${t('lc_version')}${d.version}`;
    if (e.kind.startsWith('file_')) return d.name ?? '';
    return '';
  };
  return (
    <ol className="steps">{[...c.events].reverse().map((e, i) => (
      <li key={i} className="row small">
        <span className={`chip ${e.party === 'partner' ? 'chip-violet' : ''}`}>{t(`lc_party_${e.party}` as Key)}</span>
        <span className="grow"><b>{e.by_name}</b> {t(`lev_${e.kind}` as Key)} <span className="muted">{detail(e)}</span>{e.note && <span className="muted"> — {e.note}</span>}</span>
        <span className="muted num" style={{ whiteSpace: 'nowrap' }}>{fmtDate(e.at, locale)} {new Date(e.at).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' })}</span>
      </li>
    ))}</ol>
  );
}
