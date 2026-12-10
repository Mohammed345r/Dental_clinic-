/**
 * Subscription payments (FR-WEB-04). Each country has its own gateways:
 *   EG → Paymob / Fawry · SA → HyperPay / Moyasar · AE & international → Stripe / Checkout.com
 * Only the development provider is implemented; real adapters plug in behind the same interface.
 */
export interface ChargeRequest { amount: number; currency: string; token?: string; description: string }
export interface ChargeResult { ok: boolean; reference?: string; message?: string }
export interface PaymentProvider { name: string; charge(req: ChargeRequest): Promise<ChargeResult> }

/** Dev provider: token "fail" declines, anything else succeeds. */
const devProvider = (name: string): PaymentProvider => ({
  name,
  async charge(req) {
    if (req.token === 'fail') return { ok: false, message: 'Card declined' };
    return { ok: true, reference: `${name}-${Date.now()}` };
  },
});

const PROVIDERS: Record<string, PaymentProvider> = {
  EG: devProvider('paymob'),
  SA: devProvider('moyasar'),
  AE: devProvider('stripe'),
  OTHER: devProvider('stripe'),
};

export const paymentProviderFor = (country: string): PaymentProvider => PROVIDERS[country] ?? PROVIDERS.OTHER;
