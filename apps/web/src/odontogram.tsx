/** Flat two-arch tooth chart (FR-ODO-01). Teeth are FDI; ADA (Universal) is a display option. */
export interface ChartEntry {
  id: string; tooth: string; surfaces: string[]; condition: string; state: 'existing' | 'planned' | 'done';
  procedure_id: string | null; plan_item_id: string | null; note: string | null; recorded_at: string; recorded_by: string | null;
}

export const PERM_UPPER = ['18', '17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27', '28'];
export const PERM_LOWER = ['48', '47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37', '38'];
export const PRIM_UPPER = ['55', '54', '53', '52', '51', '61', '62', '63', '64', '65'];
export const PRIM_LOWER = ['85', '84', '83', '82', '81', '71', '72', '73', '74', '75'];
export const CONDITIONS = ['caries', 'filling', 'crown', 'root_canal', 'implant', 'missing', 'fracture', 'mobility', 'cosmetic', 'temp_crown', 'healthy'] as const;
export const PER_SURFACE = new Set(['caries', 'filling', 'fracture', 'cosmetic']);
const RINGS = new Set(['crown', 'temp_crown', 'implant', 'root_canal', 'fracture', 'mobility', 'cosmetic']);

export function fdiToAda(tooth: string): string {
  const q = Number(tooth[0]), n = Number(tooth[1]);
  if (q <= 4) return String(q === 1 ? 9 - n : q === 2 ? 8 + n : q === 3 ? 25 - n : 24 + n);
  return 'ABCDEFGHIJKLMNOPQRST'[q === 5 ? 5 - n : q === 6 ? 4 + n : q === 7 ? 15 - n : 14 + n];
}

/**
 * One tooth as five surfaces seen from above. Buccal faces out of the mouth (top for the
 * upper arch, bottom for the lower); mesial faces the midline.
 */
function ToothGlyph({ tooth, entries }: { tooth: string; entries: ChartEntry[] }) {
  const q = Number(tooth[0]);
  const upper = q === 1 || q === 2 || q === 5 || q === 6;
  const rightSide = q === 1 || q === 4 || q === 5 || q === 8; // patient's right = viewer's left
  const pos: Record<string, string> = {
    O: 'M12 12h10v10H12z',
    [upper ? 'B' : 'L']: 'M2 2h30l-10 10H12z',
    [upper ? 'L' : 'B']: 'M2 32h30l-10-10H12z',
    [rightSide ? 'D' : 'M']: 'M2 2l10 10v10L2 32z',
    [rightSide ? 'M' : 'D']: 'M32 2l-10 10v10l10 10z',
  };
  const surf = (s: string) => {
    const hit = [...entries].reverse().find((e) => e.surfaces.includes(s) && PER_SURFACE.has(e.condition));
    if (!hit) return '';
    if (hit.state === 'planned') return 'planned';
    return hit.condition === 'caries' ? 'caries' : hit.condition === 'filling' ? 'filling' : 'filling';
  };
  const whole = entries.filter((e) => RINGS.has(e.condition) && (e.surfaces.length === 0 || !PER_SURFACE.has(e.condition)));
  const missing = entries.some((e) => e.condition === 'missing' && e.state !== 'planned');
  const planMissing = entries.some((e) => e.condition === 'missing' && e.state === 'planned');
  return (
    <svg viewBox="-2 -2 38 38" aria-hidden="true">
      {Object.entries(pos).map(([s, d]) => <path key={s} d={d} className={`s ${surf(s)}`} />)}
      {whole.map((e) => <rect key={e.id} x="0" y="0" width="34" height="34" rx="4" className={`ring ${e.state === 'planned' ? 'planned' : e.condition}`} />)}
      {(missing || planMissing) && <path d="M3 3l28 28M31 3L3 31" className="x" style={planMissing ? { strokeDasharray: '3 3', stroke: 'var(--primary)' } : undefined} />}
    </svg>
  );
}

export function Odontogram({ entries, selected, onSelect, numbering, primary }: {
  entries: ChartEntry[]; selected: string | null; onSelect: (t: string) => void; numbering: 'FDI' | 'ADA'; primary: boolean;
}) {
  const by = new Map<string, ChartEntry[]>();
  for (const e of entries) by.set(e.tooth, [...(by.get(e.tooth) ?? []), e]);
  const arch = (teeth: string[]) => (
    <div className="arch">
      {teeth.map((tooth, i) => {
        const es = by.get(tooth) ?? [];
        const missing = es.some((e) => e.condition === 'missing' && e.state !== 'planned');
        const label = numbering === 'ADA' ? fdiToAda(tooth) : tooth;
        const top = tooth[0] === '1' || tooth[0] === '2' || tooth[0] === '5' || tooth[0] === '6';
        return (
          <span key={tooth} style={{ display: 'contents' }}>
            {i === teeth.length / 2 && <span className="mid" />}
            <button type="button" className={`tooth ${selected === tooth ? 'sel' : ''} ${missing ? 'missing' : ''}`} aria-pressed={selected === tooth}
              aria-label={`${label}${es.length ? ` (${es.map((e) => e.condition).join(', ')})` : ''}`} onClick={() => onSelect(tooth)}>
              {top && <small>{label}</small>}
              <ToothGlyph tooth={tooth} entries={es} />
              {!top && <small>{label}</small>}
            </button>
          </span>
        );
      })}
    </div>
  );
  return (
    <div className="odo">
      {arch(PERM_UPPER)}
      {primary && arch(PRIM_UPPER)}
      {primary && arch(PRIM_LOWER)}
      {arch(PERM_LOWER)}
    </div>
  );
}
