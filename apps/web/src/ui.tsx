import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useApp } from './app-context';

export interface PatientLite { id: string; record_no: string; first_name: string; last_name: string; mobile: string | null }

/** Finger or mouse signature; returns a PNG data URL (FR-TPL-04, FR-RX-07). */
export function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const { t } = useApp();
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const inked = useRef(false);
  useEffect(() => {
    const c = ref.current!;
    const r = c.getBoundingClientRect();
    c.width = r.width * 2; c.height = r.height * 2;
    const g = c.getContext('2d')!;
    g.scale(2, 2); g.lineWidth = 2.2; g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#111827';
  }, []);
  const pos = (e: React.PointerEvent) => { const r = ref.current!.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] as const; };
  return (
    <div className="stack" style={{ gap: 6 }}>
      <canvas ref={ref} className="sig" aria-label={t('signHere')}
        onPointerDown={(e) => { drawing.current = true; ref.current!.setPointerCapture(e.pointerId); const g = ref.current!.getContext('2d')!; const [x, y] = pos(e); g.beginPath(); g.moveTo(x, y); }}
        onPointerMove={(e) => { if (!drawing.current) return; const g = ref.current!.getContext('2d')!; const [x, y] = pos(e); g.lineTo(x, y); g.stroke(); inked.current = true; }}
        onPointerUp={() => { drawing.current = false; if (inked.current) onChange(ref.current!.toDataURL('image/png')); }} />
      <div className="row"><span className="caption muted grow">{t('signHere')}</span>
        <button type="button" className="btn btn-sm btn-outline" onClick={() => {
          const c = ref.current!; c.getContext('2d')!.clearRect(0, 0, c.width, c.height); inked.current = false; onChange(null);
        }}>{t('clear')}</button></div>
    </div>
  );
}

/** Search-as-you-type patient picker (tenant-wide exact match on mobile/record works too). */
export function PatientPicker({ value, onPick }: { value: PatientLite | null; onPick: (p: PatientLite | null) => void }) {
  const { t, fail } = useApp();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<PatientLite[]>([]);
  useEffect(() => {
    if (value) return;
    const h = setTimeout(() => {
      api<PatientLite[]>(`/clinic/patients${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((r) => setRows(r.slice(0, 8))).catch(fail);
    }, 200);
    return () => clearTimeout(h);
  }, [q, value]);
  if (value) {
    return (
      <div className="row card" style={{ padding: '8px 12px' }}>
        <span className="av sm">{value.first_name[0]}{value.last_name[0]}</span>
        <div className="grow"><b>{value.first_name} {value.last_name}</b> <span className="muted ltr small">{value.record_no}</span></div>
        <button type="button" className="btn btn-sm btn-outline" onClick={() => onPick(null)}>{t('clear')}</button>
      </div>
    );
  }
  return (
    <div className="stack" style={{ gap: 6 }}>
      <input className="input" placeholder={t('search')} aria-label={t('findPatient')} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      {rows.length > 0 && (
        <div className="picklist">{rows.map((p) => (
          <button type="button" key={p.id} onClick={() => onPick(p)}>
            <b className="grow">{p.first_name} {p.last_name}</b><span className="muted ltr">{p.mobile ?? p.record_no}</span>
          </button>
        ))}</div>
      )}
    </div>
  );
}

/** Small labelled number display. */
export const Stat = ({ label, value, tone }: { label: string; value: string; tone?: 'danger' | 'success' }) => (
  <div><span>{label}</span><b className="num" style={tone ? { color: `var(--${tone})` } : undefined}>{value}</b></div>
);
