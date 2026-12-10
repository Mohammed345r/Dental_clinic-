/**
 * Perio chart (FRD 5.2): six sites per tooth (FR-PER-01), entry by voice or keyboard with every value shown
 * for confirmation (FR-PER-02), sites 2 mm worse than the last exam highlighted (FR-PER-03).
 */
import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { Dialog } from '../../Shell';
import { Icon } from '../../icons';
import { useSpeech } from '../../speech';
import type { Patient } from '../PatientFile';

type Site = 'MB' | 'B' | 'DB' | 'ML' | 'L' | 'DL';
type Side = 'B' | 'L';
interface SiteV { pd?: number; rec?: number; bop?: boolean; sup?: boolean; plaque?: boolean }
interface ToothV { missing?: boolean; mobility?: number; furcation?: number; sites: Partial<Record<Site, SiteV>> }
type Data = Record<string, ToothV>;
interface Summary { teeth: number; missing: number; sites: number; mean_pd: number | null; bop_pct: number; plaque_pct: number; sites_pd4: number; sites_pd6: number; max_cal: number }
interface Worse { tooth: string; site: Site; before: number; after: number; measure: 'pd' | 'cal' }
interface Exam { id: string; status: 'draft' | 'final'; data: Data; summary: Summary; created_at: string; finalized_at: string | null; examiner: string; previous: { id: string; finalized_at: string } | null; worsened: Worse[] }
interface Row { id: string; status: 'draft' | 'final'; created_at: string; finalized_at: string | null; examiner: string; summary: Summary }
interface Change { tooth: string; site?: Site; field: keyof SiteV | 'mobility' | 'furcation' | 'missing'; value: number | boolean }
interface Heard { text: string; changes: Change[]; unknown: string[]; tooth?: string; side?: Side }

const UPPER = ['18', '17', '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26', '27', '28'];
const LOWER = ['48', '47', '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36', '37', '38'];
/** Same order as the API: the way the examiner walks the arch. */
function sitesFor(tooth: string, side: Side): Site[] {
  const right = tooth[0] === '1' || tooth[0] === '4';
  if (side === 'B') return right ? ['DB', 'B', 'MB'] : ['MB', 'B', 'DB'];
  return right ? ['DL', 'L', 'ML'] : ['ML', 'L', 'DL'];
}
function apply(data: Data, changes: Change[]): Data {
  const next: Data = structuredClone(data);
  for (const c of changes) {
    const t = (next[c.tooth] ??= { sites: {} });
    if (c.site) (t.sites[c.site] ??= {} as SiteV)[c.field as keyof SiteV] = c.value as never;
    else (t as unknown as Record<string, unknown>)[c.field] = c.value;
  }
  return next;
}

export function PerioTab({ patient }: { patient: Patient }) {
  const { t, fail, toast, readOnly, locale } = useApp();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [exam, setExam] = useState<Exam | null>(null);
  const [data, setData] = useState<Data>({});
  const [save, setSave] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [phrase, setPhrase] = useState('');
  const [heard, setHeard] = useState<Heard | null>(null);
  const [auto, setAuto] = useState(() => localStorage.getItem('holool.perio.auto') === '1');
  const [cursor, setCursor] = useState<{ tooth?: string; side?: Side }>({});
  const [flash, setFlash] = useState<string[]>([]);
  const [askFinal, setAskFinal] = useState(false);
  const dirty = useRef(false);
  const editable = !!exam && exam.status === 'draft' && !readOnly;

  async function loadList(openId?: string) {
    const list = await api<Row[]>(`/clinic/patients/${patient.id}/perio`);
    setRows(list);
    const pick = openId ?? list.find((r) => r.status === 'draft')?.id ?? list[0]?.id;
    if (pick) await open(pick); else { setExam(null); setData({}); }
  }
  async function open(id: string) {
    const e = await api<Exam>(`/clinic/perio/${id}`);
    setExam(e); setData(e.data); dirty.current = false; setSave('idle'); setHeard(null);
  }
  useEffect(() => { loadList().catch(fail); }, [patient.id]);

  // Save the chart a moment after the last change.
  useEffect(() => {
    if (!dirty.current || !exam || exam.status !== 'draft') return;
    setSave('saving');
    const h = setTimeout(async () => {
      try {
        const e = await api<Exam>(`/clinic/perio/${exam.id}`, { method: 'PATCH', body: { data } });
        dirty.current = false; setExam(e); setSave('saved');
      } catch (x) { fail(x); setSave('idle'); }
    }, 700);
    return () => clearTimeout(h);
  }, [data]);

  function change(changes: Change[]) {
    if (!editable || !changes.length) return;
    dirty.current = true;
    setData((d) => apply(d, changes));
    const keys = changes.map((c) => `${c.tooth}:${c.site ?? ''}:${c.field}`);
    setFlash(keys); setTimeout(() => setFlash((f) => (f === keys ? [] : f)), 1600);
  }

  async function hear(text: string) {
    if (!text.trim() || !editable) return;
    try {
      const r = await api<Omit<Heard, 'text'>>('/clinic/perio/parse', { method: 'POST', body: { text, ...cursor } });
      const h = { ...r, text };
      if (auto && h.changes.length && !h.unknown.length) { change(h.changes); setCursor({ tooth: h.tooth, side: h.side }); setHeard({ ...h, changes: [] }); }
      else setHeard(h);
    } catch (x) { fail(x); }
  }
  function confirm() {
    if (!heard) return;
    change(heard.changes); setCursor({ tooth: heard.tooth, side: heard.side }); setHeard(null); setPhrase('');
  }
  const speech = useSpeech(locale === 'ar' ? 'ar-EG' : 'en-US', (text) => { hear(text); });

  async function start() {
    try { const e = await api<Exam>(`/clinic/patients/${patient.id}/perio`, { method: 'POST', body: {} }); await loadList(e.id); } catch (x) { fail(x); }
  }
  async function finalize() {
    if (!exam) return;
    try {
      if (dirty.current) await api(`/clinic/perio/${exam.id}`, { method: 'PATCH', body: { data } });
      await api(`/clinic/perio/${exam.id}/finalize`, { method: 'POST', body: {} });
      speech.stop(); setAskFinal(false); toast(t('perio_finalized')); await loadList(exam.id);
    } catch (x) { fail(x); }
  }
  async function discard() {
    if (!exam) return;
    try { await api(`/clinic/perio/${exam.id}`, { method: 'DELETE' }); toast(t('removed')); await loadList(); } catch (x) { fail(x); }
  }

  const worse = new Map((exam?.worsened ?? []).map((w) => [`${w.tooth}:${w.site}`, w]));
  const s = exam?.summary;
  const label = (c: Change) => c.field === 'missing' ? `${c.tooth} ${t('perio_missing')}`
    : c.site ? `${c.tooth} ${c.site} ${t(`perio_f_${c.field}` as Key)}${typeof c.value === 'number' ? ` ${c.value}` : ''}`
    : `${c.tooth} ${t(`perio_f_${c.field}` as Key)} ${c.value}`;

  return (
    <section className="card stack" aria-labelledby="perio-t">
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <h2 className="card-t grow" id="perio-t">{t('tab_perio')}</h2>
        {rows && rows.length > 0 && (
          <select className="input input-sm" style={{ width: 230 }} value={exam?.id ?? ''} onChange={(e) => open(e.target.value).catch(fail)} aria-label={t('perio_exam')}>
            {rows.map((r) => <option key={r.id} value={r.id}>{fmtDate(r.finalized_at ?? r.created_at, locale)} · {r.status === 'draft' ? t('perio_draft') : r.examiner}</option>)}
          </select>
        )}
        {!readOnly && !rows?.some((r) => r.status === 'draft') && <button className="btn btn-ink btn-sm" onClick={start}><Icon name="plus" size="sm" />{t('perio_new')}</button>}
        {editable && <>
          <span className="caption muted" aria-live="polite">{save === 'saving' ? t('saving') : save === 'saved' ? t('saved') : ''}</span>
          <button className="btn btn-outline btn-sm" onClick={discard}>{t('remove')}</button>
          <button className="btn btn-ink btn-sm" onClick={() => setAskFinal(true)}><Icon name="check" size="sm" />{t('perio_finish')}</button>
        </>}
      </div>

      {rows && !rows.length && <p className="muted" style={{ margin: 0 }}>{t('perio_none')}</p>}

      {exam && s && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className="chip">{t('perio_meanPd')} <b className="num">{s.mean_pd ?? '—'}</b></span>
          <span className={`chip ${s.bop_pct >= 30 ? 'chip-danger' : s.bop_pct >= 10 ? 'chip-warning' : ''}`}>{t('perio_bop')} <b className="num">{s.bop_pct}%</b></span>
          <span className="chip">{t('perio_plaque')} <b className="num">{s.plaque_pct}%</b></span>
          <span className={`chip ${s.sites_pd4 ? 'chip-warning' : ''}`}>{t('perio_pd4')} <b className="num">{s.sites_pd4}</b></span>
          <span className={`chip ${s.sites_pd6 ? 'chip-danger' : ''}`}>{t('perio_pd6')} <b className="num">{s.sites_pd6}</b></span>
          {exam.previous && <span className={`chip ${exam.worsened.length ? 'chip-danger' : 'chip-mint'}`}>
            {t('perio_worse')} <b className="num">{exam.worsened.length}</b> · {t('perio_vs')} {fmtDate(exam.previous.finalized_at, locale)}</span>}
        </div>
      )}

      {editable && (
        <div className="perio-voice stack" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {speech.supported && (
              <button type="button" className={`btn btn-sm ${speech.on ? 'btn-danger' : 'btn-outline'}`} aria-pressed={speech.on} onClick={() => (speech.on ? speech.stop() : speech.start())}>
                <Icon name="ai-assistant" size="sm" />{speech.on ? t('perio_listening') : t('perio_voice')}
              </button>
            )}
            <form className="grow" onSubmit={(e) => { e.preventDefault(); hear(phrase); }}>
              <input className="input input-sm" value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder={t('perio_sayHint')} aria-label={t('perio_say')} />
            </form>
            <label className="row caption" style={{ gap: 4 }}><input type="checkbox" checked={auto} onChange={(e) => { setAuto(e.target.checked); localStorage.setItem('holool.perio.auto', e.target.checked ? '1' : '0'); }} />{t('perio_auto')}</label>
          </div>
          {speech.on && <span className="caption muted">{speech.interim || t('perio_speakNow')}{cursor.tooth && <> · {t('perio_at')} <b className="num">{cursor.tooth}</b> {cursor.side === 'L' ? t('perio_lingual') : t('perio_buccal')}</>}</span>}
          {speech.error && <span className="caption danger-t">{t('perio_micError')} ({speech.error})</span>}
          {heard && (
            <div className={`perio-heard ${heard.unknown.length ? 'warn' : ''}`} role="status">
              <span className="caption muted">“{heard.text}”</span>
              {heard.changes.length > 0 ? <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>{heard.changes.map((c, i) => <span key={i} className="chip chip-violet"><bdi>{label(c)}</bdi></span>)}</div>
                : !heard.unknown.length && <span className="caption">{t('perio_applied')}</span>}
              {heard.unknown.length > 0 && <span className="caption danger-t">{t('perio_unknown')}: {heard.unknown.join(' ')}</span>}
              {heard.changes.length > 0 && <div className="row" style={{ gap: 6 }}>
                <button className="btn btn-ink btn-sm" onClick={confirm} autoFocus><Icon name="check" size="sm" />{t('ok')}</button>
                <button className="btn btn-outline btn-sm" onClick={() => setHeard(null)}>{t('cancel')}</button>
              </div>}
            </div>
          )}
        </div>
      )}

      {exam && [UPPER, LOWER].map((arch, ai) => (
        <div key={ai} className="perio-scroll">
          <table className="perio-grid">
            <caption className="sr-only">{ai === 0 ? t('perio_upper') : t('perio_lower')}</caption>
            <thead><tr><th scope="col" />{arch.map((tooth) => (
              <th key={tooth} colSpan={3} scope="col" className={data[tooth]?.missing ? 'missing' : ''}>
                <button type="button" className="tooth-h" disabled={!editable} title={t('perio_toggleMissing')}
                  onClick={() => change([{ tooth, field: 'missing', value: !data[tooth]?.missing }])}>{tooth}</button>
              </th>))}</tr></thead>
            <tbody>
              {(['B', 'L'] as Side[]).map((side) => (
                <Fragment key={side}>
                  <tr className="side-h"><th scope="row" colSpan={1 + arch.length * 3}>{side === 'B' ? t('perio_buccal') : ai === 0 ? t('perio_palatal') : t('perio_lingual')}</th></tr>
                  {(['pd', 'rec'] as const).map((field) => (
                    <tr key={field}><th scope="row">{t(`perio_f_${field}`)}</th>
                      {arch.map((tooth) => sitesFor(tooth, side).map((site) => {
                        const v = data[tooth]?.sites[site]?.[field];
                        const w = field === 'pd' ? worse.get(`${tooth}:${site}`) : undefined;
                        const cls = [field === 'pd' && v !== undefined ? (v >= 6 ? 'pd-bad' : v >= 4 ? 'pd-warn' : '') : '', w ? 'worse' : '',
                          flash.includes(`${tooth}:${site}:${field}`) ? 'flash' : ''].join(' ');
                        return (
                          <td key={site} className={`${cls} ${data[tooth]?.missing ? 'missing' : ''}`}>
                            <input className="pc" inputMode="numeric" maxLength={2} value={v ?? ''} disabled={!editable || !!data[tooth]?.missing}
                              aria-label={`${tooth} ${site} ${t(`perio_f_${field}`)}`} title={w ? `${t('perio_was')} ${w.before} → ${w.after}` : undefined}
                              onChange={(e) => {
                                const raw = e.target.value.replace(/[^\d-]/g, '');
                                change([{ tooth, site, field, value: raw === '' ? (undefined as never) : Number(raw) }]);
                                // One digit moves on, as on paper charts.
                                if (/^\d$/.test(raw) && field === 'pd') ((e.target.closest('td')?.nextElementSibling?.querySelector('input')) as HTMLInputElement | null)?.focus();
                              }} />
                          </td>
                        );
                      }))}
                    </tr>
                  ))}
                  <tr><th scope="row">{t('perio_f_bop')}</th>
                    {arch.map((tooth) => sitesFor(tooth, side).map((site) => {
                      const v = data[tooth]?.sites[site] ?? {};
                      const next = !v.bop ? { bop: true, sup: false } : !v.sup ? { bop: true, sup: true } : { bop: false, sup: false };
                      return <td key={site} className={`${data[tooth]?.missing ? 'missing' : ''} ${flash.includes(`${tooth}:${site}:bop`) || flash.includes(`${tooth}:${site}:sup`) ? 'flash' : ''}`}>
                        <button type="button" className={`dot bop ${v.bop ? 'on' : ''} ${v.sup ? 'sup' : ''}`} disabled={!editable || !!data[tooth]?.missing}
                          aria-label={`${tooth} ${site} ${t('perio_f_bop')}${v.sup ? ` + ${t('perio_f_sup')}` : ''}`} aria-pressed={!!v.bop}
                          onClick={() => change([{ tooth, site, field: 'bop', value: next.bop }, { tooth, site, field: 'sup', value: next.sup }])} />
                      </td>;
                    }))}
                  </tr>
                  <tr><th scope="row">{t('perio_f_plaque')}</th>
                    {arch.map((tooth) => sitesFor(tooth, side).map((site) => {
                      const v = data[tooth]?.sites[site]?.plaque;
                      return <td key={site} className={`${data[tooth]?.missing ? 'missing' : ''} ${flash.includes(`${tooth}:${site}:plaque`) ? 'flash' : ''}`}>
                        <button type="button" className={`dot plq ${v ? 'on' : ''}`} disabled={!editable || !!data[tooth]?.missing} aria-pressed={!!v}
                          aria-label={`${tooth} ${site} ${t('perio_f_plaque')}`} onClick={() => change([{ tooth, site, field: 'plaque', value: !v }])} />
                      </td>;
                    }))}
                  </tr>
                  {side === 'B' && (['mobility', 'furcation'] as const).map((field) => (
                    <tr key={field} className="whole"><th scope="row">{t(`perio_f_${field}`)}</th>
                      {arch.map((tooth) => (
                        <td key={tooth} colSpan={3} className={`${data[tooth]?.missing ? 'missing' : ''} ${flash.includes(`${tooth}::${field}`) ? 'flash' : ''}`}>
                          <select className="pc" value={data[tooth]?.[field] ?? ''} disabled={!editable || !!data[tooth]?.missing} aria-label={`${tooth} ${t(`perio_f_${field}`)}`}
                            onChange={(e) => change([{ tooth, field, value: e.target.value === '' ? (undefined as never) : Number(e.target.value) }])}>
                            <option value="">–</option>{[0, 1, 2, 3].map((n) => <option key={n} value={n}>{field === 'furcation' && n ? ['', 'I', 'II', 'III'][n] : n}</option>)}
                          </select>
                        </td>))}
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ))}

      {exam && exam.worsened.length > 0 && (
        <div className="banner warning stack" style={{ gap: 4 }}>
          <b>{t('perio_worseTitle')}</b>
          <span className="caption">{exam.worsened.map((w) => `${w.tooth} ${w.site}: ${w.before}→${w.after} ${t('mmUnit')}${w.measure === 'cal' ? ` (${t('perio_cal')})` : ''}`).join(' · ')}</span>
        </div>
      )}
      {exam && <p className="caption muted" style={{ margin: 0 }}>{t('perio_legend')}</p>}

      {askFinal && (
        <Dialog title={t('perio_finish')} onClose={() => setAskFinal(false)}>
          <p className="muted" style={{ marginTop: 0 }}>{t('perio_finishHint')}</p>
          <div className="acts"><button className="btn btn-outline" onClick={() => setAskFinal(false)}>{t('cancel')}</button><button className="btn btn-ink" onClick={finalize}>{t('perio_finish')}</button></div>
        </Dialog>
      )}
    </section>
  );
}
