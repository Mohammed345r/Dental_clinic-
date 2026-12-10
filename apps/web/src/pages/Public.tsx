import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useApp } from '../app-context';
import { fmtMoney, fmtTime, minutesIn, ymdIn, type Key, type Locale } from '../i18n';
import { Icon, LogoMark } from '../icons';
import { errorText } from '../i18n-errors';
import { SignaturePad } from '../ui';
import { LetterSheet, type ReferralDoc } from './Print';

interface Service { id: string; name_ar: string; name_en: string; category: string; default_minutes: number; price: string | number | null }
interface Branch { id: string; name: string; city: string | null; timezone: string; horizon_days: number; deposit: { amount: number } | null; services: Service[]; dentists: { id: string; name: string; specialty: string | null }[] }
interface Clinic { clinic: string; slug: string; currency?: string; branches: Branch[] }
interface Slot { starts_at: string; dentist_id: string; dentist_name: string }
interface Visit {
  clinic: string; branch: string; timezone: string; dentist: string; starts_at: string; ends_at: string;
  procedure_ar: string | null; procedure_en: string | null; status: string; reschedule_requested: boolean; locale: Locale;
}

const dayLabel = (ymd: string, locale: Locale) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { ...o, timeZone: 'UTC' }).format(d);
  return { wd: f({ weekday: 'short' }), d: f({ day: 'numeric' }), m: f({ month: 'short' }) };
};
const shortWhen = (iso: string, tz: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { weekday: 'long', timeZone: tz }).format(new Date(iso));
const longDay = (iso: string, tz: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz }).format(new Date(iso));
type Part = 'am' | 'pm' | 'eve';
const partOf = (m: number): Part => (m < 12 * 60 ? 'am' : m < 17 * 60 ? 'pm' : 'eve');

/** The kit's "next visit" card: primary, the day large, the dentist, then the actions. */
function VisitCard({ v, tz, chip, children }: { v: Pick<Visit, 'starts_at' | 'dentist' | 'branch' | 'procedure_ar' | 'procedure_en'>; tz: string; chip?: ReactNode; children?: ReactNode }) {
  const { t, locale, pick } = useApp();
  const proc = pick({ name_ar: v.procedure_ar ?? '', name_en: v.procedure_en ?? '' });
  return (
    <div className="card dark next">
      <div className="row"><span className="muted grow" style={{ fontSize: 13 }}>{t('yourVisit')}</span>{chip}</div>
      <div className="when">{longDay(v.starts_at, tz, locale)}<br /><bdi>{fmtTime(v.starts_at, locale, tz)}</bdi></div>
      <div className="row doc">
        <span className="av">{v.dentist.replace(/^د\.\s*|^Dr\.?\s*/i, '').slice(0, 1)}</span>
        <div className="grow"><b>{v.dentist}</b><span className="muted">{proc ? `${proc} · ` : ''}{v.branch}</span></div>
      </div>
      {children}
    </div>
  );
}

const longWhen = (iso: string, tz: string, locale: Locale) =>
  `${new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz }).format(new Date(iso))} · ${fmtTime(iso, locale, tz)}`;

export function PublicFrame({ title, children, wide }: { title: string; children: ReactNode; wide?: boolean }) {
  const { t, locale, setLocale } = useApp();
  return (
    <div className="pub">
      <div className="pub-col" style={wide ? { maxWidth: 920 } : undefined}>
        <div className="row">
          <span className="logo grow"><LogoMark /><span>{title}</span></span>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}><Icon name="globe" size="sm" />{t('language')}</button>
        </div>
        {children}
        <p className="caption muted" style={{ textAlign: 'center' }}>HOLOOL Dental</p>
      </div>
    </div>
  );
}

/** FR-BOOK-01: a patient picks a service, dentist and free time, then leaves a name and mobile. */
export function BookingPage() {
  const { slug = '' } = useParams();
  const { t, locale, pick } = useApp();
  const [c, setC] = useState<Clinic | null>(null);
  const [closed, setClosed] = useState(false);
  const [branchId, setBranchId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [dentistId, setDentistId] = useState('');
  const [day, setDay] = useState('');
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [part, setPart] = useState<Part>('am');
  const [f, setF] = useState({ first_name: '', last_name: '', mobile: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [done, setDone] = useState<(Visit & { token: string }) | null>(null);

  useEffect(() => {
    api<Clinic>(`/public/book/${slug}`).then((r) => {
      setC(r);
      if (r.branches.length === 1) setBranchId(r.branches[0].id);
      if (!r.branches.length) setClosed(true);
    }).catch(() => setClosed(true));
  }, [slug]);

  const branch = c?.branches.find((b) => b.id === branchId);
  const days = useMemo(() => {
    if (!branch) return [];
    const out: string[] = [];
    for (let i = 0; i < Math.min(branch.horizon_days, 14); i++) out.push(ymdIn(new Date(Date.now() + i * 86_400_000), branch.timezone));
    return [...new Set(out)];
  }, [branch]);
  useEffect(() => { if (days.length && !days.includes(day)) setDay(days[0]); }, [days]);

  useEffect(() => {
    setSlot(null);
    if (!branch || !serviceId || !day) { setSlots(null); return; }
    setSlots(null);
    const q = new URLSearchParams({ branch_id: branch.id, procedure_id: serviceId, date: day, ...(dentistId ? { dentist_id: dentistId } : {}) });
    api<Slot[]>(`/public/book/${slug}/slots?${q}`).then((r) => {
      setSlots(r);
      // Open on the first part of the day that has a free time.
      const first = r[0] && branch ? partOf(minutesIn(r[0].starts_at, branch.timezone)) : 'am';
      setPart((p) => (r.some((x) => partOf(minutesIn(x.starts_at, branch.timezone)) === p) ? p : first));
    }).catch(() => setSlots([]));
  }, [branchId, serviceId, dentistId, day, nonce]);

  const service = branch?.services.find((x) => x.id === serviceId);
  if (closed) return <PublicFrame title={c?.clinic ?? 'HOLOOL Dental'}><div className="card empty"><Icon name="appointments" size="lg" /><p>{t('bookingClosed')}</p></div></PublicFrame>;
  if (!c) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!slot || !branch) return;
    setBusy(true); setErr('');
    try {
      setDone(await api(`/public/book/${slug}`, { method: 'POST', body: {
        branch_id: branch.id, procedure_id: serviceId, dentist_id: dentistId || slot.dentist_id, starts_at: slot.starts_at,
        ...f, mobile: f.mobile.replace(/[\s-]/g, ''), locale,
      } }));
    } catch (x) {
      setErr(x instanceof ApiError ? errorText(x, locale) : t('error'));
      if (x instanceof ApiError && x.code === 'slot_taken') setNonce((n) => n + 1); // someone took it: show what is still free
    } finally { setBusy(false); }
  };

  if (done) {
    return (
      <PublicFrame title={c.clinic}>
        <div role="status" className="stack">
          <VisitCard v={done} tz={done.timezone} chip={<span className="chip chip-white">{t('booked')}</span>}>
            <div className="acts"><Link className="btn btn-white" to={`/r/${done.token}`}>{t('manageVisit')}</Link></div>
          </VisitCard>
          {branch?.deposit && <div className="banner info">{t('depositNote')} <b className="num">{branch.deposit.amount}</b></div>}
          <p className="muted">{t('bookedLead')}</p>
        </div>
      </PublicFrame>
    );
  }

  return (
    <PublicFrame title={c.clinic}>
      <h1 className="title" style={{ fontSize: 28, lineHeight: '36px' }}>{t('bookTitle')}</h1>
      <form className="card stack" onSubmit={submit}>
        {c.branches.length > 1 && (
          <label className="lbl">{t('chooseBranch')}
            <select className="input" required value={branchId} onChange={(e) => { setBranchId(e.target.value); setServiceId(''); setDentistId(''); }}>
              <option value="" disabled>—</option>
              {c.branches.map((b) => <option key={b.id} value={b.id}>{b.name}{b.city ? ` — ${b.city}` : ''}</option>)}
            </select>
          </label>
        )}
        {branch && (<>
          <label className="lbl">{t('chooseService')}
            <select className="input" required value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
              <option value="" disabled>—</option>
              {branch.services.map((s) => <option key={s.id} value={s.id}>{pick(s)} · {s.default_minutes} {t('minutesShort')}</option>)}
            </select>
          </label>
          <label className="lbl">{t('chooseDentist')}
            <select className="input" value={dentistId} onChange={(e) => setDentistId(e.target.value)}>
              <option value="">{t('anyDentist')}</option>
              {branch.dentists.map((d) => <option key={d.id} value={d.id}>{d.name}{d.specialty ? ` — ${d.specialty}` : ''}</option>)}
            </select>
          </label>
        </>)}
        {branch && serviceId && (<>
          <div className="stack" style={{ gap: 8 }}>
            <span className="lbl">{t('chooseDay')}</span>
            <div className="days" role="radiogroup" aria-label={t('chooseDay')}>
              {days.map((d) => { const l = dayLabel(d, locale); return (
                <button type="button" key={d} role="radio" aria-checked={d === day} className={d === day ? 'sel' : ''} onClick={() => setDay(d)}>
                  <span>{l.wd}</span><b>{l.d}</b><span>{l.m}</span>
                </button>
              ); })}
            </div>
          </div>
          <div className="stack" style={{ gap: 8 }}>
            <span className="lbl">{t('chooseTime')}</span>
            {slots === null ? <p className="muted small">…</p> : slots.length === 0 ? <p className="muted small">{t('noSlots')}</p> : (
              <>
                <div className="seg full" role="tablist">
                  {(['am', 'pm', 'eve'] as Part[]).map((p) => {
                    const n = slots.filter((x) => partOf(minutesIn(x.starts_at, branch.timezone)) === p).length;
                    return <button type="button" role="tab" key={p} aria-selected={part === p} className={part === p ? 'on' : ''} disabled={!n} onClick={() => setPart(p)}>{t(`part_${p}` as Key)}</button>;
                  })}
                </div>
                <div className="slots" role="radiogroup" aria-label={t('chooseTime')}>
                  {slots.filter((x) => partOf(minutesIn(x.starts_at, branch.timezone)) === part).map((s) => (
                    <button type="button" key={s.starts_at + s.dentist_id} role="radio" aria-checked={slot?.starts_at === s.starts_at}
                      className={`slot ${slot?.starts_at === s.starts_at ? 'sel' : ''}`} onClick={() => setSlot(s)} title={s.dentist_name}>
                      {fmtTime(s.starts_at, locale, branch.timezone)}
                    </button>
                  ))}
                </div>
              </>
            )}
            {slot && !dentistId && <p className="small muted">{t('dentist')}: {slot.dentist_name}</p>}
          </div>
        </>)}
        {slot && (<>
          <h2 className="card-t" style={{ fontSize: 17 }}>{t('yourDetails')}</h2>
          <div className="row" style={{ gap: 12 }}>
            <label className="lbl grow">{t('firstName')}<input className="input" required autoComplete="given-name" value={f.first_name} onChange={(e) => setF({ ...f, first_name: e.target.value })} /></label>
            <label className="lbl grow">{t('lastName')}<input className="input" required autoComplete="family-name" value={f.last_name} onChange={(e) => setF({ ...f, last_name: e.target.value })} /></label>
          </div>
          <label className="lbl">{t('mobile')}
            <input className="input ltr" required inputMode="tel" autoComplete="tel" placeholder="+201001234567" pattern="\+[0-9\s-]{8,20}" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} />
            <span className="caption muted">{t('mobileHint')}</span>
          </label>
          {branch?.deposit && <div className="banner info">{t('depositNote')} <b className="num">{branch.deposit.amount}</b></div>}
          {err && <div className="banner danger" role="alert">{err}</div>}
        </>)}
        {branch && service && (
          <div className="foot">
            <div className="p">{pick(service)}<b>{service.price != null ? fmtMoney(service.price, locale, c.currency) : '—'}</b></div>
            <button className="btn btn-ink btn-lg" disabled={busy || !slot}>
              {slot ? <>{t('bookOn')} {shortWhen(slot.starts_at, branch.timezone, locale)} <bdi>{fmtTime(slot.starts_at, locale, branch.timezone)}</bdi></> : t('chooseTime')}
            </button>
          </div>
        )}
      </form>
    </PublicFrame>
  );
}

/** FR-REM-02: the link in a confirmation or reminder. The patient confirms, cancels or asks for another time. */
export function VisitReplyPage() {
  const { token = '' } = useParams();
  const { t, locale, pick } = useApp();
  const [v, setV] = useState<Visit | null>(null);
  const [missing, setMissing] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Visit>(`/public/visits/${token}`).then(setV).catch(() => setMissing(true)); }, [token]);

  const act = async (action: 'confirm' | 'cancel' | 'reschedule') => {
    if (action === 'cancel' && !confirm(t('cancelVisit') + '?')) return;
    setBusy(true); setErr('');
    try {
      setV(await api<Visit>(`/public/visits/${token}`, { method: 'POST', body: { action } }));
      setMsg(action === 'confirm' ? t('visitConfirmed') : action === 'cancel' ? t('visitCancelled') : t('rq_sent'));
    } catch (x) { setErr(x instanceof ApiError ? errorText(x, locale) : t('error')); } finally { setBusy(false); }
  };

  if (missing) return <PublicFrame title="HOLOOL Dental"><div className="card empty"><p>{t('visitNotFound')}</p></div></PublicFrame>;
  if (!v) return null;
  const open = ['booked', 'confirmed'].includes(v.status) && new Date(v.starts_at).getTime() > Date.now();
  const chip = v.status === 'confirmed' ? 'chip-mint' : v.status === 'cancelled' ? 'chip-danger' : v.status === 'booked' ? 'chip-blue' : '';
  return (
    <PublicFrame title={v.clinic}>
      <VisitCard v={v} tz={v.timezone} chip={<span className={`chip ${chip || 'chip-white'}`}>{t(`st_${v.status}` as Key)}</span>}>
        {open && (v.status === 'booked' || !v.reschedule_requested) && (
          <div className="acts">
            {v.status === 'booked' && <button className="btn btn-white" disabled={busy} onClick={() => act('confirm')}>{t('confirmVisit')}</button>}
            {!v.reschedule_requested && <button className="btn btn-on-ink" disabled={busy} onClick={() => act('reschedule')}>{t('changeTime')}</button>}
          </div>
        )}
      </VisitCard>
      {msg && <div className="banner info" role="status">{msg}</div>}
      {!msg && v.reschedule_requested && open && <div className="banner warning">{t('rq_sent')}</div>}
      {!msg && v.status === 'cancelled' && <div className="banner danger">{t('visitCancelled')}</div>}
      {err && <div className="banner danger" role="alert">{err}</div>}
      {open && <button className="btn btn-outline danger-t" disabled={busy} onClick={() => act('cancel')}>{t('cancelVisit')}</button>}
    </PublicFrame>
  );
}

interface Verified {
  kind: 'rx' | 'consent'; code: string; valid: boolean; intact: boolean; status: string; clinic: string; patient: string; issued_at: string;
  fingerprint: string | null; branch?: string; city?: string | null; dentist?: string; license_number?: string | null;
  items?: { name_en: string; name_ar: string; form: string; strength: string; dose: string; frequency: string; duration_days: number; instructions: string | null }[];
  title_ar?: string; title_en?: string; signer?: string; device?: string | null;
}

/** FR-RX-06/08: a pharmacist or insurer checks a printed document by its QR or code. Shows only what is needed to match it. */
export function VerifyPage() {
  const { code: param = '' } = useParams();
  const { t, locale } = useApp();
  const nav = useNavigate();
  const [code, setCode] = useState(param);
  const [v, setV] = useState<Verified | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    setV(null); setMissing(false); setCode(param);
    if (param) api<Verified>(`/public/verify/${encodeURIComponent(param)}`).then(setV).catch(() => setMissing(true));
  }, [param]);
  const when = (iso: string) => new Date(iso).toLocaleString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { dateStyle: 'long', timeStyle: 'short' });

  return (
    <PublicFrame title={t('verifyTitle')}>
      <form className="card stack" onSubmit={(e) => { e.preventDefault(); if (code.trim()) nav(`/v/${code.trim().toUpperCase()}`); }}>
        <label className="lbl">{t('verifyCode')}
          <div className="row"><input className="input grow ltr" dir="ltr" placeholder="XXXXX-XXXXX" autoCapitalize="characters" value={code} onChange={(e) => setCode(e.target.value)} />
            <button className="btn btn-ink">{t('verifyCheck')}</button></div>
        </label>
      </form>
      {missing && <div className="verify-mark bad" role="alert"><Icon name="security" size="lg" />{t('verifyNotFound')}</div>}
      {v && (
        <>
          <div className={`verify-mark ${v.valid ? 'ok' : 'bad'}`} role="status">
            <Icon name="security" size="lg" />
            <span>{v.valid ? t(v.kind === 'rx' ? 'verifyRxOk' : 'verifyConsentOk') : !v.intact ? t('verifyChanged') : t('verifyCancelled')}</span>
          </div>
          <section className="card stack">
            <div className="rows small">
              <div><span className="grow muted">{t('verifyClinic')}</span><b>{v.clinic}{v.branch ? ` · ${v.branch}` : ''}</b></div>
              {v.dentist && <div><span className="grow muted">{t('dentist')}</span><b>{v.dentist}{v.license_number ? <> · <bdi dir="ltr">{v.license_number}</bdi></> : null}</b></div>}
              <div><span className="grow muted">{t('patient')}</span><b>{v.patient}</b></div>
              {v.signer && <div><span className="grow muted">{t('signerName')}</span><b>{v.signer}</b></div>}
              <div><span className="grow muted">{t(v.kind === 'rx' ? 'verifyIssued' : 'verifySigned')}</span><b>{when(v.issued_at)}</b></div>
              <div><span className="grow muted">{t('verifyCode')}</span><b dir="ltr">{v.code}</b></div>
            </div>
            {v.kind === 'consent' && <h2 className="card-t">{locale === 'ar' ? v.title_ar : v.title_en}</h2>}
            {v.items && (
              <ol className="stack" style={{ margin: 0, paddingInlineStart: 20, gap: 10 }}>{v.items.map((it, i) => (
                <li key={i}><b dir="ltr">{it.name_en}</b> <span className="muted small" dir="ltr">{it.strength} · {it.form}</span>
                  {locale === 'ar' && <div className="small muted">{it.name_ar}</div>}
                  <div className="small">{it.dose} · {it.frequency} · {it.duration_days} {t('dayUnit')}{it.instructions ? ` · ${it.instructions}` : ''}</div></li>
              ))}</ol>
            )}
            {v.kind === 'consent' && <p className="caption muted">{t('verifyConsentPrivate')}</p>}
          </section>
        </>
      )}
    </PublicFrame>
  );
}

interface PublicConsent { id: string; body: string; locale: Locale; title_ar: string; title_en: string; clinic: string }

/** FR-RX-08: the patient reads and signs on their own phone through the link sent on WhatsApp. */
export function ConsentSignPage() {
  const { token = '' } = useParams();
  const { t, locale } = useApp();
  const [c, setC] = useState<PublicConsent | null>(null);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState('');
  const [sig, setSig] = useState<string | null>(null);
  const [done, setDone] = useState<{ verify_code: string } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<PublicConsent>(`/public/consents/${token}`).then(setC).catch(() => setMissing(true)); }, [token]);

  if (done) return (
    <PublicFrame title={c?.clinic ?? 'HOLOOL Dental'}>
      <div className="verify-mark ok" role="status"><Icon name="security" size="lg" />{t('consentThanks')}</div>
      <p className="small">{t('consentKeep')} <Link to={`/v/${done.verify_code}`} dir="ltr">{done.verify_code}</Link></p>
    </PublicFrame>
  );
  if (missing) return <PublicFrame title="HOLOOL Dental"><div className="card empty"><p>{t('consentLinkUsed')}</p></div></PublicFrame>;
  if (!c) return null;
  return (
    <PublicFrame title={c.clinic}>
      <form className="card stack" onSubmit={async (e) => {
        e.preventDefault(); if (!sig) return;
        setBusy(true); setErr('');
        try { setDone(await api<{ verify_code: string }>(`/public/consents/${token}/sign`, { method: 'POST', body: { signer_name: name, signature: sig, device: navigator.userAgent.slice(0, 200) } })); }
        catch (x) { setErr(x instanceof ApiError ? errorText(x, locale) : t('error')); } finally { setBusy(false); }
      }}>
        <h1 className="card-t" dir={c.locale === 'ar' ? 'rtl' : 'ltr'}>{c.locale === 'ar' ? c.title_ar : c.title_en}</h1>
        <div className="small" dir={c.locale === 'ar' ? 'rtl' : 'ltr'} style={{ whiteSpace: 'pre-wrap', background: 'var(--brand-tint)', padding: 12, borderRadius: 'var(--radius-md)' }}>{c.body}</div>
        <label className="lbl">{t('signerName')}<input className="input" required minLength={2} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <SignaturePad onChange={setSig} />
        {err && <div className="banner danger" role="alert">{err}</div>}
        <button className="btn btn-ink" disabled={!sig || busy}>{t('consentAgree')}</button>
      </form>
    </PublicFrame>
  );
}

/** FR-REFL-02: the colleague opens the referral letter from the link in the message; no account needed. */
export function LetterPage() {
  const { token = '' } = useParams();
  const { t } = useApp();
  const [doc, setDoc] = useState<ReferralDoc | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => { api<ReferralDoc>(`/public/letters/${encodeURIComponent(token)}`).then(setDoc).catch(() => setMissing(true)); }, [token]);
  useEffect(() => { if (doc) document.title = `${doc.locale === 'ar' ? 'خطاب تحويل' : 'Referral letter'} · ${doc.clinic}`; }, [doc]);
  if (missing) return <PublicFrame title={t('ref_letter')}><p className="muted">{t('ref_linkGone')}</p></PublicFrame>;
  if (!doc) return null;
  return (
    <div className="print-wrap">
      <div className="print-bar no-print">
        <span className="grow caption muted">{t('ref_linkHint')}</span>
        <button className="btn btn-ink" onClick={() => window.print()}><Icon name="clinical-records" size="sm" />{t('printPdf')}</button>
      </div>
      <LetterSheet doc={doc} />
    </div>
  );
}

interface PayView { amount: number; note: string | null; status: 'open' | 'paid' | 'cancelled' | 'expired'; clinic: string; currency: string; first_name: string; receipt_number: string | null; paid_at: string | null; gateway: string; live: boolean }

/**
 * FR-EINV-04: the page a payment link opens. The card is tokenised by the country's gateway
 * (Paymob, Moyasar or Stripe); only the token reaches the clinic's server. Without gateway keys
 * (development) the form below stands in for the gateway's own card fields.
 */
export function PayPage() {
  const { token = '' } = useParams();
  const { t, locale } = useApp();
  const [v, setV] = useState<PayView | null>(null);
  const [missing, setMissing] = useState(false);
  const [card, setCard] = useState({ number: '', expiry: '', cvc: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<PayView>(`/public/pay/${token}`).then(setV).catch(() => setMissing(true));
  useEffect(() => { load(); }, [token]);
  if (missing) return <PublicFrame title="HOLOOL Dental"><div className="card empty"><p>{t('pay_closed')}</p></div></PublicFrame>;
  if (!v) return null;
  const money = (n: number) => fmtMoney(n, locale, v.currency);

  const pay = async (e: { preventDefault(): void }) => {
    e.preventDefault(); setBusy(true); setErr('');
    // Development gateway: a card ending 0002 is declined, 3220 asks for 3-D Secure.
    const cardToken = card.number.replace(/\s/g, '').endsWith('0002') ? 'fail' : card.number.replace(/\s/g, '').endsWith('3220') ? '3ds' : `tok_${Date.now()}`;
    try {
      const r = await api<{ status: string; action_url?: string }>(`/public/pay/${token}`, { method: 'POST', body: { card_token: cardToken, return_url: location.href } });
      if (r.status === 'action_required' && r.action_url) { setErr(t('pay_3ds')); window.open(r.action_url, '_blank', 'noopener'); }
      else await load();
    } catch (x) { setErr(x instanceof ApiError ? errorText(x, locale) : t('error')); } finally { setBusy(false); }
  };

  return (
    <PublicFrame title={v.clinic}>
      <div className="card stack">
        <div className="row"><h1 className="card-t grow">{t('pay_title')}</h1><Icon name="security" /></div>
        <div className="muted small">{v.first_name}{v.note && ` · ${v.note}`}</div>
        <div><span className="caption muted">{t('pay_for')}</span><div className="fig num">{money(v.amount)}</div></div>
        {v.status === 'paid' ? (
          <div className="banner success stack" style={{ gap: 4 }} role="status">
            <b>{t('pay_done')}</b>
            <span className="small">{t('pay_receipt')} <bdi className="num">{v.receipt_number}</bdi></span>
          </div>
        ) : v.status !== 'open' ? (
          <div className="banner warning stack" style={{ gap: 4 }}><b>{t('pay_closed')}</b><span className="small">{t('pay_closedLead')}</span></div>
        ) : (
          <form className="stack" onSubmit={pay} aria-label={t('pay_card')}>
            <label className="lbl">{t('pay_cardNo')}<input className="input ltr num" inputMode="numeric" autoComplete="cc-number" required pattern="[0-9 ]{12,23}"
              value={card.number} onChange={(e) => setCard({ ...card, number: e.target.value.replace(/[^\d ]/g, '') })} placeholder="4242 4242 4242 4242" /></label>
            <div className="row">
              <label className="lbl grow">{t('pay_expiry')}<input className="input ltr num" autoComplete="cc-exp" required pattern="\d{2}/\d{2}" placeholder="MM/YY" value={card.expiry} onChange={(e) => setCard({ ...card, expiry: e.target.value })} /></label>
              <label className="lbl grow">{t('pay_cvc')}<input className="input ltr num" inputMode="numeric" autoComplete="cc-csc" required pattern="\d{3,4}" value={card.cvc} onChange={(e) => setCard({ ...card, cvc: e.target.value })} /></label>
            </div>
            {err && <div className="banner danger" role="alert">{err}</div>}
            <button className="btn btn-ink" disabled={busy}><Icon name="payments" size="sm" />{t('pay_now')} {money(v.amount)}</button>
            <p className="caption muted"><Icon name="lock" size="sm" /> {t('pay_secure')}</p>
          </form>
        )}
      </div>
    </PublicFrame>
  );
}

interface SlotOffer { clinic: string; branch: string; dentist: string; first_name: string; starts_at: string; timezone: string; procedure_ar: string | null; procedure_en: string | null; status: 'open' | 'taken' | 'declined' | 'yours' }

/** FR-NSH-03: a freed time offered to a waiting patient. The first to confirm books it. */
export function SlotOfferPage() {
  const { token = '' } = useParams();
  const { t, locale } = useApp();
  const [o, setO] = useState<SlotOffer | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { api<SlotOffer>(`/public/slot/${token}`).then(setO).catch(() => setMissing(true)); }, [token]);
  const answer = async (a: 'accept' | 'decline') => {
    setBusy(true); setErr('');
    try { setO(await api<SlotOffer>(`/public/slot/${token}`, { method: 'POST', body: { answer: a } })); }
    catch (x) {
      if (x instanceof ApiError && x.code === 'slot_taken') setO((v) => (v ? { ...v, status: 'taken' } : v));
      else setErr(x instanceof ApiError ? errorText(x, locale) : t('error'));
    } finally { setBusy(false); }
  };
  if (missing) return <PublicFrame title="HOLOOL Dental"><div className="card empty"><p>{t('visitNotFound')}</p></div></PublicFrame>;
  if (!o) return null;
  const chip = o.status === 'yours' ? 'chip-mint' : o.status === 'open' ? 'chip-blue' : 'chip-white';
  return (
    <PublicFrame title={o.clinic}>
      <h2 style={{ margin: 0 }}>{o.first_name}، {t('slot_title')}</h2>
      <VisitCard v={o} tz={o.timezone} chip={<span className={`chip ${chip}`}>{o.status === 'yours' ? t('so_taken') : o.status === 'open' ? t('so_open') : t('so_expired')}</span>}>
        {o.status === 'open' && (
          <div className="acts">
            <button className="btn btn-white" disabled={busy} onClick={() => answer('accept')}>{t('slot_take')}</button>
            <button className="btn btn-on-ink" disabled={busy} onClick={() => answer('decline')}>{t('slot_decline')}</button>
          </div>
        )}
      </VisitCard>
      {o.status === 'yours' && <div className="banner info" role="status">{t('slot_yours')}</div>}
      {o.status === 'taken' && <div className="banner warning" role="status">{t('slot_gone')}</div>}
      {o.status === 'declined' && <div className="banner info" role="status">{t('slot_declined')}</div>}
      {err && <div className="banner danger" role="alert">{err}</div>}
    </PublicFrame>
  );
}

interface ChatMsg { id: string; kind: 'in' | 'out'; body: string; author_kind: string; author_name: string | null; created_at: string }

/** LOY-INBOX website chat: the visitor's own chat only, kept by a token in this browser. */
export function WebChatPage() {
  const { slug = '' } = useParams();
  const { t, locale } = useApp();
  const key = `holool.chat.${slug}`;
  const [clinic, setClinic] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(key));
  const [msgs, setMsgs] = useState<ChatMsg[]>([]);
  const [f, setF] = useState({ name: '', phone: '', text: '' });
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const show = (e: unknown) => setErr(e instanceof ApiError ? errorText(e, locale) : String(e));
  useEffect(() => { api<{ clinic: string }>(`/public/chat/${slug}`).then((r) => setClinic(r.clinic)).catch(() => setClosed(true)); }, [slug]);
  useEffect(() => {
    if (!token) return;
    const load = () => api<{ messages: ChatMsg[] }>(`/public/chat/${slug}/messages?token=${encodeURIComponent(token)}`).then((r) => setMsgs(r.messages)).catch(() => { localStorage.removeItem(key); setToken(null); });
    load();
    const h = setInterval(load, 8000);
    return () => clearInterval(h);
  }, [token]);
  const time = (iso: string) => new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  if (closed) return <PublicFrame title="HOLOOL Dental"><div className="card"><p>{t('wc_closed')}</p></div></PublicFrame>;
  if (!clinic) return null;
  return (
    <PublicFrame title={clinic}>
      <div className="card stack">
        <h1 style={{ margin: 0, fontSize: 22 }}>{t('wc_title').replace('{clinic}', clinic)}</h1>
        <p className="muted small" style={{ margin: 0 }}>{t('wc_lead')}</p>
        {err && <div className="banner danger" role="alert"><span className="grow small">{err}</span></div>}
        {!token ? (
          <form className="stack" onSubmit={async (e) => {
            e.preventDefault(); setBusy(true); setErr('');
            try {
              const r = await api<{ token: string; messages: ChatMsg[] }>(`/public/chat/${slug}/start`, { method: 'POST', body: { name: f.name, phone: f.phone.trim() || undefined, text: f.text } });
              localStorage.setItem(key, r.token); setToken(r.token); setMsgs(r.messages);
            } catch (x) { show(x); } finally { setBusy(false); }
          }}>
            <label className="lbl">{t('wc_name')}<input className="input" required minLength={2} maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            <label className="lbl">{t('wc_phone')}<input className="input ltr" type="tel" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
            <label className="lbl">{t('wc_first')}<textarea className="input" rows={3} required maxLength={1000} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /></label>
            <button className="btn btn-ink" disabled={busy}>{t('wc_start')}</button>
          </form>
        ) : (
          <>
            <ol className="thread chat-pub" aria-live="polite">
              {msgs.map((m) => (
                <li key={m.id} className={`msg ${m.kind === 'in' ? 'mine' : ''}`}>
                  <div className="caption"><b>{m.kind === 'in' ? t('wc_you') : m.author_name ?? t('wc_clinic')}</b> <span className="muted num">{time(m.created_at)}</span></div>
                  <p style={{ margin: '4px 0 0', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{m.body}</p>
                </li>
              ))}
            </ol>
            <form className="row" style={{ gap: 8 }} onSubmit={async (e) => {
              e.preventDefault(); if (!text.trim()) return; setBusy(true); setErr('');
              try { const r = await api<{ messages: ChatMsg[] }>(`/public/chat/${slug}/messages`, { method: 'POST', body: { token, text } }); setMsgs(r.messages); setText(''); } catch (x) { show(x); } finally { setBusy(false); }
            }}>
              <input className="input grow" aria-label={t('wc_write')} placeholder={t('wc_write')} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
              <button className="btn btn-ink" disabled={busy || !text.trim()}>{t('ib_send')}</button>
            </form>
          </>
        )}
      </div>
    </PublicFrame>
  );
}
