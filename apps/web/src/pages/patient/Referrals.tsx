/**
 * Referral letters (FRD 5.6): drafted by the AI from the record with the chosen radiographs (FR-REFL-01),
 * edited and approved by the dentist, then printed or sent by e-mail or WhatsApp (FR-REFL-02).
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import type { Patient } from '../PatientFile';
import type { Img } from './Imaging';

interface Letter {
  id: string; to_name: string; to_specialty: string | null; to_clinic: string | null; to_email: string | null; to_mobile: string | null;
  reason: string; locale: 'ar' | 'en'; body: string; image_ids: string[]; status: 'draft' | 'approved' | 'sent';
  approved_by: string | null; approved_at: string | null; sent_via: string[]; sent_at: string | null; created_at: string; author: string;
}
type To = Pick<Letter, 'to_name' | 'to_specialty' | 'to_clinic' | 'to_email' | 'to_mobile'>;
const blankTo: To = { to_name: '', to_specialty: '', to_clinic: '', to_email: '', to_mobile: '' };
const clean = (o: To) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' && !v.trim() ? null : v]));

export function ReferralsTab({ patient }: { patient: Patient }) {
  const { t, fail, readOnly, locale } = useApp();
  const [list, setList] = useState<Letter[] | null>(null);
  const [imgs, setImgs] = useState<Img[]>([]);
  const [open, setOpen] = useState<Letter | null>(null);
  const [creating, setCreating] = useState(false);
  const load = () => api<Letter[]>(`/clinic/patients/${patient.id}/referrals`).then(setList).catch(fail);
  useEffect(() => { load(); api<Img[]>(`/clinic/patients/${patient.id}/images`).then((r) => setImgs(r.filter((i) => i.has_preview))).catch(() => setImgs([])); }, [patient.id]);

  if (open) return <LetterEditor letter={open} imgs={imgs} onClose={() => { setOpen(null); load(); }} onChange={setOpen} />;
  return (
    <section className="card stack" aria-labelledby="ref-t">
      <div className="row" style={{ gap: 10 }}>
        <h2 className="card-t grow" id="ref-t">{t('tab_referrals')}</h2>
        {!readOnly && <button className="btn btn-ink btn-sm" onClick={() => setCreating(true)}><Icon name="ai-spark" size="sm" />{t('ref_new')}</button>}
      </div>
      {list && !list.length && <p className="muted" style={{ margin: 0 }}>{t('ref_none')}</p>}
      {list && list.length > 0 && (
        <table className="tbl">
          <thead><tr><th>{t('ref_to')}</th><th>{t('ref_reason')}</th><th>{t('status')}</th><th>{t('when')}</th><th /></tr></thead>
          <tbody>{list.map((l) => (
            <tr key={l.id}>
              <td><b>{l.to_name}</b>{l.to_specialty && <div className="caption muted">{l.to_specialty}</div>}</td>
              <td className="small">{l.reason}</td>
              <td><span className={`chip ${l.status === 'sent' ? 'chip-mint' : l.status === 'approved' ? 'chip-blue' : ''}`}>{t(`ref_st_${l.status}` as Key)}</span></td>
              <td className="small">{fmtDate(l.sent_at ?? l.created_at, locale)}</td>
              <td><button className="btn btn-outline btn-sm" onClick={() => setOpen(l)}>{t('open')}</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {creating && <NewLetter patient={patient} imgs={imgs} onClose={() => setCreating(false)} onCreated={(l) => { setCreating(false); setOpen(l); load(); }} />}
    </section>
  );
}

function ImagePicker({ imgs, value, onChange, disabled }: { imgs: Img[]; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const { t, locale } = useApp();
  if (!imgs.length) return <p className="caption muted" style={{ margin: 0 }}>{t('ref_noImages')}</p>;
  return (
    <div className="ref-imgs">
      {imgs.map((i) => (
        <label key={i.id} className={`ref-img ${value.includes(i.id) ? 'on' : ''}`}>
          <input type="checkbox" checked={value.includes(i.id)} disabled={disabled} onChange={() => onChange(value.includes(i.id) ? value.filter((x) => x !== i.id) : [...value, i.id])} />
          {i.urls.thumb && <img src={i.urls.thumb} alt="" />}
          <span className="caption">{t(`ik_${i.kind}` as Key)} · {fmtDate(i.taken_at, locale)}</span>
        </label>
      ))}
    </div>
  );
}

function ToFields({ v, set, disabled }: { v: To; set: (v: To) => void; disabled?: boolean }) {
  const { t } = useApp();
  const f = (k: keyof To, label: Key, extra: Record<string, string> = {}) => (
    <label className="lbl">{t(label)}<input className="input" value={v[k] ?? ''} disabled={disabled} onChange={(e) => set({ ...v, [k]: e.target.value })} {...extra} /></label>
  );
  return (
    <div className="grid2">
      {f('to_name', 'ref_toName', { required: 'required', minLength: '2' })}{f('to_specialty', 'ref_specialty')}
      {f('to_clinic', 'ref_clinic')}{f('to_email', 'email', { type: 'email', dir: 'ltr' })}
      {f('to_mobile', 'mobile', { dir: 'ltr', inputMode: 'tel', placeholder: '+20…' })}
    </div>
  );
}

function NewLetter({ patient, imgs, onClose, onCreated }: { patient: Patient; imgs: Img[]; onClose: () => void; onCreated: (l: Letter) => void }) {
  const { t, fail, locale } = useApp();
  const [to, setTo] = useState<To>(blankTo);
  const [reason, setReason] = useState('');
  const [lang, setLang] = useState<'ar' | 'en'>(locale);
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={t('ref_new')} wide onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { onCreated(await api<Letter>(`/clinic/patients/${patient.id}/referrals`, { method: 'POST', body: { ...clean(to), reason, locale: lang, image_ids: ids } })); }
        catch (x) { fail(x); setBusy(false); }
      }}>
        <ToFields v={to} set={setTo} />
        <label className="lbl">{t('ref_reason')}<textarea className="input" rows={2} required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('ref_reasonHint')} /></label>
        <label className="lbl" style={{ maxWidth: 220 }}>{t('ref_language')}
          <select className="input" value={lang} onChange={(e) => setLang(e.target.value as 'ar' | 'en')}><option value="ar">العربية</option><option value="en">English</option></select>
        </label>
        <span className="lbl">{t('ref_attach')}</span>
        <ImagePicker imgs={imgs} value={ids} onChange={setIds} />
        <p className="caption muted" style={{ margin: 0 }}>{t('ref_aiHint')}</p>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy}><Icon name="ai-spark" size="sm" />{busy ? t('ref_drafting') : t('ref_draft')}</button></div>
      </form>
    </Dialog>
  );
}

function LetterEditor({ letter, imgs, onClose, onChange }: { letter: Letter; imgs: Img[]; onClose: () => void; onChange: (l: Letter) => void }) {
  const { t, fail, toast, readOnly, locale } = useApp();
  const [to, setTo] = useState<To>({ to_name: letter.to_name, to_specialty: letter.to_specialty, to_clinic: letter.to_clinic, to_email: letter.to_email, to_mobile: letter.to_mobile });
  const [body, setBody] = useState(letter.body);
  const [ids, setIds] = useState(letter.image_ids);
  const [via, setVia] = useState<string[]>([]);
  const sent = letter.status === 'sent';
  const dirty = body !== letter.body || JSON.stringify(ids) !== JSON.stringify(letter.image_ids)
    || (Object.keys(to) as (keyof To)[]).some((k) => (to[k] || null) !== (letter[k] || null));
  const run = async (fn: () => Promise<Letter>, msg?: Key) => { try { onChange(await fn()); if (msg) toast(t(msg)); } catch (x) { fail(x); } };
  const save = () => api<Letter>(`/clinic/referrals/${letter.id}`, { method: 'PATCH', body: { ...clean(to), body, image_ids: ids } });

  return (
    <section className="card stack" aria-labelledby="refe-t">
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <h2 className="card-t grow" id="refe-t">{t('ref_letter')} · {letter.to_name}</h2>
        <span className={`chip ${sent ? 'chip-mint' : letter.status === 'approved' ? 'chip-blue' : ''}`}>{t(`ref_st_${letter.status}` as Key)}</span>
        <button className="btn btn-outline btn-sm" onClick={onClose}>{t('back')}</button>
      </div>
      {letter.status === 'draft' && <div className="banner info">{t('ref_reviewHint')}</div>}
      {letter.approved_by && <p className="caption muted" style={{ margin: 0 }}>{t('ref_approvedBy')} {letter.approved_by} · {fmtDate(letter.approved_at!, locale)}
        {sent && <> · {t('ref_sentVia')} {letter.sent_via.map((v) => t(v === 'email' ? 'email' : 'ch_whatsapp')).join('، ')}</>}</p>}
      <ToFields v={to} set={setTo} disabled={sent || readOnly} />
      <label className="lbl">{t('ref_body')}
        <textarea className="input ref-body" rows={16} value={body} disabled={sent || readOnly} onChange={(e) => setBody(e.target.value)} dir={letter.locale === 'ar' ? 'rtl' : 'ltr'} />
      </label>
      <span className="lbl">{t('ref_attach')}</span>
      <ImagePicker imgs={imgs} value={ids} onChange={setIds} disabled={sent || readOnly} />
      {!readOnly && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {!sent && dirty && <button className="btn btn-outline" onClick={() => run(save, 'saved')}>{t('save')}</button>}
          {letter.status === 'draft' && <button className="btn btn-ink" onClick={() => run(async () => { if (dirty) await save(); return api<Letter>(`/clinic/referrals/${letter.id}/approve`, { method: 'POST', body: {} }); }, 'ref_approved')}>
            <Icon name="check" size="sm" />{t('ref_approve')}</button>}
          {letter.status !== 'draft' && !dirty && <Link className="btn btn-outline" to={`/print/referral/${letter.id}`}><Icon name="clinical-records" size="sm" />{t('printPdf')}</Link>}
          <span className="grow" />
          {letter.status !== 'draft' && !dirty && <>
            <label className="row caption" style={{ gap: 4 }}><input type="checkbox" checked={via.includes('email')} disabled={!letter.to_email} onChange={() => setVia((v) => v.includes('email') ? v.filter((x) => x !== 'email') : [...v, 'email'])} />{t('email')}</label>
            <label className="row caption" style={{ gap: 4 }}><input type="checkbox" checked={via.includes('whatsapp')} disabled={!letter.to_mobile} onChange={() => setVia((v) => v.includes('whatsapp') ? v.filter((x) => x !== 'whatsapp') : [...v, 'whatsapp'])} />{t('ch_whatsapp')}</label>
            <button className="btn btn-ink" disabled={!via.length} onClick={() => run(() => api<Letter>(`/clinic/referrals/${letter.id}/send`, { method: 'POST', body: { via } }), 'ref_sent')}>{t('ref_send')}</button>
          </>}
        </div>
      )}
      {letter.status === 'approved' && dirty && <p className="caption muted" style={{ margin: 0 }}>{t('ref_editReapprove')}</p>}
    </section>
  );
}
