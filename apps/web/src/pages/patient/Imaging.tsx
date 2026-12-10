/**
 * The patient's images (FRD 6.2, 6.3): upload from the computer or phone camera, a timeline, and a
 * viewer with zoom, brightness/contrast, invert, measurement in mm, calibration, annotations and
 * side-by-side comparison of two dates (FR-CLD-03).
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent as RWheelEvent } from 'react';
import { api, ApiError, session } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import type { Patient } from '../PatientFile';

export const KINDS = ['bitewing', 'periapical', 'panoramic', 'cephalometric', 'intraoral_photo', 'extraoral_photo', 'cbct', 'scan', 'other'] as const;
type Ann =
  | { type: 'line' | 'arrow'; id: string; x1: number; y1: number; x2: number; y2: number; label?: string }
  | { type: 'text'; id: string; x: number; y: number; label: string };
export interface Img {
  id: string; patient_id: string; kind: string; taken_at: string; teeth: number[]; original_name: string; format: string; bytes: number;
  width: number | null; height: number | null; pixel_spacing_mm: number | null; branch: string; source: string; device: string | null;
  dicom: Record<string, string | number> | null; annotations: Ann[]; note: string | null; has_preview: boolean; uploaded_by_name: string | null;
  urls: { original: string; preview?: string; thumb?: string };
}

async function uploadFile(patientId: string, f: File, kind: string) {
  const q = new URLSearchParams({ name: f.name, ...(kind ? { kind } : {}), client_ref: `web-${f.name}-${f.size}-${f.lastModified}` });
  const res = await fetch(`/v1/clinic/patients/${patientId}/images?${q}`, {
    method: 'POST', body: f,
    headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${session.token}`, ...(session.branch ? { 'x-branch-id': session.branch } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText, data.details);
  return data as Img & { duplicate: boolean };
}

export function ImagingTab({ patient }: { patient: Patient }) {
  const { t, fail, toast, readOnly, locale } = useApp();
  const [list, setList] = useState<Img[] | null>(null);
  const [kind, setKind] = useState('');
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [open, setOpen] = useState<string[] | null>(null);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const load = () => api<Img[]>(`/clinic/patients/${patient.id}/images`).then(setList).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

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
  const toggle = (id: string) => setPicked((p) => p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2));

  return (
    <section className="card stack" aria-labelledby="img-t"
      onDragOver={(e) => { if (!readOnly) { e.preventDefault(); setDrag(true); } }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (!readOnly) send(e.dataTransfer.files); }}>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <h2 className="card-t grow" id="img-t">{t('tab_imaging')}</h2>
        {picked.length === 2 && <button className="btn btn-ink btn-sm" onClick={() => setOpen(picked)}>{t('img_compare')}</button>}
        {picked.length > 0 && <button className="btn btn-sm" onClick={() => setPicked([])}>{t('cancel')}</button>}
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
      {picked.length === 1 && <p className="caption muted" style={{ margin: 0 }}>{t('img_pickSecond')}</p>}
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
                <div className="img-meta"><span className="chip">{t(`ik_${i.kind}` as Key)}</span>{i.teeth.length > 0 && <span className="caption num">{i.teeth.join(' ')}</span>}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
      {list && !list.length && !drag && null}
      {open && list && <Viewer imgs={open.map((id) => list.find((x) => x.id === id)!).filter(Boolean)} onClose={() => { setOpen(null); setPicked([]); }} onChanged={load} />}
    </section>
  );
}

type Tool = 'pan' | 'line' | 'arrow' | 'text' | 'calibrate';

function Viewer({ imgs, onClose, onChanged }: { imgs: Img[]; onClose: () => void; onChanged: () => void }) {
  const { t } = useApp();
  const [tool, setTool] = useState<Tool>('pan');
  const [adj, setAdj] = useState({ b: 100, c: 100, inv: false });
  const [active, setActive] = useState(imgs[0].id);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, []);
  const tools: [Tool, Key, string][] = [['pan', 'img_pan', 'move'], ['line', 'img_measure', 'ruler'], ['arrow', 'img_arrow', 'arrow'], ['text', 'img_text', 'text'], ['calibrate', 'img_calibrate', 'target']];
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={t('img_viewer')}>
      <div className="viewer-bar">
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
        <span className="grow" />
        <button type="button" className="btn btn-sm btn-outline-dark" onClick={onClose} aria-label={t('close')}>✕</button>
      </div>
      <div className={`viewer-panes n${imgs.length}`}>
        {imgs.map((i) => <Pane key={i.id} img={i} tool={tool} adj={adj} active={active === i.id} onFocus={() => setActive(i.id)} onChanged={onChanged} onRemoved={() => { onChanged(); onClose(); }} />)}
      </div>
    </div>
  );
}

const dist = (a: { x1: number; y1: number; x2: number; y2: number }) => Math.hypot(a.x2 - a.x1, a.y2 - a.y1);
const uid = () => Math.random().toString(36).slice(2, 9);

function Pane({ img, tool, adj, active, onFocus, onChanged, onRemoved }: {
  img: Img; tool: Tool; adj: { b: number; c: number; inv: boolean }; active: boolean; onFocus: () => void; onChanged: () => void; onRemoved: () => void;
}) {
  const { t, fail, toast, readOnly, locale } = useApp();
  const W = img.width ?? 1000, H = img.height ?? 1000;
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
      <div ref={box} className={`stage tool-${tool}`} onWheel={wheel} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="layer" style={{ width: W, height: H, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
          {img.urls.preview
            ? <img src={img.urls.preview} alt={`${t(`ik_${img.kind}` as Key)} ${fmtDate(img.taken_at, locale)}`} draggable={false} style={{ width: W, height: H, filter }} />
            : <div className="noprev" style={{ width: W, height: H }}><Icon name="clinical-records" size="lg" /><span>{t('img_noPreview')}</span></div>}
          <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="ann" aria-hidden="true">
            <defs><marker id={`ah-${img.id}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#facc15" /></marker></defs>
            {[...anns, ...(draft ? [{ type: tool === 'arrow' ? 'arrow' : 'line', id: 'draft', ...draft } as Ann] : [])].map((a) => a.type === 'text' ? (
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
      </div>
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
