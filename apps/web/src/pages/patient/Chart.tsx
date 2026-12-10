/**
 * Odontogram tab (FR-ODO-01..05), laid out as the design system's OdontogramImage screen:
 * tooth details and colour key on the start side, the jaw image in the main area, notes,
 * change log, print, revert and save in the bottom bar. Viewing an earlier visit is read-only.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import {
  fdiToAda, HEALTHY, inImage, isPrimary, JawScene, OdIcon, PERMANENT, pos, PRIMARY, quad, STATUSES, statusDef, SURF, SURF_ICON, surfKey,
  toState, writesFor, type ChartEntry, type ChartState, type Jaw, type JawHandle, type StatusDef, type StatusId, type Surf,
} from '../../odontogram';
import { age, type Patient } from '../PatientFile';

interface Chart { numbering: 'FDI' | 'ADA'; entries: ChartEntry[]; history_days: string[]; notes: Record<string, string>; last_visit: string | null }
interface Procedure { id: string; code: string; name_ar: string; name_en: string; chart_condition: string | null; per_surface: boolean; price: string | null }
interface Draft { teeth: ChartState; notes: Record<string, string> }

const clone = <T,>(o: T): T => JSON.parse(JSON.stringify(o));
const sameTooth = (a: ChartState, b: ChartState, n: string) => JSON.stringify(a[n] ?? HEALTHY) === JSON.stringify(b[n] ?? HEALTHY);

export function ChartTab({ patient }: { patient: Patient }) {
  const { t, locale, pick, fail, toast, readOnly, money } = useApp();
  const [chart, setChart] = useState<Chart | null>(null);
  const [at, setAt] = useState('');
  const [saved, setSaved] = useState<Draft | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [planned, setPlanned] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState('');
  const [picked, setPicked] = useState<Set<Surf>>(new Set());
  const [jaw, setJaw] = useState<Jaw>('both');
  const [img, setImg] = useState<'loading' | 'ok' | 'err'>('loading');
  const [saving, setSaving] = useState(false);
  const [log, setLog] = useState<{ at: Date; text: string }[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  const [procs, setProcs] = useState<Procedure[]>([]);
  const [proc, setProc] = useState('');
  const scene = useRef<JawHandle>(null);
  const printRef = useRef<HTMLDivElement>(null);

  const load = () => api<Chart>(`/clinic/patients/${patient.id}/chart${at ? `?at=${encodeURIComponent(at)}` : ''}`).then((c) => {
    const { teeth, planned } = toState(c.entries);
    const d = { teeth, notes: c.notes ?? {} };
    setChart(c); setSaved(clone(d)); setDraft(d); setPlanned(planned);
    setSelected((s) => s || Object.keys(teeth).sort()[0] || '11');
  }).catch(fail);
  useEffect(() => { load(); }, [patient.id, at]);
  useEffect(() => { api<Procedure[]>('/clinic/procedures').then(setProcs).catch(fail); }, []);

  const dirty = !!draft && !!saved && JSON.stringify(draft) !== JSON.stringify(saved);
  // Unsaved changes survive a tab switch only in memory: warn before the page goes away.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const child = (age(patient.birth_date) ?? 99) < 13 || (chart?.entries.some((e) => isPrimary(e.tooth)) ?? false);
  const toothList = useMemo(() => (child ? [...PERMANENT, ...PRIMARY] : PERMANENT), [child]);
  if (!chart || !draft || !saved) return null;

  const past = !!at;
  const locked = past || readOnly;
  const label = (n: string) => (chart.numbering === 'ADA' ? fdiToAda(n) : n);
  const n = selected;
  const tooth = draft.teeth[n] ?? HEALTHY;
  const toothLevel = tooth.status !== 'healthy';
  const stName = (id: StatusId) => t(`st_od_${id}` as Key);
  const surfName = (s: Surf) => t(`od_s${surfKey(s, n)}` as Key);
  const surfOther = (s: Surf) => { const k = surfKey(s, n); return locale === 'ar' ? chartEn[k] : chartAr[k]; };
  const toothName = (x: string) => `${t(`od_${isPrimary(x) ? 'pn' : 'n'}${pos(x)}` as Key)}${locale === 'ar' ? '، ' : ', '}${t(`od_q${quad(x)}` as Key)}`;
  const fill = (s: string, vars: Record<string, string>) => Object.entries(vars).reduce((a, [k, v]) => a.replace(`{${k}}`, v), s);
  const note = (text: string) => setLog((l) => [{ at: new Date(), text }, ...l]);
  const changed = (what: string) => note(`${t('od_tooth')} ${label(n)}: ${what}`);

  const update = (fn: (d: Draft) => void) => setDraft((d) => { const c = clone(d!); fn(c); return c; });
  const selectTooth = (x: string) => { setSelected(x); setPicked(new Set()); };
  const toggleSurface = (s: Surf) => setPicked((p) => { const c = new Set(p); c.has(s) ? c.delete(s) : c.add(s); return c; });

  function applyStatus(id: StatusId) {
    if (locked) return;
    const def = statusDef(id);
    const list = picked.size ? [...picked] : SURF;
    update((d) => {
      const tt = (d.teeth[n] ??= { status: 'healthy', surfaces: {} });
      if (def.scope === 'tooth') { tt.status = id; tt.surfaces = {}; }
      else if (id === 'healthy' && tt.status !== 'healthy') { tt.status = 'healthy'; tt.surfaces = {}; }
      else if (id === 'healthy') { if (picked.size) list.forEach((s) => delete tt.surfaces[s]); else tt.surfaces = {}; }
      else { tt.status = 'healthy'; list.forEach((s) => (tt.surfaces[s] = id)); }
      if (tt.status === 'healthy' && !Object.keys(tt.surfaces).length) delete d.teeth[n];
    });
    const where = def.scope === 'tooth' || (id === 'healthy' && toothLevel) ? '' : ` (${picked.size ? list.map(surfName).join(locale === 'ar' ? '، ' : ', ') : t('od_allS')})`;
    changed(`${stName(id)}${where}`);
    if (def.scope === 'tooth') setPicked(new Set());
  }

  async function save() {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const teeth = new Set([...Object.keys(draft!.teeth), ...Object.keys(saved!.teeth)]);
      const entries = [...teeth].filter((x) => !sameTooth(draft!.teeth, saved!.teeth, x)).flatMap((x) => writesFor(x, draft!.teeth[x] ?? HEALTHY));
      const keys = new Set([...Object.keys(draft!.notes), ...Object.keys(saved!.notes)]);
      const notes = [...keys].filter((k) => (draft!.notes[k] ?? '') !== (saved!.notes[k] ?? '')).map((k) => ({ tooth: k, note: draft!.notes[k] ?? '' }));
      if (entries.length) await api(`/clinic/patients/${patient.id}/chart`, { method: 'POST', body: { entries } });
      if (notes.length) await api(`/clinic/patients/${patient.id}/chart/notes`, { method: 'PUT', body: { notes } });
      toast(t('od_saved'));
      await load();
    } catch (e) { fail(e); } finally { setSaving(false); }
  }
  function revert() {
    if (!dirty || !confirm(t('od_confirmReset'))) return;
    setDraft(clone(saved!)); setPicked(new Set()); note(t('od_resetDone')); toast(t('od_resetDone'));
  }
  function print() {
    const out = printRef.current!, svg = scene.current?.svg();
    out.innerHTML = '';
    if (svg) { const c = svg.cloneNode(true) as SVGSVGElement; c.removeAttribute('width'); c.removeAttribute('height'); c.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel')); out.append(c); }
    const rows = Object.entries(draft!.teeth).filter(([, v]) => v.status !== 'healthy' || Object.keys(v.surfaces).length).sort(([a], [b]) => a.localeCompare(b));
    const tbl = document.createElement('table');
    const cell = (tag: string, text: string) => { const e = document.createElement(tag); e.textContent = text; return e; };
    const head = document.createElement('tr'); [t('od_fdi'), t('od_status'), t('od_surfaces'), t('od_note')].forEach((x) => head.append(cell('th', x))); tbl.append(head);
    for (const [x, v] of rows) {
      const tr = document.createElement('tr');
      tr.append(cell('td', label(x)), cell('td', stName(v.status)),
        cell('td', (Object.entries(v.surfaces) as [Surf, StatusId][]).map(([s, st]) => `${t(`od_s${surfKey(s, x)}` as Key)}: ${stName(st)}`).join(' · ')),
        cell('td', draft!.notes[x] ?? ''));
      tbl.append(tr);
    }
    out.append(tbl);
    if (draft!.notes['']) out.append(cell('p', `${t('od_gnotes')}: ${draft!.notes['']}`));
    document.body.classList.add('printing-chart');
    window.print();
    document.body.classList.remove('printing-chart');
  }
  async function doneNow() {
    const chosen = procs.find((p) => p.id === proc);
    if (!chosen) return;
    try {
      await api(`/clinic/patients/${patient.id}/procedures`, { method: 'POST', body: { procedure_id: chosen.id, tooth: n, surfaces: chosen.per_surface ? [...picked] : [] } });
      toast(t('saved')); setProc(''); setPicked(new Set()); await load();
    } catch (e) { fail(e); }
  }

  const current = toothLevel ? tooth.status : (Object.keys(tooth.surfaces).length ? null : 'healthy');
  const isOn = (s: StatusDef) => s.id === current || (!toothLevel && picked.size > 0 && [...picked].every((x) => tooth.surfaces[x] === s.id));
  const what = (!inImage(n) ? `${t('od_noModel')}<br>` : '') + (toothLevel
    ? fill(t('od_willTooth'), { n: label(n), s: stName(tooth.status) })
    : picked.size ? fill(t('od_willSurf'), { n: label(n), list: [...picked].map(surfName).join(locale === 'ar' ? '، ' : ', ') }) : fill(t('od_willAll'), { n: label(n) }));
  const summary = toothLevel || !Object.keys(tooth.surfaces).length ? stName(tooth.status) : [...new Set(Object.values(tooth.surfaces))].map((s) => stName(s!)).join(' + ');
  const chosen = procs.find((p) => p.id === proc);
  const plannedHere = chart.entries.filter((e) => e.tooth === n && e.state === 'planned');

  const statusRow = (s: StatusDef) => (
    <button key={s.id} type="button" className={`st ${isOn(s) ? 'on' : ''}`} role="radio" aria-checked={isOn(s)} disabled={locked} onClick={() => applyStatus(s.id)}>
      {s.badge ? <span className="tib"><img className="ti" src={s.icon} alt="" width={36} height={36} /><i style={{ background: `var(${s.badge})` }} /></span>
        : <img className="ti" src={s.icon} alt="" width={36} height={36} />}
      <span className="stl">{stName(s.id)}<small>{s.scope === 'surface' ? t('od_perSurface') : s.scope === 'tooth' ? t('od_whole') : ''}</small></span>
      <span className="rd" aria-hidden="true" />
    </button>
  );

  return (
    <div className="o3">
      <header className="card hdr">
        <div className="visit">
          <span className="it"><OdIcon name="cal" /></span>
          <div><span>{t('od_lastVisit')}</span><b>{chart.last_visit ? fmtDate(chart.last_visit, locale) : t('od_noVisit')}</b></div>
        </div>
        <span className="sep" />
        <select className="input" style={{ width: 230, height: 36 }} value={at} onChange={(e) => {
          if (dirty && !confirm(t('od_confirmReset'))) return;
          setAt(e.target.value);
        }} aria-label={t('od_history')}>
          <option value="">{t('now')}</option>
          {chart.history_days.slice(1).map((d) => {
            const end = new Date(new Date(d).getTime() + 86_400_000 - 1).toISOString();
            return <option key={d} value={end}>{t('history')}: {fmtDate(d, locale)}</option>;
          })}
        </select>
        {past && <span className="chip chip-sky">{t('readOnlyPast')}</span>}
        <div className="ttl"><h2>{t('od_title')}</h2><span>{t('od_sub')}</span></div>
      </header>

      <div className="o3b">
      <aside className={`side ${sideOpen ? '' : 'closed'}`}>
        <button className="grab" aria-label={t('od_details')} onClick={() => setSideOpen(!sideOpen)} />
        <div className="card">
          <div className="ph"><span className="it"><OdIcon name="tooth" /></span><h2>{t('od_details')}</h2></div>
          <div className="tsel">
            <div className="tn" dir="ltr">{label(n)}</div>
            <div className="nm"><b>{summary}</b>{toothName(n)}</div>
            <select aria-label={t('od_pick')} value={n} onChange={(e) => selectTooth(e.target.value)}>
              {toothList.map((x) => <option key={x} value={x}>{t('od_tooth')} {label(x)}</option>)}
            </select>
          </div>
          <div className="sub"><span>{t('od_surfaces')}</span>{picked.size > 0 && <button type="button" onClick={() => setPicked(new Set())}>{t('od_clearS')}</button>}</div>
          <div className="surfs" role="group" aria-label={t('od_surfaces')}>
            {SURF.map((s) => {
              const sv = tooth.surfaces[s];
              return (
                <button key={s} type="button" className="sf" aria-pressed={picked.has(s)} disabled={toothLevel || locked} onClick={() => toggleSurface(s)}>
                  <span className="dot" style={{ background: sv ? `var(${statusDef(sv).token})` : 'transparent' }} />
                  <svg viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: SURF_ICON[s] }} />
                  <span>{surfName(s)}</span>
                  <small dir={locale === 'ar' ? 'ltr' : 'rtl'}>{surfOther(s)}</small>
                </button>
              );
            })}
          </div>
          <div className="sub"><span>{t('od_status')}</span></div>
          <div className="sts" role="radiogroup" aria-label={t('od_status')}>{STATUSES.filter((s) => !s.extra).map(statusRow)}</div>
          <div className="sub more"><span>{t('od_more')}</span></div>
          <div className="sts" role="radiogroup" aria-label={t('od_more')}>{STATUSES.filter((s) => s.extra).map(statusRow)}</div>
          {plannedHere.length > 0 && (
            <div className="what"><b>{t('od_planned')}</b>: {plannedHere.map((e) => `${t(`c_${e.condition}` as Key)}${e.surfaces.length ? ` (${e.surfaces.join('')})` : ''}`).join(' · ')}</div>
          )}
          <div className="what" aria-live="polite" dangerouslySetInnerHTML={{ __html: what }} />
          <textarea className="tnote" placeholder={t('od_notePh')} aria-label={t('od_notePh')} disabled={locked} value={draft.notes[n] ?? ''}
            onChange={(e) => { const v = e.target.value; update((d) => { d.notes[n] = v; }); }} />
        </div>

        <div className="card">
          <div className="ph"><span className="it"><OdIcon name="palette" /></span><h2>{t('od_legend')}</h2></div>
          <div className="lgd">
            {STATUSES.map((s) => (
              <span key={s.id}>
                {s.badge ? <span className="tib"><img src={s.icon} alt="" width={24} height={24} /><i style={{ background: `var(${s.badge})` }} /></span> : <img src={s.icon} alt="" width={24} height={24} />}
                {stName(s.id)}
              </span>
            ))}
            <span><i className="ln" />{t('od_plannedOn')}</span>
          </div>
        </div>

        {!locked && (
          <div className="card">
            <div className="ph"><span className="it"><OdIcon name="check" /></span><h2>{t('od_doneNow')}</h2></div>
            <p className="small muted" style={{ marginBottom: 10 }}>{t('od_doneLead')}</p>
            <select className="input" value={proc} onChange={(e) => setProc(e.target.value)} aria-label={t('procedure')}>
              <option value="">{t('procedure')}…</option>
              {procs.filter((p) => p.chart_condition).map((p) => <option key={p.id} value={p.id} disabled={p.price === null}>{pick(p)}{p.price === null ? ` (${t('noPrice')})` : ` · ${money(p.price)}`}</option>)}
            </select>
            {dirty && <div className="what">{t('od_unsavedLeave')}</div>}
            <button className="btn btn-outline" style={{ marginTop: 10, width: '100%' }} disabled={!chosen || dirty || (chosen.per_surface && picked.size === 0)} onClick={doneNow}>
              {t('od_doneNow')} · {t('od_tooth')} {label(n)}
            </button>
          </div>
        )}
      </aside>

      <section className="card stage" aria-label={t('od_title')}>
        {img !== 'ok' && <div className="loading" role="status">{img === 'err' ? t('od_modelErr') : t('od_loading')}</div>}
        <JawScene ref={scene} teeth={draft.teeth} planned={planned} selected={n} picked={picked} jaw={jaw} label={label}
          title={t('od_title')} hint={t('od_hint')} onLoad={(ok) => setImg(ok ? 'ok' : 'err')}
          onTooth={(x) => { selectTooth(x); setSideOpen(true); }} onSurface={(_, s) => !locked && toggleSurface(s)} />
        <div className="jaws">
          <div className="seg" role="radiogroup" aria-label={t('od_title')}>
            {(['upper', 'both', 'lower'] as Jaw[]).map((j) => (
              <button key={j} type="button" role="radio" aria-checked={jaw === j} className={jaw === j ? 'on' : ''} onClick={() => setJaw(j)}>{t(`od_${j}` as Key)}</button>
            ))}
          </div>
        </div>
        <div className="tools" role="toolbar" aria-label={t('od_hint')}>
          <div className="pad" dir="ltr">
            <span /><ToolBtn a="up" /><span />
            <ToolBtn a="left" /><ToolBtn a="reset" icon="center" /><ToolBtn a="right" />
            <span /><ToolBtn a="down" /><span />
          </div>
          <hr />
          <div className="zm"><ToolBtn a="zin" /><ToolBtn a="zout" /></div>
        </div>
        <div className="hint">{t('od_hint')}</div>
      </section>
      </div>

      <footer className="bar">
        <div className="card notes">
          <label><OdIcon name="note" sm />{t('od_gnotes')}</label>
          <input className="gnote" placeholder={t('od_gnotePh')} aria-label={t('od_gnotes')} disabled={locked} value={draft.notes[''] ?? ''}
            onChange={(e) => { const v = e.target.value; update((d) => { d.notes[''] = v; }); }} />
        </div>
        <div className="logw">
          <button className="btn btn-outline btn-lg" aria-expanded={logOpen} onClick={() => setLogOpen(!logOpen)}>
            <OdIcon name="list" sm />{log.length ? `${t('od_log')} (${log.length})` : t('od_log')}
          </button>
          {logOpen && (
            <div className="card log" role="dialog" aria-label={t('od_log')}>
              <h3>{t('od_log')}</h3>
              {log.length ? <ol>{log.map((l, i) => <li key={i}><b dir="ltr">{l.at.toLocaleTimeString(locale === 'ar' ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}</b> — {l.text}</li>)}</ol>
                : <p className="small muted">{t('od_logEmpty')}</p>}
            </div>
          )}
        </div>
        <button className="btn btn-outline btn-lg" onClick={print}><OdIcon name="print" sm />{t('od_print')}</button>
        {!locked && <>
          <button className="btn btn-outline btn-lg" disabled={!dirty || saving} onClick={revert}><OdIcon name="undo" sm />{t('od_resetAll')}</button>
          <button className="btn btn-ink btn-lg" disabled={!dirty || saving} title={dirty ? '' : t('od_noChanges')} onClick={save}>
            {saving ? <span className="spin" aria-hidden="true" /> : <OdIcon name="check" sm />}{saving ? t('od_saving') : t('od_save')}
          </button>
        </>}
      </footer>
      <div className="printout" ref={printRef} />
    </div>
  );

  function ToolBtn({ a, icon }: { a: Parameters<JawHandle['act']>[0]; icon?: string }) {
    const key = ({ up: 'od_up', down: 'od_down', left: 'od_left', right: 'od_right', zin: 'od_zin', zout: 'od_zout', reset: 'od_reset' } as const)[a];
    return <button type="button" title={t(key)} aria-label={t(key)} onClick={() => scene.current?.act(a)}><OdIcon name={icon ?? a} /></button>;
  }
}

// The second line under each surface name, in the other language (as in the kit).
const chartEn: Record<string, string> = { O: 'Occlusal', M: 'Mesial', D: 'Distal', B: 'Buccal', L: 'Lingual', P: 'Palatal', I: 'Incisal' };
const chartAr: Record<string, string> = { O: 'إطباقي', M: 'أنسي', D: 'وحشي', B: 'دهليزي', L: 'لساني', P: 'حنكي', I: 'قاطع' };
