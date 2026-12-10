/** Arabic (friendly Egyptian) and English copy. The English screen mirrors the Arabic one. */
import { clinical } from './i18n-clinical';
import { engagement } from './i18n-engagement';
import { chartCopy } from './i18n-chart';
import { homeCopy } from './i18n-home';
import { opsCopy } from './i18n-ops';
import { adminCopy } from './i18n-admin';
import { pappCopy } from './i18n-papp';
import { rcmCopy } from './i18n-rcm';
import { insCopy } from './i18n-ins';
import { opxCopy } from './i18n-opx';
import { biCopy } from './i18n-bi';
import { prdCopy } from './i18n-prd';
import { labCopy } from './i18n-lab';
import { inboxCopy } from './i18n-inbox';
import { suppliesCopy } from './i18n-supplies';
import { appsCopy } from './i18n-apps';
export type Locale = 'ar' | 'en';

const base = {
  signIn: { ar: 'تسجيل الدخول', en: 'Sign in' },
  signInLead: { ar: 'ادخل على عيادتك بالإيميل أو رقم الموبايل', en: 'Sign in to your clinic with your email or mobile' },
  login: { ar: 'الإيميل أو الموبايل', en: 'Email or mobile' },
  password: { ar: 'كلمة السر', en: 'Password' },
  signOut: { ar: 'خروج', en: 'Sign out' },
  home: { ar: 'النهارده', en: 'Today' },
  patients: { ar: 'المرضى', en: 'Patients' },
  users: { ar: 'فريق العمل', en: 'Team' },
  roles: { ar: 'الأدوار والصلاحيات', en: 'Roles & permissions' },
  subscription: { ar: 'الاشتراك', en: 'Subscription' },
  audit: { ar: 'سجل التغييرات', en: 'Audit log' },
  branch: { ar: 'الفرع', en: 'Branch' },
  hello: { ar: 'أهلًا', en: 'Hello' },
  owner: { ar: 'صاحب العيادة', en: 'Clinic Owner' },
  language: { ar: 'English', en: 'العربية' },
  addPatient: { ar: 'إضافة مريض', en: 'Add patient' },
  firstName: { ar: 'الاسم الأول', en: 'First name' },
  lastName: { ar: 'اسم العائلة', en: 'Last name' },
  mobile: { ar: 'الموبايل', en: 'Mobile' },
  email: { ar: 'الإيميل', en: 'Email' },
  recordNo: { ar: 'رقم الملف', en: 'Record no.' },
  search: { ar: 'دوّر بالاسم أو الموبايل أو رقم الملف', en: 'Search by name, mobile or record no.' },
  save: { ar: 'حفظ', en: 'Save' },
  cancel: { ar: 'إلغاء', en: 'Cancel' },
  saved: { ar: 'اتحفظ', en: 'Saved' },
  noPatients: { ar: 'لسه مفيش مرضى في الفرع ده', en: 'No patients in this branch yet' },
  invite: { ar: 'دعوة عضو', en: 'Invite member' },
  name: { ar: 'الاسم', en: 'Name' },
  role: { ar: 'الدور', en: 'Role' },
  status: { ar: 'الحالة', en: 'Status' },
  active: { ar: 'نشط', en: 'Active' },
  inactive: { ar: 'موقوف', en: 'Inactive' },
  invitePending: { ar: 'مستني يقبل الدعوة', en: 'Invite pending' },
  deactivate: { ar: 'إيقاف', en: 'Deactivate' },
  inviteSent: { ar: 'اتبعتت الدعوة', en: 'Invite sent' },
  newRole: { ar: 'دور جديد', en: 'New role' },
  clone: { ar: 'نسخ', en: 'Clone' },
  ownerFixed: { ar: 'صاحب العيادة عنده كل الوحدات المشترك فيها، ومينفعش يتعدل.', en: 'The Clinic Owner holds every subscribed module and cannot be edited.' },
  locked: { ar: 'مش في باقتك', en: 'Not in your package' },
  unlockWith: { ar: 'متاحة في', en: 'Available in' },
  usersCount: { ar: 'مستخدم', en: 'users' },
  needsDeps: { ar: 'الوحدات دي محتاجة وحدات تانية معاها', en: 'These modules need other modules too' },
  grantDeps: { ar: 'فعّل الاتنين', en: 'Grant both' },
  requires: { ar: 'محتاجة', en: 'needs' },
  roleNameAr: { ar: 'الاسم بالعربي', en: 'Arabic name' },
  roleNameEn: { ar: 'الاسم بالإنجليزي', en: 'English name' },
  package: { ar: 'الباقة', en: 'Package' },
  renewal: { ar: 'التجديد', en: 'Renewal' },
  usage: { ar: 'الاستهلاك مقابل حدود الباقة', en: 'Usage against package limits' },
  unlimited: { ar: 'غير محدود', en: 'Unlimited' },
  addons: { ar: 'الإضافات', en: 'Add-ons' },
  noAddons: { ar: 'مفيش إضافات', en: 'No add-ons' },
  modulesOpen: { ar: 'الوحدات المتاحة ليك', en: 'Modules open to you' },
  trialEnds: { ar: 'التجربة المجانية بتخلص', en: 'Your free trial ends' },
  pastDue: { ar: 'التجديد ما اتدفعش. الوصول كامل لحد', en: 'Renewal is unpaid. Full access until' },
  suspended: { ar: 'الاشتراك موقوف: العيادة للقراءة بس والحجز أونلاين مقفول.', en: 'Subscription suspended: the clinic is read-only and online booking is closed.' },
  payNow: { ar: 'ادفع دلوقتي', en: 'Pay now' },
  limitReached: { ar: 'وصلت لحد الباقة', en: 'Package limit reached' },
  noAccess: { ar: 'مش متاح لدورك', en: 'Not available to your role' },
  inDev: { ar: 'تحت التطوير', en: 'In development' },
  when: { ar: 'الوقت', en: 'When' },
  action: { ar: 'الإجراء', en: 'Action' },
  exportCsv: { ar: 'تصدير CSV', en: 'Export CSV' },
  state_trial: { ar: 'تجربة مجانية', en: 'Free trial' },
  state_active: { ar: 'نشط', en: 'Active' },
  state_past_due: { ar: 'متأخر الدفع', en: 'Past due' },
  state_suspended: { ar: 'موقوف', en: 'Suspended' },
  state_cancelled: { ar: 'ملغي', en: 'Cancelled' },
  limit_branches: { ar: 'الفروع', en: 'Branches' },
  limit_staff_users: { ar: 'المستخدمين', en: 'Staff users' },
  limit_chairs: { ar: 'الكراسي', en: 'Dental chairs' },
  limit_active_patients: { ar: 'المرضى النشطين', en: 'Active patients' },
  error: { ar: 'حصلت مشكلة، جرّب تاني', en: 'Something went wrong, try again' },
} satisfies Record<string, Record<Locale, string>>;

const dict = { ...base, ...clinical, ...engagement, ...chartCopy, ...homeCopy, ...opsCopy, ...adminCopy, ...pappCopy, ...rcmCopy, ...insCopy, ...opxCopy, ...biCopy, ...prdCopy, ...labCopy, ...inboxCopy, ...suppliesCopy, ...appsCopy } satisfies Record<string, Record<Locale, string>>;

export type Key = keyof typeof dict;
export const translate = (locale: Locale) => (k: Key) => dict[k]?.[locale] ?? String(k);

export function fmtDate(d: string | Date | null | undefined, locale: Locale) {
  if (!d) return '—';
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(d));
}

/** Module-catalog domains (FRD appendix 19.2). */
const DOMAINS: Record<string, [string, string]> = {
  '00 Platform': ['المنصة', 'Platform'],
  '01 Charting': ['التوثيق السريري', 'Clinical charting'],
  '02 Imaging': ['الأشعة والتصوير', 'Imaging'],
  '03 Treatment': ['خطط العلاج', 'Treatment planning'],
  '04 Engagement': ['التواصل مع المرضى', 'Patient engagement'],
  '05 Prediction': ['نماذج التنبؤ', 'Prediction models'],
  '06 Intelligence': ['ذكاء العيادة', 'Practice intelligence'],
  '07 Revenue': ['الإيرادات والتأمين', 'Revenue & insurance'],
  '08 Operations': ['العمليات والمستلزمات', 'Operations & supplies'],
  '09 Platform': ['التكامل والمساعد الذكي', 'Integrations & AI assistant'],
  '10 Go-to-market': ['البدء والتدريب', 'Onboarding & training'],
  '11 Digital lab': ['المعمل الرقمي', 'Digital lab'],
  '12 Loyalty & team': ['الولاء والفريق', 'Loyalty & team'],
  Partner: ['بوابة الشركاء', 'Partner portal'],
};
export const domainName = (d: string, locale: Locale) => DOMAINS[d]?.[locale === 'ar' ? 0 : 1] ?? d;

const nf = (locale: Locale) => new Intl.NumberFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
export function fmtMoney(n: number | string | null | undefined, locale: Locale, currency = 'EGP') {
  const cur: Record<string, [string, string]> = { EGP: ['ج.م', 'EGP'], SAR: ['ر.س', 'SAR'], AED: ['د.إ', 'AED'], USD: ['$', 'USD'] };
  const sym = cur[currency]?.[locale === 'ar' ? 0 : 1] ?? currency;
  return `${nf(locale).format(Number(n ?? 0))} ${sym}`;
}

/** Wall-clock time in the branch's timezone. */
export function fmtTime(d: string | Date, locale: Locale, tz: string) {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(new Date(d));
}

/** YYYY-MM-DD of an instant, in a timezone. */
export function ymdIn(d: Date, tz: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Minutes past midnight of an instant, in a timezone. */
export function minutesIn(d: string | Date, tz: string) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(d));
  return Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value);
}

/** The instant at which the wall clock in `tz` reads `ymd hh:mm`. */
export function zonedToUtc(ymd: string, hhmm: string, tz: string): Date {
  const guess = new Date(`${ymd}T${hhmm}:00Z`);
  const shown = new Date(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(guess).replace(', ', 'T') + ':00Z');
  return new Date(guess.getTime() - (shown.getTime() - guess.getTime()));
}
