import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, session } from './api';
import { clearOfflineData, flush, type Queued } from './offline';
import { fmtMoney, translate, type Key, type Locale } from './i18n';
import { errorText } from './i18n-errors';

export interface Me {
  user: { id: string; name: string; email: string | null; locale: Locale; is_owner: boolean };
  tenant: { id: string; name: string; kind: 'clinic' | 'partner'; country: 'EG' | 'SA' | 'AE' | 'OTHER'; currency: string; tooth_numbering: 'FDI' | 'ADA'; discount_approval_pct: string };
  subscription: { state: string; access: string; trial_ends_at: string | null; current_period_end: string; past_due_since: string | null; grace_days: number; name_ar: string; name_en: string };
  branch: { id: string; name: string; timezone: string; chairs: number };
  branches: { id: string; name: string }[];
  modules: string[];
  /** Set when a HOLOOL support agent works in the clinic with the owner's consent (FR-ACC-03). */
  support: { userId: string; readOnly: boolean; until: string } | null;
}

interface Ctx {
  me: Me | null;
  locale: Locale;
  t: (k: Key) => string;
  /** Pick the Arabic or English field of a bilingual record. */
  pick: (o: { name_ar?: string; name_en?: string } | null | undefined) => string;
  can: (module: string) => boolean;
  /** Amount in the clinic's currency. */
  money: (n: number | string | null | undefined) => string;
  readOnly: boolean;
  setLocale: (l: Locale) => void;
  setBranch: (id: string) => void;
  reload: () => Promise<void>;
  signOut: () => void;
  toast: (msg: string, err?: boolean) => void;
  fail: (e: unknown) => void;
}

const AppCtx = createContext<Ctx>(null as unknown as Ctx);
export const useApp = () => useContext(AppCtx);

export function AppProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!session.token);
  const [locale, setLocaleState] = useState<Locale>((localStorage.getItem('holool.locale') as Locale) ?? 'ar');
  const [toastMsg, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const [, bump] = useState(0);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    localStorage.setItem('holool.locale', locale);
  }, [locale]);

  const reload = useCallback(async () => {
    if (!session.token) { setMe(null); setLoading(false); return; }
    try {
      const m = await api<Me>('/clinic/me');
      if (session.branch !== m.branch.id) session.setBranch(m.branch.id);
      setMe(m);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'no_branch_access') { session.setBranch(null); return reload(); }
      setMe(null);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { reload(); }, [reload]);
  // FR-OFF-02: send the changes kept offline when the internet is back, and every half minute.
  const userId = me?.user.id ?? null;
  useEffect(() => {
    if (!userId) return;
    const send = async (q: Queued) => {
      const res = await fetch(`/v1${q.path}`, {
        method: q.method, body: q.body !== undefined ? JSON.stringify(q.body) : undefined,
        headers: { 'content-type': 'application/json', 'idempotency-key': q.id, ...(session.token ? { authorization: `Bearer ${session.token}` } : {}), ...(q.branch ? { 'x-branch-id': q.branch } : {}) },
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const go = () => { flush(send, userId); };
    go();
    const h = setInterval(go, 30_000);
    window.addEventListener('holool:flush', go);
    return () => { clearInterval(h); window.removeEventListener('holool:flush', go); };
  }, [userId]);
  useEffect(() => {
    const out = () => { setMe(null); bump((x) => x + 1); };
    window.addEventListener('holool:signed-out', out);
    return () => window.removeEventListener('holool:signed-out', out);
  }, []);

  const t = translate(locale);
  const toast = useCallback((msg: string, err = false) => {
    setToast({ msg, err });
    setTimeout(() => setToast(null), 3200);
  }, []);

  const ctx: Ctx = {
    me, locale, t,
    pick: (o) => (o ? (locale === 'ar' ? o.name_ar : o.name_en) ?? '' : ''),
    can: (m) => !!me?.modules.includes(m),
    money: (n) => fmtMoney(n, locale, me?.tenant.currency),
    readOnly: me?.subscription.access === 'read_only' || !!me?.support?.readOnly,
    setLocale: (l) => { setLocaleState(l); if (me) api('/clinic/me', { method: 'PATCH', body: { locale: l } }).catch(() => {}); },
    setBranch: (id) => { session.setBranch(id); reload(); },
    reload,
    signOut: () => { api('/auth/logout', { method: 'POST', body: {} }).catch(() => {}); clearOfflineData(); session.setToken(null); session.setBranch(null); setMe(null); },
    toast,
    // A change kept for later is not a failure: say so plainly.
    fail: (e) => e instanceof ApiError && e.code === 'offline_queued' ? toast(t('off_queued')) : toast(e instanceof ApiError ? errorText(e, locale) : t('error'), true),
  };

  if (loading) return null;
  return (
    <AppCtx.Provider value={ctx}>
      {children}
      {toastMsg && <div className={`toast ${toastMsg.err ? 'err' : ''}`} role="status">{toastMsg.msg}</div>}
    </AppCtx.Provider>
  );
}
