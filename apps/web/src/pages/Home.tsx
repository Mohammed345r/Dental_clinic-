import { Link } from 'react-router-dom';
import { useApp } from '../app-context';
import type { Key } from '../i18n';
import { PageTop } from '../Shell';
import { Icon } from '../icons';

export function HomePage() {
  const { me, t, pick, can, locale } = useApp();
  const m = me!;
  const tiles: { to: string; label: Key; icon: string; show: boolean }[] = [
    { to: '/schedule', label: 'schedule', icon: 'appointments', show: can('OPS-SCHED') },
    { to: '/patients', label: 'patients', icon: 'patients', show: can('PLT-HIS') },
    { to: '/team', label: 'users', icon: 'clinic', show: can('PLT-IAM') },
    { to: '/roles', label: 'roles', icon: 'security', show: can('PLT-IAM') },
    { to: '/subscription', label: 'subscription', icon: 'payments', show: m.user.is_owner },
  ];
  return (
    <>
      <PageTop title={`${t('hello')}${locale === 'ar' ? '،' : ','} ${m.user.name}`} sub={`${m.tenant.name} · ${m.branch.name}`} />
      <div className="grid">
        <div className="card mint c4 stack">
          <div className="row"><div className="it" style={{ background: 'var(--surface-000)' }}><Icon name="clinic" /></div><span className="caption muted">{t('package')}</span></div>
          <div className="fig">{pick(m.subscription)}</div>
          <span className="chip chip-blue dot" style={{ alignSelf: 'flex-start', background: 'var(--surface-000)' }}>{t(`state_${m.subscription.state}` as Key)}</span>
        </div>
        <div className="c8 grid" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
          {tiles.filter((x) => x.show).map((x) => (
            <Link key={x.to} to={x.to} className="card row" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="it"><Icon name={x.icon} /></div>
              <b className="grow">{t(x.label)}</b>
              <Icon name="chevron" size="sm" className="flip" />
            </Link>
          ))}
        </div>
      </div>
    </>
  );
}
