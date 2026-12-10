import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { adminToken, client, makeApp, signupClinic } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { localStorage, setStorage } from '../src/lib/storage.js';
import { fakeProvider, setAiProvider } from '../src/services/ai.js';
import { settleAnalyses } from '../src/routes/images.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-brg-')))); setAiProvider(fakeProvider); app = await makeApp(); });
afterAll(async () => { await settleAnalyses(); setAiProvider(null); await app.close(); await pool.end(); });

const png = () => sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 90, g: 90, b: 90 } } }).png().toBuffer();
const agentCall = (token: string | null, method: 'GET' | 'POST', url: string, body?: Buffer | object) => app.inject({
  method, url, payload: body as any,
  headers: { ...(token ? { authorization: `Bridge ${token}` } : {}), ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}) },
}).then((r) => ({ status: r.statusCode, body: r.json() }));

describe('device bridge (FR-BRG-01..03)', () => {
  it('pairs an agent, maps a device to a chair and files captures into the open patient', async () => {
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Samy', last_name: 'Adel' })).body;

    const code = (await owner.post('/v1/clinic/bridge/pairing')).body.code as string;
    expect(code).toMatch(/^\d{4}-\d{4}$/);
    expect((await agentCall(null, 'POST', '/v1/bridge/pair', { code: '0000-0000', name: 'x' })).status).toBe(403);
    const paired = await agentCall(null, 'POST', '/v1/bridge/pair', { code, name: 'Reception PC', os: 'win32', version: '1.0.0' });
    expect(paired.status).toBe(201);
    const token = paired.body.token as string;
    // A code works once.
    expect((await agentCall(null, 'POST', '/v1/bridge/pair', { code, name: 'again' })).status).toBe(403);
    expect((await agentCall('nope', 'GET', '/v1/bridge/config')).status).toBe(401);

    const info = (await owner.get('/v1/clinic/bridge')).body;
    expect(info.agents).toHaveLength(1);
    const sensor = info.devices.find((d: any) => d.kind === 'sensor');
    expect(sensor).toBeTruthy();
    expect((await owner.post('/v1/clinic/bridge/chairs', { chair: 1, device_model_id: sensor.id, agent_id: paired.body.agent.id, watch_folder: 'C:\\Exports\\Sensor' })).status).toBe(201);
    expect((await owner.post('/v1/clinic/bridge/chairs', { chair: 50, device_model_id: sensor.id })).status).toBe(400);

    const cfg = await agentCall(token, 'GET', '/v1/bridge/config?queued=3&version=1.0.1');
    expect(cfg.body.watches).toEqual([expect.objectContaining({ chair: 1, folder: 'C:\\Exports\\Sensor', kind: 'sensor' })]);
    const after = (await owner.get('/v1/clinic/bridge')).body.agents[0];
    expect(after).toMatchObject({ queued: 3, version: '1.0.1', online: true });

    const file = await png();
    // Nobody in the chair: the agent keeps the file.
    const none = await agentCall(token, 'POST', '/v1/bridge/images?chair=1&name=a.png&client_ref=sha-aaaaaaaa1', file);
    expect(none.status).toBe(409);
    expect(none.body.error).toBe('no_patient_open');

    expect((await owner.put('/v1/clinic/bridge/focus', { chair: 1, patient_id: p.id, teeth: [36] })).status).toBe(200);
    expect((await owner.get('/v1/clinic/bridge/focus')).body[0]).toMatchObject({ chair: 1, patient_id: p.id, has_devices: true });
    const up = await agentCall(token, 'POST', '/v1/bridge/images?chair=1&name=a.png&client_ref=sha-aaaaaaaa1', file);
    expect(up.status).toBe(201);
    expect(up.body.patient_id).toBe(p.id);
    const again = await agentCall(token, 'POST', '/v1/bridge/images?chair=1&name=a.png&client_ref=sha-aaaaaaaa1', file);
    expect(again.body).toMatchObject({ id: up.body.id, duplicate: true });

    const imgs = (await owner.get(`/v1/clinic/patients/${p.id}/images`)).body;
    const list = Array.isArray(imgs) ? imgs : imgs.images;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ source: 'bridge', kind: 'periapical' });

    // Removed agents stop working at once.
    expect((await owner.del(`/v1/clinic/bridge/agents/${paired.body.agent.id}`)).status).toBe(200);
    expect((await agentCall(token, 'GET', '/v1/bridge/config')).status).toBe(401);
  });

  it('is only for packages with the bridge, and the Admin keeps the device list', async () => {
    const basic = await signupClinic(app, { package: 'basic' });
    expect((await client(app, basic.token).post('/v1/clinic/bridge/pairing')).status).toBe(403);

    const admin = client(app, await adminToken(app));
    const made = await admin.post('/v1/admin/devices', { kind: 'intraoral_scanner', vendor: 'Test', model: 'Scan 1', protocols: ['stl', 'ply'], default_kind: 'scan' });
    expect(made.status).toBe(201);
    expect((await admin.get('/v1/admin/devices')).body.some((d: any) => d.id === made.body.id && d.in_use === 0)).toBe(true);
    const off = await admin.put(`/v1/admin/devices/${made.body.id}`, { ...made.body, notes: null, folder_hint: null, is_active: false });
    expect(off.status).toBe(200);
    const t = await signupClinic(app, { package: 'pro' });
    expect((await client(app, t.token).get('/v1/clinic/bridge')).body.devices.some((d: any) => d.id === made.body.id)).toBe(false);
  });
});

describe('bridge agent (apps/bridge)', () => {
  it('pairs, skips old files, holds a capture until a patient is open, then sends it once', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { pathToFileURL, fileURLToPath } = await import('node:url');
    const agentPath = pathToFileURL(join(fileURLToPath(new URL('.', import.meta.url)), '../../bridge/agent.mjs')).href;
    const A = await import(agentPath);
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Nour', last_name: 'Said' })).body;
    const home = await mkdtemp(join(tmpdir(), 'holool-agent-'));
    const folder = join(home, 'exports');
    await mkdir(folder);
    await writeFile(join(folder, 'old.png'), await png()); // was there before: not sent

    const code = (await owner.post('/v1/clinic/bridge/pairing')).body.code;
    const paired = await A.pair({ server: addr, code, name: 'Chair PC', home });
    const scanner = (await owner.get('/v1/clinic/bridge')).body.devices.find((d: any) => d.kind === 'intraoral_scanner');
    await owner.post('/v1/clinic/bridge/chairs', { chair: 1, device_model_id: scanner.id, agent_id: paired.agent.id, watch_folder: folder });

    let clock = Date.now();
    const agent = await A.createAgent({ home, now: () => clock });
    await agent.refresh();
    expect(agent.watches).toHaveLength(1);

    const stl = Buffer.from('solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n');
    await writeFile(join(folder, 'scan.stl'), stl);
    await agent.scanOnce();            // first sight: wait for the file to settle
    clock += 2000;
    await agent.scanOnce();            // settled: nobody in the chair, so it is held
    expect(Object.values(agent.pending)).toEqual([expect.objectContaining({ chair: 1, error: 'no_patient_open' })]);
    expect((await owner.get('/v1/clinic/bridge')).body.agents[0].queued).toBe(0);
    await agent.refresh();
    expect((await owner.get('/v1/clinic/bridge')).body.agents[0].queued).toBe(1);

    await owner.put('/v1/clinic/bridge/focus', { chair: 1, patient_id: p.id });
    clock += 6000;
    expect(await agent.scanOnce()).toEqual({ queued: 0 });
    clock += 6000;
    await agent.scanOnce();
    const imgs = (await owner.get(`/v1/clinic/patients/${p.id}/images`)).body;
    const list = Array.isArray(imgs) ? imgs : imgs.images;
    expect(list.map((i: any) => [i.original_name ?? i.name, i.format, i.kind])).toEqual([['scan.stl', 'stl', 'scan']]);

    // A new agent object (restart) with the same home does not send anything again.
    const again = await A.createAgent({ home, now: () => clock + 60_000 });
    await again.refresh();
    await again.scanOnce();
    await again.scanOnce();
    expect(((await owner.get(`/v1/clinic/patients/${p.id}/images`)).body.images ?? (await owner.get(`/v1/clinic/patients/${p.id}/images`)).body)).toHaveLength(1);
  });
});

describe('case package (FR-SCN-02)', () => {
  it('zips scans, photos and the lab prescription for CAD', async () => {
    const { execFileSync } = await import('node:child_process');
    const { writeFile } = await import('node:fs/promises');
    const t = await signupClinic(app, { package: 'pro' });
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Rana', last_name: 'Kamal' })).body;
    const stl = Buffer.from('solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n');
    const up = (name: string, body: Buffer, kind: string) => app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/images?name=${name}&kind=${kind}`,
      payload: body, headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/octet-stream' } }).then((r) => r.json());
    const scan = await up('upper.stl', stl, 'scan');
    const photo = await up('smile.png', await png(), 'intraoral_photo');
    const res = await app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/case-package`, headers: { authorization: `Bearer ${t.token}` },
      payload: { image_ids: [scan.id, photo.id], rx: { restoration: 'crown', teeth: [36], material: 'Zirconia', shade: 'A2', notes: 'Light contact' } } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    const file = join(await mkdtemp(join(tmpdir(), 'holool-zip-')), 'case.zip');
    await writeFile(file, res.rawPayload);
    const out = JSON.parse(execFileSync('python3', ['-c', `import zipfile,json,sys
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps({'names': z.namelist(), 'rx': z.read('prescription.txt').decode(), 'stl': z.read('scans/upper.stl').decode(), 'case': json.loads(z.read('case.json'))}))`, file]).toString());
    expect(out.names).toEqual(['prescription.txt', 'case.json', 'scans/upper.stl', 'photos/smile.png']);
    expect(out.stl).toBe(stl.toString());
    expect(out.rx).toContain('Restoration:  Crown');
    expect(out.rx).toContain('RK · ');
    expect(out.rx).not.toContain('Rana');
    expect(out.case.prescription).toMatchObject({ teeth: [36], shade: 'A2' });

    const other = (await owner.post('/v1/clinic/patients', { first_name: 'X', last_name: 'Y' })).body;
    expect((await owner.post(`/v1/clinic/patients/${other.id}/case-package`, { image_ids: [scan.id], rx: { restoration: 'crown', teeth: [36] } })).status).toBe(400);
    const basic = await signupClinic(app, { package: 'basic' });
    expect((await client(app, basic.token).post(`/v1/clinic/patients/${p.id}/case-package`, { image_ids: [scan.id], rx: { restoration: 'crown', teeth: [36] } })).status).toBe(403);
  });
});
