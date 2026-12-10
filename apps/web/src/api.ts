export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) { super(message); }
}

// FR-ACC-03: the admin console opens a support session in its own tab with #support=<token>.
// It lives in this tab only (sessionStorage), so the owner's own sign-in on this browser is untouched.
const hash = new URLSearchParams(location.hash.slice(1)).get('support');
if (hash) { sessionStorage.setItem('holool.support', hash); history.replaceState(null, '', location.pathname + location.search); }
const supportTab = !!sessionStorage.getItem('holool.support');
let token: string | null = supportTab ? sessionStorage.getItem('holool.support') : localStorage.getItem('holool.token');
let branchId: string | null = localStorage.getItem('holool.branch');

export const session = {
  get token() { return token; },
  get support() { return supportTab; },
  setToken(t: string | null) {
    token = t;
    const store = supportTab ? sessionStorage : localStorage, key = supportTab ? 'holool.support' : 'holool.token';
    t ? store.setItem(key, t) : store.removeItem(key);
  },
  get branch() { return branchId; },
  setBranch(b: string | null) { branchId = b; b ? localStorage.setItem('holool.branch', b) : localStorage.removeItem('holool.branch'); },
};

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(branchId ? { 'x-branch-id': branchId } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) {
    if (res.status === 401) { session.setToken(null); window.dispatchEvent(new Event('holool:signed-out')); }
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText, data?.details);
  }
  return data as T;
}
