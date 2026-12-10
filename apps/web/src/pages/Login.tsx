import { errorText } from '../i18n-errors';
import { useState, type FormEvent } from 'react';
import { api, ApiError, session } from '../api';
import { useApp } from '../app-context';
import { Icon, LogoMark } from '../icons';
import photo from '../../../../packages/design-system/assets/Photos/treatment-room.jpg';

export function LoginPage() {
  const { t, locale, setLocale, reload } = useApp();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const r = await api<{ token: string }>('/auth/login', { method: 'POST', body: { login, password } });
      session.setToken(r.token);
      await reload();
    } catch (e) {
      setErr(e instanceof ApiError ? errorText(e, locale) : t('error'));
    } finally { setBusy(false); }
  }

  return (
    <div className="auth">
      <form className="side" onSubmit={submit}>
        <div className="row">
          <span className="logo grow"><LogoMark /><span>HOLOOL Dental</span></span>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}><Icon name="globe" size="sm" />{t('language')}</button>
        </div>
        <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('signIn')}</h1><p className="muted">{t('signInLead')}</p></div>
        <label className="lbl">{t('login')}<input className="input ltr" autoComplete="username" required value={login} onChange={(e) => setLogin(e.target.value)} /></label>
        <label className="lbl">{t('password')}<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {err && <div className="banner danger" role="alert">{err}</div>}
        <button className="btn btn-ink" disabled={busy}>{t('signIn')}</button>
      </form>
      <div className="photo" style={{ backgroundImage: `url(${photo})` }} role="presentation" />
    </div>
  );
}
