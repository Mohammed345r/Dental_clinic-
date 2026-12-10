/**
 * Prescription safety checks — FR-RX-02..04, FR-MED-07.
 *
 * A deterministic rule engine over the patient's medical file (clinic-recorded and
 * patient-reported). An LLM-based reviewer can be layered on top later; these rules
 * stay as the floor and are what blocks a prescription. Every finding names its source.
 */
export interface Drug { id: string; generic: string; name_en: string; classes: string[] }
export interface MedicalItem {
  kind: string; term: string; label: string; source: 'clinic' | 'patient'; recorded_at: string | Date;
}
export interface PatientFacts { ageYears: number | null }
export type Severity = 'high' | 'moderate' | 'low';
export interface RxAlert {
  code: string;
  severity: Severity;
  blocking: boolean;
  reason_en: string;
  reason_ar: string;
  source: { kind: 'clinic' | 'patient' | 'profile'; label: string; date: string | null } | null;
  alternatives: string[];  // generic names
}

const has = (d: Drug, x: string) => d.generic === x || d.classes.includes(x);

/** Allergy term → drug classes it also implies (cross-allergy). */
const CROSS: Record<string, { cls: string; severity: Severity }[]> = {
  penicillin: [{ cls: 'cephalosporin', severity: 'moderate' }],
  sulfonamide: [{ cls: 'sulfonylurea', severity: 'low' }],
  nsaid: [{ cls: 'aspirin', severity: 'high' }],
  aspirin: [{ cls: 'nsaid', severity: 'high' }],
};

/** Interactions: drug class/generic × current medication term. */
const INTERACTIONS: { drug: string; med: string; severity: Severity; en: string; ar: string }[] = [
  { drug: 'nsaid', med: 'warfarin', severity: 'high', en: 'NSAIDs raise bleeding risk with warfarin', ar: 'المسكنات غير الستيرويدية بتزود خطر النزيف مع الوارفارين' },
  { drug: 'nsaid', med: 'anticoagulant', severity: 'high', en: 'NSAIDs raise bleeding risk with anticoagulants', ar: 'المسكنات غير الستيرويدية بتزود خطر النزيف مع مضادات التجلط' },
  { drug: 'aspirin', med: 'warfarin', severity: 'high', en: 'Aspirin raises bleeding risk with warfarin', ar: 'الأسبرين بيزود خطر النزيف مع الوارفارين' },
  { drug: 'metronidazole', med: 'warfarin', severity: 'high', en: 'Metronidazole strongly increases warfarin effect', ar: 'الميترونيدازول بيزود تأثير الوارفارين بشدة' },
  { drug: 'nsaid', med: 'methotrexate', severity: 'high', en: 'NSAIDs reduce methotrexate clearance', ar: 'المسكنات غير الستيرويدية بتقلل التخلص من الميثوتريكسات' },
  { drug: 'nsaid', med: 'ssri', severity: 'moderate', en: 'NSAIDs with SSRIs raise bleeding risk', ar: 'المسكنات مع مضادات الاكتئاب SSRI بتزود خطر النزيف' },
  { drug: 'nsaid', med: 'ace_inhibitor', severity: 'moderate', en: 'NSAIDs reduce the effect of blood-pressure medicine and strain the kidneys', ar: 'المسكنات بتقلل تأثير أدوية الضغط وبتجهد الكلى' },
  { drug: 'macrolide', med: 'statin', severity: 'moderate', en: 'Clarithromycin/erythromycin raise statin levels', ar: 'الكلاريثرومايسين بيرفع مستوى أدوية الكوليسترول' },
  { drug: 'metronidazole', med: 'alcohol', severity: 'moderate', en: 'Metronidazole with alcohol causes a severe reaction', ar: 'الميترونيدازول مع الكحول بيعمل تفاعل شديد' },
];

/** Conditions × drug class. */
const CONDITIONS: { cond: string; drug: string; severity: Severity; en: string; ar: string }[] = [
  { cond: 'pregnancy', drug: 'tetracycline', severity: 'high', en: 'Tetracyclines are contraindicated in pregnancy', ar: 'التتراسيكلين ممنوع أثناء الحمل' },
  { cond: 'pregnancy', drug: 'nsaid', severity: 'moderate', en: 'Avoid NSAIDs in pregnancy, especially the third trimester', ar: 'تجنب المسكنات غير الستيرويدية في الحمل خصوصًا آخر 3 شهور' },
  { cond: 'breastfeeding', drug: 'tetracycline', severity: 'moderate', en: 'Tetracyclines pass into breast milk', ar: 'التتراسيكلين بيوصل للبن الرضاعة' },
  { cond: 'breastfeeding', drug: 'metronidazole', severity: 'moderate', en: 'Metronidazole passes into breast milk', ar: 'الميترونيدازول بيوصل للبن الرضاعة' },
  { cond: 'kidney_disease', drug: 'nsaid', severity: 'high', en: 'NSAIDs can worsen kidney disease', ar: 'المسكنات غير الستيرويدية ممكن تسوء حالة الكلى' },
  { cond: 'liver_disease', drug: 'paracetamol', severity: 'moderate', en: 'Reduce paracetamol dose in liver disease', ar: 'قلل جرعة الباراسيتامول مع أمراض الكبد' },
  { cond: 'bleeding_disorder', drug: 'nsaid', severity: 'high', en: 'NSAIDs raise bleeding risk in bleeding disorders', ar: 'المسكنات بتزود خطر النزيف مع اضطرابات التجلط' },
  { cond: 'asthma', drug: 'nsaid', severity: 'moderate', en: 'NSAIDs can trigger asthma', ar: 'المسكنات ممكن تثير الربو' },
  { cond: 'peptic_ulcer', drug: 'nsaid', severity: 'high', en: 'NSAIDs can cause ulcer bleeding', ar: 'المسكنات ممكن تسبب نزيف القرحة' },
  { cond: 'diabetes', drug: 'corticosteroid', severity: 'moderate', en: 'Steroids raise blood sugar', ar: 'الكورتيزون بيرفع السكر' },
];

const ALTERNATIVES: Record<string, string[]> = {
  penicillin: ['clindamycin', 'azithromycin'],
  cephalosporin: ['clindamycin', 'azithromycin'],
  nsaid: ['paracetamol'],
  aspirin: ['paracetamol'],
  tetracycline: ['amoxicillin'],
  metronidazole: ['amoxicillin', 'clindamycin'],
  macrolide: ['amoxicillin'],
};
const altFor = (d: Drug) => [...new Set([d.generic, ...d.classes].flatMap((c) => ALTERNATIVES[c] ?? []))].filter((g) => g !== d.generic);

const src = (m: MedicalItem): RxAlert['source'] => ({
  kind: m.source, label: m.label, date: m.recorded_at ? new Date(m.recorded_at).toISOString().slice(0, 10) : null,
});

export function checkDrug(drug: Drug, file: MedicalItem[], facts: PatientFacts, alreadyOnRx: Drug[] = []): RxAlert[] {
  const out: RxAlert[] = [];
  const add = (a: Omit<RxAlert, 'blocking' | 'alternatives'> & { blocking?: boolean }) =>
    out.push({ blocking: a.blocking ?? a.severity === 'high', alternatives: altFor(drug), ...a });

  for (const m of file) {
    if (m.kind === 'allergy') {
      if (has(drug, m.term)) {
        add({ code: 'allergy', severity: 'high', blocking: true, source: src(m),
          reason_en: `Documented allergy: ${m.label}`, reason_ar: `حساسية مسجلة: ${m.label}` });
      } else {
        for (const c of CROSS[m.term] ?? []) {
          if (has(drug, c.cls)) add({ code: 'cross_allergy', severity: c.severity, source: src(m),
            reason_en: `Possible cross-allergy with ${m.label}`, reason_ar: `احتمال حساسية متبادلة مع ${m.label}` });
        }
      }
    }
    if (m.kind === 'medication') {
      for (const i of INTERACTIONS) if (m.term === i.med && has(drug, i.drug)) {
        add({ code: 'interaction', severity: i.severity, source: src(m), reason_en: `${i.en} (${m.label})`, reason_ar: `${i.ar} (${m.label})` });
      }
      if (drug.classes.includes('nsaid') && m.term !== drug.generic && ['nsaid', 'ibuprofen', 'diclofenac', 'naproxen'].includes(m.term)) {
        add({ code: 'duplicate', severity: 'moderate', source: src(m), reason_en: `Already takes an NSAID (${m.label})`, reason_ar: `بياخد مسكن من نفس النوع (${m.label})` });
      }
    }
    if (m.kind === 'condition') {
      for (const c of CONDITIONS) if (m.term === c.cond && has(drug, c.drug)) {
        add({ code: 'condition', severity: c.severity, source: src(m), reason_en: c.en, reason_ar: c.ar });
      }
    }
  }

  if (facts.ageYears !== null) {
    if (facts.ageYears < 8 && has(drug, 'tetracycline')) add({ code: 'age', severity: 'high', source: { kind: 'profile', label: `${facts.ageYears}y`, date: null },
      reason_en: 'Tetracyclines stain developing teeth (under 8)', reason_ar: 'التتراسيكلين بيلوّن الأسنان تحت سن 8' });
    if (facts.ageYears < 16 && has(drug, 'aspirin')) add({ code: 'age', severity: 'high', source: { kind: 'profile', label: `${facts.ageYears}y`, date: null },
      reason_en: 'Aspirin under 16: risk of Reye\'s syndrome', reason_ar: 'الأسبرين تحت 16 سنة: خطر متلازمة راي' });
  }

  for (const other of alreadyOnRx) {
    if (other.id === drug.id) continue;
    const shared = drug.classes.filter((c) => other.classes.includes(c) && ['nsaid', 'penicillin', 'cephalosporin', 'macrolide', 'tetracycline'].includes(c));
    if (shared.length) add({ code: 'duplicate', severity: 'moderate', source: null,
      reason_en: `Same class as ${other.name_en} on this prescription`, reason_ar: `نفس نوع ${other.name_en} في الروشتة دي` });
    for (const i of INTERACTIONS) if ((has(drug, i.drug) && has(other, i.med)) || (has(other, i.drug) && has(drug, i.med))) {
      add({ code: 'interaction', severity: i.severity, source: null, reason_en: `${i.en} (on this prescription)`, reason_ar: `${i.ar} (في الروشتة دي)` });
    }
  }
  return out;
}

export const isBlocking = (alerts: RxAlert[]) => alerts.some((a) => a.blocking);
