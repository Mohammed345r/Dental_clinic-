/**
 * The patient's images (FRD 6.2, 6.3): upload from the computer or phone camera, a timeline, and a
 * viewer with zoom, brightness/contrast, invert, measurement in mm, calibration, annotations and
 * side-by-side comparison of two dates (FR-CLD-03). Radiographs are read by the AI layer (FR-AIX-01..03):
 * proposed findings are drawn on the image and nothing reaches the chart until the dentist accepts it;
 * the quality check (FR-IQC-01) suggests a retake, which is uploaded linked to the original.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent as RWheelEvent } from 'react';
import { api, ApiError, session } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import type { Patient } from '../PatientFile';
import { ChairCapture } from '../Devices';
import { MESH_FORMATS, MeshView } from './MeshView';
import { CasePackageDialog } from './CasePackage';

export const KINDS = ['bitewing', 'periapical', 'panoramic', 'cephalometric', 'intraoral_photo', 'extraoral_photo', 'cbct', 'scan', 'other'] as const;
type Ann =
  | { type: 'line' | 'arrow'; id: string; x1: number; y1: number; x2: number; y2: number; label?: string }
  | { type: 'text'; id: string; x: number; y: number; label: string };
export interface Img {
  id: string; patient_id: string; kind: string; taken_at: string; teeth: number[]; original_name: string; format: string; bytes: number;
  width: number | null; height: number | null; pixel_spacing_mm: number | null; branch: string; source: string; device: string | null;
  dicom: Record<string, string | number> | null; annotations: Ann[]; note: string | null; has_preview: boolean; uploaded_by_name: string | null;
  urls: { original: string; preview?: string; thumb?: string };
  ai_status: 'pending' | 'done' | 'failed' | 'unavailable' | null; quality: Quality | null; retake_of: string | null; findings_open: number;
}
interface Quality { issues: { code: string; severity: 'minor' | 'retake'; note: string }[]; retake_suggested: boolean }
const FKINDS = ['caries', 'bone_loss', 'periapical_lesion', 'calculus', 'restoration', 'crown', 'root_canal', 'implant', 'missing'] as const;
const SURF = ['M', 'O', 'D', 'B', 'L'] as const;
const RADIOGRAPH = ['bitewing', 'periapical', 'panoramic', 'cephalometric'];
type Box = { x: number; y: number; w: number; h: number };
interface Finding {
  id: string; kind: string; tooth: string | null; surfaces: string[]; box: Box; confidence: number | null; severity: string | null; note: string | null;
  source: 'ai' | 'dentist'; status: 'proposed' | 'accepted' | 'rejected'; edited: boolean; decided_by_name: string | null; chart_entry_ids: string[];
}

async function uploadFile(patientId: string, f: File, kind: string, retakeOf?: string) {
  const q = new URLSearchParams({ name: f.name, ...(kind ? { kind } : {}), ...(retakeOf ? { retake_of: retakeOf } : {}), client_ref: `web-${f.name}-${f.size}-${f.lastModified}` });
  const res = await fetch(`/v1/clinic/patients/${patientId}/images?${q}`, {
    method: 'POST', body: f,
    headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${session.token}`, ...(session.branch ? { 'x-branch-id': session.branch } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText, data.details);
  return data as Img & { duplicate: boolean };
}

export function ImagingTab({ patient }: { patient: Patient }) {
  const { t, fail, toast, readOnly, locale, can } = useApp();
  const [list, setList] = useState<Img[] | null>(null);
  const [kind, setKind] = useState('');
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [open, setOpen] = useState<string[] | null>(null);
  const [drag, setDrag] = useState(false);
  const [pkg, setPkg] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const load = () => api<Img[]>(`/clinic/patients/${patient.id}/images`).then(setList).catch(fail);
  useEffect(() => { load(); }, [patient.id]);
  // Readings finish in the background: refresh until none is pending.
  useEffect(() => {
    if (!list?.some((i) => i.ai_status === 'pending')) return;
    const h = setTimeout(load, 3000); return () => clearTimeout(h);
  }, [list]);

  async function send(files: FileList | File[] | null) {
    const arr = Array.from(files ?? []);
    if (!arr.length) return;
    setBusy({ done: 0, total: arr.length });
    let dup = 0;
    for (const [i, f] of arr.entries()) {
      try { if ((await uploadFile(patient.id, f, kind)).duplicate) dup++; } catch (x) { fail(x); }
      setBusy({ done: i + 1, total: arr.length });
    }
    setBusy(null);
    toast(dup ? `${t('img_uploaded')} · ${t('img_dupSkipped')} ${dup}` : t('img_uploaded'));
    load();
  }

  const groups = useMemo(() => {
    const m = new Map<string, Img[]>();
    for (const i of list ?? []) { const k = i.taken_at.slice(0, 10); m.set(k, [...(m.get(k) ?? []), i]); }
    return [...m.entries()];
  }, [list]);
  const toggle = (id: string) => setPicked((p) => p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-40));

  return (
    <section className="card stack" aria-labelledby="img-t"
      onDragOver={(e) => { if (!readOnly) { e.preventDefault(); setDrag(true); } }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (!readOnly) send(e.dataTransfer.files); }}>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <h2 className="card-t grow" id="img-t">{t('tab_imaging')}</h2>
        {picked.length === 2 && <button className="btn btn-ink btn-sm" onClick={() => setOpen(picked)}>{t('img_compare')}</button>}
        {picked.length > 0 && can('IMG-SCAN') && !readOnly && <button className="btn btn-outline btn-sm" onClick={() => setPkg(true)}><Icon name="supplies" size="sm" />{t('cp_title')} <span className="num">({picked.length})</span></button>}
        {picked.length > 0 && <button className="btn btn-sm" onClick={() => setPicked([])}>{t('cancel')}</button>}
        {can('IMG-BRIDGE') && <ChairCapture patientId={patient.id} onCapture={load} />}
        <select className="input" style={{ width: 170 }} value={kind} onChange={(e) => setKind(e.target.value)} aria-label={t('img_kind')} disabled={readOnly}>
          <option value="">{t('img_kindAuto')}</option>
          {KINDS.map((k) => <option key={k} value={k}>{t(`ik_${k}` as Key)}</option>)}
        </select>
        <button className="btn btn-outline btn-sm" disabled={readOnly || !!busy} onClick={() => camRef.current?.click()}><Icon name="clinical-records" size="sm" />{t('img_camera')}</button>
        <button className="btn btn-ink btn-sm" disabled={readOnly || !!busy} onClick={() => fileRef.current?.click()}><Icon name="plus" size="sm" />{t('img_upload')}</button>
        <input ref={fileRef} type="file" hidden multiple accept=".dcm,.dicom,image/jpeg,image/png,image/tiff,.tif,.tiff,.stl,.ply,.obj" onChange={(e) => { send(e.target.files); e.target.value = ''; }} />
        <input ref={camRef} type="file" hidden accept="image/*" capture="environment" onChange={(e) => { send(e.target.files); e.target.value = ''; }} />
      </div>
      {busy && <div className="stack" style={{ gap: 6 }}><span className="caption muted">{t('img_uploading')} <bdi dir="ltr" className="num">{busy.done} / {busy.total}</bdi></span>
        <div className="meter"><i style={{ width: `${(busy.done / busy.total) * 100}%` }} /></div></div>}
      <div className={`img-drop ${drag ? 'on' : ''}`} hidden={!drag && (list?.length ?? 0) > 0}>
        <Icon name="cloud-sync" size="lg" /><b>{t('img_dropHere')}</b><span className="caption muted">{t('img_formats')}</span>
      </div>
      {picked.length === 1 && <p className="caption muted" style={{ margin: 0 }}>{t(can('IMG-SCAN') ? 'img_pickMore' : 'img_pickSecond')}</p>}
      {groups.map(([day, imgs]) => (
        <div key={day} className="stack" style={{ gap: 8 }}>
          <h3 className="caption muted" style={{ margin: 0 }}>{fmtDate(day, locale)}</h3>
          <div className="img-grid">
            {imgs.map((i) => (
              <div key={i.id} className={`img-tile ${picked.includes(i.id) ? 'picked' : ''}`}>
                <button type="button" className="img-open" onClick={() => picked.length ? toggle(i.id) : setOpen([i.id])} aria-label={`${t(`ik_${i.kind}` as Key)} ${i.original_name}`}>
                  {i.urls.thumb ? <img src={i.urls.thumb} alt="" loading="lazy" /> : <span className="img-ph"><Icon name={i.format === 'stl' || i.format === 'ply' || i.format === 'obj' ? 'tooth' : 'clinical-records'} size="lg" /><span className="caption ltr">{i.format.toUpperCase()}</span></span>}
                </button>
                <label className="img-pick" title={t('img_compare')}><input type="checkbox" checked={picked.includes(i.id)} onChange={() => toggle(i.id)} aria-label={`${t('img_compare')} ${i.original_name}`} /></label>
                <div className="img-meta"><span className="chip">{t(`ik_${i.kind}` as Key)}</span>
                  <span className="row" style={{ gap: 4 }}>
                    {i.quality?.retake_suggested && <span className="chip chip-warning" title={t('qc_retakeSuggested')}>{t('qc_retake')}</span>}
                    {i.ai_status === 'pending' && <span className="chip" title={t('aix_pending')}><Icon name="ai-spark" size="sm" />…</span>}
                    {i.findings_open > 0 && <span className="chip chip-violet" title={t('aix_open')}><Icon name="ai-spark" size="sm" /><span className="num">{i.findings_open}</span></span>}
                    {i.teeth.length > 0 && <span className="caption num">{i.teeth.join(' ')}</span>}
                  </span></div>
              </div>
            ))}
          </div>
        </div>
      ))}
      {list && !list.length && !drag && null}
      {pkg && list && <CasePackageDialog patientId={patient.id} imgs={picked.map((id) => list.find((x) => x.id === id)!).filter(Boolean)} onClose={() => { setPkg(false); setPicked([]); }} />}
      {open && list && <Viewer imgs={open.map((id) => list.find((x) => x.id === id)!).filter(Boolean)} onClose={() => { setOpen(null); setPicked([]); }} onChanged={load} />}
    </section>
  );
}

type Tool = 'pan' | 'line' | 'arrow' | 'text' | 'calibrate' | 'finding';

function Viewer({ imgs, onClose, onChanged }: { imgs: Img[]; onClose: () => void; onChanged: () => void }) {
  const { t, can, readOnly } = useApp();
  const [tool, setTool] = useState<Tool>('pan');
  const [adj, setAdj] = useState({ b: 100, c: 100, inv: false });
  const [active, setActive] = useState(imgs[0].id);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, []);
  const tools: [Tool, Key, string][] = [['pan', 'img_pan', 'move'], ['line', 'img_measure', 'ruler'], ['arrow', 'img_arrow', 'arrow'], ['text', 'img_text', 'text'], ['calibrate', 'img_calibrate', 'target'],
    ...(can('IMG-AIX') && !readOnly ? [['finding', 'aix_mark', 'ai-spark'] as [Tool, Key, string]] : [])];
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={t('img_viewer')}>
      <div className="viewer-bar">
        {imgs.every((i) => MESH_FORMATS.has(i.format)) ? <span className="grow" /> : <>
        <div className="seg dark" role="radiogroup" aria-label={t('img_tools')}>
          {tools.map(([k, label, icon]) => (
            <button key={k} type="button" role="radio" aria-checked={tool === k} className={tool === k ? 'on' : ''} onClick={() => setTool(k)} title={t(label)}>
              <Icon name={icon} size="sm" /><span>{t(label)}</span>
            </button>
          ))}
        </div>
        <label className="vslider">{t('img_brightness')}<input type="range" min={30} max={250} value={adj.b} onChange={(e) => setAdj({ ...adj, b: +e.target.value })} /></label>
        <label className="vslider">{t('img_contrast')}<input type="range" min={30} max={300} value={adj.c} onChange={(e) => setAdj({ ...adj, c: +e.target.value })} /></label>
        <button type="button" className={`btn btn-sm ${adj.inv ? 'btn-ink' : 'btn-outline-dark'}`} aria-pressed={adj.inv} onClick={() => setAdj({ ...adj, inv: !adj.inv })}>{t('img_invert')}</button>
        <button type="button" className="btn btn-sm btn-outline-dark" onClick={() => setAdj({ b: 100, c: 100, inv: false })}>{t('img_reset')}</button>
        <span className="grow" /></>}
        <button type="button" className="btn btn-sm btn-outline-dark" onClick={onClose} aria-label={t('close')}>✕</button>
      </div>
      <div className={`viewer-panes n${imgs.length}`}>
        {imgs.map((i) => <Pane key={i.id} img={i} tool={tool} adj={adj} active={active === i.id} onFocus={() => setActive(i.id)} onChanged={onChanged} onRemoved={() => { onChanged(); onClose(); }} />)}
      </div>
    </div>
  );
}

const fs_ = (s: number) => 13 / s;
const dist = (a: { x1: number; y1: number; x2: number; y2: number }) => Math.hypot(a.x2 - a.x1, a.y2 - a.y1);
const uid = () => Math.random().toString(36).slice(2, 9);

function Pane({ img, tool, adj, active, onFocus, onChanged, onRemoved }: {
  img: Img; tool: Tool; adj: { b: number; c: number; inv: boolean }; active: boolean; onFocus: () => void; onChanged: () => void; onRemoved: () => void;
}) {
  const { t, fail, toast, readOnly, locale, can } = useApp();
  const W = img.width ?? 1000, H = img.height ?? 1000;
  const aix = can('IMG-AIX') && img.has_preview;
  const [finds, setFs] = useState<Finding[] | null>(null);
  const [ai, setAi] = useState({ status: img.ai_status, quality: img.quality });
  const [showAi, setShowAi] = useState(true);
  const [hot, setHot] = useState<string | null>(null);
  const [form, setForm] = useState<null | { id?: string; box: Box; kind: string; tooth: string; surfaces: string[] }>(null);
  const retakeRef = useRef<HTMLInputElement>(null);
  async function loadAi() {
    if (!aix) return;
    const [i, f] = await Promise.all([api<Img>(`/clinic/images/${img.id}`), api<Finding[]>(`/clinic/images/${img.id}/findings`)]);
    setAi({ status: i.ai_status, quality: i.quality }); setFs(f);
  }
  useEffect(() => { loadAi().catch(fail); }, [img.id]);
  useEffect(() => {
    if (ai.status !== 'pending') return;
    const h = setTimeout(() => loadAi().catch(() => {}), 2500); return () => clearTimeout(h);
  }, [ai.status, finds]);
  async function decide(f: Finding, body: Record<string, unknown>) {
    try {
      const r = await api<Finding>(`/clinic/findings/${f.id}`, { method: 'PATCH', body });
      if (r.status === 'accepted' && f.status !== 'accepted') toast(r.chart_entry_ids.length ? t('aix_charted') : t('aix_accepted'));
      await loadAi(); onChanged();
    } catch (x) { fail(x); }
  }
  async function saveForm() {
    if (!form) return;
    const body = { kind: form.kind, tooth: form.tooth.trim() || null, surfaces: form.surfaces, box: form.box };
    try {
      if (form.id) await api(`/clinic/findings/${form.id}`, { method: 'PATCH', body });
      else { const r = await api<Finding>(`/clinic/images/${img.id}/findings`, { method: 'POST', body }); toast(r.chart_entry_ids.length ? t('aix_charted') : t('saved')); }
      setForm(null); await loadAi(); onChanged();
    } catch (x) { fail(x); }
  }
  async function reread() {
    try { await api(`/clinic/images/${img.id}/analyze`, { method: 'POST', body: {} }); setAi((a) => ({ ...a, status: 'pending' })); } catch (x) { fail(x); }
  }
  async function retake(file: File | undefined) {
    if (!file) return;
    try { await uploadFile(img.patient_id, file, img.kind, img.id); toast(t('qc_retakeSaved')); onChanged(); } catch (x) { fail(x); }
  }
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const [anns, setAnns] = useState<Ann[]>(img.annotations ?? []);
  const [spacing, setSpacing] = useState(img.pixel_spacing_mm);
  const [draft, setDraft] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [meta, setMeta] = useState({ kind: img.kind, teeth: img.teeth.join(' '), note: img.note ?? '', taken: img.taken_at.slice(0, 10) });
  const [ask, setAsk] = useState<null | { kind: 'text'; x: number; y: number } | { kind: 'calibrate'; px: number } | { kind: 'remove' }>(null);
  const [askVal, setAskVal] = useState('');
  const drag = useRef<{ px: number; py: number; vx: number; vy: number } | null>(null);
  const dirty = useRef(false);

  // Fit to the pane on open.
  useEffect(() => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const s = Math.min(r.width / W, r.height / H) * 0.96;
    setView({ s, x: (r.width - W * s) / 2, y: (r.height - H * s) / 2 });
  }, [img.id]);

  const toImg = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.x) / view.s, y: (e.clientY - r.top - view.y) / view.s };
  };
  function wheel(e: RWheelEvent) {
    const r = box.current!.getBoundingClientRect();
    const k = Math.exp(-e.deltaY * 0.0015), s = Math.min(Math.max(view.s * k, 0.05), 20);
    const cx = e.clientX - r.left, cy = e.clientY - r.top;
    setView({ s, x: cx - ((cx - view.x) / view.s) * s, y: cy - ((cy - view.y) / view.s) * s });
  }
  function down(e: RPointerEvent) {
    onFocus();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (tool === 'pan') { drag.current = { px: e.clientX, py: e.clientY, vx: view.x, vy: view.y }; return; }
    const p = toImg(e);
    if (tool === 'text') { if (!readOnly) { setAsk({ kind: 'text', x: p.x, y: p.y }); setAskVal(''); } return; }
    setDraft({ x1: p.x, y1: p.y, x2: p.x, y2: p.y });
  }
  function move(e: RPointerEvent) {
    if (drag.current) { const d = drag.current; setView((v) => ({ ...v, x: d.vx + e.clientX - d.px, y: d.vy + e.clientY - d.py })); return; }
    if (draft) { const p = toImg(e); setDraft({ ...draft, x2: p.x, y2: p.y }); }
  }
  function up() {
    drag.current = null;
    if (!draft) return;
    const d = draft; setDraft(null);
    if (dist(d) * view.s < 6) return;
    if (tool === 'calibrate') { setAsk({ kind: 'calibrate', px: dist(d) }); setAskVal(''); return; }
    if (tool === 'finding') {
      const b = { x: Math.max(0, Math.min(d.x1, d.x2)), y: Math.max(0, Math.min(d.y1, d.y2)), w: Math.abs(d.x2 - d.x1), h: Math.abs(d.y2 - d.y1) };
      setForm({ box: { x: Math.round(b.x), y: Math.round(b.y), w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)) }, kind: 'caries', tooth: img.teeth[0] ? String(img.teeth[0]) : '', surfaces: [] });
      return;
    }
    if (tool === 'line' || tool === 'arrow') { setAnns((a) => [...a, { type: tool, id: uid(), ...d }]); dirty.current = true; }
  }
  const mm = (px: number) => spacing ? `${(px * spacing).toFixed(1)} ${t('mmUnit')}` : `${Math.round(px)} px`;

  async function save(extra: Record<string, unknown> = {}) {
    try {
      const teeth = meta.teeth.split(/[\s,،]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n));
      await api(`/clinic/images/${img.id}`, { method: 'PATCH', body: { annotations: anns, kind: meta.kind, teeth, note: meta.note || null, taken_at: meta.taken, ...extra } });
      dirty.current = false; toast(t('saved')); onChanged();
    } catch (x) { fail(x); }
  }
  async function answer() {
    if (!ask) return;
    if (ask.kind === 'text' && askVal.trim()) { setAnns((a) => [...a, { type: 'text', id: uid(), x: ask.x, y: ask.y, label: askVal.trim() }]); dirty.current = true; }
    if (ask.kind === 'calibrate' && Number(askVal) > 0) { const s = Number(askVal) / ask.px; setSpacing(s); await save({ pixel_spacing_mm: Number(s.toFixed(5)) }); }
    if (ask.kind === 'remove' && askVal.trim().length >= 3) {
      try { await api(`/clinic/images/${img.id}?reason=${encodeURIComponent(askVal.trim())}`, { method: 'DELETE' }); toast(t('img_removed')); onRemoved(); } catch (x) { fail(x); }
    }
    setAsk(null);
  }

  const sw = 2 / view.s, fs = 14 / view.s;
  const filter = `brightness(${adj.b}%) contrast(${adj.c}%)${adj.inv ? ' invert(1)' : ''}`;
  return (
    <div className={`pane ${active ? 'active' : ''}`}>
      {MESH_FORMATS.has(img.format) ? <div className="stage" onPointerDown={onFocus}><MeshView url={img.urls.original} format={img.format} label={`${t(`ik_${img.kind}` as Key)} ${fmtDate(img.taken_at, locale)}`} /></div> :
      <div ref={box} className={`stage tool-${tool}`} onWheel={wheel} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="layer" style={{ width: W, height: H, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
          {img.urls.preview
            ? <img src={img.urls.preview} alt={`${t(`ik_${img.kind}` as Key)} ${fmtDate(img.taken_at, locale)}`} draggable={false} style={{ width: W, height: H, filter }} />
            : <div className="noprev" style={{ width: W, height: H }}><Icon name="clinical-records" size="lg" /><span>{t('img_noPreview')}</span></div>}
          <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="ann" aria-hidden="true">
            <defs><marker id={`ah-${img.id}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#facc15" /></marker></defs>
            {aix && showAi && (finds ?? []).filter((f) => f.status !== 'rejected').map((f) => (
              <g key={f.id} className={`fnd fnd-${f.status} ${hot === f.id ? 'hot' : ''}`}>
                <rect x={f.box.x} y={f.box.y} width={f.box.w} height={f.box.h} strokeWidth={sw * (hot === f.id ? 2 : 1)} rx={4 / view.s} />
                <text x={f.box.x} y={f.box.y - 5 / view.s} fontSize={fs_(view.s)} className="fnd-t">{f.tooth ? `${f.tooth} · ` : ''}{t(`fk_${f.kind}` as Key)}</text>
              </g>
            ))}
            {draft && tool === 'finding' && <rect className="fnd fnd-draft" x={Math.min(draft.x1, draft.x2)} y={Math.min(draft.y1, draft.y2)} width={Math.abs(draft.x2 - draft.x1)} height={Math.abs(draft.y2 - draft.y1)} strokeWidth={sw} />}
            {[...anns, ...(draft && tool !== 'finding' ? [{ type: tool === 'arrow' ? 'arrow' : 'line', id: 'draft', ...draft } as Ann] : [])].map((a) => a.type === 'text' ? (
              <text key={a.id} x={a.x} y={a.y} fontSize={fs * 1.1} className="ann-t">{a.label}</text>
            ) : (
              <g key={a.id}>
                <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} strokeWidth={sw} className={tool === 'calibrate' && a.id === 'draft' ? 'ann-cal' : 'ann-l'}
                  markerEnd={a.type === 'arrow' ? `url(#ah-${img.id})` : undefined} />
                {a.type === 'line' && <text x={(a.x1 + a.x2) / 2} y={(a.y1 + a.y2) / 2 - 6 / view.s} fontSize={fs} className="ann-t" textAnchor="middle">{mm(dist(a))}</text>}
              </g>
            ))}
          </svg>
        </div>
      </div>}
      <aside className="pane-side stack">
        <div className="row" style={{ gap: 8 }}>
          <select className="input input-sm grow" value={meta.kind} disabled={readOnly} onChange={(e) => setMeta({ ...meta, kind: e.target.value })} aria-label={t('img_kind')}>
            {KINDS.map((k) => <option key={k} value={k}>{t(`ik_${k}` as Key)}</option>)}
          </select>
          <input className="input input-sm" type="date" style={{ width: 150 }} value={meta.taken} disabled={readOnly} onChange={(e) => setMeta({ ...meta, taken: e.target.value })} aria-label={t('img_taken')} />
        </div>
        <label className="lbl">{t('img_teeth')}<input className="input input-sm ltr num" value={meta.teeth} placeholder="36 37" disabled={readOnly} onChange={(e) => setMeta({ ...meta, teeth: e.target.value })} /></label>
        <label className="lbl">{t('note')}<textarea className="input" rows={2} value={meta.note} disabled={readOnly} onChange={(e) => setMeta({ ...meta, note: e.target.value })} /></label>
        <div className="caption muted">
          {spacing ? <>{t('img_scale')} <span className="ltr num">{spacing.toFixed(4)} mm/px</span></> : t('img_noScale')}
          {' · '}<span className="num">{anns.length}</span> {t('img_marks')}
          {anns.length > 0 && !readOnly && <> · <button type="button" className="link" onClick={() => { setAnns((a) => a.slice(0, -1)); dirty.current = true; }}>{t('img_undo')}</button></>}
        </div>
        {aix && (RADIOGRAPH.includes(img.kind) || (finds?.length ?? 0) > 0) && (
          <section className="aix stack" aria-labelledby={`aix-${img.id}`}>
            <div className="row" style={{ gap: 8 }}>
              <Icon name="ai-spark" size="sm" /><b className="grow" id={`aix-${img.id}`}>{t('aix_title')}</b>
              <label className="row caption" style={{ gap: 4 }}><input type="checkbox" checked={showAi} onChange={(e) => setShowAi(e.target.checked)} />{t('aix_show')}</label>
            </div>
            {ai.quality && ai.quality.issues.length > 0 && (
              <div className={`banner ${ai.quality.retake_suggested ? 'warning' : 'info'} stack`} style={{ gap: 6 }} role="status">
                {ai.quality.issues.map((q) => <span key={q.code} className="caption"><b>{t(`qc_${q.code}` as Key)}</b>{q.note ? ` — ${q.note}` : ''}</span>)}
                {ai.quality.retake_suggested && !readOnly && <>
                  <button type="button" className="btn btn-ink btn-sm" style={{ alignSelf: 'start' }} onClick={() => retakeRef.current?.click()}>{t('qc_retake')}</button>
                  <input ref={retakeRef} type="file" hidden accept=".dcm,.dicom,image/*" onChange={(e) => { retake(e.target.files?.[0]); e.target.value = ''; }} />
                </>}
              </div>
            )}
            <p className="caption muted" style={{ margin: 0 }} aria-live="polite">
              {ai.status === 'pending' ? t('aix_pending') : ai.status === 'failed' ? t('aix_failed') : ai.status === 'unavailable' ? t('aix_off')
                : finds && !finds.length ? t('aix_none') : null}
              {(ai.status === 'failed' || ai.status === 'done') && !readOnly && <> <button type="button" className="link" onClick={reread}>{t('aix_reread')}</button></>}
            </p>
            {finds && finds.length > 0 && <ul className="fnd-list">
              {finds.map((f) => (
                <li key={f.id} className={`fnd-row ${f.status}`} onMouseEnter={() => setHot(f.id)} onMouseLeave={() => setHot(null)} onFocus={() => setHot(f.id)}>
                  <div className="row" style={{ gap: 6 }}>
                    <span className={`chip ${f.status === 'accepted' ? 'chip-mint' : f.status === 'rejected' ? '' : 'chip-violet'}`}>{t(`fs_${f.status}` as Key)}</span>
                    <b className="grow">{t(`fk_${f.kind}` as Key)}</b>
                    {f.tooth && <bdi dir="ltr" className="num">{f.tooth}{f.surfaces.length ? ` ${f.surfaces.join('')}` : ''}</bdi>}
                  </div>
                  <div className="caption muted">
                    {f.source === 'ai' ? <>{t('aix_confidence')} <span className="num">{Math.round((f.confidence ?? 0) * 100)}%</span></> : t('aix_byDentist')}
                    {f.edited ? ` · ${t('aix_edited')}` : ''}{f.decided_by_name && f.status !== 'proposed' ? ` · ${f.decided_by_name}` : ''}
                  </div>
                  {f.note && <div className="caption">{f.note}</div>}
                  {!readOnly && <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {f.status === 'proposed' && <>
                      <button type="button" className="btn btn-ink btn-sm" onClick={() => decide(f, { status: 'accepted' })}><Icon name="check" size="sm" />{t('aix_accept')}</button>
                      <button type="button" className="btn btn-outline btn-sm" onClick={() => decide(f, { status: 'rejected' })}>{t('aix_reject')}</button>
                      <button type="button" className="link" onClick={() => setForm({ id: f.id, box: f.box, kind: f.kind, tooth: f.tooth ?? '', surfaces: f.surfaces })}>{t('edit')}</button>
                    </>}
                    {f.status !== 'proposed' && <button type="button" className="link" onClick={() => decide(f, { status: 'proposed' })}>{t('aix_undo')}</button>}
                  </div>}
                </li>
              ))}
            </ul>}
            <p className="caption muted" style={{ margin: 0 }}>{t('aix_disclaimer')}</p>
          </section>
        )}
        {img.dicom && <dl className="kvs caption">
          {(['modality', 'manufacturer', 'model', 'patient_name', 'study_date'] as const).filter((k) => img.dicom![k]).map((k) => <div key={k}><dt>{t(`dcm_${k}` as Key)}</dt><dd className="ltr">{String(img.dicom![k])}</dd></div>)}
        </dl>}
        <div className="caption muted">{img.branch} · {img.uploaded_by_name ?? img.device ?? ''} · <span className="ltr">{img.format.toUpperCase()} {(img.bytes / 1e6).toFixed(1)} MB</span></div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {!readOnly && <button className="btn btn-ink btn-sm" onClick={() => save()}>{t('save')}</button>}
          <a className="btn btn-outline btn-sm" href={img.urls.original} download>{t('img_original')}</a>
          {!readOnly && <button className="btn btn-sm danger-t" onClick={() => { setAsk({ kind: 'remove' }); setAskVal(''); }}>{t('remove')}</button>}
        </div>
      </aside>
      {form && (
        <Dialog title={t(form.id ? 'aix_editTitle' : 'aix_mark')} onClose={() => setForm(null)}>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); saveForm(); }}>
            <label className="lbl">{t('aix_kind')}
              <select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {FKINDS.map((k) => <option key={k} value={k}>{t(`fk_${k}` as Key)}</option>)}
              </select>
            </label>
            <label className="lbl">{t('aix_tooth')}
              <input className="input ltr num" value={form.tooth} inputMode="numeric" pattern="[1-8][1-8]" maxLength={2} placeholder="36" onChange={(e) => setForm({ ...form, tooth: e.target.value })} />
            </label>
            <fieldset className="lbl" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend>{t('aix_surfaces')}</legend>
              <div className="row ltr" style={{ gap: 10 }}>
                {SURF.map((s) => <label key={s} className="row" style={{ gap: 4 }}><input type="checkbox" checked={form.surfaces.includes(s)}
                  onChange={() => setForm({ ...form, surfaces: form.surfaces.includes(s) ? form.surfaces.filter((x) => x !== s) : [...form.surfaces, s] })} />{s}</label>)}
              </div>
            </fieldset>
            {!form.id && <p className="caption muted" style={{ margin: 0 }}>{t('aix_markHint')}</p>}
            <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setForm(null)}>{t('cancel')}</button>
              <button className="btn btn-ink">{t('save')}</button></div>
          </form>
        </Dialog>
      )}
      {ask && (
        <Dialog title={t(ask.kind === 'text' ? 'img_text' : ask.kind === 'calibrate' ? 'img_calibrate' : 'img_removeTitle')} onClose={() => setAsk(null)}>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); answer(); }}>
            {ask.kind === 'calibrate' && <p className="caption muted" style={{ margin: 0 }}>{t('img_calibrateHint')}</p>}
            <label className="lbl">{t(ask.kind === 'text' ? 'img_text' : ask.kind === 'calibrate' ? 'img_knownMm' : 'reason')}
              <input className="input" autoFocus required value={askVal} onChange={(e) => setAskVal(e.target.value)}
                {...(ask.kind === 'calibrate' ? { type: 'number', step: '0.1', min: '0.1', inputMode: 'decimal' as const } : { minLength: ask.kind === 'remove' ? 3 : 1 })} />
            </label>
            <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setAsk(null)}>{t('cancel')}</button>
              <button className={`btn ${ask.kind === 'remove' ? 'btn-danger' : 'btn-ink'}`}>{t(ask.kind === 'remove' ? 'remove' : 'ok')}</button></div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
