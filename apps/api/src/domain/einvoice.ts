/**
 * Tax e-invoice documents (FR-EINV-01/02), pure functions.
 *  - KSA (ZATCA phase 2): UBL 2.1 XML, the invoice hash chained to the previous one (PIH), the counter (ICV),
 *    an ECDSA secp256k1 signature, and the TLV QR code the patient's copy carries.
 *  - Egypt (ETA): the e-receipt JSON (v1.2) and its UUID, the SHA-256 of the ETA serialisation.
 * Prices include VAT; the split is worked back from the total, so a patient's balance never changes.
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const f2 = (n: number) => r2(n).toFixed(2);

// ───────────────────────────── VAT

export type VatCategory = 'S' | 'Z' | 'E' | 'O';
export interface VatRule { category: VatCategory; rate: number; exemption?: { code: string; reason: string } }

/** KSA: 15 %, zero-rated for Saudi citizens' private healthcare. UAE: 5 %. Egypt: medical services are exempt. */
export function vatRule(country: string, nationality: string | null | undefined, rate?: number | null): VatRule {
  if (country === 'SA') {
    if (nationality === 'SA') return { category: 'Z', rate: 0, exemption: { code: 'VATEX-SA-HEA', reason: 'Private healthcare to citizen' } };
    return { category: 'S', rate: rate ?? 15 };
  }
  if (country === 'AE') return { category: 'S', rate: rate ?? 5 };
  if (country === 'EG') return { category: 'E', rate: 0, exemption: { code: 'V009', reason: 'Medical services' } };
  return { category: 'O', rate: rate ?? 0 };
}

/** Splits a VAT-inclusive amount. */
export function splitVat(total: number, rate: number) {
  const subtotal = r2(total / (1 + rate / 100));
  return { subtotal, vat: r2(total - subtotal), total: r2(total) };
}

/** Splits each line, then puts the rounding difference on the largest line so the lines add up to the document. */
export function splitLines<T extends { amount: number }>(lines: T[], rate: number) {
  const doc = splitVat(lines.reduce((s, l) => s + l.amount, 0), rate);
  const out = lines.map((l) => ({ ...l, ...splitVat(l.amount, rate) }));
  const diff = r2(doc.subtotal - out.reduce((s, l) => s + l.subtotal, 0));
  if (diff && out.length) {
    const big = out.reduce((a, b) => (b.amount > a.amount ? b : a));
    big.subtotal = r2(big.subtotal + diff); big.vat = r2(big.total - big.subtotal);
  }
  return { lines: out, ...doc };
}

// ───────────────────────────── ZATCA

export interface Seller {
  name: string; vat_number: string; cr_number?: string;
  address: { street: string; building: string; district: string; city: string; postal: string; country: string };
}
export interface DocLine { id: string; name: string; amount: number }
export interface ZatcaDoc {
  number: string; uuid: string; icv: number; previousHash: string; issuedAt: Date; currency: string;
  kind: 'invoice' | 'credit_note'; simplified: boolean; original?: { number: string }; reason?: string | null;
  seller: Seller; buyer: { name: string; vat_number?: string | null };
  vat: VatRule; lines: DocLine[];
}

/** The hash a chain starts from: base64 of the hex SHA-256 of "0", as ZATCA publishes it. */
export const ZATCA_FIRST_PIH = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const el = (tag: string, body: string | number, attrs: Record<string, string> = {}) =>
  `<${tag}${Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('')}>${typeof body === 'number' ? body : body}</${tag}>`;
const t = (tag: string, v: string | number, attrs?: Record<string, string>) => el(tag, typeof v === 'number' ? String(v) : esc(v), attrs);

const NS = {
  xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  'xmlns:ext': 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
};

function zatcaParts(d: ZatcaDoc) {
  const { lines, subtotal, vat, total } = splitLines(d.lines, d.vat.rate);
  const cur = { currencyID: d.currency };
  const iso = d.issuedAt.toISOString();
  const category = (tag = 'cac:TaxCategory') => el(tag,
    t('cbc:ID', d.vat.category) + t('cbc:Percent', f2(d.vat.rate)) +
    (d.vat.exemption && tag === 'cac:TaxCategory' ? t('cbc:TaxExemptionReasonCode', d.vat.exemption.code) + t('cbc:TaxExemptionReason', d.vat.exemption.reason) : '') +
    el('cac:TaxScheme', t('cbc:ID', 'VAT')));
  const a = d.seller.address;
  const head =
    t('cbc:ProfileID', 'reporting:1.0') + t('cbc:ID', d.number) + t('cbc:UUID', d.uuid) +
    t('cbc:IssueDate', iso.slice(0, 10)) + t('cbc:IssueTime', iso.slice(11, 19)) +
    t('cbc:InvoiceTypeCode', d.kind === 'credit_note' ? '381' : '388', { name: d.simplified ? '0200000' : '0100000' }) +
    t('cbc:DocumentCurrencyCode', d.currency) + t('cbc:TaxCurrencyCode', d.currency) +
    (d.original ? el('cac:BillingReference', el('cac:InvoiceDocumentReference', t('cbc:ID', d.original.number))) : '') +
    el('cac:AdditionalDocumentReference', t('cbc:ID', 'ICV') + t('cbc:UUID', String(d.icv))) +
    el('cac:AdditionalDocumentReference', t('cbc:ID', 'PIH') + el('cac:Attachment', t('cbc:EmbeddedDocumentBinaryObject', d.previousHash, { mimeCode: 'text/plain' })));
  const parties =
    el('cac:AccountingSupplierParty', el('cac:Party',
      (d.seller.cr_number ? el('cac:PartyIdentification', t('cbc:ID', d.seller.cr_number, { schemeID: 'CRN' })) : '') +
      el('cac:PostalAddress', t('cbc:StreetName', a.street) + t('cbc:BuildingNumber', a.building) + t('cbc:CitySubdivisionName', a.district) +
        t('cbc:CityName', a.city) + t('cbc:PostalZone', a.postal) + el('cac:Country', t('cbc:IdentificationCode', a.country))) +
      el('cac:PartyTaxScheme', t('cbc:CompanyID', d.seller.vat_number) + el('cac:TaxScheme', t('cbc:ID', 'VAT'))) +
      el('cac:PartyLegalEntity', t('cbc:RegistrationName', d.seller.name)))) +
    el('cac:AccountingCustomerParty', el('cac:Party',
      (d.buyer.vat_number ? el('cac:PartyTaxScheme', t('cbc:CompanyID', d.buyer.vat_number) + el('cac:TaxScheme', t('cbc:ID', 'VAT'))) : '') +
      el('cac:PartyLegalEntity', t('cbc:RegistrationName', d.buyer.name))));
  const money =
    el('cac:PaymentMeans', t('cbc:PaymentMeansCode', '10') + (d.kind === 'credit_note' && d.reason ? t('cbc:InstructionNote', d.reason) : '')) +
    el('cac:TaxTotal', t('cbc:TaxAmount', f2(vat), cur)) +
    el('cac:TaxTotal', t('cbc:TaxAmount', f2(vat), cur) + el('cac:TaxSubtotal', t('cbc:TaxableAmount', f2(subtotal), cur) + t('cbc:TaxAmount', f2(vat), cur) + category())) +
    el('cac:LegalMonetaryTotal', t('cbc:LineExtensionAmount', f2(subtotal), cur) + t('cbc:TaxExclusiveAmount', f2(subtotal), cur) +
      t('cbc:TaxInclusiveAmount', f2(total), cur) + t('cbc:PrepaidAmount', '0.00', cur) + t('cbc:PayableAmount', f2(total), cur)) +
    lines.map((l, i) => el('cac:InvoiceLine',
      t('cbc:ID', String(i + 1)) + t('cbc:InvoicedQuantity', '1.000000', { unitCode: 'PCE' }) + t('cbc:LineExtensionAmount', f2(l.subtotal), cur) +
      el('cac:TaxTotal', t('cbc:TaxAmount', f2(l.vat), cur) + t('cbc:RoundingAmount', f2(l.total), cur)) +
      el('cac:Item', t('cbc:Name', l.name) + category('cac:ClassifiedTaxCategory')) +
      el('cac:Price', t('cbc:PriceAmount', f2(l.subtotal), cur)))).join('');
  return { head, rest: parties + money, subtotal, vat, total };
}

/** TLV: tag byte, length byte, UTF-8 value; base64 of the whole. */
export function tlv(fields: (string | Buffer)[]) {
  return Buffer.concat(fields.map((v, i) => {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
    if (b.length > 255) throw new Error(`TLV field ${i + 1} is too long`);
    return Buffer.concat([Buffer.from([i + 1, b.length]), b]);
  })).toString('base64');
}

export function readTlv(b64: string) {
  const b = Buffer.from(b64, 'base64'); const out: Record<number, Buffer> = {};
  for (let i = 0; i < b.length;) { const tag = b[i], len = b[i + 1]; out[tag] = b.subarray(i + 2, i + 2 + len); i += 2 + len; }
  return out;
}

/**
 * The signed document. The hash covers the invoice without its extensions, signature and QR (as ZATCA
 * hashes it); the signature is ECDSA (secp256k1) over that hash; the QR carries both and the public key.
 */
export function zatcaDocument(d: ZatcaDoc, keyPem: string) {
  const p = zatcaParts(d);
  const bodyForHash = el('Invoice', p.head + p.rest, NS);
  const hashBuf = createHash('sha256').update(bodyForHash, 'utf8').digest();
  const hash = hashBuf.toString('base64');
  const key = createPrivateKey(keyPem);
  const signature = cryptoSign('sha256', Buffer.from(hash), key).toString('base64');
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }) as Buffer;
  const qr = tlv([
    d.seller.name, d.seller.vat_number, d.issuedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'), f2(p.total), f2(p.vat),
    hash, signature, publicKey,
    // Tag 9, the CA's signature of the certificate, is set by ZATCA on onboarding; a self-made key signs its own.
    ...(d.simplified ? [cryptoSign('sha256', publicKey, key)] : []),
  ]);
  const ext = el('ext:UBLExtensions', el('ext:UBLExtension',
    t('ext:ExtensionURI', 'urn:oasis:names:specification:ubl:dsig:enveloped:xades') +
    el('ext:ExtensionContent', el('ds:Signature',
      el('ds:SignedInfo', el('ds:Reference', el('ds:DigestValue', hash), { URI: '' })) + el('ds:SignatureValue', signature),
      { 'xmlns:ds': 'http://www.w3.org/2000/09/xmldsig#', Id: 'signature' }))));
  const qrRef = el('cac:AdditionalDocumentReference', t('cbc:ID', 'QR') + el('cac:Attachment', t('cbc:EmbeddedDocumentBinaryObject', qr, { mimeCode: 'text/plain' })));
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + el('Invoice', ext + p.head + qrRef + p.rest, NS);
  return { xml, hash, qr, signature, subtotal: p.subtotal, vat: p.vat, total: p.total };
}

/** What ZATCA's validator checks on the seller before a document can be accepted. */
export function zatcaSellerIssues(s: Partial<Seller> | undefined) {
  const out: { code: string; message: string }[] = [];
  if (!s?.name) out.push({ code: 'BR-06', message: 'Seller name is missing' });
  if (!s?.vat_number || !/^3\d{13}3$/.test(s.vat_number)) out.push({ code: 'BR-KSA-39', message: 'VAT number must be 15 digits, starting and ending with 3' });
  const a = s?.address;
  if (!a?.street) out.push({ code: 'BR-KSA-09', message: 'Street name is missing' });
  if (!a?.building || !/^\d{4}$/.test(a.building)) out.push({ code: 'BR-KSA-37', message: 'Building number must be 4 digits' });
  if (!a?.postal || !/^\d{5}$/.test(a.postal)) out.push({ code: 'BR-KSA-66', message: 'Postal code must be 5 digits' });
  if (!a?.city) out.push({ code: 'BR-KSA-09', message: 'City is missing' });
  if (!a?.district) out.push({ code: 'BR-KSA-09', message: 'District is missing' });
  return out;
}

// ───────────────────────────── ETA (Egypt e-receipt)

export interface EtaSeller {
  rin: string; name: string; branch_code: string; activity_code: string; device_serial: string;
  address: { governate: string; city: string; street: string; building: string };
}
export interface EtaDoc {
  number: string; issuedAt: Date; kind: 'invoice' | 'credit_note'; previousUuid: string; referenceUuid?: string | null;
  seller: EtaSeller; buyer: { name: string; mobile?: string | null }; lines: (DocLine & { code: string })[];
}

/** The ETA serialisation: every key upper-cased and quoted before its value; array items repeat the array's name. */
export function etaSerialize(v: unknown, key = ''): string {
  if (Array.isArray(v)) return v.map((x) => `"${key.toUpperCase()}"` + etaSerialize(x, key)).join('');
  if (v && typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, x]) => `"${k.toUpperCase()}"` + etaSerialize(x, k)).join('');
  return `"${v ?? ''}"`;
}

export function etaReceipt(d: EtaDoc) {
  const lines = d.lines.map((l) => ({
    internalCode: l.code, description: l.name, itemType: 'EGS', itemCode: `EG-${d.seller.rin}-${l.code}`, unitType: 'EA', quantity: 1,
    unitPrice: r2(l.amount), netSale: r2(l.amount), totalSale: r2(l.amount), total: r2(l.amount),
    commercialDiscountData: [], itemDiscountData: [], valueDifference: 0, taxableItems: [],
  }));
  const total = r2(lines.reduce((s, l) => s + l.total, 0));
  const receipt = {
    header: {
      dateTimeIssued: d.issuedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'), receiptNumber: d.number, uuid: '', previousUUID: d.previousUuid,
      referenceOldUUID: d.referenceUuid ?? '', currency: 'EGP', exchangeRate: 0, sOrderNameCode: '', orderdeliveryMode: '', grossWeight: 0, netWeight: 0,
    },
    documentType: { receiptType: d.kind === 'credit_note' ? 'R' : 'S', typeVersion: '1.2' },
    seller: {
      rin: d.seller.rin, companyTradeName: d.seller.name, branchCode: d.seller.branch_code,
      branchAddress: { country: 'EG', governate: d.seller.address.governate, regionCity: d.seller.address.city, street: d.seller.address.street, buildingNumber: d.seller.address.building },
      deviceSerialNumber: d.seller.device_serial, activityCode: d.seller.activity_code,
    },
    buyer: { type: 'P', id: '', name: d.buyer.name, mobileNumber: d.buyer.mobile ?? '', paymentNumber: '' },
    itemData: lines,
    totalSales: total, totalCommercialDiscount: 0, totalItemsDiscount: 0, extraReceiptDiscountData: [], netAmount: total, feesAmount: 0,
    totalAmount: total, taxTotals: [], paymentMethod: 'C', adjustment: 0,
  };
  const uuid = createHash('sha256').update(etaSerialize(receipt), 'utf8').digest('hex');
  receipt.header.uuid = uuid;
  const qr = `https://invoicing.eta.gov.eg/receipts/search/${uuid}/share/${receipt.header.dateTimeIssued}#Total:${f2(total)},IssuerRIN:${d.seller.rin}`;
  return { json: JSON.stringify({ receipts: [receipt] }), uuid, qr, total };
}

export function etaSellerIssues(s: Partial<EtaSeller> | undefined) {
  const out: { code: string; message: string }[] = [];
  if (!s?.rin || !/^\d{9}$/.test(s.rin)) out.push({ code: 'RIN', message: 'Tax registration number must be 9 digits' });
  if (!s?.name) out.push({ code: 'NAME', message: 'Trade name is missing' });
  if (s?.branch_code === undefined || s.branch_code === '') out.push({ code: 'BRANCH', message: 'Branch code is missing (0 for the main branch)' });
  if (!s?.activity_code || !/^\d{4}$/.test(s.activity_code)) out.push({ code: 'ACTIVITY', message: 'Activity code must be 4 digits (8621/8623 for dental practice)' });
  if (!s?.device_serial) out.push({ code: 'POS', message: 'POS serial number is missing' });
  if (!s?.address?.governate || !s.address.city || !s.address.street || !s.address.building) out.push({ code: 'ADDRESS', message: 'Branch address is incomplete' });
  return out;
}

// ───────────────────────────── Local payment methods (FR-EINV-04)

const COMMON = ['cash', 'card', 'bank_transfer'] as const;
export const LOCAL_METHODS: Record<string, string[]> = {
  EG: [...COMMON, 'local_wallet', 'instapay', 'fawry', 'valu'],
  SA: [...COMMON, 'mada', 'apple_pay'],
  AE: [...COMMON, 'apple_pay'],
  OTHER: [...COMMON, 'local_wallet'],
};
/** What a clinic in this country can take at the desk; the patient wallet is added when it is in the package. */
export const methodsFor = (country: string) => LOCAL_METHODS[country] ?? LOCAL_METHODS.OTHER;
