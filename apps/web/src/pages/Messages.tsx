import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtTime, type Key } from '../i18n';
import { PageTop } from '../Shell';
import { Icon } from '../icons';

interface Msg {
  id: string; channel: string; template: string; recipient: string; status: string; send_after: string; sent_at: string | null;
  attempts: number; last_error: string | null; body: string | null; patient_id: string; appointment_id: string | null; patient_name: string;
}
interface Log { messages: Msg[]; month: { used: number; limit: number; unlimited: boolean } }

const TONE: Record<string, string> = { pending: 'chip-blue', sent: 'chip-mint', failed: 'chip-danger', cancelled: '', skipped: 'chip-warning' };
// The reply link carries the patient's private token: keep it out of the staff log.
const preview = (body: string) => body.split('\n').filter((l) => !/https?:\/\//.test(l)).join('\n').trim();
const FILTERS = ['', 'pending', 'sent', 'failed'] as const;

/** FR-REM-03: what went out to patients, what is queued, and what failed. */
export function MessagesPage() {
  const { t, locale, me, fail } = useApp();
  const [status, setStatus] = useState('');
  const [log, setLog] = useState<Log | null>(null);
  useEffect(() => { api<Log>(`/clinic/messages${status ? `?status=${status}` : ''}`).then(setLog).catch(fail); }, [status, me!.branch.id]);
  if (!log) return null;
  const { used, limit, unlimited } = log.month;
  const full = !unlimited && used >= limit;
  const tz = me!.branch.timezone;
  return (
    <>
      <PageTop title={t('messages')} action={
        <div className="seg" role="radiogroup" aria-label={t('status')}>
          {FILTERS.map((f) => <button key={f} role="radio" aria-checked={status === f} className={status === f ? 'on' : ''} onClick={() => setStatus(f)}>{f ? t(`ms_${f}` as Key) : t('all')}</button>)}
        </div>
      } />
      {full && <div className="banner danger" role="alert" style={{ marginBottom: 16 }}><Icon name="messages" /><span className="grow">{t('limitHit')}</span></div>}
      <div className="grid">
        <div className="card c4 stack">
          <span className="caption muted">{t('sentThisMonth')}</span>
          <div className="fig num">{used}{!unlimited && <span className="muted" style={{ fontSize: 18 }}> {t('of')} {limit}</span>}</div>
          {!unlimited && <div className={`meter ${full ? 'full' : ''}`}><i style={{ width: `${limit ? Math.min(100, (used / limit) * 100) : 100}%` }} /></div>}
          <span className="caption muted">{t('limit_messages')}</span>
        </div>
        <div className="card c8">
          {log.messages.length === 0 ? <div className="empty"><Icon name="messages" size="lg" /><p>{t('noMessages')}</p></div> : (
            <div className="rows">
              {log.messages.map((m) => {
                const when = m.sent_at ?? m.send_after;
                return (
                  <div key={m.id} style={{ alignItems: 'flex-start' }}>
                    <div className="it"><Icon name={m.template === 'appt_reminder' ? 'notifications' : 'messages'} /></div>
                    <div className="grow stack" style={{ gap: 4, minWidth: 0 }}>
                      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <Link to={`/patients/${m.patient_id}`}><b>{m.patient_name}</b></Link>
                        <span className="small muted">{t(`tp_${m.template}` as Key)}</span>
                        <span className="chip">{t(`ch_${m.channel}` as Key)}</span>
                      </div>
                      {m.body && <p className="small muted" style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{preview(m.body)}</p>}
                      {m.status === 'skipped' && <p className="caption muted">{t('skippedWhy')}</p>}
                      {m.status !== 'skipped' && m.last_error && <p className="caption" style={{ color: 'var(--danger)' }}>{m.last_error === 'limit_reached' ? t('limitReached') : <span className="ltr">{m.last_error}</span>} · {m.attempts} {t('attempts')}</p>}
                    </div>
                    <div className="stack" style={{ gap: 4, alignItems: 'flex-end', flex: 'none' }}>
                      <span className={`chip dot ${TONE[m.status] ?? ''}`}>{t(`ms_${m.status}` as Key)}</span>
                      <span className="caption muted">{m.status === 'pending' ? `${t('scheduledFor')} ` : ''}{fmtDate(when, locale)} · {fmtTime(when, locale, tz)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
