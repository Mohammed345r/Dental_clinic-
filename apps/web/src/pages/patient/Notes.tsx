/**
 * Clinical notes and the ambient scribe (FRD 5.3). Recording starts only after the patient's consent is
 * recorded (FR-SCR-01); the browser transcribes as the visit goes, the AI drafts a structured note at the end
 * (FR-SCR-02), and nothing reaches the record until the dentist reviews and signs it (FR-SCR-03).
 */
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, session } from '../../api';
import { useApp } from '../../app-context';
import type { Key } from '../../i18n';
import { Icon } from '../../icons';
import { Dialog } from '../../Shell';
import { useSpeech } from '../../speech';
import type { Patient } from '../PatientFile';

interface NoteBody { complaint: string; findings: string; procedures: string[]; plan: string; prescriptions: { drug: string; dose: string; frequency: string; duration: string }[]; next_visit: string }
interface Note { id: string; source: 'manual' | 'scribe'; body: NoteBody; signed_at: string; author: string; branch: string; shared_with_patient?: boolean }
interface Session {
  id: string; status: 'recording' | 'ended' | 'drafted' | 'signed' | 'discarded'; language: 'ar-EG' | 'ar-SA' | 'en-US'; transcript: string;
  consent_method: string; consent_by: string; draft: NoteBody | null; ai_error: string | null; minutes_charged: number; created_at: string; has_audio: boolean;
}
const EMPTY: NoteBody = { complaint: '', findings: '', procedures: [], plan: '', prescriptions: [], next_visit: '' };
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function NotesTab({ patient }: { patient: Patient }) {
  const { t, fail, can, readOnly, locale } = useApp();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [open, setOpen] = useState<Session[]>([]);
  const [active, setActive] = useState<Session | null>(null);
  const [consent, setConsent] = useState(false);
  const [typing, setTyping] = useState(false);
  const scribe = can('CLN-SCRIBE');
  const load = () => {
    api<Note[]>(`/clinic/patients/${patient.id}/notes`).then(setNotes).catch(fail);
    if (scribe) api<Session[]>(`/clinic/patients/${patient.id}/scribe`).then(setOpen).catch(fail);
  };
  useEffect(load, [patient.id]);
  const dt = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <div className="stack">
      {active ? <ScribePanel s={active} onDone={() => { setActive(null); load(); }} /> : (
        <section className="card stack" aria-labelledby="notes-t">
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <h2 className="card-t grow" id="notes-t">{t('tab_notes')}</h2>
            {!readOnly && <button className="btn btn-outline btn-sm" onClick={() => setTyping(true)}><Icon name="plus" size="sm" />{t('note_new')}</button>}
            {!readOnly && scribe && <button className="btn btn-ink btn-sm" onClick={() => setConsent(true)}><Icon name="ai-assistant" size="sm" />{t('scr_start')}</button>}
          </div>
          {open.map((s) => (
            <div key={s.id} className="banner info stack" style={{ gap: 6, alignItems: "flex-start" }}>
              <span><b>{t('scr_open')}</b> · {dt.format(new Date(s.created_at))} · {t(`scr_st_${s.status}` as Key)}</span>
              <div><button className="btn btn-ink btn-sm" onClick={() => setActive(s)}>{t('scr_resume')}</button></div>
            </div>
          ))}
          {notes && !notes.length && !open.length && <p className="muted" style={{ margin: 0 }}>{t('note_none')}</p>}
          {notes?.map((n) => (
            <article key={n.id} className="note-card">
              <header className="row" style={{ gap: 8 }}>
                <b className="grow">{dt.format(new Date(n.signed_at))}</b>
                {n.source === 'scribe' && <span className="chip chip-violet"><Icon name="ai-spark" size="sm" />{t('scr_badge')}</span>}
                <span className="caption muted">{n.author} · {n.branch}</span>
                {!readOnly && (
                  <label className="row caption" style={{ gap: 6 }} title={t('pa_shareNote')}>
                    <input type="checkbox" checked={!!n.shared_with_patient} onChange={async (e) => {
                      try { await api(`/clinic/patients/${patient.id}/notes/${n.id}/share`, { method: 'PUT', body: { shared: e.target.checked } }); load(); } catch (x) { fail(x); }
                    }} />{t('pa_shareNote')}
                  </label>
                )}
              </header>
              <NoteView b={n.body} />
            </article>
          ))}
        </section>
      )}
      {consent && <ConsentDialog patient={patient} onClose={() => setConsent(false)} onStarted={(s) => { setConsent(false); setActive(s); }} />}
      {typing && (
        <Dialog title={t('note_new')} wide onClose={() => setTyping(false)}>
          <NoteEditor initial={EMPTY} submitLabel={t('note_sign')} onCancel={() => setTyping(false)}
            onSubmit={async (b) => { await api(`/clinic/patients/${patient.id}/notes`, { method: 'POST', body: b }); setTyping(false); load(); }} />
        </Dialog>
      )}
    </div>
  );
}

function NoteView({ b }: { b: NoteBody }) {
  const { t } = useApp();
  const row = (k: Key, v: string) => v ? <div><dt>{t(k)}</dt><dd>{v}</dd></div> : null;
  return (
    <dl className="note-kv">
      {row('note_complaint', b.complaint)}{row('note_findings', b.findings)}
      {b.procedures.length > 0 && <div><dt>{t('note_procedures')}</dt><dd><ul>{b.procedures.map((p, i) => <li key={i}>{p}</li>)}</ul></dd></div>}
      {row('note_plan', b.plan)}
      {b.prescriptions.length > 0 && <div><dt>{t('note_rx')}</dt><dd><ul>{b.prescriptions.map((p, i) => <li key={i}><bdi>{p.drug}</bdi> — {[p.dose, p.frequency, p.duration].filter(Boolean).join(' · ')}</li>)}</ul></dd></div>}
      {row('note_next', b.next_visit)}
    </dl>
  );
}

function ConsentDialog({ patient, onClose, onStarted }: { patient: Patient; onClose: () => void; onStarted: (s: Session) => void }) {
  const { t, fail, locale } = useApp();
  const [ok, setOk] = useState(false);
  const [method, setMethod] = useState<'verbal' | 'signed'>('verbal');
  const [lang, setLang] = useState<Session['language']>(patient.locale === 'en' || locale === 'en' && patient.locale !== 'ar' ? 'en-US' : 'ar-EG');
  async function go() {
    try { onStarted(await api<Session>(`/clinic/patients/${patient.id}/scribe`, { method: 'POST', body: { consent: true, consent_method: method, language: lang } })); } catch (x) { fail(x); }
  }
  return (
    <Dialog title={t('scr_start')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok) go(); }}>
        <p className="muted" style={{ margin: 0 }}>{t('scr_consentHint')}</p>
        <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
          <legend className="lbl">{t('scr_consentHow')}</legend>
          <label className="row" style={{ gap: 6 }}><input type="radio" name="cm" checked={method === 'verbal'} onChange={() => setMethod('verbal')} />{t('scr_verbal')}</label>
          <label className="row" style={{ gap: 6 }}><input type="radio" name="cm" checked={method === 'signed'} onChange={() => setMethod('signed')} />{t('scr_signed')}</label>
        </fieldset>
        <label className="lbl">{t('scr_language')}
          <select className="input" value={lang} onChange={(e) => setLang(e.target.value as Session['language'])}>
            <option value="ar-EG">{t('scr_arEG')}</option><option value="ar-SA">{t('scr_arSA')}</option><option value="en-US">English</option>
          </select>
        </label>
        <label className="row" style={{ gap: 8, alignItems: 'flex-start' }}><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} style={{ marginTop: 3 }} />
          <span>{t('scr_consentConfirm')}</span></label>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={!ok}><Icon name="ai-assistant" size="sm" />{t('scr_record')}</button></div>
      </form>
    </Dialog>
  );
}

function ScribePanel({ s: initial, onDone }: { s: Session; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [s, setS] = useState(initial);
  const [lines, setLines] = useState<string[]>(initial.transcript ? initial.transcript.split('\n') : []);
  const [secs, setSecs] = useState(0);
  const [busy, setBusy] = useState<null | 'stopping' | 'drafting'>(null);
  const [typed, setTyped] = useState('');
  const [askDiscard, setAskDiscard] = useState(false);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const started = useRef<number>(0);

  async function push(text: string) {
    setLines((l) => [...l, text]);
    try { await api(`/clinic/scribe/${s.id}/transcript`, { method: 'POST', body: { text } }); } catch (x) { fail(x); }
  }
  const speech = useSpeech(s.language, push);

  // Record audio and listen while the session is recording.
  useEffect(() => {
    if (s.status !== 'recording') return;
    let stream: MediaStream | null = null, timer = 0;
    started.current = Date.now();
    timer = window.setInterval(() => setSecs(Math.round((Date.now() - started.current) / 1000)), 1000);
    navigator.mediaDevices?.getUserMedia({ audio: true }).then((st) => {
      stream = st;
      const r = new MediaRecorder(st);
      r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      r.start(5000); rec.current = r;
    }).catch(() => { /* no microphone: typed transcript still works */ });
    if (speech.supported) speech.start();
    return () => { clearInterval(timer); speech.stop(); stream?.getTracks().forEach((x) => x.stop()); };
  }, [s.id, s.status === 'recording']);

  async function stop() {
    setBusy('stopping');
    speech.stop();
    const seconds = Math.max(1, Math.round((Date.now() - started.current) / 1000));
    const blob = await new Promise<Blob | null>((res) => {
      const r = rec.current;
      if (!r || r.state === 'inactive') return res(chunks.current.length ? new Blob(chunks.current, { type: chunks.current[0].type }) : null);
      r.onstop = () => res(new Blob(chunks.current, { type: r.mimeType || 'audio/webm' }));
      r.stop();
    });
    try {
      if (blob && blob.size) {
        const res = await fetch(`/v1/clinic/scribe/${s.id}/audio`, { method: 'PUT', body: blob,
          headers: { 'content-type': blob.type.split(';')[0] || 'audio/webm', authorization: `Bearer ${session.token}`, ...(session.branch ? { 'x-branch-id': session.branch } : {}) } });
        if (!res.ok) { const d = await res.json().catch(() => ({})); throw new ApiError(res.status, d.error ?? 'error', d.message ?? res.statusText); }
      }
      const ended = await api<Session>(`/clinic/scribe/${s.id}/end`, { method: 'POST', body: { seconds } });
      setS(ended);
      if (lines.length) await draft(); else setBusy(null);
    } catch (x) { fail(x); setBusy(null); }
  }
  async function draft() {
    setBusy('drafting');
    try { const d = await api<Session>(`/clinic/scribe/${s.id}/draft`, { method: 'POST', body: {} }); setS(d); if (d.ai_error) toast(t('scr_draftFailed')); } catch (x) { fail(x); }
    setBusy(null);
  }
  async function discard() {
    try { await api(`/clinic/scribe/${s.id}`, { method: 'DELETE' }); toast(t('scr_discarded')); onDone(); } catch (x) { fail(x); }
  }

  return (
    <section className="card stack" aria-labelledby="scr-t">
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <h2 className="card-t grow" id="scr-t"><Icon name="ai-assistant" /> {t('scr_title')}</h2>
        <span className="chip">{t(`scr_st_${s.status}` as Key)}</span>
        {s.status === 'recording' && <span className="chip chip-danger rec-dot" aria-live="off"><span className="num">{fmtTime(secs)}</span></span>}
        {s.minutes_charged > 0 && <span className="caption muted">{s.minutes_charged} {t('scr_minutes')}</span>}
        <button className="btn btn-outline btn-sm" onClick={() => setAskDiscard(true)}>{t('scr_discard')}</button>
        {s.status !== 'recording' && <button className="btn btn-outline btn-sm" onClick={onDone}>{t('close')}</button>}
      </div>
      <p className="caption muted" style={{ margin: 0 }}>{t('scr_consentBy')} {s.consent_by} · {t(s.consent_method === 'signed' ? 'scr_signed' : 'scr_verbal')}</p>

      {s.status === 'recording' && <>
        <div className="scr-live" aria-live="polite">
          {lines.map((l, i) => <p key={i}>{l}</p>)}
          {speech.interim && <p className="muted">{speech.interim}</p>}
          {!lines.length && !speech.interim && <p className="muted">{speech.supported ? t('scr_listening') : t('scr_noSpeech')}</p>}
        </div>
        {speech.error && <span className="caption danger-t">{t('perio_micError')} ({speech.error})</span>}
        <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (typed.trim()) { push(typed.trim()); setTyped(''); } }}>
          <input className="input input-sm grow" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t('scr_typeHint')} aria-label={t('scr_typeHint')} />
          <button className="btn btn-outline btn-sm">{t('add')}</button>
        </form>
        <div><button className="btn btn-danger" disabled={!!busy} onClick={stop}>{busy === 'stopping' ? t('saving') : t('scr_stop')}</button></div>
      </>}

      {s.status !== 'recording' && <>
        <details className="scr-transcript"><summary className="caption">{t('scr_transcript')}</summary><div className="scr-live">{(s.transcript || lines.join('\n')).split('\n').map((l, i) => <p key={i}>{l}</p>)}</div></details>
        {busy === 'drafting' && <p className="muted">{t('scr_drafting')}</p>}
        {s.ai_error && <div className="banner warning">{t('scr_draftFailed')} <button className="link" onClick={draft}>{t('aix_reread')}</button></div>}
        {!s.draft && !busy && <div className="row" style={{ gap: 8 }}><button className="btn btn-ink btn-sm" onClick={draft}><Icon name="ai-spark" size="sm" />{t('scr_makeDraft')}</button></div>}
        {s.draft && !busy && <>
          <p className="caption muted" style={{ margin: 0 }}>{t('scr_reviewHint')}</p>
          <NoteEditor key={JSON.stringify(s.draft)} initial={s.draft} submitLabel={t('note_sign')} onRedraft={draft}
            onSubmit={async (note) => { await api(`/clinic/scribe/${s.id}/sign`, { method: 'POST', body: { note } }); toast(t('note_signed')); onDone(); }} />
        </>}
      </>}
      {askDiscard && (
        <Dialog title={t('scr_discard')} onClose={() => setAskDiscard(false)}>
          <p className="muted" style={{ marginTop: 0 }}>{t('scr_discardHint')}</p>
          <div className="acts"><button className="btn btn-outline" onClick={() => setAskDiscard(false)}>{t('cancel')}</button><button className="btn btn-danger" onClick={discard}>{t('scr_discard')}</button></div>
        </Dialog>
      )}
    </section>
  );
}

function NoteEditor({ initial, submitLabel, onSubmit, onCancel, onRedraft }: {
  initial: NoteBody; submitLabel: string; onSubmit: (b: NoteBody) => Promise<void>; onCancel?: () => void; onRedraft?: () => void;
}) {
  const { t, fail } = useApp();
  const [b, setB] = useState(initial);
  const [procs, setProcs] = useState(initial.procedures.join('\n'));
  const [busy, setBusy] = useState(false);
  const area = (k: 'complaint' | 'findings' | 'plan', label: Key, rows = 2) => (
    <label className="lbl">{t(label)}<textarea className="input" rows={rows} value={b[k]} onChange={(e) => setB({ ...b, [k]: e.target.value })} /></label>
  );
  const setRx = (i: number, k: keyof NoteBody['prescriptions'][number], v: string) => setB({ ...b, prescriptions: b.prescriptions.map((p, j) => (j === i ? { ...p, [k]: v } : p)) });
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true);
      try { await onSubmit({ ...b, procedures: procs.split('\n').map((x) => x.trim()).filter(Boolean), prescriptions: b.prescriptions.filter((p) => p.drug.trim()) }); } catch (x) { fail(x); }
      setBusy(false);
    }}>
      {area('complaint', 'note_complaint')}
      {area('findings', 'note_findings', 3)}
      <label className="lbl">{t('note_procedures')} <span className="caption muted">{t('note_onePerLine')}</span><textarea className="input" rows={2} value={procs} onChange={(e) => setProcs(e.target.value)} /></label>
      {area('plan', 'note_plan')}
      <div className="stack" style={{ gap: 6 }}>
        <span className="lbl">{t('note_rx')}</span>
        {b.prescriptions.map((p, i) => (
          <div key={i} className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input className="input input-sm" style={{ flex: 2, minWidth: 160 }} value={p.drug} placeholder={t('note_drug')} onChange={(e) => setRx(i, 'drug', e.target.value)} aria-label={t('note_drug')} />
            <input className="input input-sm" style={{ flex: 1, minWidth: 90 }} value={p.dose} placeholder={t('note_dose')} onChange={(e) => setRx(i, 'dose', e.target.value)} aria-label={t('note_dose')} />
            <input className="input input-sm" style={{ flex: 1, minWidth: 90 }} value={p.frequency} placeholder={t('note_freq')} onChange={(e) => setRx(i, 'frequency', e.target.value)} aria-label={t('note_freq')} />
            <input className="input input-sm" style={{ flex: 1, minWidth: 90 }} value={p.duration} placeholder={t('note_duration')} onChange={(e) => setRx(i, 'duration', e.target.value)} aria-label={t('note_duration')} />
            <button type="button" className="btn btn-outline btn-sm" aria-label={t('remove')} onClick={() => setB({ ...b, prescriptions: b.prescriptions.filter((_, j) => j !== i) })}>✕</button>
          </div>
        ))}
        <div><button type="button" className="link" onClick={() => setB({ ...b, prescriptions: [...b.prescriptions, { drug: '', dose: '', frequency: '', duration: '' }] })}>+ {t('note_addRx')}</button></div>
        {b.prescriptions.length > 0 && <span className="caption muted">{t('note_rxHint')}</span>}
      </div>
      <label className="lbl">{t('note_next')}<input className="input" value={b.next_visit} onChange={(e) => setB({ ...b, next_visit: e.target.value })} /></label>
      <div className="acts">
        {onCancel && <button type="button" className="btn btn-outline" onClick={onCancel}>{t('cancel')}</button>}
        {onRedraft && <button type="button" className="btn btn-outline" onClick={onRedraft}>{t('scr_redraft')}</button>}
        <button className="btn btn-ink" disabled={busy}><Icon name="check" size="sm" />{submitLabel}</button>
      </div>
    </form>
  );
}
