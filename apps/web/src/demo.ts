/**
 * View-only demo that opens as one HTML file with no server (`pnpm --filter @holool/web build:demo`).
 * Answers /v1 requests from data recorded on the demo clinic; changes are refused politely.
 */
import data from './demo-data.json';

export const DEMO = true;

// Previews that sandbox the page (no storage) get an in-memory store instead, so the demo still opens.
for (const name of ['localStorage', 'sessionStorage'] as const) {
  let ok = false;
  try { window[name].setItem('holool.probe', '1'); window[name].removeItem('holool.probe'); ok = true; } catch { /* sandboxed */ }
  if (!ok) {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } };
    Object.defineProperty(window, name, { value: store, configurable: true });
  }
}

type Rec = { s: number; b: string };
const rec = data.rec as Record<string, Rec>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const shape = (p: string) => p.replace(UUID, ':id');
const byPath = new Map<string, Rec>();
const byShape = new Map<string, Rec>();
for (const [k, v] of Object.entries(rec)) {
  if (v.s >= 400) continue;
  const [m, url] = k.split(' ');
  const path = url.split('?')[0];
  if (!byPath.has(`${m} ${path}`)) byPath.set(`${m} ${path}`, v);
  if (!byShape.has(`${m} ${shape(path)}`)) byShape.set(`${m} ${shape(path)}`, v);
}

// Signed in from the start, as the clinic owner and as the HOLOOL admin.
if (!localStorage.getItem('holool.demo')) {
  localStorage.setItem('holool.demo', '1');
  localStorage.setItem('holool.token', data.token!);
  localStorage.setItem('holool.branch', data.branch!);
  localStorage.setItem('holool.admin.token', data.adminToken!);
  if (!localStorage.getItem('holool.locale')) localStorage.setItem('holool.locale', 'ar');
}

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(raw, 'http://demo.local');
  if (!u.pathname.startsWith('/v1/')) return realFetch(input, init);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const path = u.pathname.slice(3);
  await new Promise((r) => setTimeout(r, 60));
  const hit = rec[`${method} ${path}${u.search}`] ?? byPath.get(`${method} ${path}`) ?? byShape.get(`${method} ${shape(path)}`);
  if (hit) return json(hit.s, hit.b);
  if (method === 'GET') return json(404, { error: 'demo_missing', message: 'Not part of this demo' });
  if (path.endsWith('/logout')) return json(200, { ok: true });
  return json(403, { error: 'demo_read_only', message: 'This is a view-only demo: changes are not saved' });
};

/** A thin bar that says what this is. */
export function demoBanner() {
  const bar = document.createElement('div');
  bar.className = 'demo-bar';
  const ar = (localStorage.getItem('holool.locale') ?? 'ar') === 'ar';
  bar.textContent = ar ? `نسخة عرض بدون سيرفر — بيانات عيادة الديمو بتاريخ ${data.recordedOn}، والتعديلات مش بتتحفظ` : `View-only demo without a server — demo clinic data from ${data.recordedOn}; changes are not saved`;
  document.body.prepend(bar);
}
