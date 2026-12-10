/**
 * Tooth chart on the real jaw image, ported from the design system (components/OdontogramImage):
 * the same image, traced teeth, surface shapes, paint, pan and zoom. Teeth are FDI; ADA (Universal)
 * only changes the labels. The image never rotates and is never mirrored for RTL.
 */
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, type PointerEvent as RPointerEvent } from 'react';
import { TEETH, type TracedTooth } from './jaw-teeth';

export interface ChartEntry {
  id: string; tooth: string; surfaces: string[]; condition: string; state: 'existing' | 'planned' | 'done';
  procedure_id: string | null; plan_item_id: string | null; note: string | null; recorded_at: string; recorded_by: string | null;
}

const assets = import.meta.glob('../../../packages/design-system/assets/Odontogram/*.{png,jpg}', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
const asset = (name: string) => Object.entries(assets).find(([p]) => p.endsWith(`/${name}`))?.[1] ?? '';
export const JAW_URL = asset('jaw-occlusal.jpg');
const IMG_W = 797, IMG_H = 651, PAD = 44;

// ───────────────────────────── statuses

export type Surf = 'O' | 'M' | 'D' | 'B' | 'L';
export const SURF: Surf[] = ['O', 'M', 'D', 'B', 'L'];
export type StatusId = 'healthy' | 'filling' | 'cosmetic' | 'rct' | 'crown' | 'temp' | 'extracted' | 'caries' | 'fracture' | 'implant' | 'mobility';
export interface StatusDef { id: StatusId; scope: 'both' | 'surface' | 'tooth'; token: string; cond: string; icon: string; badge?: string; extra?: boolean }

/** The kit's seven statuses, in its order, then the FRD's other findings (marked `extra`). */
export const STATUSES: StatusDef[] = [
  { id: 'healthy', scope: 'both', token: '--line-strong', cond: 'healthy', icon: asset('st-healthy.png') },
  { id: 'filling', scope: 'surface', token: '--sky', cond: 'filling', icon: asset('st-filling.png') },
  { id: 'cosmetic', scope: 'surface', token: '--cosmetic', cond: 'cosmetic', icon: asset('st-cosmetic.png') },
  { id: 'rct', scope: 'tooth', token: '--violet', cond: 'root_canal', icon: asset('st-rct.png') },
  { id: 'crown', scope: 'tooth', token: '--warning', cond: 'crown', icon: asset('st-crown.png') },
  { id: 'temp', scope: 'tooth', token: '--temp', cond: 'temp_crown', icon: asset('st-temp.png') },
  { id: 'extracted', scope: 'tooth', token: '--danger', cond: 'missing', icon: asset('st-extracted.png') },
  // The kit has no icon for these: the healthy tooth with a dot in the finding's colour.
  { id: 'caries', scope: 'surface', token: '--danger', cond: 'caries', icon: asset('st-healthy.png'), badge: '--danger', extra: true },
  { id: 'fracture', scope: 'surface', token: '--warning', cond: 'fracture', icon: asset('st-healthy.png'), badge: '--warning', extra: true },
  { id: 'implant', scope: 'tooth', token: '--sky', cond: 'implant', icon: asset('st-crown.png'), badge: '--sky', extra: true },
  { id: 'mobility', scope: 'tooth', token: '--warning', cond: 'mobility', icon: asset('st-healthy.png'), badge: '--violet', extra: true },
];
export const statusDef = (id: StatusId) => STATUSES.find((s) => s.id === id)!;
const BY_COND = Object.fromEntries(STATUSES.map((s) => [s.cond, s.id])) as Record<string, StatusId>;

export interface ToothState { status: StatusId; surfaces: Partial<Record<Surf, StatusId>> }
export type ChartState = Record<string, ToothState>;
export const HEALTHY: ToothState = { status: 'healthy', surfaces: {} };

/** Current entries → one status per tooth (or per surface), as the kit models it. */
export function toState(entries: ChartEntry[]): { teeth: ChartState; planned: Set<string> } {
  const teeth: ChartState = {};
  const planned = new Set<string>();
  for (const e of [...entries].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))) {
    if (e.state === 'planned') { planned.add(e.tooth); continue; }
    const id = BY_COND[e.condition];
    if (!id) continue;
    const t = (teeth[e.tooth] ??= { status: 'healthy', surfaces: {} });
    const def = statusDef(id);
    if (def.scope === 'tooth') { t.status = id; t.surfaces = {}; }
    else if (t.status === 'healthy') for (const s of (e.surfaces.length ? e.surfaces : SURF) as Surf[]) t.surfaces[s] = id;
  }
  return { teeth, planned };
}

/** The chart writes that turn `before` into `after` for one tooth: clear it, then record what it is now. */
export function writesFor(tooth: string, after: ToothState) {
  const out: { tooth: string; condition: string; surfaces: string[]; state: 'existing' }[] = [{ tooth, condition: 'healthy', surfaces: [], state: 'existing' }];
  if (after.status !== 'healthy') out.push({ tooth, condition: statusDef(after.status).cond, surfaces: [], state: 'existing' });
  else {
    const groups = new Map<StatusId, Surf[]>();
    for (const s of SURF) { const v = after.surfaces[s]; if (v) groups.set(v, [...(groups.get(v) ?? []), s]); }
    for (const [v, list] of groups) out.push({ tooth, condition: statusDef(v).cond, surfaces: list, state: 'existing' });
  }
  return out;
}

// ───────────────────────────── teeth

export const quad = (n: string) => Number(n[0]);
export const pos = (n: string) => Number(n[1]);
export const isUpper = (n: string) => [1, 2, 5, 6].includes(quad(n));
export const isPrimary = (n: string) => quad(n) >= 5;
export const inImage = (n: string) => !!TEETH[n];
/** Lingual is palatal on the upper jaw; occlusal is incisal on front teeth. */
export const surfKey = (s: Surf, n: string) => (s === 'L' && isUpper(n) ? 'P' : s === 'O' && pos(n) <= 3 ? 'I' : s);

export const PERMANENT = ['18', '17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27', '28', '48', '47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37', '38'];
export const PRIMARY = ['55', '54', '53', '52', '51', '61', '62', '63', '64', '65', '85', '84', '83', '82', '81', '71', '72', '73', '74', '75'];

export function fdiToAda(tooth: string): string {
  const q = Number(tooth[0]), n = Number(tooth[1]);
  if (q <= 4) return String(q === 1 ? 9 - n : q === 2 ? 8 + n : q === 3 ? 25 - n : 24 + n);
  return 'ABCDEFGHIJKLMNOPQRST'[q === 5 ? 5 - n : q === 6 ? 4 + n : q === 7 ? 15 - n : 14 + n];
}

// ───────────────────────────── geometry (unchanged from the kit)

const deg = Math.PI / 180, R0 = 0.45;
const SECT: Record<string, [number, number]> = { B: [-45, 45], M: [45, 135], L: [135, 225], D: [225, 315] };
function localPts(s: Surf): [number, number][] {
  const arc = (r: number, a0: number, a1: number, k = 10) => Array.from({ length: k + 1 }, (_, i) => { const a = (a0 + (a1 - a0) * i / k) * deg; return [r * Math.cos(a), r * Math.sin(a)] as [number, number]; });
  if (s === 'O') return arc(R0, 0, 360, 28);
  const [a0, a1] = SECT[s];
  return [...arc(R0, a1, a0, 8), [2 * Math.cos(a0 * deg), 2 * Math.sin(a0 * deg)], [2.9 * Math.cos((a0 + a1) / 2 * deg), 2.9 * Math.sin((a0 + a1) / 2 * deg)], [2 * Math.cos(a1 * deg), 2 * Math.sin(a1 * deg)]];
}
const toImage = (t: TracedTooth, [a, b]: [number, number]): [number, number] => [t.c[0] + a * t.ru * t.u[0] + b * t.rv * t.m[0], t.c[1] + a * t.ru * t.u[1] + b * t.rv * t.m[1]];
const pathOf = (t: TracedTooth, pts: [number, number][]) => 'M' + pts.map((p) => toImage(t, p).map((v) => v.toFixed(1)).join(' ')).join(' L') + 'Z';
const SHAPES: Record<string, Partial<Record<Surf, string>>> = {};
const shape = (n: string, s: Surf) => ((SHAPES[n] ??= {})[s] ??= pathOf(TEETH[n], localPts(s)));
export function surfaceAt(n: string, x: number, y: number): Surf {
  const t = TEETH[n], dx = x - t.c[0], dy = y - t.c[1];
  const a = (dx * t.u[0] + dy * t.u[1]) / t.ru, b = (dx * t.m[0] + dy * t.m[1]) / t.rv;
  if (Math.hypot(a, b) < R0) return 'O';
  const ang = (Math.atan2(b, a) / deg + 360 + 45) % 360;
  return (['B', 'M', 'L', 'D'] as Surf[])[Math.floor(ang / 90)];
}
const IDS = Object.keys(TEETH);

// ───────────────────────────── the scene

export type Jaw = 'both' | 'upper' | 'lower';
export interface JawHandle { act: (a: 'up' | 'down' | 'left' | 'right' | 'zin' | 'zout' | 'reset') => void; svg: () => SVGSVGElement | null }

interface SceneProps {
  teeth: ChartState; planned: Set<string>; selected: string; picked: Set<Surf>; jaw: Jaw; label: (n: string) => string; title: string; hint: string;
  onTooth: (n: string) => void; onSurface: (n: string, s: Surf) => void; onLoad: (ok: boolean) => void;
}

/** The jaw image with every tooth traced on it. Drag to pan, buttons or keys to zoom; tap a tooth, tap it again for a surface. */
export const JawScene = forwardRef<JawHandle, SceneProps>(function JawScene(p, ref) {
  const vp = useRef<HTMLDivElement>(null), pz = useRef<HTMLDivElement>(null), svgEl = useRef<SVGSVGElement>(null);
  const view = useRef({ s: 1, x: 0, y: 0 });
  const jawRef = useRef(p.jaw);
  const W0 = IMG_W + 2 * PAD, H0 = IMG_H + 2 * PAD;

  const box = () => ({ w: vp.current?.clientWidth ?? 0, h: vp.current?.clientHeight ?? 0 });
  const fit = () => { const b = box(); return Math.min(b.w / W0, (b.h - 70) / H0); };
  const apply = (animate: boolean) => {
    const v = view.current, b = box(), cw = W0 * v.s, ch = H0 * v.s;
    // the image centre may travel to the stage edge, never beyond it
    v.x = Math.min(b.w - cw / 2, Math.max(-cw / 2, v.x)); v.y = Math.min(b.h - ch / 2, Math.max(-ch / 2, v.y));
    if (!pz.current) return;
    pz.current.classList.toggle('anim', animate);
    pz.current.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
  };
  const frame = (x0: number, y0: number, x1: number, y1: number, animate: boolean) => {
    const b = box(), s = Math.min(b.w / (x1 - x0), (b.h - 70) / (y1 - y0)), v = view.current;
    v.s = Math.min(2.6, s); v.x = b.w / 2 - ((x0 + x1) / 2 + PAD) * v.s; v.y = (b.h + 22) / 2 - ((y0 + y1) / 2 + PAD) * v.s; apply(animate);
  };
  const JAW: Record<Jaw, [number, number, number, number]> = { both: [-PAD, -PAD, IMG_W + PAD, IMG_H + PAD], upper: [-PAD, -PAD, IMG_W + PAD, 372], lower: [-PAD, 345, IMG_W + PAD, IMG_H + PAD] };
  const home = (animate: boolean) => frame(...JAW[jawRef.current], animate);
  const pan = (dx: number, dy: number) => { view.current.x += dx; view.current.y += dy; apply(true); };
  const zoom = (k: number) => {
    const b = box(), cx = b.w / 2, cy = b.h / 2, v = view.current, s = Math.min(2.6, Math.max(fit() * 0.8, v.s * k));
    v.x = cx - (cx - v.x) * (s / v.s); v.y = cy - (cy - v.y) * (s / v.s); v.s = s; apply(true);
  };
  const STEP = 90;
  const act: JawHandle['act'] = (a) => ({ up: () => pan(0, -STEP), down: () => pan(0, STEP), left: () => pan(-STEP, 0), right: () => pan(STEP, 0), zin: () => zoom(1.25), zout: () => zoom(0.8), reset: () => home(true) })[a]();
  useImperativeHandle(ref, () => ({ act, svg: () => svgEl.current }));

  useLayoutEffect(() => {
    let lastW = 0;
    const ro = new ResizeObserver(() => { const w = vp.current?.clientWidth ?? 0; if (w !== lastW) { lastW = w; home(false); } });
    if (vp.current) ro.observe(vp.current);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { if (jawRef.current !== p.jaw) { jawRef.current = p.jaw; home(true); } }, [p.jaw]);
  useEffect(() => {
    const img = new Image();
    img.onload = () => p.onLoad(true); img.onerror = () => p.onLoad(false); img.src = JAW_URL;
  }, []);

  // drag to pan, tap to pick
  const down = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean; id: number } | null>(null);
  const onDown = (e: RPointerEvent) => { if (e.button > 0) return; down.current = { x: e.clientX, y: e.clientY, vx: view.current.x, vy: view.current.y, moved: false, id: e.pointerId }; };
  const onMove = (e: RPointerEvent) => {
    const d = down.current; if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) > 5) { d.moved = true; vp.current!.setPointerCapture(e.pointerId); vp.current!.classList.add('drag'); }
    if (d.moved) { view.current.x = d.vx + dx; view.current.y = d.vy + dy; apply(false); }
  };
  const onUp = (e: RPointerEvent) => {
    const d = down.current; if (!d) return; down.current = null; vp.current!.classList.remove('drag');
    if (d.moved) return;
    const g = (e.target as Element).closest?.('g.t') as SVGGElement | null; if (!g) return;
    const n = g.dataset.n!;
    if (n === p.selected) {
      if ((p.teeth[n]?.status ?? 'healthy') !== 'healthy') return; // whole-tooth status: surfaces are locked
      const pt = svgEl.current!.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
      const q = pt.matrixTransform(svgEl.current!.getScreenCTM()!.inverse());
      p.onSurface(n, surfaceAt(n, q.x, q.y));
    } else p.onTooth(n);
  };
  const onKey = (e: React.KeyboardEvent) => {
    const k = ({ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', '+': 'zin', '=': 'zin', '-': 'zout', '0': 'reset' } as const)[e.key as 'ArrowUp'];
    if (k) { e.preventDefault(); act(k); }
  };

  return (
    <div className="vp" ref={vp} tabIndex={0} aria-label={p.hint} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}
      onPointerCancel={() => { down.current = null; vp.current?.classList.remove('drag'); }} onKeyDown={onKey}>
      <div className="pz" ref={pz}>
        <svg ref={svgEl} className="jaw" role="img" aria-label={p.title} viewBox={`${-PAD} ${-PAD} ${W0} ${H0}`} width={W0} height={H0}>
          <defs>
            <linearGradient id="g-veil-u" x1="0" y1="0" x2="0" y2="1"><stop offset=".8" stopColor="#fff" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></linearGradient>
            <linearGradient id="g-veil-l" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff" stopOpacity="0" /><stop offset=".2" stopColor="#fff" /></linearGradient>
            <radialGradient id="g-gum" cx=".5" cy=".45" r=".6"><stop offset="0" stopColor="#d98a86" /><stop offset="1" stopColor="#eab0aa" /></radialGradient>
            <filter id="f-soft" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation=".9" /></filter>
            <filter id="f-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.5" /></filter>
            {IDS.map((n) => { const [x, y] = TEETH[n].c; return (
              <g key={n}>
                <clipPath id={`cp${n}`}><path d={TEETH[n].d} /></clipPath>
                <clipPath id={`ci${n}`}><path transform={`matrix(.8 0 0 .8 ${(x * .2).toFixed(1)} ${(y * .2).toFixed(1)})`} d={TEETH[n].d} /></clipPath>
              </g>
            ); })}
          </defs>
          <image href={JAW_URL} x="0" y="0" width={IMG_W} height={IMG_H} />
          <rect className={`veil ${p.jaw === 'lower' ? 'on' : ''}`} fill="url(#g-veil-u)" x={-PAD} y={-PAD} width={IMG_W + 2 * PAD} height={400 + PAD} />
          <rect className={`veil ${p.jaw === 'upper' ? 'on' : ''}`} fill="url(#g-veil-l)" x={-PAD} y="300" width={IMG_W + 2 * PAD} height={IMG_H - 300 + PAD} />
          {IDS.map((n) => <Tooth key={n} n={n} {...p} />)}
        </svg>
      </div>
    </div>
  );
});

function Tooth({ n, teeth, planned, selected, picked, jaw, label }: SceneProps & { n: string }) {
  const t = TEETH[n], st = teeth[n] ?? HEALTHY, sel = n === selected;
  const k = Math.max(t.ru, t.rv) * 0.92 + 20, lx = t.c[0] + t.u[0] * k, ly = t.c[1] + t.u[1] * k;
  const surf = (s: Surf, cls: string, clip = 'ci') => <path key={cls + s} className={cls} clipPath={`url(#${clip}${n})`} d={shape(n, s)} />;
  const dot = ([a, b, r]: [number, number, number], cls: string) => { const [x, y] = toImage(t, [a, b]); return <circle key={`${a}${b}`} className={cls} cx={x.toFixed(1)} cy={y.toFixed(1)} r={r} />; };
  const fx: React.ReactNode[] = [];
  if (st.status === 'healthy') {
    for (const [s, v] of Object.entries(st.surfaces) as [Surf, StatusId][]) {
      if (v === 'filling') fx.push(surf(s, 's-filling a'), surf(s, 's-filling b'));
      else fx.push(surf(s, `s-${v}`));
    }
    if (sel) picked.forEach((s) => fx.push(surf(s, 'pick', 'cp')));
  } else if (st.status === 'rct') {
    fx.push(...([[.12, -.25, 4.5], [.12, .25, 4.5], [-.3, 0, 4.5]] as [number, number, number][]).map((d) => dot(d, 'canal')));
  } else if (st.status === 'extracted') {
    const r = Math.min(t.ru, t.rv) * .45, [x, y] = t.c;
    fx.push(<path key="x" className="x" d={`M${x - r} ${y - r} L${x + r} ${y + r} M${x + r} ${y - r} L${x - r} ${y + r}`} />);
  } else if (st.status === 'implant') {
    const [x, y] = t.c, r = Math.min(t.ru, t.rv) * .32;
    fx.push(<circle key="s1" className="screw" cx={x} cy={y} r={r} />, <circle key="s2" className="screw" cx={x} cy={y} r={r * .45} />);
  }
  const dim = jaw !== 'both' && (jaw === 'upper') !== isUpper(n);
  return (
    <g className={`t ${sel ? 'sel' : ''} ${dim ? 'dim' : ''} ${planned.has(n) ? 'plan' : ''}`} data-n={n} data-st={st.status}>
      <path className="glow" d={t.d} filter="url(#f-glow)" />
      <path className="whole" d={t.d} />
      <g className="fx">{fx}</g>
      <path className="ol" d={t.d} />
      <g className="lb" transform={`translate(${lx.toFixed(1)} ${ly.toFixed(1)})`}><rect x="-15" y="-11" width="30" height="22" rx="11" /><text y="4.5">{label(n)}</text></g>
    </g>
  );
}

/** Small face diagrams for the five surfaces (top view of a crown), from the kit. */
export const SURF_ICON: Record<Surf, string> = {
  O: '<rect class="f" x="3" y="3" width="18" height="18" rx="5"/><rect class="a" x="8" y="8" width="8" height="8" rx="2"/>',
  M: '<rect class="f" x="3" y="3" width="18" height="18" rx="5"/><path class="a" d="M3 8a5 5 0 0 1 5-5v18a5 5 0 0 1-5-5z"/>',
  D: '<rect class="f" x="3" y="3" width="18" height="18" rx="5"/><path class="a" d="M21 8a5 5 0 0 0-5-5v18a5 5 0 0 0 5-5z"/>',
  B: '<rect class="f" x="3" y="3" width="18" height="18" rx="5"/><path class="a" d="M8 21a5 5 0 0 1-5-5h18a5 5 0 0 1-5 5z"/>',
  L: '<rect class="f" x="3" y="3" width="18" height="18" rx="5"/><path class="a" d="M8 3a5 5 0 0 0-5 5h18a5 5 0 0 0-5-5z"/>',
};

/** Kit icons for the chart toolbar and panels (same stroke style as the icon set). */
export const OD_ICONS: Record<string, string> = {
  zin: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4M8 11h6M11 8v6"/>', zout: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4M8 11h6"/>',
  up: '<path d="m6 15 6-6 6 6"/>', down: '<path d="m6 9 6 6 6-6"/>', left: '<path d="m15 6-6 6 6 6"/>', right: '<path d="m9 6 6 6-6 6"/>',
  center: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  print: '<path d="M7 9V3h10v6M7 17H4v-7h16v7h-3M7 14h10v7H7z"/>', check: '<path d="m5 12 5 5 9-10"/>', undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>', note: '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h4"/>', cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  tooth: '<path d="M7 3c-2.5 0-4 2-4 5 0 4 2 5 3 8 .7 2 1 5 2.5 5 1.2 0 1.2-4 3.5-4s2.3 4 3.5 4c1.5 0 1.8-3 2.5-5 1-3 3-4 3-8 0-3-1.5-5-4-5-2 0-3 1-5 1S9 3 7 3Z"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="8" cy="10" r="1.2"/><circle cx="12" cy="7.5" r="1.2"/><circle cx="16" cy="10" r="1.2"/><path d="M12 21a3 3 0 0 1 0-6h2"/>',
};
export const OdIcon = ({ name, sm }: { name: string; sm?: boolean }) => (
  <svg className={`i ${sm ? 'sm' : ''}`} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: OD_ICONS[name] }} />
);

// ───────────────────────────── jaw overview (ClinicDashboard chair card)

export type JawMark = 'now' | 'ok' | 'plan' | 'need' | 'ext' | 'crown' | 'rct';
const MARK: Partial<Record<StatusId, JawMark>> = {
  filling: 'ok', cosmetic: 'ok', implant: 'ok', temp: 'ok', crown: 'crown', rct: 'rct', extracted: 'ext', caries: 'need', fracture: 'need', mobility: 'need',
};

/** One mark per tooth from the chart: done work, planned work, findings that still need treatment. */
export function jawMarks(entries: ChartEntry[], now?: string | null): Record<string, JawMark> {
  const { teeth, planned } = toState(entries);
  const out: Record<string, JawMark> = {};
  for (const [n, s] of Object.entries(teeth)) {
    const ids = [s.status, ...Object.values(s.surfaces)] as StatusId[];
    const m = ids.some((i) => MARK[i] === 'need') ? 'need' : ids.map((i) => MARK[i]).find(Boolean);
    if (m) out[n] = m;
  }
  for (const n of planned) if (!out[n] || out[n] === 'ok') out[n] = 'plan';
  if (now) out[now] = 'now';
  return out;
}

/** The static jaw from the kit's chair card: the same image and outlines, painted per tooth. */
export function JawOverview({ marks, tag, label }: { marks: Record<string, JawMark>; tag?: string | null; label: string }) {
  const t = tag ? TEETH[tag] : null;
  return (
    <svg className="jawc" viewBox="-40 -40 877 731" role="img" aria-label={label}>
      <defs><filter id="jw-blur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.5" /></filter></defs>
      <image href={JAW_URL} x="0" y="0" width={IMG_W} height={IMG_H} />
      {Object.entries(marks).filter(([n]) => TEETH[n]).map(([n, m]) => (
        <g key={n} className={m}>
          {m === 'now' && <path className="g" d={TEETH[n].d} />}
          <path className="f" d={TEETH[n].d} fill="none" />
          <path className="o" d={TEETH[n].d} />
        </g>
      ))}
      {t && tag && (
        <g className="tag" transform={`translate(${(t.c[0] + t.u[0] * (t.ru + 30)).toFixed(1)} ${(t.c[1] + t.u[1] * (t.ru + 30)).toFixed(1)})`}>
          <rect x="-19" y="-14" width="38" height="28" rx="14" /><text y="5.5">{tag}</text>
        </g>
      )}
    </svg>
  );
}
