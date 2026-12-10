/**
 * Clinical prediction models (FRD §9): each score with its level, reasons, model version and date (FR-PRD-01),
 * "insufficient data" with what is missing (FR-PRD-04), the dentist's agreement (FR-PRD-03), the pilot label
 * (FR-PRD-05), the prevention and maintenance the score suggests, and the surgical alert that must be
 * acknowledged before an extraction is marked done (FR-SUR-03).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import type { Patient } from '../PatientFile';

type Level = 'low' | 'moderate' | 'high' | 'extreme';
interface Factor { code: string; effect: 'up' | 'down'; weight: number; value?: string | number }
interface Pred {
  id: string; model: string; version: string; subject: string; status: 'scored' | 'insufficient'; level: Level | null; value: number | null;
  result: any; factors: Factor[]; missing: string[]; computed_at: string; label: 'live' | 'pilot';
  acknowledged_at: string | null; acknowledged_by_name: string | null; ack_note: string | null;
  my_feedback: { agree: boolean; reason: string | null } | null; agreed: number; disagreed: number;
  item: { tooth: string | null; name_ar: string; name_en: string } | null;
  history: { id: string; version: string; status: string; level: Level | null; value: number | null; computed_at: string }[];
}
interface Factors { sugar: string | null; fluoride: string | null; smoking: string | null; cigarettes_per_day: number | null; height_cm: number | null; weight_kg: number | null }
interface Nerve { images: { id: string; taken_at: string }[]; assessments: { id: string; image_id: string; tooth: string; ai_class: string | null; ai_confidence: number | null; ai_note: string | null; class: string | null }[] }

const ORDER = ['PRD-CARIES', 'PRD-PERIO', 'PRD-SURG', 'PRD-SYS'];
const LEVEL_CHIP: Record<Level, string> = { low: 'chip-mint', moderate: 'chip-warning', high: 'chip-danger', extreme: 'chip-danger' };
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

export function RiskTab({ patient }: { patient: Patient }) {
  const { t, fail, can } = useApp();
  const [data, setData] = useState<{ predictions: Pred[]; factors: Factors | null } | null>(null);
  const [nerve, setNerve] = useState<Nerve | null>(null);
  const load = () => {
    api<{ predictions: Pred[]; factors: Factors | null }>(`/clinic/patients/${patient.id}/predictions`).then(setData).catch(fail);
    if (can('PRD-SURG')) api<Nerve>(`/clinic/patients/${patient.id}/nerve`).then(setNerve).catch(() => setNerve(null));
  };
  useEffect(load, [patient.id]);
  if (!data) return null;
  const preds = [...data.predictions].sort((a, b) => ORDER.indexOf(a.model) - ORDER.indexOf(b.model) || (a.item?.tooth ?? '').localeCompare(b.item?.tooth ?? ''));
  return (
    <div className="grid">
      <div className="stack" style={{ gridColumn: 'span 8', gap: 16 }}>
        <p className="muted small" style={{ margin: 0 }}>{t('prd_lead')}</p>
        {preds.map((p) => <ScoreCard key={p.id} p={p} patient={patient} nerve={nerve} onChange={load} />)}
        {can('PRD-SURG') && !preds.some((p) => p.model === 'PRD-SURG') && (
          <section className="card stack" style={{ gap: 6 }}>
            <h2 className="card-t">{t('prd_PRD-SURG')}</h2>
            <span className="muted small">{t('prd_noExtractions')}</span>
          </section>
        )}
      </div>
      <HabitsForm patient={patient} factors={data.factors} onSaved={load} />
    </div>
  );
}

function missingText(t: (k: Key) => string, m: string) {
  const [code, drug] = m.split(':');
  return `${t(`miss_${code}` as Key) ?? code}${drug ? ` (${drug})` : ''}`;
}

function ScoreCard({ p, patient, nerve, onChange }: { p: Pred; patient: Patient; nerve: Nerve | null; onChange: () => void }) {
  const { t, locale, fail, toast, readOnly, pick } = useApp();
  const [disagree, setDisagree] = useState(false);
  const [ackOpen, setAckOpen] = useState(false);
  const scored = p.status === 'scored';
  async function vote(agree: boolean, reason?: string) {
    try { await api(`/clinic/predictions/${p.id}/feedback`, { method: 'POST', body: { agree, reason } }); toast(t('saved')); setDisagree(false); onChange(); } catch (e) { fail(e); }
  }
  const title = p.model === 'PRD-SURG' && p.item ? `${t('prd_PRD-SURG')} · ${pick(p.item)}${p.item.tooth ? ` #${p.item.tooth}` : ''}` : t(`prd_${p.model}` as Key);
  const needsAck = p.model === 'PRD-SURG' && p.result?.requires_ack && !p.acknowledged_at;
  return (
    <section className={`card stack risk-card${needsAck ? ' risk-alert' : ''}`} style={{ gap: 12 }} aria-label={title}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <h2 className="card-t grow" style={{ margin: 0 }}>{title}</h2>
        {p.label === 'pilot' && <span className="chip chip-violet">{t('prd_pilot')}</span>}
        {scored && p.level ? <span className={`chip ${LEVEL_CHIP[p.level]}`}>{t(`lvl_${p.level}` as Key)}</span>
          : <span className="chip chip-ink">{t('prd_insufficient')}</span>}
      </div>
      <div className="caption muted">{t('prd_version')} <bdi className="num">{p.version}</bdi> · {t('prd_computed')} {fmtDate(p.computed_at, locale)}</div>

      {needsAck && <div className="banner danger caption">{t('prd_mustAck')}</div>}
      {!scored && (
        <div className="banner warning stack" style={{ gap: 4 }}>
          <b className="small">{t('prd_insufficientHint')}</b>
          <ul className="small" style={{ margin: 0, paddingInlineStart: 18 }}>{p.missing.filter((m) => !['smoking', 'bone_loss_xray', 'previous_exam', 'age', 'plaque', 'cbct', 'nerve_assessment'].includes(m) || p.model === 'PRD-SYS').map((m) => <li key={m}>{missingText(t, m)}</li>)}</ul>
        </div>
      )}

      {scored && p.model === 'PRD-CARIES' && <Caries p={p} patient={patient} />}
      {scored && p.model === 'PRD-PERIO' && <Perio p={p} patient={patient} />}
      {p.model === 'PRD-SURG' && <Surg p={p} nerve={nerve} onChange={onChange} />}
      {scored && p.model === 'PRD-SYS' && <Sys p={p} />}

      {p.factors.length > 0 && (
        <div className="stack" style={{ gap: 6 }}>
          <span className="eyebrow">{t('prd_why')}</span>
          <div className="factors">{p.factors.map((f) => (
            <div key={f.code} className="factor">
              <span className={`arrow ${f.effect}`} aria-hidden="true">{f.effect === 'up' ? '▲' : '▼'}</span>
              <span className="grow">{t(`prf_${f.code}` as Key) ?? f.code}</span>
              {f.value !== undefined && f.value !== '' && <bdi className="caption muted">{factorValue(t, f)}</bdi>}
            </div>
          ))}</div>
        </div>
      )}
      {scored && p.missing.length > 0 && <div className="caption muted">{t('prd_alsoMissing')} {p.missing.map((m) => missingText(t, m)).join('، ')}</div>}

      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: 10 }}>
        {scored && !readOnly && <>
          <button className={`btn btn-sm ${p.my_feedback?.agree === true ? 'btn-ink' : 'btn-outline'}`} onClick={() => vote(true)}><Icon name="check" size="sm" />{t('prd_agree')}</button>
          <button className={`btn btn-sm ${p.my_feedback?.agree === false ? 'btn-ink' : 'btn-outline'}`} onClick={() => setDisagree(true)}>{t('prd_disagree')}</button>
        </>}
        {p.my_feedback && <span className="caption muted">{p.my_feedback.agree ? t('prd_youAgreed') : `${t('prd_youDisagreed')}: ${p.my_feedback.reason ?? ''}`}</span>}
        <span className="grow" />
        {(p.agreed + p.disagreed) > 0 && <span className="caption muted">{t('prd_votes')}: <bdi className="num">{p.agreed} ✓ · {p.disagreed} ✗</bdi></span>}
        {needsAck && !readOnly && <button className="btn btn-sm btn-ink" onClick={() => setAckOpen(true)}>{t('prd_ack')}</button>}
        {p.acknowledged_at && <span className="chip chip-mint">{t('prd_acked')} · {p.acknowledged_by_name} · {fmtDate(p.acknowledged_at, locale)}</span>}
      </div>

      {p.history.length > 0 && (
        <details className="small">
          <summary className="caption muted">{t('prd_history')} ({p.history.length})</summary>
          <div className="rows" style={{ marginTop: 6 }}>{p.history.map((h) => (
            <div key={h.id}><span className="grow caption">{fmtDate(h.computed_at, locale)} · <bdi className="num">{h.version}</bdi></span>
              {h.level ? <span className={`chip ${LEVEL_CHIP[h.level]}`}>{t(`lvl_${h.level}` as Key)}</span> : <span className="chip">{t('prd_insufficient')}</span>}</div>
          ))}</div>
        </details>
      )}

      {disagree && <DisagreeDialog onClose={() => setDisagree(false)} onSend={(r) => vote(false, r)} />}
      {ackOpen && <AckDialog id={p.id} onClose={() => setAckOpen(false)} onDone={() => { setAckOpen(false); onChange(); }} />}
    </section>
  );
}

function factorValue(t: (k: Key) => string, f: Factor) {
  const v = String(f.value);
  if (f.code === 'sugar') return t(`rf_sugar_${v}` as Key)?.split(' (')[0] ?? v;
  if (f.code === 'fluoride') return t(`rf_fluoride_${v}` as Key) ?? v;
  if (f.code === 'nerve_proximity') return t(`nerve_${v}` as Key) ?? v;
  return v;
}

function Caries({ p, patient }: { p: Pred; patient: Patient }) {
  const { t } = useApp();
  const r = p.result as { score: number; recall_months: number; prevention: { code: string; reason: string }[] };
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="risk-tiles">
        <div><span className="caption muted">{t('prd_score')}</span><b className="num">{r.score}</b></div>
        <div><span className="caption muted">{t('prd_recall')}</span><b className="num">{r.recall_months} <small>{t('prd_months')}</small></b></div>
      </div>
      {r.prevention.length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="eyebrow">{t('prd_prevention')}</span>
          {r.prevention.map((x) => <span key={x.code} className="chip chip-blue">{t(`prev_${x.reason}` as Key)}</span>)}
          <span className="grow" />
          <AddPlan patient={patient} title={t('prd_planTitleCaries')} items={r.prevention.map((x) => ({ code: x.code }))} />
        </div>
      )}
    </div>
  );
}

function Perio({ p, patient }: { p: Pred; patient: Patient }) {
  const { t } = useApp();
  const [, setParams] = useSearchParams();
  const r = p.result as { diagnosis: string; stage: string | null; grade: string | null; extent: string | null; progression_12m: number; tooth_loss_10y: Record<string, number>; teeth_at_risk: string[]; maintenance_months: number; refer: boolean; plan: { code: string; quadrants: string[] }[] };
  const teeth = Object.entries(r.tooth_loss_10y);
  const UP = ['18', '17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27', '28'];
  const LO = ['48', '47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37', '38'];
  const shade = (v: number | undefined) => v === undefined ? 'none' : v >= 0.4 ? 'hi' : v >= 0.2 ? 'md' : v >= 0.08 ? 'lo' : 'ok';
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <span className="chip chip-ink">{t(`dx_${r.diagnosis}` as Key)}</span>
        {r.stage && <span className="chip">{t('prd_stage')} <b className="num">{r.stage}</b></span>}
        {r.grade && <span className={`chip ${r.grade === 'C' ? 'chip-danger' : ''}`}>{t('prd_grade')} <b className="num">{r.grade}</b></span>}
        {r.extent && <span className="chip">{t(`ext_${r.extent}` as Key)}</span>}
      </div>
      <div className="risk-tiles">
        <div><span className="caption muted">{t('prd_progression')}</span><b className="num">{pct(r.progression_12m)}</b></div>
        <div><span className="caption muted">{t('prd_maintenance')}</span><b className="num">{r.maintenance_months} <small>{t('prd_months')}</small></b></div>
      </div>
      {teeth.length > 0 && (
        <div className="stack" style={{ gap: 6 }}>
          <span className="eyebrow">{t('prd_toothLoss')}</span>
          <div className="loss-map" dir="ltr" role="img" aria-label={t('prd_toothLoss')}>
            {[UP, LO].map((arch, i) => (
              <div key={i} className="loss-row">{arch.map((tooth) => {
                const v = r.tooth_loss_10y[tooth];
                return <span key={tooth} className={`loss ${shade(v)}`} title={v === undefined ? tooth : `${tooth}: ${pct(v)}`}><b>{tooth}</b>{v !== undefined && <small>{Math.round(v * 100)}</small>}</span>;
              })}</div>
            ))}
          </div>
          {r.teeth_at_risk.length === 0 && <span className="caption muted">{t('prd_noTeethAtRisk')}</span>}
        </div>
      )}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {r.refer && <span className="chip chip-warning">{t('prd_refer')}</span>}
        {r.refer && <button className="btn btn-sm btn-outline" onClick={() => setParams({ tab: 'referrals' }, { replace: true })}>{t('prd_makeReferral')}</button>}
        <span className="grow" />
        {r.plan.length > 0 && <AddPlan patient={patient} title={t('prd_planTitlePerio')} items={r.plan.flatMap((x) => (x.quadrants.length ? x.quadrants.map(() => ({ code: x.code })) : [{ code: x.code }]))} />}
      </div>
    </div>
  );
}

function Surg({ p, nerve, onChange }: { p: Pred; nerve: Nerve | null; onChange: () => void }) {
  const { t, readOnly, fail, toast } = useApp();
  const r = p.result as { mronj: { level: Level; pct: number; drug: string } | null; nerve: { class: string; decided: boolean; suggestion: string | null } | null; requires_ack: boolean; drugs?: string[] };
  const tooth = p.item?.tooth;
  const wisdom = tooth === '38' || tooth === '48';
  const cbct = nerve?.images[0];
  const [cls, setCls] = useState(r.nerve?.class ?? '');
  async function read() {
    if (!cbct) return;
    try { await api(`/clinic/images/${cbct.id}/nerve`, { method: 'POST', body: { tooth } }); onChange(); } catch (e) { fail(e); }
  }
  async function decide(v: string) {
    if (!cbct) return;
    setCls(v);
    try { await api(`/clinic/images/${cbct.id}/nerve`, { method: 'PUT', body: { tooth, class: v } }); toast(t('saved')); onChange(); } catch (e) { fail(e); }
  }
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="risk-tiles">
        <div>
          <span className="caption muted">{t('prd_mronj')}</span>
          {r.mronj ? <><b className="num">{r.mronj.pct}%</b><span className="caption">{r.mronj.drug}</span></>
            : r.drugs?.length ? <span className="caption warning-t">{r.drugs.join('، ')}: {t('med_detailsMissing')}</span>
              : <span className="caption">{t('prd_noAntiresorptive')}</span>}
        </div>
        {wisdom && (
          <div>
            <span className="caption muted">{t('prd_nerve')}</span>
            {r.nerve ? <><b>{t(`nerve_${r.nerve.class}` as Key)}</b><span className="caption">{r.nerve.decided ? t('prd_confirmed') : t('prd_aiProposal')}</span></>
              : <span className="caption">{cbct ? t('miss_nerve_assessment') : t('miss_cbct')}</span>}
          </div>
        )}
      </div>
      {r.nerve?.suggestion && <div className="banner warning caption">{t(`sug_${r.nerve.suggestion}` as Key)}</div>}
      {wisdom && cbct && !readOnly && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {!r.nerve && <button className="btn btn-sm btn-outline" onClick={read}><Icon name="ai-spark" size="sm" />{t('prd_readNerve')}</button>}
          <label className="row caption" style={{ gap: 6 }}>{t('prd_nerveConfirm')}
            <select className="input input-sm" style={{ width: 170 }} value={cls} onChange={(e) => decide(e.target.value)}>
              <option value="" disabled>—</option>
              {['no_contact', 'within_2mm', 'contact'].map((c) => <option key={c} value={c}>{t(`nerve_${c}` as Key)}</option>)}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

function Sys({ p }: { p: Pred }) {
  const { t } = useApp();
  const r = p.result as { already_diagnosed?: boolean; bmi?: number; probability?: number; suggest_hba1c: boolean };
  if (r.already_diagnosed) return <span className="muted small">{t('prd_alreadyDiabetic')}</span>;
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="risk-tiles">
        <div><span className="caption muted">{t('prd_probability')}</span><b className="num">{pct(r.probability ?? 0)}</b></div>
        <div><span className="caption muted">{t('prd_bmi')}</span><b className="num">{r.bmi}</b></div>
      </div>
      {r.suggest_hba1c && <div className="banner warning caption">{t('prd_hba1c')}</div>}
    </div>
  );
}

/** One click: the suggested procedures become a draft plan the dentist edits and presents (FR-CAR-03, FR-PRP-03). */
function AddPlan({ patient, title, items }: { patient: Patient; title: string; items: { code: string }[] }) {
  const { t, fail, toast, readOnly, can } = useApp();
  const [busy, setBusy] = useState(false);
  if (readOnly || !can('TPL-PLAN')) return null;
  async function add() {
    setBusy(true);
    try {
      const procs = await api<{ id: string; code: string }[]>('/clinic/procedures');
      const list = items.map((i) => procs.find((x) => x.code === i.code)).filter(Boolean) as { id: string }[];
      await api(`/clinic/patients/${patient.id}/plans`, { method: 'POST', body: { title, options: [{ label: title, items: list.map((x) => ({ procedure_id: x.id })) }] } });
      toast(t('prd_planAdded'));
    } catch (e) { fail(e); } finally { setBusy(false); }
  }
  return <button className="btn btn-sm btn-ink" disabled={busy} onClick={add}><Icon name="plus" size="sm" />{t('prd_addToPlan')}</button>;
}

function DisagreeDialog({ onClose, onSend }: { onClose: () => void; onSend: (reason: string) => void }) {
  const { t } = useApp();
  const [reason, setReason] = useState('');
  return (
    <Dialog title={t('prd_disagreeWhy')} onClose={onClose}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); onSend(reason.trim()); }}>
        <textarea className="input" rows={3} required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        <span className="caption muted">{t('prd_disagreeHint')}</span>
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function AckDialog({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const { t, fail } = useApp();
  const [note, setNote] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    try { await api(`/clinic/predictions/${id}/acknowledge`, { method: 'POST', body: { note: note.trim() || undefined } }); onDone(); } catch (err) { fail(err); }
  }
  return (
    <Dialog title={t('prd_ack')} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p className="small" style={{ margin: 0 }}>{t('prd_mustAck')}</p>
        <label className="lbl">{t('prd_ackNote')}<textarea className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink"><Icon name="check" size="sm" />{t('prd_ack')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function HabitsForm({ patient, factors, onSaved }: { patient: Patient; factors: Factors | null; onSaved: () => void }) {
  const { t, fail, toast, readOnly } = useApp();
  const init = () => ({
    sugar: factors?.sugar ?? '', fluoride: factors?.fluoride ?? '', smoking: factors?.smoking ?? '',
    cigarettes_per_day: factors?.cigarettes_per_day?.toString() ?? '', height_cm: factors?.height_cm?.toString() ?? '', weight_kg: factors?.weight_kg?.toString() ?? '',
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [factors]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const n = (s: string) => (s.trim() === '' ? null : Number(s));
    try {
      await api(`/clinic/patients/${patient.id}/risk-factors`, { method: 'PUT', body: {
        sugar: f.sugar || null, fluoride: f.fluoride || null, smoking: f.smoking || null,
        cigarettes_per_day: f.smoking === 'current' ? n(f.cigarettes_per_day) : null, height_cm: n(f.height_cm), weight_kg: n(f.weight_kg),
      } });
      toast(t('saved')); onSaved();
    } catch (err) { fail(err); }
  }
  const sel = (key: 'sugar' | 'fluoride' | 'smoking', opts: string[]) => (
    <label className="lbl">{t(`rf_${key}` as Key)}
      <select className="input" value={f[key]} disabled={readOnly} onChange={(e) => setF({ ...f, [key]: e.target.value })}>
        <option value="">{t('rf_unknown')}</option>
        {opts.map((o) => <option key={o} value={o}>{t(`rf_${key}_${o}` as Key)}</option>)}
      </select></label>
  );
  return (
    <aside className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
      <h2 className="card-t">{t('rf_title')}</h2>
      <span className="caption muted">{t('rf_hint')}</span>
      <form className="form" onSubmit={submit}>
        {sel('sugar', ['low', 'moderate', 'high'])}
        {sel('fluoride', ['none', 'toothpaste', 'toothpaste_plus'])}
        {sel('smoking', ['never', 'former', 'current'])}
        {f.smoking === 'current' && <label className="lbl">{t('rf_cigs')}<input className="input" inputMode="numeric" value={f.cigarettes_per_day} disabled={readOnly} onChange={(e) => setF({ ...f, cigarettes_per_day: e.target.value.replace(/\D/g, '') })} /></label>}
        <div className="row" style={{ gap: 8 }}>
          <label className="lbl grow">{t('rf_height')}<input className="input" inputMode="decimal" value={f.height_cm} disabled={readOnly} onChange={(e) => setF({ ...f, height_cm: e.target.value })} /></label>
          <label className="lbl grow">{t('rf_weight')}<input className="input" inputMode="decimal" value={f.weight_kg} disabled={readOnly} onChange={(e) => setF({ ...f, weight_kg: e.target.value })} /></label>
        </div>
        {!readOnly && <button className="btn btn-ink"><Icon name="check" size="sm" />{t('save')}</button>}
      </form>
    </aside>
  );
}
