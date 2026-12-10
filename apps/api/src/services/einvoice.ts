/**
 * E-invoicing (RCM-EINV, FR-EINV-01..03). Every invoice and credit note a KSA or Egyptian clinic
 * issues gets its authority document in the same transaction: numbered (ICV), chained to the one
 * before it, signed, and given its QR. Sending happens after commit and is retried by the worker;
 * a document the authority (or our own pre-check) rejects waits in a queue until the clinic fixes
 * its tax details and sends it again.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { withPlatform, withTenant } from '../db/tx.js';
import {
  ZATCA_FIRST_PIH, etaReceipt, etaSellerIssues, splitVat, vatRule, zatcaDocument, zatcaSellerIssues,
  type EtaSeller, type Seller,
} from '../domain/einvoice.js';

export interface TaxSettings {
  vat_rate?: number;
  zatca?: { seller?: Seller; csid?: string; secret?: string; env?: 'simulation' | 'core'; private_key?: string };
  eta?: { seller?: EtaSeller; client_id?: string; client_secret?: string; env?: 'preprod' | 'prod' };
}
type Issue = { code: string; message: string };
export interface Submission { authority: 'ZATCA' | 'ETA'; mode: string; uuid: string; hash: string; document: string; tax: TaxSettings }
export interface AuthorityResult { status: 'cleared' | 'reported' | 'accepted' | 'rejected'; errors: Issue[]; warnings: Issue[]; response: unknown; retry?: boolean }
export interface Authority { live: boolean; submit(s: Submission): Promise<AuthorityResult> }

const SECRET_KEYS = ['secret', 'client_secret', 'private_key'];
/** The settings as the clinic sees them: secrets are only said to be set. */
export function maskTax(tax: TaxSettings) {
  const mask = (o: Record<string, unknown> | undefined) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => SECRET_KEYS.includes(k) ? [k, v ? '••••' : ''] : [k, v]));
  return { vat_rate: tax.vat_rate ?? null, zatca: mask(tax.zatca as never) ?? {}, eta: mask(tax.eta as never) ?? {} };
}

// ───────────────────────────── authorities

type Http = (url: string, init: RequestInit) => Promise<Response>;
let http: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
export const setEinvoiceHttp = (h: Http) => { http = h; };

const issues = (list: unknown): Issue[] => Array.isArray(list) ? list.map((m: any) => ({ code: String(m.code ?? m.category ?? 'ERR'), message: String(m.message ?? m.error ?? m) })) : [];

/** ZATCA Fatoora: simplified invoices are reported, standard ones cleared. Credentials: the production CSID. */
export const zatcaAuthority: Authority = {
  live: true,
  async submit(s) {
    const z = s.tax.zatca!;
    const base = z.env === 'core' ? 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core' : 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation';
    const clearance = s.mode === 'clearance';
    const res = await http(`${base}/invoices/${clearance ? 'clearance' : 'reporting'}/single`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'accept-version': 'V2', 'accept-language': 'en', 'clearance-status': clearance ? '1' : '0',
        authorization: `Basic ${Buffer.from(`${z.csid}:${z.secret}`).toString('base64')}`,
      },
      body: JSON.stringify({ invoiceHash: s.hash, uuid: s.uuid, invoice: Buffer.from(s.document, 'utf8').toString('base64') }),
    });
    const r: any = await res.json().catch(() => ({}));
    const v = r.validationResults ?? {};
    const ok = clearance ? r.clearanceStatus === 'CLEARED' : r.reportingStatus === 'REPORTED';
    return {
      status: ok ? (clearance ? 'cleared' : 'reported') : 'rejected', errors: issues(v.errorMessages), warnings: issues(v.warningMessages),
      response: r, retry: res.status >= 500 || res.status === 429,
    };
  },
};

/** ETA e-receipt: an OAuth token for the POS, then the receipt submission. */
export const etaAuthority: Authority = {
  live: true,
  async submit(s) {
    const e = s.tax.eta!;
    const prod = e.env === 'prod';
    const idHost = prod ? 'https://id.eta.gov.eg' : 'https://id.preprod.eta.gov.eg';
    const apiHost = prod ? 'https://api.invoicing.eta.gov.eg' : 'https://api.preprod.invoicing.eta.gov.eg';
    const tok: any = await (await http(`${idHost}/connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', posserial: e.seller?.device_serial ?? '', pososversion: 'HOLOOL', presharedkey: '' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: e.client_id ?? '', client_secret: e.client_secret ?? '' }).toString(),
    })).json().catch(() => ({}));
    if (!tok.access_token) return { status: 'rejected', errors: [{ code: 'AUTH', message: 'ETA sign-in failed: check the client id and secret' }], warnings: [], response: tok };
    const res = await http(`${apiHost}/api/v1/receiptsubmissions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.access_token}` }, body: s.document,
    });
    const r: any = await res.json().catch(() => ({}));
    const rejected = (r.rejectedDocuments ?? []).find((d: any) => d.uuid === s.uuid);
    if (rejected) return { status: 'rejected', errors: issues(rejected.error?.details ?? [rejected.error]), warnings: [], response: r };
    if ((r.acceptedDocuments ?? []).some((d: any) => d.uuid === s.uuid)) return { status: 'accepted', errors: [], warnings: [], response: r };
    return { status: 'rejected', errors: issues(r.error ? [r.error] : []), warnings: [], response: r, retry: res.status >= 500 || res.status === 429 || !r.submissionId };
  },
};

/** Development: no credentials, no network. The document is accepted as the authority would accept it. */
export const devAuthority: Authority = {
  live: false,
  async submit(s) {
    return { status: s.authority === 'ETA' ? 'accepted' : s.mode === 'clearance' ? 'cleared' : 'reported', errors: [], warnings: [], response: { dev: true, uuid: s.uuid } };
  },
};

let override: Authority | null = null;
export const setAuthority = (a: Authority | null) => { override = a; };
function authorityFor(s: Submission): Authority {
  if (override) return override;
  if (s.authority === 'ZATCA' && s.tax.zatca?.csid && s.tax.zatca.secret) return zatcaAuthority;
  if (s.authority === 'ETA' && s.tax.eta?.client_id && s.tax.eta.client_secret) return etaAuthority;
  return devAuthority;
}

// ───────────────────────────── building

/** The clinic's signing key, made on first use (until ZATCA onboarding replaces it with the CSID's key). */
async function signingKey(db: Db, tenantId: string, tax: TaxSettings) {
  if (tax.zatca?.private_key) return tax.zatca.private_key;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const pem = privateKey.export({ type: 'sec1', format: 'pem' }).toString();
  await db.query(`UPDATE tenants SET tax = jsonb_set(tax, '{zatca}', coalesce(tax->'zatca', '{}') || jsonb_build_object('private_key', $2::text)) WHERE id = $1`, [tenantId, pem]);
  return pem;
}

export const authorityOf = (country: string) => (country === 'SA' ? 'ZATCA' : country === 'EG' ? 'ETA' : null);

/**
 * Builds the authority document of an invoice or credit note, inside the transaction that issued it.
 * Also writes the VAT split onto the invoice (for every country, e-invoicing on or off).
 */
export async function onInvoiceIssued(db: Db, tenantId: string, invoiceId: string) {
  // The tenant row is the lock that keeps the counter and the hash chain in order.
  const t = (await db.query(`SELECT name, country, currency, tax, einvoice_enabled FROM tenants WHERE id = $1 FOR UPDATE`, [tenantId])).rows[0];
  const inv = (await db.query(
    `SELECT i.*, p.first_name, p.last_name, p.mobile, p.nationality, o.number AS original_number, o.vat_rate AS o_rate, o.vat_category AS o_cat
       FROM invoices i JOIN patients p ON p.id = i.patient_id LEFT JOIN invoices o ON o.id = i.original_invoice_id WHERE i.id = $1`, [invoiceId])).rows[0];
  const tax: TaxSettings = t.tax ?? {};
  const rule = inv.kind === 'credit_note' && inv.o_cat
    ? { ...vatRule(t.country, inv.nationality, tax.vat_rate), category: inv.o_cat, rate: Number(inv.o_rate) }
    : vatRule(t.country, inv.nationality, tax.vat_rate);
  const split = splitVat(Number(inv.total), rule.rate);
  await db.query('UPDATE invoices SET subtotal = $2, vat = $3, vat_rate = $4, vat_category = $5 WHERE id = $1', [invoiceId, split.subtotal, split.vat, rule.rate, rule.category]);
  const authority = authorityOf(t.country);
  if (!t.einvoice_enabled || !authority) return null;
  return buildDocument(db, tenantId, invoiceId, { t, inv, tax, rule, authority });
}

async function buildDocument(db: Db, tenantId: string, invoiceId: string, c: { t: any; inv: any; tax: TaxSettings; rule: ReturnType<typeof vatRule>; authority: 'ZATCA' | 'ETA' }) {
  const { t, inv, tax, rule, authority } = c;
  const last = (await db.query(`SELECT icv, hash, uuid FROM einvoice_documents WHERE tenant_id = $1 AND invoice_id <> $2 ORDER BY icv DESC LIMIT 1`, [tenantId, invoiceId])).rows[0];
  const icv = Number((await db.query('SELECT coalesce(max(icv), 0) AS m FROM einvoice_documents WHERE tenant_id = $1', [tenantId])).rows[0].m) + 1;
  const lines = inv.kind === 'credit_note'
    ? [{ id: 'CN', code: 'CN', name: inv.reason ?? 'Credit', amount: Number(inv.total) }]
    : (await db.query(
      `SELECT c.id, coalesce(pr.code, 'GEN') AS code, coalesce(pr.name_en, c.description, 'Dental service') || coalesce(' #' || c.tooth, '') AS name, c.amount
         FROM charges c LEFT JOIN procedures pr ON pr.id = c.procedure_id WHERE c.invoice_id = $1 ORDER BY c.posted_at`, [invoiceId])).rows
      .map((l) => ({ ...l, amount: Number(l.amount) }));
  const buyer = `${inv.first_name} ${inv.last_name}`.trim();
  const issuedAt = new Date(inv.issued_at);
  let doc: { uuid: string; hash: string; previous: string; qr: string; document: string; mode: string; problems: Issue[] };
  if (authority === 'ZATCA') {
    const seller = tax.zatca?.seller;
    const uuid = randomUUID();
    const previous = last?.hash ?? ZATCA_FIRST_PIH;
    const problems = zatcaSellerIssues(seller);
    const z = zatcaDocument({
      number: inv.number, uuid, icv, previousHash: previous, issuedAt, currency: t.currency, kind: inv.kind, simplified: true,
      original: inv.original_number ? { number: inv.original_number } : undefined, reason: inv.reason,
      seller: seller ?? ({ name: t.name, vat_number: '', address: { street: '', building: '', district: '', city: '', postal: '', country: 'SA' } } as Seller),
      buyer: { name: buyer }, vat: rule, lines,
    }, await signingKey(db, tenantId, tax));
    doc = { uuid, hash: z.hash, previous, qr: z.qr, document: z.xml, mode: 'reporting', problems };
  } else {
    const seller = tax.eta?.seller;
    const problems = etaSellerIssues(seller);
    const original = inv.original_invoice_id
      ? (await db.query('SELECT uuid FROM einvoice_documents WHERE invoice_id = $1', [inv.original_invoice_id])).rows[0]?.uuid : null;
    const previous = last?.uuid ?? '';
    const e = etaReceipt({
      number: inv.number, issuedAt, kind: inv.kind, previousUuid: previous, referenceUuid: original,
      seller: seller ?? ({ rin: '', name: t.name, branch_code: '', activity_code: '', device_serial: '', address: { governate: '', city: '', street: '', building: '' } }),
      buyer: { name: buyer, mobile: inv.mobile }, lines,
    });
    doc = { uuid: e.uuid, hash: e.uuid, previous, qr: e.qr, document: e.json, mode: 'receipt', problems };
  }
  // Our own pre-check catches what the authority would reject; such a document waits for the fix (FR-EINV-03).
  const status = doc.problems.length ? 'rejected' : 'pending';
  const row = (await db.query(
    `INSERT INTO einvoice_documents (tenant_id, invoice_id, authority, mode, status, icv, uuid, hash, previous_hash, qr, document, errors)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (invoice_id) DO UPDATE SET mode = EXCLUDED.mode, status = EXCLUDED.status, icv = EXCLUDED.icv, uuid = EXCLUDED.uuid, hash = EXCLUDED.hash,
       previous_hash = EXCLUDED.previous_hash, qr = EXCLUDED.qr, document = EXCLUDED.document, errors = EXCLUDED.errors, warnings = '[]',
       response = NULL, attempts = 0, submitted_at = NULL, done_at = NULL
     RETURNING id, status, icv, uuid, qr`,
    [tenantId, invoiceId, authority, doc.mode, status, icv, doc.uuid, doc.hash, doc.previous, doc.qr, doc.document, JSON.stringify(doc.problems)])).rows[0];
  if (status === 'pending') db.afterCommit?.(() => { void submitDocument(tenantId, row.id).catch(() => undefined); });
  return row;
}

/** FR-EINV-03: after the clinic fixes its details, the rejected document is rebuilt at the head of the chain and sent again. */
export async function rebuildDocument(db: Db, tenantId: string, docId: string) {
  const d = (await db.query(`SELECT invoice_id, status FROM einvoice_documents WHERE id = $1 FOR UPDATE`, [docId])).rows[0];
  if (!d) return null;
  if (d.status !== 'rejected') return { id: docId, status: d.status, unchanged: true };
  const t = (await db.query(`SELECT name, country, currency, tax FROM tenants WHERE id = $1 FOR UPDATE`, [tenantId])).rows[0];
  const inv = (await db.query(
    `SELECT i.*, p.first_name, p.last_name, p.mobile, p.nationality, o.number AS original_number
       FROM invoices i JOIN patients p ON p.id = i.patient_id LEFT JOIN invoices o ON o.id = i.original_invoice_id WHERE i.id = $1`, [d.invoice_id])).rows[0];
  const rule = { ...vatRule(t.country, inv.nationality, t.tax?.vat_rate), category: inv.vat_category, rate: Number(inv.vat_rate) };
  const authority = authorityOf(t.country)!;
  return buildDocument(db, tenantId, d.invoice_id, { t, inv, tax: t.tax ?? {}, rule, authority });
}

// ───────────────────────────── sending

const MAX_ATTEMPTS = 8;

/** Sends one pending document. Locks it, so the worker and the after-commit call never both send it. */
export async function submitDocument(tenantId: string, docId: string) {
  return withTenant(tenantId, async (db) => {
    const d = (await db.query(`SELECT d.*, t.tax FROM einvoice_documents d JOIN tenants t ON t.id = d.tenant_id WHERE d.id = $1 AND d.status = 'pending' FOR UPDATE OF d SKIP LOCKED`, [docId])).rows[0];
    if (!d) return null;
    const s: Submission = { authority: d.authority, mode: d.mode, uuid: d.uuid, hash: d.hash, document: d.document, tax: d.tax ?? {} };
    let r: AuthorityResult;
    try { r = await authorityFor(s).submit(s); } catch (e) {
      r = { status: 'rejected', errors: [{ code: 'NETWORK', message: (e as Error).message.slice(0, 200) }], warnings: [], response: null, retry: true };
    }
    const attempts = d.attempts + 1;
    // A network or server failure is tried again later; a validation rejection waits for the clinic.
    const status = r.retry && attempts < MAX_ATTEMPTS ? 'pending' : r.status;
    await db.query(
      `UPDATE einvoice_documents SET status = $2, errors = $3, warnings = $4, response = $5, attempts = $6, submitted_at = now(),
              done_at = CASE WHEN $2 IN ('cleared', 'reported', 'accepted') THEN now() ELSE NULL END WHERE id = $1`,
      [docId, status, JSON.stringify(r.errors), JSON.stringify(r.warnings), r.response === null ? null : JSON.stringify(r.response), attempts]);
    return { id: docId, status, errors: r.errors };
  });
}

/** The worker's turn: pending documents, oldest first, with a growing wait between attempts. */
export async function processEinvoices(limit = 50) {
  const due = await withPlatform(async (db) => (await db.query(
    `SELECT id, tenant_id FROM einvoice_documents
      WHERE status = 'pending' AND (submitted_at IS NULL OR submitted_at < now() - make_interval(mins => power(2, attempts)::int))
      ORDER BY icv LIMIT $1`, [limit])).rows);
  let sent = 0;
  for (const d of due) if (await submitDocument(d.tenant_id, d.id)) sent++;
  return { sent };
}
