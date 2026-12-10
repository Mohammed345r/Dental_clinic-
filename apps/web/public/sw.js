/*
 * HOLOOL Dental offline support (FR-OFF-01). The app shell and the clinic data the user has opened today
 * are answered from the network when it is there and from this device when it is not, so the day's
 * schedule, check-in, charts, notes and payments keep working. Changes made offline wait in the page's
 * queue (src/offline.ts) and are sent again on reconnection.
 *
 * Only clinic API reads are kept: never sign-in, admin, public pages, image files or anything without a
 * session. Each answer is stored under its branch, and the cache is emptied on sign-out.
 */
const SHELL = 'holool-shell-v2';
const API = 'holool-api-v1';
const API_MAX_AGE_H = 36; // yesterday's evening + today

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/'])).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (![SHELL, API].includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => {
  if (e.data === 'holool:clear') e.waitUntil(caches.delete(API));
});

function apiKey(req) {
  const u = new URL(req.url);
  u.searchParams.set('__b', req.headers.get('x-branch-id') || '');
  return u.toString();
}

async function networkFirst(req, cacheName, key) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) {
      const copy = res.clone();
      const headers = new Headers(copy.headers);
      headers.set('x-holool-saved', new Date().toISOString());
      cache.put(key, new Response(await copy.blob(), { status: copy.status, headers }));
    }
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) {
      const saved = Date.parse(hit.headers.get('x-holool-saved') || '');
      if (cacheName !== API || !saved || Date.now() - saved < API_MAX_AGE_H * 3600e3) {
        const headers = new Headers(hit.headers);
        headers.set('x-holool-offline', '1');
        return new Response(await hit.blob(), { status: 200, headers });
      }
    }
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/v1/')) {
    if (!url.pathname.startsWith('/v1/clinic/') || !req.headers.get('authorization')) return;
    e.respondWith(networkFirst(req, API, apiKey(req)));
    return;
  }
  // The single-page app: any page falls back to the cached shell.
  if (req.mode === 'navigate') {
    e.respondWith(networkFirst(req, SHELL, '/').catch(() => caches.match('/')));
    return;
  }
  if (url.pathname.includes('hot-update')) return; // dev server live reload
  e.respondWith(networkFirst(req, SHELL, req.url));
});
