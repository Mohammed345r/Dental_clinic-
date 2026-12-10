/** Ortho and aligner contracts (FRD 11.8, RCM-ORTHO): contract value, down payment and instalments with the balance per case. */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import { Stat } from '../../ui';

interface Contract {
  id: string; number: string; kind: 'braces' | 'aligners'; title: string; status: 'active' | 'completed' | 'cancelled'; dentist_name: string;
  contract_value: number; down_payment: number; instalments: number; months: number; start_date: string; ended_on: string | null;
  billed: number; paid: number; balance: number; due_now: number; recognised: number; deferred: number; scheduled: number;
  instalments_list: { seq: number; due_date: string; amount: number; billed: boolean }[];
}
const OS_TONE = { active: 'chip-blue', completed: 'chip-mint', cancelled: '' } as const;

export function OrthoTab({ patientId }: { patientId: string }) {
  const { t, locale, money, fail, toast, readOnly } = useApp();
  const [list, setList] = useState<Contract[] | null>(null);
  const [creating, setCreating] = useState(false);
  const load = () => api<Contract[]>(`/clinic/patients/${patientId}/ortho`).then(setList).catch(fail);
  useEffect(() => { load(); }, [patientId]);
  const end = async (c: Contract, status: 'completed' | 'cancelled') => {
    try { await api(`/clinic/ortho/${c.id}/status`, { method: 'POST', body: { status } }); toast(t('saved')); load(); } catch (e) { fail(e); }
  };
  return (
    <div className="stack">
      <div className="row"><span className="grow" />{!readOnly && <button className="btn btn-ink" onClick={() => setCreating(true)}><Icon name="plus" size="sm" />{t('or_new')}</button>}</div>
      {list?.length === 0 && <div className="card empty">{t('or_none')}</div>}
      {list?.map((c) => (
        <section key={c.id} className="card stack">
          <div className="hd-row">
            <h2 className="card-t">{c.title}</h2>
            <span className="chip">{t(`or_kind_${c.kind}` as Key)}</span>
            <span className={`chip ${OS_TONE[c.status]}`}>{t(`os_${c.status}` as Key)}</span>
            <span className="caption muted"><bdi className="num">{c.number}</bdi> · {c.dentist_name} · {fmtDate(c.start_date, locale)} · {c.months} {t('py_months')}</span>
          </div>
          <div className="kv">
            <Stat label={t('or_value')} value={money(c.contract_value)} />
            <Stat label={t('or_paid')} value={money(c.paid)} tone="success" />
            <Stat label={t('or_balance')} value={money(c.balance)} />
            <Stat label={t('or_dueNow')} value={money(c.due_now)} tone={c.due_now > 0 ? 'danger' : undefined} />
          </div>
          <div className="row small muted"><span>{t('or_billed')} <b className="num">{money(c.billed)}</b></span><span>· {t('or_recognised')} <b className="num">{money(c.recognised)}</b></span><span>· {t('or_deferred')} <b className="num">{money(c.deferred)}</b></span></div>
          <details>
            <summary className="small">{t('or_schedule')} ({c.instalments_list.length})</summary>
            <table className="tbl"><tbody>{c.instalments_list.map((i) => (
              <tr key={i.seq}>
                <td className="small">{i.seq === 0 ? t('or_down_short') : `#${i.seq}`}</td>
                <td className="small muted">{fmtDate(i.due_date, locale)}</td>
                <td className="end num">{money(i.amount)}</td>
                <td className="end">{i.billed ? <span className="chip chip-mint">{t('or_billed')}</span> : null}</td>
              </tr>
            ))}</tbody></table>
          </details>
          {!readOnly && c.status === 'active' && (
            <div className="row end">
              <button className="btn btn-outline danger-t" onClick={() => end(c, 'cancelled')}>{t('or_cancel')}</button>
              <button className="btn btn-outline" onClick={() => end(c, 'completed')}><Icon name="check" size="sm" />{t('or_complete')}</button>
            </div>
          )}
        </section>
      ))}
      {creating && <NewContract patientId={patientId} onClose={() => setCreating(false)} onDone={() => { setCreating(false); load(); }} />}
    </div>
  );
}

function NewContract({ patientId, onClose, onDone }: { patientId: string; onClose: () => void; onDone: () => void }) {
  const { t, money, fail, toast } = useApp();
  const [x, setX] = useState({ kind: 'braces', title: '', contract_value: '', down_payment: '', instalments: '12', months: '18', start_date: new Date().toISOString().slice(0, 10) });
  const set = (k: keyof typeof x) => (e: { target: { value: string } }) => setX({ ...x, [k]: e.target.value });
  const value = Number(x.contract_value) || 0, down = Number(x.down_payment) || 0, n = Number(x.instalments) || 0;
  return (
    <Dialog title={t('or_new')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        try {
          await api(`/clinic/patients/${patientId}/ortho`, { method: 'POST', body: { kind: x.kind, title: x.title, contract_value: value, down_payment: down, instalments: n, months: Number(x.months), start_date: x.start_date } });
          toast(t('saved')); onDone();
        } catch (err) { fail(err); }
      }}>
        <div className="row">
          <label className="lbl">{t('or_kind')}<select className="input" value={x.kind} onChange={set('kind')}>
            <option value="braces">{t('or_kind_braces')}</option><option value="aligners">{t('or_kind_aligners')}</option></select></label>
          <label className="lbl grow">{t('or_title')}<input className="input" required minLength={2} value={x.title} onChange={set('title')} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('or_value')}<input className="input num" type="number" min={1} required value={x.contract_value} onChange={set('contract_value')} /></label>
          <label className="lbl grow">{t('or_down')}<input className="input num" type="number" min={0} max={value || undefined} value={x.down_payment} onChange={set('down_payment')} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('or_instalments')}<input className="input num" type="number" min={0} max={120} required value={x.instalments} onChange={set('instalments')} /></label>
          <label className="lbl grow">{t('or_months')}<input className="input num" type="number" min={1} max={120} required value={x.months} onChange={set('months')} /></label>
          <label className="lbl grow">{t('or_start')}<input className="input" type="date" required value={x.start_date} onChange={set('start_date')} /></label>
        </div>
        {value > 0 && n > 0 && <p className="small muted">{t('or_down_short')} {money(down)} + {n} × {money(Math.floor(((value - down) / n) * 100) / 100)}</p>}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}
