/** One patient's file: alerts banner on every tab (FR-HIS-02), then medical, notes, chart, perio, images, plans, account, prescriptions, referrals. */
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { MedicalTab } from './patient/Medical';
import { ChartTab } from './patient/Chart';
import { PlansTab } from './patient/Plans';
import { BillingTab } from './patient/Billing';
import { InsuranceTab } from './patient/Insurance';
import { OrthoTab } from './patient/Ortho';
import { LabTab } from './Lab';
import { RxTab } from './patient/Rx';
import { ImagingTab } from './patient/Imaging';
import { PerioTab } from './patient/Perio';
import { NotesTab } from './patient/Notes';
import { ReferralsTab } from './patient/Referrals';
import { RiskTab } from './patient/Risk';
import { AppPanel } from './patient/AppPanel';

export interface Patient {
  id: string; record_no: string; first_name: string; last_name: string; mobile: string | null; email: string | null;
  national_id: string | null; birth_date: string | null; gender: string | null; locale: 'ar' | 'en';
}
export interface Alert { id: string; kind: string; term: string; label: string; severity: string | null; source: string; verified: boolean; alert: string }

const TABS = [
  { key: 'medical', module: 'PLT-HIS' },
  { key: 'notes', module: 'PLT-HIS' },
  { key: 'chart', module: 'CLN-ODO' },
  { key: 'perio', module: 'CLN-PERIO' },
  { key: 'risk', module: ['PRD-CARIES', 'PRD-PERIO', 'PRD-SURG', 'PRD-SYS'] },
  { key: 'imaging', module: 'IMG-CLOUD' },
  { key: 'plans', module: 'TPL-PLAN' },
  { key: 'billing', module: 'RCM-BILL' },
  { key: 'insurance', module: 'RCM-RAILS' },
  { key: 'ortho', module: 'RCM-ORTHO' },
  { key: 'lab', module: 'OPS-LAB' },
  { key: 'rx', module: 'CLN-RX' },
  { key: 'referrals', module: 'CLN-REF' },
] as { key: string; module: string | string[] }[];

export function age(birth: string | null) {
  if (!birth) return null;
  const b = new Date(birth), n = new Date();
  return n.getFullYear() - b.getFullYear() - (n < new Date(n.getFullYear(), b.getMonth(), b.getDate()) ? 1 : 0);
}

export function PatientFilePage() {
  const { id } = useParams<{ id: string }>();
  const { t, can, locale, fail, me } = useApp();
  const [params, setParams] = useSearchParams();
  const [p, setP] = useState<Patient | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [appOpen, setAppOpen] = useState(false);
  const tabs = TABS.filter((x) => (Array.isArray(x.module) ? x.module.some(can) : can(x.module)));
  const tab = (tabs.find((x) => x.key === params.get('tab')) ?? tabs[0])?.key;

  const loadAlerts = useCallback(() => api<Alert[]>(`/clinic/patients/${id}/alerts`).then(setAlerts).catch(() => {}), [id]);
  useEffect(() => {
    api<Patient>(`/clinic/patients/${id}`).then(setP).catch(fail);
    loadAlerts();
  }, [id, me!.branch.id]);

  if (!p) return null;
  const years = age(p.birth_date);
  return (
    <>
      <header className="top">
        <div className="pt-head grow">
          <span className="av">{p.first_name[0]}{p.last_name[0]}</span>
          <div>
            <h1>{p.first_name} {p.last_name}</h1>
            <div className="meta">
              <span className="ltr">{p.record_no}</span>
              {p.mobile && <span className="ltr">{p.mobile}</span>}
              {years !== null && <span>{t('age')}: {years} {t('years')}</span>}
              {p.birth_date && <span>{fmtDate(p.birth_date, locale)}</span>}
            </div>
          </div>
        </div>
        {(can('ENG-BOOK') || can('LOY-FAMILY')) && <button className="btn btn-outline btn-sm" onClick={() => setAppOpen(true)}><Icon name="patients" size="sm" />{t('pa_title')}</button>}
        <Link className="btn btn-outline btn-sm" to="/patients">{t('patients')}</Link>
      </header>
      {appOpen && <AppPanel patient={p} onClose={() => setAppOpen(false)} />}

      {alerts.length > 0 && (
        <div className="alert-bar" role="alert">
          <Icon name="security" />
          <b>{t('alertsTitle')}:</b>
          {alerts.map((a) => (
            <span key={a.id} className="chip" title={a.verified ? undefined : t('unverified')}>
              {t(`al_${a.alert}` as Key) ?? a.alert}: {a.label}{a.verified ? '' : ' *'}
            </span>
          ))}
        </div>
      )}

      <nav className="tabs" role="tablist">
        {tabs.map((x) => (
          <button key={x.key} role="tab" aria-selected={tab === x.key} className={tab === x.key ? 'on' : ''}
            onClick={() => setParams({ tab: x.key }, { replace: true })}>{t(`tab_${x.key}` as Key)}</button>
        ))}
      </nav>

      {tab === 'medical' && <MedicalTab patient={p} onChange={loadAlerts} />}
      {tab === 'chart' && <ChartTab patient={p} />}
      {tab === 'imaging' && <ImagingTab patient={p} />}
      {tab === 'plans' && <PlansTab patient={p} />}
      {tab === 'billing' && <BillingTab patient={p} />}
      {tab === 'insurance' && <InsuranceTab patient={p} />}
      {tab === 'ortho' && <OrthoTab patientId={p.id} />}
      {tab === 'lab' && <LabTab patientId={p.id} />}
      {tab === 'rx' && <RxTab patient={p} onChange={loadAlerts} />}
      {tab === 'notes' && <NotesTab patient={p} />}
      {tab === 'perio' && <PerioTab patient={p} />}
      {tab === 'risk' && <RiskTab patient={p} />}
      {tab === 'referrals' && <ReferralsTab patient={p} />}
    </>
  );
}
