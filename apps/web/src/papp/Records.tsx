/** The medical file in the app (FR-MED-01..10), medications, treatment plans with e-signature, consent forms. */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApp } from '../app-context';
import type { Key } from '../i18n';
import { Icon } from '../icons';
import { SignaturePad } from '../ui';
import { papi, pfile } from './api';
import { dateIn, Frame, ProfileHead, useProfile } from './PatientApp';

const KINDS = ['condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination'] as const;
type Kind = typeof KINDS[number];

interface ClinicItem { id: string; kind: string; label: string; detail: string | null; severity: string | null; source: string; recorded_at: string; data: any; verified: boolean }
interface FileView {
  clinic: ClinicItem[]; reported: ClinicItem[];
  notes: { id: string; body: any; signed_at: string; dentist: string }[];
  images: { id: string; kind: string; taken_at: string; thumb: string | null; preview: string | null }[];
}
interface Entry { id: string; kind: Kind; label: string; detail: string | null; severity: string | null; data: any; entry_date: string | null; file_name: string | null; via_ai: boolean; hidden: boolean }
interface Proposal { kind: Kind; label: string; detail?: string | null; value?: string | null; unit?: string | null; reference_range?: string | null; date?: string | null; severity?: string | null; dental_alert?: string | null; keep: boolean }

const noteText = (b: any) => typeof b === 'string' ? b : [b?.complaint, b?.findings, ...(b?.procedures ?? []), b?.plan, b?.next_visit].filter(Boolean).join(' · ');

export function FileTab() {
  const { t, locale, fail, toast } = useApp();
  const { p } = useProfile();
  const [f, setF] = useState<FileView | null>(null);
  const [mine, setMine] = useState<Entry[] | null>(null);
  const [seg, setSeg] = useState<'clinic' | 'mine' | 'images'>('clinic');
  const [proposals, setProposals] = useState<{ file_ref: string; summary: string | null; entries: Proposal[] } | null>(null);
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const load = () => {
    papi<FileView>(`/p/${p.id}/file`).then(setF).catch(fail);
    papi<Entry[]>(`/entries?subject=${p.id}`).then(setMine).catch(fail);
  };
  useEffect(() => { load(); }, [p.id]);

  const upload = async (file: File) => {
    setReading(true);
    try {
      const r = await papi<{ file_ref: string; summary: string | null; entries: Omit<Proposal, 'keep'>[] }>(`/entries/read?name=${encodeURIComponent(file.name)}`, { raw: file });
      setProposals({ ...r, entries: r.entries.map((e) => ({ ...e, keep: true })) });
      setSeg('mine');
    } catch (e) { fail(e); } finally { setReading(false); if (input.current) input.current.value = ''; }
  };
  const saveProposals = async () => {
    if (!proposals) return;
    const kept = proposals.entries.filter((e) => e.keep);
    const entries = kept.length ? kept.map((e) => ({
      kind: e.kind, label: e.label, detail: e.detail ?? undefined, severity: e.severity === 'low' || e.severity === 'moderate' || e.severity === 'high' ? e.severity : undefined,
      entry_date: e.date && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : undefined, file_ref: proposals.file_ref, via_ai: true, subject_link: p.relation === 'family' ? p.id : undefined,
      data: { ...(e.value ? { value: String(e.value) } : {}), ...(e.unit ? { unit: e.unit } : {}), ...(e.reference_range ? { reference_range: e.reference_range } : {}), ...(e.dental_alert ? { dental_alert: e.dental_alert } : {}) },
    })) : [{ kind: 'report' as const, label: proposals.file_ref.split('|')[1] ?? 'File', file_ref: proposals.file_ref, via_ai: false, subject_link: p.relation === 'family' ? p.id : undefined, data: {} }];
    try { await papi('/entries', { body: { entries } }); setProposals(null); toast(t('saved')); load(); } catch (e) { fail(e); }
  };
  const patch = async (id: string, body: object) => { try { await papi(`/entries/${id}`, { method: 'PATCH', body }); load(); } catch (e) { fail(e); } };
  const del = async (id: string) => { if (!confirm(t('pa_delete') + '?')) return; try { await papi(`/entries/${id}`, { method: 'DELETE' }); load(); } catch (e) { fail(e); } };
  const open = async (id: string) => { try { window.open(await pfile(`/entries/${id}/file`), '_blank'); } catch (e) { fail(e); } };

  const fromClinic = f?.clinic ?? [];
  return (
    <Frame>
      <ProfileHead />
      <div className="seg full" role="tablist">
        {(['clinic', 'mine', 'images'] as const).filter((s) => s !== 'images' || (f?.images.length ?? 0) > 0).map((s) => (
          <button key={s} role="tab" aria-selected={seg === s} className={seg === s ? 'on' : ''} onClick={() => setSeg(s)}>{t(s === 'clinic' ? 'pa_fromClinic' : s === 'mine' ? 'pa_myEntries' : 'pa_images')}</button>
        ))}
      </div>

      {seg === 'clinic' && f && (<>
        {!fromClinic.length && !f.notes.length && <div className="card empty"><Icon name="clinical-records" size="lg" /><p>{t('pa_nothing')}</p></div>}
        {fromClinic.length > 0 && (
          <div className="card rows">
            {fromClinic.map((i) => (
              <div key={i.id}>
                <span className={`chip ${i.kind === 'allergy' ? 'chip-danger' : 'chip-blue'}`}>{t(`pa_k_${i.kind}` as Key)}</span>
                <div className="grow"><b>{i.label}</b>{i.detail && <span className="muted small"> · {i.detail}</span>}</div>
              </div>
            ))}
          </div>
        )}
        {f.notes.length > 0 && (<>
          <span className="lbl">{t('pa_notes')}</span>
          <div className="card rows">
            {f.notes.map((n) => <div key={n.id} style={{ alignItems: 'flex-start' }}><div className="grow"><b className="small">{n.dentist} · {dateIn(n.signed_at, locale)}</b><p className="small" style={{ margin: 0 }}>{noteText(n.body)}</p></div></div>)}
          </div>
        </>)}
      </>)}

      {seg === 'mine' && (<>
        <div className="card mint stack" style={{ gap: 10 }}>
          <div className="row"><span className="it"><Icon name="ai-spark" /></span><div className="grow"><b>{t('pa_upload')}</b><p className="small muted" style={{ margin: 0 }}>{t('pa_uploadLead')}</p></div></div>
          {p.relation === 'family' && <span className="small">{t('pa_familyFile')} <b>{p.first_name}</b></span>}
          <input ref={input} type="file" accept="application/pdf,image/*" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          <div className="row">
            <button className="btn btn-ink grow" disabled={reading} onClick={() => input.current?.click()}>{reading ? t('pa_reading') : t('pa_upload')}</button>
            <button className="btn btn-outline" onClick={() => setAdding(true)}><Icon name="plus" size="sm" />{t('pa_addEntry')}</button>
          </div>
        </div>
        {proposals && (
          <div className="card stack" role="region" aria-label={t('pa_proposals')}>
            {proposals.summary && <p className="small" style={{ margin: 0 }}>{proposals.summary}</p>}
            <p className="small muted" style={{ margin: 0 }}>{proposals.entries.length ? t('pa_proposals') : t('pa_noProposals')}</p>
            {proposals.entries.map((e, i) => (
              <div key={i} className={`proposal ${e.keep ? '' : 'off'}`}>
                <label className="row"><input type="checkbox" checked={e.keep} onChange={(x) => setProposals({ ...proposals, entries: proposals.entries.map((y, j) => j === i ? { ...y, keep: x.target.checked } : y) })} />
                  <select className="input sm" value={e.kind} onChange={(x) => setProposals({ ...proposals, entries: proposals.entries.map((y, j) => j === i ? { ...y, kind: x.target.value as Kind } : y) })}>
                    {KINDS.map((k) => <option key={k} value={k}>{t(`pa_k_${k}` as Key)}</option>)}
                  </select>
                </label>
                <input className="input" aria-label={t('pa_label')} value={e.label} onChange={(x) => setProposals({ ...proposals, entries: proposals.entries.map((y, j) => j === i ? { ...y, label: x.target.value } : y) })} />
                {(e.value || e.unit) && <span className="small num">{t('pa_value')}: <bdi>{e.value} {e.unit}</bdi>{e.reference_range ? ` (${e.reference_range})` : ''}</span>}
                {e.dental_alert && <div className="banner warning small"><b>{t('pa_dentalAlert')}:</b> {e.dental_alert}</div>}
              </div>
            ))}
            <div className="row"><button className="btn btn-ink grow" onClick={saveProposals}>{t('pa_saveEntries')}</button><button className="btn btn-outline" onClick={() => setProposals(null)}>{t('cancel')}</button></div>
          </div>
        )}
        {adding && <EntryForm subject={p.relation === 'family' ? p.id : undefined} onDone={() => { setAdding(false); load(); }} />}
        {mine && !mine.length && !proposals && <div className="card empty"><Icon name="clinical-records" size="lg" /><p>{t('pa_nothing')}</p></div>}
        {mine && mine.length > 0 && (
          <div className="card rows">
            {mine.map((e) => {
              const c = f?.reported.find((r) => r.label === e.label && r.kind === e.kind);
              return (
                <div key={e.id} style={{ alignItems: 'flex-start', opacity: e.hidden ? 0.55 : 1 }}>
                  <span className={`chip ${e.kind === 'allergy' ? 'chip-danger' : 'chip-blue'}`}>{t(`pa_k_${e.kind}` as Key)}</span>
                  <div className="grow">
                    <b>{e.label}</b>{e.data?.value && <span className="num small"> · <bdi>{e.data.value} {e.data.unit ?? ''}</bdi></span>}
                    {e.detail && <div className="small muted">{e.detail}</div>}
                    {e.data?.dental_alert && <div className="small warning-t">{e.data.dental_alert}</div>}
                    <div className="row small" style={{ gap: 8, flexWrap: 'wrap' }}>
                      {e.hidden ? <span className="chip">{t('pa_hidden')}</span> : c && <span className={`chip ${c.verified ? 'chip-mint' : 'chip-warning'}`}>{t(c.verified ? 'pa_verified' : 'pa_unverified')}</span>}
                      {e.file_name && <button className="link" onClick={() => open(e.id)}>{t('pa_viewFile')}</button>}
                      <button className="link" onClick={() => patch(e.id, { hidden: !e.hidden })}>{t(e.hidden ? 'pa_show' : 'pa_hide')}</button>
                      <button className="link danger-t" onClick={() => del(e.id)}>{t('pa_delete')}</button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>)}

      {seg === 'images' && f && (
        <div className="img-grid">
          {f.images.map((i) => i.thumb && <a key={i.id} href={i.preview ?? '#'} target="_blank" rel="noreferrer"><img src={i.thumb} alt={i.kind} /><span className="small muted">{dateIn(i.taken_at, locale)}</span></a>)}
        </div>
      )}
    </Frame>
  );
}

function EntryForm({ subject, onDone }: { subject?: string; onDone: () => void }) {
  const { t, fail } = useApp();
  const [e, setE] = useState({ kind: 'condition' as Kind, label: '', detail: '', value: '', entry_date: '' });
  const save = async (x: React.FormEvent) => {
    x.preventDefault();
    try {
      await papi('/entries', { body: { entries: [{ kind: e.kind, label: e.label, detail: e.detail || undefined, entry_date: e.entry_date || undefined, subject_link: subject, data: e.value ? { value: e.value } : {} }] } });
      onDone();
    } catch (err) { fail(err); }
  };
  return (
    <form className="card stack" onSubmit={save}>
      <label className="lbl">{t('pa_kind')}<select className="input" value={e.kind} onChange={(x) => setE({ ...e, kind: x.target.value as Kind })}>{KINDS.map((k) => <option key={k} value={k}>{t(`pa_k_${k}` as Key)}</option>)}</select></label>
      <label className="lbl">{t('pa_label')}<input className="input" required value={e.label} onChange={(x) => setE({ ...e, label: x.target.value })} /></label>
      {e.kind === 'lab' && <label className="lbl">{t('pa_value')}<input className="input" dir="ltr" value={e.value} onChange={(x) => setE({ ...e, value: x.target.value })} /></label>}
      <label className="lbl">{t('pa_detail')}<input className="input" value={e.detail} onChange={(x) => setE({ ...e, detail: x.target.value })} /></label>
      <label className="lbl">{t('pa_date')}<input className="input" type="date" value={e.entry_date} onChange={(x) => setE({ ...e, entry_date: x.target.value })} /></label>
      <div className="row"><button className="btn btn-ink grow">{t('save')}</button><button type="button" className="btn btn-outline" onClick={onDone}>{t('cancel')}</button></div>
    </form>
  );
}

// ───────────────────────────── Medications

interface Rx { id: string; signed_at: string; dentist_name: string; verify_code?: string; items: { id: string; name_ar: string; name_en: string; form: string | null; strength: string | null; dose: string; frequency: string; duration_days: number; instructions: string | null }[] }

export function MedsPage() {
  const { t, locale, pick, fail } = useApp();
  const { p, base } = useProfile();
  const [list, setList] = useState<Rx[] | null>(null);
  useEffect(() => { papi<Rx[]>(`/p/${p.id}/medications`).then(setList).catch(fail); }, [p.id]);
  return (
    <Frame title={t('pa_meds')} back={`${base}/home`}>
      {list && !list.length && <div className="card empty"><Icon name="supplies" size="lg" /><p>{t('pa_noMeds')}</p></div>}
      {list?.map((rx) => (
        <div key={rx.id} className="card stack" style={{ gap: 8 }}>
          <div className="row"><span className="it"><Icon name="supplies" /></span><div className="grow"><b>{t('pa_rxFrom')} {rx.dentist_name}</b><span className="muted small"> · {dateIn(rx.signed_at, locale)}</span></div></div>
          <div className="rows">
            {rx.items.map((i) => (
              <div key={i.id} style={{ alignItems: 'flex-start' }}>
                <div className="grow"><b>{pick(i)}</b>{i.strength && <span className="muted small"> {i.strength}</span>}
                  <div className="small"><bdi>{i.dose}</bdi> · <bdi>{i.frequency}</bdi> · {i.duration_days} {t('days')}</div>
                  {i.instructions && <div className="small muted">{i.instructions}</div>}
                </div>
              </div>
            ))}
          </div>
          {rx.verify_code && <Link className="link" to={`/v/${rx.verify_code}`} target="_blank">{rx.verify_code}</Link>}
        </div>
      ))}
    </Frame>
  );
}

// ───────────────────────────── Treatment plans (FR-PLAN: accept and sign in the app)

interface PlanItem { id: string; name_ar: string; name_en: string; tooth: number | null; fee: number; discount: number; status: string }
interface Plan { id: string; status: string; title: string | null; dentist_name: string; accepted_option_id: string | null; created_at: string; options: { id: string; label: string; items: PlanItem[]; totals: { net: number; done: number; gross: number; discount: number } }[] }

export function PlansPage() {
  const { t, locale, pick, fail, toast } = useApp();
  const { p, money, base } = useProfile();
  const [list, setList] = useState<Plan[] | null>(null);
  const [signing, setSigning] = useState<{ plan: string; option: string } | null>(null);
  const [sig, setSig] = useState<string | null>(null);
  const [name, setName] = useState(p.name);
  const load = () => papi<Plan[]>(`/p/${p.id}/plans`).then(setList).catch(fail);
  useEffect(() => { load(); }, [p.id]);
  const accept = async () => {
    if (!signing || !sig) return;
    try {
      await papi(`/p/${p.id}/plans/${signing.plan}/accept`, { body: { option_id: signing.option, signer_name: name, signature: sig } });
      setSigning(null); setSig(null); toast(t('pa_accepted')); load();
    } catch (e) { fail(e); }
  };
  return (
    <Frame title={t('pa_plans')} back={`${base}/home`}>
      {list && !list.length && <div className="card empty"><Icon name="tooth" size="lg" /><p>{t('pa_noPlans')}</p></div>}
      {list?.map((pl) => {
        const opts = pl.accepted_option_id ? pl.options.filter((o) => o.id === pl.accepted_option_id) : pl.options;
        return (
          <div key={pl.id} className="stack" style={{ gap: 8 }}>
            <div className="row"><b className="grow">{pl.title || t('pa_plans')}</b><span className="muted small">{pl.dentist_name} · {dateIn(pl.created_at, locale)}</span></div>
            {opts.map((o) => {
              const live = o.items.filter((i) => i.status !== 'cancelled');
              const done = live.filter((i) => i.status === 'done').length;
              return (
                <div key={o.id} className="card plan">
                  <div className="row"><b className="grow">{o.label}</b>{pl.accepted_option_id && <span className="chip chip-mint">{t('pa_accepted')}</span>}</div>
                  {pl.accepted_option_id && (<>
                    <div className="steps">{live.map((i) => <i key={i.id} className={i.status === 'done' ? 'on' : ''} />)}</div>
                    <div className="meta"><span>{t('pa_progress')} {done}/{live.length}</span><span className="num">{money(o.totals.done)} / {money(o.totals.net)}</span></div>
                  </>)}
                  <div className="rows small">
                    {live.map((i) => (
                      <div key={i.id}><span className="grow">{pick(i)}{i.tooth ? <span className="muted"> · {i.tooth}</span> : null}</span>
                        <span className="num">{i.discount > 0 && <s className="muted">{money(i.fee)}</s>} {money(i.fee - i.discount)}</span>
                        {i.status === 'done' && <Icon name="check" size="sm" />}
                      </div>
                    ))}
                  </div>
                  {!pl.accepted_option_id && (
                    <div className="row"><b className="grow num" style={{ fontSize: 20 }}>{money(o.totals.net)}</b>
                      {pl.status === 'presented' && !p.read_only && <button className="btn btn-ink" onClick={() => { setSigning({ plan: pl.id, option: o.id }); setSig(null); }}>{t('pa_choose')}</button>}
                    </div>
                  )}
                  {signing?.option === o.id && (
                    <div className="stack" style={{ gap: 8 }}>
                      <p className="small muted" style={{ margin: 0 }}>{t('pa_signLead')}</p>
                      <label className="lbl">{t('name')}<input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
                      <SignaturePad onChange={setSig} />
                      <div className="row"><button className="btn btn-ink grow" disabled={!sig || name.trim().length < 2} onClick={accept}>{t('pa_signAccept')}</button><button className="btn btn-outline" onClick={() => setSigning(null)}>{t('cancel')}</button></div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
    </Frame>
  );
}

// ───────────────────────────── Consent forms

export function ConsentsPage() {
  const { t, locale, pick, fail } = useApp();
  const { p, base } = useProfile();
  const [list, setList] = useState<{ id: string; title_ar: string; title_en: string; created_at: string; signed_at: string | null; token: string | null }[] | null>(null);
  useEffect(() => { papi(`/p/${p.id}/consents`).then(setList).catch(fail); }, [p.id]);
  return (
    <Frame title={t('pa_consents')} back={`${base}/home`}>
      {list && !list.length && <div className="card empty"><Icon name="security" size="lg" /><p>{t('pa_nothing')}</p></div>}
      {list && list.length > 0 && (
        <div className="card rows">
          {list.map((c) => (
            <div key={c.id}>
              <div className="grow"><b>{pick({ name_ar: c.title_ar, name_en: c.title_en })}</b><div className="small muted">{dateIn(c.signed_at ?? c.created_at, locale)}</div></div>
              {c.signed_at ? <span className="chip chip-mint">{t('pa_signed')}</span> : c.token ? <Link className="btn btn-ink btn-sm" to={`/consent/${c.token}`}>{t('pa_sign')}</Link> : null}
            </div>
          ))}
        </div>
      )}
    </Frame>
  );
}
