/**
 * Subscription payments (FR-WEB-04). Each country has its own gateway:
 *   EG → Paymob · SA → Moyasar · AE & international → Stripe.
 * The card is tokenised in the browser by the gateway's own form (card numbers never reach us),
 * then charged here. A gateway that needs 3-D Secure answers with a page for the customer.
 * Each adapter is used only when its keys are set; otherwise the development provider answers.
 */
export interface ChargeRequest { amount: number; currency: string; token?: string; description: string; reference?: string; returnUrl?: string;
  customer?: { name: string; email?: string; mobile?: string } }
export interface ChargeResult { ok: boolean; reference?: string; message?: string; action_url?: string }
export interface PaymentProvider { name: string; live: boolean; charge(req: ChargeRequest): Promise<ChargeResult> }

type Http = (url: string, init: RequestInit) => Promise<Response>;
let http: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
export const setPaymentHttp = (h: Http) => { http = h; };

/** All three gateways take amounts in the currency's minor unit (piasters, halalas, fils, cents). */
export const minor = (amount: number) => Math.round(amount * 100);

async function json(res: Response) { const t = await res.text(); try { return JSON.parse(t); } catch { return { raw: t }; } }

/** Dev provider: token "fail" declines, "3ds" asks for a confirmation page, anything else succeeds. */
const devProvider = (name: string): PaymentProvider => ({
  name, live: false,
  async charge(req) {
    if (req.token === 'fail') return { ok: false, message: 'Card declined' };
    if (req.token === '3ds') return { ok: false, message: 'action_required', action_url: 'https://example.test/3ds' };
    return { ok: true, reference: `${name}-${Date.now()}` };
  },
});

export function stripe(secretKey: string): PaymentProvider {
  return {
    name: 'stripe', live: true,
    async charge(req) {
      if (!req.token) return { ok: false, message: 'Card token missing' };
      const form = new URLSearchParams({
        amount: String(minor(req.amount)), currency: req.currency.toLowerCase(), payment_method: req.token, confirm: 'true',
        description: req.description, 'automatic_payment_methods[enabled]': 'true',
        ...(req.returnUrl ? { return_url: req.returnUrl } : { 'automatic_payment_methods[allow_redirects]': 'never' }),
        ...(req.reference ? { 'metadata[reference]': req.reference } : {}),
      });
      const r = await json(await http('https://api.stripe.com/v1/payment_intents', {
        method: 'POST', headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded', ...(req.reference ? { 'idempotency-key': req.reference } : {}) }, body: form.toString(),
      }));
      if (r.error) return { ok: false, message: r.error.message ?? 'Payment failed' };
      if (r.status === 'succeeded') return { ok: true, reference: r.id };
      if (r.status === 'requires_action') return { ok: false, reference: r.id, message: 'action_required', action_url: r.next_action?.redirect_to_url?.url };
      return { ok: false, reference: r.id, message: r.last_payment_error?.message ?? `Payment ${r.status}` };
    },
  };
}

export function moyasar(secretKey: string): PaymentProvider {
  return {
    name: 'moyasar', live: true,
    async charge(req) {
      if (!req.token) return { ok: false, message: 'Card token missing' };
      const r = await json(await http('https://api.moyasar.com/v1/payments', {
        method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: minor(req.amount), currency: req.currency, description: req.description,
          callback_url: req.returnUrl ?? 'https://holool.app/payments/return', source: { type: 'token', token: req.token },
          metadata: req.reference ? { reference: req.reference } : undefined }),
      }));
      if (r.type && r.message && !r.status) return { ok: false, message: r.message };
      if (r.status === 'paid') return { ok: true, reference: r.id };
      if (r.status === 'initiated' && r.source?.transaction_url) return { ok: false, reference: r.id, message: 'action_required', action_url: r.source.transaction_url };
      return { ok: false, reference: r.id, message: r.source?.message ?? `Payment ${r.status ?? 'failed'}` };
    },
  };
}

/** Paymob Accept: sign in, register the order, get a payment key, then pay with the saved card token. */
export function paymob(cfg: { apiKey: string; integrationId: number; base?: string }): PaymentProvider {
  const base = cfg.base ?? 'https://accept.paymob.com/api';
  const post = async (path: string, body: unknown) => json(await http(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return {
    name: 'paymob', live: true,
    async charge(req) {
      if (!req.token) return { ok: false, message: 'Card token missing' };
      const auth = await post('/auth/tokens', { api_key: cfg.apiKey });
      if (!auth.token) return { ok: false, message: 'Paymob sign-in failed' };
      const cents = minor(req.amount);
      const order = await post('/ecommerce/orders', { auth_token: auth.token, delivery_needed: false, amount_cents: cents, currency: req.currency,
        merchant_order_id: req.reference, items: [{ name: req.description.slice(0, 50), amount_cents: cents, quantity: 1 }] });
      if (!order.id) return { ok: false, message: order.message ?? 'Paymob order failed' };
      const [first, ...rest] = (req.customer?.name ?? 'Clinic Owner').split(' ');
      const key = await post('/acceptance/payment_keys', { auth_token: auth.token, amount_cents: cents, expiration: 900, order_id: order.id, currency: req.currency,
        integration_id: cfg.integrationId, billing_data: { first_name: first || 'NA', last_name: rest.join(' ') || 'NA', email: req.customer?.email ?? 'NA',
          phone_number: req.customer?.mobile ?? 'NA', apartment: 'NA', floor: 'NA', street: 'NA', building: 'NA', city: 'NA', country: 'EG', state: 'NA', postal_code: 'NA', shipping_method: 'NA' } });
      if (!key.token) return { ok: false, message: 'Paymob payment key failed' };
      const pay = await post('/acceptance/payments/pay', { source: { identifier: req.token, subtype: 'TOKEN' }, payment_token: key.token });
      if (pay.success === true || pay.success === 'true') return { ok: true, reference: String(pay.id ?? order.id) };
      if (pay.redirection_url || pay.redirect_url) return { ok: false, reference: String(pay.id ?? order.id), message: 'action_required', action_url: pay.redirection_url ?? pay.redirect_url };
      return { ok: false, reference: String(pay.id ?? order.id), message: pay['data.message'] ?? pay.data?.message ?? 'Payment declined' };
    },
  };
}

const e = (k: string) => process.env[k] || undefined;
function providers(): Record<string, PaymentProvider> {
  const intl = e('STRIPE_SECRET_KEY') ? stripe(e('STRIPE_SECRET_KEY')!) : devProvider('stripe');
  return {
    EG: e('PAYMOB_API_KEY') && e('PAYMOB_CARD_INTEGRATION_ID')
      ? paymob({ apiKey: e('PAYMOB_API_KEY')!, integrationId: Number(e('PAYMOB_CARD_INTEGRATION_ID')) }) : devProvider('paymob'),
    SA: e('MOYASAR_SECRET_KEY') ? moyasar(e('MOYASAR_SECRET_KEY')!) : devProvider('moyasar'),
    AE: intl,
    OTHER: intl,
  };
}

export const paymentProviderFor = (country: string): PaymentProvider => { const p = providers(); return p[country] ?? p.OTHER; };
