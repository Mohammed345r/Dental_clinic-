/**
 * The patient's record as plain text, for the AI drafts (scribe note FR-SCR-02, referral letter FR-REFL-01).
 * Only what the dentist would put in a letter: no contact details or identifiers beyond name and age.
 */
import type { Db } from '../db/pool.js';

const age = (d: Date | null) => (d ? Math.floor((Date.now() - new Date(d).getTime()) / (365.25 * 86_400_000)) : null);
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

export async function patientContext(db: Db, patientId: string) {
  const p = (await db.query('SELECT first_name, last_name, birth_date, sex FROM patients WHERE id = $1', [patientId])).rows[0];
  const lines: string[] = [];
  const a = age(p.birth_date);
  lines.push(`Patient: ${p.first_name} ${p.last_name}${a !== null ? `, ${a} years` : ''}${p.sex ? `, ${p.sex === 'M' ? 'male' : 'female'}` : ''}.`);

  const med = (await db.query(
    `SELECT kind, label, detail, severity, source FROM medical_items WHERE patient_id = $1 AND is_active AND kind <> 'note' ORDER BY kind, severity DESC NULLS LAST`,
    [patientId])).rows;
  const HEAD: Record<string, string> = { allergy: 'Allergies', condition: 'Conditions', medication: 'Medications', surgery: 'Surgeries', lab: 'Lab results' };
  for (const kind of Object.keys(HEAD)) {
    const items = med.filter((m) => m.kind === kind);
    if (items.length) lines.push(`${HEAD[kind]}: ${items.map((m) => `${m.label}${m.detail ? ` (${m.detail})` : ''}${m.source === 'patient' ? ' [patient-reported]' : ''}`).join('; ')}.`);
  }

  const chart = (await db.query(
    `SELECT tooth, condition, state, surfaces FROM chart_entries WHERE patient_id = $1 AND superseded_at IS NULL ORDER BY tooth, state`, [patientId])).rows;
  const fmt = (r: { tooth: string; condition: string; surfaces: string[] }) => `${r.tooth} ${r.condition.replace('_', ' ')}${r.surfaces.length ? ` ${r.surfaces.join('')}` : ''}`;
  const existing = chart.filter((r) => r.state !== 'planned');
  const planned = chart.filter((r) => r.state === 'planned');
  if (existing.length) lines.push(`Chart (FDI): ${existing.map(fmt).join(', ')}.`);
  if (planned.length) lines.push(`Planned treatment: ${planned.map(fmt).join(', ')}.`);

  const findings = (await db.query(
    `SELECT f.kind, f.tooth, f.note, i.kind AS image_kind, i.taken_at FROM image_findings f JOIN images i ON i.id = f.image_id
      WHERE f.patient_id = $1 AND f.status = 'accepted' AND i.deleted_at IS NULL ORDER BY i.taken_at DESC LIMIT 20`, [patientId])).rows;
  if (findings.length) lines.push(`Radiographic findings (accepted by the dentist): ${findings.map((f) => `${f.tooth ?? '?'} ${f.kind.replace('_', ' ')} on ${f.image_kind} ${day(f.taken_at)}${f.note ? ` — ${f.note}` : ''}`).join('; ')}.`);

  const perio = (await db.query(`SELECT summary, finalized_at FROM perio_exams WHERE patient_id = $1 AND status = 'final' ORDER BY finalized_at DESC LIMIT 1`, [patientId])).rows[0];
  if (perio?.summary?.sites) {
    const s = perio.summary;
    lines.push(`Last perio exam ${day(perio.finalized_at)}: mean pocket ${s.mean_pd} mm, bleeding ${s.bop_pct}%, ${s.sites_pd4} sites ≥4 mm, ${s.sites_pd6} sites ≥6 mm.`);
  }

  const visits = (await db.query(
    `SELECT lower(a.during) AS at, a.category, pr.name_en FROM appointments a LEFT JOIN procedures pr ON pr.id = a.procedure_id
      WHERE a.patient_id = $1 AND a.status = 'completed' ORDER BY lower(a.during) DESC LIMIT 6`, [patientId])).rows;
  if (visits.length) lines.push(`Recent visits: ${visits.map((v) => `${day(v.at)} ${v.name_en ?? v.category}`).join('; ')}.`);

  const notes = (await db.query(`SELECT body, signed_at FROM clinical_notes WHERE patient_id = $1 ORDER BY signed_at DESC LIMIT 3`, [patientId])).rows;
  for (const n of notes) {
    const b = n.body as { complaint?: string; findings?: string; plan?: string };
    const text = [b.complaint, b.findings, b.plan].filter(Boolean).join(' / ');
    if (text) lines.push(`Note ${day(n.signed_at)}: ${text.slice(0, 400)}`);
  }

  const rx = (await db.query(
    `SELECT d.name_en, i.dose, i.frequency, r.signed_at FROM prescriptions r JOIN prescription_items i ON i.prescription_id = r.id JOIN drugs d ON d.id = i.drug_id
      WHERE r.patient_id = $1 AND r.status = 'signed' AND r.signed_at > now() - interval '90 days' ORDER BY r.signed_at DESC LIMIT 8`, [patientId])).rows;
  if (rx.length) lines.push(`Prescribed in the last 90 days: ${rx.map((r) => `${r.name_en} ${r.dose} ${r.frequency} (${day(r.signed_at)})`).join('; ')}.`);

  return lines.join('\n');
}
