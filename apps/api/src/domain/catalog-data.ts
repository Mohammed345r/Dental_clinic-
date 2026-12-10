/**
 * Seed data taken from the FRD: module catalog (sections 5–16, appendix 19.2) and
 * default role templates (appendix 19.1). The Platform Admin owns this data after the
 * first seed: it is edited in the admin console, not here.
 */

export type ModuleKind = 'core' | 'optional' | 'addon';
export interface ModuleSeed {
  code: string;
  domain: string;
  en: string;
  ar: string;
  status: 'HAVE' | 'NEW' | 'BETA';
  kind: ModuleKind;
  audience?: 'clinic' | 'partner';
  adminEnabledOnly?: boolean;
  requires?: string[];
}

const P = '00 Platform';
export const MODULES: ModuleSeed[] = [
  // Platform (core in every package)
  { code: 'PLT-HIS', domain: P, en: 'HIS core & medical history', ar: 'ملف المريض والتاريخ الطبي', status: 'HAVE', kind: 'core' },
  { code: 'PLT-SHARED', domain: P, en: 'One patient file, all branches', ar: 'ملف واحد لكل الفروع', status: 'NEW', kind: 'core' },
  { code: 'PLT-SEC', domain: P, en: 'Enterprise-grade security', ar: 'أمان على مستوى المؤسسات', status: 'NEW', kind: 'core' },
  { code: 'PLT-LANG', domain: P, en: 'Arabic-first, multi-language', ar: 'عربي أولًا ومتعدد اللغات', status: 'NEW', kind: 'core' },
  { code: 'PLT-OFFLINE', domain: P, en: 'Cloud with offline mode', ar: 'سحابي مع وضع بدون إنترنت', status: 'NEW', kind: 'core' },
  { code: 'PLT-IAM', domain: P, en: 'User & role management', ar: 'إدارة المستخدمين والأدوار', status: 'HAVE', kind: 'core' },
  { code: 'OPS-SCHED', domain: P, en: 'Scheduling', ar: 'المواعيد', status: 'HAVE', kind: 'core' },
  { code: 'RCM-BILL', domain: P, en: 'Billing & payments', ar: 'الفواتير والمدفوعات', status: 'HAVE', kind: 'core' },

  // 01 Charting
  { code: 'CLN-ODO', domain: '01 Charting', en: 'Interactive odontogram', ar: 'خريطة الأسنان التفاعلية', status: 'NEW', kind: 'core' },
  { code: 'CLN-RX', domain: '01 Charting', en: 'E-prescribing & e-consent', ar: 'الروشتة والموافقة الإلكترونية', status: 'NEW', kind: 'core' },
  { code: 'CLN-PERIO', domain: '01 Charting', en: 'Perio charting with voice', ar: 'تشخيص اللثة بالصوت', status: 'NEW', kind: 'optional' },
  { code: 'CLN-SPEC', domain: '01 Charting', en: 'Specialty modules', ar: 'نماذج التخصصات', status: 'NEW', kind: 'optional' },
  { code: 'CLN-SCRIBE', domain: '01 Charting', en: 'Ambient AI scribe', ar: 'الكاتب الذكي للزيارة', status: 'NEW', kind: 'optional' },
  { code: 'CLN-REF', domain: '01 Charting', en: 'AI referral letters', ar: 'خطابات التحويل بالذكاء الاصطناعي', status: 'NEW', kind: 'optional' },

  // 02 Imaging
  { code: 'IMG-AIX', domain: '02 Imaging', en: 'AI radiograph detection', ar: 'قراءة الأشعة بالذكاء الاصطناعي', status: 'HAVE', kind: 'core' },
  { code: 'IMG-CLOUD', domain: '02 Imaging', en: 'Cloud imaging across branches', ar: 'الأشعة السحابية لكل الفروع', status: 'NEW', kind: 'core' },
  { code: 'IMG-BRIDGE', domain: '02 Imaging', en: 'Device imaging bridges', ar: 'ربط أجهزة الأشعة', status: 'NEW', kind: 'optional' },
  { code: 'IMG-CBCT', domain: '02 Imaging', en: 'CBCT viewer & AI segmentation', ar: 'عارض الأشعة المقطعية', status: 'NEW', kind: 'optional' },
  { code: 'IMG-SCAN', domain: '02 Imaging', en: 'Intraoral scanner & CAD bridge', ar: 'ربط الماسح الفموي و CAD', status: 'NEW', kind: 'optional' },
  { code: 'IMG-QC', domain: '02 Imaging', en: 'Image quality check at capture', ar: 'فحص جودة الصورة', status: 'NEW', kind: 'optional' },

  // 03 Treatment
  { code: 'TPL-PLAN', domain: '03 Treatment', en: 'Staged, priced treatment plans', ar: 'خطط العلاج المرحلية بالأسعار', status: 'NEW', kind: 'core' },
  { code: 'TPL-DISC', domain: '03 Treatment', en: 'Discount approval', ar: 'اعتماد الخصومات', status: 'NEW', kind: 'core' },
  { code: 'TPL-TRACK', domain: '03 Treatment', en: 'Unaccepted-treatment tracker', ar: 'متابعة العلاج غير المقبول', status: 'NEW', kind: 'core' },
  { code: 'TPL-PVIEW', domain: '03 Treatment', en: 'Patient-view AI findings', ar: 'عرض النتائج للمريض', status: 'NEW', kind: 'optional' },
  { code: 'TPL-SMILE', domain: '03 Treatment', en: 'Smile simulation', ar: 'محاكاة الابتسامة', status: 'NEW', kind: 'optional' },
  { code: 'TPL-EDU', domain: '03 Treatment', en: '3D patient education library', ar: 'مكتبة توعية المريض ثلاثية الأبعاد', status: 'NEW', kind: 'optional' },
  { code: 'TPL-PAY', domain: '03 Treatment', en: 'Instalments & membership plans', ar: 'التقسيط والعضويات', status: 'NEW', kind: 'optional' },

  // 04 Engagement
  { code: 'ENG-REM', domain: '04 Engagement', en: 'WhatsApp & SMS reminders', ar: 'تذكير واتساب و SMS', status: 'HAVE', kind: 'core' },
  { code: 'ENG-BOOK', domain: '04 Engagement', en: 'Online booking & patient app', ar: 'الحجز أونلاين وتطبيق المريض', status: 'NEW', kind: 'core' },
  { code: 'ENG-INTAKE', domain: '04 Engagement', en: 'Smart digital intake', ar: 'استمارة الدخول الذكية', status: 'NEW', kind: 'core' },
  { code: 'ENG-VOICE', domain: '04 Engagement', en: 'Arabic AI voice receptionist', ar: 'موظف استقبال صوتي بالعربي', status: 'NEW', kind: 'addon' },
  { code: 'ENG-TELE', domain: '04 Engagement', en: 'Tele-dentistry', ar: 'الاستشارة عن بُعد', status: 'NEW', kind: 'addon' },
  { code: 'ENG-MON', domain: '04 Engagement', en: 'AI remote monitoring', ar: 'المتابعة عن بُعد بالذكاء الاصطناعي', status: 'NEW', kind: 'addon' },
  { code: 'ENG-HOME', domain: '04 Engagement', en: 'Home visit requests', ar: 'طلبات الزيارة المنزلية', status: 'NEW', kind: 'addon' },

  // 05 Prediction
  { code: 'PRD-CARIES', domain: '05 Prediction', en: 'Caries risk', ar: 'خطر التسوس', status: 'NEW', kind: 'optional' },
  { code: 'PRD-PERIO', domain: '05 Prediction', en: 'Perio progression & tooth loss', ar: 'تطور أمراض اللثة وفقد الأسنان', status: 'NEW', kind: 'optional' },
  { code: 'PRD-SURG', domain: '05 Prediction', en: 'Surgical risk alerts', ar: 'تنبيهات خطر الجراحة', status: 'NEW', kind: 'optional' },
  { code: 'PRD-ORTHO', domain: '05 Prediction', en: 'Orthodontic decision support', ar: 'دعم قرار التقويم', status: 'NEW', kind: 'optional' },
  { code: 'PRD-IMPLANT', domain: '05 Prediction', en: 'Implant planning & failure risk', ar: 'تخطيط الزرعات وخطر فشلها', status: 'BETA', kind: 'optional', adminEnabledOnly: true },
  { code: 'PRD-ENDO', domain: '05 Prediction', en: 'Endodontic & restorative prognosis', ar: 'توقع نتائج علاج العصب والترميم', status: 'BETA', kind: 'optional', adminEnabledOnly: true },
  { code: 'PRD-SYS', domain: '05 Prediction', en: 'Oral–systemic screening', ar: 'الفحص الفموي الجهازي', status: 'BETA', kind: 'optional', adminEnabledOnly: true },

  // 06 Intelligence
  { code: 'BI-KPI', domain: '06 Intelligence', en: 'KPI dashboards', ar: 'لوحات المؤشرات', status: 'NEW', kind: 'optional' },
  { code: 'BI-HUDDLE', domain: '06 Intelligence', en: 'Auto morning huddle', ar: 'اجتماع الصباح التلقائي', status: 'NEW', kind: 'optional' },
  { code: 'BI-MISSED', domain: '06 Intelligence', en: 'Missed-treatment engine', ar: 'محرك العلاج الفائت', status: 'NEW', kind: 'optional' },
  { code: 'BI-FCST', domain: '06 Intelligence', en: 'Revenue & cash forecast', ar: 'توقع الإيراد والسيولة', status: 'NEW', kind: 'optional' },
  { code: 'BI-NOSHOW', domain: '06 Intelligence', en: 'No-show prediction & smart fill', ar: 'توقع الغياب وملء المواعيد', status: 'NEW', kind: 'optional' },
  { code: 'BI-GROUP', domain: '06 Intelligence', en: 'Group roll-up & BI export', ar: 'تجميع الفروع وتصدير البيانات', status: 'NEW', kind: 'optional' },

  // 07 Revenue
  { code: 'RCM-EINV', domain: '07 Revenue', en: 'E-invoicing & local payments', ar: 'الفاتورة الإلكترونية والدفع المحلي', status: 'NEW', kind: 'core' },
  { code: 'RCM-RAILS', domain: '07 Revenue', en: 'MENA claim rails', ar: 'منصات المطالبات في المنطقة', status: 'NEW', kind: 'core' },
  { code: 'RCM-ELIG', domain: '07 Revenue', en: 'Pre-visit eligibility', ar: 'التحقق من التغطية قبل الزيارة', status: 'NEW', kind: 'optional' },
  { code: 'RCM-SCRUB', domain: '07 Revenue', en: 'Clean-claim scrubbing', ar: 'مراجعة المطالبات قبل الإرسال', status: 'NEW', kind: 'optional' },
  { code: 'RCM-DENY', domain: '07 Revenue', en: 'Denial queue & AI appeals', ar: 'قائمة الرفض والتظلم الذكي', status: 'NEW', kind: 'optional' },
  { code: 'RCM-AIC', domain: '07 Revenue', en: 'AI insurance coordinator', ar: 'منسق التأمين الذكي', status: 'NEW', kind: 'optional' },
  { code: 'RCM-ORTHO', domain: '07 Revenue', en: 'Ortho instalment accounting', ar: 'محاسبة أقساط التقويم', status: 'NEW', kind: 'optional' },

  // 08 Operations
  { code: 'OPS-LAB', domain: '08 Operations', en: 'Lab case tracking', ar: 'متابعة حالات المعمل', status: 'HAVE', kind: 'core' },
  { code: 'OPS-INV', domain: '08 Operations', en: 'Inventory & warehouse', ar: 'المخزون والمستودع', status: 'HAVE', kind: 'core' },
  { code: 'OPS-MKT', domain: '08 Operations', en: 'Supplies marketplace & delivery', ar: 'سوق المستلزمات والتوصيل', status: 'NEW', kind: 'optional' },
  { code: 'OPS-COMM', domain: '08 Operations', en: 'Dentist commission & payroll', ar: 'عمولات الأطباء والرواتب', status: 'NEW', kind: 'optional' },
  { code: 'OPS-COST', domain: '08 Operations', en: 'True cost per procedure', ar: 'التكلفة الحقيقية لكل إجراء', status: 'NEW', kind: 'optional' },

  // 09 Platform (optional)
  { code: 'PLT-API', domain: '09 Platform', en: 'Open API & app marketplace', ar: 'واجهة برمجية مفتوحة وسوق تطبيقات', status: 'NEW', kind: 'optional' },
  { code: 'PLT-ASK', domain: '09 Platform', en: 'Generative AI assistant', ar: 'المساعد الذكي', status: 'NEW', kind: 'optional' },

  // 10 Go-to-market
  { code: 'GTM-MIG', domain: '10 Go-to-market', en: 'One-weekend data migration', ar: 'نقل البيانات في عطلة أسبوع', status: 'NEW', kind: 'core' },
  { code: 'GTM-PRICE', domain: '10 Go-to-market', en: 'Simple per-branch pricing', ar: 'تسعير بسيط لكل فرع', status: 'NEW', kind: 'core' },
  { code: 'GTM-TRIAL', domain: '10 Go-to-market', en: 'Free trial & self-onboarding', ar: 'تجربة مجانية وإعداد ذاتي', status: 'NEW', kind: 'core' },
  { code: 'GTM-TRAIN', domain: '10 Go-to-market', en: 'Training & migration included', ar: 'التدريب ونقل البيانات ضمن الباقة', status: 'NEW', kind: 'core' },
  { code: 'GTM-NET', domain: '10 Go-to-market', en: 'Connectivity bundle', ar: 'باقة الاتصال', status: 'NEW', kind: 'addon' },
  { code: 'GTM-SUPPLY', domain: '10 Go-to-market', en: 'Supplies delivery bundle', ar: 'باقة توصيل المستلزمات', status: 'NEW', kind: 'addon' },

  // 11 Digital lab
  { code: 'LAB-WS', domain: '11 Digital lab', en: 'Lab case workspace', ar: 'مساحة عمل حالات المعمل', status: 'NEW', kind: 'optional' },
  { code: 'LAB-FLOW', domain: '11 Digital lab', en: 'Design & production workflow', ar: 'مسار التصميم والإنتاج', status: 'NEW', kind: 'optional' },
  { code: 'LAB-PARTNER', domain: '11 Digital lab', en: 'External partners access', ar: 'دخول الشركاء الخارجيين', status: 'NEW', kind: 'optional' },
  { code: 'LAB-COMMS', domain: '11 Digital lab', en: 'Smart case communication', ar: 'التواصل الذكي على الحالة', status: 'NEW', kind: 'optional' },
  { code: 'LAB-AIDESIGN', domain: '11 Digital lab', en: 'AI design assist', ar: 'مساعد التصميم الذكي', status: 'NEW', kind: 'addon' },

  // 12 Loyalty & team
  { code: 'LOY-INBOX', domain: '12 Loyalty & team', en: 'Omnichannel inbox', ar: 'صندوق رسائل موحّد', status: 'NEW', kind: 'optional' },
  { code: 'LOY-WALLET', domain: '12 Loyalty & team', en: 'Patient wallet', ar: 'محفظة المريض', status: 'NEW', kind: 'optional' },
  { code: 'LOY-FAMILY', domain: '12 Loyalty & team', en: 'Family accounts & loyalty', ar: 'حسابات العائلة والولاء', status: 'NEW', kind: 'optional', requires: ['LOY-WALLET'] },
  { code: 'LOY-REFER', domain: '12 Loyalty & team', en: 'Patient referral program', ar: 'برنامج ترشيح المرضى', status: 'NEW', kind: 'optional', requires: ['LOY-WALLET'] },
  { code: 'LOY-COACH', domain: '12 Loyalty & team', en: 'Ambient coaching', ar: 'التدريب من الزيارات', status: 'NEW', kind: 'optional', requires: ['CLN-SCRIBE'] },

  // Partner portal modules (FR-PKG-12)
  { code: 'PRT-PORTAL', domain: 'Partner', en: 'Partner portal', ar: 'بوابة الشركاء', status: 'NEW', kind: 'core', audience: 'partner' },
  { code: 'PRT-FLOW', domain: 'Partner', en: 'Design & production workflow', ar: 'مسار التصميم والإنتاج', status: 'NEW', kind: 'optional', audience: 'partner' },
  { code: 'PRT-COMMS', domain: 'Partner', en: 'Case communication', ar: 'التواصل على الحالة', status: 'NEW', kind: 'optional', audience: 'partner' },
  { code: 'PRT-AIDESIGN', domain: 'Partner', en: 'AI design assist', ar: 'مساعد التصميم الذكي', status: 'NEW', kind: 'addon', audience: 'partner', requires: ['PRT-FLOW'] },
];

/** Appendix 19.1 — module groups as module codes. */
const G = {
  patientFile: ['PLT-HIS', 'PLT-SHARED'],
  scheduling: ['OPS-SCHED', 'ENG-BOOK'],
  charting: ['CLN-ODO', 'CLN-RX', 'CLN-PERIO', 'CLN-SPEC', 'CLN-SCRIBE', 'CLN-REF'],
  imaging: ['IMG-AIX', 'IMG-CLOUD', 'IMG-BRIDGE', 'IMG-CBCT', 'IMG-SCAN', 'IMG-QC'],
  prediction: ['PRD-CARIES', 'PRD-PERIO', 'PRD-SURG', 'PRD-ORTHO', 'PRD-IMPLANT', 'PRD-ENDO', 'PRD-SYS'],
  plans: ['TPL-PLAN', 'TPL-PVIEW', 'TPL-SMILE', 'TPL-EDU'],
  instalments: ['TPL-PAY'],
  tracker: ['TPL-TRACK', 'BI-MISSED'],
  frontDesk: ['ENG-REM', 'ENG-INTAKE', 'ENG-VOICE', 'ENG-HOME'],
  tele: ['ENG-TELE', 'ENG-MON'],
  inbox: ['LOY-INBOX'],
  billing: ['RCM-BILL', 'RCM-EINV'],
  insurance: ['RCM-ELIG', 'RCM-SCRUB', 'RCM-DENY', 'RCM-AIC', 'RCM-RAILS'],
  orthoAcc: ['RCM-ORTHO'],
  wallet: ['LOY-WALLET', 'LOY-FAMILY', 'LOY-REFER'],
  lab: ['OPS-LAB', 'LAB-WS', 'LAB-FLOW', 'LAB-COMMS'],
  aiDesign: ['LAB-AIDESIGN'],
  partners: ['LAB-PARTNER'],
  inventory: ['OPS-INV', 'OPS-MKT'],
  commission: ['OPS-COMM', 'OPS-COST'],
  kpi: ['BI-KPI', 'BI-HUDDLE', 'BI-FCST', 'BI-NOSHOW'],
  coaching: ['LOY-COACH'],
  ask: ['PLT-ASK'],
  iam: ['PLT-IAM'],
  discount: ['TPL-DISC'],
};

export interface RoleTemplateSeed { key: string; en: string; ar: string; isOwner?: boolean; modules: string[] }

export const ROLE_TEMPLATES: RoleTemplateSeed[] = [
  { key: 'owner', en: 'Clinic Owner', ar: 'صاحب العيادة', isOwner: true, modules: [] },
  { key: 'branch_manager', en: 'Branch Manager', ar: 'مدير الفرع', modules: [
    ...G.patientFile, ...G.scheduling, ...G.instalments, ...G.tracker, ...G.frontDesk, ...G.inbox, ...G.billing,
    ...G.insurance, ...G.wallet, ...G.lab, ...G.partners, ...G.inventory, ...G.kpi, ...G.coaching, ...G.ask, ...G.iam, ...G.discount] },
  { key: 'dentist', en: 'Dentist', ar: 'طبيب أسنان', modules: [
    ...G.patientFile, ...G.scheduling, ...G.charting, ...G.imaging, ...G.prediction, ...G.plans, ...G.tracker,
    ...G.tele, ...G.lab, ...G.kpi, ...G.coaching, ...G.ask] },
  { key: 'assistant', en: 'Dental Assistant', ar: 'مساعد طبيب', modules: [
    ...G.patientFile, ...G.scheduling, ...G.charting, ...G.imaging, ...G.lab] },
  { key: 'receptionist', en: 'Receptionist', ar: 'موظف استقبال', modules: [
    ...G.patientFile, ...G.scheduling, ...G.instalments, ...G.frontDesk, ...G.inbox, ...G.billing, ...G.insurance, ...G.wallet] },
  { key: 'coordinator', en: 'Treatment Coordinator', ar: 'منسق العلاج', modules: [
    ...G.patientFile, ...G.scheduling, ...G.plans, ...G.instalments, ...G.tracker, ...G.frontDesk, ...G.inbox,
    ...G.wallet, ...G.coaching] },
  { key: 'accountant', en: 'Accountant', ar: 'محاسب', modules: [
    ...G.instalments, ...G.billing, ...G.insurance, ...G.orthoAcc, ...G.wallet, ...G.commission, ...G.ask] },
  { key: 'lab_designer', en: 'Lab Technician / Designer', ar: 'فني معمل / مصمم', modules: [
    ...G.imaging, ...G.lab, ...G.aiDesign] },
  { key: 'inventory_keeper', en: 'Inventory Keeper', ar: 'أمين المخزن', modules: [...G.inventory] },
];
