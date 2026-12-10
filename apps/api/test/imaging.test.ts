import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { client, makeApp, signupClinic, staff } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { localStorage, setStorage, signV4 } from '../src/lib/storage.js';
import { detectFormat } from '../src/services/imaging.js';

let app: FastifyInstance;
beforeAll(async () => { setStorage(localStorage(await mkdtemp(join(tmpdir(), 'holool-img-')))); app = await makeApp(); });
afterAll(async () => { await app.close(); await pool.end(); });

/** A minimal Explicit VR Little Endian DICOM file: 16-bit intraoral radiograph with pixel spacing. */
export function makeDicom(o: { rows: number; cols: number; modality?: string; spacing?: string; date?: string }) {
  const el = (g: number, e: number, vr: string, value: Buffer) => {
    if (value.length % 2) value = Buffer.concat([value, Buffer.from(vr === 'UI' ? [0] : [0x20])]);
    const long = ['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr);
    const h = Buffer.alloc(long ? 12 : 8);
    h.writeUInt16LE(g, 0); h.writeUInt16LE(e, 2); h.write(vr, 4, 'latin1');
    if (long) h.writeUInt32LE(value.length, 8); else h.writeUInt16LE(value.length, 6);
    return Buffer.concat([h, value]);
  };
  const us = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const s = (x: string) => Buffer.from(x, 'latin1');
  const ts = el(0x0002, 0x0010, 'UI', s('1.2.840.10008.1.2.1'));
  const metaLen = Buffer.alloc(4); metaLen.writeUInt32LE(ts.length);
  const px = Buffer.alloc(o.rows * o.cols * 2);
  for (let y = 0; y < o.rows; y++) for (let x = 0; x < o.cols; x++) px.writeUInt16LE(Math.round(((x + y) / (o.rows + o.cols)) * 4000), (y * o.cols + x) * 2);
  return Buffer.concat([
    Buffer.alloc(128), s('DICM'), el(0x0002, 0x0000, 'UL', metaLen), ts,
    el(0x0008, 0x0020, 'DA', s(o.date ?? '20251201')), el(0x0008, 0x0060, 'CS', s(o.modality ?? 'IO')), el(0x0008, 0x0070, 'LO', s('Acme Sensors')),
    el(0x0010, 0x0010, 'PN', s('Test^Patient')),
    el(0x0028, 0x0002, 'US', us(1)), el(0x0028, 0x0004, 'CS', s('MONOCHROME2')), el(0x0028, 0x0010, 'US', us(o.rows)), el(0x0028, 0x0011, 'US', us(o.cols)),
    el(0x0028, 0x0030, 'DS', s(o.spacing ?? '0.05\\0.05')), el(0x0028, 0x0100, 'US', us(16)), el(0x0028, 0x0101, 'US', us(12)),
    el(0x0028, 0x0102, 'US', us(11)), el(0x0028, 0x0103, 'US', us(0)),
    el(0x7fe0, 0x0010, 'OW', px),
  ]);
}

const upload = (app: FastifyInstance, token: string, patientId: string, body: Buffer, q: string) => app.inject({
  method: 'POST', url: `/v1/clinic/patients/${patientId}/images?${q}`, payload: body,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
});

describe('storage signing', () => {
  it('matches the AWS Signature V4 example (GET object with a range)', () => {
    const h = signV4({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      headers: { Range: 'bytes=0-9' }, payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', now: new Date('2013-05-24T00:00:00Z') });
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });
});

describe('imaging (FR-BRG-02, FR-CLD-01/03)', () => {
  it('reads each format by its content, keeps the original, and makes previews', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Img', last_name: 'One' })).body;

    expect(detectFormat(Buffer.from('solid x\nfacet'), 'crown.stl')).toBe('stl');
    expect(() => detectFormat(Buffer.from('hello world'), 'notes.txt')).toThrow();

    // DICOM: modality IO, 0.05 mm pixels, study date from the file.
    const dcm = makeDicom({ rows: 300, cols: 400 });
    const r1 = await upload(app, t.token, p.id, dcm, 'name=sensor.dcm&teeth=36,37');
    expect(r1.statusCode).toBe(201);
    const a = r1.json();
    expect(a).toMatchObject({ format: 'dicom', kind: 'bitewing', width: 400, height: 300, pixel_spacing_mm: 0.05, teeth: [36, 37], source: 'upload' });
    expect(a.dicom).toMatchObject({ modality: 'IO', manufacturer: 'Acme Sensors', patient_name: 'Test Patient' });
    expect(a.taken_at.slice(0, 10)).toBe('2025-12-01');

    // The preview is a PNG of the same shape; the original comes back byte for byte.
    const prev = await app.inject({ method: 'GET', url: a.urls.preview });
    expect(prev.headers['content-type']).toBe('image/png');
    expect(await sharp(prev.rawPayload).metadata()).toMatchObject({ width: 400, height: 300 });
    const orig = await app.inject({ method: 'GET', url: a.urls.original });
    expect(orig.rawPayload.equals(dcm)).toBe(true);
    expect(orig.headers['content-disposition']).toContain('sensor.dcm');

    // A colour photo and a TIFF panorama.
    const photo = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 200, g: 120, b: 110 } } }).jpeg().toBuffer();
    expect((await upload(app, t.token, p.id, photo, 'name=smile.jpg')).json()).toMatchObject({ format: 'jpeg', kind: 'intraoral_photo' });
    const pano = await sharp({ create: { width: 1200, height: 500, channels: 3, background: '#5a5a5a' } }).toColourspace('b-w').tiff().toBuffer();
    expect((await upload(app, t.token, p.id, pano, 'name=opg.tif')).json()).toMatchObject({ format: 'tiff', kind: 'panoramic' });

    // Same file again, or a retry with the same device id: no second image.
    const again = await upload(app, t.token, p.id, dcm, 'name=sensor-copy.dcm');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: a.id, duplicate: true });
    const png = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#0a0a0a' } }).png().toBuffer();
    const c1 = (await upload(app, t.token, p.id, png, 'name=a.png&client_ref=cam-1-0001')).json();
    expect((await upload(app, t.token, p.id, png, 'name=a.png&client_ref=cam-1-0001')).json()).toMatchObject({ id: c1.id, duplicate: true });

    expect((await owner.get(`/v1/clinic/patients/${p.id}/images`)).body).toHaveLength(4);
    const sub = await owner.get('/v1/clinic/subscription');
    expect(sub.body.usage.storage_gb).toBeGreaterThan(0);

    // Bad links.
    expect((await app.inject({ method: 'GET', url: a.urls.preview.replace(/sig=.*/, 'sig=x') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: a.urls.preview.replace(/exp=\d+/, 'exp=1000') })).statusCode).toBe(403);
  });

  it('keeps measurements, calibration and annotations; removal needs a reason and is audited', async () => {
    const t = await signupClinic(app);
    const owner = client(app, t.token);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Img', last_name: 'Two' })).body;
    const photo = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#ccbbaa' } }).png().toBuffer();
    const img = (await upload(app, t.token, p.id, photo, 'name=x.png')).json();
    const ann = [{ type: 'line', id: 'm1', x1: 10, y1: 10, x2: 110, y2: 10, label: 'root' }, { type: 'text', id: 't1', x: 50, y: 50, label: 'caries?' }];
    const up = await owner.patch(`/v1/clinic/images/${img.id}`, { annotations: ann, pixel_spacing_mm: 0.1, kind: 'periapical', teeth: [21] });
    expect(up.body).toMatchObject({ annotations: ann, pixel_spacing_mm: 0.1, kind: 'periapical', teeth: [21] });
    expect((await owner.patch(`/v1/clinic/images/${img.id}`, { annotations: [{ type: 'circle' }] })).status).toBe(400);

    expect((await owner.del(`/v1/clinic/images/${img.id}`)).status).toBe(400);
    expect((await owner.del(`/v1/clinic/images/${img.id}?reason=wrong%20patient`)).body).toEqual({ ok: true });
    expect((await owner.get(`/v1/clinic/patients/${p.id}/images`)).body).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: img.urls.preview })).statusCode).toBe(404);
    const log = (await owner.get('/v1/clinic/audit?action=image.')).body.map((r: { action: string }) => r.action);
    expect(log).toEqual(expect.arrayContaining(['image.add', 'image.update', 'image.remove']));
  });

  it('a user sees the images of patients in their branches only (FR-CLD-01)', async () => {
    const t = await signupClinic(app, { package: 'pro', branches: 2 });
    const owner = client(app, t.token, t.branchIds[0]);
    const p = (await owner.post('/v1/clinic/patients', { first_name: 'Img', last_name: 'Three' })).body;
    const jpg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const img = (await app.inject({ method: 'POST', url: `/v1/clinic/patients/${p.id}/images?name=a.jpg`, payload: jpg,
      headers: { authorization: `Bearer ${t.token}`, 'x-branch-id': t.branchIds[0], 'content-type': 'image/jpeg' } })).json();
    const other = await staff(app, t.token, 'dentist', t.branchIds[1]);
    const doc = client(app, other.token, t.branchIds[1]);
    expect((await doc.get(`/v1/clinic/patients/${p.id}/images`)).status).toBe(404);
    expect((await doc.get(`/v1/clinic/images/${img.id}`)).status).toBe(404);
  });
});
