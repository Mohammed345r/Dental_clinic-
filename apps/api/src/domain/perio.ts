/**
 * Periodontal charting (FRD 5.2, FR-PER-01..04): six sites per tooth, the spoken-entry grammar, the exam
 * summary that feeds the perio risk model, and the comparison with the previous exam.
 */
import { z } from 'zod';

export const SITES = ['MB', 'B', 'DB', 'ML', 'L', 'DL'] as const;
export type Site = typeof SITES[number];
export type Side = 'B' | 'L';
export const PERIO_TEETH = [18, 17, 16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26, 27, 28, 48, 47, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36, 37, 38].map(String);

const siteSchema = z.object({
  pd: z.number().int().min(0).max(15).optional(),
  rec: z.number().int().min(-5).max(15).optional(),
  bop: z.boolean().optional(), sup: z.boolean().optional(), plaque: z.boolean().optional(),
}).strict();
const toothSchema = z.object({
  missing: z.boolean().optional(),
  mobility: z.number().int().min(0).max(3).optional(),
  furcation: z.number().int().min(0).max(3).optional(),
  sites: z.partialRecord(z.enum(SITES), siteSchema).default({}),
}).strict();
export const perioDataSchema = z.record(z.string().refine((t) => PERIO_TEETH.includes(t), 'Not a permanent tooth'), toothSchema);
export type PerioData = z.infer<typeof perioDataSchema>;

/**
 * The three sites of one side in the order the chart shows them and the examiner walks the arch
 * (from 18 to 28, then 48 to 38): distal first on the patient's right, mesial first on the left.
 */
export function sitesFor(tooth: string, side: Side): [Site, Site, Site] {
  const right = tooth[0] === '1' || tooth[0] === '4';
  if (side === 'B') return right ? ['DB', 'B', 'MB'] : ['MB', 'B', 'DB'];
  return right ? ['DL', 'L', 'ML'] : ['ML', 'L', 'DL'];
}

// ───────────────────────────── Spoken entry (FR-PER-02)

export type Field = 'pd' | 'rec' | 'bop' | 'sup' | 'plaque' | 'mobility' | 'furcation' | 'missing';
export interface Change { tooth: string; site?: Site; field: Field; value: number | boolean }

const WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  'صفر': 0, 'واحد': 1, 'واحدة': 1, 'اتنين': 2, 'اثنين': 2, 'إثنين': 2, 'اثنان': 2, 'تلاتة': 3, 'تلاته': 3, 'ثلاثة': 3, 'ثلاثه': 3, 'تلات': 3,
  'اربعة': 4, 'أربعة': 4, 'اربعه': 4, 'أربعه': 4, 'اربع': 4, 'أربع': 4, 'خمسة': 5, 'خمسه': 5, 'خمس': 5, 'ستة': 6, 'سته': 6, 'ست': 6,
  'سبعة': 7, 'سبعه': 7, 'سبع': 7, 'تمانية': 8, 'تمانيه': 8, 'ثمانية': 8, 'ثمانيه': 8, 'تمن': 8, 'تسعة': 9, 'تسعه': 9, 'تسع': 9, 'عشرة': 10, 'عشره': 10,
  'حداشر': 11, 'اتناشر': 12, 'تلتاشر': 13, 'اربعتاشر': 14, 'اربعطاشر': 14, 'خمستاشر': 15, 'ستاشر': 16, 'سبعتاشر': 17, 'تمنتاشر': 18,
};
const TOOTH = new Set(['tooth', 'teeth', 'سنة', 'سنه', 'سن', 'ضرس', 'ناب']);
const SIDE: Record<string, Side> = {
  buccal: 'B', facial: 'B', labial: 'B', 'خدي': 'B', 'خارجي': 'B', 'شفوي': 'B', 'برا': 'B', 'بره': 'B',
  lingual: 'L', palatal: 'L', 'لساني': 'L', 'حنكي': 'L', 'داخلي': 'L', 'جوا': 'L', 'جوه': 'L',
};
const FLAG: Record<string, 'bop' | 'sup' | 'plaque'> = {
  bleeding: 'bop', bleed: 'bop', bop: 'bop', blood: 'bop', 'نزيف': 'bop', 'دم': 'bop', 'نزف': 'bop',
  suppuration: 'sup', pus: 'sup', 'صديد': 'sup', 'قيح': 'sup',
  plaque: 'plaque', 'بلاك': 'plaque', 'بلاكه': 'plaque', 'طبقة': 'plaque',
};
const REC = new Set(['recession', 'rec', 'انحسار', 'انحصار']);
const WHOLE: Record<string, 'mobility' | 'furcation'> = { mobility: 'mobility', mobile: 'mobility', 'حركة': 'mobility', 'حركه': 'mobility', 'تخلخل': 'mobility', 'متحركة': 'mobility', furcation: 'furcation', 'فركيشن': 'furcation', 'تشعب': 'furcation' };
const MISSING = new Set(['missing', 'absent', 'extracted', 'مفقود', 'مفقودة', 'مفقوده', 'مخلوع', 'مخلوعة', 'مخلوعه', 'مش موجودة']);

function tokens(text: string) {
  return text
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .toLowerCase()
    .replace(/[,.،؛;:!?]/g, ' ')
    .replace(/(\d)\s*(?:و|and)\s*(?=\d)/g, '$1 ') // "3 و 2" / "3 and 2"
    .split(/\s+/)
    .map((w) => w.replace(/^و(?=\S)/, '')) // "ونزيف" → "نزيف"
    .filter(Boolean);
}
const num = (w: string): number | null => (/^\d+$/.test(w) ? Number(w) : w in WORDS ? WORDS[w] : null);

/**
 * "tooth 16, 3 2 4, bleeding" → pocket depths on the buccal sites of 16 and bleeding on all three.
 * Several teeth may be said in one breath; each starts with the word tooth (or a bare tooth number at the start).
 * Numbers after the depths name sites 1–3 for a flag ("bleeding 1 3") or give recession values.
 */
export function parsePerio(text: string, current?: { tooth?: string; side?: Side }) {
  const w = tokens(text);
  const changes: Change[] = [];
  const unknown: string[] = [];
  let tooth = current?.tooth, side: Side = current?.side ?? 'B';
  let i = 0;
  const numbersAt = (j: number, max: number) => {
    const out: number[] = [];
    while (j < w.length && out.length < max) {
      const n = num(w[j]);
      if (n === null) {
        // Recognisers often join a short run: "324" → 3 2 4.
        if (/^\d{3}$/.test(w[j]) && out.length === 0) { out.push(...w[j].split('').map(Number)); j++; continue; }
        break;
      }
      if (/^\d{3}$/.test(w[j])) { out.push(...w[j].split('').map(Number)); j++; continue; }
      out.push(n); j++;
    }
    return { out: out.slice(0, max), next: j };
  };
  while (i < w.length) {
    const word = w[i];
    const sideWord = SIDE[word] ?? (word === 'b' ? 'B' : word === 'l' || word === 'p' ? 'L' : undefined);
    const isToothWord = TOOTH.has(word);
    const bareTooth = !tooth && num(word) !== null && PERIO_TEETH.includes(String(num(word)));
    if (isToothWord || bareTooth) {
      const j = isToothWord ? i + 1 : i;
      const n = j < w.length ? num(w[j]) : null;
      // "tooth one six" → 16
      const two = n !== null && n < 10 && j + 1 < w.length && num(w[j + 1]) !== null && num(w[j + 1])! < 10 ? Number(`${n}${num(w[j + 1])}`) : null;
      if (n !== null && PERIO_TEETH.includes(String(n))) { tooth = String(n); side = 'B'; i = j + 1; }
      else if (two !== null && PERIO_TEETH.includes(String(two))) { tooth = String(two); side = 'B'; i = j + 2; }
      else { unknown.push(w.slice(i, j + 1).join(' ')); i = j + 1; continue; }
      const { out, next } = numbersAt(i, 3);
      if (out.length) { pushDepths(out); i = next; }
      continue;
    }
    if (!tooth) { unknown.push(word); i++; continue; }
    if (sideWord) {
      side = sideWord; i++;
      const { out, next } = numbersAt(i, 3);
      if (out.length) { pushDepths(out); i = next; }
      continue;
    }
    if (word in FLAG) {
      const { out, next } = numbersAt(i + 1, 3);
      const pos = out.length ? out.filter((p) => p >= 1 && p <= 3).map((p) => p - 1) : [0, 1, 2];
      const sites = sitesFor(tooth, side);
      for (const p of pos) changes.push({ tooth, site: sites[p], field: FLAG[word], value: true });
      i = next; continue;
    }
    if (REC.has(word)) {
      const { out, next } = numbersAt(i + 1, 3);
      const sites = sitesFor(tooth, side);
      out.forEach((v, k) => changes.push({ tooth: tooth!, site: sites[k], field: 'rec', value: v }));
      if (!out.length) unknown.push(word);
      i = next; continue;
    }
    if (word in WHOLE) {
      const n = i + 1 < w.length ? num(w[i + 1]) : null;
      if (n !== null && n <= 3) { changes.push({ tooth, field: WHOLE[word], value: n }); i += 2; }
      else { unknown.push(word); i++; }
      continue;
    }
    if (MISSING.has(word)) { changes.push({ tooth, field: 'missing', value: true }); i++; continue; }
    if (num(word) !== null) {
      const { out, next } = numbersAt(i, 3);
      if (out.length) { pushDepths(out); i = next; continue; }
    }
    unknown.push(word); i++;
  }
  function pushDepths(vals: number[]) {
    const sites = sitesFor(tooth!, side);
    vals.forEach((v, k) => { if (v <= 15) changes.push({ tooth: tooth!, site: sites[k], field: 'pd', value: v }); });
  }
  return { changes, unknown, tooth, side };
}

export function applyChanges(data: PerioData, changes: Change[]): PerioData {
  const next: PerioData = structuredClone(data);
  for (const c of changes) {
    const t = (next[c.tooth] ??= { sites: {} });
    if (c.site) {
      const s = (t.sites[c.site] ??= {});
      (s as Record<string, unknown>)[c.field] = c.value;
    } else (t as Record<string, unknown>)[c.field] = c.value;
  }
  return next;
}

// ───────────────────────────── Summary (FR-PER-04 feed) and comparison (FR-PER-03)

export function summarize(data: PerioData) {
  let sites = 0, pdSum = 0, bop = 0, flagged = 0, pd4 = 0, pd6 = 0, plaque = 0, sup = 0, maxCal = 0;
  let teeth = 0, missing = 0, mobile = 0, furcation = 0;
  for (const t of PERIO_TEETH) {
    const d = data[t];
    if (!d) continue;
    if (d.missing) { missing++; continue; }
    const vals = Object.values(d.sites);
    if (vals.length) teeth++;
    if ((d.mobility ?? 0) > 0) mobile++;
    if ((d.furcation ?? 0) > 0) furcation++;
    for (const s of vals) {
      if (s.pd !== undefined) { sites++; pdSum += s.pd; if (s.pd >= 4) pd4++; if (s.pd >= 6) pd6++; maxCal = Math.max(maxCal, s.pd + (s.rec ?? 0)); }
      if (s.bop !== undefined || s.pd !== undefined) flagged++;
      if (s.bop) bop++;
      if (s.sup) sup++;
      if (s.plaque) plaque++;
    }
  }
  const pct = (n: number) => (flagged ? Math.round((n / flagged) * 1000) / 10 : 0);
  return {
    teeth, missing, sites, mean_pd: sites ? Math.round((pdSum / sites) * 10) / 10 : null,
    bop_pct: pct(bop), plaque_pct: pct(plaque), suppuration_sites: sup, sites_pd4: pd4, sites_pd6: pd6, max_cal: maxCal, mobile_teeth: mobile, furcation_teeth: furcation,
  };
}
export type PerioSummary = ReturnType<typeof summarize>;

/** Sites whose pocket or attachment loss is 2 mm or more worse than at the last finished exam. */
export function worsened(prev: PerioData, now: PerioData) {
  const out: { tooth: string; site: Site; before: number; after: number; measure: 'pd' | 'cal' }[] = [];
  for (const t of PERIO_TEETH) {
    const a = prev[t], b = now[t];
    if (!a || !b || a.missing || b.missing) continue;
    for (const s of SITES) {
      const x = a.sites[s], y = b.sites[s];
      if (x?.pd === undefined || y?.pd === undefined) continue;
      if (y.pd - x.pd >= 2) out.push({ tooth: t, site: s, before: x.pd, after: y.pd, measure: 'pd' });
      else if (x.rec !== undefined && y.rec !== undefined && (y.pd + y.rec) - (x.pd + x.rec) >= 2) {
        out.push({ tooth: t, site: s, before: x.pd + x.rec, after: y.pd + y.rec, measure: 'cal' });
      }
    }
  }
  return out;
}
