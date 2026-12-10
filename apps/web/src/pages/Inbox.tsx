/**
 * Omnichannel inbox (LOY-INBOX, FRD 16.1): one thread per patient across WhatsApp, SMS, Messenger,
 * Instagram, the website chat and the app; assignment, hand-over, agent assist, booking and payment
 * links from inside the conversation, and (for the owner) channels, saved replies and response times.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtMoney, fmtTime, zonedToUtc, type Key } from '../i18n';
import { Dialog, PageTop } from '../Shell';
import { Icon } from '../icons';
import { PatientPicker, type PatientLite } from '../ui';
import { BookDialog, type Dentist } from './Schedule';

type Channel = 'whatsapp' | 'sms' | 'messenger' | 'instagram' | 'webchat' | 'app';
const CHANNELS: Channel[] = ['whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app'];
const CH_ICON: Record<string, string> = { whatsapp: 'messages', sms: 'messages', messenger: 'messages', instagram: 'messages', webchat: 'globe', app: 'patients', internal: 'lock' };

interface Row {
  id: string; patient_id: string | null; contact_name: string | null; contact_phone: string | null; status: string; handler: string;
  assignee_id: string | null; assignee: string | null; last_channel: Channel | null; last_message_at: string; last_preview: string | null;
  unread: number; awaiting_since: string | null; record_no: string | null;
}
interface Msg {
  id: string; kind: 'in' | 'out' | 'note' | 'event'; channel: string; body: string; author_kind: string; author_id: string | null; author_name: string | null;
  response_seconds: number | null; detail: Record<string, any>; created_at: string; delivery_status: string | null;
}
interface Conv {
  id: string; patient_id: string | null; branch_id: string | null; branch: string | null; contact_name: string | null; contact_phone: string | null;
  status: 'open' | 'pending' | 'closed'; handler: 'bot' | 'agent'; assignee_id: string | null; assignee: string | null; team_role_id: string | null;
  last_channel: Channel | null; awaiting_since: string | null; record_no: string | null; locale: 'ar' | 'en' | null; lead: boolean;
  suggestion: { id: string; name: string; record_no: string } | null; reply_channels: Channel[]; messages: Msg[];
}
interface Template { id: string; title: string; body: string; locale: string; use_for_bot: boolean; active: boolean }
interface People { agents: { id: string; name: string }[]; teams: { id: string; name_ar: string; name_en: string }[] }

const fill = (s: string, v: Record<string, string | number>) => Object.entries(v).reduce((a, [k, x]) => a.replaceAll(`{${k}}`, String(x)), s);

export function useDuration() {
  const { locale } = useApp();
  return (sec: number | null | undefined) => {
    if (sec == null) return '—';
    const ar = locale === 'ar';
    if (sec < 60) return ar ? `${sec} ث` : `${sec}s`;
    if (sec < 3600) return ar ? `${Math.round(sec / 60)} د` : `${Math.round(sec / 60)} min`;
    if (sec < 86_400) return ar ? `${Math.round(sec / 360) / 10} س` : `${Math.round(sec / 360) / 10} h`;
    return ar ? `${Math.round(sec / 8640) / 10} يوم` : `${Math.round(sec / 8640) / 10} d`;
  };
}

export function InboxPage() {
  const { t, me } = useApp();
  const [params, setParams] = useSearchParams();
  const view = (params.get('view') ?? 'inbox') as 'inbox' | 'settings' | 'stats';
  const owner = me!.user.is_owner;
  const set = (k: string, v: string | null) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); setParams(p, { replace: true }); };
  return (
    <>
      <PageTop title={t('inbox')} sub={t('ib_lead')} />
      {owner && (
        <div className="tabs" role="tablist" style={{ marginBottom: 'var(--space-4)' }}>
          {(['inbox', 'settings', 'stats'] as const).map((k) => (
            <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => set('view', k === 'inbox' ? null : k)}>
              {t(k === 'inbox' ? 'inbox' : k === 'settings' ? 'ib_settings' : 'ib_stats')}
            </button>
          ))}
        </div>
      )}
      {view === 'inbox' && <Workspace selected={params.get('c')} onSelect={(id) => set('c', id)} />}
      {view === 'settings' && owner && <InboxSettings />}
      {view === 'stats' && owner && <InboxStats />}
    </>
  );
}

function Workspace({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const { t, locale, me, fail } = useApp();
  const [f, setF] = useState({ status: 'active', mine: 'all', channel: '', leads: false, q: '' });
  const [rows, setRows] = useState<Row[] | null>(null);
  const [tick, setTick] = useState(0);
  const tz = me!.branch.timezone;
  useEffect(() => {
    const q = new URLSearchParams({ status: f.status, mine: f.mine, ...(f.channel ? { channel: f.channel } : {}), ...(f.leads ? { leads: 'true' } : {}), ...(f.q.trim() ? { q: f.q.trim() } : {}) });
    api<{ conversations: Row[] }>(`/clinic/inbox?${q}`).then((r) => setRows(r.conversations)).catch(fail);
  }, [f, tick, me!.branch.id]);
  // New messages arrive while the page is open.
  useEffect(() => { const h = setInterval(() => setTick((x) => x + 1), 15_000); return () => clearInterval(h); }, []);
  const today = new Date().toDateString();
  return (
    <div className="inbox">
      <section className="card inbox-list" aria-label={t('inbox')}>
        <div className="stack" style={{ gap: 8 }}>
          <div className="seg" role="radiogroup" aria-label={t('status')}>
            {(['active', 'closed'] as const).map((s) => <button key={s} role="radio" aria-checked={f.status === s} className={f.status === s ? 'on' : ''} onClick={() => setF({ ...f, status: s })}>{t(s === 'active' ? 'ib_active' : 'ib_closed')}</button>)}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <select className="input grow" aria-label={t('ib_assignee')} value={f.mine} onChange={(e) => setF({ ...f, mine: e.target.value })}>
              <option value="all">{t('ib_everyone')}</option><option value="me">{t('ib_mine')}</option><option value="unassigned">{t('ib_unassigned')}</option>
            </select>
            <select className="input grow" aria-label={t('ib_channel')} value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>
              <option value="">{t('ib_allChannels')}</option>
              {CHANNELS.map((c) => <option key={c} value={c}>{t(`chn_${c}` as Key)}</option>)}
            </select>
          </div>
          <input className="input" type="search" placeholder={t('ib_search')} aria-label={t('ib_search')} value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
          <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={f.leads} onChange={(e) => setF({ ...f, leads: e.target.checked })} />{t('ib_leads')}</label>
        </div>
        {rows && rows.length === 0 && <div className="empty"><Icon name="messages" size="lg" /><p>{t('ib_empty')}</p></div>}
        <ul className="conv-list">
          {rows?.map((r) => {
            const d = new Date(r.last_message_at);
            return (
              <li key={r.id}>
                <button className={`conv ${selected === r.id ? 'on' : ''} ${r.unread ? 'unread' : ''}`} onClick={() => onSelect(r.id)}>
                  <span className="row" style={{ gap: 6 }}>
                    <b className="grow ellipsis">{r.contact_name ?? r.contact_phone ?? '—'}</b>
                    <span className="caption muted num">{d.toDateString() === today ? fmtTime(d, locale, tz) : fmtDate(d, locale)}</span>
                  </span>
                  <span className="row" style={{ gap: 6 }}>
                    {r.last_channel && <span className="chip">{t(`chn_${r.last_channel}` as Key)}</span>}
                    {!r.patient_id && <span className="chip chip-warning">{t('ib_leadChip')}</span>}
                    {r.handler === 'bot' && <span className="chip chip-violet">{t('ib_bot')}</span>}
                    <span className="grow" />
                    {r.unread > 0 && <span className="badge num">{r.unread}</span>}
                  </span>
                  {r.last_preview && <span className="small muted ellipsis">{r.last_preview}</span>}
                  {r.assignee && <span className="caption muted">{t('ib_assignee')}: {r.assignee}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="card inbox-pane">
        {selected ? <ConversationView key={selected} id={selected} onChanged={(id) => { setTick((x) => x + 1); if (id && id !== selected) onSelect(id); }} />
          : <div className="empty"><Icon name="messages" size="lg" /><p>{t('ib_pick')}</p></div>}
      </section>
    </div>
  );
}

function ConversationView({ id, onChanged }: { id: string; onChanged: (id?: string) => void }) {
  const { t, locale, me, fail, toast, can, readOnly } = useApp();
  const [c, setC] = useState<Conv | null>(null);
  const [people, setPeople] = useState<People | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [linking, setLinking] = useState(false);
  const [dialog, setDialog] = useState<'pay' | 'book' | 'assist' | null>(null);
  const [text, setText] = useState('');
  const [tplId, setTplId] = useState<string | null>(null);
  const [note, setNote] = useState(false);
  const [channel, setChannel] = useState<Channel | ''>('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const tz = me!.branch.timezone;
  const dur = useDuration();
  const load = () => api<Conv>(`/clinic/inbox/${id}`).then((v) => { setC(v); setChannel((ch) => ch && v.reply_channels.includes(ch) ? ch : (v.last_channel && v.reply_channels.includes(v.last_channel) ? v.last_channel : v.reply_channels[0] ?? '')); }).catch(fail);
  useEffect(() => {
    load();
    api<People>('/clinic/inbox/agents').then(setPeople).catch(fail);
    api<{ templates: Template[] }>('/clinic/inbox/templates').then((r) => setTemplates(r.templates.filter((x) => x.active))).catch(fail);
    const h = setInterval(load, 15_000);
    return () => clearInterval(h);
  }, [id]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [c?.messages.length]);
  if (!c) return null;

  const patch = async (body: Record<string, unknown>) => {
    try { const v = await api<Conv>(`/clinic/inbox/${c.id}`, { method: 'PATCH', body }); setC(v); onChanged(v.id); } catch (e) { fail(e); }
  };
  async function send(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      const v = await api<Conv>(`/clinic/inbox/${c!.id}/messages`, { method: 'POST', body: note ? { body: text, note: true } : { body: text, channel: channel || undefined, template_id: tplId ?? undefined } });
      setC(v); setText(''); setTplId(null); onChanged();
    } catch (x) { fail(x); } finally { setBusy(false); }
  }
  const who = (m: Msg) => m.author_kind === 'system' ? t('ib_system') : m.author_name ?? '';
  const eventText = (m: Msg) => {
    const d = m.detail; const by = m.author_name ?? t('ib_system');
    const when = d.starts_at ? `${fmtDate(d.starts_at, locale)} ${fmtTime(d.starts_at, locale, tz)}` : '';
    if (d.kind === 'handoff') {
      if (d.from === 'bot' && !m.author_name) return t('ib_ev_handoff_bot');
      const to = d.to_agent ? people?.agents.find((a) => a.id === d.to_agent)?.name : d.team ? (() => { const r = people?.teams.find((x) => x.id === d.team); return r ? (locale === 'ar' ? r.name_ar : r.name_en) : ''; })() : t('ib_nobody');
      return fill(t('ib_ev_handoff'), { by, to: to ?? '' });
    }
    if (d.kind === 'status') return fill(t('ib_ev_status'), { by, status: t(`ib_st_${d.status}` as Key) });
    if (d.kind === 'payment_link') return fill(t('ib_ev_payment_link'), { by, amount: fmtMoney(d.amount, locale, me!.tenant.currency) });
    const key = `ib_ev_${d.kind}` as Key;
    return fill(t(key), { by, when });
  };
  const teamName = (r: { name_ar: string; name_en: string }) => (locale === 'ar' ? r.name_ar : r.name_en);
  const canAct = !readOnly;

  return (
    <div className="conv-view">
      <header className="conv-head">
        <div className="grow stack" style={{ gap: 2, minWidth: 0 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>{c.contact_name ?? c.contact_phone ?? '—'}</h2>
            {c.lead && <span className="chip chip-warning">{t('ib_leadChip')}</span>}
            {c.handler === 'bot' && <span className="chip chip-violet">{t('ib_bot')}</span>}
            {c.record_no && <span className="caption muted num">{c.record_no}</span>}
          </div>
          <span className="caption muted ltr" style={{ textAlign: 'start' }}>{c.contact_phone}{c.branch ? ` · ${c.branch}` : ''}</span>
        </div>
        {c.patient_id && <Link className="btn btn-outline btn-sm" to={`/patients/${c.patient_id}`}><Icon name="patients" size="sm" />{t('ib_openFile')}</Link>}
        {c.lead && canAct && <button className="btn btn-outline btn-sm" onClick={() => setLinking(true)}><Icon name="link" size="sm" />{t('ib_linkPatient')}</button>}
      </header>

      {c.suggestion && canAct && (
        <div className="banner info" role="status">
          <Icon name="patients" />
          <span className="grow small">{fill(t('ib_suggest'), { name: c.suggestion.name })}</span>
          <button className="btn btn-sm btn-ink" onClick={() => patch({ patient_id: c.suggestion!.id })}>{fill(t('ib_linkIt'), { name: c.suggestion.name })}</button>
        </div>
      )}

      <div className="row wrap conv-meta">
        <label className="lbl">{t('status')}
          <select className="input" disabled={!canAct} value={c.status} onChange={(e) => patch({ status: e.target.value })}>
            {(['open', 'pending', 'closed'] as const).map((s) => <option key={s} value={s}>{t(`ib_st_${s}` as Key)}</option>)}
          </select></label>
        <label className="lbl">{t('ib_assignee')}
          <select className="input" disabled={!canAct} value={c.assignee_id ?? ''} onChange={(e) => patch({ assignee_id: e.target.value || null })}>
            <option value="">{t('ib_nobody')}</option>
            {people?.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></label>
        <label className="lbl">{t('ib_team')}
          <select className="input" disabled={!canAct} value={c.team_role_id ?? ''} onChange={(e) => patch({ team_role_id: e.target.value || null })}>
            <option value="">{t('ib_noTeam')}</option>
            {people?.teams.map((r) => <option key={r.id} value={r.id}>{teamName(r)}</option>)}
          </select></label>
        {c.awaiting_since && c.status !== 'closed' && <span className="chip chip-warning" style={{ alignSelf: 'end' }}>{t('ib_waiting')} {dur(Math.round((Date.now() - new Date(c.awaiting_since).getTime()) / 1000))}</span>}
      </div>

      <div className="conv-thread" aria-live="polite">
        <ol className="thread">
          {c.messages.map((m) => m.kind === 'event' ? (
            <li key={m.id} className="ev caption muted">{eventText(m)} · {fmtTime(m.created_at, locale, tz)}</li>
          ) : (
            <li key={m.id} className={`msg ${m.kind === 'in' ? '' : m.kind === 'note' ? 'note' : m.author_kind === 'system' ? 'auto' : 'mine'}`}>
              <div className="row caption" style={{ gap: 6, flexWrap: 'wrap' }}>
                <b>{m.kind === 'in' ? (m.author_name ?? c.contact_name ?? '') : m.kind === 'note' ? `${who(m)} · ${t('ib_note')}` : m.author_kind === 'bot' ? t('ib_botName') : m.author_kind === 'system' ? t('ib_auto') : who(m)}</b>
                <span className="chip">{t(`chn_${m.channel}` as Key)}</span>
                <span className="muted num">{fmtDate(m.created_at, locale)} {fmtTime(m.created_at, locale, tz)}</span>
                {m.response_seconds != null && <span className="muted">· {fill(t('ib_waited'), { t: dur(m.response_seconds) })}</span>}
              </div>
              <p style={{ margin: '4px 0 0', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{m.body}</p>
            </li>
          ))}
        </ol>
        <div ref={end} />
      </div>

      {canAct && (
        <form className="composer stack" onSubmit={send}>
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="seg" role="radiogroup" aria-label={t('ib_note')}>
              <button type="button" role="radio" aria-checked={!note} className={!note ? 'on' : ''} onClick={() => setNote(false)}>{t('ib_send')}</button>
              <button type="button" role="radio" aria-checked={note} className={note ? 'on' : ''} onClick={() => setNote(true)}>{t('ib_note')}</button>
            </div>
            {!note && (
              <label className="row small" style={{ gap: 6, whiteSpace: 'nowrap' }}>{t('ib_replyOn')}
                <select className="input" value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
                  {c.reply_channels.map((x) => <option key={x} value={x}>{t(`chn_${x}` as Key)}</option>)}
                </select></label>
            )}
            {!note && templates.length > 0 && (
              <select className="input" aria-label={t('ib_pickTemplate')} value="" onChange={(e) => { const x = templates.find((y) => y.id === e.target.value); if (x) { setText(fillTemplate(x.body, c, me!.tenant.name)); setTplId(x.id); } }}>
                <option value="">{t('ib_pickTemplate')}</option>
                {templates.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
              </select>
            )}
            <span className="grow" />
            <button type="button" className="btn btn-outline btn-sm" onClick={() => setDialog('assist')}><Icon name="ai-spark" size="sm" />{t('ib_assist')}</button>
            {can('OPS-SCHED') && <button type="button" className="btn btn-outline btn-sm" disabled={!c.patient_id} title={c.patient_id ? undefined : t('ib_needsPatient')} onClick={() => setDialog('book')}><Icon name="appointments" size="sm" />{t('ib_book')}</button>}
            {can('RCM-BILL') && <button type="button" className="btn btn-outline btn-sm" disabled={!c.patient_id} title={c.patient_id ? undefined : t('ib_needsPatient')} onClick={() => setDialog('pay')}><Icon name="payments" size="sm" />{t('ib_payLink')}</button>}
          </div>
          <textarea className={`input ${note ? 'note' : ''}`} rows={3} placeholder={t(note ? 'ib_writeNote' : 'ib_write')} value={text} onChange={(e) => { setText(e.target.value); if (!e.target.value) setTplId(null); }} />
          <div className="row end"><button className="btn btn-ink" disabled={busy || !text.trim() || (!note && !channel)}>{t(note ? 'save' : 'ib_send')}</button></div>
        </form>
      )}

      {c.patient_id && can('OPS-SCHED') && <Visits patientId={c.patient_id} convId={c.id} onChange={load} />}

      {linking && (
        <Dialog title={t('ib_linkPatient')} onClose={() => setLinking(false)}>
          <PatientPicker value={null} onPick={(p: PatientLite | null) => { if (p) { setLinking(false); patch({ patient_id: p.id }); } }} />
        </Dialog>
      )}
      {dialog === 'assist' && <AssistDialog id={c.id} onClose={() => setDialog(null)} onUse={(s) => { setNote(false); setText(s.text); setTplId(s.template_id); setDialog(null); }} />}
      {dialog === 'pay' && <PayDialog c={c} channel={channel || undefined} onClose={() => setDialog(null)} onSent={(v) => { setC(v); setDialog(null); toast(t('saved')); onChanged(); }} />}
      {dialog === 'book' && c.patient_id && <BookFromChat c={c} onClose={() => setDialog(null)} onDone={() => { setDialog(null); load(); }} />}
    </div>
  );
}

function fillTemplate(body: string, c: Conv, clinic: string) {
  const first = (c.contact_name ?? '').split(' ')[0];
  return body.replaceAll('{name}', first).replaceAll('{clinic}', clinic).replaceAll('{booking_link}', '').replace(/\s+([،,.!])/g, '$1').trim();
}

function AssistDialog({ id, onClose, onUse }: { id: string; onClose: () => void; onUse: (s: { template_id: string; text: string }) => void }) {
  const { t, locale, fail } = useApp();
  const [r, setR] = useState<{ summary: string; suggestions: { template_id: string; title: string; text: string }[] } | null>(null);
  useEffect(() => { api<typeof r>(`/clinic/inbox/${id}/assist`, { method: 'POST', body: { locale } }).then(setR).catch((e) => { fail(e); onClose(); }); }, [id]);
  return (
    <Dialog title={t('ib_assistTitle')} onClose={onClose}>
      {!r ? <p className="muted">…</p> : (
        <div className="stack">
          <p style={{ margin: 0 }}>{r.summary}</p>
          <h3 style={{ margin: 0, fontSize: 15 }}>{t('ib_templates')}</h3>
          <p className="caption muted" style={{ margin: 0 }}>{t('ib_assistHint')}</p>
          {r.suggestions.length === 0 ? <p className="muted small">{t('ib_noSuggestion')}</p> : (
            <ul className="rows" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {r.suggestions.map((s) => (
                <li key={s.template_id} style={{ alignItems: 'flex-start' }}>
                  <div className="grow stack" style={{ gap: 2 }}><b className="small">{s.title}</b><span className="small muted" style={{ whiteSpace: 'pre-line' }}>{s.text}</span></div>
                  <button className="btn btn-sm btn-outline" onClick={() => onUse(s)}>{t('ib_use')}</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Dialog>
  );
}

function PayDialog({ c, channel, onClose, onSent }: { c: Conv; channel?: Channel; onClose: () => void; onSent: (v: Conv) => void }) {
  const { t, fail } = useApp();
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={t('ib_payLink')} onClose={onClose}>
      <form className="form two" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { onSent(await api<Conv>(`/clinic/inbox/${c.id}/payment-link`, { method: 'POST', body: { amount: Number(amount), note: note || undefined, channel } })); } catch (x) { fail(x); } finally { setBusy(false); }
      }}>
        <label className="lbl">{t('ib_payAmount')}<input className="input num" type="number" min={1} step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="lbl">{t('ib_payNote')} <span className="muted caption">{t('optional')}</span><input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="acts" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink" disabled={busy || !amount}>{t('ib_paySend')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function BookFromChat({ c, onClose, onDone }: { c: Conv; onClose: () => void; onDone: () => void }) {
  const { me, fail } = useApp();
  const [dentists, setDentists] = useState<Dentist[] | null>(null);
  const [chairs, setChairs] = useState<number[]>([1]);
  useEffect(() => {
    api<Dentist[]>('/clinic/schedule/dentists').then(setDentists).catch(fail);
    api<{ chairs: number } | number[]>('/clinic/schedule/chairs').then((r) => setChairs(Array.isArray(r) ? r : Array.from({ length: r.chairs }, (_, i) => i + 1))).catch(() => undefined);
  }, []);
  if (!dentists) return null;
  const [first, ...rest] = (c.contact_name ?? '').split(' ');
  const patient: PatientLite = { id: c.patient_id!, record_no: c.record_no ?? '', first_name: first, last_name: rest.join(' '), mobile: c.contact_phone };
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: me!.branch.timezone }).format(new Date());
  return <BookDialog init={{ patient }} day={day} dentists={dentists} chairs={chairs} onClose={onClose} onSaved={async (a) => {
    try { await api(`/clinic/inbox/${c.id}/events`, { method: 'POST', body: { kind: 'appointment_booked', appointment_id: a.id } }); } catch (e) { fail(e); }
    onDone();
  }} />;
}

interface Appt { id: string; starts_at: string; ends_at: string; status: string; dentist_name: string; procedure_ar: string | null; procedure_en: string | null }

function Visits({ patientId, convId, onChange }: { patientId: string; convId: string; onChange: () => void }) {
  const { t, locale, me, fail, toast, pick } = useApp();
  const [list, setList] = useState<Appt[] | null>(null);
  const [moving, setMoving] = useState<Appt | null>(null);
  const tz = me!.branch.timezone;
  const load = () => {
    const from = new Date(); const to = new Date(Date.now() + 60 * 86_400_000);
    api<Appt[]>(`/clinic/schedule/appointments?from=${from.toISOString()}&to=${to.toISOString()}&patient_id=${patientId}`)
      .then((r) => setList(r.filter((a) => ['booked', 'confirmed'].includes(a.status)))).catch(fail);
  };
  useEffect(load, [patientId, me!.branch.id]);
  const log = (kind: string, id: string) => api(`/clinic/inbox/${convId}/events`, { method: 'POST', body: { kind, appointment_id: id } }).then(onChange);
  if (!list) return null;
  return (
    <section className="stack conv-visits">
      <h3 style={{ margin: 0, fontSize: 14 }}>{t('ib_visits')}</h3>
      {list.length === 0 ? <p className="caption muted" style={{ margin: 0 }}>{t('ib_noVisits')}</p> : (
        <ul className="rows" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {list.map((a) => (
            <li key={a.id}>
              <div className="grow small"><b className="num">{fmtDate(a.starts_at, locale)} {fmtTime(a.starts_at, locale, tz)}</b> · {a.dentist_name}{a.procedure_en ? ` · ${pick({ name_ar: a.procedure_ar ?? '', name_en: a.procedure_en })}` : ''}</div>
              <button className="btn btn-sm btn-outline" onClick={() => setMoving(a)}>{t('ib_move')}</button>
              <button className="btn btn-sm btn-outline danger-t" onClick={async () => {
                try { await api(`/clinic/schedule/appointments/${a.id}/status`, { method: 'POST', body: { status: 'cancelled', reason: 'Asked in the inbox' } }); await log('appointment_cancelled', a.id); toast(t('saved')); load(); } catch (e) { fail(e); }
              }}>{t('ib_cancelVisit')}</button>
            </li>
          ))}
        </ul>
      )}
      {moving && <MoveDialog a={moving} onClose={() => setMoving(null)} onMoved={async () => { await log('appointment_moved', moving.id); setMoving(null); toast(t('saved')); load(); }} />}
    </section>
  );
}

function MoveDialog({ a, onClose, onMoved }: { a: Appt; onClose: () => void; onMoved: () => void }) {
  const { t, me, fail } = useApp();
  const tz = me!.branch.timezone;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(a.starts_at)).split(', ');
  const [date, setDate] = useState(parts[0]);
  const [time, setTime] = useState(parts[1]);
  return (
    <Dialog title={t('ib_move')} onClose={onClose}>
      <form className="form two" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(`/clinic/schedule/appointments/${a.id}`, { method: 'PATCH', body: { starts_at: zonedToUtc(date, time, tz).toISOString() } }); onMoved(); } catch (x) { fail(x); }
      }}>
        <label className="lbl">{t('date')}<input className="input" type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="lbl">{t('time')}<input className="input" type="time" step={300} required value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <div className="acts" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── Owner: channels and saved replies

interface ChannelRow { id: string; channel: string; external_id: string; label: string; bot_enabled: boolean; active: boolean; has_token: boolean }

function InboxSettings() {
  const { t, fail, toast } = useApp();
  const [ch, setCh] = useState<{ channels: ChannelRow[]; webchat_link: string; webhook: string } | null>(null);
  const [tpls, setTpls] = useState<Template[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Partial<Template> | null>(null);
  const load = () => {
    api<typeof ch>('/clinic/inbox/channels').then(setCh).catch(fail);
    api<{ templates: Template[] }>('/clinic/inbox/templates').then((r) => setTpls(r.templates)).catch(fail);
  };
  useEffect(load, []);
  const upd = async (id: string, body: Record<string, unknown>) => { try { await api(`/clinic/inbox/channels/${id}`, { method: 'PATCH', body }); toast(t('saved')); load(); } catch (e) { fail(e); } };
  if (!ch || !tpls) return null;
  const webchat = ch.channels.find((x) => x.channel === 'webchat');
  return (
    <div className="grid">
      <section className="card c12 stack">
        <div className="row"><div className="grow"><h2 style={{ margin: 0, fontSize: 18 }}>{t('ib_channels')}</h2><p className="caption muted" style={{ margin: 0 }}>{t('ib_channelsLead')}</p></div>
          <button className="btn btn-ink btn-sm" onClick={() => setAdding(true)}><Icon name="plus" size="sm" />{t('ib_connect')}</button></div>
        <table className="tbl">
          <thead><tr><th>{t('ib_channel')}</th><th>{t('ib_label')}</th><th>{t('ib_externalId')}</th><th>{t('ib_botOn')}</th><th>{t('status')}</th></tr></thead>
          <tbody>
            {ch.channels.map((x) => (
              <tr key={x.id}>
                <td><span className="row" style={{ gap: 6 }}><Icon name={CH_ICON[x.channel] ?? 'messages'} size="sm" />{t(`chn_${x.channel}` as Key)}</span></td>
                <td>{x.label}{x.has_token && <span className="caption muted"> · {t('ib_tokenSet')}</span>}</td>
                <td className="ltr num small">{x.external_id}</td>
                <td>{(x.channel === 'webchat' || x.channel === 'messenger' || x.channel === 'instagram') ? <input type="checkbox" aria-label={t('ib_botOn')} checked={x.bot_enabled} onChange={(e) => upd(x.id, { bot_enabled: e.target.checked })} /> : '—'}</td>
                <td><label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={x.active} onChange={(e) => upd(x.id, { active: e.target.checked })} />{x.active ? t('active') : t('ib_inactive')}</label></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="caption muted" style={{ margin: 0 }}>{t('ib_botHint')}</p>
        <div className="row wrap small" style={{ gap: 16 }}>
          {webchat && <span>{t('ib_webchatLink')}: <a className="ltr" href={ch.webchat_link} target="_blank" rel="noreferrer">{ch.webchat_link}</a></span>}
          <span>{t('ib_webhook')}: <code className="ltr">{ch.webhook}</code></span>
        </div>
      </section>
      <section className="card c12 stack">
        <div className="row"><div className="grow"><h2 style={{ margin: 0, fontSize: 18 }}>{t('ib_templates')}</h2><p className="caption muted" style={{ margin: 0 }}>{t('ib_tplLead')}</p></div>
          <button className="btn btn-ink btn-sm" onClick={() => setEditing({ locale: 'ar', use_for_bot: false, active: true })}><Icon name="plus" size="sm" />{t('ib_tplNew')}</button></div>
        <ul className="rows" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {tpls.map((x) => (
            <li key={x.id} style={{ alignItems: 'flex-start', opacity: x.active ? 1 : 0.6 }}>
              <div className="grow stack" style={{ gap: 2 }}>
                <span className="row" style={{ gap: 6 }}><b className="small">{x.title}</b>{x.use_for_bot && <span className="chip chip-violet">{t('ib_forBot')}</span>}{!x.active && <span className="chip">{t('ib_inactive')}</span>}<span className="caption muted">{x.locale.toUpperCase()}</span></span>
                <span className="small muted" style={{ whiteSpace: 'pre-line' }}>{x.body}</span>
              </div>
              <button className="btn btn-sm btn-outline" onClick={() => setEditing(x)}>{t('edit')}</button>
            </li>
          ))}
        </ul>
      </section>
      {adding && <ConnectDialog hasWebchat={!!webchat} onClose={() => setAdding(false)} onDone={() => { setAdding(false); load(); }} />}
      {editing && <TemplateDialog init={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function ConnectDialog({ hasWebchat, onClose, onDone }: { hasWebchat: boolean; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [f, setF] = useState({ channel: hasWebchat ? 'whatsapp' : 'webchat', external_id: '', label: '', access_token: '', bot_enabled: false });
  const meta = f.channel === 'messenger' || f.channel === 'instagram';
  return (
    <Dialog title={t('ib_connect')} onClose={onClose}>
      <form className="form two" onSubmit={async (e) => {
        e.preventDefault();
        try {
          await api('/clinic/inbox/channels', { method: 'POST', body: { channel: f.channel, label: f.label, bot_enabled: f.bot_enabled, ...(f.channel !== 'webchat' ? { external_id: f.external_id } : {}), ...(meta && f.access_token ? { access_token: f.access_token } : {}) } });
          toast(t('saved')); onDone();
        } catch (x) { fail(x); }
      }}>
        <label className="lbl">{t('ib_channel')}
          <select className="input" value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>
            {(['webchat', 'whatsapp', 'sms', 'messenger', 'instagram'] as const).filter((c) => c !== 'webchat' || !hasWebchat).map((c) => <option key={c} value={c}>{t(`chn_${c}` as Key)}</option>)}
          </select></label>
        <label className="lbl">{t('ib_label')}<input className="input" required minLength={2} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></label>
        {f.channel !== 'webchat' && <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('ib_externalId')}<input className="input ltr" required value={f.external_id} onChange={(e) => setF({ ...f, external_id: e.target.value })} /><span className="caption muted">{t('ib_externalHint')}</span></label>}
        {meta && <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('ib_token')}<input className="input ltr" type="password" autoComplete="off" value={f.access_token} onChange={(e) => setF({ ...f, access_token: e.target.value })} /><span className="caption muted">{t('ib_tokenHint')}</span></label>}
        {(f.channel === 'webchat' || meta) && <label className="row small" style={{ gridColumn: '1 / -1', gap: 6 }}><input type="checkbox" checked={f.bot_enabled} onChange={(e) => setF({ ...f, bot_enabled: e.target.checked })} />{t('ib_botOn')}</label>}
        <div className="acts" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('ib_connect')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function TemplateDialog({ init, onClose, onDone }: { init: Partial<Template>; onClose: () => void; onDone: () => void }) {
  const { t, fail, toast } = useApp();
  const [f, setF] = useState({ title: init.title ?? '', body: init.body ?? '', locale: init.locale ?? 'ar', use_for_bot: init.use_for_bot ?? false, active: init.active ?? true });
  return (
    <Dialog title={init.id ? init.title! : t('ib_tplNew')} onClose={onClose}>
      <form className="form two" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(init.id ? `/clinic/inbox/templates/${init.id}` : '/clinic/inbox/templates', { method: init.id ? 'PUT' : 'POST', body: f }); toast(t('saved')); onDone(); } catch (x) { fail(x); }
      }}>
        <label className="lbl">{t('ib_tplTitle')}<input className="input" required minLength={2} maxLength={80} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
        <label className="lbl">{t('language')}
          <select className="input" value={f.locale} onChange={(e) => setF({ ...f, locale: e.target.value })}><option value="ar">العربية</option><option value="en">English</option></select></label>
        <label className="lbl" style={{ gridColumn: '1 / -1' }}>{t('ib_tplBody')}<textarea className="input" rows={4} required minLength={2} maxLength={1000} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></label>
        <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={f.use_for_bot} onChange={(e) => setF({ ...f, use_for_bot: e.target.checked })} />{t('ib_forBot')}</label>
        <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('active')}</label>
        <div className="acts" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// ───────────────────────────── Owner: response and resolution times (FR-OMN-07)

interface StatRow { agent_id?: string | null; agent?: string | null; channel?: string; replies?: number; avg_response_seconds?: number; median_response_seconds?: number; resolved?: number; avg_resolution_seconds?: number }

function InboxStats() {
  const { t, fail } = useApp();
  const dur = useDuration();
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const [range, setRange] = useState({ from: ymd(new Date(Date.now() - 29 * 86_400_000)), to: ymd(new Date()) });
  const [s, setS] = useState<{ agents: StatRow[]; channels: StatRow[] } | null>(null);
  useEffect(() => { api<typeof s>(`/clinic/inbox/stats?from=${range.from}&to=${range.to}`).then(setS).catch(fail); }, [range]);
  const table = (rows: StatRow[], key: 'agent' | 'channel') => (
    <table className="tbl">
      <thead><tr><th>{t(key === 'agent' ? 'ib_agent' : 'ib_channel')}</th><th>{t('ib_replies')}</th><th>{t('ib_avgResponse')}</th><th>{t('ib_medianResponse')}</th><th>{t('ib_resolved')}</th><th>{t('ib_avgResolution')}</th></tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td>{key === 'agent' ? (r.agent ?? t('ib_nobody')) : t(`chn_${r.channel}` as Key)}</td>
            <td className="num">{r.replies ?? 0}</td><td className="num">{dur(r.avg_response_seconds)}</td><td className="num">{dur(r.median_response_seconds)}</td>
            <td className="num">{r.resolved ?? 0}</td><td className="num">{dur(r.avg_resolution_seconds)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <div className="grid">
      <div className="card c12 row wrap" style={{ gap: 12 }}>
        <label className="lbl">{t('from')}<input className="input" type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></label>
        <label className="lbl">{t('to')}<input className="input" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
      </div>
      {s && (s.agents.length === 0 && s.channels.length === 0 ? <div className="card c12 empty"><Icon name="reports" size="lg" /><p>{t('ib_noStats')}</p></div> : <>
        <section className="card c12 stack"><h2 style={{ margin: 0, fontSize: 16 }}>{t('ib_agent')}</h2>{table(s.agents, 'agent')}</section>
        <section className="card c12 stack"><h2 style={{ margin: 0, fontSize: 16 }}>{t('ib_channel')}</h2>{table(s.channels, 'channel')}</section>
      </>)}
    </div>
  );
}
