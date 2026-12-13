/**
 * View-only demo that opens as one HTML file with no server (`pnpm --filter @holool/web build:demo`).
 * Four screens recorded on the demo clinic — the clinic, the HOLOOL console, the patient app and the
 * partner lab portal — each with its own sign-in. /v1 requests are answered from what each one saw;
 * changes are refused politely.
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
type Persona = { rec: Record<string, Rec>; token?: string | null; branch?: string | null; ptoken?: string; start?: string };
const P = data.personas as unknown as Record<'clinic' | 'admin' | 'lab' | 'patient' | 'public', Persona>;

export type Screen = 'clinic' | 'admin' | 'patient' | 'lab';
export const demoScreens: { id: Screen; ar: string; en: string; icon: string; route: string }[] = [
  { id: 'clinic', ar: 'العيادة', en: 'Clinic', icon: 'clinic', route: '/' },
  { id: 'admin', ar: 'لوحة حلول', en: 'HOLOOL console', icon: 'settings', route: '/admin/clinics' },
  { id: 'patient', ar: 'تطبيق المريض', en: 'Patient app', icon: 'patients', route: P.patient.start ?? '/app' },
  { id: 'lab', ar: 'بوابة المعمل', en: 'Lab portal', icon: 'tooth', route: '/' },
];
/** The sign-in each screen uses: the clinic and the lab share the staff token slot. */
export function demoSession(s: Screen) {
  const staff = s === 'lab' ? P.lab : P.clinic;
  return { token: staff.token ?? null, branch: staff.branch ?? null, admin: P.admin.token ?? null, ptoken: P.patient.ptoken ?? null };
}

// Signed in everywhere from the start.
const first = demoSession('clinic');
localStorage.setItem('holool.token', first.token!);
localStorage.setItem('holool.branch', first.branch!);
localStorage.setItem('holool.admin.token', first.admin!);
localStorage.setItem('holool.ptoken', first.ptoken!);
if (!localStorage.getItem('holool.locale')) localStorage.setItem('holool.locale', 'ar');
if (!localStorage.getItem('holool.plocale')) localStorage.setItem('holool.plocale', 'ar');

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const shape = (p: string) => p.replace(UUID, ':id');
const index = Object.fromEntries(Object.entries(P).map(([name, p]) => {
  const byPath = new Map<string, Rec>(), byShape = new Map<string, Rec>();
  for (const [k, v] of Object.entries(p.rec)) {
    if (v.s >= 400) continue;
    const path = k.slice(4).split('?')[0];
    if (!byPath.has(path)) byPath.set(path, v);
    if (!byShape.has(shape(path))) byShape.set(shape(path), v);
  }
  return [name, { rec: p.rec, byPath, byShape }];
}));
const who = new Map<string, keyof typeof P>([[P.clinic.token!, 'clinic'], [P.lab.token!, 'lab'], [P.admin.token!, 'admin'], [P.patient.ptoken!, 'patient']]);
const find = (name: keyof typeof P, path: string, search: string) => {
  const x = index[name];
  return x.rec[`GET ${path}${search}`] ?? x.byPath.get(path) ?? x.byShape.get(shape(path));
};

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(raw, 'http://demo.local');
  if (!u.pathname.startsWith('/v1/')) return realFetch(input, init);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const path = u.pathname.slice(3);
  const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '').replace(/^Bearer /, '');
  await new Promise((r) => setTimeout(r, 60));
  if (method === 'GET') {
    const hit = find(who.get(auth) ?? 'public', path, u.search) ?? find('public', path, u.search);
    return hit ? json(hit.s, hit.b) : json(404, { error: 'demo_missing', message: 'Not part of this demo' });
  }
  if (path.endsWith('/logout')) return json(200, { ok: true });
  return json(403, { error: 'demo_read_only', message: 'This is a view-only demo: changes are not saved' });
};

export const demoRecordedOn = data.recordedOn;
export function demoBanner() { document.body.classList.add('demo'); }
