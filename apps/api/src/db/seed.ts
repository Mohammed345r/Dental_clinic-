/**
 * Seeds the module catalog, the default role templates, a platform admin and sample
 * packages. Idempotent: catalog rows are upserted, packages only created when missing.
 */
import { fileURLToPath } from 'node:url';
import type { Db } from './pool.js';
import { pool } from './pool.js';
import { withPlatform } from './tx.js';
import { MODULES, ROLE_TEMPLATES } from '../domain/catalog-data.js';
import { MODELS as PRED_MODELS } from '../domain/predictions.js';
import { hashPassword } from '../lib/password.js';
import { DRUGS } from '../domain/clinical-data.js';
import { FX, PRODUCTS, VENDOR_FACTOR, VENDORS } from '../domain/supplies-data.js';

const core = (aud: 'clinic' | 'partner') => MODULES.filter((m) => (m.audience ?? 'clinic') === aud && m.kind === 'core').map((m) => m.code);

const price = (egp: number, sar: number, aed: number, usd: number) => ['monthly', 'yearly'].flatMap((cycle) =>
  ([['EGP', egp], ['SAR', sar], ['AED', aed], ['USD', usd]] as const).map(([currency, m]) => ({
    currency, cycle, amount: cycle === 'monthly' ? m : Math.round(m * 12 * 0.85),
  })));

export const SAMPLE_PACKAGES = [
  {
    slug: 'basic', audience: 'clinic' as const, recommended: false, order: 1,
    name_en: 'Basic', name_ar: 'الأساسية', tagline_en: 'Everything a single clinic needs', tagline_ar: 'كل اللي العيادة الواحدة محتاجاه',
    segment: 'Solo clinic', trial: 14, prices: price(1500, 250, 250, 70),
    limits: { branches: 1, staff_users: 8, chairs: 3, active_patients: 3000, storage_gb: 50, ai_scribe_minutes: 0, ai_designs: 0, smile_simulations: 20, messages: 1000 },
    modules: core('clinic'),
  },
  {
    slug: 'pro', audience: 'clinic' as const, recommended: true, order: 2,
    name_en: 'Pro', name_ar: 'المتقدمة', tagline_en: 'AI charting, imaging and treatment acceptance', tagline_ar: 'توثيق وأشعة بالذكاء الاصطناعي وقبول أعلى للعلاج',
    segment: 'Growing clinic', trial: 14, prices: price(3500, 550, 550, 150),
    limits: { branches: 3, staff_users: 30, chairs: 12, active_patients: 15000, storage_gb: 250, ai_scribe_minutes: 1500, ai_designs: 50, smile_simulations: 200, messages: 5000 },
    modules: [...core('clinic'), 'CLN-PERIO', 'CLN-SPEC', 'CLN-SCRIBE', 'CLN-REF', 'IMG-BRIDGE', 'IMG-SCAN', 'IMG-QC', 'TPL-PVIEW', 'TPL-SMILE', 'TPL-EDU', 'TPL-PAY',
      'PRD-CARIES', 'PRD-PERIO', 'BI-KPI', 'BI-HUDDLE', 'BI-MISSED', 'RCM-ELIG', 'RCM-SCRUB', 'LOY-INBOX', 'LOY-COACH', 'LOY-WALLET', 'LOY-FAMILY', 'LOY-REFER', 'LAB-WS', 'LAB-FLOW', 'LAB-COMMS', 'LAB-PARTNER', 'OPS-MKT', 'PLT-API'],
  },
  {
    slug: 'group', audience: 'clinic' as const, recommended: false, order: 3,
    name_en: 'Group', name_ar: 'المجموعات', tagline_en: 'For dental groups with many branches', tagline_ar: 'لمجموعات العيادات متعددة الفروع',
    segment: 'Dental group', trial: 0, prices: price(3000, 480, 480, 130),
    limits: { branches: null, staff_users: null, chairs: null, active_patients: null, storage_gb: 2000, ai_scribe_minutes: 10000, ai_designs: 500, smile_simulations: 2000, messages: 50000, supplies_credit: 2000 },
    modules: MODULES.filter((m) => (m.audience ?? 'clinic') === 'clinic' && m.kind !== 'addon').map((m) => m.code),
  },
  {
    slug: 'lab-partner', audience: 'partner' as const, recommended: false, order: 10,
    name_en: 'Lab Partner', name_ar: 'شريك المعمل', tagline_en: 'Receive cases from connected clinics', tagline_ar: 'استقبل الحالات من العيادات المرتبطة',
    segment: 'Outside lab', trial: 14, prices: price(1200, 200, 200, 55),
    limits: { active_cases_month: 200, connected_clinics: 20, staff_users: 10, storage_gb: 200 },
    modules: [...core('partner'), 'PRT-FLOW', 'PRT-COMMS'],
  },
];

export async function seed(db: Db, opts: { adminEmail: string; adminPassword: string }) {
  for (const [i, m] of MODULES.entries()) {
    await db.query(
      `INSERT INTO modules (code, domain, name_ar, name_en, status, kind, audience, admin_enabled_only, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (code) DO UPDATE SET domain=$2, name_ar=$3, name_en=$4, status=$5, kind=$6, audience=$7, admin_enabled_only=$8, sort_order=$9`,
      [m.code, m.domain, m.ar, m.en, m.status, m.kind, m.audience ?? 'clinic', m.adminEnabledOnly ?? false, i]);
  }
  for (const m of MODULES) for (const r of m.requires ?? []) {
    await db.query('INSERT INTO module_dependencies VALUES ($1, $2) ON CONFLICT DO NOTHING', [m.code, r]);
  }
  // FR-PRD-06: the model versions the code knows; the newest is live until the Admin picks another.
  for (const m of PRED_MODELS) {
    for (const v of m.versions) {
      await db.query(
        `INSERT INTO prediction_model_versions (model, version, notes_en, notes_ar) VALUES ($1,$2,$3,$4)
         ON CONFLICT (model, version) DO UPDATE SET notes_en = $3, notes_ar = $4`, [m.code, v.version, v.notes_en, v.notes_ar]);
    }
    await db.query(
      `UPDATE prediction_model_versions SET is_active = true, activated_at = now() WHERE model = $1 AND version = $2
         AND NOT EXISTS (SELECT 1 FROM prediction_model_versions WHERE model = $1 AND is_active)`, [m.code, m.versions.at(-1)!.version]);
  }
  for (const [i, t] of ROLE_TEMPLATES.entries()) {
    const fresh = (await db.query(
      `INSERT INTO role_templates (key, name_ar, name_en, is_owner, sort_order) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (key) DO NOTHING RETURNING key`, [t.key, t.ar, t.en, !!t.isOwner, i])).rowCount;
    if (fresh) await db.query('INSERT INTO role_template_modules SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [t.key, [...new Set(t.modules)]]);
  }
  for (const d of DRUGS) {
    await db.query(
      `INSERT INTO drugs (id, generic, name_en, name_ar, form, strength, classes) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET generic=$2, name_en=$3, name_ar=$4, form=$5, strength=$6, classes=$7`,
      [d.id, d.generic, d.en, d.ar, d.form, d.strength, d.classes]);
  }
  await db.query(
    `INSERT INTO platform_users (email, name, password_hash, role) VALUES ($1, 'HOLOOL Admin', $2, 'admin') ON CONFLICT (email) DO NOTHING`,
    [opts.adminEmail, await hashPassword(opts.adminPassword)]);

  for (const p of SAMPLE_PACKAGES) {
    if ((await db.query('SELECT 1 FROM packages WHERE slug = $1', [p.slug])).rowCount) continue;
    const id = (await db.query(
      `INSERT INTO packages (slug, audience, visibility, display_order, recommended) VALUES ($1,$2,'published',$3,$4) RETURNING id`,
      [p.slug, p.audience, p.order, p.recommended])).rows[0].id;
    const vId = (await db.query(
      `INSERT INTO package_versions (package_id, version, name_ar, name_en, tagline_ar, tagline_en, target_segment, trial_days, limits, prices, yearly_discount_pct)
       VALUES ($1, 1, $2,$3,$4,$5,$6,$7,$8,$9, 15) RETURNING id`,
      [id, p.name_ar, p.name_en, p.tagline_ar, p.tagline_en, p.segment, p.trial, JSON.stringify(p.limits), JSON.stringify(p.prices)])).rows[0].id;
    await db.query('INSERT INTO package_version_modules SELECT $1, unnest($2::text[])', [vId, [...new Set(p.modules)]]);
    await db.query('UPDATE packages SET current_version_id = $2 WHERE id = $1', [id, vId]);
  }

  const addons = [
    { code: 'EXTRA-BRANCH', en: '+1 branch', ar: 'فرع إضافي', limit_key: 'branches', limit_amount: 1, p: price(900, 150, 150, 40) },
    { code: 'EXTRA-USERS-5', en: '+5 staff users', ar: '5 مستخدمين إضافيين', limit_key: 'staff_users', limit_amount: 5, p: price(300, 50, 50, 15) },
    { code: 'EXTRA-SMS-500', en: '+500 SMS / WhatsApp', ar: '500 رسالة إضافية', limit_key: 'messages', limit_amount: 500, p: price(250, 40, 40, 12) },
    { code: 'ADDON-VOICE', en: 'Arabic AI voice receptionist', ar: 'موظف استقبال صوتي', module_code: 'ENG-VOICE', p: price(1200, 200, 200, 55) },
    { code: 'ADDON-TELE', en: 'Tele-dentistry', ar: 'الاستشارة عن بعد', module_code: 'ENG-TELE', p: price(600, 100, 100, 28) },
    { code: 'ADDON-HOME', en: 'Home visit requests', ar: 'طلبات الزيارة المنزلية', module_code: 'ENG-HOME', p: price(400, 70, 70, 18) },
    // Optional modules a package does not include can be bought on their own (FR-PKG-08).
    { code: 'ADDON-DENY', en: 'Denial queue & AI appeals', ar: 'قائمة الرفض والتظلم الذكي', module_code: 'RCM-DENY', p: price(500, 85, 85, 24) },
    { code: 'ADDON-AIC', en: 'AI insurance coordinator', ar: 'منسق التأمين الذكي', module_code: 'RCM-AIC', p: price(400, 70, 70, 18) },
    { code: 'ADDON-ORTHO', en: 'Ortho instalment accounting', ar: 'محاسبة أقساط التقويم', module_code: 'RCM-ORTHO', p: price(300, 50, 50, 14) },
    { code: 'ADDON-COMM', en: 'Dentist commission & payroll', ar: 'عمولات الأطباء والرواتب', module_code: 'OPS-COMM', p: price(400, 70, 70, 18) },
    { code: 'ADDON-COST', en: 'True cost per procedure', ar: 'التكلفة الحقيقية لكل إجراء', module_code: 'OPS-COST', p: price(300, 50, 50, 14) },
    { code: 'ADDON-FCST', en: 'Revenue & cash forecast', ar: 'توقع الإيراد والسيولة', module_code: 'BI-FCST', p: price(400, 70, 70, 18) },
    { code: 'ADDON-NOSHOW', en: 'No-show prediction & smart fill', ar: 'توقع الغياب وملء المواعيد', module_code: 'BI-NOSHOW', p: price(300, 50, 50, 14) },
    { code: 'ADDON-SURG', en: 'Surgical risk alerts', ar: 'تنبيهات خطر الجراحة', module_code: 'PRD-SURG', p: price(300, 50, 50, 14) },
    { code: 'ADDON-SUPPLY', en: 'Supplies delivery bundle', ar: 'باقة توصيل المستلزمات', module_code: 'GTM-SUPPLY', p: price(300, 50, 50, 14) },
    { code: 'EXTRA-SUPPLY-1000', en: '+1,000 supplies credit / month', ar: 'رصيد مستلزمات ١٠٠٠ شهرياً', limit_key: 'supplies_credit', limit_amount: 1000, p: price(1000, 160, 160, 45) },
    { code: 'ADDON-GROUP', en: 'Branch roll-up & BI export', ar: 'تجميع الفروع وتصدير البيانات', module_code: 'BI-GROUP', p: price(800, 130, 130, 36) },
  ];
  for (const a of addons) {
    await db.query(
      `INSERT INTO addons (code, name_en, name_ar, module_code, limit_key, limit_amount, prices) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO NOTHING`,
      [a.code, a.en, a.ar, a.module_code ?? null, a.limit_key ?? null, a.limit_amount ?? null, JSON.stringify(a.p)]);
  }

  // Supplies catalog (OPS-MKT): created once; the Admin edits prices afterwards.
  for (const v of VENDORS) {
    for (const cur of (v.egpOnly ? ['EGP'] : Object.keys(FX))) {
      const fx = FX[cur];
      const row = (await db.query(
        `INSERT INTO supply_vendors (name_ar, name_en, kind, currency, delivery_days, delivery_fee, min_order) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (name_en, currency) DO NOTHING RETURNING id`,
        [v.name_ar, v.name_en, v.kind, cur, v.delivery_days, Math.round(v.fee * fx * 100) / 100, Math.round(v.min * fx * 100) / 100])).rows[0];
      if (!row) continue;
      for (const [sku, ar, en, category, unit, pack, packAr, packEn, egp, vendors] of PRODUCTS) {
        if (!vendors.includes(v.key)) continue;
        await db.query(
          `INSERT INTO supply_products (vendor_id, sku, name_ar, name_en, category, unit, pack_size, pack_ar, pack_en, price) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [row.id, sku, ar, en, category, unit, pack, packAr, packEn, Math.round(egp * fx * VENDOR_FACTOR[v.key] * 100) / 100]);
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const adminEmail = process.env.ADMIN_EMAIL ?? 'admin@holool.local';
  const adminPassword = process.env.ADMIN_PASSWORD ?? 'change-me-now';
  withPlatform((db) => seed(db, { adminEmail, adminPassword }))
    .then(() => { console.log(`seeded; admin login: ${adminEmail}`); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
