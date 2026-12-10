import { errorText } from '../i18n-errors';
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, session } from '../api';
import { useApp } from '../app-context';
import { Icon, LogoMark } from '../icons';
import photo from '../../../../packages/design-system/assets/Photos/treatment-room.jpg';

interface Mfa { mfa_required: true; challenge: string; method: 'totp' | 'sms' | 'email'; to: string | null; can_sms: boolean }
type LoginResult = { token: string } | Mfa;

function AuthFrame({ children, onSubmit }: { children: React.ReactNode; onSubmit: (e: FormEvent) => void }) {
  const { t, locale, setLocale } = useApp();
  return (
    <div className="auth">
      <form className="side" onSubmit={onSubmit}>
        <div className="row">
          <span className="logo grow"><LogoMark /><span>HOLOOL Dental</span></span>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}><Icon name="globe" size="sm" />{t('language')}</button>
        </div>
        {children}
      </form>
      <div className="photo" style={{ backgroundImage: `url(${photo})` }} role="presentation" />
    </div>
  );
}

/** Sign-in, with the second step when the user or the clinic turned on two-factor (FR-SEC-01), and forgotten password (FR-ACC-03). */
export function LoginPage() {
  const { t, locale, reload } = useApp();
  const [step, setStep] = useState<'password' | 'code' | 'forgot' | 'sent'>('password');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState<Mfa | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr('');
    try { await fn(); } catch (e) {
      setErr(e instanceof ApiError ? (e.code === 'unauthorized' ? t('wrongLogin') : errorText(e, locale)) : t('error'));
      if (e instanceof ApiError && ['challenge_expired', 'too_many_attempts'].includes(e.code)) { setStep('password'); setMfa(null); setCode(''); }
    } finally { setBusy(false); }
  };
  const done = async (token: string) => { session.setToken(token); await reload(); };

  if (step === 'code' && mfa) return (
    <AuthFrame onSubmit={(e) => { e.preventDefault(); run(async () => done((await api<{ token: string }>('/auth/login/verify', { method: 'POST', body: { challenge: mfa.challenge, code } })).token)); }}>
      <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('mfaTitle')}</h1>
        <p className="muted">{mfa.method === 'totp' ? t('mfaTotpLead') : <>{t('mfaSentLead')} <bdi dir="ltr">{mfa.to}</bdi></>}</p></div>
      <label className="lbl">{t('mfaCode')}
        <input className="input ltr num" dir="ltr" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus
          style={{ fontSize: 22, letterSpacing: '.3em', textAlign: 'center' }} value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ''))} /></label>
      {err && <div className="banner danger" role="alert">{err}</div>}
      <button className="btn btn-ink" disabled={busy || code.length < 6}>{t('signIn')}</button>
      {(mfa.method !== 'totp' || mfa.can_sms) && (
        <button type="button" className="btn btn-outline" disabled={busy} onClick={() => run(async () => {
          const r = await api<{ method: Mfa['method']; to: string }>('/auth/login/resend', { method: 'POST', body: { challenge: mfa.challenge } });
          setMfa({ ...mfa, ...r }); setCode('');
        })}>{mfa.method === 'totp' ? t('mfaUseSms') : t('mfaResend')}</button>
      )}
      <button type="button" className="btn btn-sm" onClick={() => { setStep('password'); setMfa(null); setCode(''); }}>{t('back')}</button>
    </AuthFrame>
  );

  if (step === 'forgot' || step === 'sent') return (
    <AuthFrame onSubmit={(e) => { e.preventDefault(); run(async () => { await api('/auth/password/forgot', { method: 'POST', body: { login } }); setStep('sent'); }); }}>
      <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('forgotTitle')}</h1><p className="muted">{t('forgotLead')}</p></div>
      <label className="lbl">{t('login')}<input className="input ltr" autoComplete="username" required value={login} onChange={(e) => setLogin(e.target.value)} /></label>
      {step === 'sent' && <div className="banner info" role="status">{t('forgotSent')}</div>}
      {err && <div className="banner danger" role="alert">{err}</div>}
      <button className="btn btn-ink" disabled={busy}>{step === 'sent' ? t('mfaResend') : t('forgotSend')}</button>
      <button type="button" className="btn btn-sm" onClick={() => { setStep('password'); setErr(''); }}>{t('back')}</button>
    </AuthFrame>
  );

  return (
    <AuthFrame onSubmit={(e) => { e.preventDefault(); run(async () => {
      const r = await api<LoginResult>('/auth/login', { method: 'POST', body: { login, password } });
      if ('mfa_required' in r) { setMfa(r); setStep('code'); } else await done(r.token);
    }); }}>
      <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('signIn')}</h1><p className="muted">{t('signInLead')}</p></div>
      <label className="lbl">{t('login')}<input className="input ltr" autoComplete="username" required value={login} onChange={(e) => setLogin(e.target.value)} /></label>
      <label className="lbl">{t('password')}<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      {err && <div className="banner danger" role="alert">{err}</div>}
      <button className="btn btn-ink" disabled={busy}>{t('signIn')}</button>
      <button type="button" className="btn btn-sm" onClick={() => { setStep('forgot'); setErr(''); }}>{t('forgotLink')}</button>
    </AuthFrame>
  );
}

/** The link from the reset message (public, no session). */
export function ResetPasswordPage() {
  const { token = '' } = useParams();
  const { t, locale } = useApp();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [state, setState] = useState<'form' | 'done'>('form');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <AuthFrame onSubmit={async (e) => {
      e.preventDefault(); if (pw !== pw2) { setErr(t('pwMismatch')); return; }
      setBusy(true); setErr('');
      try { await api('/auth/password/reset', { method: 'POST', body: { token, password: pw } }); setState('done'); }
      catch (x) { setErr(x instanceof ApiError ? errorText(x, locale) : t('error')); } finally { setBusy(false); }
    }}>
      <div><h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('resetTitle')}</h1><p className="muted">{state === 'done' ? t('resetDone') : t('resetLead')}</p></div>
      {state === 'form' ? <>
        <label className="lbl">{t('newPassword')}<input className="input" type="password" autoComplete="new-password" minLength={8} required value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        <label className="lbl">{t('repeatPassword')}<input className="input" type="password" autoComplete="new-password" minLength={8} required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
        {err && <div className="banner danger" role="alert">{err}</div>}
        <button className="btn btn-ink" disabled={busy}>{t('save')}</button>
      </> : <Link className="btn btn-ink" to="/">{t('signIn')}</Link>}
    </AuthFrame>
  );
}
