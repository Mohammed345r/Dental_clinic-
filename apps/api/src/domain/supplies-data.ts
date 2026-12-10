/** Starter supplies catalog (OPS-MKT): HOLOOL in every currency, and two approved Egyptian distributors. Prices are per pack. */
export const VENDORS = [
  { key: 'holool', name_ar: 'هلول للمستلزمات', name_en: 'HOLOOL Supplies', kind: 'holool' as const, delivery_days: 2, fee: 75, min: 0 },
  { key: 'nile', name_ar: 'النيل للمستلزمات الطبية', name_en: 'Nile Dental Supply', kind: 'distributor' as const, delivery_days: 3, fee: 50, min: 1000, egpOnly: true },
  { key: 'delta', name_ar: 'دلتا ميديكال', name_en: 'Delta Medical', kind: 'distributor' as const, delivery_days: 1, fee: 100, min: 500, egpOnly: true },
];

// [sku, ar, en, category, stock unit, units per pack, pack ar, pack en, EGP price per pack, vendors]
type Row = [string, string, string, string, string, number, string, string, number, string[]];
export const PRODUCTS: Row[] = [
  ['GLV-M', 'جوانتي فحص مقاس M', 'Exam gloves, size M', 'infection', 'pair', 50, 'علبة ٥٠ جوز', 'Box of 50 pairs', 180, ['holool', 'nile', 'delta']],
  ['ANES-CART', 'كارتريدج بنج (أرتيكين)', 'Anaesthetic cartridge (articaine)', 'anaesthesia', 'cartridge', 50, 'علبة ٥٠ كارتريدج', 'Box of 50', 1350, ['holool', 'nile']],
  ['NDL-SH', 'سن إبرة قصير', 'Short needle', 'anaesthesia', 'pcs', 100, 'علبة ١٠٠', 'Box of 100', 260, ['holool', 'delta']],
  ['COMP-A2', 'حشو كومبوزيت A2', 'Composite A2 syringe', 'restorative', 'syringe', 1, 'سرنجة ٤ جم', '4 g syringe', 340, ['holool', 'nile']],
  ['BOND', 'مادة بوند', 'Bonding agent', 'restorative', 'ml', 5, 'زجاجة ٥ مل', '5 ml bottle', 520, ['holool', 'nile']],
  ['ETCH', 'جل إتشنج', 'Etching gel', 'restorative', 'ml', 10, 'سرنجتين ٥ مل', '2 × 5 ml', 210, ['holool', 'delta']],
  ['AMAL-CAP', 'كبسولة أملجم', 'Amalgam capsule', 'restorative', 'capsule', 50, 'علبة ٥٠ كبسولة', 'Box of 50', 1650, ['nile']],
  ['FILE-SET', 'طقم فايلات عصب', 'Endodontic file set', 'endo', 'set', 1, 'طقم ٦ فايلات', 'Set of 6', 480, ['holool', 'nile']],
  ['GP-PTS', 'أقماع جوتابركا', 'Gutta-percha points', 'endo', 'pcs', 120, 'علبة ١٢٠', 'Box of 120', 230, ['holool', 'delta']],
  ['SEALER', 'سيلر عصب', 'Root canal sealer', 'endo', 'g', 15, 'أنبوبة ١٥ جم', '15 g tube', 690, ['holool']],
  ['IMPR-ALG', 'مادة طبعة ألجينات', 'Alginate impression material', 'impression', 'g', 500, 'كيس ٥٠٠ جم', '500 g bag', 260, ['holool', 'nile', 'delta']],
  ['TEMP-CRN', 'مادة طربوش مؤقت', 'Temporary crown material', 'prosthetic', 'ml', 50, 'كارتريدج ٥٠ مل', '50 ml cartridge', 1450, ['holool']],
  ['SUTURE', 'خيط جراحي', 'Suture', 'surgery', 'pcs', 12, 'علبة ١٢ خيط', 'Box of 12', 540, ['holool', 'delta']],
  ['GAUZE', 'شاش معقم', 'Sterile gauze', 'surgery', 'pcs', 100, 'كيس ١٠٠ قطعة', 'Pack of 100', 85, ['holool', 'nile', 'delta']],
  ['PROPHY', 'معجون تلميع', 'Prophy paste', 'preventive', 'cup', 200, 'علبة ٢٠٠ كوب', 'Box of 200 cups', 950, ['holool', 'nile']],
  ['FLUOR', 'فلورايد فارنيش', 'Fluoride varnish', 'preventive', 'dose', 50, 'علبة ٥٠ جرعة', 'Box of 50 doses', 1100, ['holool']],
  ['IMPL-FIX', 'زرعة (فكسشر)', 'Implant fixture', 'implant', 'pcs', 1, 'فكسشر واحد', 'Single fixture', 3800, ['holool', 'nile']],
  ['MASK-3P', 'ماسك طبي ٣ طبقات', 'Surgical mask, 3-ply', 'infection', 'pcs', 50, 'علبة ٥٠', 'Box of 50', 95, ['holool', 'delta']],
  ['STER-POUCH', 'أكياس تعقيم', 'Sterilisation pouches', 'infection', 'pcs', 200, 'علبة ٢٠٠', 'Box of 200', 420, ['holool', 'nile', 'delta']],
  ['BIB', 'مريلة مريض', 'Patient bib', 'infection', 'pcs', 500, 'كرتونة ٥٠٠', 'Carton of 500', 650, ['holool', 'delta']],
];
/** EGP to the other currencies, for HOLOOL's own price lists. */
export const FX: Record<string, number> = { EGP: 1, SAR: 0.078, AED: 0.076, USD: 0.021 };
// Each distributor's price differs a little from HOLOOL's, as real price lists do.
export const VENDOR_FACTOR: Record<string, number> = { holool: 1, nile: 0.96, delta: 1.04 };
