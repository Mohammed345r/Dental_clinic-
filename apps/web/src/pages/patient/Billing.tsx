/** Patient account (FR-BIL-01..03): balance, split payments into the open cash shift, invoices and credit notes. */
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import { Stat } from '../../ui';
import type { Patient } from '../PatientFile';

interface Account {
  charges: { id: string; description: string; name_ar: string | null; name_en: string | null; tooth: string | null; amount: number; posted_at: string; invoice_id: string | null }[];
  receipts: { id: string; number: string; total: number; received_at: string; received_by: string; payments: { method: string; amount: string; reference: string | null }[] }[];
  invoices: { id: string; number: string; kind: 'invoice' | 'credit_note'; total: number; reason: string | null; original_invoice_id: string | null; issued_at: string }[];
  totals: { charged: number; credited: number; paid: number; balance: number };
}
interface Shift { id: string; opened_at: string; opening_float: string }
const METHODS = ['cash', 'card', 'bank_transfer', 'local_wallet'] as const;

export function BillingTab({ patient }: { patient: Patient }) {
  const { t, locale, money, pick, fail, toast, readOnly } = useApp();
  const [acc, setAcc] = useState<Account | null>(null);
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  const [collecting, setCollecting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [crediting, setCrediting] = useState<Account['invoices'][number] | null>(null);

  const load = () => Promise.all([
    api<Account>(`/clinic/patients/${patient.id}/account`).then(setAcc),
    api<Shift | null>('/clinic/shifts/current').then((s) => setShift(s || null)),
  ]).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

  async function post(path: string, body: unknown) {
    try { await api(path, { method: 'POST', body }); toast(t('saved')); load(); return true; } catch (e) { fail(e); return false; }
  }
  if (!acc) return null;
  const uninvoiced = acc.charges.filter((c) => !c.invoice_id);
  const credited = (id: string) => acc.invoices.filter((i) => i.original_invoice_id === id).reduce((s, i) => s + i.total, 0);

  return (
    <div className="grid">
      <section className="card stack" style={{ gridColumn: 'span 8' }}>
        <div className="kv">
          <Stat label={t('charged')} value={money(acc.totals.charged)} />
          <Stat label={t('paid')} value={money(acc.totals.paid)} />
          <Stat label={t('credited')} value={money(acc.totals.credited)} />
          <Stat label={t('balance')} value={money(acc.totals.balance)} tone={acc.totals.balance > 0 ? 'danger' : 'success'} />
        </div>

        <div className="domain">
          <div className="row"><h3 className="grow">{t('charges')}</h3>
            {!readOnly && uninvoiced.length > 0 && <button className="btn btn-sm btn-outline" onClick={() => post(`/clinic/patients/${patient.id}/invoices`, {})}>{t('invoice')} ({uninvoiced.length})</button>}
          </div>
          {acc.charges.length === 0 ? <div className="muted small">{t('nothingYet')}</div> : (
            <table className="tbl"><tbody>{acc.charges.map((c) => (
              <tr key={c.id}>
                <td className="muted small" style={{ width: 120, whiteSpace: 'nowrap' }}>{fmtDate(c.posted_at, locale)}</td>
                <td>{c.name_ar ? pick({ name_ar: c.name_ar, name_en: c.name_en ?? c.description }) : c.description}{c.tooth && <span className="num muted"> · {c.tooth}</span>}</td>
                <td>{!c.invoice_id && <span className="chip chip-warning">{t('uninvoiced')}</span>}</td>
                <td className="end num">{money(c.amount)}</td>
              </tr>
            ))}</tbody></table>
          )}
        </div>

        <div className="domain">
          <h3>{t('invoices')}</h3>
          {acc.invoices.length === 0 ? <div className="muted small">{t('nothingYet')}</div> : (
            <table className="tbl"><tbody>{acc.invoices.map((i) => (
              <tr key={i.id}>
                <td className="muted small" style={{ width: 120, whiteSpace: 'nowrap' }}>{fmtDate(i.issued_at, locale)}</td>
                <td className="num">{i.number}</td>
                <td>{i.kind === 'credit_note' ? <span className="chip chip-violet">{t('creditNote')}</span> : null}{i.reason && <span className="muted small"> {i.reason}</span>}</td>
                <td className="end num">{i.kind === 'credit_note' ? '−' : ''}{money(i.total)}</td>
                <td className="end">{!readOnly && i.kind === 'invoice' && credited(i.id) < i.total &&
                  <button className="btn btn-sm btn-outline" onClick={() => setCrediting(i)}>{t('creditNote')}</button>}</td>
              </tr>
            ))}</tbody></table>
          )}
        </div>

        <div className="domain">
          <h3>{t('receipts')}</h3>
          {acc.receipts.length === 0 ? <div className="muted small">{t('nothingYet')}</div> : (
            <table className="tbl"><tbody>{acc.receipts.map((r) => (
              <tr key={r.id}>
                <td className="muted small" style={{ width: 120, whiteSpace: 'nowrap' }}>{fmtDate(r.received_at, locale)}</td>
                <td className="num">{r.number}</td>
                <td className="small">{r.payments.map((p) => `${t(`m_${p.method}` as Key)} ${money(p.amount)}`).join(' + ')}<span className="muted"> · {r.received_by}</span></td>
                <td className="end num">{money(r.total)}</td>
              </tr>
            ))}</tbody></table>
          )}
        </div>
      </section>

      <aside className="stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
        <div className="card stack">
          <h2 className="card-t">{t('shift')}</h2>
          {shift === null && <>
            <div className="muted small">{t('shiftClosed')}</div>
            {!readOnly && <OpenShift onOpen={(f) => post('/clinic/shifts/open', { opening_float: f })} />}
          </>}
          {shift && <>
            <div className="small">{t('shiftOpenSince')} <b>{new Date(shift.opened_at).toLocaleTimeString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' })}</b></div>
            <div className="row">
              <button className="btn btn-ink grow" disabled={readOnly} onClick={() => setCollecting(true)}><Icon name="payments" size="sm" />{t('collect')}</button>
              <button className="btn btn-outline" disabled={readOnly} onClick={() => setClosing(true)}>{t('closeShift')}</button>
            </div>
          </>}
        </div>
      </aside>

      {collecting && <CollectDialog balance={acc.totals.balance} onClose={() => setCollecting(false)}
        onSubmit={async (payments) => { if (await post(`/clinic/patients/${patient.id}/receipts`, { payments })) setCollecting(false); }} />}
      {closing && <CloseShiftDialog onClose={() => setClosing(false)} onDone={() => { setClosing(false); load(); }} />}
      {crediting && <CreditDialog invoice={crediting} max={crediting.total - credited(crediting.id)} onClose={() => setCrediting(null)}
        onSubmit={async (amount, reason) => { if (await post(`/clinic/invoices/${crediting.id}/credit-note`, { amount, reason })) setCrediting(null); }} />}
    </div>
  );
}

function OpenShift({ onOpen }: { onOpen: (float: number) => void }) {
  const { t } = useApp();
  const [f, setF] = useState(0);
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); onOpen(Number(f) || 0); }}>
      <label className="lbl grow">{t('openingFloat')}<input className="input" type="number" min={0} step="any" value={f} onChange={(e) => setF(Number(e.target.value))} /></label>
      <button className="btn btn-ink" style={{ alignSelf: 'flex-end' }}>{t('openShift')}</button>
    </form>
  );
}

function CollectDialog({ balance, onClose, onSubmit }: { balance: number; onClose: () => void; onSubmit: (p: { method: string; amount: number; reference?: string }[]) => Promise<void> }) {
  const { t, money } = useApp();
  const [lines, setLines] = useState([{ method: 'cash', amount: Math.max(0, balance), reference: '' }]);
  const [busy, setBusy] = useState(false);
  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try { await onSubmit(lines.filter((l) => l.amount > 0).map((l) => ({ method: l.method, amount: Number(l.amount), reference: l.reference || undefined }))); }
    finally { setBusy(false); }
  }
  return (
    <Dialog title={t('collect')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="small muted">{t('balance')}: <b className="num">{money(balance)}</b></div>
        {lines.map((l, i) => (
          <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
            <label className="lbl" style={{ width: 150 }}>{t('method')}
              <select className="input" value={l.method} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, method: e.target.value } : x)))}>
                {METHODS.map((m) => <option key={m} value={m}>{t(`m_${m}` as Key)}</option>)}
              </select></label>
            <label className="lbl grow">{t('amount')}<input className="input" type="number" min={0.01} step="any" required value={l.amount}
              onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))} /></label>
            {l.method !== 'cash' && <label className="lbl grow">{t('reference')}<input className="input ltr" value={l.reference}
              onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, reference: e.target.value } : x)))} /></label>}
            {lines.length > 1 && <button type="button" className="btn btn-sm btn-outline" onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button>}
          </div>
        ))}
        {lines.length < 5 && <button type="button" className="btn btn-sm btn-outline" style={{ alignSelf: 'flex-start' }}
          onClick={() => setLines([...lines, { method: 'card', amount: 0, reference: '' }])}><Icon name="plus" size="sm" />{t('splitAdd')}</button>}
        <div className="acts">
          <span className="grow">{t('total')} <b className="num">{money(total)}</b></span>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || total <= 0}>{t('collect')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function CloseShiftDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t, money, fail } = useApp();
  const [counted, setCounted] = useState(0);
  const [result, setResult] = useState<{ expected_cash: string; counted_cash: string; difference: number; by_method: { method: string; total: number }[] } | null>(null);
  return (
    <Dialog title={t('closeShift')} onClose={result ? onDone : onClose}>
      {!result ? (
        <form className="stack" onSubmit={async (e) => {
          e.preventDefault();
          try { setResult(await api('/clinic/shifts/close', { method: 'POST', body: { counted_cash: Number(counted) || 0 } })); } catch (err) { fail(err); }
        }}>
          <label className="lbl">{t('countedCash')}<input className="input" type="number" min={0} step="any" required value={counted} onChange={(e) => setCounted(Number(e.target.value))} /></label>
          <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('closeShift')}</button></div>
        </form>
      ) : (
        <div className="stack">
          <div className="rows small">
            {result.by_method.map((m) => <div key={m.method}><span className="grow">{t(`m_${m.method}` as Key)}</span><b className="num">{money(m.total)}</b></div>)}
            <div><span className="grow">{t('expected')}</span><b className="num">{money(result.expected_cash)}</b></div>
            <div><span className="grow">{t('countedCash')}</span><b className="num">{money(result.counted_cash)}</b></div>
            <div><span className="grow">{t('difference')}</span><b className="num" style={{ color: result.difference === 0 ? 'var(--success)' : 'var(--danger)' }}>{money(result.difference)}</b></div>
          </div>
          <div className="acts"><button className="btn btn-ink" onClick={onDone}>{t('save')}</button></div>
        </div>
      )}
    </Dialog>
  );
}

function CreditDialog({ invoice, max, onClose, onSubmit }: { invoice: { number: string }; max: number; onClose: () => void; onSubmit: (amount: number, reason: string) => Promise<void> }) {
  const { t } = useApp();
  const [amount, setAmount] = useState(max);
  const [reason, setReason] = useState('');
  return (
    <Dialog title={`${t('creditNote')} · ${invoice.number}`} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); onSubmit(Number(amount), reason); }}>
        <label className="lbl">{t('amount')}<input className="input" type="number" min={0.01} max={max} step="any" required value={amount} onChange={(e) => setAmount(Number(e.target.value))} /></label>
        <label className="lbl">{t('reason')}<input className="input" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink">{t('creditNote')}</button></div>
      </form>
    </Dialog>
  );
}
