/** Patient account (FR-BIL-01..03): balance, split payments into the open cash shift, invoices and credit notes. */
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import { Stat } from '../../ui';
import { EI_TONE } from '../Tax';
import type { Patient } from '../PatientFile';

interface Account {
  charges: { id: string; description: string; name_ar: string | null; name_en: string | null; tooth: string | null; amount: number; posted_at: string; invoice_id: string | null; insurance_share?: number }[];
  receipts: { id: string; number: string; total: number; received_at: string; received_by: string; payments: { method: string; amount: string; reference: string | null }[] }[];
  invoices: { id: string; number: string; kind: 'invoice' | 'credit_note'; total: number; vat: number; reason: string | null; original_invoice_id: string | null; issued_at: string; einvoice_status: string | null }[];
  totals: { charged: number; credited: number; paid: number; balance: number; insurance?: number };
}
interface Shift { id: string; opened_at: string; opening_float: string }
interface Wallet {
  balance: number; held: number; available: number;
  movements: { id: string; kind: string; amount: number; status: 'posted' | 'pending' | 'rejected'; refund_method: string | null; note: string | null; created_at: string; created_by_name: string; receipt_no: string | null }[];
}
interface PayLink { id: string; amount: number; note: string | null; status: 'open' | 'paid' | 'cancelled' | 'expired'; created_at: string; created_by: string; receipt_number: string | null }
const PL_TONE = { open: 'chip-warning', paid: 'chip-mint', cancelled: '', expired: '' } as const;

export function BillingTab({ patient }: { patient: Patient }) {
  const { t, locale, money, pick, fail, toast, readOnly, can, me } = useApp();
  const hasWallet = can('LOY-WALLET');
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [walletAct, setWalletAct] = useState<'refund' | 'adjust' | null>(null);
  const [acc, setAcc] = useState<Account | null>(null);
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  const [collecting, setCollecting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [crediting, setCrediting] = useState<Account['invoices'][number] | null>(null);
  const hasEinv = can('RCM-EINV');
  const [methods, setMethods] = useState<string[]>(['cash', 'card', 'bank_transfer']);
  const [links, setLinks] = useState<PayLink[]>([]);
  const [linking, setLinking] = useState(false);

  const load = () => Promise.all([
    api<Account>(`/clinic/patients/${patient.id}/account`).then(setAcc),
    api<Shift | null>('/clinic/shifts/current').then((s) => setShift(s || null)),
    hasWallet ? api<Wallet>(`/clinic/patients/${patient.id}/wallet`).then(setWallet) : null,
    hasEinv ? api<PayLink[]>(`/clinic/patients/${patient.id}/payment-links`).then(setLinks) : null,
  ]).catch(fail);
  useEffect(() => { if (hasEinv) api<{ methods: string[] }>('/clinic/settings/tax').then((r) => setMethods(r.methods)).catch(() => undefined); }, []);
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
          {!!acc.totals.insurance && <Stat label={t('ins_share')} value={money(acc.totals.insurance)} />}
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
                <td className="end num">{money(c.amount)}{!!c.insurance_share && <span className="muted small" style={{ display: 'block' }}>{t('ins_share')} {money(c.insurance_share)}</span>}</td>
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
                <td>{i.kind === 'credit_note' ? <span className="chip chip-violet">{t('creditNote')}</span> : null}{i.reason && <span className="muted small"> {i.reason}</span>}
                  {i.einvoice_status && <span className={`chip ${EI_TONE[i.einvoice_status]}`} style={{ marginInlineStart: 6 }}>{t(`eis_${i.einvoice_status}` as Key)}</span>}</td>
                <td className="end num">{i.kind === 'credit_note' ? '−' : ''}{money(i.total)}{i.vat > 0 && <span className="muted small" style={{ display: 'block' }}>{t('vatShort')} {money(i.vat)}</span>}</td>
                <td className="end" style={{ whiteSpace: 'nowrap' }}>
                  <a className="btn btn-sm btn-outline" href={`/print/invoice/${i.id}`} target="_blank" rel="noreferrer" title={t('inv_print')} aria-label={t('inv_print')}><Icon name="clinical-records" size="sm" /></a>
                  {!readOnly && i.kind === 'invoice' && credited(i.id) < i.total &&
                  <button className="btn btn-sm btn-outline" style={{ marginInlineStart: 6 }} onClick={() => setCrediting(i)}>{t('creditNote')}</button>}</td>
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
        {hasEinv && (
          <div className="card stack">
            <div className="row"><h2 className="card-t grow">{t('pl_list')}</h2><Icon name="link" /></div>
            {links.length === 0 ? <div className="muted small">{t('pl_lead')}</div> : (
              <div className="rows small">{links.slice(0, 5).map((l) => (
                <div key={l.id}>
                  <span className="grow">{money(l.amount)}{l.note && <span className="muted"> · {l.note}</span>}
                    <span className="muted" style={{ display: 'block' }}>{fmtDate(l.created_at, locale)} · {l.created_by}{l.receipt_number && <bdi className="num"> · {l.receipt_number}</bdi>}</span></span>
                  <span className={`chip ${PL_TONE[l.status]}`}>{t(`pls_${l.status}` as Key)}</span>
                  {!readOnly && l.status === 'open' && <button className="btn btn-sm btn-outline" title={t('pl_cancel')} aria-label={t('pl_cancel')} onClick={() => post(`/clinic/payment-links/${l.id}/cancel`, {})}>×</button>}
                </div>
              ))}</div>
            )}
            {!readOnly && <button className="btn btn-outline" onClick={() => setLinking(true)}><Icon name="link" size="sm" />{t('pl_send')}</button>}
          </div>
        )}
        {hasWallet && wallet && (
          <div className="card stack">
            <div className="row"><h2 className="card-t grow">{t('wallet')}</h2><Icon name="payments" /></div>
            <div className="fig num">{money(wallet.balance)}</div>
            {wallet.held > 0 && <span className="chip chip-warning" style={{ alignSelf: 'flex-start' }}>{t('walletHeld')} {money(wallet.held)}</span>}
            {wallet.movements.length === 0 ? <div className="muted small">{t('walletEmpty')}</div> : (
              <div className="rows small">{wallet.movements.slice(0, 6).map((m) => (
                <div key={m.id}>
                  <span className="grow">{t(`wk_${m.kind}` as Key)}{m.receipt_no && <span className="muted num"> · {m.receipt_no}</span>}
                    {m.status !== 'posted' && <span className={`chip ${m.status === 'pending' ? 'chip-warning' : 'chip-danger'}`} style={{ marginInlineStart: 6 }}>{t(`ws_${m.status}` as Key)}</span>}
                    <span className="muted" style={{ display: 'block' }}>{fmtDate(m.created_at, locale)} · {m.created_by_name}</span></span>
                  <b className="num" style={{ color: m.amount > 0 ? 'var(--success)' : undefined, textDecoration: m.status === 'rejected' ? 'line-through' : undefined }} dir="ltr">{m.amount > 0 ? '+' : '−'}{money(Math.abs(m.amount))}</b>
                </div>
              ))}</div>
            )}
            {!readOnly && (
              <div className="row">
                <button className="btn btn-sm btn-outline grow" disabled={wallet.available <= 0} onClick={() => setWalletAct('refund')}>{t('walletRefund')}</button>
                {me!.user.is_owner && <button className="btn btn-sm btn-outline" onClick={() => setWalletAct('adjust')}>{t('walletAdjust')}</button>}
              </div>
            )}
          </div>
        )}
      </aside>

      {walletAct && wallet && <WalletDialog kind={walletAct} available={wallet.available} owner={me!.user.is_owner} onClose={() => setWalletAct(null)}
        onSubmit={async (body) => { if (await post(`/clinic/patients/${patient.id}/wallet/${walletAct === 'refund' ? 'refunds' : 'adjustments'}`, body)) setWalletAct(null); }} />}
      {linking && <PayLinkDialog balance={acc.totals.balance} mobile={patient.mobile} onClose={() => setLinking(false)} onDone={() => { setLinking(false); load(); }} patientId={patient.id} />}
      {collecting && <CollectDialog methods={methods} wallet={hasWallet ? wallet?.available ?? 0 : null} balance={acc.totals.balance} onClose={() => setCollecting(false)}
        onSubmit={async (payments) => { if (await post(`/clinic/patients/${patient.id}/receipts`, { payments })) setCollecting(false); }} />}
      {closing && <CloseShiftDialog onClose={() => setClosing(false)} onDone={() => { setClosing(false); load(); }} />}
      {crediting && <CreditDialog invoice={crediting} max={crediting.total - credited(crediting.id)} onClose={() => setCrediting(null)}
        onSubmit={async (amount, reason) => { if (await post(`/clinic/invoices/${crediting.id}/credit-note`, { amount, reason })) setCrediting(null); }} />}
    </div>
  );
}

/** FR-EINV-04: a card payment link for what the patient owes, sent by WhatsApp or SMS, or copied. */
function PayLinkDialog({ patientId, balance, mobile, onClose, onDone }: { patientId: string; balance: number; mobile: string | null; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [amount, setAmount] = useState(Math.max(0, balance) || 0);
  const [note, setNote] = useState('');
  const [send, setSend] = useState<'whatsapp' | 'sms' | ''>(mobile ? 'whatsapp' : '');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={t('pl_send')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try {
          const r = await api<{ url: string }>(`/clinic/patients/${patientId}/payment-links`, { method: 'POST', body: { amount: Number(amount), note: note || undefined, send: send || undefined } });
          if (!send) { await navigator.clipboard?.writeText(r.url).catch(() => undefined); toast(t('pl_copied')); } else toast(t('saved'));
          onDone();
        } catch (err) { fail(err); } finally { setBusy(false); }
      }}>
        <p className="muted small">{t('pl_lead')}</p>
        <label className="lbl">{t('amount')}<input className="input" type="number" min={0.01} step="any" required value={amount} onChange={(e) => setAmount(Number(e.target.value))} /></label>
        <label className="lbl">{t('pl_note')}<input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <label className="lbl">{t('pl_by')}
          <select className="input" value={send} onChange={(e) => setSend(e.target.value as typeof send)}>
            {mobile && <option value="whatsapp">WhatsApp</option>}
            {mobile && <option value="sms">SMS</option>}
            <option value="">{t('pl_none')}</option>
          </select></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink" disabled={busy || amount <= 0}>{t('pl_send')}</button></div>
      </form>
    </Dialog>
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

function CollectDialog({ methods, balance, wallet, onClose, onSubmit }: { methods: string[]; balance: number; wallet: number | null; onClose: () => void; onSubmit: (p: { method: string; amount: number; reference?: string }[]) => Promise<void> }) {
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
                {methods.map((m) => <option key={m} value={m}>{t(`m_${m}` as Key)}</option>)}
                {wallet !== null && wallet > 0 && <option value="patient_wallet">{t('m_patient_wallet')} ({money(wallet)})</option>}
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
        {wallet !== null && total > Math.max(0, balance) + 0.001 && <div className="banner info">{t('overToWallet')} <b className="num">{money(total - Math.max(0, balance))}</b></div>}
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

/** Refund out of the wallet (owner approves; FR-WAL-05) or an owner adjustment. */
function WalletDialog({ kind, available, owner, onClose, onSubmit }: {
  kind: 'refund' | 'adjust'; available: number; owner: boolean; onClose: () => void; onSubmit: (b: unknown) => Promise<void>;
}) {
  const { t, money } = useApp();
  const [amount, setAmount] = useState(kind === 'refund' ? available : 0);
  const [dir, setDir] = useState<1 | -1>(1);
  const [method, setMethod] = useState('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={t(kind === 'refund' ? 'walletRefund' : 'walletAdjust')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { await onSubmit(kind === 'refund' ? { amount: Number(amount), method, note } : { amount: dir * Number(amount), note }); } finally { setBusy(false); }
      }}>
        <div className="small muted">{t('walletAvailable')}: <b className="num">{money(available)}</b></div>
        {kind === 'adjust' && (
          <div className="seg">
            <button type="button" className={dir === 1 ? 'on' : ''} onClick={() => setDir(1)}>{t('walletAdd')}</button>
            <button type="button" className={dir === -1 ? 'on' : ''} onClick={() => setDir(-1)}>{t('walletDeduct')}</button>
          </div>
        )}
        <div className="row">
          <label className="lbl grow">{t('amount')}<input className="input" type="number" min={0.01} max={kind === 'refund' || dir === -1 ? available : undefined} step="any" required value={amount} onChange={(e) => setAmount(Number(e.target.value))} /></label>
          {kind === 'refund' && <label className="lbl" style={{ width: 160 }}>{t('method')}
            <select className="input" value={method} onChange={(e) => setMethod(e.target.value)}>
              {(['cash', 'card', 'bank_transfer'] as const).map((m) => <option key={m} value={m}>{t(`m_${m}` as Key)}</option>)}
            </select></label>}
        </div>
        <label className="lbl">{t('reason')}<input className="input" required minLength={3} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {kind === 'refund' && <div className="banner info">{t(owner ? 'refundOwnerNow' : 'refundNeedsOwner')}</div>}
        <div className="acts">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || amount <= 0}>{kind === 'refund' ? `${t('walletRefund')} ${money(amount)}` : t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}
