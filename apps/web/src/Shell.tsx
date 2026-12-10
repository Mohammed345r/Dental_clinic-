import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api';
import { NavLink } from 'react-router-dom';
import { useApp } from './app-context';
import { fmtDate } from './i18n';
import { Icon, LogoMark } from './icons';

interface NavItem { to: string; label: Parameters<ReturnType<typeof useApp>['t']>[0]; icon: string; show: boolean; count?: number | null }

export function Shell({ children }: { children: ReactNode }) {
  const { me, t, can, locale, setLocale, setBranch, signOut } = useApp();
  const [today, setToday] = useState<number | null>(null);
  // Nav count as in the kit: today's appointments next to the schedule.
  useEffect(() => {
    if (me && can('OPS-SCHED')) api<{ today: { total: number } | null }>('/clinic/dashboard').then((d) => setToday(d.today?.total ?? null)).catch(() => setToday(null));
  }, [me?.branch.id]);
  if (!me) return null;
  const owner = me.user.is_owner;
  const nav: NavItem[] = [
    { to: '/', label: 'home', icon: 'home', show: true },
    { to: '/schedule', label: 'schedule', icon: 'appointments', show: can('OPS-SCHED'), count: today },
    { to: '/patients', label: 'patients', icon: 'patients', show: can('PLT-HIS') },
    { to: '/messages', label: 'messages', icon: 'messages', show: can('ENG-REM') },
    { to: '/inventory', label: 'inventory', icon: 'inventory', show: can('OPS-INV') },
    { to: '/team', label: 'users', icon: 'clinic', show: can('PLT-IAM') },
    { to: '/roles', label: 'roles', icon: 'security', show: can('PLT-IAM') },
    { to: '/reports', label: 'reports', icon: 'reports', show: can('IMG-QC') },
  ];
  const ownerNav: NavItem[] = [
    { to: '/settings', label: 'settings', icon: 'settings', show: owner },
    { to: '/subscription', label: 'subscription', icon: 'payments', show: owner },
    { to: '/audit', label: 'audit', icon: 'clinical-records', show: owner },
  ];
  const initials = me.user.name.split(' ').map((s) => s[0]).slice(0, 2).join('');

  return (
    <div className="app">
      <aside className="rail" aria-label="HOLOOL Dental">
        <span className="logo"><LogoMark /><span>HOLOOL Dental</span></span>
        <label className="branch">
          <Icon name="branches" />
          <div className="grow">
            <b>{me.tenant.name}</b>
            {me.branches.length > 1 ? (
              <select aria-label={t('branch')} value={me.branch.id} onChange={(e) => setBranch(e.target.value)}>
                {me.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            ) : <span>{me.branch.name}</span>}
          </div>
        </label>
        <nav style={{ display: 'contents' }}>
          {nav.filter((n) => n.show).map((n) => (
            <NavLink key={n.to} to={n.to} end className={({ isActive }) => `nv ${isActive ? 'active' : ''}`}>
              <Icon name={n.icon} />{t(n.label)}{n.count ? <em className="num">{n.count}</em> : null}
            </NavLink>
          ))}
          {owner && <hr />}
          {ownerNav.filter((n) => n.show).map((n) => (
            <NavLink key={n.to} to={n.to} className={({ isActive }) => `nv ${isActive ? 'active' : ''}`}>
              <Icon name={n.icon} />{t(n.label)}
            </NavLink>
          ))}
        </nav>
        <button className="btn btn-outline btn-sm" style={{ marginTop: 'auto', marginBottom: 8 }} onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}>
          <Icon name="globe" size="sm" />{t('language')}
        </button>
        <div className="me">
          <span className="av sm mint">{initials}</span>
          <NavLink to="/account" className="grow me-link" title={t('myAccount')}><b>{me.user.name}</b><span>{owner ? t('owner') : me.user.email}</span></NavLink>
          <button className="btn btn-sm" title={t('signOut')} aria-label={t('signOut')} onClick={signOut} style={{ padding: '0 8px' }}>
            <Icon name="logout" size="sm" className="flip" />
          </button>
        </div>
      </aside>
      <main className="main">
        {me.support && (
          <div className="banner warning" role="status"><Icon name="support" />
            <span className="grow">{t(me.support.readOnly ? 'supportBannerRead' : 'supportBannerFull')} <b>{fmtDate(me.support.until, locale)} {new Date(me.support.until).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}</b></span>
          </div>
        )}
        <SubscriptionBanner />
        {children}
      </main>
    </div>
  );
}

/** 3.4: trial countdown, past-due grace banner, suspended read-only notice. */
function SubscriptionBanner() {
  const { me, t, locale } = useApp();
  const s = me!.subscription;
  if (s.state === 'suspended') return <div className="banner danger" role="alert"><Icon name="security" /><span className="grow">{t('suspended')}</span></div>;
  if (s.state === 'past_due' && s.past_due_since) {
    const until = new Date(new Date(s.past_due_since).getTime() + s.grace_days * 86_400_000);
    return <div className="banner warning" role="alert"><Icon name="payments" /><span className="grow">{t('pastDue')} <b>{fmtDate(until, locale)}</b></span></div>;
  }
  if (s.state === 'trial' && s.trial_ends_at) {
    return <div className="banner info"><Icon name="calendar-check" /><span className="grow">{t('trialEnds')} <b>{fmtDate(s.trial_ends_at, locale)}</b></span></div>;
  }
  return null;
}

export function PageTop({ title, sub, action }: { title: string; sub?: string; action?: ReactNode }) {
  return (
    <header className="top">
      <div className="grow"><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      {action}
    </header>
  );
}

export function Dialog({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="dialog" style={wide ? { width: 'min(920px, 100%)' } : undefined} role="dialog" aria-modal="true" aria-label={title}>
        <h2 className="card-t">{title}</h2>
        {children}
      </div>
    </div>
  );
}
