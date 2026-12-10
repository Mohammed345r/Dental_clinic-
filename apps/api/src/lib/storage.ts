/**
 * File storage for images, scans and audio. Keys are `<tenant>/<area>/<id>`; nothing outside the API
 * hands out a key, so a file is only reached through a route that checked the tenant and the user.
 * Local folder in development; any S3-compatible store (AWS S3, Cloudflare R2, MinIO) in production,
 * signed with AWS Signature V4 so no SDK is needed.
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { config } from '../config.js';

export interface Storage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

const safe = (key: string) => {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes('..')) throw new Error(`bad storage key ${key}`);
  return key;
};

export function localStorage(root: string): Storage {
  const at = (key: string) => normalize(join(root, safe(key)));
  return {
    async put(key, body) { const p = at(key); await mkdir(dirname(p), { recursive: true }); await writeFile(p, body); },
    get: (key) => readFile(at(key)),
    async remove(key) { await rm(at(key), { force: true }); },
  };
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

/** AWS Signature V4 headers for one request (path-style). Exported for its test vector. */
export function signV4(o: {
  method: string; host: string; path: string; region: string; accessKeyId: string; secretAccessKey: string;
  headers?: Record<string, string>; payloadHash: string; now: Date; service?: string; query?: string;
}) {
  const service = o.service ?? 's3';
  const amzDate = o.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: o.host, 'x-amz-content-sha256': o.payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const canonical = [o.method, o.path.split('/').map(encodeURIComponent).join('/'), o.query ?? '',
    names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), o.payloadHash].join('\n');
  const scope = `${day}/${o.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), o.region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` };
}

export function s3Storage(c = config.s3): Storage {
  const base = new URL(c.endpoint || `https://s3.${c.region}.amazonaws.com`);
  const call = async (method: string, key: string, body?: Buffer, contentType?: string) => {
    const path = `/${c.bucket}/${safe(key)}`;
    const headers = signV4({ method, host: base.host, path, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey,
      headers: contentType ? { 'content-type': contentType } : {}, payloadHash: sha256(body ?? ''), now: new Date() });
    const res = await fetch(new URL(path.split('/').map(encodeURIComponent).join('/'), base), { method, headers, body: body as BodyInit | undefined });
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`storage ${method} ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  };
  return {
    async put(key, body, type) { await call('PUT', key, body, type); },
    async get(key) { return Buffer.from(await (await call('GET', key)).arrayBuffer()); },
    async remove(key) { await call('DELETE', key); },
  };
}

export let storage: Storage = config.s3.bucket ? s3Storage() : localStorage(config.storageDir);
/** Tests swap in a store of their own. */
export function setStorage(s: Storage) { storage = s; }
