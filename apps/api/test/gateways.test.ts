import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import { client, makeApp, signupClinic, uniq } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';
import { config } from '../src/config.js';
import { devProvider, processOutbox } from '../src/services/outbox.js';
import { gatewayProvider, metaSignatureOk, parseWhatsappWebhook, setHttp, smsRoute } from '../src/services/messaging.js';
import { minor, moyasar, paymob, setPaymentHttp, stripe } from '../src/services/payments.js';

let app: FastifyInstance;
beforeAll(async () => { app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

/** Records each request and answers from a script keyed by URL. */
function fakeNet(answer: (url: string, body: string) => unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fn = async (url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return new Response(JSON.stringify(answer(url, body)), { status, headers: { 'x-message-id': 'sg-1' } });
  };
  return { fn, calls };
}

describe('message gateways', () => {
  const keys: Record<string, string> = {
    WHATSAPP_TOKEN: 'wa-token', WHATSAPP_PHONE_ID: '1234', INFOBIP_BASE_URL: 'https://xyz.api.infobip.com', INFOBIP_API_KEY: 'ib-key',
    UNIFONIC_APP_SID: 'uf-sid', SMS_SENDER: 'Ebtisama', SENDGRID_API_KEY: 'sg-key', MAIL_FROM: 'clinic@holool.app',
  };
  it('sends each channel through its gateway, Gulf SMS through Unifonic', async () => {
    const net = fakeNet((url) => url.includes('graph.facebook.com') ? { messages: [{ id: 'wamid.1' }] }
      : url.includes('infobip') ? { messages: [{ messageId: 'ib-1' }] } : url.includes('unifonic') ? { success: true, data: { MessageID: 77 } } : {});
    setHttp(net.fn);
    const gw = gatewayProvider(devProvider, (k) => keys[k]);
    expect(await gw.send({ channel: 'whatsapp', to: '+201001112222', text: 'أهلًا' })).toEqual({ ref: 'wamid.1' });
    expect(await gw.send({ channel: 'sms', to: '+201001112222', text: 'code 123456' })).toEqual({ ref: 'ib-1' });
    expect(await gw.send({ channel: 'sms', to: '+966501112222', text: 'code 123456' })).toEqual({ ref: '77' });
    expect(await gw.send({ channel: 'email', to: 'a@b.test', text: 'Reset\nlink' })).toEqual({ ref: 'sg-1' });

    expect(net.calls[0].url).toBe('https://graph.facebook.com/v21.0/1234/messages');
    expect(net.calls[0].headers.authorization).toBe('Bearer wa-token');
    expect(JSON.parse(net.calls[0].body)).toMatchObject({ to: '201001112222', type: 'text', text: { body: 'أهلًا' } });
    expect(net.calls[1].headers.authorization).toBe('App ib-key');
    expect(JSON.parse(net.calls[1].body).messages[0]).toMatchObject({ from: 'Ebtisama', destinations: [{ to: '201001112222' }] });
    expect(net.calls[2].body).toContain('AppSid=uf-sid');
    expect(JSON.parse(net.calls[3].body)).toMatchObject({ subject: 'Reset', from: { email: 'clinic@holool.app' } });
    expect(smsRoute('+971501112222')).toBe('unifonic');

    // A channel without keys falls back to the development provider.
    const partial = gatewayProvider(devProvider, (k) => (k.startsWith('WHATSAPP') ? keys[k] : undefined));
    const before = devProvider.sent.length;
    await partial.send({ channel: 'sms', to: '+201001112222', text: 'x' });
    expect(devProvider.sent.length).toBe(before + 1);
  });

  it('uses an approved template for WhatsApp when one is set, and reports gateway errors', async () => {
    const net = fakeNet(() => ({ messages: [{ id: 'wamid.2' }] }));
    setHttp(net.fn);
    const gw = gatewayProvider(devProvider, (k) => ({ ...keys, WHATSAPP_TEMPLATE: 'holool_notice' })[k]);
    await gw.send({ channel: 'whatsapp', to: '+201001112222', text: 'موعدك بكرة' });
    expect(JSON.parse(net.calls[0].body).template).toMatchObject({ name: 'holool_notice_ar', language: { code: 'ar' }, components: [{ parameters: [{ text: 'موعدك بكرة' }] }] });
    setHttp(fakeNet(() => ({ error: { message: 'Recipient not on WhatsApp' } }), 400).fn);
    await expect(gw.send({ channel: 'whatsapp', to: '+201001112222', text: 'x' })).rejects.toThrow(/WhatsApp 400/);
  });

  it('takes patient replies and delivery receipts from the signed WhatsApp webhook', async () => {
    config.whatsappAppSecret = 'app-secret'; config.whatsappVerifyToken = 'verify-me';
    const pub = client(app);
    expect((await app.inject({ method: 'GET', url: '/v1/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42' })).body).toBe('42');
    expect((await app.inject({ method: 'GET', url: '/v1/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42' })).statusCode).toBe(403);

    // A sent visit confirmation to reply to.
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const me = (await owner.get('/v1/clinic/me')).body;
    // A number of its own: visits left by earlier runs would otherwise claim the reply.
    const mobile = `+2010${uniq().padStart(8, '0').slice(-8)}`;
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Hoda', last_name: 'Samy', mobile })).body;
    await owner.put(`/v1/clinic/users/${me.user.id}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: {} });
    const proc = (await owner.get('/v1/clinic/procedures')).body[0];
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const appt = await owner.post('/v1/clinic/schedule/appointments', { patient_id: p.id, dentist_id: me.user.id, chair: 1, starts_at: `${day}T10:00:00+02:00`, procedure_id: proc.id, minutes: 30 });
    expect(appt.status).toBe(201);
    // Another test file's worker may hold the row for a moment (SKIP LOCKED): wait until it is sent.
    let ref: string | null = null;
    for (let i = 0; i < 50 && !ref; i++) {
      await processOutbox();
      ref = (await withPlatform((db) => db.query(`SELECT provider_ref FROM outbox WHERE appointment_id = $1 AND template = 'appt_confirmation' AND status = 'sent'`, [appt.body.id]))).rows[0]?.provider_ref ?? null;
      if (!ref) await new Promise((r) => setTimeout(r, 50));
    }

    const event = { entry: [{ changes: [{ value: {
      messages: [{ from: mobile.slice(1), type: 'text', text: { body: '1' } }],
      statuses: [{ id: ref, status: 'read' }],
    } }] }] };
    const raw = JSON.stringify(event);
    const sig = `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;
    const bad = await app.inject({ method: 'POST', url: '/v1/hooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } });
    expect(bad.statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/v1/hooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
    expect(res.json()).toEqual({ ok: true, replies: 1, statuses: 1 });
    const visit = (await owner.get(`/v1/clinic/schedule/appointments?from=${day}T00:00:00Z&to=${day}T23:59:59Z`)).body.find((a: any) => a.id === appt.body.id);
    expect(visit.status).toBe('confirmed');
    const row = (await withPlatform((db) => db.query('SELECT delivery, delivered_at FROM outbox WHERE provider_ref = $1', [ref]))).rows[0];
    expect(row.delivery).toBe('read');
    expect(pub).toBeTruthy();
    expect(metaSignatureOk(Buffer.from(raw), sig, 'other-secret')).toBe(false);
    expect(parseWhatsappWebhook({}).texts).toEqual([]);
  });
});

describe('payment gateways', () => {
  it('Stripe: charges the card token in cents, or hands back the 3-D Secure page', async () => {
    const net = fakeNet((_u, body) => body.includes('pm_ok') ? { id: 'pi_1', status: 'succeeded' }
      : { id: 'pi_2', status: 'requires_action', next_action: { redirect_to_url: { url: 'https://hooks.stripe.com/3ds' } } });
    setPaymentHttp(net.fn);
    const s = stripe('sk_test');
    expect(await s.charge({ amount: 499.5, currency: 'AED', token: 'pm_ok', description: 'Pro', reference: 'r1' })).toEqual({ ok: true, reference: 'pi_1' });
    expect(net.calls[0].body).toContain('amount=49950');
    expect(net.calls[0].body).toContain('currency=aed');
    expect(net.calls[0].headers['idempotency-key']).toBe('r1');
    expect(await s.charge({ amount: 10, currency: 'AED', token: 'pm_3ds', description: 'Pro' })).toMatchObject({ ok: false, action_url: 'https://hooks.stripe.com/3ds' });
    expect(await s.charge({ amount: 10, currency: 'AED', description: 'Pro' })).toMatchObject({ ok: false });
  });

  it('Moyasar: halalas and basic auth; a declined card says why', async () => {
    const net = fakeNet((_u, body) => JSON.parse(body).source.token === 'tok_ok' ? { id: 'mp_1', status: 'paid' } : { id: 'mp_2', status: 'failed', source: { message: 'INSUFFICIENT_FUNDS' } });
    setPaymentHttp(net.fn);
    const m = moyasar('sk_m');
    expect(await m.charge({ amount: 299, currency: 'SAR', token: 'tok_ok', description: 'Pro' })).toEqual({ ok: true, reference: 'mp_1' });
    expect(JSON.parse(net.calls[0].body).amount).toBe(29900);
    expect(net.calls[0].headers.authorization).toBe(`Basic ${Buffer.from('sk_m:').toString('base64')}`);
    expect(await m.charge({ amount: 299, currency: 'SAR', token: 'tok_no', description: 'Pro' })).toEqual({ ok: false, reference: 'mp_2', message: 'INSUFFICIENT_FUNDS' });
  });

  it('Paymob: signs in, registers the order, gets a payment key and pays with the saved card token', async () => {
    const net = fakeNet((url) => url.endsWith('/auth/tokens') ? { token: 'auth' } : url.endsWith('/ecommerce/orders') ? { id: 900 }
      : url.endsWith('/payment_keys') ? { token: 'pk' } : { success: true, id: 555 });
    setPaymentHttp(net.fn);
    const r = await paymob({ apiKey: 'k', integrationId: 42 }).charge({ amount: 1500, currency: 'EGP', token: 'card-tok', description: 'Pro (monthly)', customer: { name: 'Sara Mahmoud', email: 's@x.test', mobile: '+201001234567' } });
    expect(r).toEqual({ ok: true, reference: '555' });
    expect(net.calls.map((c) => c.url.split('/api')[1])).toEqual(['/auth/tokens', '/ecommerce/orders', '/acceptance/payment_keys', '/acceptance/payments/pay']);
    expect(JSON.parse(net.calls[1].body).amount_cents).toBe(150000);
    expect(JSON.parse(net.calls[2].body)).toMatchObject({ integration_id: 42, billing_data: { first_name: 'Sara', last_name: 'Mahmoud' } });
    expect(JSON.parse(net.calls[3].body)).toEqual({ source: { identifier: 'card-tok', subtype: 'TOKEN' }, payment_token: 'pk' });
    expect(minor(0.1 + 0.2)).toBe(30);
  });

  it('paid sign-up asks for 3-D Secure when the bank does', async () => {
    const res = await client(app).post('/v1/public/signup', {
      package: 'basic', mode: 'paid', currency: 'EGP', cycle: 'monthly', clinicName: 'Card Clinic', country: 'EG', ownerName: 'Card Owner',
      mobile: '+201055500011', email: 'card-owner@test.local', password: 'owner-pass-123', branches: 1, locale: 'en', paymentToken: '3ds',
    });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ error: 'payment_action_required', details: { action_url: 'https://example.test/3ds' } });
  });
});
