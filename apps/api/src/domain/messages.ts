/**
 * Message templates in Arabic and English (FR-REM-01) and the reading of patient replies
 * (FR-REM-02). Templates are built in for now; clinic-edited templates come with the
 * omnichannel inbox (LOY-INBOX, 16.1).
 */
export type Locale = 'ar' | 'en';
type P = Record<string, unknown>;
const s = (v: unknown) => (v == null ? '' : String(v));

const T: Record<string, { ar: (p: P) => string; en: (p: P) => string }> = {
  appt_confirmation: {
    ar: (p) => `أهلًا ${s(p.first_name)}، موعدك في ${s(p.clinic)} (${s(p.branch)}) اتحجز يوم ${s(p.when)} مع ${s(p.dentist)}.\nللتأكيد ابعت 1، للإلغاء 2، لتغيير الميعاد 3.\n${s(p.link)}`,
    en: (p) => `Hi ${s(p.first_name)}, your visit at ${s(p.clinic)} (${s(p.branch)}) is booked for ${s(p.when)} with ${s(p.dentist)}.\nReply 1 to confirm, 2 to cancel, 3 to change the time.\n${s(p.link)}`,
  },
  appt_reminder: {
    ar: (p) => `تذكير: موعدك في ${s(p.clinic)} ${s(p.when)} مع ${s(p.dentist)}.\nللتأكيد ابعت 1، للإلغاء 2، لتغيير الميعاد 3.\n${s(p.link)}`,
    en: (p) => `Reminder: your visit at ${s(p.clinic)} is ${s(p.when)} with ${s(p.dentist)}.\nReply 1 to confirm, 2 to cancel, 3 to change the time.\n${s(p.link)}`,
  },
  appt_cancelled: {
    ar: (p) => `موعدك في ${s(p.clinic)} يوم ${s(p.when)} اتلغى. لو حابب تحجز تاني: ${s(p.book_link)}`,
    en: (p) => `Your visit at ${s(p.clinic)} on ${s(p.when)} is cancelled. To book again: ${s(p.book_link)}`,
  },
  reschedule_ack: {
    ar: (p) => `وصلنا طلبك، حد من ${s(p.clinic)} هيكلمك يحدد ميعاد جديد.`,
    en: (p) => `Got it. Someone from ${s(p.clinic)} will call you to find a new time.`,
  },
  aftercare: {
    ar: (p) => `${s(p.first_name)}، ألف سلامة. تعليمات بعد ${s(p.procedure)}:\n${s(p.care_ar)}`,
    en: (p) => `${s(p.first_name)}, thank you for visiting. After your ${s(p.procedure)}:\n${s(p.care_en)}`,
  },
  recall: {
    ar: (p) => `${s(p.first_name)}، فات ${s(p.months)} شهور على آخر ${s(p.procedure)} في ${s(p.clinic)}. احجز الكشف الدوري: ${s(p.book_link)}`,
    en: (p) => `${s(p.first_name)}, it has been ${s(p.months)} months since your last ${s(p.procedure)} at ${s(p.clinic)}. Book your check-up: ${s(p.book_link)}`,
  },
  rx_ready: {
    ar: (p) => `${s(p.first_name)}، الروشتة بتاعتك من ${s(p.dentist)} جاهزة. وريها للصيدلية من اللينك ده: ${s(p.link)}`,
    en: (p) => `${s(p.first_name)}, your prescription from ${s(p.dentist)} is ready. Show it at the pharmacy: ${s(p.link)}`,
  },
  consent_link: {
    ar: (p) => `من فضلك اقرا ووقّع الإقرار: ${s(p.link)}`,
    en: (p) => `Please read and sign your consent form: ${s(p.link)}`,
  },
  welcome: {
    ar: (p) => `أهلًا ${s(p.name)}، عيادة ${s(p.clinic)} جاهزة على HOLOOL Dental.`,
    en: (p) => `Welcome ${s(p.name)}, ${s(p.clinic)} is ready on HOLOOL Dental.`,
  },
  trial_ending: {
    ar: (p) => `أهلًا ${s(p.name)}، الفترة التجريبية لعيادة ${s(p.clinic)} بتخلص بعد ${s(p.days)} ${Number(p.days) === 1 ? 'يوم' : 'أيام'}. اشترك دلوقتي عشان الشغل ما يقفش: ${s(p.link)}`,
    en: (p) => `Hi ${s(p.name)}, the trial for ${s(p.clinic)} ends in ${s(p.days)} day${Number(p.days) === 1 ? '' : 's'}. Subscribe now to keep working without a break: ${s(p.link)}`,
  },
  subscription_past_due: {
    ar: (p) => `اشتراك ${s(p.clinic)} متأخر في الدفع. ادفع قبل ما الحساب يتوقف: ${s(p.link)}`,
    en: (p) => `The subscription for ${s(p.clinic)} is past due. Pay before the account is suspended: ${s(p.link)}`,
  },
  subscription_suspended: {
    ar: (p) => `حساب ${s(p.clinic)} اتوقف لعدم الدفع. بياناتك محفوظة، ادفع عشان ترجع تشتغل: ${s(p.link)}`,
    en: (p) => `${s(p.clinic)} is suspended for non-payment. Your data is kept; pay to get back to work: ${s(p.link)}`,
  },
  referral_letter: {
    ar: (p) => `${s(p.to)}، الدكتور ${s(p.dentist)} من ${s(p.clinic)} بعتلك خطاب إحالة لمريض. تقدر تقراه وتشوف الأشعة من هنا: ${s(p.link)}`,
    en: (p) => `${s(p.to)}, Dr ${s(p.dentist)} at ${s(p.clinic)} has sent you a referral letter. Read it and view the radiographs here: ${s(p.link)}`,
  },
  app_invite: {
    ar: (p) => `أهلًا ${s(p.name)}، ملفك في العيادة بقى متاح على تطبيق HOLOOL: مواعيدك، روشتاتك، حسابك ومحفظتك. افتح اللينك ده: ${s(p.link)}`,
    en: (p) => `Hi ${s(p.name)}, your clinic file is now on the HOLOOL app: visits, prescriptions, account and wallet. Open this link: ${s(p.link)}`,
  },
  payment_link: {
    ar: (p) => `أهلًا ${s(p.name)}، ${s(p.clinic)} بعتتلك لينك دفع بمبلغ ${s(p.amount)}. ادفع بالكارت من هنا: ${s(p.link)}`,
    en: (p) => `Hi ${s(p.name)}, ${s(p.clinic)} has sent you a payment link for ${s(p.amount)}. Pay by card here: ${s(p.link)}`,
  },
  insurance_estimate: {
    ar: (p) => `أهلًا ${s(p.name)}، ده نصيبك المتوقع من خطة "${s(p.plan)}" بعد تغطية ${s(p.payer)}: ${s(p.lines)}. أي سؤال كلّم ${s(p.clinic)}.`,
    en: (p) => `Hi ${s(p.name)}, your expected share of the plan "${s(p.plan)}" after ${s(p.payer)} cover: ${s(p.lines)}. Questions? Contact ${s(p.clinic)}.`,
  },
  huddle: {
    ar: (p) => `صباح الخير — اجتماع الصباح في ${s(p.branch)} (${s(p.date)}):\n${s(p.lines_ar)}\n${s(p.link)}`,
    en: (p) => `Good morning — huddle for ${s(p.branch)} (${s(p.date)}):\n${s(p.lines_en)}\n${s(p.link)}`,
  },
  slot_offer: {
    ar: (p) => `${s(p.first_name)}، فيه ميعاد فضي في ${s(p.clinic)} يوم ${s(p.when)} مع ${s(p.dentist)}. أول واحد يأكد ياخده: ${s(p.link)}`,
    en: (p) => `${s(p.first_name)}, a time opened up at ${s(p.clinic)} on ${s(p.when)} with ${s(p.dentist)}. First to confirm gets it: ${s(p.link)}`,
  },
  treatment_followup: {
    ar: (p) => `${s(p.first_name)}، لسه فاضل في خطة علاجك في ${s(p.clinic)}: ${s(p.items)}. احجز الجلسة الجاية: ${s(p.book_link)}`,
    en: (p) => `${s(p.first_name)}, your treatment plan at ${s(p.clinic)} still has: ${s(p.items)}. Book your next visit: ${s(p.book_link)}`,
  },
  deposit_request: {
    ar: (p) => `${s(p.first_name)}، لتثبيت موعدك ${s(p.when)} في ${s(p.clinic)} ادفع عربون ${s(p.amount)} من هنا: ${s(p.link)}`,
    en: (p) => `${s(p.first_name)}, to hold your visit on ${s(p.when)} at ${s(p.clinic)}, please pay a ${s(p.amount)} deposit here: ${s(p.link)}`,
  },
  // Digital lab (FR-LCM-05/06, FR-PRT-01)
  lab_design_ready: {
    ar: (p) => `د. ${s(p.dentist)}، تصميم حالة المعمل ${s(p.number)} (${s(p.patient)}) جاهز لموافقتك: ${s(p.link)}`,
    en: (p) => `Dr ${s(p.dentist)}, the design for lab case ${s(p.number)} (${s(p.patient)}) is ready for your approval: ${s(p.link)}`,
  },
  lab_stage: {
    ar: (p) => `حالة المعمل ${s(p.number)} انتقلت إلى: ${s(p.stage)}`,
    en: (p) => `Lab case ${s(p.number)} moved to: ${s(p.stage)}`,
  },
  lab_mention: {
    ar: (p) => `${s(p.author)} ذكرك في حالة المعمل ${s(p.number)}: ${s(p.text)}`,
    en: (p) => `${s(p.author)} mentioned you on lab case ${s(p.number)}: ${s(p.text)}`,
  },
  lab_ready_fit: {
    ar: (p) => `${s(p.first_name)}، تركيبتك جاهزة في ${s(p.clinic)}. احجز موعد التركيب من هنا: ${s(p.book_link)}`,
    en: (p) => `${s(p.first_name)}, your dental work is ready at ${s(p.clinic)}. Book your fitting here: ${s(p.book_link)}`,
  },
  // LOY-INBOX: an agent's reply, sent as written.
  inbox_reply: {
    ar: (p) => s(p.text),
    en: (p) => s(p.text),
  },
  inbox_new: {
    ar: (p) => `رسالة جديدة من ${s(p.from)} على ${s(p.channel)}: ${s(p.preview)}`,
    en: (p) => `New message from ${s(p.from)} on ${s(p.channel)}: ${s(p.preview)}`,
  },
  partner_invite: {
    ar: (p) => `${s(p.clinic)} بتدعوك تستلم حالات المعمل على بوابة شركاء HOLOOL Dental: ${s(p.link)}`,
    en: (p) => `${s(p.clinic)} invites you to receive lab cases on the HOLOOL Dental partner portal: ${s(p.link)}`,
  },
  staff_invite: {
    ar: (p) => `أهلًا ${s(p.name)}، اتدعيت تنضم لفريق العيادة على HOLOOL Dental: ${s(p.link)}`,
    en: (p) => `Hi ${s(p.name)}, you are invited to join your clinic team on HOLOOL Dental: ${s(p.link)}`,
  },
};

export const TEMPLATES = Object.keys(T);

export function render(template: string, payload: P, locale: Locale): string {
  const t = T[template];
  if (!t) return `[${template}] ${JSON.stringify(payload)}`;
  return t[locale](payload).trim();
}

/** Care instructions by procedure category, sent after a completed visit. */
export const AFTERCARE: Record<string, { ar: string; en: string }> = {
  surgery: {
    ar: 'اعضّ على الشاش نص ساعة. متمضمضش ولا تشرب بشفاطة 24 ساعة. كمادات تلج من بره أول يوم. لو النزيف زاد كلمنا.',
    en: 'Bite on the gauze for 30 minutes. No rinsing or straws for 24 hours. Ice packs on the cheek on day one. Call us if bleeding increases.',
  },
  endo: {
    ar: 'متاكلش على الناحية دي لحد ما البنج يروح، وابعد عن الأكل الناشف لحد الطربوش. شوية ألم يومين طبيعي.',
    en: 'Do not chew on that side until the numbness wears off, and avoid hard food until the crown. Mild soreness for two days is normal.',
  },
  restorative: {
    ar: 'استنى لحد ما البنج يروح قبل الأكل. حساسية بسيطة للسخن والساقع أيام قليلة طبيعية.',
    en: 'Wait for the numbness to wear off before eating. Mild sensitivity to hot and cold for a few days is normal.',
  },
  hygiene: {
    ar: 'ممكن اللثة تبقى حساسة يوم أو اتنين. استمر على الفرشاة مرتين والخيط مرة يوميًا.',
    en: 'Gums may feel tender for a day or two. Keep brushing twice and flossing once a day.',
  },
  cosmetic: {
    ar: 'ابعد عن القهوة والشاي والأكل الملون 48 ساعة.',
    en: 'Avoid coffee, tea and coloured food for 48 hours.',
  },
};

export type ReplyAction = 'confirm' | 'cancel' | 'reschedule';

/** Reads "1 / 2 / 3" and the usual Arabic and English words. Unknown text returns null (left for a person). */
export function parseReply(text: string): ReplyAction | null {
  const t = text.trim().toLowerCase()
    .replace(/[١]/g, '1').replace(/[٢]/g, '2').replace(/[٣]/g, '3')
    .replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N} ]/gu, '').trim();
  if (!t) return null;
  if (/^1$/.test(t) || /^(yes|y|ok|confirm|confirmed)$/.test(t) || /^(نعم|ايوه|اه|تمام|اكيد|موافق|تاكيد|اكد|مؤكد|هاجي|جاي)( .*)?$/.test(t)) return 'confirm';
  if (/^2$/.test(t) || /^(no|cancel)$/.test(t) || /^(الغاء|الغي|لا|مش هاجي|مش جاي)( .*)?$/.test(t)) return 'cancel';
  if (/^3$/.test(t) || /^(reschedule|change|later)$/.test(t) || /^(تاجيل|اجل|غير|تغيير|ميعاد تاني|موعد تاني|معاد تاني)( .*)?$/.test(t)) return 'reschedule';
  return null;
}
