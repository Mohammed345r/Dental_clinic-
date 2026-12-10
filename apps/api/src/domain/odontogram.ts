/** Tooth numbering — FR-ODO-01. Teeth are stored in FDI; ADA (Universal) is a display option. */
export type Dentition = 'adult' | 'child' | 'mixed';
export const SURFACES = ['M', 'O', 'D', 'B', 'L'] as const;

const PERMANENT = [1, 2, 3, 4].flatMap((q) => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${q}${n}`));
const PRIMARY = [5, 6, 7, 8].flatMap((q) => [1, 2, 3, 4, 5].map((n) => `${q}${n}`));

export function isValidFdi(tooth: string): boolean {
  return PERMANENT.includes(tooth) || PRIMARY.includes(tooth);
}

export function teethFor(d: Dentition): string[] {
  if (d === 'adult') return PERMANENT;
  if (d === 'child') return PRIMARY;
  return [...PERMANENT, ...PRIMARY];
}

/** FDI → ADA Universal: permanent 1–32 (upper right 18 = 1), primary A–T (upper right 55 = A). */
export function fdiToAda(tooth: string): string {
  const q = Number(tooth[0]);
  const n = Number(tooth[1]);
  if (q <= 4) return String(q === 1 ? 9 - n : q === 2 ? 8 + n : q === 3 ? 25 - n : 24 + n);
  const letters = 'ABCDEFGHIJKLMNOPQRST';
  const idx = q === 5 ? 5 - n : q === 6 ? 4 + n : q === 7 ? 15 - n : 14 + n;
  return letters[idx];
}

/** Conditions a procedure leaves on the tooth when done, and whether they are per surface. */
export const WHOLE_TOOTH = new Set(['crown', 'missing', 'implant', 'root_canal', 'temp_crown', 'mobility', 'healthy']);

export function normaliseSurfaces(condition: string, surfaces: string[]): string[] {
  if (WHOLE_TOOTH.has(condition)) return [];
  const set = new Set(surfaces.map((s) => s.toUpperCase()));
  return SURFACES.filter((s) => set.has(s));
}
