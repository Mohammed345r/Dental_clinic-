/**
 * Ambient coaching (LOY-COACH, FRD 16.2): my own feedback; for the owner, each person's; for managers,
 * branch trends only (hidden until two people were reviewed in the branch).
 */
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { PageTop } from '../Shell';
import { Icon } from '../icons';

const THEMES = ['options_offered', 'cost_discussed', 'benefits_explained', 'risks_explained', 'visual_aids', 'next_steps', 'questions_invited'] as const;
type Theme = typeof THEMES[number];
interface Review {
  id: string; session_id: string; subject: string; branch: string; visit_at: string; status: 'done' | 'failed'; score: number | null; summary: string;
  strengths: string[]; improvements: string[]; unanswered: string[]; themes: Record<Theme, boolean>; read_at: string | null; outcome: 'accepted' | 'declined' | 'pending' | 'none';
}
interface Side { visits: number; avg_score: number | null; themes: Record<Theme, number | null> }
interface Mine { reviews: Review[]; totals: { visits: number; avg_score: number | null; acceptance: number | null }; compare: { accepted: Side; declined: Side } }
interface Person { subject_id: string; subject: string; visits: number; avg_score: number; acceptance: number | null }
interface Trend { branch_id: string; branch: string; hidden: boolean; people: number; visits?: number; avg_score?: number; acceptance?: number | null; common_questions?: { text: string; count: number }[]; compare?: Mine['compare'] }

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const OUTCOME_TONE: Record<string, string> = { accepted: 'chip-mint', declined: 'chip-danger', pending: 'chip-blue', none: '' };

export function CoachingPage() {
  const { t, me } = useApp();
  const owner = me!.user.is_owner;
  const [params, setParams] = useSearchParams();
  const view = (params.get('view') ?? 'mine') as 'mine' | 'team' | 'trends';
  const [range, setRange] = useState({ from: ymd(new Date(Date.now() - 89 * 86_400_000)), to: ymd(new Date()) });
  const tabs = ['mine', ...(owner ? ['team'] : []), 'trends'] as const;
  return (
    <>
      <PageTop title={t('coaching')} sub={t('co_lead')} />
      <div className="row wrap" style={{ marginBottom: 'var(--space-4)', gap: 12, alignItems: 'end' }}>
        <div className="tabs grow" role="tablist" style={{ marginBottom: 0 }}>
          {tabs.map((k) => <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => setParams(k === 'mine' ? {} : { view: k }, { replace: true })}>{t(`co_${k}` as Key)}</button>)}
        </div>
        <label className="lbl">{t('from')}<input className="input" type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></label>
        <label className="lbl">{t('to')}<input className="input" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
      </div>
      {view === 'mine' && <Reviews url={`/clinic/coaching/mine?from=${range.from}&to=${range.to}`} own />}
      {view === 'team' && owner && <Team range={range} />}
      {view === 'trends' && <Trends range={range} />}
    </>
  );
}

function Reviews({ url, own }: { url: string; own?: boolean }) {
  const { t, fail } = useApp();
  const [d, setD] = useState<Mine | null>(null);
  const load = () => api<Mine>(url).then(setD).catch(fail);
  useEffect(() => { load(); }, [url]);
  if (!d) return null;
  return (
    <div className="grid">
      <Tiles totals={d.totals} />
      <Compare c={d.compare} />
      {d.reviews.length === 0 ? <div className="card c12 empty"><Icon name="ai-spark" size="lg" /><p>{t('co_noReviews')}</p></div>
        : d.reviews.map((r) => <ReviewCard key={r.id} r={r} own={own} onRead={load} />)}
    </div>
  );
}

function Tiles({ totals }: { totals: Mine['totals'] }) {
  const { t } = useApp();
  return (
    <>
      <div className="card c4 stack"><span className="caption muted">{t('co_visits')}</span><div className="fig num">{totals.visits}</div></div>
      <div className="card c4 stack"><span className="caption muted">{t('co_score')}</span><div className="fig num">{totals.avg_score ?? '—'}<span className="muted" style={{ fontSize: 18 }}> / 5</span></div></div>
      <div className="card c4 stack"><span className="caption muted">{t('co_acceptance')}</span><div className="fig num">{totals.acceptance == null ? '—' : `${totals.acceptance}%`}</div></div>
    </>
  );
}

/** FR-CCH-02: how often each point was covered when the plan was accepted versus declined. */
function Compare({ c }: { c: Mine['compare'] }) {
  const { t } = useApp();
  if (!c.accepted.visits && !c.declined.visits) return null;
  return (
    <section className="card c12 stack">
      <h2 style={{ margin: 0, fontSize: 16 }}>{t('co_compare')}</h2>
      <table className="tbl">
        <thead><tr><th />
          <th><span className="chip chip-mint">{t('co_accepted')}</span> <span className="caption muted num">{c.accepted.visits}</span></th>
          <th><span className="chip chip-danger">{t('co_declined')}</span> <span className="caption muted num">{c.declined.visits}</span></th></tr></thead>
        <tbody>
          {THEMES.map((k) => (
            <tr key={k}>
              <td>{t(`co_th_${k}` as Key)}</td>
              {([c.accepted, c.declined] as const).map((s, i) => (
                <td key={i} style={{ minWidth: 160 }}>{s.themes[k] == null ? '—' : (
                  <span className="row" style={{ gap: 8 }}><span className="meter grow" style={{ maxWidth: 120 }}><i style={{ width: `${s.themes[k]}%` }} /></span><span className="num small">{s.themes[k]}%</span></span>
                )}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ReviewCard({ r, own, onRead }: { r: Review; own?: boolean; onRead: () => void }) {
  const { t, locale, fail } = useApp();
  if (r.status === 'failed') return <div className="card c12 row"><Icon name="ai-spark" /><span className="grow small muted">{fmtDate(r.visit_at, locale)} · {t('co_failed')}</span></div>;
  return (
    <article className="card c12 stack coach-card">
      <header className="row wrap" style={{ gap: 8 }}>
        <b className="num">{fmtDate(r.visit_at, locale)}</b>
        <span className="caption muted">{r.branch}</span>
        <span className={`chip ${OUTCOME_TONE[r.outcome]}`}>{t(`co_${r.outcome}` as Key)}</span>
        {own && !r.read_at && <span className="chip chip-blue">{t('co_new')}</span>}
        <span className="grow" />
        <span className="score" aria-label={`${t('co_score')} ${r.score}/5`}>{[1, 2, 3, 4, 5].map((n) => <i key={n} className={n <= (r.score ?? 0) ? 'on' : ''} />)}</span>
      </header>
      <p style={{ margin: 0 }}>{r.summary}</p>
      <div className="row wrap" style={{ gap: 6 }}>
        {THEMES.map((k) => <span key={k} className={`chip ${r.themes[k] ? 'chip-mint' : ''}`}>{r.themes[k] ? '✓ ' : ''}{t(`co_th_${k}` as Key)}</span>)}
      </div>
      <div className="coach-cols">
        {r.strengths.length > 0 && <div><h3>{t('co_strengths')}</h3><ul>{r.strengths.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
        {r.improvements.length > 0 && <div><h3>{t('co_improve')}</h3><ul>{r.improvements.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
        {r.unanswered.length > 0 && <div><h3>{t('co_unanswered')}</h3><ul>{r.unanswered.map((x, i) => <li key={i}>“{x}”</li>)}</ul></div>}
      </div>
      {own && !r.read_at && <div className="row end"><button className="btn btn-sm btn-outline" onClick={() => api(`/clinic/coaching/reviews/${r.id}/read`, { method: 'POST', body: {} }).then(onRead).catch(fail)}>{t('co_markRead')}</button></div>}
    </article>
  );
}

function Team({ range }: { range: { from: string; to: string } }) {
  const { t, fail, toast } = useApp();
  const [people, setPeople] = useState<Person[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => api<{ people: Person[] }>(`/clinic/coaching/people?from=${range.from}&to=${range.to}`).then((r) => setPeople(r.people)).catch(fail);
  useEffect(() => { load(); }, [range]);
  if (!people) return null;
  return (
    <div className="grid">
      <section className="card c12 stack">
        <div className="row"><span className="grow" />
          <button className="btn btn-sm btn-outline" onClick={async () => { try { const r = await api<{ reviewed: number }>('/clinic/coaching/run', { method: 'POST', body: {} }); toast(t('co_ran').replace('{n}', String(r.reviewed))); load(); } catch (e) { fail(e); } }}><Icon name="ai-spark" size="sm" />{t('co_run')}</button>
        </div>
        {people.length === 0 ? <div className="empty"><p>{t('co_noReviews')}</p></div> : (
          <table className="tbl">
            <thead><tr><th>{t('co_person')}</th><th>{t('co_visits')}</th><th>{t('co_score')}</th><th>{t('co_acceptance')}</th><th /></tr></thead>
            <tbody>{people.map((p) => (
              <tr key={p.subject_id}>
                <td>{p.subject}</td><td className="num">{p.visits}</td><td className="num">{p.avg_score} / 5</td><td className="num">{p.acceptance == null ? '—' : `${p.acceptance}%`}</td>
                <td><button className="btn btn-sm btn-outline" aria-expanded={open === p.subject_id} onClick={() => setOpen(open === p.subject_id ? null : p.subject_id)}>{t('view')}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      {open && <div className="c12"><Reviews url={`/clinic/coaching/people/${open}?from=${range.from}&to=${range.to}`} /></div>}
    </div>
  );
}

function Trends({ range }: { range: { from: string; to: string } }) {
  const { t, fail } = useApp();
  const [d, setD] = useState<{ branches: Trend[] } | null>(null);
  useEffect(() => { api<{ branches: Trend[] }>(`/clinic/coaching/trends?from=${range.from}&to=${range.to}`).then(setD).catch(fail); }, [range]);
  if (!d) return null;
  if (!d.branches.length) return <div className="card empty"><Icon name="reports" size="lg" /><p>{t('co_noReviews')}</p></div>;
  return (
    <div className="grid">
      {d.branches.map((b) => b.hidden ? (
        <section key={b.branch_id} className="card c12 row"><Icon name="lock" /><div className="grow"><b>{b.branch}</b><p className="caption muted" style={{ margin: 0 }}>{t('co_hidden')}</p></div></section>
      ) : (
        <section key={b.branch_id} className="card c12 stack">
          <h2 style={{ margin: 0, fontSize: 16 }}>{b.branch}</h2>
          <div className="grid">
            <Tiles totals={{ visits: b.visits ?? 0, avg_score: b.avg_score ?? null, acceptance: b.acceptance ?? null }} />
            {b.common_questions && b.common_questions.length > 0 && (
              <div className="card c12 stack" style={{ boxShadow: 'none', border: '1px solid var(--line)' }}>
                <h3 style={{ margin: 0, fontSize: 14 }}>{t('co_questions')}</h3>
                <ul className="rows" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {b.common_questions.map((q) => <li key={q.text}><span className="grow">“{q.text}”</span><span className="chip num">{q.count}</span></li>)}
                </ul>
              </div>
            )}
            {b.compare && <Compare c={b.compare} />}
          </div>
        </section>
      ))}
    </div>
  );
}
