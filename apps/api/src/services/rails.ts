/**
 * Claim rails (RCM-RAILS, FR-RAIL-01..03): eligibility, claims and pre-authorisations, and the payer's
 * answer, through the rail each payer uses.
 *   KSA → Nphies (FHIR R4 messages) · Dubai → eClaimLink (DHPO) · Abu Dhabi → Shafafiya (both take the
 *   Claim.Submission XML and answer with a Remittance.Advice) · Egypt → UHIA and TPAs, which have no open
 *   API: claims are exported and the answer is entered by hand (the "manual" rail).
 * A rail is live only when the clinic has saved its connection; otherwise the development rail answers,
 * deciding from the payer's own rules, so the whole cycle can be tried end to end.
 */
import type { PayerRules } from '../domain/insurance.js';

export interface EligibilityAnswer {
  eligible: boolean; reason?: string; plan?: string | null;
  coverage: Record<string, number>; copay_pct: number; annual_limit: number | null; used: number; remaining: number | null; valid_to: string | null;
}
export interface RailClaim {
  id: string; number: string; kind: 'claim' | 'preauth'; total: number; claimed: number; narrative: string | null; preauth_ref: string | null; created_at: Date;
  patient: { id: string; name: string; birth_date: string | null; sex: string | null; national_id?: string | null };
  policy: { member_no: string; policy_no: string | null; class: string | null; valid_from: string | null; valid_to: string | null };
  payer: { name: string; payer_code: string | null; rules: PayerRules };
  provider: { name: string; license: string | null };
  dentist: { name: string; license: string | null } | null;
  items: { id: string; code: string; category: string; description: string; tooth: string | null; service_date: string; amount: number; claimed: number; approved?: number | null }[];
}
export interface RailDecision {
  status: 'pending' | 'approved' | 'partial' | 'rejected' | 'paid';
  items?: { id: string; approved: number; denial_code: string | null }[];
  denial_code?: string | null; denial_reason?: string | null; paid?: number; payment_ref?: string | null; raw?: unknown;
}
export interface Rail {
  name: string; live: boolean;
  eligibility(i: { policy: RailClaim['policy']; payer: RailClaim['payer']; provider: RailClaim['provider']; patient: RailClaim['patient']; used: number; on: Date }): Promise<EligibilityAnswer>;
  submit(c: RailClaim): Promise<{ ok: boolean; ref: string | null; errors: { code: string; message: string }[] }>;
  /** The payer's answer so far; called by the worker until the claim is decided and paid. */
  poll(c: RailClaim & { rail_ref: string; status: string }): Promise<RailDecision>;
}
export interface RailSettings { endpoint?: string; token?: string; login?: string; password?: string; license?: string; sender_id?: string }

type Http = (url: string, init: RequestInit) => Promise<Response>;
let http: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
export const setRailHttp = (h: Http) => { http = h; };

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const ymd = (d: string | Date) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ───────────────────────────── development rail

const DENY_REASON: Record<string, string> = {
  NOT_COVERED: 'Service not covered under the member policy',
  MEDICAL_NECESSITY: 'Medical necessity not established by the documentation',
  NO_PREAUTH: 'Prior authorisation required and not obtained',
  INACTIVE: 'Member not eligible on the date of service',
};

function devEligibility(i: Parameters<Rail['eligibility']>[0]): EligibilityAnswer {
  const r = i.payer.rules;
  const on = ymd(i.on);
  const active = !/^X/i.test(i.policy.member_no) && (!i.policy.valid_from || ymd(i.policy.valid_from) <= on) && (!i.policy.valid_to || ymd(i.policy.valid_to) >= on);
  return {
    eligible: active, reason: active ? undefined : DENY_REASON.INACTIVE, plan: i.policy.class,
    coverage: r.coverage ?? {}, copay_pct: r.copay_pct ?? 0, annual_limit: r.annual_limit ?? null, used: i.used,
    remaining: r.annual_limit == null ? null : r2(Math.max(0, r.annual_limit - i.used)), valid_to: i.policy.valid_to,
  };
}

/** Decides from the payer's rules: uncovered categories and the payer's "dev_deny" codes are denied. */
export const devRail = (name: string): Rail => ({
  name, live: false,
  async eligibility(i) { return devEligibility(i); },
  async submit(c) { return { ok: true, ref: `${name.toUpperCase()}-${c.number}`, errors: [] }; },
  async poll(c) {
    if (c.status === 'approved' || c.status === 'partial') {
      const approved = r2(c.items.reduce((s, it) => s + (it.approved ?? 0), 0)); // pay what was approved
      return { status: 'paid', paid: approved, payment_ref: `PAY-${c.rail_ref}` };
    }
    const r = c.payer.rules as PayerRules & { dev_deny?: string[] };
    const items = c.items.map((it) => {
      const pct = r.coverage?.[it.category] ?? r.coverage?.default ?? 0;
      const code = pct === 0 ? 'NOT_COVERED' : r.dev_deny?.includes(it.code) ? 'MEDICAL_NECESSITY'
        : c.kind === 'claim' && !c.preauth_ref && r.preauth_over != null && it.amount > r.preauth_over ? 'NO_PREAUTH' : null;
      return { id: it.id, approved: code ? 0 : it.claimed, denial_code: code };
    });
    const ok = items.filter((i) => !i.denial_code).length;
    const first = items.find((i) => i.denial_code)?.denial_code ?? null;
    return {
      status: ok === items.length ? 'approved' : ok === 0 ? 'rejected' : 'partial', items,
      denial_code: first, denial_reason: first ? DENY_REASON[first] : null,
    };
  },
});

// ───────────────────────────── Nphies (KSA): FHIR R4 messages

const NPHIES = 'http://nphies.sa';
/** The claim (or pre-authorisation) request bundle, as Nphies takes it on $process-message. */
export function nphiesBundle(c: RailClaim, s: RailSettings) {
  const id = (k: string) => `urn:uuid:${c.id}-${k}`;
  const sar = (v: number) => ({ value: r2(v), currency: 'SAR' });
  return {
    resourceType: 'Bundle', id: c.id, type: 'message', timestamp: new Date().toISOString(),
    meta: { profile: [`${NPHIES}/fhir/ksa/nphies-fs/StructureDefinition/bundle|1.0.0`] },
    entry: [
      { fullUrl: id('header'), resource: {
        resourceType: 'MessageHeader', eventCoding: { system: `${NPHIES}/terminology/CodeSystem/ksa-message-events`, code: c.kind === 'preauth' ? 'priorauth-request' : 'claim-request' },
        destination: [{ endpoint: `${NPHIES}/payer/${c.payer.payer_code}`, receiver: { identifier: { system: `${NPHIES}/license/payer-license`, value: c.payer.payer_code } } }],
        sender: { identifier: { system: `${NPHIES}/license/provider-license`, value: s.license ?? c.provider.license } },
        source: { endpoint: 'https://holool.app' }, focus: [{ reference: id('claim') }] } },
      { fullUrl: id('claim'), resource: {
        resourceType: 'Claim', identifier: [{ system: 'https://holool.app/claim', value: c.number }], status: 'active',
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claim-type', code: 'oral' }] },
        use: c.kind === 'preauth' ? 'preauthorization' : 'claim', created: ymd(c.created_at),
        patient: { reference: id('patient') }, insurer: { identifier: { value: c.payer.payer_code } },
        provider: { identifier: { system: `${NPHIES}/license/provider-license`, value: s.license ?? c.provider.license } },
        priority: { coding: [{ code: 'normal' }] },
        insurance: [{ sequence: 1, focal: true, coverage: { reference: id('coverage') }, ...(c.preauth_ref ? { preAuthRef: [c.preauth_ref] } : {}) }],
        supportingInfo: c.narrative ? [{ sequence: 1, category: { coding: [{ code: 'info' }] }, valueString: c.narrative }] : [],
        item: c.items.map((it, n) => ({
          sequence: n + 1, servicedDate: ymd(it.service_date),
          productOrService: { coding: [{ system: `${NPHIES}/terminology/CodeSystem/oral-health-op`, code: it.code, display: it.description }] },
          ...(it.tooth ? { bodySite: { coding: [{ system: `${NPHIES}/terminology/CodeSystem/fdi-oral-region`, code: it.tooth }] } } : {}),
          quantity: { value: 1 }, unitPrice: sar(it.amount), net: sar(it.amount),
        })),
        total: sar(c.total) } },
      { fullUrl: id('coverage'), resource: {
        resourceType: 'Coverage', status: 'active', identifier: [{ value: c.policy.member_no }], subscriberId: c.policy.member_no,
        beneficiary: { reference: id('patient') }, payor: [{ identifier: { value: c.payer.payer_code } }],
        class: c.policy.class ? [{ type: { coding: [{ code: 'plan' }] }, value: c.policy.class }] : [],
        period: { start: c.policy.valid_from ?? undefined, end: c.policy.valid_to ?? undefined } } },
      { fullUrl: id('patient'), resource: {
        resourceType: 'Patient', identifier: c.patient.national_id ? [{ value: c.patient.national_id }] : [], name: [{ text: c.patient.name }],
        gender: c.patient.sex === 'F' ? 'female' : c.patient.sex === 'M' ? 'male' : 'unknown', birthDate: c.patient.birth_date ?? undefined } },
    ],
  };
}

/** Reads a ClaimResponse: outcome, per-item benefit, and the error or adjudication reason. */
export function readClaimResponse(bundle: any, items: RailClaim['items']): RailDecision {
  const cr = (bundle?.entry ?? []).map((e: any) => e.resource).find((r: any) => r?.resourceType === 'ClaimResponse');
  if (!cr) return { status: 'pending', raw: bundle };
  if (cr.outcome === 'queued' || cr.outcome === 'partial' && !cr.item) return { status: 'pending', raw: bundle };
  const decided = items.map((it, n) => {
    const adj = (cr.item ?? []).find((x: any) => x.itemSequence === n + 1)?.adjudication ?? [];
    const benefit = adj.find((a: any) => a.category?.coding?.[0]?.code === 'benefit')?.amount?.value ?? 0;
    const reason = adj.find((a: any) => a.reason)?.reason?.coding?.[0]?.code ?? null;
    return { id: it.id, approved: r2(Number(benefit)), denial_code: Number(benefit) > 0 ? null : (reason ?? 'DENIED') };
  });
  const err = cr.error?.[0]?.code?.coding?.[0];
  const ok = decided.filter((d) => !d.denial_code).length;
  return {
    status: cr.outcome === 'error' || ok === 0 ? 'rejected' : ok < decided.length ? 'partial' : 'approved', items: decided,
    denial_code: err?.code ?? decided.find((d) => d.denial_code)?.denial_code ?? null, denial_reason: err?.display ?? cr.disposition ?? null, raw: bundle,
  };
}

export function nphiesRail(s: RailSettings): Rail {
  const post = async (body: unknown) => {
    const res = await http(`${s.endpoint}/$process-message`, { method: 'POST', headers: { 'content-type': 'application/fhir+json', authorization: `Bearer ${s.token}` }, body: JSON.stringify(body) });
    return res.json().catch(() => ({}));
  };
  return {
    name: 'nphies', live: true,
    async eligibility(i) {
      const fake = { id: `elig-${Date.now()}`, number: 'ELIG', kind: 'claim' as const, total: 0, claimed: 0, narrative: null, preauth_ref: null, created_at: i.on, items: [],
        patient: i.patient, policy: i.policy, payer: i.payer, provider: i.provider, dentist: null };
      const b = nphiesBundle(fake, s);
      (b.entry[0].resource as any).eventCoding.code = 'eligibility-request';
      const r = await post(b);
      const er = (r?.entry ?? []).map((e: any) => e.resource).find((x: any) => x?.resourceType === 'CoverageEligibilityResponse');
      const local = devEligibility(i);
      return { ...local, eligible: er ? er.outcome === 'complete' && er.insurance?.[0]?.inforce !== false : false, reason: er?.error?.[0]?.code?.coding?.[0]?.display };
    },
    async submit(c) {
      const r = await post(nphiesBundle(c, s));
      const cr = (r?.entry ?? []).map((e: any) => e.resource).find((x: any) => x?.resourceType === 'ClaimResponse');
      const errors = (cr?.error ?? []).map((e: any) => ({ code: e.code?.coding?.[0]?.code ?? 'ERR', message: e.code?.coding?.[0]?.display ?? 'Rejected' }));
      return { ok: !!cr && cr.outcome !== 'error', ref: cr?.identifier?.[0]?.value ?? cr?.id ?? null, errors };
    },
    async poll(c) {
      const b = nphiesBundle(c, s);
      (b.entry[0].resource as any).eventCoding.code = 'status-check';
      return readClaimResponse(await post(b), c.items);
    },
  };
}

// ───────────────────────────── eClaimLink (Dubai) and Shafafiya (Abu Dhabi): Claim.Submission XML

export function claimSubmissionXml(c: RailClaim, s: RailSettings) {
  const d = (x: string | Date) => { const y = ymd(x); return `${y.slice(8, 10)}/${y.slice(5, 7)}/${y.slice(0, 4)} 00:00`; };
  const el = (t: string, v: string | number | null | undefined) => (v == null || v === '' ? '' : `<${t}>${esc(String(v))}</${t}>`);
  const patientShare = r2(c.total - c.claimed);
  return `<?xml version="1.0" encoding="utf-8"?>
<Claim.Submission xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<Header>${el('SenderID', s.sender_id ?? c.provider.license)}${el('ReceiverID', c.payer.payer_code)}${el('TransactionDate', d(c.created_at))}<RecordCount>1</RecordCount><DispositionFlag>${s.endpoint?.includes('test') ? 'TEST' : 'PRODUCTION'}</DispositionFlag></Header>
<Claim>${el('ID', c.number)}${el('MemberID', c.policy.member_no)}${el('PayerID', c.payer.payer_code)}${el('ProviderID', s.sender_id ?? c.provider.license)}${el('EmiratesIDNumber', c.patient.national_id ?? '000-0000-0000000-0')}<Gross>${c.total.toFixed(2)}</Gross><PatientShare>${patientShare.toFixed(2)}</PatientShare><Net>${c.claimed.toFixed(2)}</Net>
<Encounter>${el('FacilityID', s.sender_id ?? c.provider.license)}<Type>1</Type>${el('PatientID', c.patient.id)}${el('Start', d(c.items[0]?.service_date ?? c.created_at))}</Encounter>
${c.items.map((it) => `<Activity>${el('ID', it.id)}${el('Start', d(it.service_date))}<Type>6</Type>${el('Code', it.code)}<Quantity>1</Quantity><Net>${it.claimed.toFixed(2)}</Net>${el('Clinician', c.dentist?.license ?? '')}${el('PriorAuthorizationID', c.preauth_ref)}${it.tooth ? `<Observation><Type>Universal Dental</Type><Code>${esc(it.tooth)}</Code></Observation>` : ''}</Activity>`).join('\n')}
</Claim>
</Claim.Submission>`;
}

/** Remittance.Advice: per activity the payment and the denial code. */
export function readRemittance(xml: string, items: RailClaim['items']): RailDecision {
  const acts = [...xml.matchAll(/<Activity>([\s\S]*?)<\/Activity>/g)].map((m) => m[1]);
  const tag = (s: string, t: string) => s.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? null;
  const decided = items.map((it) => {
    const a = acts.find((x) => tag(x, 'ID') === it.id);
    const paid = Number(tag(a ?? '', 'PaymentAmount') ?? 0);
    return { id: it.id, approved: r2(paid), denial_code: a ? tag(a, 'DenialCode') : 'MISSING' };
  });
  if (!acts.length) return { status: 'pending' };
  const paid = r2(decided.reduce((s, x) => s + x.approved, 0));
  const ok = decided.filter((x) => x.approved > 0).length;
  return {
    status: ok === 0 ? 'rejected' : ok < decided.length ? 'partial' : 'paid', items: decided, paid,
    payment_ref: tag(xml, 'PaymentReference'), denial_code: decided.find((x) => x.denial_code)?.denial_code ?? null,
  };
}

export function dhpoRail(name: 'eclaimlink' | 'shafafiya', s: RailSettings): Rail {
  const base = s.endpoint ?? (name === 'eclaimlink' ? 'https://dhpo.eclaimlink.ae/ValidateTransactions.asmx' : 'https://shafafiya.doh.gov.ae/v3/webservices.asmx');
  const soap = async (action: string, body: string) => {
    const env = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${action} xmlns="https://www.shafafiya.org/v2/"><login>${esc(s.login ?? '')}</login><pwd>${esc(s.password ?? '')}</pwd>${body}</${action}></soap:Body></soap:Envelope>`;
    return (await http(base, { method: 'POST', headers: { 'content-type': 'text/xml; charset=utf-8', soapaction: `"https://www.shafafiya.org/v2/${action}"` }, body: env })).text();
  };
  return {
    name, live: true,
    async eligibility(i) { return devEligibility(i); }, // eligibility is checked on the payer's portal in the UAE; the policy rules stand in
    async submit(c) {
      const xml = claimSubmissionXml(c, s);
      const out = await soap('UploadTransaction', `<fileContent>${Buffer.from(xml).toString('base64')}</fileContent><fileName>${esc(c.number)}.xml</fileName>`);
      const code = Number(out.match(/<UploadTransactionResult>(-?\d+)</)?.[1] ?? -1);
      const err = out.match(/<errorMessage>([^<]*)</)?.[1];
      return { ok: code >= 0, ref: c.number, errors: code >= 0 ? [] : [{ code: String(code), message: err ?? 'Upload refused' }] };
    },
    async poll(c) {
      const list = await soap('GetNewTransactions', '');
      const file = list.match(/FileID="([^"]+)"[^>]*FileName="[^"]*"/g)?.find((x) => x.includes(c.number))?.match(/FileID="([^"]+)"/)?.[1];
      if (!file) return { status: 'pending' };
      const dl = await soap('DownloadTransactionFile', `<fileId>${esc(file)}</fileId>`);
      const b64 = dl.match(/<file>([^<]+)</)?.[1];
      return b64 ? readRemittance(Buffer.from(b64, 'base64').toString('utf8'), c.items) : { status: 'pending' };
    },
  };
}

// ───────────────────────────── choosing

/** The manual rail: nothing is sent; the claim is exported and the payer's answer is entered by hand. */
export const manualRail: Rail = {
  name: 'manual', live: false,
  async eligibility(i) { return devEligibility(i); },
  async submit(c) { return { ok: true, ref: null, errors: [] }; },
  async poll() { return { status: 'pending' }; },
};

let override: Rail | null = null;
export const setRail = (r: Rail | null) => { override = r; };

export function railFor(rail: string, settings: Record<string, RailSettings> = {}): Rail {
  if (override) return override;
  const s = settings[rail];
  if (rail === 'nphies') return s?.endpoint && s.token ? nphiesRail(s) : devRail('nphies');
  if (rail === 'eclaimlink' || rail === 'shafafiya') return s?.login && s.password ? dhpoRail(rail, s) : devRail(rail);
  return manualRail;
}

/** The rails a clinic in each country can use. */
export const RAILS_BY_COUNTRY: Record<string, string[]> = {
  SA: ['nphies', 'manual'], AE: ['eclaimlink', 'shafafiya', 'manual'], EG: ['uhia', 'tpa', 'manual'], OTHER: ['manual'],
};
