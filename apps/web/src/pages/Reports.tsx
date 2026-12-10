import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { PageTop } from '../Shell';

interface QcRow { branch_id: string; branch: string; operator_id: string | null; operator: string; images: number; flagged: number; retaken: number; retake_rate: number }

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Clinic reports. FR-IQC-02: radiograph retakes per operator and branch. */
export function ReportsPage() {
  const { t, fail, can } = useApp();
  const [range, setRange] = useState({ from: iso(new Date(Date.now() - 30 * 86_400_000)), to: iso(new Date()) });
  const [qc, setQc] = useState<QcRow[] | null>(null);
  useEffect(() => {
    if (!can('IMG-QC')) return;
    api<QcRow[]>(`/clinic/imaging/quality?from=${range.from}&to=${range.to}T23:59:59`).then(setQc).catch(fail);
  }, [range.from, range.to]);

  return (
    <>
      <PageTop title={t('reports')} action={
        <div className="row" style={{ gap: 8 }}>
          <input className="input" type="date" value={range.from} max={range.to} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label={t('from')} />
          <input className="input" type="date" value={range.to} min={range.from} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label={t('to')} />
        </div>} />
      {can('IMG-QC') && (
        <section className="card stack" aria-labelledby="qc-t">
          <h2 className="card-t" id="qc-t">{t('qc_title')}</h2>
          {qc && !qc.length && <p className="muted" style={{ margin: 0 }}>{t('qc_empty')}</p>}
          {qc && qc.length > 0 && (
            <table className="tbl">
              <thead><tr><th>{t('qc_operator')}</th><th>{t('branch')}</th><th className="num">{t('qc_images')}</th><th className="num">{t('qc_flagged')}</th><th className="num">{t('qc_retaken')}</th><th>{t('qc_rate')}</th></tr></thead>
              <tbody>{qc.map((r) => (
                <tr key={`${r.branch_id}-${r.operator_id}`}>
                  <td>{r.operator}</td><td className="muted">{r.branch}</td>
                  <td className="num">{r.images}</td><td className="num">{r.flagged}</td><td className="num">{r.retaken}</td>
                  <td><div className="row" style={{ gap: 8 }}>
                    <div className="meter" style={{ width: 90 }}><i style={{ width: `${Math.min(100, r.retake_rate)}%` }} /></div>
                    <span className={`num ${r.retake_rate >= 15 ? 'danger-t' : ''}`}>{r.retake_rate}%</span>
                  </div></td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}
    </>
  );
}
