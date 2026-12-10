/**
 * Offline queue (FR-OFF-01/02). When the network is down, the day's changes (check-in and visit status,
 * chart entries, notes, payments) are kept on this device in IndexedDB and sent, in order, when it is back.
 * Every change carries an Idempotency-Key, so a change whose answer was lost is never done twice.
 * A change the server refuses (someone else moved the visit, a shift closed...) becomes a conflict that
 * the user resolves: send it anyway, or drop it.
 */
import { useEffect, useState } from 'react';

export interface Queued {
  id: string; user: string; branch: string | null; method: string; path: string; body: unknown; at: string; label: string;
  state: 'waiting' | 'conflict'; error?: { code: string; message: string; details?: unknown }; tries: number;
}

const QUEUEABLE: [string, RegExp, string][] = [
  ['POST', /^\/clinic\/schedule\/appointments\/[\w-]+\/status$/, 'off_status'],
  ['POST', /^\/clinic\/patients\/[\w-]+\/chart$/, 'off_chart'],
  ['POST', /^\/clinic\/patients\/[\w-]+\/notes$/, 'off_note'],
  ['POST', /^\/clinic\/patients\/[\w-]+\/receipts$/, 'off_payment'],
  ['POST', /^\/clinic\/patients\/[\w-]+\/medical$/, 'off_medical'],
];
export const queueLabel = (method: string, path: string) => QUEUEABLE.find(([m, re]) => m === method && re.test(path))?.[2] ?? null;

export const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

// ── a tiny IndexedDB store
const DB = 'holool-offline', STORE = 'queue';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => res(r.result);
    t.onerror = () => rej(t.error);
  });
}
export const all = async () => ((await tx('readonly', (s) => s.getAll())) as Queued[]).sort((a, b) => a.at.localeCompare(b.at));
const put = (q: Queued) => tx('readwrite', (s) => s.put(q));
const del = (id: string) => tx('readwrite', (s) => s.delete(id));

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

export async function enqueue(q: Omit<Queued, 'state' | 'tries' | 'at'>) {
  await put({ ...q, state: 'waiting', tries: 0, at: new Date().toISOString() });
  changed();
}
export async function drop(id: string) { await del(id); changed(); }

type Sender = (q: Queued) => Promise<{ status: number; body: any }>;
let sending = false;

/** Send what is waiting, oldest first. Stops at the first network failure; a refusal becomes a conflict. */
export async function flush(send: Sender, user: string | null) {
  if (sending || !user || !navigator.onLine) return;
  sending = true;
  try {
    for (const q of await all()) {
      if (q.user !== user || q.state !== 'waiting') continue;
      let r;
      try { r = await send(q); } catch { break; } // still offline
      if (r.status === 401) break;              // signed out: keep everything for after sign-in
      if (r.status >= 500) { await put({ ...q, tries: q.tries + 1 }); break; }
      if (r.status >= 400) await put({ ...q, state: 'conflict', tries: q.tries + 1, error: { code: r.body?.error ?? 'error', message: r.body?.message ?? '', details: r.body?.details } });
      else await del(q.id);
      changed();
    }
  } finally { sending = false; changed(); }
}

/** Retry a conflict: "send anyway" drops what it expected (a new key, since the first try failed). */
export async function retry(q: Queued, force: boolean) {
  const body = force && q.body && typeof q.body === 'object' ? { ...(q.body as object), expected_status: undefined } : q.body;
  await put({ ...q, id: newKey(), body, state: 'waiting', error: undefined });
  await del(q.id);
  changed();
}

export function useOffline() {
  const [online, setOnline] = useState(navigator.onLine);
  const [items, setItems] = useState<Queued[]>([]);
  useEffect(() => {
    const load = () => { all().then(setItems).catch(() => {}); };
    const on = () => { setOnline(true); window.dispatchEvent(new Event('holool:flush')); };
    const off = () => setOnline(false);
    listeners.add(load); load();
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { listeners.delete(load); window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  return { online, items };
}

/**
 * Keep today's patients on this device while online (FR-OFF-01): reading their files once, quietly, lets the
 * service worker answer them later without the internet. Runs at most every 20 minutes per branch.
 */
export function warmToday(patientIds: string[], can: (module: string) => boolean) {
  if (!navigator.serviceWorker?.controller || !navigator.onLine) return;
  const mark = `holool.warm.${localStorage.getItem('holool.branch') ?? ''}`;
  if (Date.now() - Number(localStorage.getItem(mark) ?? 0) < 20 * 60_000) return;
  localStorage.setItem(mark, String(Date.now()));
  // Not /medical: opening it is recorded in the audit log as a read, and nobody read it.
  // Only the parts this person's role opens: the rest would be refused anyway.
  const NEED: Record<string, string> = { '/chart': 'CLN-ODO', '/notes': 'PLT-HIS', '/account': 'RCM-BILL', '/plans': 'TPL-PLAN', '/prescriptions': 'CLN-RX', '/wallet': 'LOY-WALLET' };
  const parts = ['', '/alerts', '/chart', '/notes', '/account', '/plans', '/prescriptions', '/wallet'].filter((p) => !NEED[p] || can(NEED[p]));
  const token = localStorage.getItem('holool.token'), branch = localStorage.getItem('holool.branch');
  const headers: Record<string, string> = { 'x-holool-prefetch': 'offline', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(branch ? { 'x-branch-id': branch } : {}) };
  (async () => {
    for (const id of [...new Set(patientIds)].slice(0, 60)) {
      await Promise.all(parts.map((p) => fetch(`/v1/clinic/patients/${id}${p}`, { headers }).catch(() => {})));
    }
  })();
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
export async function clearOfflineData() {
  navigator.serviceWorker?.controller?.postMessage('holool:clear');
  try { await caches.delete('holool-api-v1'); } catch { /* not available */ }
}
