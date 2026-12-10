/**
 * Clinical prediction models (FRD §9). Pure functions: each takes what the record holds and returns a score
 * with the factors behind it, or "insufficient data" with the key inputs that are missing (FR-PRD-01, FR-PRD-04).
 * Decision support only: the dentist decides, and marks each score agreed or not (FR-PRD-03).
 *
 * The rules are versioned here; the platform admin picks which version is live and can roll back (FR-PRD-06).
 */
import { createHash } from 'node:crypto';
import { PERIO_TEETH, type PerioData, type PerioSummary, worsened } from './perio.js';

export type Level = 'low' | 'moderate' | 'high' | 'extreme';
export interface Factor { code: string; effect: 'up' | 'down'; weight: number; value?: string | number }
export interface Outcome {
  status: 'scored' | 'insufficient';
  level: Level | null;
  value: number | null;
  result: Record<string, unknown>;
  factors: Factor[];
  missing: string[];
}

export interface ModelInfo {
  code: string;
  /** FR-PRD-05: phase 2/3 models are labelled and enabled per clinic by the Admin. */
  label: 'live' | 'pilot';
  versions: { version: string; notes_en: string; notes_ar: string }[];
}
export const MODELS: ModelInfo[] = [
  { code: 'PRD-CARIES', label: 'live', versions: [
    { version: 'car-1.0', notes_en: 'First release: CAMBRA-style points', notes_ar: 'أول إصدار: نقاط على طريقة CAMBRA' },
    { version: 'car-1.1', notes_en: 'Sugar intake weighted higher; extreme needs dry mouth', notes_ar: 'وزن أعلى للسكريات، والخطر الشديد بيحتاج جفاف الفم' },
  ] },
  { code: 'PRD-PERIO', label: 'live', versions: [
    { version: 'per-1.0', notes_en: '2018 staging and grading, 12-month progression, 10-year tooth loss', notes_ar: 'تصنيف ٢٠١٨ (المرحلة والدرجة)، تطور ١٢ شهر، وفقد الأسنان في ١٠ سنين' },
  ] },
  { code: 'PRD-SURG', label: 'live', versions: [
    { version: 'srg-1.0', notes_en: 'MRONJ from antiresorptives; nerve proximity of lower third molars on CBCT', notes_ar: 'خطر نخر الفك من أدوية العظام، وقرب العصب من ضرس العقل السفلي على الأشعة المقطعية' },
  ] },
  { code: 'PRD-SYS', label: 'pilot', versions: [
    { version: 'sys-0.1', notes_en: 'Pilot: possible undiagnosed diabetes from perio exam, age and BMI', notes_ar: 'تجريبي: احتمال سكر غير مشخّص من فحص اللثة والسن ومؤشر كتلة الجسم' },
  ] },
];
export const MODEL_CODES = MODELS.map((m) => m.code);
export const latestVersion = (code: string) => MODELS.find((m) => m.code === code)!.versions.at(-1)!.version;

export function inputsHash(version: string, input: unknown) {
  return createHash('sha256').update(version).update(JSON.stringify(input)).digest('hex').slice(0, 32);
}

const logistic = (z: number) => 1 / (1 + Math.exp(-z));
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const insufficient = (missing: string[], factors: Factor[] = [], result: Record<string, unknown> = {}): Outcome =>
  ({ status: 'insufficient', level: null, value: null, result, factors, missing });

export function ageAt(dob: string | Date | null, at = new Date()) {
  if (!dob) return null;
  const d = new Date(dob);
  let a = at.getUTCFullYear() - d.getUTCFullYear();
  if (at.getUTCMonth() < d.getUTCMonth() || (at.getUTCMonth() === d.getUTCMonth() && at.getUTCDate() < d.getUTCDate())) a--;
  return a;
}

/** Medicines that dry the mouth (FR-CAR-01). Terms as recorded in the medical file. */
export const XEROSTOMIC = ['ssri', 'tricyclic', 'antihistamine', 'anticholinergic', 'antipsychotic', 'diuretic', 'beta_blocker', 'opioid', 'benzodiazepine'];
export const DRY_MOUTH_CONDITIONS = ['dry_mouth', 'xerostomia', 'sjogren', 'head_neck_radiation'];
export const ANTIRESORPTIVES = ['alendronate', 'risedronate', 'ibandronate', 'zoledronate', 'pamidronate', 'denosumab'];

// ───────────────────────────── PRD-CARIES (FR-CAR-01..03)

export interface CariesInput {
  ageYears: number | null;
  /** The teeth have been charted (or an X-ray reading accepted), so past caries is known. */
  charted: boolean;
  activeLesions: number;
  recentRestorations: number;
  plaquePct: number | null;
  sugar: 'low' | 'moderate' | 'high' | null;
  fluoride: 'none' | 'toothpaste' | 'toothpaste_plus' | null;
  dryMouth: string[];
  diabetes: boolean;
}

const CARIES_PARAMS: Record<string, { sugarHigh: number; extremeNeedsDryMouth: boolean; extremeScore: number }> = {
  'car-1.0': { sugarHigh: 2, extremeNeedsDryMouth: false, extremeScore: 8 },
  'car-1.1': { sugarHigh: 3, extremeNeedsDryMouth: true, extremeScore: 99 },
};

export function cariesRisk(i: CariesInput, version: string): Outcome {
  const p = CARIES_PARAMS[version] ?? CARIES_PARAMS['car-1.1'];
  const missing: string[] = [];
  if (!i.charted) missing.push('chart');
  if (!i.sugar) missing.push('diet');
  if (!i.fluoride) missing.push('fluoride');
  const optional = [...(i.plaquePct === null ? ['plaque'] : []), ...(i.ageYears === null ? ['age'] : [])];
  if (missing.length) return insufficient([...missing, ...optional]);

  const f: Factor[] = [];
  const add = (code: string, weight: number, value?: string | number) => { if (weight) f.push({ code, effect: weight > 0 ? 'up' : 'down', weight, value }); };
  add('active_caries', i.activeLesions >= 3 ? 5 : i.activeLesions >= 1 ? 3 : 0, i.activeLesions);
  add('recent_restorations', i.recentRestorations >= 1 ? 2 : 0, i.recentRestorations);
  add('sugar', i.sugar === 'high' ? p.sugarHigh : i.sugar === 'moderate' ? 1 : 0, i.sugar!);
  if (i.plaquePct !== null) add('plaque', i.plaquePct > 40 ? 2 : i.plaquePct >= 20 ? 1 : 0, i.plaquePct);
  add('dry_mouth', i.dryMouth.length ? 2 : 0, i.dryMouth.join(', '));
  add('diabetes', i.diabetes ? 1 : 0);
  if (i.ageYears !== null) add('age', i.ageYears < 15 || i.ageYears >= 65 ? 1 : 0, i.ageYears);
  add('fluoride', i.fluoride === 'none' ? 1 : i.fluoride === 'toothpaste_plus' ? -1 : 0, i.fluoride!);

  const score = f.reduce((s, x) => s + x.weight, 0);
  let level: Level = score <= 1 ? 'low' : score <= 3 ? 'moderate' : 'high';
  if (level === 'high' && ((i.dryMouth.length && (p.extremeNeedsDryMouth || score >= 6)) || score >= p.extremeScore)) level = 'extreme';

  // FR-CAR-03: recall and prevention for the level, which the dentist adds to the plan in one click.
  const prevention: { code: string; reason: string }[] = [];
  if (level !== 'low') prevention.push({ code: 'PED-FLUOR', reason: 'fluoride' });
  if ((level === 'high' || level === 'extreme') && i.ageYears !== null && i.ageYears < 18) prevention.push({ code: 'SEALANT', reason: 'sealants' });
  if (i.sugar !== 'low' && level !== 'low') prevention.push({ code: 'DIET-CNS', reason: 'diet' });
  const recall = { low: 12, moderate: 6, high: 3, extreme: 3 }[level];
  f.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { status: 'scored', level, value: score, factors: f, missing: optional, result: { score, recall_months: recall, prevention } };
}

// ───────────────────────────── PRD-PERIO (FR-PRP-01..03)

export interface PerioExamIn { data: PerioData; summary: PerioSummary; at: string }
export interface PerioInput {
  ageYears: number | null;
  exam: PerioExamIn | null;
  previous: PerioExamIn | null;
  /** Accepted bone-loss readings from X-rays (IMG-AIX), by tooth. */
  boneLoss: { tooth: string | null; severity: 'initial' | 'moderate' | 'advanced' | null }[];
  smoking: 'never' | 'former' | 'current' | null;
  cigarettes: number | null;
  diabetes: boolean;
}

const BONE_PCT = { initial: 10, moderate: 25, advanced: 50 } as const;
const BONE_STAGE = { initial: 1, moderate: 2, advanced: 3 } as const;
const STAGES = ['I', 'II', 'III', 'IV'] as const;

/** Clinical attachment loss from the chart: pocket depth plus recession, less the ~1 mm the margin normally sits above the CEJ. */
const cal = (pd: number, rec = 0) => Math.max(0, pd + rec - 1);

export function perioRisk(i: PerioInput, _version: string): Outcome {
  const optional = [
    ...(i.smoking === null ? ['smoking'] : []),
    ...(i.boneLoss.length === 0 ? ['bone_loss_xray'] : []),
    ...(i.previous === null ? ['previous_exam'] : []),
    ...(i.ageYears === null ? ['age'] : []),
  ];
  if (!i.exam) return insufficient(['perio_exam', ...optional]);
  const { data, summary } = i.exam;

  // Per tooth: the worst site, mobility, furcation and bone loss.
  const boneBy = new Map<string, keyof typeof BONE_PCT>();
  for (const b of i.boneLoss) if (b.tooth && b.severity && (!boneBy.has(b.tooth) || BONE_PCT[b.severity] > BONE_PCT[boneBy.get(b.tooth)!])) boneBy.set(b.tooth, b.severity);
  const worstBone = i.boneLoss.reduce<keyof typeof BONE_PCT | null>((w, b) => (b.severity && (!w || BONE_PCT[b.severity] > BONE_PCT[w]) ? b.severity : w), null);
  const teeth: { tooth: string; pd: number; cal: number; mobility: number; furcation: number; bone: keyof typeof BONE_PCT | null }[] = [];
  for (const t of PERIO_TEETH) {
    const d = data[t];
    if (!d || d.missing) continue;
    let pd = 0, c = 0;
    for (const s of Object.values(d.sites)) if (s.pd !== undefined) { pd = Math.max(pd, s.pd); c = Math.max(c, cal(s.pd, s.rec ?? 0)); }
    if (!Object.keys(d.sites).length && !d.mobility && !d.furcation) continue;
    teeth.push({ tooth: t, pd, cal: c, mobility: d.mobility ?? 0, furcation: d.furcation ?? 0, bone: boneBy.get(t) ?? null });
  }
  const diseased = teeth.filter((t) => (t.pd >= 4 && t.cal >= 3) || (t.bone && t.bone !== 'initial'));
  const periodontitis = diseased.length >= 2;
  const f: Factor[] = [];
  const smoker = i.smoking === 'current';
  const heavy = smoker && (i.cigarettes ?? 0) >= 10;

  let stage: number | null = null, grade: 'A' | 'B' | 'C' | null = null, extent: 'localized' | 'generalized' | null = null;
  let diagnosis: 'healthy' | 'gingivitis' | 'periodontitis';
  if (periodontitis) {
    diagnosis = 'periodontitis';
    const maxCal = Math.max(...diseased.map((t) => t.cal));
    stage = maxCal >= 5 ? 3 : maxCal >= 3 ? 2 : 1;
    if (worstBone) stage = Math.max(stage, BONE_STAGE[worstBone]);
    // Complexity: deep pockets or furcation make it stage III; heavy tooth loss or a collapsing bite stage IV.
    if (stage >= 2 && (summary.sites_pd6 > 0 || teeth.some((t) => t.furcation >= 2))) stage = Math.max(stage, 3);
    if (stage >= 3 && (summary.missing >= 5 || (teeth.length < 20 && teeth.filter((t) => t.mobility >= 2).length >= 2))) stage = 4;
    extent = diseased.length / Math.max(teeth.length, 1) >= 0.3 ? 'generalized' : 'localized';

    // Grade: direct evidence from the last exam, else bone loss for age, else B; then smoking and diabetes.
    let g: 0 | 1 | 2 = 1;
    const worse = i.previous ? worsened(i.previous.data, data) : [];
    const days = i.previous ? (new Date(i.exam.at).getTime() - new Date(i.previous.at).getTime()) / 86400000 : 0;
    if (i.previous && days >= 180) {
      g = worse.length >= 3 ? 2 : worse.length >= 1 ? 1 : 0;
      f.push({ code: 'progression_seen', effect: worse.length ? 'up' : 'down', weight: worse.length ? 0.3 * Math.min(worse.length, 4) : -0.2, value: worse.length });
    } else if (worstBone && i.ageYears) {
      const ratio = BONE_PCT[worstBone] / i.ageYears;
      g = ratio > 1 ? 2 : ratio >= 0.25 ? 1 : 0;
      f.push({ code: 'bone_loss_for_age', effect: g ? 'up' : 'down', weight: g === 2 ? 0.8 : g === 1 ? 0.2 : -0.3, value: round(ratio, 2) });
    }
    if (heavy) g = 2; else if (smoker && g < 1) g = 1;
    if (i.diabetes && g < 1) g = 1;
    grade = (['A', 'B', 'C'] as const)[g];
  } else {
    diagnosis = summary.bop_pct >= 10 ? 'gingivitis' : 'healthy';
  }

  // 12-month progression (FR-PRP-02).
  let z: number;
  if (periodontitis) {
    z = -2.2 + [0, 0.5, 1, 1.4][stage! - 1] + { A: -0.4, B: 0, C: 0.8 }[grade!];
    f.push({ code: 'stage', effect: 'up', weight: [0, 0.5, 1, 1.4][stage! - 1], value: STAGES[stage! - 1] });
    if (grade !== 'B') f.push({ code: 'grade', effect: grade === 'C' ? 'up' : 'down', weight: grade === 'C' ? 0.8 : -0.4, value: grade! });
    const worse = i.previous ? worsened(i.previous.data, data).length : 0;
    z += 0.3 * Math.min(worse, 4);
  } else {
    z = -3.5;
  }
  const bopW = 0.02 * (summary.bop_pct - 20);
  z += bopW; f.push({ code: 'bleeding', effect: bopW >= 0 ? 'up' : 'down', weight: round(bopW, 2), value: summary.bop_pct });
  const deepW = 0.15 * Math.min(summary.sites_pd6, 13);
  if (deepW) { z += deepW; f.push({ code: 'deep_pockets', effect: 'up', weight: round(deepW, 2), value: summary.sites_pd6 }); }
  if (smoker) { z += 0.6; f.push({ code: 'smoking', effect: 'up', weight: 0.6, value: i.cigarettes ?? '' }); }
  if (i.diabetes) { z += 0.4; f.push({ code: 'diabetes', effect: 'up', weight: 0.4 }); }
  const progression = logistic(z);
  const level: Level = progression >= 0.35 ? 'high' : progression >= 0.15 ? 'moderate' : 'low';

  // 10-year tooth loss per tooth (FR-PRP-02).
  const toothLoss: Record<string, number> = {};
  for (const t of teeth) {
    const molar = ['6', '7', '8'].includes(t.tooth[1]);
    const zt = -4.2 + 0.5 * Math.max(0, t.pd - 3) + 0.8 * t.mobility + 0.7 * t.furcation
      + (t.bone ? { initial: 0.3, moderate: 0.8, advanced: 1.5 }[t.bone] : 0) + (smoker ? 0.5 : 0) + (i.diabetes ? 0.4 : 0) + (molar ? 0.2 : 0);
    toothLoss[t.tooth] = round(logistic(zt), 3);
  }
  const atRisk = Object.entries(toothLoss).filter(([, p]) => p >= 0.2).sort((a, b) => b[1] - a[1]).map(([t]) => t);

  // FR-PRP-03: maintenance interval and specialist referral.
  const interval = !periodontitis ? (diagnosis === 'gingivitis' ? 6 : 12) : level === 'high' || stage! >= 3 ? 3 : level === 'moderate' ? 4 : 6;
  const refer = periodontitis && (stage! >= 3 || grade === 'C');
  const plan = periodontitis
    ? [{ code: 'SRP', quadrants: quadrants(diseased.map((t) => t.tooth)) }, { code: 'PERIO-MAINT', quadrants: [] as string[] }]
    : diagnosis === 'gingivitis' ? [{ code: 'SCALE', quadrants: [] as string[] }] : [];
  f.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return {
    status: 'scored', level, value: round(progression), factors: f, missing: optional,
    result: {
      diagnosis, stage: stage ? STAGES[stage - 1] : null, grade, extent, progression_12m: round(progression),
      tooth_loss_10y: toothLoss, teeth_at_risk: atRisk, maintenance_months: interval, refer, plan,
    },
  };
}

const quadrants = (teeth: string[]) => [...new Set(teeth.map((t) => t[0]))].sort();

// ───────────────────────────── PRD-SURG (FR-SUR-01..03)

export type NerveClass = 'no_contact' | 'within_2mm' | 'contact';
export interface Antiresorptive { term: string; label: string; since: string | null; route: 'oral' | 'iv' | 'sc' | null; indication: 'osteoporosis' | 'cancer' | null }
export interface SurgInput {
  ageYears: number | null;
  tooth: string | null;
  procedure: string;
  drugs: Antiresorptive[];
  steroids: boolean;
  diabetes: boolean;
  smoking: boolean;
  hasCbct: boolean;
  nerve: { class: NerveClass; decided: boolean } | null;
  at: string;
}

const ORDER: Level[] = ['low', 'moderate', 'high', 'extreme'];
const maxLevel = (a: Level, b: Level) => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);
const up = (l: Level): Level => ORDER[Math.min(ORDER.indexOf(l) + 1, 2)];

/** MRONJ base risk (%) by drug, indication and years of use (AAOMS 2022 position paper, rounded). */
function mronjBase(d: Antiresorptive, years: number): { pct: number; level: Level } {
  const cancer = d.indication === 'cancer';
  if (d.term === 'denosumab') return cancer ? { pct: 1.9, level: 'high' } : { pct: 0.04, level: years >= 4 ? 'moderate' : 'low' };
  if (d.term === 'zoledronate' || d.term === 'pamidronate' || d.route === 'iv') return cancer ? { pct: 1.6, level: 'high' } : { pct: 0.02, level: years >= 4 ? 'moderate' : 'low' };
  return years >= 4 ? { pct: 0.2, level: 'moderate' } : { pct: 0.05, level: 'low' };
}

export function surgicalRisk(i: SurgInput, _version: string): Outcome {
  const f: Factor[] = [];
  const missing: string[] = [];
  const keyMissing: string[] = [];
  let level: Level = 'low';
  let mronj: { level: Level; pct: number; drug: string } | null = null;

  // FR-SUR-02: antiresorptives and MRONJ.
  for (const d of i.drugs) {
    const needIndication = d.term === 'zoledronate' || d.term === 'denosumab' || d.term === 'pamidronate';
    if (!d.since) keyMissing.push(`duration:${d.term}`);
    if (needIndication && !d.indication) keyMissing.push(`indication:${d.term}`);
  }
  if (i.drugs.length && !keyMissing.length) {
    for (const d of i.drugs) {
      const years = (new Date(i.at).getTime() - new Date(`${d.since}-01`).getTime()) / (365.25 * 86400000);
      const b = mronjBase(d, years);
      f.push({ code: 'antiresorptive', effect: 'up', weight: b.level === 'high' ? 2 : b.level === 'moderate' ? 1 : 0.5, value: `${d.label} · ${Math.max(0, Math.round(years * 10) / 10)}y` });
      if (!mronj || ORDER.indexOf(b.level) > ORDER.indexOf(mronj.level)) mronj = { level: b.level, pct: b.pct, drug: d.label };
    }
    const mods: [string, boolean][] = [
      ['age_over_65', (i.ageYears ?? 0) > 65], ['mandible', !!i.tooth && ['3', '4'].includes(i.tooth[0])],
      ['steroids', i.steroids], ['diabetes', i.diabetes], ['smoking', i.smoking],
    ];
    let n = 0;
    for (const [code, on] of mods) if (on) { n++; f.push({ code, effect: 'up', weight: 0.5 }); }
    if (mronj) {
      mronj.pct = round(mronj.pct * 1.5 ** n, 2);
      if (n >= 2) mronj.level = up(mronj.level);
      level = maxLevel(level, mronj.level);
    }
  }

  // FR-SUR-01: nerve proximity for a lower third molar, read on a CBCT.
  let nerve: { class: NerveClass; decided: boolean; suggestion: string | null } | null = null;
  if (i.tooth === '38' || i.tooth === '48') {
    if (!i.hasCbct) missing.push('cbct');
    else if (!i.nerve) missing.push('nerve_assessment');
    else {
      const l: Level = i.nerve.class === 'contact' ? 'high' : i.nerve.class === 'within_2mm' ? 'moderate' : 'low';
      nerve = { ...i.nerve, suggestion: l === 'high' ? 'coronectomy_or_referral' : null };
      f.push({ code: 'nerve_proximity', effect: l === 'low' ? 'down' : 'up', weight: l === 'high' ? 2 : l === 'moderate' ? 1 : -0.5, value: i.nerve.class });
      level = maxLevel(level, l);
    }
  }
  if (i.ageYears === null) missing.push('age');

  // Missing duration or indication of an antiresorptive: no score, and the alert still needs acknowledging (FR-SUR-03).
  if (keyMissing.length) return { ...insufficient([...keyMissing, ...missing], f, { mronj: null, nerve, requires_ack: true, drugs: i.drugs.map((d) => d.label) }) };
  f.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return {
    status: 'scored', level, value: mronj?.pct ?? null, factors: f, missing,
    result: { mronj, nerve, requires_ack: level === 'high', tooth: i.tooth, procedure: i.procedure },
  };
}

// ───────────────────────────── PRD-SYS pilot (FR-SYS-02)

export interface SysInput { ageYears: number | null; exam: PerioExamIn | null; heightCm: number | null; weightKg: number | null; diabetesKnown: boolean }

export function diabetesScreen(i: SysInput, _version: string): Outcome {
  if (i.diabetesKnown) return { status: 'scored', level: 'low', value: null, factors: [], missing: [], result: { already_diagnosed: true, suggest_hba1c: false } };
  const missing = [...(!i.exam ? ['perio_exam'] : []), ...(!i.heightCm || !i.weightKg ? ['bmi'] : []), ...(i.ageYears === null ? ['age'] : [])];
  if (missing.length) return insufficient(missing);
  const bmi = i.weightKg! / (i.heightCm! / 100) ** 2;
  let recession = 0;
  for (const d of Object.values(i.exam!.data)) for (const s of Object.values(d.sites)) if ((s.rec ?? 0) >= 3) recession++;
  const f: Factor[] = [
    { code: 'age', effect: i.ageYears! >= 40 ? 'up' : 'down', weight: round(0.04 * (i.ageYears! - 40), 2), value: i.ageYears! },
    { code: 'bmi', effect: bmi >= 25 ? 'up' : 'down', weight: round(0.12 * (bmi - 25), 2), value: round(bmi, 1) },
    { code: 'mobile_teeth', effect: 'up', weight: round(0.35 * Math.min(i.exam!.summary.mobile_teeth, 4), 2), value: i.exam!.summary.mobile_teeth },
    { code: 'recession', effect: 'up', weight: round(0.08 * Math.min(recession, 10), 2), value: recession },
    { code: 'bleeding', effect: 'up', weight: round(0.01 * i.exam!.summary.bop_pct, 2), value: i.exam!.summary.bop_pct },
  ].filter((x) => x.weight !== 0) as Factor[];
  const p = logistic(-3 + f.reduce((s, x) => s + x.weight, 0));
  const level: Level = p >= 0.3 ? 'high' : p >= 0.12 ? 'moderate' : 'low';
  f.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { status: 'scored', level, value: round(p), factors: f, missing: [], result: { bmi: round(bmi, 1), probability: round(p), suggest_hba1c: level !== 'low' } };
}
