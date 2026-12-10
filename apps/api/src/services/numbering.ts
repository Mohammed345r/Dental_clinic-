import type { Db } from '../db/pool.js';

const PREFIX: Record<string, string> = { invoice: 'INV', credit_note: 'CRN', receipt: 'RCT', claim: 'CLM', preauth: 'PA', lab: 'LAB', ortho: 'ORT', po: 'PO' };

/** Next gap-free number for a document kind; the row lock serialises concurrent issuers. */
export async function nextNumber(db: Db, tenantId: string, kind: keyof typeof PREFIX): Promise<string> {
  const n = (await db.query(
    `INSERT INTO doc_sequences (tenant_id, kind, last) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET last = doc_sequences.last + 1 RETURNING last`, [tenantId, kind])).rows[0].last;
  return `${PREFIX[kind]}-${String(n).padStart(6, '0')}`;
}
