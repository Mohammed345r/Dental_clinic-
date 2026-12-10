/** Open API (PLT-API, FR-API-01/02): scopes an app can ask for, and the events it can subscribe to. */
export const SCOPES = ['patients.read', 'patients.write', 'appointments.read', 'invoices.read', 'clinical.read'] as const;
export type Scope = (typeof SCOPES)[number];

/** Webhook events and the scope an installation needs to receive each. */
export const EVENTS: Record<string, Scope> = {
  'patient.created': 'patients.read',
  'patient.updated': 'patients.read',
  'appointment.created': 'appointments.read',
  'appointment.updated': 'appointments.read',
  'appointment.status_changed': 'appointments.read',
  'invoice.issued': 'invoices.read',
  'invoice.credited': 'invoices.read',
  'payment.received': 'invoices.read',
  'clinical.note_signed': 'clinical.read',
  'clinical.procedure_completed': 'clinical.read',
  'clinical.plan_accepted': 'clinical.read',
  'clinical.prescription_signed': 'clinical.read',
};

/** Audit actions that are also webhook events: every change is audited, so events come from one place. */
export function eventForAction(action: string): string | null {
  const map: Record<string, string> = {
    'patient.create': 'patient.created', 'patient.update': 'patient.updated',
    'appointment.book': 'appointment.created', 'appointment.book_app': 'appointment.created', 'appointment.book_online': 'appointment.created',
    'appointment.book_waitlist': 'appointment.created', 'appointment.move': 'appointment.updated',
    'invoice.issue': 'invoice.issued', 'invoice.credit_note': 'invoice.credited', 'payment.receive': 'payment.received', 'payment_link.paid': 'payment.received',
    'note.sign': 'clinical.note_signed', 'scribe.sign': 'clinical.note_signed', 'procedure.complete': 'clinical.procedure_completed',
    'plan.accept': 'clinical.plan_accepted', 'rx.sign': 'clinical.prescription_signed',
  };
  if (map[action]) return map[action];
  if (/^appointment\.(confirmed|arrived|in_chair|completed|no_show|cancelled)$/.test(action)) return 'appointment.status_changed';
  return null;
}

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86_400;
export const CODE_TTL_S = 600;
