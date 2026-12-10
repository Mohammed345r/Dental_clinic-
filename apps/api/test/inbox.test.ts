import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import { client, makeApp, signupClinic, staff, uniq } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform } from '../src/db/tx.js';
import { config } from '../src/config.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { processOutbox } from '../src/services/outbox.js';

let app: FastifyInstance;
beforeAll(async () => { setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

const HOOK = { 'x-hook-secret': 'dev-inbound-secret' };
const mobile = () => `+2011${uniq().padStart(8, '0').slice(-8)}`;
const today = () => new Date().toISOString().slice(0, 10);
const hook = (body: object) => app.inject({ method: 'POST', url: '/v1/hooks/inbound-message', payload: body, headers: HOOK }).then((r) => r.json());
const outboxOf = (tenantId: string, template: string) => withPlatform(async (db) =>
  (await db.query('SELECT channel, recipient, payload, status, patient_id FROM outbox WHERE tenant_id = $1 AND template = $2 ORDER BY id', [tenantId, template])).rows);

async function setup(branches = 1) {
  const t = await signupClinic(app, { package: 'pro', branches });
  const owner = client(app, t.token);
  const m = mobile();
  const patient = (await owner.post('/v1/clinic/patients', { first_name: 'Hala', last_name: 'Samir', mobile: m, locale: 'en' })).body;
  return { t, owner, m, patient };
}

describe('omnichannel inbox (FR-OMN-01..07)', () => {
  it('threads WhatsApp and SMS by patient, turns unknown senders into leads, and links or merges them', async () => {
    const { t, owner, m, patient } = await setup();
    const pn = `PN${uniq()}`;
    expect((await owner.post('/v1/clinic/inbox/channels', { channel: 'whatsapp', external_id: pn, label: 'Clinic WhatsApp' })).status).toBe(201);
    expect((await owner.post('/v1/clinic/inbox/channels', { channel: 'whatsapp', external_id: pn, label: 'Again' })).body.error).toBe('channel_taken');

    // A known patient writes on WhatsApp, then by SMS: one thread.
    const a = await hook({ channel: 'whatsapp', from: m, to: pn, text: 'Hello, is the clinic open on Saturday?' });
    expect(a.conversation_id).toBeTruthy();
    const b = await hook({ channel: 'sms', from: m.slice(1), to: pn, text: 'Also my crown feels loose' });
    expect(b.conversation_id).toBe(a.conversation_id);
    let c = (await owner.get(`/v1/clinic/inbox/${a.conversation_id}`)).body;
    expect(c).toMatchObject({ patient_id: patient.id, lead: false, status: 'open' });
    expect(c.messages.filter((x: any) => x.kind === 'in').map((x: any) => x.channel)).toEqual(['whatsapp', 'sms']);
    expect(c.reply_channels).toEqual(expect.arrayContaining(['whatsapp', 'sms']));

    // An unknown number on the clinic's WhatsApp is a lead.
    const stranger = mobile();
    const l = await hook({ channel: 'whatsapp', from: stranger, to: pn, text: 'How much is whitening?' });
    const lead = (await owner.get(`/v1/clinic/inbox/${l.conversation_id}`)).body;
    expect(lead).toMatchObject({ lead: true, patient_id: null, contact_phone: stranger });
    expect((await owner.get('/v1/clinic/inbox?leads=true')).body.conversations.map((x: any) => x.id)).toEqual([l.conversation_id]);

    // The lead becomes a patient: registering them and linking joins the patient's thread.
    const p2 = (await owner.post('/v1/clinic/patients', { first_name: 'Omar', last_name: 'Nabil', mobile: `+2012${uniq().padStart(8, '0').slice(-8)}` })).body;
    const linked = (await owner.patch(`/v1/clinic/inbox/${l.conversation_id}`, { patient_id: p2.id })).body;
    expect(linked).toMatchObject({ id: l.conversation_id, lead: false, patient_id: p2.id });
    // A second lead for the same patient merges into that thread.
    const l2 = await hook({ channel: 'whatsapp', from: mobile(), to: pn, text: 'This is Omar from my wife’s phone' });
    const merged = (await owner.patch(`/v1/clinic/inbox/${l2.conversation_id}`, { patient_id: p2.id })).body;
    expect(merged.id).toBe(l.conversation_id);
    expect(merged.messages.filter((x: any) => x.kind === 'in')).toHaveLength(2);
    expect(merged.messages.some((x: any) => x.kind === 'event' && x.detail.kind === 'merged')).toBe(true);
    expect((await owner.get(`/v1/clinic/inbox/${l2.conversation_id}`)).status).toBe(404);

    // A reply goes out on the chosen channel, records how long the patient waited, and assigns the agent.
    const r = (await owner.post(`/v1/clinic/inbox/${a.conversation_id}/messages`, { body: 'Yes, 10 to 6. Come by and we will check the crown.', channel: 'whatsapp' })).body;
    const out = r.messages.filter((x: any) => x.kind === 'out' && x.author_kind === 'agent');
    expect(out).toHaveLength(1);
    expect(out[0].response_seconds).toBeGreaterThanOrEqual(0);
    expect(r.assignee_id).toBe(t.ownerId);
    expect(r.awaiting_since).toBeNull();
    const sent = await outboxOf(t.tenantId, 'inbox_reply');
    expect(sent[0]).toMatchObject({ channel: 'whatsapp', recipient: m, patient_id: patient.id });
    expect(sent[0].payload.text).toContain('10 to 6');

    // Internal notes stay inside.
    await owner.post(`/v1/clinic/inbox/${a.conversation_id}/messages`, { body: 'VIP — owner’s cousin', note: true });
    expect((await outboxOf(t.tenantId, 'inbox_reply'))).toHaveLength(1);

    // A visit-reminder reply the system understood is in the thread but needs no one.
    c = (await owner.get(`/v1/clinic/inbox/${a.conversation_id}`)).body;
    expect(c.unread).toBe(0);
  });

  it('starts website chats with the bot on approved templates, hands over to a person, and keeps each visitor to their own chat', async () => {
    const { t, owner, m, patient } = await setup();
    const slug = (await owner.get('/v1/clinic/inbox/channels')).body.webchat_link.split('/chat/')[1];
    const pub = client(app);
    expect((await pub.get(`/v1/public/chat/${slug}`)).status).toBe(404);
    await owner.post('/v1/clinic/inbox/channels', { channel: 'webchat', label: 'Website', bot_enabled: true });
    await owner.post('/v1/clinic/inbox/templates', { title: 'Welcome', body: 'Hi {name}, welcome to {clinic}. Book online: {booking_link}', locale: 'en', use_for_bot: true });
    await owner.post('/v1/clinic/inbox/templates', { title: 'Prices', body: 'Whitening starts at 3000 EGP. Book here: {booking_link}', locale: 'en', use_for_bot: true });
    expect((await pub.get(`/v1/public/chat/${slug}`)).body.clinic).toBeTruthy();

    // A visitor typing a patient's number is not linked to that patient: only offered as a match.
    const s = await pub.post(`/v1/public/chat/${slug}/start`, { name: 'Hala', phone: m, text: 'Hello' });
    expect(s.status).toBe(201);
    expect(s.body.messages.map((x: any) => x.kind)).toEqual(['in', 'out']);
    expect(s.body.messages[1].body).toContain('Hi Hala, welcome to');
    const conv = (await owner.get('/v1/clinic/inbox?channel=webchat')).body.conversations[0];
    let v = (await owner.get(`/v1/clinic/inbox/${conv.id}`)).body;
    expect(v).toMatchObject({ lead: true, handler: 'bot', suggestion: { id: patient.id } });

    const s2 = await pub.post(`/v1/public/chat/${slug}/messages`, { token: s.body.token, text: 'How much is whitening?' });
    expect(s2.body.messages.at(-1).body).toContain('Whitening starts at 3000');
    const s3 = await pub.post(`/v1/public/chat/${slug}/messages`, { token: s.body.token, text: 'Can I talk to a person please?' });
    expect(s3.body.messages).toHaveLength(5);
    v = (await owner.get(`/v1/clinic/inbox/${conv.id}`)).body;
    expect(v.handler).toBe('agent');
    expect(v.messages.find((x: any) => x.kind === 'event').detail).toMatchObject({ kind: 'handoff', from: 'bot', to: 'agent', reason: 'asked' });

    // The agent answers in the website chat; the visitor sees it, another visitor sees nothing of it.
    await owner.post(`/v1/clinic/inbox/${conv.id}/messages`, { body: 'Hi Hala, this is Sara. How can I help?', channel: 'webchat' });
    const mine = (await pub.get(`/v1/public/chat/${slug}/messages?token=${s.body.token}`)).body.messages;
    expect(mine.at(-1)).toMatchObject({ kind: 'out', body: 'Hi Hala, this is Sara. How can I help?' });
    expect(mine.at(-1).author_name).toBeTruthy();
    const other = await pub.post(`/v1/public/chat/${slug}/start`, { name: 'Someone', text: 'hey' });
    expect(other.body.messages.some((x: any) => x.body.includes('Sara'))).toBe(false);

    // Linked by hand, the chat joins the patient's thread.
    const linked = (await owner.patch(`/v1/clinic/inbox/${conv.id}`, { patient_id: patient.id })).body;
    expect(linked.patient_id).toBe(patient.id);
    expect(t).toBeTruthy();
  });

  it('takes Messenger and Instagram messages from the signed webhook and replies through the page', async () => {
    const { t, owner } = await setup();
    config.whatsappAppSecret = 'app-secret';
    const page = `PAGE${uniq()}`;
    const ch = (await owner.post('/v1/clinic/inbox/channels', { channel: 'messenger', external_id: page, label: 'Facebook page', access_token: 'page-token-123456' })).body;
    expect(ch).toMatchObject({ has_token: true });
    expect(ch.access_token).toBeUndefined();
    const event = { object: 'page', entry: [{ id: page, messaging: [
      { sender: { id: 'PSID1' }, recipient: { id: page }, message: { mid: 'm1', text: 'Do you do braces?' } },
      { sender: { id: page }, recipient: { id: 'PSID1' }, message: { mid: 'm0', text: 'echo', is_echo: true } },
    ] }] };
    const raw = JSON.stringify(event);
    const bad = await app.inject({ method: 'POST', url: '/v1/hooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } });
    expect(bad.statusCode).toBe(401);
    const sig = `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;
    const res = await app.inject({ method: 'POST', url: '/v1/hooks/meta', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
    expect(res.json()).toEqual({ ok: true, taken: 1 });

    const conv = (await owner.get('/v1/clinic/inbox?channel=messenger')).body.conversations[0];
    const v = (await owner.get(`/v1/clinic/inbox/${conv.id}`)).body;
    expect(v).toMatchObject({ lead: true, reply_channels: ['messenger'] });
    expect((await owner.post(`/v1/clinic/inbox/${conv.id}/messages`, { body: 'Yes', channel: 'whatsapp' })).body.error).toBe('no_phone');
    await owner.post(`/v1/clinic/inbox/${conv.id}/messages`, { body: 'Yes, clear aligners and metal braces.', channel: 'messenger' });
    const sent = await outboxOf(t.tenantId, 'inbox_reply');
    expect(sent[0]).toMatchObject({ channel: 'messenger', recipient: `meta:${ch.id}:PSID1` });
    for (let i = 0; i < 20 && (await outboxOf(t.tenantId, 'inbox_reply'))[0].status === 'pending'; i++) await processOutbox();
    expect((await outboxOf(t.tenantId, 'inbox_reply'))[0].status).toBe('sent');
  });

  it('assigns to people and teams with each hand-over in the thread, suggests approved templates only, sends a payment link, and reports times', async () => {
    const { t, owner, m, patient } = await setup();
    const rec = await staff(app, t.token, 'receptionist', t.branchIds[0]);
    const desk = client(app, rec.token);
    const dentist = await staff(app, t.token, 'dentist', t.branchIds[0]);
    await owner.post('/v1/clinic/inbox/templates', { title: 'Hours', body: 'We are open Saturday to Thursday, 10 am to 6 pm.', locale: 'en' });
    const off = (await owner.post('/v1/clinic/inbox/templates', { title: 'Old hours', body: 'We are open Saturday to Thursday, 9 am.', locale: 'en', active: false })).body;
    expect((await desk.post('/v1/clinic/inbox/templates', { title: 'Mine', body: 'whatever text' })).status).toBe(403);

    const a = await hook({ channel: 'whatsapp', from: m, text: 'What are your opening hours on Saturday?' });
    // The inbox needs the module: a dentist's role has no inbox.
    expect((await client(app, dentist.token).get('/v1/clinic/inbox')).status).toBe(403);

    const assist = (await desk.post(`/v1/clinic/inbox/${a.conversation_id}/assist`, { locale: 'en' })).body;
    expect(assist.summary).toBeTruthy();
    expect(assist.suggestions.map((x: any) => x.title)).toEqual(['Hours']);
    expect(assist.suggestions.some((x: any) => x.template_id === off.id)).toBe(false);
    expect((await desk.post(`/v1/clinic/inbox/${a.conversation_id}/messages`, { body: 'x', template_id: off.id })).body.error).toBe('unknown_template');

    // Owner gives it to the receptionist, then to the reception team.
    const roles = (await owner.get('/v1/clinic/inbox/agents')).body.teams;
    const team = roles.find((r: any) => r.name_en === 'Receptionist');
    await owner.patch(`/v1/clinic/inbox/${a.conversation_id}`, { assignee_id: rec.userId });
    const v = (await owner.patch(`/v1/clinic/inbox/${a.conversation_id}`, { assignee_id: null, team_role_id: team.id })).body;
    const handoffs = v.messages.filter((x: any) => x.kind === 'event' && x.detail.kind === 'handoff');
    expect(handoffs.map((x: any) => [x.detail.to_agent, x.detail.team])).toEqual([[rec.userId, null], [null, team.id]]);
    expect((await desk.get(`/v1/clinic/inbox?mine=unassigned&team_role_id=${team.id}`)).body.conversations).toHaveLength(1);

    await desk.post(`/v1/clinic/inbox/${a.conversation_id}/messages`, { body: 'We are open Saturday to Thursday, 10 am to 6 pm.', channel: 'whatsapp' });
    // FR-OMN-06: payment link from the conversation.
    const pl = (await desk.post(`/v1/clinic/inbox/${a.conversation_id}/payment-link`, { amount: 450, note: 'Deposit' })).body;
    expect(pl.messages.at(-2).body).toMatch(/\/pay\/[A-Za-z0-9_-]{20,}/);
    expect(pl.messages.at(-1).detail).toMatchObject({ kind: 'payment_link', amount: 450 });

    // A visit booked elsewhere is noted in the thread, and only the patient's own.
    const other = (await owner.post('/v1/clinic/patients', { first_name: 'Xavier', last_name: 'Young' })).body;
    await owner.put(`/v1/clinic/users/${t.ownerId}/dentist-profile`, { license_number: 'EG-1', specialty: 'General', working_hours: { [t.branchIds[0]]: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, from: '00:00', to: '23:59' })) } });
    const at = new Date(Date.now() + 3 * 86_400_000); at.setUTCHours(9, 0, 0, 0);
    const appt = await owner.post('/v1/clinic/schedule/appointments', { patient_id: patient.id, dentist_id: t.ownerId, chair: 1, starts_at: at.toISOString(), minutes: 30 });
    expect(appt.status, JSON.stringify(appt.body)).toBe(201);
    expect((await desk.post(`/v1/clinic/inbox/${a.conversation_id}/events`, { kind: 'appointment_booked', appointment_id: appt.body.id })).status).toBe(200);
    const notMine = await owner.post('/v1/clinic/schedule/appointments', { patient_id: other.id, dentist_id: t.ownerId, chair: 1, starts_at: new Date(at.getTime() + 3_600_000).toISOString(), minutes: 30 });
    expect(notMine.status, JSON.stringify(notMine.body)).toBe(201);
    expect((await desk.post(`/v1/clinic/inbox/${a.conversation_id}/events`, { kind: 'appointment_booked', appointment_id: notMine.body.id })).body.error).toBe('not_this_patient');

    // Closing records the resolution; reopening by a new message starts a new spell.
    await desk.patch(`/v1/clinic/inbox/${a.conversation_id}`, { status: 'closed' });
    expect((await desk.get('/v1/clinic/inbox')).body.conversations).toHaveLength(0);
    await hook({ channel: 'whatsapp', from: m, text: 'Thanks!' });
    expect((await desk.get('/v1/clinic/inbox')).body.conversations[0]).toMatchObject({ id: a.conversation_id, status: 'open', unread: 1 });

    expect((await desk.get(`/v1/clinic/inbox/stats?from=${today()}&to=${today()}`)).status).toBe(403);
    const st = (await owner.get(`/v1/clinic/inbox/stats?from=${today()}&to=${today()}`)).body;
    const me = st.agents.find((x: any) => x.agent_id === rec.userId);
    // The receptionist answered the unassigned conversation, so it became theirs and its resolution counts for them.
    expect(me).toMatchObject({ replies: 1, resolved: 1 });
    expect(me.avg_response_seconds).toBeGreaterThanOrEqual(0);
    expect(me.avg_resolution_seconds).toBeGreaterThanOrEqual(0);
    expect(st.channels.find((x: any) => x.channel === 'whatsapp')).toMatchObject({ replies: 1, resolved: 1 });
  });

  it('keeps each branch to its own conversations', async () => {
    const { t, owner, m, patient } = await setup(2);
    const [b1, b2] = t.branchIds;
    const rec2 = await staff(app, t.token, 'receptionist', b2);
    const desk2 = client(app, rec2.token, b2);
    const a = await hook({ channel: 'whatsapp', from: m, text: 'Hi' });
    // The patient registered in branch 1: branch 2 does not see the thread.
    expect((await owner.get(`/v1/clinic/inbox/${a.conversation_id}`)).body.branch_id).toBe(b1);
    expect((await desk2.get('/v1/clinic/inbox')).body.conversations).toHaveLength(0);
    expect((await desk2.get(`/v1/clinic/inbox/${a.conversation_id}`)).status).toBe(404);
    // Unless it is given to them.
    await owner.patch(`/v1/clinic/inbox/${a.conversation_id}`, { assignee_id: rec2.userId });
    expect((await desk2.get(`/v1/clinic/inbox/${a.conversation_id}`)).status).toBe(200);
    expect(patient).toBeTruthy();
  });
});
