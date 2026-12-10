import { useEffect, useState } from 'react';
import { api, session } from '../api';
import { useApp } from '../app-context';
import { PageTop } from '../Shell';

interface Entry { id: number; at: string; actor_kind: string; action: string; entity: string; entity_id: string | null; reason: string | null; via_support: string | null }

/** FR-SEC-03: the owner searches and exports the audit log. */
export function AuditPage() {
  const { t, locale, fail } = useApp();
  const [rows, setRows] = useState<Entry[]>([]);
  const [action, setAction] = useState('');
  const load = (a = action) => api<Entry[]>(`/clinic/audit?limit=200${a ? `&action=${encodeURIComponent(a)}` : ''}`).then(setRows).catch(fail);
  useEffect(() => { load(''); }, []);

  async function exportCsv() {
    const res = await fetch(`/v1/clinic/audit?format=csv&limit=1000`, { headers: { authorization: `Bearer ${session.token}` } });
    const url = URL.createObjectURL(await res.blob());
    Object.assign(document.createElement('a'), { href: url, download: 'holool-audit.csv' }).click();
    URL.revokeObjectURL(url);
  }

  const fmt = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <>
      <PageTop title={t('audit')} action={<button className="btn btn-outline" onClick={exportCsv}>{t('exportCsv')}</button>} />
      <div className="card stack">
        <form onSubmit={(e) => { e.preventDefault(); load(); }}>
          <input className="input ltr" placeholder="patient. / role. / user." value={action} onChange={(e) => setAction(e.target.value)} aria-label={t('action')} />
        </form>
        <table className="tbl">
          <thead><tr><th>{t('when')}</th><th>{t('action')}</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td className="small ltr" style={{ whiteSpace: 'nowrap' }}>{fmt.format(new Date(r.at))}</td>
              <td><span className="chip ltr">{r.action}</span> <span className="muted small">{r.actor_kind}</span>{r.via_support && <> <span className="chip chip-warning">{t('viaSupport')}</span></>}</td>
              <td className="small muted">{r.reason}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </>
  );
}
