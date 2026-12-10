import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withPlatform, withTenant } from '../src/db/tx.js';
import { localStorage, setStorage, storage } from '../src/lib/storage.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { parsePerio, summarize, worsened } from '../src/domain/perio.js';
import { purgeScribeAudio } from '../src/routes/scribe.js';
import { settleAnalyses } from '../src/routes/images.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-cai-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { await settleAnalyses(); setAiProvider(null); await app.close(); await pool.end(); });

async function setup(pkg = 'pro') {
  const t = await signupClinic(app, { package: pkg });
  const owner = client(app, t.token);
  const p = (await owner.post('/v1/clinic/patients', { first_name: 'Hala', last_name: 'Fathy' })).body;
  return { t, owner, p };
}

describe('perio grammar (FR-PER-02)', () => {
  it('reads Arabic and English phrases into site values in chart order', () => {
    const en = parsePerio('tooth 16, 3 2 4, bleeding');
    expect(en.changes.filter((c) => c.field === 'pd').map((c) => `${c.site}:${c.value}`)).toEqual(['DB:3', 'B:2', 'MB:4']);
    expect(en.changes.filter((c) => c.field === 'bop')).toHaveLength(3);

    // Left side of the mouth runs mesial first; Arabic digits and words; flags on named sites.
    const ar = parsePerio('سنة ٢٦ تلاتة اتنين اربعة نزيف 1 3');
    expect(ar.changes.filter((c) => c.field === 'pd').map((c) => `${c.site}:${c.value}`)).toEqual(['MB:3', 'B:2', 'DB:4']);
    expect(ar.changes.filter((c) => c.field === 'bop').map((c) => c.site)).toEqual(['MB', 'DB']);

    const full = parsePerio('ستاشر 324 حنكي 5 6 7 صديد 2 انحسار 1 0 2 حركة 2');
    expect(full.changes.find((c) => c.field === 'sup')).toMatchObject({ tooth: '16', site: 'L' });
    expect(full.changes.filter((c) => c.field === 'rec').map((c) => c.value)).toEqual([1, 0, 2]);
    expect(full.changes.find((c) => c.field === 'mobility')).toMatchObject({ value: 2 });
    expect(parsePerio('سنه 18 مفقودة').changes).toEqual([{ tooth: '18', field: 'missing', value: true }]);

    // A follow-on phrase continues on the same tooth and side.
    expect(parsePerio('bleeding 2', { tooth: '36', side: 'L' }).changes).toEqual([{ tooth: '36', site: 'L', field: 'bop', value: true }]);
    expect(parsePerio('hello 3').unknown).toEqual(['hello', '3']);
  });

  it('summarises an exam and finds sites 2 mm worse', () => {
    const before = { '16': { sites: { MB: { pd: 3 }, B: { pd: 2, rec: 0 }, DB: { pd: 4, bop: true } } } };
    const after = { '16': { sites: { MB: { pd: 5, bop: true }, B: { pd: 3, rec: 2 }, DB: { pd: 4 } } } };
    expect(summarize(after)).toMatchObject({ sites: 3, mean_pd: 4, bop_pct: 33.3, sites_pd4: 2, sites_pd6: 0, max_cal: 5 });
    expect(worsened(before, after)).toEqual([
      { tooth: '16', site: 'MB', before: 3, after: 5, measure: 'pd' },
      { tooth: '16', site: 'B', before: 2, after: 5, measure: 'cal' },
    ]);
  });
});

describe('perio exams (FR-PER-01..03)', () => {
  it('starts from the chart, saves, compares with the last exam, and freezes when finished', async () => {
    const { owner, p } = await setup();
    await owner.post(`/v1/clinic/patients/${p.id}/chart`, { entries: [{ tooth: '18', condition: 'missing', state: 'existing', surfaces: [] }] });

    const first = await owner.post(`/v1/clinic/patients/${p.id}/perio`, {});
    expect(first.status).toBe(201);
    expect(first.body.data['18']).toEqual({ missing: true, sites: {} });
    // One draft at a time.
    expect((await owner.post(`/v1/clinic/patients/${p.id}/perio`, {})).body.id).toBe(first.body.id);

    const heard = (await owner.post('/v1/clinic/perio/parse', { text: 'tooth 16 3 2 3' })).body;
    expect(heard.changes).toHaveLength(3);
    const data1 = { ...first.body.data, '16': { sites: { DB: { pd: 3 }, B: { pd: 2 }, MB: { pd: 3 } } } };
    const saved = await owner.patch(`/v1/clinic/perio/${first.body.id}`, { data: data1 });
    expect(saved.body.summary).toMatchObject({ sites: 3, missing: 1 });
    expect((await owner.patch(`/v1/clinic/perio/${first.body.id}`, { data: { '19': { sites: {} } } })).status).toBe(400);
    expect((await owner.post(`/v1/clinic/perio/${first.body.id}/finalize`, {})).body.status).toBe('final');
    expect((await owner.patch(`/v1/clinic/perio/${first.body.id}`, { data: data1 })).status).toBe(409);

    const second = (await owner.post(`/v1/clinic/patients/${p.id}/perio`, {})).body;
    expect(second.previous.id).toBe(first.body.id);
    const r = await owner.patch(`/v1/clinic/perio/${second.id}`, { data: { '16': { sites: { DB: { pd: 3 }, B: { pd: 2 }, MB: { pd: 6, bop: true } } } } });
    expect(r.body.worsened).toEqual([{ tooth: '16', site: 'MB', before: 3, after: 6, measure: 'pd' }]);
    expect((await owner.get(`/v1/clinic/patients/${p.id}/perio`)).body).toHaveLength(2);
  });
});

describe('ambient scribe (FR-SCR-01..05)', () => {
  it('needs consent, records, charges minutes, drafts, and saves only what the dentist signs', async () => {
    const { t, owner, p } = await setup();
    expect((await owner.post(`/v1/clinic/patients/${p.id}/scribe`, { consent_method: 'verbal' })).status).toBe(400);
    const s = (await owner.post(`/v1/clinic/patients/${p.id}/scribe`, { consent: true, consent_method: 'verbal', language: 'ar-EG' })).body;
    expect(s).toMatchObject({ status: 'recording', consent_method: 'verbal' });

    await owner.post(`/v1/clinic/scribe/${s.id}/transcript`, { text: 'عندي وجع في الضرس 36 من أسبوع' });
    await owner.post(`/v1/clinic/scribe/${s.id}/transcript`, { text: 'هنعمل حشو مؤقت ونكمل علاج عصب الأسبوع الجاي' });
    const audio = await app.inject({ method: 'PUT', url: `/v1/clinic/scribe/${s.id}/audio`, payload: Buffer.from('fake-opus-bytes'),
      headers: { authorization: `Bearer ${t.token}`, 'content-type': 'audio/webm;codecs=opus' } });
    expect(audio.statusCode).toBe(200);
    // Drafting waits for the recording to stop.
    expect((await owner.post(`/v1/clinic/scribe/${s.id}/draft`, {})).status).toBe(409);

    const ended = (await owner.post(`/v1/clinic/scribe/${s.id}/end`, { seconds: 125 })).body;
    expect(ended).toMatchObject({ status: 'ended', minutes_charged: 3, has_audio: true });
    expect((await owner.get('/v1/clinic/subscription')).body.usage.ai_scribe_minutes).toBe(3);

    const drafted = (await owner.post(`/v1/clinic/scribe/${s.id}/draft`, {})).body;
    expect(drafted.status).toBe('drafted');
    expect(drafted.draft.procedures[0]).toContain('حشو');
    expect(drafted.draft.plan).toContain('عصب');
    // Nothing in the record yet.
    expect((await owner.get(`/v1/clinic/patients/${p.id}/notes`)).body).toHaveLength(0);

    const signed = (await owner.post(`/v1/clinic/scribe/${s.id}/sign`, { note: { ...drafted.draft, findings: 'تسوس عميق 36 DO' } })).body;
    expect(signed.status).toBe('signed');
    const notes = (await owner.get(`/v1/clinic/patients/${p.id}/notes`)).body;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: 'scribe', body: { findings: 'تسوس عميق 36 DO' } });
    expect((await owner.post(`/v1/clinic/scribe/${s.id}/sign`, { note: drafted.draft })).status).toBe(409);

    const log = await withTenant(t.tenantId, async (db) => (await db.query(`SELECT action, after FROM audit_log WHERE action LIKE 'scribe.%' ORDER BY at`)).rows);
    expect(log.map((l) => l.action)).toEqual(['scribe.start', 'scribe.sign']);
    expect(log[1].after.edited).toBe(true);

    // FR-SCR-04: the recording is deleted when its retention period ends.
    const key = await withTenant(t.tenantId, async (db) => (await db.query('SELECT audio_key FROM scribe_sessions WHERE id = $1', [s.id])).rows[0].audio_key);
    expect((await storage.get(key)).toString()).toBe('fake-opus-bytes');
    expect(await withPlatform((db) => purgeScribeAudio(db, new Date()))).toBe(0);
    expect(await withPlatform((db) => purgeScribeAudio(db, new Date(Date.now() + 31 * 86_400_000)))).toBeGreaterThanOrEqual(1);
    await expect(storage.get(key)).rejects.toThrow();

    // A typed note is signed at once.
    expect((await owner.post(`/v1/clinic/patients/${p.id}/notes`, { complaint: '' })).status).toBe(400);
    expect((await owner.post(`/v1/clinic/patients/${p.id}/notes`, { plan: 'Scaling in 6 months' })).status).toBe(201);
  });

  it('stops at the package minutes and discards on request', async () => {
    const basic = await setup('basic'); // ai_scribe_minutes: 0, and no scribe module
    expect((await basic.owner.post(`/v1/clinic/patients/${basic.p.id}/scribe`, { consent: true, consent_method: 'verbal' })).status).toBe(403);

    const { t, owner, p } = await setup();
    const s = (await owner.post(`/v1/clinic/patients/${p.id}/scribe`, { consent: true, consent_method: 'signed', language: 'en-US' })).body;
    // Over the monthly minutes (pro has 1500): 1490 used already this month.
    await withTenant(t.tenantId, (db) => db.query(
      `INSERT INTO scribe_sessions (tenant_id, patient_id, branch_id, dentist_id, consent_method, consent_by, status, minutes_charged, ended_at)
       SELECT tenant_id, patient_id, branch_id, dentist_id, 'verbal', dentist_id, 'signed', 1490, now() FROM scribe_sessions WHERE id = $1`, [s.id]));
    expect((await owner.post(`/v1/clinic/scribe/${s.id}/end`, { seconds: 11 * 60 })).status).toBe(402);
    expect((await owner.post(`/v1/clinic/scribe/${s.id}/end`, { seconds: 9 * 60 })).status).toBe(200);
    await app.inject({ method: 'PUT', url: `/v1/clinic/scribe/${s.id}/audio`, payload: Buffer.from('x'), headers: { authorization: `Bearer ${t.token}`, 'content-type': 'audio/ogg' } });
    expect((await owner.del(`/v1/clinic/scribe/${s.id}`)).status).toBe(200);
    const row = await withTenant(t.tenantId, async (db) => (await db.query('SELECT status, audio_key, transcript FROM scribe_sessions WHERE id = $1', [s.id])).rows[0]);
    expect(row).toEqual({ status: 'discarded', audio_key: null, transcript: '' });
  });
});

describe('referral letters (FR-REFL-01/02)', () => {
  it('drafts from the record, is approved before sending, and opens from a private link', async () => {
    const { t, owner, p } = await setup();
    await owner.post(`/v1/clinic/patients/${p.id}/chart`, { entries: [{ tooth: '36', condition: 'caries', state: 'existing', surfaces: ['O', 'D'] }] });
    const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 120, g: 120, b: 120 } } }).png().toBuffer();
    const img = (await app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/images?name=pa.png&kind=periapical&teeth=36`, payload: png,
      headers: { authorization: `Bearer ${t.token}`, 'content-type': 'image/png' } })).json();
    const other = await setup();

    const bad = await owner.post(`/v1/clinic/patients/${p.id}/referrals`, { to_name: 'Dr Samir', reason: 'Endo', image_ids: [other.p.id] });
    expect(bad.status).toBe(400);

    const r = await owner.post(`/v1/clinic/patients/${p.id}/referrals`, {
      to_name: 'د. سمير', to_specialty: 'علاج الجذور', to_email: 'samir@endo.test', reason: 'علاج عصب للضرس 36', locale: 'ar', image_ids: [img.id] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'draft', image_ids: [img.id] });
    expect(r.body.body).toContain('36 caries OD');
    expect(r.body.body).toContain('علاج عصب للضرس 36');

    expect((await owner.post(`/v1/clinic/referrals/${r.body.id}/send`, { via: ['email'] })).status).toBe(409);
    await owner.patch(`/v1/clinic/referrals/${r.body.id}`, { body: `${r.body.body}\n\nبرجاء الرد بخطة العلاج.` });
    expect((await owner.post(`/v1/clinic/referrals/${r.body.id}/approve`, {})).body.status).toBe('approved');
    expect((await owner.post(`/v1/clinic/referrals/${r.body.id}/send`, { via: ['whatsapp'] })).status).toBe(400); // no mobile
    const sent = (await owner.post(`/v1/clinic/referrals/${r.body.id}/send`, { via: ['email'] })).body;
    expect(sent).toMatchObject({ status: 'sent', sent_via: ['email'] });
    expect((await owner.patch(`/v1/clinic/referrals/${r.body.id}`, { body: 'Changed after sending, not allowed' })).status).toBe(409);

    const msg = await withTenant(t.tenantId, async (db) => (await db.query(`SELECT recipient, payload FROM outbox WHERE template = 'referral_letter'`)).rows[0]);
    expect(msg.recipient).toBe('samir@endo.test');
    const token = String(msg.payload.link).split('/l/')[1];
    const pub = await client(app).get(`/v1/public/letters/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ kind: 'referral', patient: { name: 'Hala Fathy', record_no: null }, to: { name: 'د. سمير' } });
    expect(pub.body.body).toContain('برجاء الرد');
    expect((await app.inject({ method: 'GET', url: pub.body.images[0].preview })).statusCode).toBe(200);
    expect((await client(app).get('/v1/public/letters/not-a-token')).status).toBe(404);

    // Another clinic cannot read it.
    expect((await other.owner.get(`/v1/clinic/referrals/${r.body.id}`)).status).toBe(404);
  });
});
