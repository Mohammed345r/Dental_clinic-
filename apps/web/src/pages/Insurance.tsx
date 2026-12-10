/**
 * Insurance desk (FRD 11.3–11.6): every claim and its state, the denial queue with AI-drafted appeals
 * (RCM-DENY), the denial report, the payers with their coverage rules, and the clinic's rail connections.
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';
import { Stat } from '../ui';

export interface ClaimRow {
  id: string; number: string; kind: 'claim' | 'preauth'; status: string; total: number; claimed: number; approved: number | null; paid: number; clean: boolean;
  denial_code: string | null; denial_reason: string | null; appeal_status: string | null; created_at: string; submitted_at: string | null; decided_at: string | null;
  payer_name: string; rail: string; patient_id: string; first_name: string; last_name: string; dentist_name: string | null;
}
interface Issue { code: string; severity: 'error' | 'warning'; item_id: string | null; message: string; fix: string }
interface Item {
  id: string; code: string; category: string; description: string; tooth: string | null; service_date: string; amount: number; claimed: number; approved: number | null;
  denial_code: string | null; image_ids: string[]; images: { id: string; kind: string; taken_at: string; teeth: number[] }[];
}
interface Claim extends ClaimRow {
  items: Item[]; issues: Issue[]; narrative: string | null; narrative_status: 'none' | 'draft' | 'approved'; preauth_ref: string | null; rail_ref: string | null;
  appeal_letter: string | null; member_no: string; payments: { amount: number; reference: string | null; paid_at: string }[]; age_days: number; patient_id: string;
}
interface Denial { id: string; number: string; status: string; claimed: number; approved: number | null; denied: number; denial_code: string | null; denial_reason: string | null; appeal_status: string | null; payer_name: string; patient_id: string; first_name: string; last_name: string; dentist_name: string | null; age_days: number }
export const CS_TONE: Record<string, string> = {
  draft: '', submitted: 'chip-blue', approved: 'chip-mint', partial: 'chip-warning', paid: 'chip-mint', rejected: 'chip-danger', appealed: 'chip-violet', closed: '',
};
const TABS = ['claims', 'denials', 'report', 'payers', 'connection'] as const;

export function InsurancePage() {
  const { t, money, can, me } = useApp();
  const [params, setParams] = useSearchParams();
  const [sum, setSum] = useState<{ receivable: number; drafts: number; waiting: number; denied: number } | null>(null);
  const owner = me!.user.is_owner;
  const tabs = TABS.filter((x) => (x === 'denials' || x === 'report' ? can('RCM-DENY') : x === 'payers' || x === 'connection' ? owner : true));
  const tab = tabs.find((x) => x === params.get('tab')) ?? 'claims';
  const loadSum = () => api<typeof sum>('/clinic/insurance/summary').then(setSum).catch(() => undefined);
  useEffect(() => { loadSum(); }, [tab]);
  const label: Record<(typeof TABS)[number], Key> = { claims: 'ins_claims', denials: 'ins_denials', report: 'ins_report', payers: 'ins_payers', connection: 'ins_connection' };
  return (
    <>
      <header className="top"><div className="grow"><h1>{t('insurance')}</h1><p className="muted small">{t('ins_lead')}</p></div></header>
      {sum && <div className="card kv" style={{ marginBottom: 16 }}>
        <Stat label={t('ins_receivable')} value={money(sum.receivable)} />
        <Stat label={t('ins_drafts')} value={String(sum.drafts)} />
        <Stat label={t('ins_waiting')} value={String(sum.waiting)} />
        <Stat label={t('ins_denied')} value={String(sum.denied)} tone={sum.denied ? 'danger' : undefined} />
      </div>}
      <nav className="tabs" role="tablist">
        {tabs.map((x) => <button key={x} role="tab" aria-selected={tab === x} className={tab === x ? 'on' : ''} onClick={() => setParams({ tab: x }, { replace: true })}>{t(label[x])}</button>)}
      </nav>
      {tab === 'claims' && <ClaimsList onChange={loadSum} />}
      {tab === 'denials' && <DenialQueue onChange={loadSum} />}
      {tab === 'report' && <DenialReport />}
      {tab === 'payers' && <Payers />}
      {tab === 'connection' && <Rails />}
    </>
  );
}

function ClaimsList({ onChange }: { onChange: () => void }) {
  const { t, locale, money, fail } = useApp();
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<ClaimRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => api<ClaimRow[]>(`/clinic/claims${status ? `?status=${status}` : ''}`).then(setRows).catch(fail);
  useEffect(() => { load(); }, [status]);
  return (
    <section className="card stack">
      <div className="row">
        {['', 'draft', 'submitted', 'approved,partial', 'paid', 'rejected', 'appealed'].map((s) => (
          <button key={s} className={`btn btn-sm ${status === s ? 'btn-ink' : 'btn-outline'}`} onClick={() => setStatus(s)}>{s ? t(`cs_${s.split(',')[0]}` as Key) : t('ins_all')}</button>
        ))}
      </div>
      {rows?.length === 0 ? <div className="empty">{t('cl_none')}</div> : (
        <table className="tbl">
          <thead><tr><th>{t('date')}</th><th>#</th><th>{t('patient')}</th><th>{t('pol_payer')}</th><th>{t('status')}</th><th className="end">{t('cl_claimed')}</th><th className="end">{t('cl_approved')}</th><th className="end">{t('cl_paid')}</th></tr></thead>
          <tbody>{rows?.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => setOpen(c.id)}>
              <td className="muted small" style={{ whiteSpace: 'nowrap' }}>{fmtDate(c.created_at, locale)}</td>
              <td className="num">{c.number}{c.kind === 'preauth' && <span className="chip chip-blue" style={{ marginInlineStart: 6 }}>{t('cl_kind_preauth')}</span>}</td>
              <td>{c.first_name} {c.last_name}</td>
              <td className="small">{c.payer_name}</td>
              <td><span className={`chip ${CS_TONE[c.status]}`}>{t(`cs_${c.status}` as Key)}</span>
                {c.status === 'draft' && !c.clean && <span className="chip chip-danger" style={{ marginInlineStart: 6 }}>{t('cl_issues')}</span>}</td>
              <td className="end num">{money(c.claimed)}</td>
              <td className="end num">{c.approved === null ? '—' : money(c.approved)}</td>
              <td className="end num">{money(c.paid)}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && <ClaimDialog id={open} onClose={() => { setOpen(null); load(); onChange(); }} />}
    </section>
  );
}

/** One claim: what the scrubber found and how to fix it, the X-rays and narrative, then send / record the answer / pay / appeal. */
export function ClaimDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, locale, money, fail, toast, readOnly, can } = useApp();
  const [c, setC] = useState<(Claim & { suggestion?: string }) | null>(null);
  const [narr, setNarr] = useState('');
  const [letter, setLetter] = useState('');
  const [attaching, setAttaching] = useState<Item | null>(null);
  const [act, setAct] = useState<'decision' | 'payment' | null>(null);
  const [busy, setBusy] = useState(false);
  const show = (x: Claim & { suggestion?: string }) => { setC((old) => ({ ...x, suggestion: x.suggestion ?? old?.suggestion })); setNarr(x.narrative ?? ''); setLetter(x.appeal_letter ?? ''); };
  useEffect(() => { api<Claim>(`/clinic/claims/${id}`).then(show).catch(fail); }, [id]);
  const call = async (path: string, method: 'POST' | 'PUT' | 'DELETE' = 'POST', body: unknown = {}) => {
    setBusy(true);
    try { const r = await api<Claim>(`/clinic/claims/${id}${path}`, { method, body }); show(r); return r; } catch (e) { fail(e); return null; } finally { setBusy(false); }
  };
  if (!c) return null;
  const draft = c.status === 'draft' && !readOnly;
  const errors = c.issues.filter((i) => i.severity === 'error');
  const general = c.issues.filter((i) => !i.item_id);
  const fix = (i: Issue) => {
    const item = c.items.find((x) => x.id === i.item_id);
    if (i.fix === 'attach_xray' && item) return () => setAttaching(item);
    if (i.fix === 'draft_narrative' && can('RCM-SCRUB')) return () => call('/narrative', 'POST', { locale });
    if (i.fix === 'remove_item' && item && c.items.length > 1) return () => call(`/items/${item.id}`, 'DELETE');
    if (i.fix === 'edit_item' && item) return () => { const v = prompt(t('tooth'), item.tooth ?? ''); if (v !== null) call(`/items/${item.id}`, 'PUT', { tooth: v || null }); };
    return null;
  };
  const issueLine = (i: Issue, k: number) => {
    const f = fix(i);
    return (
      <div key={k} className="row small" style={{ gap: 6 }}>
        <span className={`chip ${i.severity === 'error' ? 'chip-danger' : 'chip-warning'}`}>{t(`ci_${i.code}` as Key) ?? i.code}</span>
        <span className="grow muted">{i.message}</span>
        {draft && f && <button className="btn btn-sm btn-outline" disabled={busy} onClick={f}>{t(`fix_${i.fix}` as Key)}</button>}
      </div>
    );
  };
  return (
    <Dialog title={`${t(c.kind === 'preauth' ? 'cl_kind_preauth' : 'cl_kind_claim')} ${c.number}`} onClose={onClose} wide>
      <div className="stack">
        <div className="row small">
          <span className={`chip ${CS_TONE[c.status]}`}>{t(`cs_${c.status}` as Key)}</span>
          {c.appeal_status && <span className="chip chip-violet">{t(`as_${c.appeal_status}` as Key)}</span>}
          <span className="grow"><Link to={`/patients/${c.patient_id}?tab=insurance`} onClick={onClose}>{c.first_name} {c.last_name}</Link>
            <span className="muted"> · {c.payer_name} · {t('cl_member')} <bdi className="num">{c.member_no}</bdi>{c.dentist_name && ` · ${c.dentist_name}`}</span></span>
          {c.rail_ref && <span className="muted">{t('cl_railRef')} <bdi className="num">{c.rail_ref}</bdi></span>}
        </div>
        <div className="kv">
          <Stat label={t('total')} value={money(c.total)} />
          <Stat label={t('cl_claimed')} value={money(c.claimed)} />
          <Stat label={t('cl_approved')} value={c.approved === null ? '—' : money(c.approved)} tone={c.approved !== null && c.approved < c.claimed ? 'danger' : undefined} />
          <Stat label={t('cl_paid')} value={money(c.paid)} tone={c.paid > 0 ? 'success' : undefined} />
        </div>

        {c.status === 'draft' && (
          <div className={`banner ${errors.length ? 'danger' : 'success'}`} role="status">
            <Icon name={errors.length ? 'security' : 'check'} size="sm" />
            <b>{t(errors.length ? 'cl_issues' : 'cl_clean')}</b>{errors.length > 0 && <span className="num"> ({errors.length})</span>}
          </div>
        )}
        {c.status === 'draft' && general.map(issueLine)}

        <table className="tbl">
          <thead><tr><th>{t('cl_items')}</th><th>{t('tooth')}</th><th>{t('cl_xrays')}</th><th className="end">{t('cl_claimed')}</th>{c.approved !== null && <th className="end">{t('cl_approved')}</th>}<th /></tr></thead>
          <tbody>{c.items.map((i) => {
            const own = c.status === 'draft' ? c.issues.filter((x) => x.item_id === i.id) : [];
            return (
              <tr key={i.id}>
                <td><span className="num muted small">{i.code}</span> {i.description}
                  <div className="caption muted">{fmtDate(i.service_date, locale)}{i.claimed < i.amount && <> · {t('total')} <span className="num">{money(i.amount)}</span></>}</div>
                  {own.length > 0 && <div className="stack" style={{ gap: 4, marginTop: 4 }}>{own.map(issueLine)}</div>}
                  {i.denial_code && <span className="chip chip-danger" style={{ marginTop: 4 }}>{i.denial_code}</span>}</td>
                <td className="num">{i.tooth ?? '—'}</td>
                <td>{i.images.length > 0 ? <span className="chip chip-mint">{i.images.length}</span> : <span className="muted">—</span>}
                  {draft && <button className="btn btn-sm btn-outline" style={{ marginInlineStart: 6 }} title={t('cl_attach')} aria-label={t('cl_attach')} onClick={() => setAttaching(i)}><Icon name="tooth" size="sm" /></button>}</td>
                <td className="end num">{money(i.claimed)}</td>
                {c.approved !== null && <td className="end num">{i.approved === null ? '—' : money(i.approved)}</td>}
                <td className="end">{draft && c.items.length > 1 && <button className="btn btn-sm btn-outline" title={t('cl_remove')} aria-label={t('cl_remove')} onClick={() => call(`/items/${i.id}`, 'DELETE')}>×</button>}</td>
              </tr>
            );
          })}</tbody>
        </table>

        {(c.status === 'draft' || c.narrative) && (
          <div className="domain stack">
            <div className="row"><h3 className="grow">{t('cl_narrative')}</h3>
              {c.narrative_status !== 'none' && <span className={`chip ${c.narrative_status === 'approved' ? 'chip-mint' : 'chip-warning'}`}>{t(c.narrative_status === 'approved' ? 'cl_narrativeApproved' : 'cl_narrativeDraft')}</span>}
              {draft && can('RCM-SCRUB') && <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => call('/narrative', 'POST', { locale })}><Icon name="ai-spark" size="sm" />{t('cl_draftNarrative')}</button>}
            </div>
            <textarea className="input" rows={5} readOnly={!draft} value={narr} onChange={(e) => setNarr(e.target.value)} />
            {draft && narr.trim().length >= 10 && (narr !== (c.narrative ?? '') || c.narrative_status !== 'approved') &&
              <button className="btn btn-sm btn-outline" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => call('/narrative', 'PUT', { text: narr, approve: true })}>{t('cl_approveNarrative')}</button>}
          </div>
        )}

        {c.kind === 'claim' && draft && (
          <label className="lbl" style={{ maxWidth: 280 }}>{t('cl_preauthRef')}
            <input className="input ltr" defaultValue={c.preauth_ref ?? ''} onBlur={(e) => e.target.value !== (c.preauth_ref ?? '') && call('', 'PUT', { preauth_ref: e.target.value || null })} /></label>
        )}
        {c.kind === 'preauth' && c.preauth_ref && <div className="small">{t('cl_preauthRef')}: <b className="num">{c.preauth_ref}</b></div>}
        {c.denial_reason && <div className="small"><b>{t('cl_denial')}:</b> {c.denial_code} {c.denial_reason}</div>}

        {c.payments.length > 0 && <div className="small"><b>{t('cl_payments')}:</b> {c.payments.map((p, k) => <span key={k}> {money(p.amount)} <span className="muted">({fmtDate(p.paid_at, locale)}{p.reference && ` · ${p.reference}`})</span></span>)}</div>}

        {can('RCM-DENY') && !readOnly && ['rejected', 'partial'].includes(c.status) && c.kind === 'claim' && (
          <div className="domain stack">
            <div className="row"><h3 className="grow">{t('dn_appeal')}</h3>
              <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => call('/appeal/draft', 'POST', { locale })}><Icon name="ai-spark" size="sm" />{t('dn_draftAppeal')}</button></div>
            {c.suggestion && <div className="banner small"><b>{t('dn_suggestion')}:</b> {t(`sf_${c.suggestion}` as Key)}</div>}
            <textarea className="input" rows={8} placeholder={t('dn_letter')} value={letter} onChange={(e) => setLetter(e.target.value)} />
            <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} disabled={busy || letter.trim().length < 20} onClick={async () => { if (await call('/appeal', 'POST', { letter })) toast(t('saved')); }}>{t('dn_sendAppeal')}</button>
          </div>
        )}
        {c.appeal_letter && c.status === 'appealed' && <div className="domain small" style={{ whiteSpace: 'pre-wrap' }}><h3>{t('dn_letter')}</h3>{c.appeal_letter}</div>}

        {!readOnly && (
          <div className="row end">
            {c.status === 'draft' && <button className="btn btn-outline" disabled={busy} onClick={async () => { setBusy(true); try { await api(`/clinic/claims/${id}`, { method: 'DELETE' }); onClose(); } catch (e) { fail(e); setBusy(false); } }}>{t('cl_discard')}</button>}
            {['submitted', 'appealed', 'approved', 'partial', 'rejected'].includes(c.status) && <button className="btn btn-outline" onClick={() => setAct('decision')}>{t('cl_decision')}</button>}
            {['approved', 'partial', 'paid'].includes(c.status) && c.paid < (c.approved ?? 0) && <button className="btn btn-outline" onClick={() => setAct('payment')}><Icon name="payments" size="sm" />{t('cl_payment')}</button>}
            {['rejected', 'partial', 'approved', 'paid'].includes(c.status) && <button className="btn btn-outline" disabled={busy} onClick={() => call('/close')}>{t('cl_close')}</button>}
            {c.status === 'draft' && <button className="btn btn-ink" disabled={busy || (can('RCM-SCRUB') && errors.length > 0)} onClick={async () => { if (await call('/submit')) toast(t('saved')); }}><Icon name="cloud-sync" size="sm" />{t('cl_submit')}</button>}
          </div>
        )}
      </div>
      {attaching && <AttachDialog claim={c} item={attaching} onClose={() => setAttaching(null)} onSave={async (ids) => { if (await call(`/items/${attaching.id}`, 'PUT', { image_ids: ids })) setAttaching(null); }} />}
      {act === 'decision' && <DecisionDialog claim={c} onClose={() => setAct(null)} onSave={async (body) => { if (await call('/decision', 'POST', body)) setAct(null); }} />}
      {act === 'payment' && <PaymentDialog left={(c.approved ?? 0) - c.paid} onClose={() => setAct(null)} onSave={async (body) => { if (await call('/payments', 'POST', body)) setAct(null); }} />}
    </Dialog>
  );
}

function AttachDialog({ claim, item, onClose, onSave }: { claim: Claim; item: Item; onClose: () => void; onSave: (ids: string[]) => void }) {
  const { t, locale, fail } = useApp();
  const [imgs, setImgs] = useState<{ id: string; kind: string; taken_at: string; teeth: number[]; original_name: string }[] | null>(null);
  const [ids, setIds] = useState(new Set(item.image_ids));
  useEffect(() => { api<NonNullable<typeof imgs>>(`/clinic/patients/${claim.patient_id}/images`).then(setImgs).catch(fail); }, []);
  const tooth = Number(item.tooth);
  return (
    <Dialog title={`${t('cl_attach')} · ${item.code}${item.tooth ? ` · ${item.tooth}` : ''}`} onClose={onClose}>
      <div className="stack">
        {imgs?.length === 0 ? <p className="muted">{t('cl_noImages')}</p> : (
          <div className="rows small">{imgs?.map((i) => (
            <label key={i.id} className="row" style={{ fontWeight: i.teeth.includes(tooth) ? 600 : undefined }}>
              <input type="checkbox" checked={ids.has(i.id)} disabled={!ids.has(i.id) && ids.size >= 6} onChange={(e) => { const n = new Set(ids); if (e.target.checked) n.add(i.id); else n.delete(i.id); setIds(n); }} />
              <span className="grow">{t(`ik_${i.kind}` as Key) ?? i.kind}{i.teeth.length > 0 && <span className="num muted"> · {i.teeth.join(', ')}</span>}</span>
              <span className="muted">{fmtDate(i.taken_at, locale)}</span>
            </label>
          ))}</div>
        )}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" onClick={() => onSave([...ids])}>{t('save')}</button>
        </div>
      </div>
    </Dialog>
  );
}

/** The payer's answer entered by hand, line by line (manual and TPA payers, or a paper remittance). */
function DecisionDialog({ claim, onClose, onSave }: { claim: Claim; onClose: () => void; onSave: (b: unknown) => void }) {
  const { t, money } = useApp();
  const [lines, setLines] = useState(claim.items.map((i) => ({ id: i.id, approved: String(i.approved ?? i.claimed), denial_code: i.denial_code ?? '' })));
  const [reason, setReason] = useState(claim.denial_reason ?? '');
  const [ref, setRef] = useState(claim.preauth_ref ?? '');
  return (
    <Dialog title={t('cl_decision')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        onSave({ items: lines.map((l) => ({ id: l.id, approved: Number(l.approved) || 0, denial_code: l.denial_code || null })), denial_reason: reason || null, ...(claim.kind === 'preauth' && ref ? { preauth_ref: ref } : {}) });
      }}>
        <table className="tbl">
          <thead><tr><th>{t('cl_items')}</th><th className="end">{t('cl_claimed')}</th><th>{t('cl_approved')}</th><th>{t('cl_denialCode')}</th></tr></thead>
          <tbody>{claim.items.map((i, k) => (
            <tr key={i.id}>
              <td className="small"><span className="num muted">{i.code}</span> {i.description}</td>
              <td className="end num">{money(i.claimed)}</td>
              <td><input className="input num" style={{ width: 110 }} type="number" min={0} max={i.claimed} step="0.01" aria-label={t('cl_approved')} value={lines[k].approved}
                onChange={(e) => setLines(lines.map((l, j) => (j === k ? { ...l, approved: e.target.value } : l)))} /></td>
              <td><input className="input ltr" style={{ width: 160 }} aria-label={t('cl_denialCode')} disabled={Number(lines[k].approved) >= i.claimed} value={lines[k].denial_code}
                onChange={(e) => setLines(lines.map((l, j) => (j === k ? { ...l, denial_code: e.target.value } : l)))} /></td>
            </tr>
          ))}</tbody>
        </table>
        <label className="lbl">{t('cl_denial')}<input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        {claim.kind === 'preauth' && <label className="lbl">{t('cl_preauthRef')}<input className="input ltr" value={ref} onChange={(e) => setRef(e.target.value)} /></label>}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function PaymentDialog({ left, onClose, onSave }: { left: number; onClose: () => void; onSave: (b: unknown) => void }) {
  const { t } = useApp();
  const [amount, setAmount] = useState(String(Math.round(left * 100) / 100));
  const [ref, setRef] = useState('');
  return (
    <Dialog title={t('cl_payment')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave({ amount: Number(amount), reference: ref || undefined }); }}>
        <label className="lbl">{t('amount')}<input className="input num" type="number" min={0.01} max={left} step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="lbl">{t('cl_reference')}<input className="input ltr" value={ref} onChange={(e) => setRef(e.target.value)} /></label>
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** FR-DEN-01: denied and partly paid claims, oldest first, with the money at stake. */
function DenialQueue({ onChange }: { onChange: () => void }) {
  const { t, money, fail } = useApp();
  const [rows, setRows] = useState<Denial[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => api<Denial[]>('/clinic/denials').then(setRows).catch(fail);
  useEffect(() => { load(); }, []);
  return (
    <section className="card stack">
      {rows?.length === 0 ? <div className="empty">{t('dn_empty')}</div> : (
        <table className="tbl">
          <thead><tr><th>#</th><th>{t('patient')}</th><th>{t('pol_payer')}</th><th>{t('cl_denial')}</th><th className="end">{t('dn_denied')}</th><th className="end">{t('cl_age')}</th><th /></tr></thead>
          <tbody>{rows?.map((d) => (
            <tr key={d.id} className="clickable" onClick={() => setOpen(d.id)}>
              <td className="num">{d.number}</td>
              <td>{d.first_name} {d.last_name}<div className="caption muted">{d.dentist_name}</div></td>
              <td className="small">{d.payer_name}</td>
              <td className="small"><span className="chip chip-danger">{d.denial_code ?? '—'}</span> <span className="muted">{d.denial_reason}</span></td>
              <td className="end num">{money(d.denied)}</td>
              <td className="end num">{d.age_days}</td>
              <td className="end">{d.appeal_status ? <span className="chip chip-violet">{t(`as_${d.appeal_status}` as Key)}</span> : <span className={`chip ${CS_TONE[d.status]}`}>{t(`cs_${d.status}` as Key)}</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && <ClaimDialog id={open} onClose={() => { setOpen(null); load(); onChange(); }} />}
    </section>
  );
}

/** FR-DEN-03: denial rate by payer, reason or dentist. */
function DenialReport() {
  const { t, money, fail } = useApp();
  const [by, setBy] = useState<'payer' | 'reason' | 'dentist'>('payer');
  const [r, setR] = useState<{ rows: { key: string; claims: number; denied: number; amount: number; denied_amount: number; rate: number }[]; totals: { claims: number; denied: number; rate: number } } | null>(null);
  useEffect(() => { api<NonNullable<typeof r>>(`/clinic/reports/denials?by=${by}`).then(setR).catch(fail); }, [by]);
  return (
    <section className="card stack">
      <div className="row">
        {(['payer', 'reason', 'dentist'] as const).map((b) => <button key={b} className={`btn btn-sm ${by === b ? 'btn-ink' : 'btn-outline'}`} onClick={() => setBy(b)}>{t(`rp_by_${b}`)}</button>)}
        <span className="grow" /><span className="muted small">{t('rp_months')}</span>
      </div>
      {r && <div className="kv">
        <Stat label={t('rp_claims')} value={String(r.totals.claims)} />
        <Stat label={t('ins_denied')} value={String(r.totals.denied)} />
        <Stat label={t('rp_rate')} value={`${r.totals.rate}%`} tone={r.totals.rate > 10 ? 'danger' : 'success'} />
      </div>}
      {r && (r.rows.length === 0 ? <div className="empty">{t('nothingYet')}</div> : (
        <table className="tbl">
          <thead><tr><th /><th className="end">{t('rp_claims')}</th><th className="end">{t('ins_denied')}</th><th className="end">{t('rp_rate')}</th><th className="end">{t('rp_deniedAmount')}</th></tr></thead>
          <tbody>{r.rows.map((x) => (
            <tr key={x.key}>
              <td>{x.key}</td><td className="end num">{x.claims}</td><td className="end num">{x.denied}</td>
              <td className="end num">{by === 'reason' ? '—' : `${x.rate}%`}</td><td className="end num">{money(x.denied_amount)}</td>
            </tr>
          ))}</tbody>
        </table>
      ))}
    </section>
  );
}

// ───────────────────────────── payers & rules (owner)

interface Rules {
  coverage?: Record<string, number>; copay_pct?: number; annual_limit?: number | null; preauth_over?: number | null;
  xray_required?: string[]; preauth_required?: string[]; narrative_required?: string[]; exclusions?: string[];
  frequency?: { match: string; months: number; max: number }[]; waiting_days?: Record<string, number>; dev_deny?: string[];
}
interface Payer { id: string; name: string; rail: string; payer_code: string | null; rules: Rules; policy_text: string | null; is_active: boolean; members: number }
const CATS = ['checkup', 'hygiene', 'restorative', 'endo', 'prosthetic', 'surgery', 'ortho', 'pediatric', 'cosmetic'] as const;

function Payers() {
  const { t, fail, readOnly } = useApp();
  const [x, setX] = useState<{ rails: string[]; payers: Payer[] } | null>(null);
  const [editing, setEditing] = useState<Payer | 'new' | null>(null);
  const load = () => api<typeof x>('/clinic/payers').then(setX).catch(fail);
  useEffect(() => { load(); }, []);
  if (!x) return null;
  return (
    <section className="card stack">
      <div className="row"><span className="grow" />{!readOnly && <button className="btn btn-ink" onClick={() => setEditing('new')}><Icon name="plus" size="sm" />{t('py_new')}</button>}</div>
      {x.payers.length === 0 ? <div className="empty">{t('py_empty')}</div> : (
        <table className="tbl">
          <thead><tr><th>{t('py_name')}</th><th>{t('py_rail')}</th><th>{t('py_coverage')}</th><th className="end">{t('py_members')}</th><th /></tr></thead>
          <tbody>{x.payers.map((p) => (
            <tr key={p.id} className="clickable" style={{ opacity: p.is_active ? 1 : 0.55 }} onClick={() => !readOnly && setEditing(p)}>
              <td><b>{p.name}</b>{p.payer_code && <span className="muted small num"> · {p.payer_code}</span>}</td>
              <td className="small">{t(`rail_${p.rail}` as Key)}</td>
              <td className="small">{Object.entries(p.rules.coverage ?? {}).map(([k, v]) => <span key={k} className="chip" style={{ marginInlineEnd: 4 }}>{k === 'default' ? t('py_default') : t(`cat_${k}` as Key) ?? k} {v}%</span>)}
                {p.rules.copay_pct ? <span className="muted"> · {t('el_copay')} {p.rules.copay_pct}%</span> : null}</td>
              <td className="end num">{p.members}</td>
              <td className="end">{!p.is_active && <span className="chip">{t('py_inactive')}</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {editing && <PayerDialog rails={x.rails} payer={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); load(); }} />}
    </section>
  );
}

const csv = (a?: string[]) => (a ?? []).join(', ');
const uncsv = (s: string) => s.split(/[,،]/).map((x) => x.trim()).filter(Boolean);

function PayerDialog({ rails, payer, onClose, onDone }: { rails: string[]; payer: Payer | null; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const r = payer?.rules ?? {};
  const [name, setName] = useState(payer?.name ?? '');
  const [rail, setRail] = useState(payer?.rail ?? rails[0]);
  const [code, setCode] = useState(payer?.payer_code ?? '');
  const [active, setActive] = useState(payer?.is_active ?? true);
  const [cov, setCov] = useState<Record<string, string>>(Object.fromEntries(['default', ...CATS].map((k) => [k, r.coverage?.[k] === undefined ? '' : String(r.coverage[k])])));
  const [num, setNum] = useState({ copay_pct: String(r.copay_pct ?? ''), annual_limit: String(r.annual_limit ?? ''), preauth_over: String(r.preauth_over ?? '') });
  const [lists, setLists] = useState({ xray_required: csv(r.xray_required), preauth_required: csv(r.preauth_required), narrative_required: csv(r.narrative_required), exclusions: csv(r.exclusions) });
  const [freq, setFreq] = useState(r.frequency ?? []);
  const [text, setText] = useState(payer?.policy_text ?? '');
  const [busy, setBusy] = useState(false);
  const optNum = (s: string) => (s.trim() === '' ? null : Number(s));
  const save = async () => {
    setBusy(true);
    const rules: Rules = {
      ...r,
      coverage: Object.fromEntries(Object.entries(cov).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, Number(v)])),
      copay_pct: optNum(num.copay_pct) ?? 0, annual_limit: optNum(num.annual_limit), preauth_over: optNum(num.preauth_over),
      xray_required: uncsv(lists.xray_required), preauth_required: uncsv(lists.preauth_required), narrative_required: uncsv(lists.narrative_required), exclusions: uncsv(lists.exclusions),
      frequency: freq.filter((f) => f.match.trim()),
    };
    try {
      await api(payer ? `/clinic/payers/${payer.id}` : '/clinic/payers', { method: payer ? 'PUT' : 'POST', body: { name, rail, payer_code: code || null, rules, policy_text: text || null, is_active: active } });
      toast(t('saved')); onDone();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  return (
    <Dialog title={t(payer ? 'py_edit' : 'py_new')} onClose={onClose} wide>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <div className="row">
          <label className="lbl grow">{t('py_name')}<input className="input" required minLength={2} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="lbl">{t('py_rail')}<select className="input" value={rail} onChange={(e) => setRail(e.target.value)}>
            {[...new Set([...rails, rail])].map((x) => <option key={x} value={x}>{t(`rail_${x}` as Key)}</option>)}</select></label>
          <label className="lbl">{t('py_code')}<input className="input ltr" value={code} onChange={(e) => setCode(e.target.value)} /></label>
        </div>
        <h3 className="caption muted">{t('py_coverage')}</h3>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {['default', ...CATS].map((k) => (
            <label key={k} className="lbl" style={{ width: 110 }}>{k === 'default' ? t('py_default') : t(`cat_${k}` as Key)}
              <input className="input num" type="number" min={0} max={100} value={cov[k]} onChange={(e) => setCov({ ...cov, [k]: e.target.value })} /></label>
          ))}
        </div>
        <div className="row">
          <label className="lbl grow">{t('py_copay')}<input className="input num" type="number" min={0} max={100} value={num.copay_pct} onChange={(e) => setNum({ ...num, copay_pct: e.target.value })} /></label>
          <label className="lbl grow">{t('py_limit')}<input className="input num" type="number" min={0} value={num.annual_limit} onChange={(e) => setNum({ ...num, annual_limit: e.target.value })} /></label>
          <label className="lbl grow">{t('py_preauthOver')}<input className="input num" type="number" min={0} value={num.preauth_over} onChange={(e) => setNum({ ...num, preauth_over: e.target.value })} /></label>
        </div>
        <p className="caption muted">{t('py_lists')}: {CATS.join(', ')}</p>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {(['xray_required', 'preauth_required', 'narrative_required', 'exclusions'] as const).map((k) => (
            <label key={k} className="lbl grow" style={{ minWidth: 200 }}>{t(({ xray_required: 'py_xray', preauth_required: 'py_preauth', narrative_required: 'py_narrative', exclusions: 'py_exclusions' } as const)[k])}
              <input className="input ltr" value={lists[k]} onChange={(e) => setLists({ ...lists, [k]: e.target.value })} /></label>
          ))}
        </div>
        <h3 className="caption muted">{t('py_frequency')}</h3>
        {freq.map((f, i) => (
          <div key={i} className="row small">
            <input className="input ltr" style={{ width: 140 }} aria-label={t('py_lists')} value={f.match} onChange={(e) => setFreq(freq.map((x, j) => (j === i ? { ...x, match: e.target.value } : x)))} />
            <input className="input num" style={{ width: 70 }} type="number" min={1} aria-label="max" value={f.max} onChange={(e) => setFreq(freq.map((x, j) => (j === i ? { ...x, max: Number(e.target.value) } : x)))} />
            <span>{t('py_freqLine')}</span>
            <input className="input num" style={{ width: 70 }} type="number" min={1} aria-label={t('py_months')} value={f.months} onChange={(e) => setFreq(freq.map((x, j) => (j === i ? { ...x, months: Number(e.target.value) } : x)))} />
            <span>{t('py_months')}</span>
            <button type="button" className="btn btn-sm btn-outline" aria-label={t('cl_remove')} onClick={() => setFreq(freq.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
        <button type="button" className="btn btn-sm btn-outline" style={{ alignSelf: 'flex-start' }} onClick={() => setFreq([...freq, { match: '', months: 6, max: 1 }])}><Icon name="plus" size="sm" />{t('py_frequency')}</button>
        <label className="lbl">{t('py_policyText')}<textarea className="input" rows={4} placeholder={t('py_policyHint')} value={text} onChange={(e) => setText(e.target.value)} /></label>
        {payer && <label className="row small"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />{t('py_active')}</label>}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy}>{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** The clinic's credentials on each electronic rail; secrets are never shown back. */
function Rails() {
  const { t, fail, toast, readOnly } = useApp();
  const [x, setX] = useState<{ available: string[]; rails: Record<string, Record<string, string>> } | null>(null);
  useEffect(() => { api<NonNullable<typeof x>>('/clinic/settings/rails').then(setX).catch(fail); }, []);
  if (!x) return null;
  const live = x.available.filter((r) => ['nphies', 'eclaimlink', 'shafafiya'].includes(r));
  const fields: Record<string, [string, Key, boolean][]> = {
    nphies: [['endpoint', 'rl_endpoint', true], ['token', 'rl_token', true], ['license', 'rl_license', true]],
    eclaimlink: [['endpoint', 'rl_endpoint', true], ['login', 'rl_login', true], ['password', 'rl_password', true], ['license', 'rl_license', true], ['sender_id', 'rl_sender', true]],
    shafafiya: [['endpoint', 'rl_endpoint', true], ['login', 'rl_login', true], ['password', 'rl_password', true], ['license', 'rl_license', true], ['sender_id', 'rl_sender', true]],
  };
  const set = (rail: string, k: string, v: string) => setX({ ...x, rails: { ...x.rails, [rail]: { ...x.rails[rail], [k]: v } } });
  return (
    <section className="card stack">
      <p className="muted small">{t('rl_lead')}</p>
      {live.length === 0 && <div className="empty">{t('rl_none')}</div>}
      {live.map((rail) => (
        <div key={rail} className="domain stack">
          <div className="row"><h3 className="grow">{t(`rail_${rail}` as Key)}</h3>
            <span className={`chip ${x.rails[rail]?.endpoint ? 'chip-mint' : 'chip-warning'}`}>{t(x.rails[rail]?.endpoint ? 'ei_live' : 'ei_dev')}</span></div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {fields[rail].map(([k, label]) => (
              <label key={k} className="lbl grow" style={{ minWidth: 200 }}>{t(label)}
                <input className="input ltr" type={k === 'password' || k === 'token' ? 'password' : 'text'} disabled={readOnly} value={x.rails[rail]?.[k] ?? ''} onChange={(e) => set(rail, k, e.target.value)} /></label>
            ))}
          </div>
        </div>
      ))}
      {live.length > 0 && !readOnly && <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} onClick={async () => {
        try { await api('/clinic/settings/rails', { method: 'PUT', body: Object.fromEntries(live.map((r) => [r, x.rails[r] ?? {}])) }); toast(t('saved')); } catch (e) { fail(e); }
      }}>{t('save')}</button>}
    </section>
  );
}
