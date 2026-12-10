import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tx.js';
import { localStorage, setStorage } from '../src/lib/storage.js';
import { fakeProvider, setAiProvider, type AiProvider } from '../src/services/ai.js';
import { settleAnalyses } from '../src/routes/images.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-ai-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { setAiProvider(null); await app.close(); await pool.end(); });

/** A greyscale picture with a given mean brightness (different seeds give different files). */
const xray = (level: number, seed = 0) => sharp({ create: { width: 600, height: 400, channels: 3, background: { r: level, g: level, b: level } } })
  .composite([{ input: Buffer.from(`<svg width="600" height="400"><rect x="${20 + seed}" y="20" width="40" height="40" fill="rgb(${level + 10},${level + 10},${level + 10})"/></svg>`), top: 0, left: 0 }])
  .png().toBuffer();

const upload = (token: string, patientId: string, body: Buffer, q: string) => app.inject({
  method: 'POST', url: `/v1/clinic/patients/${patientId}/images?${q}`, payload: body,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'image/png' },
});

async function setup() {
  const t = await signupClinic(app, { package: 'pro' });
  const owner = client(app, t.token);
  const p = (await owner.post('/v1/clinic/patients', { first_name: 'Ai', last_name: 'Reader' })).body;
  return { t, owner, p };
}

describe('AI radiograph reading (FR-AIX-01..03)', () => {
  it('reads a radiograph after upload and proposes findings for the dentist', async () => {
    const { t, owner, p } = await setup();
    const r = await upload(t.token, p.id, await xray(120), 'name=bw.png&kind=bitewing&teeth=36');
    expect(r.statusCode).toBe(201);
    expect(r.json().ai_status).toBe('pending');
    await settleAnalyses();

    const img = (await owner.get(`/v1/clinic/images/${r.json().id}`)).body;
    expect(img).toMatchObject({ ai_status: 'done', findings_open: 2 });
    expect(img.quality).toMatchObject({ issues: [], retake_suggested: false });
    const fs = (await owner.get(`/v1/clinic/images/${img.id}/findings`)).body;
    expect(fs).toHaveLength(2);
    expect(fs[0]).toMatchObject({ kind: 'caries', tooth: '36', surfaces: ['O', 'D'], source: 'ai', status: 'proposed', confidence: 0.82 });

    // Nothing proposed reaches the chart or the patient-facing list until the dentist accepts it.
    expect((await owner.get(`/v1/clinic/patients/${p.id}/chart`)).body.entries).toHaveLength(0);
    expect((await owner.get(`/v1/clinic/patients/${p.id}/findings`)).body).toHaveLength(0);

    // Usage is recorded per reading.
    const usage = await withTenant(t.tenantId, async (db) => (await db.query('SELECT feature, model, entity_id FROM ai_usage')).rows);
    expect(usage).toEqual([{ feature: 'radiograph', model: 'fake-reader', entity_id: img.id }]);

    // Photos are not read.
    const photo = await upload(t.token, p.id, await xray(120, 5), 'name=face.png&kind=intraoral_photo');
    expect(photo.json().ai_status).toBeNull();
  });

  it('accepting writes the chart, taking it back supersedes it, rejecting writes nothing', async () => {
    const { t, owner, p } = await setup();
    const id = (await upload(t.token, p.id, await xray(120), 'name=pa.png&kind=periapical&teeth=46')).json().id;
    await settleAnalyses();
    const [caries, resto] = (await owner.get(`/v1/clinic/images/${id}/findings`)).body;

    const acc = await owner.patch(`/v1/clinic/findings/${caries.id}`, { status: 'accepted' });
    expect(acc.status).toBe(200);
    expect(acc.body.chart_entry_ids).toHaveLength(2);
    const chart = (await owner.get(`/v1/clinic/patients/${p.id}/chart`)).body.entries;
    expect(chart.map((e: { condition: string; state: string }) => `${e.condition}:${e.state}`).sort()).toEqual(['caries:existing', 'filling:planned']);
    expect((await owner.get(`/v1/clinic/patients/${p.id}/findings`)).body).toHaveLength(1);

    // Edit while rejecting: no tooth, so nothing to chart; the edit is remembered.
    const rej = await owner.patch(`/v1/clinic/findings/${resto.id}`, { status: 'rejected', note: 'Artefact' });
    expect(rej.body).toMatchObject({ status: 'rejected', edited: true, chart_entry_ids: [] });

    // Reopen the accepted one: its chart entries are superseded.
    const back = await owner.patch(`/v1/clinic/findings/${caries.id}`, { status: 'proposed' });
    expect(back.body).toMatchObject({ status: 'proposed', chart_entry_ids: [], decided_by: null });
    expect((await owner.get(`/v1/clinic/patients/${p.id}/chart`)).body.entries).toHaveLength(0);

    // Re-reading replaces undecided proposals but keeps the decision on the rejected one.
    expect((await owner.post(`/v1/clinic/images/${id}/analyze`, {})).body).toEqual({ status: 'pending' });
    await settleAnalyses();
    const again = (await owner.get(`/v1/clinic/images/${id}/findings`)).body as { status: string }[];
    expect(again.map((f) => f.status).sort()).toEqual(['proposed', 'proposed', 'rejected']);

    // The dentist adds what the model missed: accepted at once and charted.
    const mine = await owner.post(`/v1/clinic/images/${id}/findings`, { kind: 'periapical_lesion', tooth: '47', box: { x: 10, y: 10, w: 30, h: 30 } });
    expect(mine.status).toBe(201);
    expect(mine.body).toMatchObject({ source: 'dentist', status: 'accepted' });
    expect(mine.body.chart_entry_ids).toHaveLength(1);

    const actions = await withTenant(t.tenantId, async (db) => (await db.query(`SELECT action FROM audit_log WHERE action LIKE 'finding.%' ORDER BY at`)).rows.map((r) => r.action));
    expect(actions).toEqual(['finding.accept', 'finding.reject', 'finding.reopen', 'finding.add']);

    // Bad input is refused.
    expect((await owner.patch(`/v1/clinic/findings/${resto.id}`, { tooth: '99' })).status).toBe(400);
  });

  it('flags exposure, reports retakes per operator, and survives a failing or missing model', async () => {
    const { t, owner, p } = await setup();
    const dark = (await upload(t.token, p.id, await xray(10), 'name=dark.png&kind=bitewing')).json();
    await settleAnalyses();
    const d = (await owner.get(`/v1/clinic/images/${dark.id}`)).body;
    expect(d.quality).toMatchObject({ retake_suggested: true, issues: [{ code: 'underexposed', severity: 'retake' }] });

    const retake = await upload(t.token, p.id, await xray(120, 9), `name=again.png&kind=bitewing&retake_of=${dark.id}`);
    expect(retake.json().retake_of).toBe(dark.id);
    await settleAnalyses();

    const report = (await owner.get('/v1/clinic/imaging/quality')).body;
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({ images: 2, flagged: 1, retaken: 1, retake_rate: 50 });

    // The model fails: the image is marked failed, the pixel check still ran.
    const broken: AiProvider = { ...fakeProvider, name: 'broken', readRadiograph: async () => { throw new Error('upstream 529'); } };
    setAiProvider(broken);
    try {
      const f = (await upload(t.token, p.id, await xray(240, 3), 'name=bright.png&kind=panoramic')).json();
      await settleAnalyses();
      const b = (await owner.get(`/v1/clinic/images/${f.id}`)).body;
      expect(b.ai_status).toBe('failed');
      expect(b.quality.issues[0]).toMatchObject({ code: 'overexposed', severity: 'retake' });

      // No model configured: asking for a reading says so.
      setAiProvider(null);
      const r = await owner.post(`/v1/clinic/images/${f.id}/analyze`, {});
      expect(r.status).toBe(503);
      expect(r.body.error).toBe('ai_unavailable');
    } finally { setAiProvider(fakeProvider); }
  });

  it('keeps findings inside the clinic', async () => {
    const a = await setup();
    const b = await setup();
    const id = (await upload(a.t.token, a.p.id, await xray(120), 'name=x.png&kind=bitewing')).json().id;
    await settleAnalyses();
    const f = (await a.owner.get(`/v1/clinic/images/${id}/findings`)).body[0];
    expect((await b.owner.get(`/v1/clinic/images/${id}/findings`)).status).toBe(404);
    expect((await b.owner.patch(`/v1/clinic/findings/${f.id}`, { status: 'accepted' })).status).toBe(404);
  });
});
