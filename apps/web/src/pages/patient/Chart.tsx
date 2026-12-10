/** Odontogram tab (FR-ODO-01..04): record findings per tooth and surface, look back at earlier visits, post a procedure done now. */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../app-context';
import { fmtDate, type Key } from '../../i18n';
import { CONDITIONS, fdiToAda, Odontogram, PER_SURFACE, type ChartEntry } from '../../odontogram';
import { age, type Patient } from '../PatientFile';

interface Chart { numbering: 'FDI' | 'ADA'; entries: ChartEntry[]; history_days: string[] }
interface Procedure { id: string; code: string; name_ar: string; name_en: string; chart_condition: string | null; per_surface: boolean; price: string | null }

export function ChartTab({ patient }: { patient: Patient }) {
  const { t, locale, pick, fail, toast, readOnly, money } = useApp();
  const [chart, setChart] = useState<Chart | null>(null);
  const [at, setAt] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [cond, setCond] = useState<string>('caries');
  const [surfaces, setSurfaces] = useState<string[]>([]);
  const [state, setState] = useState<'existing' | 'planned'>('existing');
  const [procs, setProcs] = useState<Procedure[]>([]);
  const [proc, setProc] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<Chart>(`/clinic/patients/${patient.id}/chart${at ? `?at=${encodeURIComponent(at)}` : ''}`).then(setChart).catch(fail);
  useEffect(() => { load(); }, [patient.id, at]);
  useEffect(() => { api<Procedure[]>('/clinic/procedures').then(setProcs).catch(fail); }, []);

  if (!chart) return null;
  const past = !!at;
  const numbering = chart.numbering;
  const label = (tooth: string) => (numbering === 'ADA' ? fdiToAda(tooth) : tooth);
  const primary = chart.entries.some((e) => Number(e.tooth[0]) >= 5) || (age(patient.birth_date) ?? 99) < 13;
  const toothEntries = sel ? chart.entries.filter((e) => e.tooth === sel) : [];
  const needsSurfaces = PER_SURFACE.has(cond);
  const toothProcs = procs.filter((p) => p.chart_condition);
  const chosen = procs.find((p) => p.id === proc);

  async function record() {
    if (!sel) return;
    setBusy(true);
    try {
      await api(`/clinic/patients/${patient.id}/chart`, { method: 'POST', body: { entries: [{ tooth: sel, surfaces: needsSurfaces ? surfaces : [], condition: cond, state }] } });
      toast(t('saved')); setSurfaces([]); load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  }
  async function doneNow() {
    if (!chosen) return;
    setBusy(true);
    try {
      await api(`/clinic/patients/${patient.id}/procedures`, { method: 'POST', body: { procedure_id: chosen.id, tooth: sel ?? undefined, surfaces: chosen.per_surface ? surfaces : [] } });
      toast(t('saved')); setProc(''); setSurfaces([]); load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  }
  async function remove(id: string) {
    try { await api(`/clinic/patients/${patient.id}/chart/${id}`, { method: 'DELETE' }); load(); } catch (e) { fail(e); }
  }

  const SurfacePick = () => (
    <div className="surf" role="group" aria-label={t('surfaces')}>
      {['M', 'O', 'D', 'B', 'L'].map((s) => (
        <button key={s} type="button" aria-pressed={surfaces.includes(s)}
          onClick={() => setSurfaces(surfaces.includes(s) ? surfaces.filter((x) => x !== s) : [...surfaces, s])}>{s}</button>
      ))}
    </div>
  );

  return (
    <div className="grid">
      <section className="card stack" style={{ gridColumn: 'span 8' }}>
        <div className="hd-row">
          <h2 className="card-t">{t('tab_chart')}</h2>
          <select className="input" style={{ width: 200, height: 36 }} value={at} onChange={(e) => setAt(e.target.value)} aria-label={t('history')}>
            <option value="">{t('now')}</option>
            {chart.history_days.slice(1).map((d) => {
              const end = new Date(new Date(d).getTime() + 86_400_000 - 1).toISOString();
              return <option key={d} value={end}>{t('history')}: {fmtDate(d, locale)}</option>;
            })}
          </select>
        </div>
        {past && <div className="banner info">{t('readOnlyPast')}</div>}
        <div className="arch-lbl muted caption" style={{ textAlign: 'center' }}>{t('upper')}</div>
        <Odontogram entries={chart.entries} selected={sel} onSelect={(x) => { setSel(x); setSurfaces([]); }} numbering={numbering} primary={primary} />
        <div className="arch-lbl muted caption" style={{ textAlign: 'center' }}>{t('lower')}</div>
        <div className="legend">
          <span className="chip chip-danger dot">{t('c_caries')}</span>
          <span className="chip chip-sky dot">{t('c_filling')}</span>
          <span className="chip chip-warning dot">{t('c_crown')}</span>
          <span className="chip chip-mint dot">{t('c_root_canal')}</span>
          <span className="chip chip-violet dot">{t('c_implant')}</span>
          <span className="chip chip-blue dot">{t('planned')}</span>
        </div>
      </section>

      <aside className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
        {!sel ? <div className="muted">{t('pickTooth')}</div> : (
          <>
            <h2 className="card-t">{t('tooth')} <span className="num">{label(sel)}</span></h2>
            {toothEntries.length === 0 ? <div className="muted small">{t('nothingRecorded')}</div> : (
              <div className="rows small">{toothEntries.map((e) => (
                <div key={e.id}>
                  <div className="grow">
                    <b>{t(`c_${e.condition}` as Key)}</b>{e.surfaces.length > 0 && <span className="num muted"> {e.surfaces.join('')}</span>}
                    <div className="caption muted">{t(e.state as Key)} · {fmtDate(e.recorded_at, locale)}{e.recorded_by ? ` · ${e.recorded_by}` : ''}</div>
                  </div>
                  {!past && !readOnly && !e.plan_item_id && <button className="btn btn-sm btn-outline" onClick={() => remove(e.id)}>{t('remove')}</button>}
                </div>
              ))}</div>
            )}
            {!past && !readOnly && (
              <>
                <div className="domain stack" style={{ gap: 10 }}>
                  <h3>{t('finding')}</h3>
                  <div className="pills" role="group" aria-label={t('finding')}>
                    {CONDITIONS.map((c) => <button key={c} type="button" aria-pressed={cond === c} onClick={() => setCond(c)}>{t(`c_${c}` as Key)}</button>)}
                  </div>
                  {needsSurfaces && <SurfacePick />}
                  <div className="seg">
                    <button className={state === 'existing' ? 'on' : ''} onClick={() => setState('existing')}>{t('existing')}</button>
                    <button className={state === 'planned' ? 'on' : ''} onClick={() => setState('planned')}>{t('planned')}</button>
                  </div>
                  <button className="btn btn-ink" disabled={busy || (cond === 'filling' && surfaces.length === 0)} onClick={record}>{t('record')}</button>
                </div>
                <div className="domain stack" style={{ gap: 10 }}>
                  <h3>{t('doneNow')}</h3>
                  <select className="input" value={proc} onChange={(e) => setProc(e.target.value)} aria-label={t('procedure')}>
                    <option value="">{t('procedure')}…</option>
                    {toothProcs.map((p) => <option key={p.id} value={p.id} disabled={p.price === null}>{pick(p)}{p.price === null ? ` (${t('noPrice')})` : ` · ${money(p.price)}`}</option>)}
                  </select>
                  {chosen?.per_surface && !needsSurfaces && <SurfacePick />}
                  <button className="btn btn-outline" disabled={busy || !chosen || (chosen.per_surface && surfaces.length === 0)} onClick={doneNow}>{t('doneNow')}</button>
                </div>
              </>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

