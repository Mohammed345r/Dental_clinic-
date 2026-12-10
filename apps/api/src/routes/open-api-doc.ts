/** OpenAPI 3.1 description of the open API (FR-API-01). Served at /v1/open/openapi.json and rendered on /developers. */
import { EVENTS, SCOPES } from '../domain/open-api.js';

const id = { type: 'string', format: 'uuid' };
const page = (item: string) => ({
  type: 'object', properties: { data: { type: 'array', items: { $ref: `#/components/schemas/${item}` } }, has_more: { type: 'boolean' }, next_cursor: { type: ['string', 'null'] } },
});
const paging = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
  { name: 'starting_after', in: 'query', description: 'next_cursor from the previous page', schema: id },
];
const op = (summary: string, scope: string, extra: Record<string, unknown> = {}) => ({ summary, security: [{ oauth2: [scope] }], ...extra });
const ok = (ref: string) => ({ 200: { description: 'OK', content: { 'application/json': { schema: ref.startsWith('#') ? { $ref: ref } : JSON.parse(ref) } } } });

export const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'HOLOOL Dental open API', version: '1.0.0',
    description: 'Read and write clinic data on behalf of a clinic that installed your app. Apps are registered and certified by HOLOOL; '
      + 'the clinic owner chooses the scopes on the consent screen and can remove the app at any time, which ends its tokens. '
      + 'Errors are JSON: {"error": code, "message": text}. Times are ISO 8601 in UTC.',
  },
  servers: [{ url: '/v1/open' }],
  components: {
    securitySchemes: {
      oauth2: {
        type: 'oauth2',
        description: 'Authorization code flow. PKCE (S256) is supported and recommended. Access tokens last 1 hour; refresh tokens 30 days and work once (rotation).',
        flows: { authorizationCode: { authorizationUrl: '/oauth/authorize', tokenUrl: '/v1/oauth/token', refreshUrl: '/v1/oauth/token',
          scopes: Object.fromEntries(SCOPES.map((s) => [s, s])) } },
      },
    },
    schemas: {
      Patient: { type: 'object', properties: { id, record_no: { type: 'string' }, first_name: { type: 'string' }, last_name: { type: 'string' }, mobile: { type: ['string', 'null'] },
        email: { type: ['string', 'null'] }, birth_date: { type: ['string', 'null'], format: 'date' }, sex: { enum: ['M', 'F', null] }, locale: { enum: ['ar', 'en'] }, is_active: { type: 'boolean' }, created_at: { type: 'string', format: 'date-time' } } },
      Appointment: { type: 'object', properties: { id, patient_id: id, branch_id: id, dentist_id: id, dentist_name: { type: 'string' }, chair: { type: 'integer' },
        starts_at: { type: 'string', format: 'date-time' }, ends_at: { type: 'string', format: 'date-time' }, category: { type: 'string' }, procedure_id: { type: ['string', 'null'] },
        status: { enum: ['booked', 'confirmed', 'arrived', 'in_chair', 'completed', 'no_show', 'cancelled'] }, source: { enum: ['clinic', 'online', 'voice', 'app'] }, cancel_reason: { type: ['string', 'null'] } } },
      Invoice: { type: 'object', properties: { id, number: { type: 'string' }, kind: { enum: ['invoice', 'credit_note'] }, patient_id: id, branch_id: id, total: { type: 'number' },
        reason: { type: ['string', 'null'] }, original_invoice_id: { type: ['string', 'null'] }, issued_at: { type: 'string', format: 'date-time' } } },
      WebhookEvent: { type: 'object', description: 'Sent as POST to the app\'s webhook URL. Verify x-holool-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body" with your webhook secret>. Answer 2xx; other answers are retried with backoff for about a day.',
        properties: { id, event: { enum: Object.keys(EVENTS) }, created_at: { type: 'string', format: 'date-time' }, clinic_id: id,
          data: { type: 'object', properties: { object: { type: 'string' }, id: { type: ['string', 'null'] }, patient_id: id, status: { type: 'string' } } } } },
    },
  },
  paths: {
    '/me': { get: { summary: 'The clinic, its branches and the scopes you were granted', security: [{ oauth2: [] }], responses: { 200: { description: 'OK' } } } },
    '/patients': {
      get: op('List patients', 'patients.read', { parameters: [...paging, { name: 'q', in: 'query', schema: { type: 'string' } }, { name: 'mobile', in: 'query', schema: { type: 'string' } },
        { name: 'created_since', in: 'query', schema: { type: 'string', format: 'date-time' } }], responses: ok(JSON.stringify(page('Patient'))) }),
      post: op('Register a patient', 'patients.write', { requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['branch_id', 'first_name', 'last_name'],
        properties: { branch_id: id, first_name: { type: 'string' }, last_name: { type: 'string' }, mobile: { type: 'string' }, birth_date: { type: 'string', format: 'date' }, sex: { enum: ['M', 'F'] }, locale: { enum: ['ar', 'en'] } } } } } },
        responses: { 201: { description: 'Created' }, 409: { description: 'patient_exists' } } }),
    },
    '/patients/{id}': { get: op('A patient', 'patients.read', { parameters: [{ name: 'id', in: 'path', required: true, schema: id }], responses: ok('#/components/schemas/Patient') }) },
    '/patients/{id}/clinical': { get: op('Signed clinical notes and procedures done (no medical history)', 'clinical.read', { parameters: [{ name: 'id', in: 'path', required: true, schema: id }], responses: { 200: { description: 'OK' } } }) },
    '/appointments': { get: op('Appointments in a time range (at most 93 days)', 'appointments.read', { parameters: [...paging,
      { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } }, { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } },
      { name: 'patient_id', in: 'query', schema: id }, { name: 'branch_id', in: 'query', schema: id }], responses: ok(JSON.stringify(page('Appointment'))) }) },
    '/appointments/{id}': { get: op('An appointment', 'appointments.read', { parameters: [{ name: 'id', in: 'path', required: true, schema: id }], responses: ok('#/components/schemas/Appointment') }) },
    '/invoices': { get: op('Invoices and credit notes', 'invoices.read', { parameters: [...paging, { name: 'patient_id', in: 'query', schema: id },
      { name: 'issued_since', in: 'query', schema: { type: 'string', format: 'date-time' } }], responses: ok(JSON.stringify(page('Invoice'))) }) },
    '/invoices/{id}': { get: op('An invoice with its lines', 'invoices.read', { parameters: [{ name: 'id', in: 'path', required: true, schema: id }], responses: ok('#/components/schemas/Invoice') }) },
  },
  webhooks: Object.fromEntries(Object.entries(EVENTS).map(([e, scope]) => [e, { post: { summary: `${e} (needs ${scope})`,
    requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookEvent' } } } }, responses: { 200: { description: 'Received' } } } }])),
};
