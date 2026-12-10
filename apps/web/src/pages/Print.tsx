/** Printed prescription and signed consent (FR-RX-06, FR-RX-08): A5, letterhead, QR to the public verify page. Print or save as PDF. */
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Locale } from '../i18n';
import { Icon, LogoMark } from '../icons';

interface Letterhead {
  clinic: string; branch: { name: string; city: string | null; address: string | null; phone: string | null };
  dentist: { name: string; specialty: string | null; license_number: string | null } | null;
  patient: { name: string; record_no: string; age: number | null; sex: 'M' | 'F' | null };
  verify_url_base: string; id: string; status: string; issued_at: string; verify_code: string | null; doc_hash: string | null;
}
interface RxDoc extends Letterhead {
  kind: 'rx';
  items: { id: string; name_en: string; name_ar: string; form: string; strength: string; dose: string; frequency: string; duration_days: number; instructions: string | null }[];
}
interface ConsentDoc extends Letterhead {
  kind: 'consent'; title_ar: string; title_en: string; locale: Locale; body: string;
  signer_name: string | null; signature: string | null; device: string | null; witness: string;
}
export interface ReferralDoc extends Omit<Letterhead, 'verify_url_base' | 'verify_code' | 'doc_hash' | 'patient'> {
  kind: 'referral'; locale: Locale; to: { name: string; specialty: string | null; clinic: string | null }; reason: string; body: string;
  patient: { name: string; record_no: string | null; age: number | null; sex: 'M' | 'F' | null };
  images: { id: string; kind: string; taken_at: string; teeth: number[]; preview: string }[];
  verify_url_base?: string; verify_code?: null; doc_hash?: null;
}
type Doc = RxDoc | ConsentDoc | ReferralDoc;
const IMG_KIND: Record<string, [string, string]> = {
  bitewing: ['مجنحة', 'Bitewing'], periapical: ['ذروية', 'Periapical'], panoramic: ['بانوراما', 'Panoramic'], cephalometric: ['سيفالومترية', 'Cephalometric'],
  intraoral_photo: ['صورة داخل الفم', 'Intraoral photo'], extraoral_photo: ['صورة خارج الفم', 'Extraoral photo'], cbct: ['CBCT', 'CBCT'], scan: ['مسح', 'Scan'], other: ['صورة', 'Image'],
};

export function useQr(text: string | null) {
  const [svg, setSvg] = useState('');
  useEffect(() => {
    if (!text) { setSvg(''); return; }
    QRCode.toString(text, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0f172a', light: '#ffffff' } }).then(setSvg);
  }, [text]);
  return svg;
}

export function PrintPage() {
  const { kind, id } = useParams();
  const { t, locale, fail } = useApp();
  const nav = useNavigate();
  const [doc, setDoc] = useState<Doc | null>(null);
  useEffect(() => {
    api<Doc>(kind === 'consent' ? `/clinic/consents/${id}/document` : kind === 'referral' ? `/clinic/referrals/${id}/document` : `/clinic/prescriptions/${id}/document`).then(setDoc).catch(fail);
  }, [kind, id]);
  const url = doc?.verify_code ? doc.verify_url_base + doc.verify_code : null;
  const qr = useQr(url);
  // A consent prints in the language it was signed in; a prescription in the language on screen.
  const lang: Locale = doc?.kind === 'consent' || doc?.kind === 'referral' ? doc.locale : locale;
  const L = (ar: string, en: string) => (lang === 'ar' ? ar : en);
  useEffect(() => { if (doc) document.title = `${doc.kind === 'rx' ? L('روشتة', 'Prescription') : doc.kind === 'referral' ? L('خطاب تحويل', 'Referral letter') : L('إقرار', 'Consent')} · ${doc.patient.name}`; }, [doc]);

  if (!doc) return null;
  const draft = doc.kind === 'referral' ? doc.status === 'draft' : doc.status !== 'signed';
  if (doc.kind === 'referral') return (
    <div className="print-wrap">
      <div className="print-bar no-print">
        <button className="btn btn-outline" onClick={() => (history.length > 1 ? nav(-1) : window.close())}>{t('back')}</button>
        <span className="grow caption muted">{t('printHint')}</span>
        <button className="btn btn-ink" disabled={draft} onClick={() => window.print()}><Icon name="clinical-records" size="sm" />{t('printPdf')}</button>
      </div>
      {draft && <div className="banner warning no-print">{t('ref_reviewHint')}</div>}
      <LetterSheet doc={doc} />
    </div>
  );
  return (
    <div className="print-wrap">
      <div className="print-bar no-print">
        <button className="btn btn-outline" onClick={() => (history.length > 1 ? nav(-1) : window.close())}>{t('back')}</button>
        <span className="grow caption muted">{t('printHint')}</span>
        <button className="btn btn-ink" disabled={draft} onClick={() => window.print()}><Icon name="clinical-records" size="sm" />{t('printPdf')}</button>
      </div>
      {draft && <div className="banner warning no-print">{t('printDraft')}</div>}

      <article className="sheet" dir={lang === 'ar' ? 'rtl' : 'ltr'} lang={lang}>
        <header className="sheet-hd">
          <div className="grow">
            <div className="sheet-clinic">{doc.clinic}</div>
            <div className="sheet-sub">{[doc.branch.name, doc.branch.address, doc.branch.city].filter(Boolean).join(' · ')}</div>
            {doc.branch.phone && <div className="sheet-sub"><bdi dir="ltr">{doc.branch.phone}</bdi></div>}
          </div>
          {doc.dentist && (
            <div className="sheet-dr">
              <b>{doc.dentist.name}</b>
              {doc.dentist.specialty && <div className="sheet-sub">{doc.dentist.specialty}</div>}
              {doc.dentist.license_number && <div className="sheet-sub">{L('رقم الترخيص', 'Licence no.')} <bdi dir="ltr">{doc.dentist.license_number}</bdi></div>}
            </div>
          )}
        </header>

        <div className="sheet-pt">
          <span><span className="sheet-k">{L('المريض', 'Patient')}</span> <b>{doc.patient.name}</b></span>
          {doc.patient.age != null && <span><span className="sheet-k">{L('السن', 'Age')}</span> {doc.patient.age}</span>}
          {doc.patient.sex && <span><span className="sheet-k">{L('النوع', 'Sex')}</span> {doc.patient.sex === 'M' ? L('ذكر', 'Male') : L('أنثى', 'Female')}</span>}
          <span><span className="sheet-k">{L('رقم الملف', 'File no.')}</span> <bdi dir="ltr">{doc.patient.record_no}</bdi></span>
          <span><span className="sheet-k">{L('التاريخ', 'Date')}</span> {fmtDate(doc.issued_at, lang)}</span>
        </div>

        {doc.kind === 'rx' ? (
          <section className="sheet-body">
            <div className="sheet-rx" aria-hidden="true">℞</div>
            <ol className="sheet-items">{doc.items.map((it) => (
              <li key={it.id}>
                <div><b dir="ltr">{it.name_en}</b> <span className="sheet-sub" dir="ltr">{it.strength} · {it.form}</span></div>
                {lang === 'ar' && <div className="sheet-sub">{it.name_ar}</div>}
                <div>{it.dose} — {it.frequency} — {L(`لمدة ${it.duration_days} يوم`, `for ${it.duration_days} days`)}</div>
                {it.instructions && <div className="sheet-sub">{it.instructions}</div>}
              </li>
            ))}</ol>
          </section>
        ) : (
          <section className="sheet-body">
            <h1 className="sheet-title">{lang === 'ar' ? doc.title_ar : doc.title_en}</h1>
            <p className="sheet-text">{doc.body}</p>
            <div className="sheet-sign">
              <div>
                <div className="sheet-k">{L('توقيع المريض', 'Patient signature')}</div>
                {doc.signature && <img src={doc.signature} alt={L('التوقيع', 'Signature')} />}
                <div><b>{doc.signer_name}</b></div>
                <div className="sheet-sub">{doc.issued_at && new Date(doc.issued_at).toLocaleString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB')}{doc.device && ` · ${doc.device}`}</div>
              </div>
              <div>
                <div className="sheet-k">{L('في حضور', 'Witnessed by')}</div>
                <div><b>{doc.witness}</b></div>
              </div>
            </div>
          </section>
        )}

        <footer className="sheet-ft">
          {qr ? <div className="sheet-qr" dangerouslySetInnerHTML={{ __html: qr }} /> : null}
          <div className="grow">
            {doc.verify_code ? <>
              <div>{L('امسح الكود أو ادخل على الرابط للتأكد إن المستند ده أصلي ومتعدّلش:', 'Scan the code, or open the link, to check this document is genuine and unchanged:')}</div>
              <div dir="ltr" className="sheet-url">{url}</div>
              <div>{L('كود التحقق', 'Verification code')} <b dir="ltr" className="sheet-code">{doc.verify_code}</b></div>
            </> : <div>{L('مسودة: مش متوقّعة لسه', 'Draft: not signed yet')}</div>}
            {doc.kind === 'rx' && doc.dentist && <div className="sheet-dsig">{L('توقيع الطبيب إلكترونيًا', 'Signed electronically by')} <b>{doc.dentist.name}</b></div>}
          </div>
          <span className="sheet-brand"><LogoMark /> HOLOOL Dental</span>
        </footer>
      </article>
    </div>
  );
}

/** A referral letter on the clinic's letterhead, with the attached images after the text (FR-REFL-01/02). */
export function LetterSheet({ doc }: { doc: ReferralDoc }) {
  const lang = doc.locale;
  const L = (ar: string, en: string) => (lang === 'ar' ? ar : en);
  return (
    <article className="sheet" dir={lang === 'ar' ? 'rtl' : 'ltr'} lang={lang}>
      <header className="sheet-hd">
        <div className="grow">
          <div className="sheet-clinic">{doc.clinic}</div>
          <div className="sheet-sub">{[doc.branch.name, doc.branch.address, doc.branch.city].filter(Boolean).join(' · ')}</div>
          {doc.branch.phone && <div className="sheet-sub"><bdi dir="ltr">{doc.branch.phone}</bdi></div>}
        </div>
        {doc.dentist && (
          <div className="sheet-dr">
            <b>{doc.dentist.name}</b>
            {doc.dentist.specialty && <div className="sheet-sub">{doc.dentist.specialty}</div>}
            {doc.dentist.license_number && <div className="sheet-sub">{L('رقم الترخيص', 'Licence no.')} <bdi dir="ltr">{doc.dentist.license_number}</bdi></div>}
          </div>
        )}
      </header>
      <div className="sheet-pt">
        <span><span className="sheet-k">{L('إلى', 'To')}</span> <b>{doc.to.name}</b>{doc.to.specialty ? ` — ${doc.to.specialty}` : ''}{doc.to.clinic ? `، ${doc.to.clinic}` : ''}</span>
        <span><span className="sheet-k">{L('المريض', 'Patient')}</span> <b>{doc.patient.name}</b>{doc.patient.age != null ? ` (${doc.patient.age})` : ''}</span>
        <span><span className="sheet-k">{L('التاريخ', 'Date')}</span> {fmtDate(doc.issued_at, lang)}</span>
      </div>
      <section className="sheet-body">
        <h1 className="sheet-title">{L('خطاب تحويل', 'Referral letter')}</h1>
        <p className="sheet-k" style={{ margin: 0 }}>{L('السبب', 'Reason')}: {doc.reason}</p>
        <div className="sheet-letter">{doc.body}</div>
        {doc.images.length > 0 && (
          <div className="sheet-imgs">
            {doc.images.map((i) => (
              <figure key={i.id}>
                <img src={i.preview} alt={`${IMG_KIND[i.kind]?.[lang === 'ar' ? 0 : 1] ?? i.kind} ${fmtDate(i.taken_at, lang)}`} />
                <figcaption>{IMG_KIND[i.kind]?.[lang === 'ar' ? 0 : 1] ?? i.kind} · {fmtDate(i.taken_at, lang)}{i.teeth.length ? ` · ${i.teeth.join(' ')}` : ''}</figcaption>
              </figure>
            ))}
          </div>
        )}
      </section>
      <footer className="sheet-ft">
        <div className="grow">
          {doc.status !== 'draft' ? <div className="sheet-dsig">{L('معتمد إلكترونيًا من', 'Approved electronically by')} <b>{doc.dentist?.name}</b></div> : <div>{L('مسودة: لسه ما اتعتمدتش', 'Draft: not approved yet')}</div>}
        </div>
        <span className="sheet-brand"><LogoMark /> HOLOOL Dental</span>
      </footer>
    </article>
  );
}
