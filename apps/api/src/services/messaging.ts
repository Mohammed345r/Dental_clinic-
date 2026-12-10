/**
 * Real message gateways (ENG-REM): WhatsApp Cloud API, SMS by country (Infobip for Egypt and
 * the rest of the world, Unifonic for Saudi Arabia and the UAE) and e-mail (SendGrid).
 * Each one is used only when its keys are set; otherwise the development provider prints.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Channel, Provider } from './outbox.js';

type Http = (url: string, init: RequestInit) => Promise<Response>;
let http: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
/** Tests swap the network for a stub. */
export const setHttp = (h: Http) => { http = h; };

const env = (k: string) => process.env[k] || undefined;
const digits = (to: string) => to.replace(/[^0-9]/g, '');

async function ok(res: Response, what: string) {
  const text = await res.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${what} ${res.status}: ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`);
  return body;
}

/**
 * WhatsApp Cloud API. Inside the 24-hour window after the patient wrote, a plain text is allowed;
 * a message the clinic starts (reminders) must use an approved template. Set WHATSAPP_TEMPLATE to a
 * template whose body is "{{1}}" (one per language: <name>_ar / <name>_en) and the text goes in as its parameter.
 */
export function whatsappCloud(cfg: { token: string; phoneId: string; template?: string; version?: string }) {
  const url = `https://graph.facebook.com/${cfg.version ?? 'v21.0'}/${cfg.phoneId}/messages`;
  return async (to: string, text: string) => {
    const arabic = /[؀-ۿ]/.test(text);
    const body = cfg.template
      ? { messaging_product: 'whatsapp', to: digits(to), type: 'template',
          template: { name: `${cfg.template}_${arabic ? 'ar' : 'en'}`, language: { code: arabic ? 'ar' : 'en' },
            components: [{ type: 'body', parameters: [{ type: 'text', text }] }] } }
      : { messaging_product: 'whatsapp', to: digits(to), type: 'text', text: { body: text, preview_url: true } };
    const r = await ok(await http(url, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), 'WhatsApp');
    return { ref: r.messages?.[0]?.id as string };
  };
}

/** Messenger and Instagram (Send API through the clinic's page token), inside the 24-hour reply window. */
export function metaSend(version = 'v21.0') {
  return async (to: string, text: string, token: string) => {
    const r = await ok(await http(`https://graph.facebook.com/${version}/me/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ recipient: { id: to }, messaging_type: 'RESPONSE', message: { text } }),
    }), 'Meta');
    return { ref: String(r.message_id ?? '') };
  };
}

export function infobipSms(cfg: { baseUrl: string; apiKey: string; sender: string }) {
  return async (to: string, text: string) => {
    const r = await ok(await http(`${cfg.baseUrl.replace(/\/$/, '')}/sms/2/text/advanced`, {
      method: 'POST', headers: { authorization: `App ${cfg.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ messages: [{ destinations: [{ to: digits(to) }], from: cfg.sender, text }] }),
    }), 'Infobip');
    return { ref: r.messages?.[0]?.messageId as string };
  };
}

export function unifonicSms(cfg: { appSid: string; sender: string }) {
  return async (to: string, text: string) => {
    const form = new URLSearchParams({ AppSid: cfg.appSid, SenderID: cfg.sender, Recipient: digits(to), Body: text, responseType: 'JSON' });
    const r = await ok(await http('https://el.cloud.unifonic.com/rest/SMS/messages', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
    }), 'Unifonic');
    if (r.success === false || r.success === 'false') throw new Error(`Unifonic: ${r.message ?? 'rejected'}`);
    return { ref: String(r.data?.MessageID ?? '') };
  };
}

export function sendgridEmail(cfg: { apiKey: string; from: string }) {
  return async (to: string, text: string) => {
    const subject = text.split('\n')[0].slice(0, 120);
    const res = await http('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: cfg.from, name: 'HOLOOL Dental' }, subject, content: [{ type: 'text/plain', value: text }] }),
    });
    if (!res.ok) await ok(res, 'SendGrid');
    return { ref: res.headers.get('x-message-id') ?? '' };
  };
}

/** Gulf numbers go through Unifonic when it is set up; everything else through Infobip. */
export const smsRoute = (to: string) => (/^\+?(966|971)/.test(to) ? 'unifonic' : 'infobip');

/** Picks the gateway for each message; any channel without keys falls back to `fallback`. */
export function gatewayProvider(fallback: Provider, e: (k: string) => string | undefined = env): Provider {
  const wa = e('WHATSAPP_TOKEN') && e('WHATSAPP_PHONE_ID')
    ? whatsappCloud({ token: e('WHATSAPP_TOKEN')!, phoneId: e('WHATSAPP_PHONE_ID')!, template: e('WHATSAPP_TEMPLATE') }) : null;
  const ib = e('INFOBIP_BASE_URL') && e('INFOBIP_API_KEY')
    ? infobipSms({ baseUrl: e('INFOBIP_BASE_URL')!, apiKey: e('INFOBIP_API_KEY')!, sender: e('SMS_SENDER') ?? 'HOLOOL' }) : null;
  const uf = e('UNIFONIC_APP_SID') ? unifonicSms({ appSid: e('UNIFONIC_APP_SID')!, sender: e('SMS_SENDER') ?? 'HOLOOL' }) : null;
  const mail = e('SENDGRID_API_KEY') ? sendgridEmail({ apiKey: e('SENDGRID_API_KEY')!, from: e('MAIL_FROM') ?? 'no-reply@holool.app' }) : null;
  const pick = (channel: Channel, to: string) => {
    if (channel === 'whatsapp') return wa;
    if (channel === 'sms') return smsRoute(to) === 'unifonic' ? uf ?? ib : ib;
    if (channel === 'email') return mail;
    return null;
  };
  const meta = metaSend();
  return {
    async send(m) {
      if ((m.channel === 'messenger' || m.channel === 'instagram') && m.auth?.token) return meta(m.to, m.text, m.auth.token);
      const g = pick(m.channel, m.to);
      return g ? g(m.to, m.text) : fallback.send(m);
    },
  };
}

export const gatewaysConfigured = (e: (k: string) => string | undefined = env) => ({
  whatsapp: Boolean(e('WHATSAPP_TOKEN') && e('WHATSAPP_PHONE_ID')),
  sms: Boolean(e('INFOBIP_API_KEY') || e('UNIFONIC_APP_SID')),
  email: Boolean(e('SENDGRID_API_KEY')),
});

/** Meta signs each webhook with the app secret: X-Hub-Signature-256: sha256=<hex of HMAC over the raw body>. */
export function metaSignatureOk(raw: Buffer, header: string | undefined, appSecret: string) {
  if (!header?.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', appSecret).update(raw).digest('hex'));
  const got = Buffer.from(header.slice(7));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** What a WhatsApp webhook carries that we use: patient replies and delivery receipts. */
export function parseWhatsappWebhook(body: any) {
  const texts: { from: string; text: string }[] = [];
  const statuses: { ref: string; status: string; error?: string }[] = [];
  for (const entry of body?.entry ?? []) for (const ch of entry.changes ?? []) {
    const v = ch.value ?? {};
    for (const m of v.messages ?? []) {
      const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      if (m.from && text) texts.push({ from: `+${m.from}`, text });
    }
    for (const s of v.statuses ?? []) statuses.push({ ref: s.id, status: s.status, error: s.errors?.[0]?.title });
  }
  return { texts, statuses };
}

/** WhatsApp webhooks also say which of the clinic numbers was written to. */
export function whatsappTargets(body: any) {
  const out: { from: string; to: string; text: string; ref: string; name?: string }[] = [];
  for (const entry of body?.entry ?? []) for (const ch of entry.changes ?? []) {
    const v = ch.value ?? {};
    const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
    for (const m of v.messages ?? []) {
      const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      if (m.from && text) out.push({ from: `+${m.from}`, to: String(v.metadata?.phone_number_id ?? ''), text, ref: m.id, name: names.get(m.from) });
    }
  }
  return out;
}

/** Messenger ("page") and Instagram webhooks: who wrote, to which page or account, and what. */
export function parseMetaMessaging(body: any) {
  const channel = body?.object === 'instagram' ? 'instagram' as const : body?.object === 'page' ? 'messenger' as const : null;
  const out: { channel: 'messenger' | 'instagram'; from: string; to: string; text: string; ref: string }[] = [];
  if (!channel) return out;
  for (const entry of body.entry ?? []) for (const m of entry.messaging ?? []) {
    if (m.message?.is_echo || !m.sender?.id || !m.message?.text) continue;
    out.push({ channel, from: String(m.sender.id), to: String(m.recipient?.id ?? entry.id), text: m.message.text, ref: String(m.message.mid ?? '') });
  }
  return out;
}
