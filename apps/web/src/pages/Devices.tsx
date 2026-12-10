/**
 * Imaging devices (FRD 6.2, IMG-BRIDGE): pair the bridge agent on a clinic computer, choose which device
 * sits at which chair and which folder it exports to, and see each agent's heartbeat and waiting files.
 * ChairCapture is the patient-file side: "this patient is in chair N", so the chair's devices file here.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog } from '../Shell';

interface Agent { id: string; name: string; branch: string; version: string | null; os: string | null; paired_at: string; last_seen_at: string | null; queued: number; paired_by: string; online: boolean }
interface ChairDev { id: string; chair: number; agent_id: string | null; watch_folder: string | null; device_id: string; kind: string; vendor: string; model: string }
interface Device { id: string; kind: string; vendor: string; model: string; protocols: string[]; integration: string; default_kind: string; folder_hint: string | null }
interface Focus { chair: number; patient_id: string; patient: string; set_at: string; has_devices?: boolean }
interface Bridge { agents: Agent[]; chairs: ChairDev[]; focus: Focus[]; devices: Device[]; branch: { id: string; chairs: number } }

export function DevicesCard() {
  const { t, fail, toast, readOnly, locale } = useApp();
  const [b, setB] = useState<Bridge | null>(null);
  const [code, setCode] = useState<{ code: string; server: string } | null>(null);
  const [add, setAdd] = useState<{ chair: number; device_model_id: string; agent_id: string; watch_folder: string } | null>(null);
  const load = () => api<Bridge>('/clinic/bridge').then(setB).catch(fail);
  useEffect(() => { load(); const h = setInterval(load, 30_000); return () => clearInterval(h); }, []);
  if (!b) return null;

  async function pairCode() {
    try { setCode(await api('/clinic/bridge/pairing', { method: 'POST' })); } catch (x) { fail(x); }
  }
  async function saveChair(e: FormEvent) {
    e.preventDefault(); if (!add) return;
    try {
      await api('/clinic/bridge/chairs', { method: 'POST', body: { chair: add.chair, device_model_id: add.device_model_id, agent_id: add.agent_id || null, watch_folder: add.watch_folder.trim() || null } });
      toast(t('saved')); setAdd(null); load();
    } catch (x) { fail(x); }
  }
  const dev = add ? b.devices.find((d) => d.id === add.device_model_id) : undefined;
  const chairs = Array.from({ length: Math.max(1, b.branch.chairs) }, (_, i) => i + 1);

  return (
    <section className="card c12 stack" id="devices" aria-labelledby="dev-t">
      <div className="row"><div className="it"><Icon name="cloud-sync" /></div><h2 id="dev-t" className="card-t grow">{t('brg_title')}</h2>
        {!readOnly && <button className="btn btn-sm btn-outline" onClick={pairCode}><Icon name="plus" size="sm" />{t('brg_pair')}</button>}</div>
      <p className="caption muted" style={{ margin: 0 }}>{t('brg_hint')}</p>

      <h3 className="caption muted" style={{ margin: 0 }}>{t('brg_agents')}</h3>
      {b.agents.length === 0 ? <div className="empty muted small">{t('brg_noAgents')}</div> : (
        <div className="rows">{b.agents.map((a) => (
          <div key={a.id}>
            <span className={`live-dot ${a.online ? 'on' : ''}`} aria-hidden="true" />
            <span className="grow"><b>{a.name}</b>
              <span className="caption muted" style={{ display: 'block' }}>
                {a.online ? t('brg_online') : `${t('brg_lastSeen')} ${a.last_seen_at ? fmtDate(a.last_seen_at, locale) : '—'}`}
                {a.version && <> · <bdi className="ltr">v{a.version}</bdi></>}{a.os && <> · <bdi className="ltr">{a.os}</bdi></>}</span></span>
            {a.queued > 0 && <span className="chip chip-warning" title={t('brg_queuedHint')}>{t('brg_queued')} <span className="num">{a.queued}</span></span>}
            {!readOnly && <button className="btn btn-sm btn-outline" onClick={async () => { if (!confirm(t('brg_removeAsk'))) return; try { await api(`/clinic/bridge/agents/${a.id}`, { method: 'DELETE' }); load(); } catch (x) { fail(x); } }}>{t('remove')}</button>}
          </div>
        ))}</div>
      )}

      <div className="row"><h3 className="caption muted grow" style={{ margin: 0 }}>{t('brg_chairs')}</h3>
        {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => setAdd({ chair: 1, device_model_id: b.devices[0]?.id ?? '', agent_id: b.agents[0]?.id ?? '', watch_folder: '' })}><Icon name="plus" size="sm" />{t('brg_addDevice')}</button>}</div>
      {b.chairs.length === 0 ? <div className="empty muted small">{t('brg_noChairs')}</div> : (
        <table className="tbl"><thead><tr><th>{t('brg_chair')}</th><th>{t('brg_device')}</th><th>{t('brg_folder')}</th><th>{t('brg_agent')}</th><th /></tr></thead>
          <tbody>{b.chairs.map((c) => (
            <tr key={c.id}><td className="num">{c.chair}</td><td><b>{c.vendor} {c.model}</b><div className="caption muted">{t(`dk_${c.kind}` as Key)}</div></td>
              <td className="ltr small">{c.watch_folder ?? '—'}</td><td className="small">{b.agents.find((a) => a.id === c.agent_id)?.name ?? <span className="muted">{t('brg_noAgent')}</span>}</td>
              <td>{!readOnly && <button className="btn btn-sm" aria-label={t('remove')} onClick={async () => { try { await api(`/clinic/bridge/chairs/${c.id}`, { method: 'DELETE' }); load(); } catch (x) { fail(x); } }}>{t('remove')}</button>}</td></tr>
          ))}</tbody></table>
      )}

      {code && (
        <Dialog title={t('brg_pair')} onClose={() => { setCode(null); load(); }}>
          <div className="stack">
            <p className="small" style={{ margin: 0 }}>{t('brg_pairSteps')}</p>
            <div className="pair-code ltr num" aria-label={t('brg_code')}>{code.code}</div>
            <pre className="ltr small code-box">holool-bridge pair {code.server} {code.code}</pre>
            <p className="caption muted" style={{ margin: 0 }}>{t('brg_codeTtl')}</p>
            <div className="acts"><button className="btn btn-ink" onClick={() => { setCode(null); load(); }}>{t('done')}</button></div>
          </div>
        </Dialog>
      )}
      {add && (
        <Dialog title={t('brg_addDevice')} onClose={() => setAdd(null)}>
          <form className="stack" onSubmit={saveChair}>
            <div className="row">
              <label className="lbl" style={{ width: 110 }}>{t('brg_chair')}<select className="input" value={add.chair} onChange={(e) => setAdd({ ...add, chair: Number(e.target.value) })}>{chairs.map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
              <label className="lbl grow">{t('brg_device')}<select className="input" required value={add.device_model_id} onChange={(e) => setAdd({ ...add, device_model_id: e.target.value })}>
                {b.devices.map((d) => <option key={d.id} value={d.id}>{t(`dk_${d.kind}` as Key)} · {d.vendor} {d.model}</option>)}</select></label>
            </div>
            <label className="lbl">{t('brg_agent')}<select className="input" value={add.agent_id} onChange={(e) => setAdd({ ...add, agent_id: e.target.value })}>
              <option value="">{t('brg_noAgent')}</option>{b.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
            <label className="lbl">{t('brg_folder')}<input className="input ltr" dir="ltr" value={add.watch_folder} placeholder={dev?.folder_hint ?? 'C:\\Exports'} onChange={(e) => setAdd({ ...add, watch_folder: e.target.value })} />
              <span className="caption muted">{t('brg_folderHint')}</span></label>
            {dev && <div className="caption muted">{t('brg_protocols')}: <bdi className="ltr">{dev.protocols.join(', ')}</bdi>{dev.integration === 'vendor' && <> · {t('brg_vendorApi')}</>}</div>}
            <div className="acts"><button type="button" className="btn btn-outline" onClick={() => setAdd(null)}>{t('cancel')}</button><button className="btn btn-ink">{t('save')}</button></div>
          </form>
        </Dialog>
      )}
    </section>
  );
}

/** In the patient's imaging tab: send what the chair's devices capture to this patient (FR-BRG-01). */
export function ChairCapture({ patientId, onCapture }: { patientId: string; onCapture: () => void }) {
  const { t, fail, toast, readOnly, me } = useApp();
  const [focus, setFocus] = useState<Focus[] | null>(null);
  const [chair, setChair] = useState(1);
  const load = () => api<Focus[]>('/clinic/bridge/focus').then(setFocus).catch(() => setFocus([]));
  useEffect(() => { load(); }, [patientId]);
  const mine = focus?.find((f) => f.patient_id === patientId);
  // While this patient is in a chair, new captures arrive on their own: keep the list fresh.
  useEffect(() => { if (!mine) return; const h = setInterval(onCapture, 5000); return () => clearInterval(h); }, [mine?.chair]);
  if (!focus || readOnly) return null;
  const chairs = Array.from({ length: Math.max(1, me!.branch.chairs) }, (_, i) => i + 1);
  const taken = (c: number) => focus.find((f) => f.chair === c && f.patient_id !== patientId);

  if (mine) return (
    <span className="chip chip-mint row" style={{ gap: 6 }} role="status">
      <span className="live-dot on" aria-hidden="true" />{t('brg_capturing')} {mine.chair}
      <button className="btn btn-sm" style={{ minHeight: 0, padding: '0 6px' }} onClick={async () => { try { await api(`/clinic/bridge/focus/${mine.chair}`, { method: 'DELETE' }); load(); } catch (x) { fail(x); } }}>{t('brg_stop')}</button>
    </span>
  );
  return (
    <span className="row" style={{ gap: 6 }}>
      <select className="input input-sm" style={{ width: 96 }} value={chair} onChange={(e) => setChair(Number(e.target.value))} aria-label={t('brg_chair')}>
        {chairs.map((c) => <option key={c} value={c}>{t('brg_chair')} {c}{taken(c) ? ' •' : ''}</option>)}</select>
      <button className="btn btn-outline btn-sm" title={t('brg_captureHint')} onClick={async () => {
        const other = taken(chair);
        if (other && !confirm(`${t('brg_replace')} ${other.patient}`)) return;
        try { await api('/clinic/bridge/focus', { method: 'PUT', body: { chair, patient_id: patientId } }); toast(`${t('brg_capturing')} ${chair}`); load(); } catch (x) { fail(x); }
      }}><Icon name="cloud-sync" size="sm" />{t('brg_capture')}</button>
    </span>
  );
}
