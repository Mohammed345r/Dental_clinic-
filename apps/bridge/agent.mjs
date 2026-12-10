/**
 * HOLOOL Dental device bridge agent (FRD 6.2). No dependencies: Node 20+ only.
 *
 * - Pairs once with a code made in the clinic settings and keeps its own token.
 * - Asks the server every minute which folders to watch (one per device per chair) and reports
 *   how many files it still holds (the heartbeat the clinic sees).
 * - Watches those folders (fs.watch, plus a scan every few seconds, because network shares and some
 *   device software do not raise events). A file is sent once its size stops changing.
 * - The file's SHA-256 is its client_ref, so sending again after a drop or a restart never makes a second
 *   image. While the internet or server is down, or no patient is open at the chair, the file waits and is
 *   retried with backoff; the device's own folder is never changed.
 * - Files that were already in a folder when it was first watched are not sent (they belong to old patients).
 */
import { createHash } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname, platform } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';

export const VERSION = '1.0.0';
export const EXTENSIONS = new Set(['.dcm', '.dicom', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.stl', '.ply', '.obj']);
const MAX_BYTES = 200 * 1024 * 1024;

export function defaultHome() { return process.env.HOLOOL_BRIDGE_HOME ?? join(homedir(), '.holool-bridge'); }

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, file);
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Pair this computer with a clinic: `server` is the clinic's HOLOOL address, `code` the 8 digits from settings. */
export async function pair({ server, code, name = hostname(), home = defaultHome(), fetchImpl = fetch }) {
  const base = server.replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/v1/bridge/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, version: VERSION, os: `${platform()}` }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `Pairing failed (${res.status})`);
  await writeJson(join(home, 'config.json'), { server: base, token: body.token, agent: body.agent, clinic: body.clinic, branch: body.branch });
  return body;
}

export async function createAgent({ home = defaultHome(), fetchImpl = fetch, log = () => {}, now = () => Date.now() } = {}) {
  const cfg = await readJson(join(home, 'config.json'), null);
  if (!cfg?.token) throw new Error('Not paired yet: run "holool-bridge pair <server> <code>" first');
  const stateFile = join(home, 'state.json');
  // seen: path -> { size, mtime, stableSince } ; sent: sha -> image id ; baseline: folder -> true ; pending: path -> { chair, tries, next, error }
  const state = await readJson(stateFile, { baseline: {}, sent: {}, pending: {} });
  const seen = new Map();
  let watches = [];
  let watchers = [];
  let dirty = false;

  const api = async (method, path, body, headers = {}) => {
    const res = await fetchImpl(`${cfg.server}${path}`, { method, body, headers: { authorization: `Bridge ${cfg.token}`, ...headers } });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, body: json };
  };
  const save = async () => { if (dirty) { dirty = false; await writeJson(stateFile, state); } };
  const queued = () => Object.keys(state.pending).length;

  /** Heartbeat + the folders to watch. Returns false when the agent was removed in the clinic. */
  async function refresh() {
    const r = await api('GET', `/v1/bridge/config?queued=${queued()}&version=${VERSION}`);
    if (r.status === 401) { log('error', 'This computer was removed from the clinic; pair it again'); return false; }
    if (r.status !== 200) throw new Error(r.body.message ?? `config ${r.status}`);
    watches = r.body.watches;
    for (const w of watches) {
      if (!state.baseline[w.folder]) {
        // First time we see this folder: what is already there is history, not a new capture.
        for (const f of await listFiles(w.folder)) state.sent[`old:${f}`] = 'baseline';
        state.baseline[w.folder] = true;
        dirty = true;
      }
    }
    await save();
    return true;
  }

  async function listFiles(folder) {
    try {
      const names = await readdir(folder, { withFileTypes: true });
      const out = [];
      for (const d of names) {
        const p = join(folder, d.name);
        if (d.isDirectory()) { out.push(...await listFiles(p)); continue; }
        if (d.isFile() && EXTENSIONS.has(extname(d.name).toLowerCase())) out.push(p);
      }
      return out;
    } catch { return []; }
  }

  /** One pass over every folder: notice new files, wait until they stop growing, then send what is due. */
  async function scanOnce() {
    for (const w of watches) {
      for (const file of await listFiles(w.folder)) {
        if (state.sent[`old:${file}`] || state.pending[file]) continue;
        let st;
        try { st = await stat(file); } catch { continue; }
        const prev = seen.get(file);
        if (!prev || prev.size !== st.size || prev.mtime !== st.mtimeMs) { seen.set(file, { size: st.size, mtime: st.mtimeMs, since: now() }); continue; }
        if (now() - prev.since < 1500) continue;
        if (st.size > MAX_BYTES || st.size === 0) { state.sent[`old:${file}`] = 'skipped'; dirty = true; continue; }
        state.pending[file] = { chair: w.chair, tries: 0, next: 0, taken_at: new Date(st.mtimeMs).toISOString() };
        dirty = true;
      }
    }
    for (const [file, job] of Object.entries(state.pending)) {
      if (job.next > now()) continue;
      await send(file, job);
    }
    await save();
    return { queued: queued() };
  }

  async function send(file, job) {
    let buf;
    try { buf = await readFile(file); } catch { delete state.pending[file]; dirty = true; return; } // gone from the device folder
    const ref = sha256(buf);
    if (state.sent[ref]) { delete state.pending[file]; state.sent[`old:${file}`] = state.sent[ref]; dirty = true; return; }
    const q = new URLSearchParams({ chair: String(job.chair), name: basename(file), client_ref: `sha256:${ref}`, taken_at: job.taken_at });
    let r;
    try {
      r = await api('POST', `/v1/bridge/images?${q}`, buf, { 'content-type': 'application/octet-stream' });
    } catch (e) {
      r = { status: 0, body: { message: String(e?.message ?? e) } };
    }
    if (r.status === 200 || r.status === 201) {
      state.sent[ref] = r.body.id;
      state.sent[`old:${file}`] = r.body.id;
      delete state.pending[file];
      log('info', `Sent ${basename(file)} (chair ${job.chair})`);
    } else if (r.status === 400 || r.status === 413 || r.status === 415 || r.status === 422) {
      // The server will never take this file: do not retry forever.
      state.sent[`old:${file}`] = `rejected:${r.body.error ?? r.status}`;
      delete state.pending[file];
      log('warn', `Rejected ${basename(file)}: ${r.body.message ?? r.status}`);
    } else {
      job.tries += 1;
      job.error = r.body.error ?? (r.status ? String(r.status) : 'offline');
      // No patient open: check again soon. Server or network trouble: back off up to 5 minutes.
      const wait = job.error === 'no_patient_open' ? 5000 : Math.min(300_000, 2000 * 2 ** Math.min(job.tries, 8));
      job.next = now() + wait;
      if (job.tries === 1 || job.tries % 10 === 0) log('warn', `Holding ${basename(file)}: ${r.body.message ?? job.error}`);
    }
    dirty = true;
  }

  function startWatching(onChange) {
    for (const w of watchers) w.close();
    watchers = [];
    for (const w of watches) {
      if (!existsSync(w.folder)) continue;
      try { watchers.push(watch(w.folder, { recursive: true }, onChange)); } catch { /* polling still covers it */ }
    }
  }

  /** Run until stopped: heartbeat every minute, scan every few seconds and on folder events. */
  function run({ scanMs = 3000, heartbeatMs = 60_000 } = {}) {
    let stopped = false;
    let timer = null;
    let busy = false;
    const tick = async () => {
      if (busy || stopped) return;
      busy = true;
      try { await scanOnce(); } catch (e) { log('error', String(e?.message ?? e)); } finally { busy = false; }
    };
    const beat = async () => {
      try {
        if (!(await refresh())) { stop(); return; }
        startWatching(() => { clearTimeout(timer); timer = setTimeout(tick, 1600); });
      } catch (e) { log('warn', `Server not reachable: ${e?.message ?? e}`); }
    };
    const iScan = setInterval(tick, scanMs);
    const iBeat = setInterval(beat, heartbeatMs);
    beat().then(tick);
    function stop() { stopped = true; clearInterval(iScan); clearInterval(iBeat); clearTimeout(timer); for (const w of watchers) w.close(); }
    return stop;
  }

  return { refresh, scanOnce, run, get watches() { return watches; }, get pending() { return { ...state.pending }; }, config: cfg };
}
