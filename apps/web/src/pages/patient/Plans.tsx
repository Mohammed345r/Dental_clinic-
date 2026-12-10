/** Treatment plans (FR-TPL-01..05): up to three options, discounts with approval, e-signed acceptance, items done → chart + charge. */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { fdiToAda } from '../../odontogram';
import { Dialog } from '../../Shell';
import { SignaturePad } from '../../ui';
import type { Patient } from '../PatientFile';

interface Item {
  id: string; procedure_id: string; code: string; name_ar: string; name_en: string; tooth: string | null; surfaces: string[];
  phase: number; fee: number; discount: number; discount_status: string; status: string;
}
interface Option { id: string; label: string; position: number; items: Item[]; totals: { gross: number; discount: number; net: number; done: number }; pending_discounts: number }
interface Plan { id: string; title: string; status: string; dentist_name: string; created_at: string; accepted_option_id: string | null; accepted_at: string | null; options: Option[] }
interface Procedure { id: string; code: string; name_ar: string; name_en: string; chart_condition: string | null; per_surface: boolean; category: string; price: string | null }

export function PlansTab({ patient }: { patient: Patient }) {
  const { t, me, locale, pick, money, can, fail, toast, readOnly } = useApp();
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [accepting, setAccepting] = useState<Plan | null>(null);
  const load = () => api<Plan[]>(`/clinic/patients/${patient.id}/plans`).then(setPlans).catch(fail);
  useEffect(() => { load(); }, [patient.id]);
  const tooth = (x: string | null) => (x ? (me!.tenant.tooth_numbering === 'ADA' ? fdiToAda(x) : x) : '—');

  async function post(path: string, body: unknown = {}) {
    try { await api(path, { method: 'POST', body }); toast(t('saved')); load(); } catch (e) { fail(e); }
  }

  return (
    <div className="stack">
      <div className="row">
        <span className="grow" />
        <button className="btn btn-ink" disabled={readOnly} onClick={() => setCreating(true)}><Icon name="plus" size="sm" />{t('newPlan')}</button>
      </div>
      {plans?.length === 0 && <div className="card empty">{t('noPlans')}</div>}
      {plans?.map((p) => {
        const open = p.status === 'draft' || p.status === 'presented';
        return (
          <section key={p.id} className="card stack">
            <div className="hd-row">
              <h2 className="card-t">{p.title}</h2>
              <span className={`chip ${p.status === 'accepted' ? 'chip-mint' : p.status === 'completed' ? 'chip-blue' : ''}`}>{t(`ps_${p.status}` as Key)}</span>
              <span className="caption muted">{p.dentist_name} · {fmtDate(p.created_at, locale)}</span>
              {!readOnly && p.status === 'draft' && <button className="btn btn-sm btn-outline" onClick={() => post(`/clinic/plans/${p.id}/present`)}>{t('present')}</button>}
              {!readOnly && open && <button className="btn btn-sm btn-ink" onClick={() => setAccepting(p)}>{t('accept')}</button>}
            </div>
            <div className="grid" style={{ gap: 12 }}>
              {p.options.map((o) => {
                const accepted = p.accepted_option_id === o.id;
                return (
                  <div key={o.id} className={`opt ${accepted ? 'accepted' : ''} ${p.accepted_option_id && !accepted ? 'dim' : ''}`}
                    style={{ gridColumn: `span ${12 / p.options.length}` }}>
                    <div className="row"><b className="grow">{t('option')} {o.position}: {o.label}</b>
                      {o.pending_discounts > 0 && <span className="chip chip-warning">{t('discountPending')}</span>}
                      {p.accepted_option_id && !accepted && <span className="chip">{t('ps_cancelled')}</span>}</div>
                    <table className="tbl">
                      <thead><tr><th>{t('procedure')}</th><th>{t('tooth')}</th><th className="end">{t('net')}</th><th /></tr></thead>
                      <tbody>{o.items.map((i) => (
                        <tr key={i.id}>
                          <td>{pick(i)}{i.discount > 0 && (
                            <div className="caption muted">{t('fee')} <span className="num">{money(i.fee)}</span> − {t('discount')} <span className="num">{money(i.discount)}</span>
                              {i.discount_status === 'pending' && <> · <span style={{ color: 'var(--warning)' }}>{t('discountPending')}</span></>}</div>
                          )}</td>
                          <td className="num">{tooth(i.tooth)}{i.surfaces.length ? ` ${i.surfaces.join('')}` : ''}</td>
                          <td className="end num">{money(i.fee - i.discount)}</td>
                          <td className="end" style={{ whiteSpace: 'nowrap' }}>
                            {i.status === 'done' && <span className="chip chip-mint">{t('done')}</span>}
                            {!readOnly && i.discount_status === 'pending' && can('TPL-DISC') && (<>
                              <button className="btn btn-sm btn-ink" onClick={() => post(`/clinic/plan-items/${i.id}/discount`, { approve: true })}>{t('approve')}</button>{' '}
                              <button className="btn btn-sm btn-outline" onClick={() => post(`/clinic/plan-items/${i.id}/discount`, { approve: false })}>{t('reject')}</button>
                            </>)}
                            {!readOnly && accepted && p.status === 'accepted' && i.status === 'planned' && can('CLN-ODO') && (
                              <button className="btn btn-sm btn-ink" onClick={() => post(`/clinic/plan-items/${i.id}/complete`)}>{t('complete')}</button>
                            )}
                          </td>
                        </tr>
                      ))}</tbody>
                    </table>
                    {!(p.accepted_option_id && !accepted) && <div className="totals">
                      {o.totals.discount > 0 && <span className="muted">{t('discount')} <span className="num">{money(o.totals.discount)}</span></span>}
                      <span>{t('total')} <b className="num">{money(o.totals.net)}</b></span>
                      {accepted && o.totals.done > 0 && <span className="muted">{t('done')} <span className="num">{money(o.totals.done)}</span></span>}
                    </div>}
                  </div>
                );
              })}
            </div>
            {can('RCM-ELIG') && p.status !== 'cancelled' && <PlanInsurance planId={p.id} accepted={p.accepted_option_id} />}
          </section>
        );
      })}
      {creating && <PlanBuilder patient={patient} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
      {accepting && <AcceptDialog plan={accepting} patient={patient} onClose={() => setAccepting(null)} onSaved={() => { setAccepting(null); load(); }} />}
    </div>
  );
}

interface Line { procedure_id: string; tooth: string; surfaces: string; discount: number; phase: number }
const blank = (): Line => ({ procedure_id: '', tooth: '', surfaces: '', discount: 0, phase: 1 });

function PlanBuilder({ patient, onClose, onSaved }: { patient: Patient; onClose: () => void; onSaved: () => void }) {
  const { t, me, pick, money, fail, toast, can } = useApp();
  const [procs, setProcs] = useState<Procedure[]>([]);
  const [title, setTitle] = useState('');
  const [options, setOptions] = useState<{ label: string; lines: Line[] }[]>([{ label: '', lines: [blank()] }]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Procedure[]>('/clinic/procedures').then(setProcs).catch(fail); }, []);
  const price = useMemo(() => new Map(procs.map((p) => [p.id, p.price === null ? null : Number(p.price)])), [procs]);
  const limit = Number(me!.tenant.discount_approval_pct ?? 10);

  const set = (oi: number, li: number, patch: Partial<Line>) =>
    setOptions(options.map((o, i) => (i !== oi ? o : { ...o, lines: o.lines.map((l, j) => (j === li ? { ...l, ...patch } : l)) })));

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      await api(`/clinic/patients/${patient.id}/plans`, { method: 'POST', body: {
        title,
        options: options.map((o, i) => ({
          label: o.label || `${t('option')} ${i + 1}`,
          items: o.lines.filter((l) => l.procedure_id).map((l) => ({
            procedure_id: l.procedure_id, tooth: l.tooth || undefined, phase: l.phase,
            surfaces: l.surfaces.toUpperCase().split('').filter((s) => 'MODBL'.includes(s)), discount: Number(l.discount) || 0,
          })),
        })),
      } });
      toast(t('saved')); onSaved();
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  return (
    <Dialog title={t('newPlan')} onClose={onClose} wide>
      <form className="stack" onSubmit={submit}>
        <label className="lbl">{t('planTitle')}<input className="input" required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        {options.map((o, oi) => {
          const net = o.lines.reduce((s, l) => s + Math.max(0, (price.get(l.procedure_id) ?? 0) - (Number(l.discount) || 0)), 0);
          return (
            <div key={oi} className="opt">
              <div className="row">
                <input className="input grow" placeholder={`${t('option')} ${oi + 1}`} value={o.label} aria-label={t('option')}
                  onChange={(e) => setOptions(options.map((x, i) => (i === oi ? { ...x, label: e.target.value } : x)))} />
                {options.length > 1 && <button type="button" className="btn btn-sm btn-outline" onClick={() => setOptions(options.filter((_, i) => i !== oi))}>{t('remove')}</button>}
              </div>
              <div className="line-grid caption muted"><span>{t('procedure')}</span><span>{t('tooth')}</span><span>{t('surfaces')}</span><span>{t('phase')}</span><span>{t('discount')}</span><span /></div>
              {o.lines.map((l, li) => {
                const p = procs.find((x) => x.id === l.procedure_id);
                const fee = price.get(l.procedure_id) ?? 0;
                const needsApproval = !can('TPL-DISC') && fee > 0 && (Number(l.discount) / fee) * 100 > limit;
                return (
                  <div key={li} className="line-grid">
                    <select className="input" value={l.procedure_id} onChange={(e) => set(oi, li, { procedure_id: e.target.value })} aria-label={t('procedure')}>
                      <option value="">—</option>
                      {procs.map((x) => <option key={x.id} value={x.id} disabled={x.price === null}>{pick(x)}{x.price !== null ? ` · ${money(x.price)}` : ''}</option>)}
                    </select>
                    <input className="input ltr" placeholder="36" inputMode="numeric" maxLength={2} value={l.tooth} disabled={!p?.chart_condition}
                      required={!!p?.chart_condition && p.category !== 'ortho'} onChange={(e) => set(oi, li, { tooth: e.target.value })} aria-label={t('tooth')} />
                    <input className="input ltr" placeholder="MOD" value={l.surfaces} disabled={!p?.per_surface} required={!!p?.per_surface}
                      onChange={(e) => set(oi, li, { surfaces: e.target.value })} aria-label={t('surfaces')} />
                    <input className="input" type="number" min={1} max={20} value={l.phase} onChange={(e) => set(oi, li, { phase: Number(e.target.value) })} aria-label={t('phase')} />
                    <input className="input" type="number" min={0} max={fee} step="any" value={l.discount} onChange={(e) => set(oi, li, { discount: Number(e.target.value) })}
                      aria-label={t('discount')} title={needsApproval ? t('discountPending') : undefined} style={needsApproval ? { borderColor: 'var(--warning)' } : undefined} />
                    <button type="button" className="btn btn-sm btn-outline" disabled={o.lines.length === 1}
                      onClick={() => setOptions(options.map((x, i) => (i === oi ? { ...x, lines: x.lines.filter((_, j) => j !== li) } : x)))}>×</button>
                  </div>
                );
              })}
              <div className="row">
                <button type="button" className="btn btn-sm btn-outline" onClick={() => setOptions(options.map((x, i) => (i === oi ? { ...x, lines: [...x.lines, blank()] } : x)))}>
                  <Icon name="plus" size="sm" />{t('addLine')}</button>
                <span className="grow" />
                <span>{t('total')} <b className="num">{money(net)}</b></span>
              </div>
            </div>
          );
        })}
        <div className="acts">
          {options.length < 3 && <button type="button" className="btn btn-outline" style={{ marginInlineEnd: 'auto' }} onClick={() => setOptions([...options, { label: '', lines: [blank()] }])}>{t('addOption')}</button>}
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy}>{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function AcceptDialog({ plan, patient, onClose, onSaved }: { plan: Plan; patient: Patient; onClose: () => void; onSaved: () => void }) {
  const { t, money, fail, toast } = useApp();
  const [option, setOption] = useState(plan.options.find((o) => !o.pending_discounts)?.id ?? plan.options[0].id);
  const [signer, setSigner] = useState(`${patient.first_name} ${patient.last_name}`);
  const [sig, setSig] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); if (!sig) return; setBusy(true);
    try {
      await api(`/clinic/plans/${plan.id}/accept`, { method: 'POST', body: { option_id: option, signer_name: signer, signature: sig, device: navigator.userAgent.slice(0, 200) } });
      toast(t('saved')); onSaved();
    } catch (err) { fail(err); } finally { setBusy(false); }
  }
  return (
    <Dialog title={`${t('accept')}: ${plan.title}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="rows">{plan.options.map((o) => (
          <label key={o.id} style={{ cursor: o.pending_discounts ? 'not-allowed' : 'pointer' }}>
            <input type="radio" name="opt" checked={option === o.id} disabled={o.pending_discounts > 0} onChange={() => setOption(o.id)} />
            <span className="grow">{t('option')} {o.position}: {o.label}{o.pending_discounts > 0 && <span className="caption" style={{ color: 'var(--warning)' }}> · {t('discountPending')}</span>}</span>
            <b className="num">{money(o.totals.net)}</b>
          </label>
        ))}</div>
        <label className="lbl">{t('signerName')}<input className="input" required minLength={2} value={signer} onChange={(e) => setSigner(e.target.value)} /></label>
        <SignaturePad onChange={setSig} />
        <div className="acts">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || !sig}>{t('acceptOption')}</button>
        </div>
      </form>
    </Dialog>
  );
}

interface Estimate {
  policy: { id: string; payer_name: string; member_no: string; used: number; annual_limit: number | null; eligibility: { eligible: boolean } | null } | null;
  options: { id: string; label: string; insurance: number; patient: number; limit_left: number | null; items: { id: string; insurance: number; patient: number; covered_pct: number; reason: string | null }[] }[];
}

/** FR-ELG-02, FR-TPL-03: what insurance pays and what the patient pays for each option; sent to the patient on request. */
function PlanInsurance({ planId, accepted }: { planId: string; accepted: string | null }) {
  const { t, money, fail, toast, readOnly } = useApp();
  const [e, setE] = useState<Estimate | null>(null);
  useEffect(() => { api<Estimate>(`/clinic/plans/${planId}/insurance`).then(setE).catch(() => undefined); }, [planId]);
  if (!e) return null;
  if (!e.policy) return <div className="muted small">{t('pe_none')}</div>;
  const reasons = (o: Estimate['options'][number]) => [...new Set(o.items.map((i) => i.reason).filter(Boolean))] as string[];
  return (
    <div className="domain stack" style={{ gap: 8 }}>
      <div className="row"><h3 className="grow">{t('pe_title')}</h3>
        <span className="muted small">{e.policy.payer_name} · <bdi className="num">{e.policy.member_no}</bdi></span>
        {e.policy.eligibility && <span className={`chip ${e.policy.eligibility.eligible ? 'chip-mint' : 'chip-danger'}`}>{t(e.policy.eligibility.eligible ? 'el_eligible' : 'el_notEligible')}</span>}
        {!readOnly && <button className="btn btn-sm btn-outline" onClick={async () => {
          try { await api(`/clinic/plans/${planId}/insurance/send`, { method: 'POST', body: {} }); toast(t('saved')); } catch (err) { fail(err); }
        }}><Icon name="messages" size="sm" />{t('pe_send')}</button>}
      </div>
      <table className="tbl">
        <thead><tr><th>{t('option')}</th><th className="end">{t('ins_share')}</th><th className="end">{t('ins_patientShare')}</th><th /></tr></thead>
        <tbody>{e.options.filter((o) => !accepted || o.id === accepted).map((o) => (
          <tr key={o.id}>
            <td>{o.label}</td>
            <td className="end num">{money(o.insurance)}</td>
            <td className="end num"><b>{money(o.patient)}</b></td>
            <td className="end small">{reasons(o).map((r) => <span key={r} className="chip chip-warning" style={{ marginInlineStart: 4 }}>{t(`pr_${r}` as Key)}</span>)}
              {o.limit_left !== null && <span className="muted"> · {t('pe_limitLeft')} <span className="num">{money(o.limit_left)}</span></span>}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}
