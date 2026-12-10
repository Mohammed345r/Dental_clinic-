/** The signed-in user's own security: password and authenticator app (FR-SEC-01, FR-ACC-03). */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { PageTop } from '../Shell';
import { Icon } from '../icons';
import { useQr } from './Print';

export function AccountPage() {
  const { t, me } = useApp();
  return (
    <>
      <PageTop title={t('myAccount')} sub={me!.user.name} />
      <div className="grid">
        <TwoFactorCard />
        <PasswordCard />
      </div>
    </>
  );
}

function TwoFactorCard() {
  const { t, fail, toast } = useApp();
  const [st, setSt] = useState<{ totp: boolean; required: boolean; sms_to: string | null } | null>(null);
  const [setup, setSetup] = useState<{ enroll: string; secret: string; otpauth: string } | null>(null);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [off, setOff] = useState(false);
  const qr = useQr(setup?.otpauth ?? null);
  const load = () => api<typeof st>('/auth/2fa').then(setSt).catch(fail);
  useEffect(() => { load(); }, []);
  if (!st) return null;
  return (
    <section className="card c7 stack" aria-labelledby="tf-t">
      <div className="hd-row"><h2 className="card-t grow" id="tf-t">{t('authApp')}</h2>
        <span className={`chip ${st.totp ? 'chip-mint' : ''}`}>{st.totp ? t('on') : t('off')}</span></div>
      <p className="small muted">{t('authAppLead')}</p>
      {st.required && !st.totp && <div className="banner info">{t('clinicRequires2fa')} {st.sms_to && <bdi dir="ltr">{st.sms_to}</bdi>}</div>}

      {!st.totp && !setup && <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} onClick={() => api<typeof setup>('/auth/2fa/setup', { method: 'POST', body: {} }).then(setSetup).catch(fail)}>{t('authAppStart')}</button>}

      {setup && (
        <form className="row" style={{ alignItems: 'flex-start', gap: 20, flexWrap: 'wrap' }} onSubmit={async (e) => {
          e.preventDefault();
          try { await api('/auth/2fa/enable', { method: 'POST', body: { enroll: setup.enroll, code } }); setSetup(null); setCode(''); toast(t('authAppOn')); load(); } catch (x) { fail(x); }
        }}>
          <div className="sheet-qr" style={{ width: 168, height: 168, padding: 8, background: '#fff', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)' }} dangerouslySetInnerHTML={{ __html: qr }} aria-label={t('authAppScan')} />
          <div className="stack grow" style={{ minWidth: 240 }}>
            <ol className="small" style={{ margin: 0, paddingInlineStart: 18 }}>
              <li>{t('authAppStep1')}</li><li>{t('authAppStep2')}</li><li>{t('authAppStep3')}</li>
            </ol>
            <div className="caption muted">{t('authAppManual')} <code dir="ltr" style={{ wordBreak: 'break-all' }}>{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code></div>
            <label className="lbl">{t('mfaCode')}<input className="input ltr num" dir="ltr" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /></label>
            <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setSetup(null)}>{t('cancel')}</button><button className="btn btn-ink" disabled={code.length !== 6}>{t('authAppConfirm')}</button></div>
          </div>
        </form>
      )}

      {st.totp && !off && <button className="btn btn-outline" style={{ alignSelf: 'flex-start' }} onClick={() => setOff(true)}>{t('authAppTurnOff')}</button>}
      {st.totp && off && (
        <form className="row" onSubmit={async (e) => {
          e.preventDefault();
          try { await api('/auth/2fa/disable', { method: 'POST', body: { password: pw } }); setOff(false); setPw(''); load(); } catch (x) { fail(x); }
        }}>
          <label className="lbl grow">{t('password')}<input className="input" type="password" autoComplete="current-password" required value={pw} onChange={(e) => setPw(e.target.value)} /></label>
          <button type="button" className="btn btn-outline" onClick={() => setOff(false)}>{t('cancel')}</button>
          <button className="btn btn-danger">{t('authAppTurnOff')}</button>
        </form>
      )}
    </section>
  );
}

function PasswordCard() {
  const { t, fail, toast } = useApp();
  const [f, setF] = useState({ current: '', password: '', repeat: '' });
  const [err, setErr] = useState('');
  return (
    <form className="card c5 stack" aria-labelledby="pw-t" onSubmit={async (e) => {
      e.preventDefault(); setErr('');
      if (f.password !== f.repeat) { setErr(t('pwMismatch')); return; }
      try { await api('/auth/password/change', { method: 'POST', body: { current: f.current, password: f.password } }); toast(t('pwChanged')); setF({ current: '', password: '', repeat: '' }); } catch (x) { fail(x); }
    }}>
      <h2 className="card-t" id="pw-t"><Icon name="security" size="sm" /> {t('changePassword')}</h2>
      <label className="lbl">{t('currentPassword')}<input className="input" type="password" autoComplete="current-password" required value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>
      <label className="lbl">{t('newPassword')}<input className="input" type="password" autoComplete="new-password" minLength={8} required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
      <label className="lbl">{t('repeatPassword')}<input className="input" type="password" autoComplete="new-password" minLength={8} required value={f.repeat} onChange={(e) => setF({ ...f, repeat: e.target.value })} /></label>
      {err && <div className="banner danger" role="alert">{err}</div>}
      <p className="caption muted">{t('pwChangeNote')}</p>
      <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }}>{t('save')}</button>
    </form>
  );
}
