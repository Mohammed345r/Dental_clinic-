/** Verification codes and fingerprints for signed prescriptions and consents (FR-RX-06, FR-RX-08). */
import { createHash, randomBytes } from 'node:crypto';

// Crockford-style alphabet: no I, L, O or U, so a code read over the phone is typed right.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 10 characters (50 bits), shown as XXXXX-XXXXX. */
export function newVerifyCode() {
  const bytes = randomBytes(10);
  let s = '';
  for (const b of bytes) s += ALPHABET[b & 31];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** Accepts the code as typed: any case, with or without the dash, O for 0 and I/L for 1. */
export function normalizeCode(raw: string) {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === 10 ? `${s.slice(0, 5)}-${s.slice(5)}` : null;
}

export const fingerprint = (doc: unknown) => createHash('sha256').update(JSON.stringify(doc)).digest('hex');

export function rxFingerprint(rx: { id: string; patient_id: string; dentist_id: string; signed_at: Date | string },
  items: { drug_id: string; dose: string; frequency: string; duration_days: number; instructions: string | null }[]) {
  return fingerprint({
    id: rx.id, patient: rx.patient_id, dentist: rx.dentist_id, signed_at: new Date(rx.signed_at).toISOString(),
    items: items.map((i) => [i.drug_id, i.dose, i.frequency, i.duration_days, i.instructions ?? '']).sort(),
  });
}

export function consentFingerprint(c: { id: string; patient_id: string; body: string; signer_name: string; signed_at: Date | string; signature: string }) {
  return fingerprint({
    id: c.id, patient: c.patient_id, body: c.body, signer: c.signer_name, signed_at: new Date(c.signed_at).toISOString(),
    signature: createHash('sha256').update(c.signature).digest('hex'),
  });
}

/** "Mona A." — enough for a pharmacist to match the person in front of them, nothing more. */
export const maskedName = (first: string, last: string) => `${first} ${last ? `${[...last][0]}.` : ''}`.trim();
