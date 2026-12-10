/**
 * The patient's insurance (FRD 11.2–11.6): policies and eligibility (RCM-ELIG), questions about the policy
 * (RCM-AIC), claims and pre-authorisations built from charges or the plan, checked before sending (RCM-SCRUB).
 */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import type { Patient } from '../PatientFile';
import { ClaimDialog, CS_TONE, type ClaimRow } from '../Insurance';

interface Eligibility { eligible: boolean; reason?: string; plan?: string | null; coverage: Record<string, number>; copay_pct: number; annual_limit: number | null; used: number; remaining: number | null; valid_to: string | null }
export interface Policy {
  id: string; payer_id: string; payer_name: string; rail: string; member_no: string; policy_no: string | null; class: string | null;
  valid_from: string | null; valid_to: string | null; is_active: boolean; eligibility: Eligibility | null; checked_at: string | null; used: number;
}
interface Payer { id: string; name: string; rail: string; is_active: boolean }
interface Claimable { id: string; description: string; tooth: string | null; amount: number; posted_at: string; code: string | null; name_ar: string | null; name_en: string | null }
interface PlanLite { id: string; title: string; status: string; options: { id: string; label: string; items: { id: string; code: string; name_ar: string; name_en: string; tooth: string | null; fee: number; discount: number; status: string }[] }[] }

export function InsuranceTab({ patient }: { patient: Patient }) {
  const { t, locale, money, pick, fail, toast, readOnly, can } = useApp();
  const [policies, setPolicies] = useState<Policy[] | null>(null);
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [claimable, setClaimable] = useState<Claimable[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Policy | 'new' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [preauth, setPreauth] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = () => Promise.all([
    api<Policy[]>(`/clinic/patients/${patient.id}/policies`).then(setPolicies),
    api<ClaimRow[]>(`/clinic/claims?patient_id=${patient.id}`).then(setClaims),
    api<Claimable[]>(`/clinic/patients/${patient.id}/claimable`).then((r) => { setClaimable(r); setPicked(new Set(r.map((c) => c.id))); }),
  ]).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

  const check = async (p: Policy) => {
    setBusy(true);
    try { await api(`/clinic/policies/${p.id}/eligibility`, { method: 'POST', body: {} }); load(); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const create = async (body: Record<string, unknown>) => {
    setBusy(true);
    try { const c = await api<{ id: string }>(`/clinic/patients/${patient.id}/claims`, { method: 'POST', body }); toast(t('saved')); await load(); setOpen(c.id); return true; }
    catch (e) { fail(e); return false; } finally { setBusy(false); }
  };
  if (!policies) return null;
  const active = policies.filter((p) => p.is_active);

  return (
    <div className="grid">
      <section className="card stack" style={{ gridColumn: 'span 8' }}>
        <div className="row"><h2 className="card-t grow">{t('ins_claims')}</h2></div>
        {claims.length === 0 ? <div className="muted small">{t('cl_none')}</div> : (
          <table className="tbl"><tbody>{claims.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => setOpen(c.id)}>
              <td className="muted small" style={{ width: 110, whiteSpace: 'nowrap' }}>{fmtDate(c.created_at, locale)}</td>
              <td><span className="num">{c.number}</span> <span className="muted small">· {t(`cl_kind_${c.kind}` as Key)} · {c.payer_name}</span></td>
              <td><span className={`chip ${CS_TONE[c.status]}`}>{t(`cs_${c.status}` as Key)}</span>
                {c.status === 'draft' && <span className={`chip ${c.clean ? 'chip-mint' : 'chip-danger'}`} style={{ marginInlineStart: 6 }}>{t(c.clean ? 'cl_clean' : 'cl_issues')}</span>}
                {c.appeal_status && <span className="chip chip-violet" style={{ marginInlineStart: 6 }}>{t(`as_${c.appeal_status}` as Key)}</span>}</td>
              <td className="end num" style={{ whiteSpace: 'nowrap' }}>{money(c.claimed)}{c.approved !== null && <span className="muted small" style={{ display: 'block' }}>{t('cl_approved')} {money(c.approved)}</span>}</td>
            </tr>
          ))}</tbody></table>
        )}

        <div className="domain">
          <div className="row"><h3 className="grow">{t('cl_claimable')}</h3>
            {!readOnly && active.length > 0 && <button className="btn btn-sm btn-outline" onClick={() => setPreauth(true)}>{t('cl_preauth')}</button>}
            {!readOnly && active.length > 0 && picked.size > 0 && <button className="btn btn-sm btn-ink" disabled={busy}
              onClick={() => create({ kind: 'claim', charge_ids: [...picked] })}><Icon name="plus" size="sm" />{t('cl_create')} ({picked.size})</button>}
          </div>
          {claimable.length === 0 ? <div className="muted small">{t('cl_noClaimable')}</div> : (
            <table className="tbl"><tbody>{claimable.map((c) => (
              <tr key={c.id}>
                <td style={{ width: 28 }}><input type="checkbox" aria-label={c.description} checked={picked.has(c.id)} disabled={readOnly || !active.length}
                  onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(c.id); else n.delete(c.id); setPicked(n); }} /></td>
                <td className="muted small" style={{ width: 110, whiteSpace: 'nowrap' }}>{fmtDate(c.posted_at, locale)}</td>
                <td>{c.name_ar ? pick({ name_ar: c.name_ar, name_en: c.name_en ?? c.description }) : c.description}{c.code && <span className="muted small num"> · {c.code}</span>}{c.tooth && <span className="num muted"> · {c.tooth}</span>}</td>
                <td className="end num">{money(c.amount)}</td>
              </tr>
            ))}</tbody></table>
          )}
        </div>
      </section>

      <aside className="stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
        <div className="card stack">
          <div className="row"><h2 className="card-t grow">{t('pol_title')}</h2><Icon name="insurance" /></div>
          {policies.length === 0 && <div className="muted small">{t('pol_none')}</div>}
          {policies.map((p) => <PolicyBox key={p.id} p={p} busy={busy} onCheck={can('RCM-ELIG') && !readOnly ? () => check(p) : undefined} onEdit={readOnly ? undefined : () => setEditing(p)} />)}
          {!readOnly && <button className="btn btn-outline" onClick={() => setEditing('new')}><Icon name="plus" size="sm" />{t('pol_add')}</button>}
        </div>
        {can('RCM-AIC') && active.length > 0 && <AskCard policies={active} />}
      </aside>

      {editing && <PolicyDialog patientId={patient.id} policy={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); load(); }} />}
      {open && <ClaimDialog id={open} onClose={() => { setOpen(null); load(); }} />}
      {preauth && <PreauthDialog patientId={patient.id} busy={busy} onClose={() => setPreauth(false)}
        onSubmit={async (ids) => { if (await create({ kind: 'preauth', plan_item_ids: ids })) setPreauth(false); }} />}
    </div>
  );
}

function PolicyBox({ p, busy, onCheck, onEdit }: { p: Policy; busy: boolean; onCheck?: () => void; onEdit?: () => void }) {
  const { t, locale, money } = useApp();
  const e = p.eligibility;
  return (
    <div className="domain stack" style={{ gap: 6, opacity: p.is_active ? 1 : 0.6 }}>
      <div className="row">
        <b className="grow">{p.payer_name}</b>
        {!p.is_active ? <span className="chip">{t('py_inactive')}</span>
          : e ? <span className={`chip ${e.eligible ? 'chip-mint' : 'chip-danger'}`}>{t(e.eligible ? 'el_eligible' : 'el_notEligible')}</span>
            : <span className="chip chip-warning">{t('el_never')}</span>}
      </div>
      <div className="small muted">{t('pol_member')} <bdi className="num">{p.member_no}</bdi>{p.class && <> · {t('pol_class')} {p.class}</>} · {t(`rail_${p.rail}` as Key)}</div>
      {p.valid_to && <div className="small muted">{t('pol_to')} {fmtDate(p.valid_to, locale)}</div>}
      {e && e.eligible && (
        <div className="small">
          {Object.entries(e.coverage).map(([k, v]) => <span key={k} className="chip" style={{ marginInlineEnd: 4, marginBottom: 4 }}>{k === 'default' ? t('py_default') : t(`cat_${k}` as Key) ?? k} {v}%</span>)}
          {e.copay_pct > 0 && <div className="muted">{t('el_copay')} {e.copay_pct}%</div>}
          {e.annual_limit !== null && <div>{t('pol_used')} <b className="num">{money(p.used)}</b> · {t('pol_remaining')} <b className="num">{money(Math.max(0, e.annual_limit - p.used))}</b></div>}
        </div>
      )}
      {e && !e.eligible && e.reason && <div className="small" style={{ color: 'var(--danger)' }}>{e.reason}</div>}
      {p.checked_at && <div className="caption muted">{t('el_checked')} {fmtDate(p.checked_at, locale)}</div>}
      <div className="row">
        {onCheck && p.is_active && <button className="btn btn-sm btn-outline grow" disabled={busy} onClick={onCheck}>{t('el_check')}</button>}
        {onEdit && <button className="btn btn-sm btn-outline" onClick={onEdit}>{t('edit')}</button>}
      </div>
    </div>
  );
}

function PolicyDialog({ patientId, policy, onClose, onDone }: { patientId: string; policy: Policy | null; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [payers, setPayers] = useState<Payer[] | null>(null);
  const [x, setX] = useState({
    payer_id: policy?.payer_id ?? '', member_no: policy?.member_no ?? '', policy_no: policy?.policy_no ?? '', class: policy?.class ?? '',
    valid_from: policy?.valid_from?.slice(0, 10) ?? '', valid_to: policy?.valid_to?.slice(0, 10) ?? '', is_active: policy?.is_active ?? true,
  });
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<{ payers: Payer[] }>('/clinic/payers').then((r) => { setPayers(r.payers.filter((p) => p.is_active || p.id === policy?.payer_id)); if (!x.payer_id && r.payers[0]) setX((v) => ({ ...v, payer_id: r.payers.find((p) => p.is_active)?.id ?? '' })); }).catch(fail); }, []);
  const set = (k: keyof typeof x) => (e: { target: { value: string } }) => setX({ ...x, [k]: e.target.value });
  return (
    <Dialog title={t(policy ? 'pol_edit' : 'pol_add')} onClose={onClose}>
      {payers?.length === 0 ? <p className="muted">{t('pol_noPayers')}</p> : (
        <form className="stack" onSubmit={async (e) => {
          e.preventDefault(); setBusy(true);
          const body = { ...x, policy_no: x.policy_no || null, class: x.class || null, valid_from: x.valid_from || null, valid_to: x.valid_to || null };
          try {
            await api(policy ? `/clinic/policies/${policy.id}` : `/clinic/patients/${patientId}/policies`, { method: policy ? 'PUT' : 'POST', body });
            toast(t('saved')); onDone();
          } catch (err) { fail(err); } finally { setBusy(false); }
        }}>
          <label className="lbl">{t('pol_payer')}<select className="input" required value={x.payer_id} onChange={set('payer_id')}>
            {payers?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <div className="row">
            <label className="lbl grow">{t('pol_member')}<input className="input ltr" required minLength={2} value={x.member_no} onChange={set('member_no')} /></label>
            <label className="lbl grow">{t('pol_number')}<input className="input ltr" value={x.policy_no} onChange={set('policy_no')} /></label>
          </div>
          <div className="row">
            <label className="lbl grow">{t('pol_class')}<input className="input" value={x.class} onChange={set('class')} /></label>
            <label className="lbl grow">{t('pol_from')}<input className="input" type="date" value={x.valid_from} onChange={set('valid_from')} /></label>
            <label className="lbl grow">{t('pol_to')}<input className="input" type="date" value={x.valid_to} onChange={set('valid_to')} /></label>
          </div>
          {policy && <label className="row small"><input type="checkbox" checked={x.is_active} onChange={(e) => setX({ ...x, is_active: e.target.checked })} />{t('py_active')}</label>}
          <div className="row end">
            <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
            <button className="btn btn-ink" disabled={busy || !x.payer_id}>{t('save')}</button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** FR-AIC-01: answers from the policy document only, with the lines it used. */
function AskCard({ policies }: { policies: Policy[] }) {
  const { t, fail, locale } = useApp();
  const [pid, setPid] = useState(policies[0].id);
  const [q, setQ] = useState('');
  const [a, setA] = useState<{ answer: string; sources: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className="card stack" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setA(null);
      try { setA(await api(`/clinic/policies/${pid}/ask`, { method: 'POST', body: { question: q, locale } })); } catch (err) { fail(err); } finally { setBusy(false); }
    }}>
      <div className="row"><h2 className="card-t grow">{t('ask_title')}</h2><Icon name="ai-spark" /></div>
      {policies.length > 1 && <select className="input" value={pid} onChange={(e) => setPid(e.target.value)}>{policies.map((p) => <option key={p.id} value={p.id}>{p.payer_name}</option>)}</select>}
      <textarea className="input" rows={2} required minLength={3} placeholder={t('ask_ph')} value={q} onChange={(e) => setQ(e.target.value)} />
      <button className="btn btn-outline" disabled={busy}>{t('ask_go')}</button>
      {a && <div className="domain small stack" style={{ gap: 6 }}>
        <div style={{ whiteSpace: 'pre-wrap' }}>{a.answer}</div>
        {a.sources.length > 0 && <div className="muted"><b>{t('ask_sources')}:</b> {a.sources.map((s, i) => <q key={i} style={{ display: 'block' }}>{s}</q>)}</div>}
      </div>}
    </form>
  );
}

/** FR-CLM-03: a pre-authorisation for planned procedures, before they are done. */
function PreauthDialog({ patientId, busy, onClose, onSubmit }: { patientId: string; busy: boolean; onClose: () => void; onSubmit: (ids: string[]) => void }) {
  const { t, pick, money, fail } = useApp();
  const [plans, setPlans] = useState<PlanLite[] | null>(null);
  const [ids, setIds] = useState<Set<string>>(new Set());
  useEffect(() => { api<PlanLite[]>(`/clinic/patients/${patientId}/plans`).then(setPlans).catch(fail); }, []);
  const items = (plans ?? []).filter((p) => p.status !== 'cancelled' && p.status !== 'completed')
    .flatMap((p) => p.options.flatMap((o) => o.items.filter((i) => i.status === 'planned').map((i) => ({ ...i, plan: p.title, option: o.label }))));
  return (
    <Dialog title={t('cl_preauth')} onClose={onClose}>
      <div className="stack">
        {plans && items.length === 0 ? <p className="muted">{t('noPlans')}</p> : (
          <table className="tbl"><tbody>{items.map((i) => (
            <tr key={i.id}>
              <td style={{ width: 28 }}><input type="checkbox" aria-label={pick(i)} checked={ids.has(i.id)} onChange={(e) => { const n = new Set(ids); if (e.target.checked) n.add(i.id); else n.delete(i.id); setIds(n); }} /></td>
              <td>{pick(i)}{i.tooth && <span className="num muted"> · {i.tooth}</span>}<div className="caption muted">{i.plan} · {i.option}</div></td>
              <td className="end num">{money(i.fee - i.discount)}</td>
            </tr>
          ))}</tbody></table>
        )}
        <div className="row end">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || ids.size === 0} onClick={() => onSubmit([...ids])}>{t('cl_create')}</button>
        </div>
      </div>
    </Dialog>
  );
}
