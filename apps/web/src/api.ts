export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) { super(message); }
}

let token: string | null = localStorage.getItem('holool.token');
let branchId: string | null = localStorage.getItem('holool.branch');

export const session = {
  get token() { return token; },
  setToken(t: string | null) { token = t; t ? localStorage.setItem('holool.token', t) : localStorage.removeItem('holool.token'); },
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
