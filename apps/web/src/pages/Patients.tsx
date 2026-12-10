import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { Dialog, PageTop } from '../Shell';
import { Icon } from '../icons';

interface Patient { id: string; record_no: string; first_name: string; last_name: string; mobile: string | null; balance?: number }

export function PatientsPage() {
  const { t, me, fail, toast, can, money } = useApp();
  const [params, setParams] = useSearchParams();
  const owing = params.get('owing') === '1' && can('RCM-BILL');
  const [rows, setRows] = useState<Patient[] | null>(null);
  const [q, setQ] = useState(() => params.get('q') ?? '');
  const [adding, setAdding] = useState(false);
  const readOnly = me!.subscription.access === 'read_only';
  const go = useNavigate();

  async function load(query = q) {
    const qs = new URLSearchParams();
    if (query) qs.set('q', query);
    if (owing) qs.set('owing', '1');
    try { setRows(await api<Patient[]>(`/clinic/patients${qs.size ? `?${qs}` : ''}`)); } catch (e) { fail(e); }
  }
  useEffect(() => { load(); }, [me!.branch.id, owing]);
  const show = (o: boolean) => setParams(o ? { owing: '1' } : {}, { replace: true });

  return (
    <>
      <PageTop title={t('patients')} sub={me!.branch.name}
        action={<button className="btn btn-ink" disabled={readOnly} onClick={() => setAdding(true)}><Icon name="plus" size="sm" />{t('addPatient')}</button>} />
      <div className="card stack">
        <div className="row">
          <form className="field grow" role="search" onSubmit={(e) => { e.preventDefault(); load(); }}>
            <Icon name="search" size="sm" />
            <input placeholder={t('search')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('search')} />
          </form>
          {can('RCM-BILL') && (
            <div className="seg" role="tablist">
              <button role="tab" aria-selected={!owing} className={owing ? '' : 'on'} onClick={() => show(false)}>{t('allPatients')}</button>
              <button role="tab" aria-selected={owing} className={owing ? 'on' : ''} onClick={() => show(true)}>{t('owingTitle')}</button>
            </div>
          )}
        </div>
        {rows && rows.length === 0 && <div className="empty">{t('noPatients')}</div>}
        {rows && rows.length > 0 && (
          <table className="tbl">
            <thead><tr><th>{t('recordNo')}</th><th>{t('name')}</th><th>{t('mobile')}</th>{owing && <th>{t('owingOn')}</th>}</tr></thead>
            <tbody>{rows.map((p) => (
              <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => go(`/patients/${p.id}`)}><td className="ltr muted">{p.record_no}</td><td><a href={`/patients/${p.id}`} onClick={(e) => { e.preventDefault(); go(`/patients/${p.id}`); }}><b>{p.first_name} {p.last_name}</b></a></td><td className="ltr">{p.mobile ?? '—'}</td>{owing && <td className="num"><b>{money(p.balance)}</b></td>}</tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {adding && <AddPatient onClose={() => setAdding(false)} onSaved={() => { setAdding(false); toast(t('saved')); load(); }} />}
    </>
  );
}

function AddPatient({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t, locale, fail, me } = useApp();
  const ksa = me!.tenant.country === 'SA';
  const [f, setF] = useState({ first_name: '', last_name: '', mobile: '', nationality: '' });
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      await api('/clinic/patients', { method: 'POST', body: { first_name: f.first_name, last_name: f.last_name, mobile: f.mobile || undefined, locale, nationality: f.nationality || undefined } });
      onSaved();
    } catch (e) { fail(e); } finally { setBusy(false); }
  }
  return (
    <Dialog title={t('addPatient')} onClose={onClose}>
      <form className="form two" onSubmit={submit}>
        <label className="lbl">{t('firstName')}<input className="input" required value={f.first_name} onChange={(e) => setF({ ...f, first_name: e.target.value })} /></label>
        <label className="lbl">{t('lastName')}<input className="input" required value={f.last_name} onChange={(e) => setF({ ...f, last_name: e.target.value })} /></label>
        <label className="lbl" style={{ gridColumn: ksa ? undefined : '1 / -1' }}>{t('mobile')}<input className="input ltr" inputMode="tel" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></label>
        {/* KSA: private dental care for Saudi citizens is zero-rated for VAT. */}
        {ksa && <label className="lbl">{t('nationality')}<select className="input" required value={f.nationality} onChange={(e) => setF({ ...f, nationality: e.target.value })}>
          <option value="" disabled>—</option><option value="SA">{t('nat_SA')}</option><option value="XX">{t('nat_other')}</option></select></label>}
        <div className="row" style={{ gridColumn: '1 / -1', justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy}>{t('addPatient')}</button>
        </div>
      </form>
    </Dialog>
  );
}
