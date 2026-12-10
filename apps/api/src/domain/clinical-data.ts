/** Starter clinical data copied into each new clinic; the clinic edits its own copy. */

export interface ProcedureSeed {
  code: string; en: string; ar: string; category: string; chart?: string; perSurface?: boolean; minutes: number; egp: number;
  /** Patients may book it online (FR-BOOK-02). */ online?: boolean;
  /** Send a recall this many months after it is done (FR-REM-01). */ recall?: number;
}

export const PROCEDURES: ProcedureSeed[] = [
  { code: 'EXAM', en: 'Examination & consultation', ar: 'كشف واستشارة', category: 'checkup', minutes: 20, egp: 300, online: true, recall: 6 },
  { code: 'XR-PA', en: 'Periapical X-ray', ar: 'أشعة صغيرة', category: 'checkup', minutes: 10, egp: 150 },
  { code: 'SCALE', en: 'Scaling & polishing', ar: 'تنظيف جير وتلميع', category: 'hygiene', minutes: 45, egp: 800, online: true, recall: 6 },
  { code: 'FIL-COMP', en: 'Composite filling', ar: 'حشو تجميلي', category: 'restorative', chart: 'filling', perSurface: true, minutes: 45, egp: 900 },
  { code: 'FIL-AMAL', en: 'Amalgam filling', ar: 'حشو أملجم', category: 'restorative', chart: 'filling', perSurface: true, minutes: 40, egp: 600 },
  { code: 'RCT-ANT', en: 'Root canal, anterior', ar: 'حشو عصب، سنة أمامية', category: 'endo', chart: 'root_canal', minutes: 60, egp: 1800 },
  { code: 'RCT-MOL', en: 'Root canal, molar', ar: 'حشو عصب، ضرس', category: 'endo', chart: 'root_canal', minutes: 90, egp: 3000 },
  { code: 'CRN-PFM', en: 'Porcelain-fused-to-metal crown', ar: 'طربوش بورسلين على معدن', category: 'prosthetic', chart: 'crown', minutes: 60, egp: 2500 },
  { code: 'CRN-ZR', en: 'Zirconia crown', ar: 'طربوش زيركون', category: 'prosthetic', chart: 'crown', minutes: 60, egp: 4500 },
  { code: 'CRN-TMP', en: 'Temporary crown', ar: 'طربوش مؤقت', category: 'prosthetic', chart: 'temp_crown', minutes: 30, egp: 500 },
  { code: 'EXT-S', en: 'Simple extraction', ar: 'خلع بسيط', category: 'surgery', chart: 'missing', minutes: 30, egp: 600 },
  { code: 'EXT-SURG', en: 'Surgical extraction', ar: 'خلع جراحي', category: 'surgery', chart: 'missing', minutes: 60, egp: 2000 },
  { code: 'IMPL', en: 'Implant fixture', ar: 'زرعة', category: 'surgery', chart: 'implant', minutes: 90, egp: 15000 },
  { code: 'VENEER', en: 'Porcelain veneer', ar: 'فينير', category: 'cosmetic', chart: 'cosmetic', perSurface: true, minutes: 60, egp: 5000 },
  { code: 'WHITEN', en: 'In-office whitening', ar: 'تبييض في العيادة', category: 'cosmetic', minutes: 60, egp: 3500, online: true },
  { code: 'ORTHO-CONS', en: 'Orthodontic consultation', ar: 'استشارة تقويم', category: 'ortho', minutes: 30, egp: 400, online: true },
  { code: 'ORTHO-FIX', en: 'Fixed braces (full case)', ar: 'تقويم ثابت (حالة كاملة)', category: 'ortho', minutes: 90, egp: 30000 },
  { code: 'PED-FLUOR', en: 'Fluoride varnish', ar: 'فلورايد للأطفال', category: 'pediatric', minutes: 15, egp: 300, online: true, recall: 6 },
  { code: 'SEALANT', en: 'Fissure sealant', ar: 'سد الشقوق', category: 'pediatric', minutes: 20, egp: 300 },
  { code: 'DIET-CNS', en: 'Diet counselling', ar: 'استشارة غذائية للأسنان', category: 'hygiene', minutes: 15, egp: 150 },
  { code: 'SRP', en: 'Scaling & root planing (quadrant)', ar: 'تنظيف عميق وتسوية الجذور (ربع فك)', category: 'hygiene', minutes: 60, egp: 1200 },
  { code: 'PERIO-MAINT', en: 'Periodontal maintenance', ar: 'متابعة اللثة الدورية', category: 'hygiene', minutes: 45, egp: 900, recall: 3 },
  { code: 'CORONECT', en: 'Coronectomy', ar: 'إزالة تاج ضرس العقل', category: 'surgery', minutes: 60, egp: 2500 },
];

/** EGP list price → other currencies (starter only; the clinic sets its own price list). */
export const CURRENCY_FACTOR: Record<string, number> = { EGP: 1, SAR: 0.08, AED: 0.08, USD: 0.02 };

export interface DrugSeed { id: string; generic: string; en: string; ar: string; form: string; strength: string; classes: string[] }
export const DRUGS: DrugSeed[] = [
  { id: 'amoxicillin-500', generic: 'amoxicillin', en: 'Amoxicillin', ar: 'أموكسيسيلين', form: 'capsule', strength: '500 mg', classes: ['penicillin', 'beta_lactam', 'antibiotic'] },
  { id: 'amox-clav-1g', generic: 'amoxicillin_clavulanate', en: 'Amoxicillin/clavulanate', ar: 'أموكسيسيلين/كلافيولانيك', form: 'tablet', strength: '1 g', classes: ['penicillin', 'beta_lactam', 'antibiotic'] },
  { id: 'cefalexin-500', generic: 'cefalexin', en: 'Cefalexin', ar: 'سيفالكسين', form: 'capsule', strength: '500 mg', classes: ['cephalosporin', 'beta_lactam', 'antibiotic'] },
  { id: 'clindamycin-300', generic: 'clindamycin', en: 'Clindamycin', ar: 'كليندامايسين', form: 'capsule', strength: '300 mg', classes: ['lincosamide', 'antibiotic'] },
  { id: 'azithromycin-500', generic: 'azithromycin', en: 'Azithromycin', ar: 'أزيثرومايسين', form: 'tablet', strength: '500 mg', classes: ['macrolide_azalide', 'antibiotic'] },
  { id: 'clarithromycin-500', generic: 'clarithromycin', en: 'Clarithromycin', ar: 'كلاريثرومايسين', form: 'tablet', strength: '500 mg', classes: ['macrolide', 'antibiotic'] },
  { id: 'metronidazole-500', generic: 'metronidazole', en: 'Metronidazole', ar: 'ميترونيدازول', form: 'tablet', strength: '500 mg', classes: ['nitroimidazole', 'antibiotic'] },
  { id: 'doxycycline-100', generic: 'doxycycline', en: 'Doxycycline', ar: 'دوكسيسيكلين', form: 'capsule', strength: '100 mg', classes: ['tetracycline', 'antibiotic'] },
  { id: 'ibuprofen-400', generic: 'ibuprofen', en: 'Ibuprofen', ar: 'إيبوبروفين', form: 'tablet', strength: '400 mg', classes: ['nsaid', 'analgesic'] },
  { id: 'diclofenac-50', generic: 'diclofenac', en: 'Diclofenac potassium', ar: 'ديكلوفيناك بوتاسيوم', form: 'tablet', strength: '50 mg', classes: ['nsaid', 'analgesic'] },
  { id: 'naproxen-500', generic: 'naproxen', en: 'Naproxen', ar: 'نابروكسين', form: 'tablet', strength: '500 mg', classes: ['nsaid', 'analgesic'] },
  { id: 'paracetamol-500', generic: 'paracetamol', en: 'Paracetamol', ar: 'باراسيتامول', form: 'tablet', strength: '500 mg', classes: ['analgesic'] },
  { id: 'aspirin-300', generic: 'aspirin', en: 'Aspirin', ar: 'أسبرين', form: 'tablet', strength: '300 mg', classes: ['salicylate', 'analgesic'] },
  { id: 'dexamethasone-4', generic: 'dexamethasone', en: 'Dexamethasone', ar: 'ديكساميثازون', form: 'tablet', strength: '4 mg', classes: ['corticosteroid'] },
  { id: 'chlorhexidine-012', generic: 'chlorhexidine', en: 'Chlorhexidine mouthwash', ar: 'غسول كلورهيكسيدين', form: 'mouthwash', strength: '0.12%', classes: ['antiseptic'] },
];

export const CONSENT_TEMPLATES = [
  { category: 'surgery', title_en: 'Consent to extraction or oral surgery', title_ar: 'موافقة على الخلع أو الجراحة',
    body_en: 'I agree to the extraction or oral surgery explained to me, including its risks: pain, swelling, bleeding, infection, dry socket and, rarely, numbness. I had the chance to ask questions.',
    body_ar: 'أوافق على الخلع أو الجراحة اللي اتشرحت لي، وعارف مخاطرها: ألم، تورم، نزيف، التهاب، جفاف مكان الخلع، ونادرًا تنميل. وأخدت فرصتي أسأل.' },
  { category: 'endo', title_en: 'Consent to root canal treatment', title_ar: 'موافقة على علاج العصب',
    body_en: 'I agree to root canal treatment. I understand it may need several visits, a crown afterwards, and that some teeth still need extraction later.',
    body_ar: 'أوافق على علاج العصب، وفاهم إنه ممكن يحتاج كذا زيارة وطربوش بعده، وإن بعض الأسنان ممكن تحتاج خلع بعد كده.' },
  { category: null, title_en: 'General treatment consent', title_ar: 'موافقة عامة على العلاج',
    body_en: 'I agree to the dental examination and the treatment in my accepted plan.',
    body_ar: 'أوافق على الكشف وعلى العلاج اللي في خطتي المقبولة.' },
];

/** Starter supplies a new clinic can stock (OPS-INV), and what common procedures use (FR-INV-02). */
export const STARTER_ITEMS: { sku: string; ar: string; en: string; unit: string; reorder: number }[] = [
  { sku: 'GLV-M', ar: 'جوانتي فحص مقاس M', en: 'Exam gloves, size M', unit: 'pair', reorder: 100 },
  { sku: 'ANES-CART', ar: 'كارتريدج بنج (أرتيكين)', en: 'Anaesthetic cartridge (articaine)', unit: 'cartridge', reorder: 50 },
  { sku: 'NDL-SH', ar: 'سن إبرة قصير', en: 'Short needle', unit: 'pcs', reorder: 50 },
  { sku: 'COMP-A2', ar: 'حشو كومبوزيت A2', en: 'Composite A2 syringe', unit: 'syringe', reorder: 5 },
  { sku: 'BOND', ar: 'مادة بوند', en: 'Bonding agent', unit: 'ml', reorder: 10 },
  { sku: 'ETCH', ar: 'جل إتشنج', en: 'Etching gel', unit: 'ml', reorder: 10 },
  { sku: 'AMAL-CAP', ar: 'كبسولة أملجم', en: 'Amalgam capsule', unit: 'capsule', reorder: 20 },
  { sku: 'FILE-SET', ar: 'طقم فايلات عصب', en: 'Endodontic file set', unit: 'set', reorder: 5 },
  { sku: 'GP-PTS', ar: 'أقماع جوتابركا', en: 'Gutta-percha points', unit: 'pcs', reorder: 60 },
  { sku: 'SEALER', ar: 'سيلر عصب', en: 'Root canal sealer', unit: 'g', reorder: 10 },
  { sku: 'IMPR-ALG', ar: 'مادة طبعة ألجينات', en: 'Alginate impression material', unit: 'g', reorder: 500 },
  { sku: 'TEMP-CRN', ar: 'مادة طربوش مؤقت', en: 'Temporary crown material', unit: 'ml', reorder: 5 },
  { sku: 'SUTURE', ar: 'خيط جراحي', en: 'Suture', unit: 'pcs', reorder: 10 },
  { sku: 'GAUZE', ar: 'شاش معقم', en: 'Sterile gauze', unit: 'pcs', reorder: 100 },
  { sku: 'PROPHY', ar: 'معجون تلميع', en: 'Prophy paste', unit: 'cup', reorder: 20 },
  { sku: 'FLUOR', ar: 'فلورايد فارنيش', en: 'Fluoride varnish', unit: 'dose', reorder: 20 },
  { sku: 'IMPL-FIX', ar: 'زرعة (فكسشر)', en: 'Implant fixture', unit: 'pcs', reorder: 2 },
];

export const STARTER_BOM: Record<string, [string, number][]> = {
  EXAM: [['GLV-M', 1]],
  SCALE: [['GLV-M', 1], ['PROPHY', 1]],
  'FIL-COMP': [['GLV-M', 1], ['ANES-CART', 1], ['NDL-SH', 1], ['COMP-A2', 0.2], ['BOND', 0.1], ['ETCH', 0.1]],
  'FIL-AMAL': [['GLV-M', 1], ['ANES-CART', 1], ['NDL-SH', 1], ['AMAL-CAP', 1]],
  'RCT-ANT': [['GLV-M', 2], ['ANES-CART', 1], ['NDL-SH', 1], ['FILE-SET', 0.25], ['GP-PTS', 3], ['SEALER', 0.5]],
  'RCT-MOL': [['GLV-M', 2], ['ANES-CART', 2], ['NDL-SH', 1], ['FILE-SET', 0.5], ['GP-PTS', 8], ['SEALER', 1]],
  'CRN-PFM': [['GLV-M', 2], ['IMPR-ALG', 30]],
  'CRN-ZR': [['GLV-M', 2], ['IMPR-ALG', 30]],
  'CRN-TMP': [['GLV-M', 1], ['TEMP-CRN', 1]],
  'EXT-S': [['GLV-M', 1], ['ANES-CART', 1], ['NDL-SH', 1], ['GAUZE', 4]],
  'EXT-SURG': [['GLV-M', 2], ['ANES-CART', 2], ['NDL-SH', 1], ['GAUZE', 6], ['SUTURE', 1]],
  IMPL: [['GLV-M', 2], ['ANES-CART', 2], ['NDL-SH', 1], ['GAUZE', 6], ['SUTURE', 1], ['IMPL-FIX', 1]],
  'PED-FLUOR': [['GLV-M', 1], ['FLUOR', 1]],
};
