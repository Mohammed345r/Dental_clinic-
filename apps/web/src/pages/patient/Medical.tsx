/** Medical history (FR-HIS-01, FR-MED-05): clinic entries are verified on entry; patient-app entries wait for review. */
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import type { Patient } from '../PatientFile';

interface Item { id: string; kind: string; term: string; label: string; detail: string | null; severity: string | null; source: string; verified: boolean; verified_by_name: string | null; recorded_at: string; data?: { value?: string; unit?: string; dental_alert?: string; via_ai?: boolean; file?: string; since?: string; route?: string; indication?: string } }

/** Bone medicines whose duration and reason the surgical risk model needs (FR-SUR-02). */
const ANTIRESORPTIVES = ['alendronate', 'risedronate', 'ibandronate', 'zoledronate', 'pamidronate', 'denosumab'];

const KINDS = ['allergy', 'condition', 'medication', 'surgery', 'lab', 'radiology', 'report', 'vaccination', 'note'] as const;

/** Codes the safety checks know (rx-rules, alert terms). "other" keeps the entry as free text. */
const TERMS: Record<string, [string, string, string][]> = {
  allergy: [['penicillin', 'بنسلين', 'Penicillin'], ['cephalosporin', 'سيفالوسبورين', 'Cephalosporin'], ['nsaid', 'مسكنات (NSAIDs)', 'NSAIDs'],
    ['aspirin', 'أسبرين', 'Aspirin'], ['sulfonamide', 'سلفا', 'Sulfonamide'], ['latex', 'لاتكس', 'Latex'], ['local_anesthetic', 'بنج موضعي', 'Local anaesthetic']],
  condition: [['diabetes', 'سكر', 'Diabetes'], ['heart_disease', 'أمراض قلب', 'Heart disease'], ['pacemaker', 'منظم ضربات', 'Pacemaker'],
    ['pregnancy', 'حمل', 'Pregnancy'], ['breastfeeding', 'رضاعة', 'Breastfeeding'], ['bleeding_disorder', 'سيولة/نزيف', 'Bleeding disorder'],
    ['asthma', 'ربو', 'Asthma'], ['kidney_disease', 'أمراض كلى', 'Kidney disease'], ['liver_disease', 'أمراض كبد', 'Liver disease'],
    ['peptic_ulcer', 'قرحة', 'Peptic ulcer'], ['hypertension', 'ضغط', 'Hypertension'], ['dry_mouth', 'جفاف الفم', 'Dry mouth'],
    ['head_neck_radiation', 'إشعاع على الرأس والرقبة', 'Head and neck radiation']],
  medication: [['warfarin', 'وارفارين', 'Warfarin'], ['apixaban', 'أبيكسابان', 'Apixaban'], ['rivaroxaban', 'ريفاروكسابان', 'Rivaroxaban'],
    ['clopidogrel', 'كلوبيدوجريل', 'Clopidogrel'], ['alendronate', 'أليندرونات', 'Alendronate'], ['zoledronate', 'زوليدرونات', 'Zoledronate'],
    ['methotrexate', 'ميثوتريكسات', 'Methotrexate'], ['ssri', 'مضاد اكتئاب SSRI', 'SSRI antidepressant'], ['ace_inhibitor', 'دوا ضغط ACE', 'ACE inhibitor'],
    ['statin', 'دوا كوليسترول', 'Statin'], ['risedronate', 'ريزدرونات', 'Risedronate'], ['ibandronate', 'إيباندرونات', 'Ibandronate'],
    ['denosumab', 'دينوسوماب', 'Denosumab'], ['corticosteroid', 'كورتيزون', 'Corticosteroid'], ['antihistamine', 'مضاد حساسية', 'Antihistamine'],
    ['tricyclic', 'مضاد اكتئاب ثلاثي', 'Tricyclic antidepressant']],
};

export function MedicalTab({ patient, onChange }: { patient: Patient; onChange: () => void }) {
  const { t, locale, fail, toast, readOnly } = useApp();
  const [items, setItems] = useState<Item[] | null>(null);
  const load = () => api<{ items: Item[] }>(`/clinic/patients/${patient.id}/medical`).then((r) => setItems(r.items)).catch(fail);
  useEffect(() => { load(); }, [patient.id]);

  async function act(path: string, method: string) {
    try { await api(path, { method, body: method === 'POST' ? {} : undefined }); toast(t('saved')); load(); onChange(); } catch (e) { fail(e); }
  }

  return (
    <div className="grid">
      <section className="card stack" style={{ gridColumn: 'span 8' }}>
        {items && KINDS.map((k) => {
          const rows = items.filter((i) => i.kind === k);
          // Kinds only patients' uploads bring in are shown when there is something.
          if (!rows.length && (k === 'radiology' || k === 'report' || k === 'vaccination')) return null;
          return (
            <div key={k} className="domain">
              <h3>{t(`k_${k}` as Key)}</h3>
              {rows.length === 0 ? <div className="muted small">{t('nothingRecorded')}</div> : (
                <div className="rows">{rows.map((i) => (
                  <div key={i.id}>
                    <div className="grow">
                      <b>{i.label}</b>{i.data?.value && <span className="num"> · <bdi>{i.data.value} {i.data.unit ?? ''}</bdi></span>} {i.source === 'patient' && <span className="chip chip-sky">{t('pa_reported')}{i.data?.via_ai ? ' · AI' : ''}</span>} {i.severity && <span className={`chip ${i.severity === 'high' ? 'chip-danger' : i.severity === 'moderate' ? 'chip-warning' : ''}`}>{t(`sev_${i.severity}` as Key)}</span>}
                      {i.data?.dental_alert && <div className="caption warning-t">{i.data.dental_alert}</div>}
                      {i.kind === 'medication' && ANTIRESORPTIVES.includes(i.term) && <MedData item={i} patient={patient} onSaved={load} />}
                      <div className="caption muted">{fmtDate(i.recorded_at, locale)}{i.verified_by_name ? ` · ${i.verified_by_name}` : ''}{i.detail ? ` · ${i.detail}` : ''}</div>
                    </div>
                    {!i.verified && <span className="chip chip-warning">{t('unverified')}</span>}
                    {!readOnly && !i.verified && <button className="btn btn-sm btn-ink" onClick={() => act(`/clinic/patients/${patient.id}/medical/${i.id}/verify`, 'POST')}>{t('verify')}</button>}
                    {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => act(`/clinic/patients/${patient.id}/medical/${i.id}`, 'DELETE')}>{t('remove')}</button>}
                  </div>
                ))}</div>
              )}
            </div>
          );
        })}
      </section>
      {!readOnly && <AddItem patient={patient} onSaved={() => { load(); onChange(); }} />}
    </div>
  );
}

function MedData({ item, patient, onSaved }: { item: Item; patient: Patient; onSaved: () => void }) {
  const { t, fail, toast, readOnly } = useApp();
  const d = item.data ?? {};
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ since: d.since ?? '', route: d.route ?? '', indication: d.indication ?? '' });
  const missing = !d.since || !d.indication;
  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      await api(`/clinic/patients/${patient.id}/medical/${item.id}`, { method: 'PATCH', body: { data: { since: f.since || undefined, route: f.route || undefined, indication: f.indication || undefined } } });
      toast(t('saved')); setEdit(false); onSaved();
    } catch (err) { fail(err); }
  }
  if (edit) return <MedFields f={f} setF={setF} onSubmit={save} onCancel={() => setEdit(false)} />;
  return (
    <div className="row caption" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 }}>
      {d.since && <span className="chip">{t('med_since')} <bdi className="num">{d.since}</bdi></span>}
      {d.route && <span className="chip">{t(`route_${d.route}` as Key)}</span>}
      {d.indication && <span className="chip">{t(`ind_${d.indication}` as Key)}</span>}
      {missing && <span className="warning-t">{t('med_detailsMissing')}</span>}
      {!readOnly && <button type="button" className="btn btn-sm btn-outline" onClick={() => setEdit(true)}>{t('med_details')}</button>}
    </div>
  );
}

type MedF = { since: string; route: string; indication: string };
function MedFields({ f, setF, onSubmit, onCancel }: { f: MedF; setF: (f: MedF) => void; onSubmit?: (e: FormEvent) => void; onCancel?: () => void }) {
  const { t } = useApp();
  const body = (
    <>
      <label className="lbl">{t('med_since')}<input className="input" type="month" value={f.since} onChange={(e) => setF({ ...f, since: e.target.value })} /></label>
      <label className="lbl">{t('med_route')}
        <select className="input" value={f.route} onChange={(e) => setF({ ...f, route: e.target.value })}>
          <option value="">—</option>{['oral', 'iv', 'sc'].map((r) => <option key={r} value={r}>{t(`route_${r}` as Key)}</option>)}
        </select></label>
      <label className="lbl">{t('med_indication')}
        <select className="input" value={f.indication} onChange={(e) => setF({ ...f, indication: e.target.value })}>
          <option value="">—</option>{['osteoporosis', 'cancer'].map((r) => <option key={r} value={r}>{t(`ind_${r}` as Key)}</option>)}
        </select></label>
    </>
  );
  if (!onSubmit) return body;
  return (
    <form className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 6 }} onSubmit={onSubmit}>
      {body}
      <button className="btn btn-sm btn-ink">{t('save')}</button>
      <button type="button" className="btn btn-sm btn-outline" onClick={onCancel}>{t('cancel')}</button>
    </form>
  );
}

function AddItem({ patient, onSaved }: { patient: Patient; onSaved: () => void }) {
  const { t, locale, fail, toast } = useApp();
  const [f, setF] = useState({ kind: 'allergy', term: 'penicillin', label: '', severity: '', detail: '' });
  const [md, setMd] = useState<MedF>({ since: '', route: '', indication: '' });
  const bone = f.kind === 'medication' && ANTIRESORPTIVES.includes(f.term);
  const known = TERMS[f.kind] ?? [];
  async function submit(e: FormEvent) {
    e.preventDefault();
    const k = known.find((x) => x[0] === f.term);
    const label = f.label.trim() || (k ? k[locale === 'ar' ? 1 : 2] : '');
    const term = f.term !== 'other' && k ? f.term
      : (label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || `${f.kind}_other`).padEnd(2, '_');
    try {
      await api(`/clinic/patients/${patient.id}/medical`, { method: 'POST', body: {
        kind: f.kind, term, label, severity: f.severity || undefined, detail: f.detail || undefined,
        data: bone ? { since: md.since || undefined, route: md.route || undefined, indication: md.indication || undefined } : undefined,
      } });
      toast(t('saved')); setF({ ...f, label: '', detail: '' }); setMd({ since: '', route: '', indication: '' }); onSaved();
    } catch (err) { fail(err); }
  }
  return (
    <aside className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
      <h2 className="card-t">{t('addItem')}</h2>
      <form className="form" onSubmit={submit}>
        <label className="lbl">{t('kind')}
          <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, term: TERMS[e.target.value]?.[0][0] ?? 'other' })}>
            {KINDS.map((k) => <option key={k} value={k}>{t(`k_${k}` as Key)}</option>)}
          </select></label>
        {known.length > 0 && (
          <label className="lbl">{t('label')}
            <select className="input" value={f.term} onChange={(e) => setF({ ...f, term: e.target.value })}>
              {known.map(([code, ar, en]) => <option key={code} value={code}>{locale === 'ar' ? ar : en}</option>)}
              <option value="other">{locale === 'ar' ? 'حاجة تانية…' : 'Something else…'}</option>
            </select></label>
        )}
        {(known.length === 0 || f.term === 'other') && (
          <label className="lbl">{t('label')}<input className="input" required value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></label>
        )}
        {bone && <MedFields f={md} setF={setMd} />}
        <label className="lbl">{t('severity')} <span className="caption muted">{t('optional')}</span>
          <select className="input" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>
            <option value="">—</option>
            {['low', 'moderate', 'high'].map((s) => <option key={s} value={s}>{t(`sev_${s}` as Key)}</option>)}
          </select></label>
        <label className="lbl">{t('note')} <span className="caption muted">{t('optional')}</span>
          <input className="input" value={f.detail} onChange={(e) => setF({ ...f, detail: e.target.value })} /></label>
        <button className="btn btn-ink"><Icon name="plus" size="sm" />{t('addItem')}</button>
      </form>
    </aside>
  );
}
