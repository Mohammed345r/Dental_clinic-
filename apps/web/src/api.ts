import { enqueue, newKey, queueLabel } from './offline';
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

/** The signed-in user's id, read from the session token (the offline queue is kept per user). */
export function tokenUser(): string | null {
  try { return token ? JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub ?? null : null; } catch { return null; }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown; key?: string } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  // Every change carries a key, so sending it again (lost answer, offline queue) never does it twice (FR-OFF-02).
  const key = method === 'GET' ? undefined : init.key ?? newKey();
  let res: Response;
  try {
    res = await fetch(`/v1${path}`, {
      method,
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(branchId ? { 'x-branch-id': branchId } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch (e) {
    // No network. The day's clinical changes wait on this device (FR-OFF-01); anything else needs the internet.
    const label = key ? queueLabel(method, path) : null;
    const user = tokenUser();
    if (label && user) {
      await enqueue({ id: key!, user, branch: branchId, method, path, body: init.body, label });
      throw new ApiError(0, 'offline_queued', 'Saved on this device; it will be sent when the internet is back');
    }
    throw new ApiError(0, 'offline', 'No internet connection');
  }
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) {
    if (res.status === 401) { session.setToken(null); window.dispatchEvent(new Event('holool:signed-out')); }
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText, data?.details);
  }
  return data as T;
}
