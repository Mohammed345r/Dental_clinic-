/** The patient app's own session: a separate token, so a clinic user's sign-in on the same browser is untouched. */
import { ApiError } from '../api';

const KEY = 'holool.ptoken';
let token: string | null = localStorage.getItem(KEY);

export const psession = {
  get token() { return token; },
  set(t: string | null) { token = t; t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); },
};

export async function papi<T = any>(path: string, init: { method?: string; body?: unknown; raw?: Blob; name?: string } = {}): Promise<T> {
  const method = init.method ?? (init.body !== undefined || init.raw ? 'POST' : 'GET');
  let res: Response;
  try {
    res = await fetch(`/v1/patient${path}`, {
      method,
      headers: {
        ...(init.raw ? { 'content-type': init.raw.type || 'application/octet-stream' } : init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    });
  } catch { throw new ApiError(0, 'offline', 'No internet connection'); }
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) {
    if (res.status === 401 && token) { psession.set(null); window.dispatchEvent(new Event('holool:patient-out')); }
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText, data?.details);
  }
  return data as T;
}

/** A file kept on the account, fetched with the session (it is not a public link). */
export async function pfile(path: string) {
  const res = await fetch(`/v1/patient${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, 'error', res.statusText);
  return URL.createObjectURL(await res.blob());
}

export interface Profile {
  id: string; clinic: string; slug: string; currency: string; relation: 'self' | 'family'; is_payer: boolean; share_medical: boolean;
  name: string; first_name: string; record_no: string; birth_date: string | null; features: string[]; read_only: boolean;
}
export interface Me { account: { id: string; mobile: string; name: string | null; locale: 'ar' | 'en' }; profiles: Profile[] }
export interface PVisit {
  id: string; clinic: string; branch: string; timezone: string; dentist: string; starts_at: string; ends_at: string;
  procedure_ar: string | null; procedure_en: string | null; status: string; reschedule_requested: boolean; can_change?: boolean;
}
