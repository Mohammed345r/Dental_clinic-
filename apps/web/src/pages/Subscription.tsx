import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { PageTop } from '../Shell';
import { Icon } from '../icons';

interface Sub {
  state: string; billing_cycle: string; currency: string; trial_ends_at: string | null; renewal_date: string;
  package: { name_ar: string; name_en: string };
  addons: { id: string; code: string; name_ar: string; name_en: string; quantity: number }[];
  limits: Record<string, number | null>; usage: Record<string, number>;
}

const SHOWN = ['branches', 'staff_users', 'chairs', 'active_patients', 'messages'] as const;

/** FR-SUB-05: usage against limits, renewal date, add-ons. */
export function SubscriptionPage() {
  const { t, pick, locale, fail } = useApp();
  const [s, setS] = useState<Sub | null>(null);
  useEffect(() => { api<Sub>('/clinic/subscription').then(setS).catch(fail); }, []);
  if (!s) return null;
  return (
    <>
      <PageTop title={t('subscription')} />
      <div className="grid">
        <div className="card dark c4 stack">
          <span className="caption" style={{ color: 'var(--on-ink-muted)' }}>{t('package')}</span>
          <div className="fig">{pick(s.package)}</div>
          <div className="small" style={{ color: 'var(--on-ink-muted)' }}>{t(`state_${s.state}` as Key)} · {t('renewal')} <span>{fmtDate(s.renewal_date, locale)}</span></div>
        </div>
        <div className="card c8 stack">
          <h2 className="card-t">{t('usage')}</h2>
          {SHOWN.map((k) => {
            const max = s.limits[k];
            const used = s.usage[k] ?? 0;
            const pct = max ? Math.min(100, (used / max) * 100) : 0;
            return (
              <div key={k} className="stack" style={{ gap: 6 }}>
                <div className="row small"><span className="grow">{t(`limit_${k}` as Key)}</span><b className="ltr">{used} / {max === null ? t('unlimited') : max ?? 0}</b></div>
                {max !== null && <div className={`meter ${max !== undefined && used >= max ? 'full' : ''}`}><i style={{ width: `${pct}%` }} /></div>}
              </div>
            );
          })}
        </div>
        <div className="card c12">
          <h2 className="card-t" style={{ marginBottom: 8 }}>{t('addons')}</h2>
          {s.addons.length === 0 ? <p className="muted">{t('noAddons')}</p> : (
            <div className="rows">{s.addons.map((a) => (
              <div key={a.id}><div className="it"><Icon name="ai-spark" /></div><span className="grow">{pick(a)}</span><span className="chip ltr">×{a.quantity}</span></div>
            ))}</div>
          )}
        </div>
      </div>
    </>
  );
}
