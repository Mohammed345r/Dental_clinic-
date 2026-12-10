/** E-invoicing settings and status (RCM-EINV, FR-EINV-01..03): the clinic's tax identity, the authority connection, and the fix-and-resend queue. */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';

type Issue = { code: string; message: string };
interface Tax {
  country: string; authority: 'ZATCA' | 'ETA' | null; einvoice_enabled: boolean; vat_rate: number | null; live: boolean; issues: Issue[]; methods: string[];
  zatca: { seller?: ZSeller; csid?: string; secret?: string; env?: string };
  eta: { seller?: ESeller; client_id?: string; client_secret?: string; env?: string };
}
interface ZSeller { name: string; vat_number: string; cr_number?: string; address: { street: string; building: string; district: string; city: string; postal: string; country: 'SA' } }
interface ESeller { rin: string; name: string; branch_code: string; activity_code: string; device_serial: string; address: { governate: string; city: string; street: string; building: string } }
interface Doc { id: string; invoice_id: string; number: string; kind: string; status: string; icv: number; total: number; vat: number; first_name: string; last_name: string; errors: Issue[]; warnings: Issue[]; created_at: string; authority: string }

const emptyZ = (name: string): ZSeller => ({ name, vat_number: '', cr_number: '', address: { street: '', building: '', district: '', city: '', postal: '', country: 'SA' } });
const emptyE = (name: string): ESeller => ({ rin: '', name, branch_code: '0', activity_code: '8621', device_serial: '', address: { governate: '', city: '', street: '', building: '' } });
export const EI_TONE: Record<string, string> = { pending: 'chip-warning', reported: 'chip-mint', cleared: 'chip-mint', accepted: 'chip-mint', rejected: 'chip-danger' };

export function TaxCard({ onSaved }: { onSaved?: () => void }) {
  const { t, toast, fail, readOnly, me } = useApp();
  const [x, setX] = useState<Tax | null>(null);
  const load = () => api<Tax>('/clinic/settings/tax').then((r) => setX({
    ...r, zatca: { ...r.zatca, seller: r.zatca.seller ?? emptyZ(me!.tenant.name) }, eta: { ...r.eta, seller: r.eta.seller ?? emptyE(me!.tenant.name) },
  })).catch(fail);
  useEffect(() => { load(); }, []);
  if (!x) return null;
  const off = readOnly || !me!.user.is_owner;
  const z = x.zatca.seller!, e = x.eta.seller!;
  const setZ = (p: Partial<ZSeller>, a?: Partial<ZSeller['address']>) => setX({ ...x, zatca: { ...x.zatca, seller: { ...z, ...p, address: { ...z.address, ...a } } } });
  const setE = (p: Partial<ESeller>, a?: Partial<ESeller['address']>) => setX({ ...x, eta: { ...x.eta, seller: { ...e, ...p, address: { ...e.address, ...a } } } });
  const field = (label: Key, value: string, on: (v: string) => void, opt: { ltr?: boolean; type?: string } = {}) => (
    <label className="lbl">{t(label)}<input className={`input${opt.ltr ? ' ltr' : ''}`} type={opt.type ?? 'text'} disabled={off} value={value ?? ''} onChange={(ev) => on(ev.target.value)} /></label>
  );
  const save = async () => {
    try {
      await api('/clinic/settings/tax', { method: 'PUT', body: {
        einvoice_enabled: x.einvoice_enabled, vat_rate: x.vat_rate,
        ...(x.authority === 'ZATCA' ? { zatca: { seller: { ...z, cr_number: z.cr_number || undefined }, csid: x.zatca.csid, secret: x.zatca.secret, env: x.zatca.env || 'simulation' } } : {}),
        ...(x.authority === 'ETA' ? { eta: { seller: e, client_id: x.eta.client_id, client_secret: x.eta.client_secret, env: x.eta.env || 'preprod' } } : {}),
      } });
      toast(t('saved')); load(); onSaved?.();
    } catch (err) { fail(err); }
  };

  return (
    <section className="card c7 stack" id="einvoice" aria-labelledby="ei-t">
      <div className="row">
        <div className="it"><Icon name="clinical-records" /></div>
        <h2 id="ei-t" className="card-t grow">{t('ei_title')}</h2>
        {x.authority && <span className="chip">{x.authority}</span>}
        {x.authority && x.einvoice_enabled && <span className={`chip ${x.live ? 'chip-mint' : 'chip-warning'}`}>{t(x.live ? 'ei_live' : 'ei_dev')}</span>}
      </div>
      {!x.authority ? <p className="muted small">{t('ei_notAvailable')}</p> : <>
        <p className="muted small">{t(`ei_lead_${x.authority}` as Key)}</p>
        <label className="row small"><input type="checkbox" disabled={off} checked={x.einvoice_enabled} onChange={(ev) => setX({ ...x, einvoice_enabled: ev.target.checked })} />{t('ei_enable')}</label>
        <h3 className="caption muted">{t('ei_seller')}</h3>
        {x.authority === 'ZATCA' ? (
          <div className="form-grid">
            {field('ei_legalName', z.name, (v) => setZ({ name: v }))}
            {field('ei_vatNo', z.vat_number, (v) => setZ({ vat_number: v }), { ltr: true })}
            {field('ei_cr', z.cr_number ?? '', (v) => setZ({ cr_number: v }), { ltr: true })}
            {field('ei_street', z.address.street, (v) => setZ({}, { street: v }))}
            {field('ei_building', z.address.building, (v) => setZ({}, { building: v }), { ltr: true })}
            {field('ei_district', z.address.district, (v) => setZ({}, { district: v }))}
            {field('ei_city', z.address.city, (v) => setZ({}, { city: v }))}
            {field('ei_postal', z.address.postal, (v) => setZ({}, { postal: v }), { ltr: true })}
            <label className="lbl">{t('ei_vatRate')}<input className="input" type="number" min={0} max={30} step={0.5} disabled={off} placeholder="15" value={x.vat_rate ?? ''} onChange={(ev) => setX({ ...x, vat_rate: ev.target.value === '' ? null : Number(ev.target.value) })} /></label>
          </div>
        ) : (
          <div className="form-grid">
            {field('ei_legalName', e.name, (v) => setE({ name: v }))}
            {field('ei_rin', e.rin, (v) => setE({ rin: v }), { ltr: true })}
            {field('ei_branchCode', e.branch_code, (v) => setE({ branch_code: v }), { ltr: true })}
            {field('ei_activity', e.activity_code, (v) => setE({ activity_code: v }), { ltr: true })}
            {field('ei_pos', e.device_serial, (v) => setE({ device_serial: v }), { ltr: true })}
            {field('ei_governate', e.address.governate, (v) => setE({}, { governate: v }))}
            {field('ei_city', e.address.city, (v) => setE({}, { city: v }))}
            {field('ei_street', e.address.street, (v) => setE({}, { street: v }))}
            {field('ei_building', e.address.building, (v) => setE({}, { building: v }), { ltr: true })}
          </div>
        )}
        {x.issues.length > 0 && (
          <div className="banner warning stack" style={{ gap: 4 }}>
            <b>{t('ei_issues')}</b>
            <ul className="small" style={{ margin: 0, paddingInlineStart: 18 }}>{x.issues.map((i, n) => <li key={n}><span dir="ltr" className="num muted">{i.code}</span> {i.message}</li>)}</ul>
          </div>
        )}
        <h3 className="caption muted">{t('ei_credentials')}</h3>
        {x.authority === 'ZATCA' ? (
          <div className="form-grid">
            {field('ei_csid', x.zatca.csid ?? '', (v) => setX({ ...x, zatca: { ...x.zatca, csid: v } }), { ltr: true })}
            {field('ei_secret', x.zatca.secret ?? '', (v) => setX({ ...x, zatca: { ...x.zatca, secret: v } }), { ltr: true, type: 'password' })}
            <label className="lbl">{t('ei_env')}<select className="input" disabled={off} value={x.zatca.env ?? 'simulation'} onChange={(ev) => setX({ ...x, zatca: { ...x.zatca, env: ev.target.value } })}>
              <option value="simulation">Simulation</option><option value="core">Production</option></select></label>
          </div>
        ) : (
          <div className="form-grid">
            {field('ei_clientId', x.eta.client_id ?? '', (v) => setX({ ...x, eta: { ...x.eta, client_id: v } }), { ltr: true })}
            {field('ei_clientSecret', x.eta.client_secret ?? '', (v) => setX({ ...x, eta: { ...x.eta, client_secret: v } }), { ltr: true, type: 'password' })}
            <label className="lbl">{t('ei_env')}<select className="input" disabled={off} value={x.eta.env ?? 'preprod'} onChange={(ev) => setX({ ...x, eta: { ...x.eta, env: ev.target.value } })}>
              <option value="preprod">Pre-production</option><option value="prod">Production</option></select></label>
          </div>
        )}
      </>}
      <div className="row small muted"><span>{t('method')}:</span> {x.methods.map((m) => <span key={m} className="chip">{t(`m_${m}` as Key)}</span>)}</div>
      {x.authority && <button className="btn btn-ink" style={{ alignSelf: 'flex-start' }} disabled={off} onClick={save}>{t('save')}</button>}
    </section>
  );
}

export function EinvoiceQueueCard({ refresh = 0 }: { refresh?: number }) {
  const { t, fail, toast, money, locale, readOnly } = useApp();
  const [r, setR] = useState<{ items: Doc[]; counts: Record<string, number> } | null>(null);
  const [only, setOnly] = useState(false);
  const load = () => api(`/clinic/einvoices${only ? '?status=problems' : ''}`).then(setR).catch(fail);
  useEffect(() => { load(); }, [only, refresh]);
  if (!r) return null;
  const problems = (r.counts.rejected ?? 0) + (r.counts.pending ?? 0);
  const download = async (d: Doc) => {
    try {
      const body = await api<unknown>(`/clinic/einvoices/${d.id}/document`);
      const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: d.authority === 'ZATCA' ? 'application/xml' : 'application/json' }));
      a.download = `${d.number}.${d.authority === 'ZATCA' ? 'xml' : 'json'}`; a.click(); URL.revokeObjectURL(a.href);
    } catch (e) { fail(e); }
  };
  const resend = async (d: Doc) => {
    try { const x = await api<{ status: string }>(`/clinic/einvoices/${d.id}/resubmit`, { method: 'POST' }); toast(t(`eis_${x.status}` as Key)); setTimeout(load, 600); } catch (e) { fail(e); }
  };
  return (
    <section className="card c5 stack" id="einvoices" aria-labelledby="eiq-t">
      <div className="row">
        <div className="it"><Icon name="clinical-records" /></div>
        <h2 id="eiq-t" className="card-t grow">{t('ei_queue')}</h2>
        <div className="seg">
          <button className={!only ? 'on' : ''} onClick={() => setOnly(false)}>{t('all')}</button>
          <button className={only ? 'on' : ''} onClick={() => setOnly(true)}>{t('ei_problems')}{problems > 0 && ` (${problems})`}</button>
        </div>
      </div>
      <div className="row small">{Object.entries(r.counts).map(([s, n]) => <span key={s} className={`chip ${EI_TONE[s]}`}>{t(`eis_${s}` as Key)} {n}</span>)}</div>
      {r.items.length === 0 ? <div className="muted small">{t('ei_queueEmpty')}</div> : (
        <div className="rows small">{r.items.slice(0, 30).map((d) => (
          <div key={d.id} style={{ alignItems: 'flex-start' }}>
            <span className="grow">
              <b className="num">{d.number}</b> · {d.first_name} {d.last_name} <span className="muted num">#{d.icv}</span>
              <span className="muted" style={{ display: 'block' }}>{fmtDate(d.created_at, locale)} · {money(d.total)}{d.vat > 0 && ` · ${t('vatShort')} ${money(d.vat)}`}</span>
              {d.errors.length > 0 && <span style={{ display: 'block', color: 'var(--danger)' }}>{d.errors.map((e) => `${e.code}: ${e.message}`).join(' · ')}</span>}
              {d.status === 'rejected' && <span className="muted" style={{ display: 'block' }}>{t('ei_fixHint')}</span>}
            </span>
            <span className={`chip ${EI_TONE[d.status]}`}>{t(`eis_${d.status}` as Key)}</span>
            <button className="btn btn-sm btn-outline" title={t('ei_download')} aria-label={t('ei_download')} onClick={() => download(d)}><Icon name="download" size="sm" /></button>
            {!readOnly && (d.status === 'rejected' || d.status === 'pending') && <button className="btn btn-sm btn-ink" onClick={() => resend(d)}>{t('ei_resubmit')}</button>}
          </div>
        ))}</div>
      )}
    </section>
  );
}
