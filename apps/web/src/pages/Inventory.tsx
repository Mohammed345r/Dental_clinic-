/** Inventory & warehouse (FR-INV-01..03): stock here and in the central warehouse, receive, transfer, count, alerts, bills of materials. */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog, PageTop } from '../Shell';

interface Item {
  id: string; sku: string; name_ar: string; name_en: string; unit: string; reorder_level: number;
  here: number; central: number; value_here: number; next_expiry: string | null; expiring_qty: number; low: boolean; short: boolean;
}
interface Alerts {
  low: { id: string; sku: string; name_ar: string; name_en: string; unit: string; reorder_level: number; here: number }[];
  expiring: { batch_id: string; id: string; name_ar: string; name_en: string; unit: string; batch_no: string | null; expires_on: string; qty: number; expired: boolean }[];
}
interface Procedure { id: string; code: string; name_ar: string; name_en: string; category: string }
type Act = 'receive' | 'transfer' | 'count' | 'item' | 'writeoff';

/** Known unit codes read in the clinic's language; anything typed by hand shows as is. */
export function useUnit() {
  const { t } = useApp();
  return (u: string) => { const k = `u_${u}` as Key; const v = t(k); return v === k ? u : v; };
}

export function InventoryPage() {
  const un = useUnit();
  const { me, t, pick, money, fail, toast, readOnly, locale } = useApp();
  const [items, setItems] = useState<Item[] | null>(null);
  const [alerts, setAlerts] = useState<Alerts | null>(null);
  const [tab, setTab] = useState<'stock' | 'alerts' | 'bom'>('stock');
  const [act, setAct] = useState<{ kind: Act; item?: Item } | null>(null);
  const [open, setOpen] = useState<Item | null>(null);
  const [q, setQ] = useState('');

  const load = () => Promise.all([api<Item[]>('/clinic/inventory/items').then(setItems), api<Alerts>('/clinic/inventory/alerts').then(setAlerts)]).catch(fail);
  useEffect(() => { load(); }, [me!.branch.id]);
  async function post(path: string, body: unknown) {
    try { await api(path, { method: 'POST', body }); toast(t('saved')); setAct(null); load(); return true; } catch (e) { fail(e); return false; }
  }

  const shown = (items ?? []).filter((i) => !q || `${i.sku} ${i.name_ar} ${i.name_en}`.toLowerCase().includes(q.toLowerCase()));
  const nAlerts = (alerts?.low.length ?? 0) + (alerts?.expiring.length ?? 0);
  const value = (items ?? []).reduce((s, i) => s + i.value_here, 0);

  return (
    <>
      <PageTop title={t('inventory')} sub={`${me!.branch.name} · ${t('stockValue')} ${money(value)}`}
        action={!readOnly && <div className="row">
          <button className="btn btn-outline" onClick={() => setAct({ kind: 'count' })}>{t('stockCount')}</button>
          <button className="btn btn-outline" onClick={() => setAct({ kind: 'transfer' })}>{t('transfer')}</button>
          <button className="btn btn-ink" onClick={() => setAct({ kind: 'receive' })}><Icon name="plus" size="sm" />{t('receiveStock')}</button>
        </div>} />

      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        <button role="tab" aria-selected={tab === 'stock'} className={tab === 'stock' ? 'on' : ''} onClick={() => setTab('stock')}>{t('stock')}</button>
        <button role="tab" aria-selected={tab === 'alerts'} className={tab === 'alerts' ? 'on' : ''} onClick={() => setTab('alerts')}>{t('alerts')}{nAlerts > 0 && <> · <span className="num">{nAlerts}</span></>}</button>
        <button role="tab" aria-selected={tab === 'bom'} className={tab === 'bom' ? 'on' : ''} onClick={() => setTab('bom')}>{t('bom')}</button>
      </div>

      {tab === 'stock' && (
        <section className="card stack">
          <div className="row">
            <form className="field grow" role="search" onSubmit={(e) => e.preventDefault()}>
              <Icon name="search" size="sm" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('searchItems')} aria-label={t('searchItems')} />
            </form>
            {!readOnly && <button className="btn btn-outline" onClick={() => setAct({ kind: 'item' })}><Icon name="plus" size="sm" />{t('newItem')}</button>}
          </div>
          {items && (
            <table className="tbl">
              <thead><tr><th>{t('item')}</th><th className="end">{t('hereStock')}</th><th className="end">{t('centralStock')}</th><th className="end">{t('reorderLevel')}</th><th>{t('nextExpiry')}</th><th className="end">{t('value')}</th></tr></thead>
              <tbody>{shown.map((i) => (
                <tr key={i.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(i)}>
                  <td><b>{pick(i)}</b> <span className="muted small ltr">{i.sku}</span>
                    {i.short ? <span className="chip chip-danger" style={{ marginInlineStart: 6 }}>{t('shortage')}</span>
                      : i.low ? <span className="chip chip-warning" style={{ marginInlineStart: 6 }}>{t('lowStock')}</span> : null}</td>
                  <td className="end num"><b>{i.here}</b> <span className="muted small">{un(i.unit)}</span></td>
                  <td className="end num muted">{i.central}</td>
                  <td className="end num muted">{i.reorder_level}</td>
                  <td className="small">{i.next_expiry ? <span className={i.expiring_qty > 0 ? 'chip chip-warning' : ''}>{fmtDate(i.next_expiry, locale)}</span> : '—'}</td>
                  <td className="end num">{money(i.value_here)}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'alerts' && alerts && (
        <div className="grid">
          <section className="card stack" style={{ gridColumn: 'span 6' }}>
            <h2 className="card-t">{t('lowStock')}</h2>
            {alerts.low.length === 0 ? <div className="muted small">{t('noAlerts')}</div> : (
              <div className="rows">{alerts.low.map((a) => (
                <div key={a.id}><span className="grow"><b>{pick(a)}</b><span className="muted small" style={{ display: 'block' }}>{t('reorderLevel')} <span className="num">{a.reorder_level}</span> {un(a.unit)}</span></span>
                  <b className="num" style={{ color: a.here < 0 ? 'var(--danger)' : 'var(--warning)' }}>{a.here} {un(a.unit)}</b>
                  {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => setAct({ kind: 'receive', item: items?.find((i) => i.id === a.id) })}>{t('receiveStock')}</button>}</div>
              ))}</div>
            )}
          </section>
          <section className="card stack" style={{ gridColumn: 'span 6' }}>
            <h2 className="card-t">{t('expiringSoon')}</h2>
            {alerts.expiring.length === 0 ? <div className="muted small">{t('noAlerts')}</div> : (
              <div className="rows">{alerts.expiring.map((a) => (
                <div key={a.batch_id}><span className="grow"><b>{pick(a)}</b><span className="muted small" style={{ display: 'block' }}>{a.batch_no ?? '—'} · <span className="num">{a.qty}</span> {un(a.unit)}</span></span>
                  <span className={`chip ${a.expired ? 'chip-danger' : 'chip-warning'}`}>{a.expired ? t('expired') : fmtDate(a.expires_on, locale)}</span>
                  {!readOnly && <button className="btn btn-sm btn-outline" onClick={() => setAct({ kind: 'writeoff', item: items?.find((i) => i.id === a.id) })}>{t('writeOff')}</button>}</div>
              ))}</div>
            )}
          </section>
        </div>
      )}

      {tab === 'bom' && items && <BomEditor items={items} />}

      {open && <ItemDialog item={open} onClose={() => setOpen(null)} onAct={(kind) => { setAct({ kind, item: open }); setOpen(null); }} />}
      {act?.kind === 'receive' && <ReceiveDialog items={items ?? []} item={act.item} onClose={() => setAct(null)} onSubmit={(b) => post('/clinic/inventory/receive', b)} />}
      {act?.kind === 'transfer' && <TransferDialog items={items ?? []} item={act.item} onClose={() => setAct(null)} onSubmit={(b) => post('/clinic/inventory/transfers', b)} />}
      {act?.kind === 'writeoff' && act.item && <WriteOffDialog item={act.item} onClose={() => setAct(null)} onSubmit={(b) => post('/clinic/inventory/write-offs', b)} />}
      {act?.kind === 'count' && <CountDialog items={items ?? []} onClose={() => setAct(null)} onSubmit={(b) => post('/clinic/inventory/counts', b)} />}
      {act?.kind === 'item' && <ItemForm onClose={() => setAct(null)} onSubmit={(b) => post('/clinic/inventory/items', b)} />}
    </>
  );
}

/** "Here", another branch, or the central warehouse. */
function PlaceSelect({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const { me, t } = useApp();
  return (
    <label className="lbl grow">{label}
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        {me!.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        <option value="central">{t('centralWarehouse')}</option>
      </select>
    </label>
  );
}

function ItemSelect({ items, value, onChange }: { items: Item[]; value: string; onChange: (v: string) => void }) {
  const { t, pick } = useApp();
  return (
    <label className="lbl">{t('item')}
      <select className="input" required value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>—</option>
        {items.map((i) => <option key={i.id} value={i.id}>{pick(i)} · {i.sku}</option>)}
      </select>
    </label>
  );
}

function FormDialog({ title, onClose, onSubmit, children, submit }: { title: string; onClose: () => void; onSubmit: () => Promise<unknown>; children: ReactNode; submit: string }) {
  const { t } = useApp();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="stack" onSubmit={async (e: FormEvent) => { e.preventDefault(); setBusy(true); try { await onSubmit(); } finally { setBusy(false); } }}>
        {children}
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink" disabled={busy}>{submit}</button></div>
      </form>
    </Dialog>
  );
}

function ReceiveDialog({ items, item, onClose, onSubmit }: { items: Item[]; item?: Item; onClose: () => void; onSubmit: (b: unknown) => Promise<boolean> }) {
  const { me, t } = useApp();
  const [f, setF] = useState({ item_id: item?.id ?? '', place: me!.branch.id, qty: 1, unit_cost: 0, batch_no: '', expires_on: '' });
  return (
    <FormDialog title={t('receiveStock')} onClose={onClose} submit={t('receiveStock')}
      onSubmit={() => onSubmit({ ...f, batch_no: f.batch_no || undefined, expires_on: f.expires_on || undefined })}>
      <ItemSelect items={items} value={f.item_id} onChange={(v) => setF({ ...f, item_id: v })} />
      <div className="row"><PlaceSelect label={t('receiveInto')} value={f.place} onChange={(v) => setF({ ...f, place: v })} /></div>
      <div className="row">
        <label className="lbl grow">{t('quantity')}<input className="input" type="number" min={0.01} step="any" required value={f.qty} onChange={(e) => setF({ ...f, qty: Number(e.target.value) })} /></label>
        <label className="lbl grow">{t('unitCost')}<input className="input" type="number" min={0} step="any" required value={f.unit_cost} onChange={(e) => setF({ ...f, unit_cost: Number(e.target.value) })} /></label>
      </div>
      <div className="row">
        <label className="lbl grow">{t('batchNo')}<input className="input ltr" value={f.batch_no} onChange={(e) => setF({ ...f, batch_no: e.target.value })} /></label>
        <label className="lbl grow">{t('expiresOn')}<input className="input" type="date" value={f.expires_on} onChange={(e) => setF({ ...f, expires_on: e.target.value })} /></label>
      </div>
    </FormDialog>
  );
}

function TransferDialog({ items, item, onClose, onSubmit }: { items: Item[]; item?: Item; onClose: () => void; onSubmit: (b: unknown) => Promise<boolean> }) {
  const { me, t } = useApp();
  const [f, setF] = useState({ item_id: item?.id ?? '', from: 'central', to: me!.branch.id, qty: 1, note: '' });
  return (
    <FormDialog title={t('transfer')} onClose={onClose} submit={t('transfer')} onSubmit={() => onSubmit({ ...f, note: f.note || undefined })}>
      <ItemSelect items={items} value={f.item_id} onChange={(v) => setF({ ...f, item_id: v })} />
      <div className="row">
        <PlaceSelect label={t('from')} value={f.from} onChange={(v) => setF({ ...f, from: v })} />
        <PlaceSelect label={t('to')} value={f.to} onChange={(v) => setF({ ...f, to: v })} />
      </div>
      <label className="lbl">{t('quantity')}<input className="input" type="number" min={0.01} step="any" required value={f.qty} onChange={(e) => setF({ ...f, qty: Number(e.target.value) })} /></label>
      <p className="caption muted">{t('transferHint')}</p>
    </FormDialog>
  );
}

function WriteOffDialog({ item, onClose, onSubmit }: { item: Item; onClose: () => void; onSubmit: (b: unknown) => Promise<boolean> }) {
  const { t, pick } = useApp();
  const [f, setF] = useState({ qty: Math.max(0, item.expiring_qty || 1), note: '' });
  return (
    <FormDialog title={`${t('writeOff')} · ${pick(item)}`} onClose={onClose} submit={t('writeOff')} onSubmit={() => onSubmit({ item_id: item.id, ...f })}>
      <label className="lbl">{t('quantity')}<input className="input" type="number" min={0.01} step="any" required value={f.qty} onChange={(e) => setF({ ...f, qty: Number(e.target.value) })} /></label>
      <label className="lbl">{t('reason')}<input className="input" required minLength={3} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
    </FormDialog>
  );
}

function CountDialog({ items, onClose, onSubmit }: { items: Item[]; onClose: () => void; onSubmit: (b: unknown) => Promise<boolean> }) {
  const un = useUnit();
  const { t, pick } = useApp();
  const [counted, setCounted] = useState<Record<string, string>>({});
  const lines = Object.entries(counted).filter(([, v]) => v !== '').map(([item_id, v]) => ({ item_id, counted: Number(v) }));
  return (
    <FormDialog title={t('stockCount')} onClose={onClose} submit={`${t('saveCount')} (${lines.length})`} onSubmit={() => (lines.length ? onSubmit({ lines }) : Promise.resolve(false))}>
      <p className="caption muted">{t('countHint')}</p>
      <div className="rows" style={{ maxHeight: 420, overflow: 'auto' }}>{items.map((i) => (
        <div key={i.id}><span className="grow">{pick(i)} <span className="muted small">· {t('expected')} <span className="num">{i.here}</span> {un(i.unit)}</span></span>
          <input className="input num" style={{ width: 110 }} type="number" min={0} step="any" aria-label={pick(i)} value={counted[i.id] ?? ''}
            onChange={(e) => setCounted({ ...counted, [i.id]: e.target.value })} /></div>
      ))}</div>
    </FormDialog>
  );
}

function ItemForm({ onClose, onSubmit }: { onClose: () => void; onSubmit: (b: unknown) => Promise<boolean> }) {
  const { t } = useApp();
  const [f, setF] = useState({ sku: '', name_ar: '', name_en: '', unit: 'pcs', reorder_level: 0 });
  return (
    <FormDialog title={t('newItem')} onClose={onClose} submit={t('save')} onSubmit={() => onSubmit(f)}>
      <div className="row">
        <label className="lbl grow">{t('itemCode')}<input className="input ltr" required value={f.sku} onChange={(e) => setF({ ...f, sku: e.target.value })} /></label>
        <label className="lbl grow">{t('unit')}<input className="input" required value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} /></label>
      </div>
      <label className="lbl">{t('nameAr')}<input className="input" required value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} /></label>
      <label className="lbl">{t('nameEn')}<input className="input ltr" required value={f.name_en} onChange={(e) => setF({ ...f, name_en: e.target.value })} /></label>
      <label className="lbl">{t('reorderLevel')}<input className="input" type="number" min={0} step="any" value={f.reorder_level} onChange={(e) => setF({ ...f, reorder_level: Number(e.target.value) })} /></label>
    </FormDialog>
  );
}

/** Batches and recent movements of one item. */
function ItemDialog({ item, onClose, onAct }: { item: Item; onClose: () => void; onAct: (k: Act) => void }) {
  const un = useUnit();
  const { t, pick, locale, money, fail, readOnly } = useApp();
  const [b, setB] = useState<{ on_hand: { qty: number; shortage: number }; batches: { id: string; batch_no: string | null; expires_on: string | null; unit_cost: number; qty: number }[] } | null>(null);
  const [mv, setMv] = useState<{ id: string; kind: string; qty: number; created_at: string; by_name: string | null; place_name: string | null; charge_description: string | null; charge_tooth: string | null; note: string | null }[]>([]);
  useEffect(() => {
    api<typeof b>(`/clinic/inventory/items/${item.id}/batches`).then(setB).catch(fail);
    api<typeof mv>(`/clinic/inventory/items/${item.id}/movements`).then(setMv).catch(fail);
  }, [item.id]);
  return (
    <Dialog title={`${pick(item)} · ${item.sku}`} onClose={onClose} wide>
      <div className="stack">
        {b && b.on_hand.shortage > 0 && <div className="banner warning">{t('shortageNote')} <b className="num">{b.on_hand.shortage}</b> {un(item.unit)}</div>}
        <h3>{t('batches')}</h3>
        {!b || b.batches.length === 0 ? <div className="muted small">{t('noBatches')}</div> : (
          <table className="tbl"><thead><tr><th>{t('batchNo')}</th><th>{t('expiresOn')}</th><th className="end">{t('quantity')}</th><th className="end">{t('unitCost')}</th></tr></thead>
            <tbody>{b.batches.map((x) => <tr key={x.id}><td className="ltr">{x.batch_no ?? '—'}</td><td>{x.expires_on ? fmtDate(x.expires_on, locale) : '—'}</td><td className="end num">{x.qty}</td><td className="end num">{money(x.unit_cost)}</td></tr>)}</tbody></table>
        )}
        <h3>{t('movements')}</h3>
        <div className="rows small" style={{ maxHeight: 300, overflow: 'auto' }}>{mv.map((m) => (
          <div key={m.id}><span className="grow">{t(`mv_${m.kind}` as Key)}{m.charge_description && <> · {m.charge_description}{m.charge_tooth && <span className="num"> {m.charge_tooth}</span>}</>}
            <span className="muted" style={{ display: 'block' }}>{fmtDate(m.created_at, locale)} · {m.place_name ?? t('centralWarehouse')}{m.by_name && <> · {m.by_name}</>}{m.note && <> · {m.note}</>}</span></span>
            <b className="num" dir="ltr" style={{ color: m.qty > 0 ? 'var(--success)' : undefined }}>{m.qty > 0 ? '+' : ''}{m.qty}</b></div>
        ))}</div>
        {!readOnly && <div className="acts">
          <button className="btn btn-outline" onClick={() => onAct('writeoff')}>{t('writeOff')}</button>
          <button className="btn btn-outline" onClick={() => onAct('transfer')}>{t('transfer')}</button>
          <button className="btn btn-ink" onClick={() => onAct('receive')}>{t('receiveStock')}</button>
        </div>}
      </div>
    </Dialog>
  );
}

/** What each procedure uses (FR-INV-02). */
function BomEditor({ items }: { items: Item[] }) {
  const un = useUnit();
  const { t, pick, fail, toast, readOnly } = useApp();
  const [procs, setProcs] = useState<Procedure[]>([]);
  const [sel, setSel] = useState('');
  const [lines, setLines] = useState<{ item_id: string; qty: number }[]>([]);
  useEffect(() => { api<Procedure[]>('/clinic/procedures').then((p) => { setProcs(p); if (p[0]) setSel(p[0].id); }).catch(fail); }, []);
  useEffect(() => { if (sel) api<{ item_id: string; qty: number }[]>(`/clinic/procedures/${sel}/materials`).then((r) => setLines(r.map(({ item_id, qty }) => ({ item_id, qty })))).catch(fail); }, [sel]);
  async function save() {
    try { await api(`/clinic/procedures/${sel}/materials`, { method: 'PUT', body: { materials: lines.filter((l) => l.item_id && l.qty > 0) } }); toast(t('saved')); } catch (e) { fail(e); }
  }
  return (
    <div className="grid">
      <section className="card stack" style={{ gridColumn: 'span 4', alignSelf: 'start' }}>
        <h2 className="card-t">{t('procedures')}</h2>
        <div className="rows">{procs.map((p) => (
          <button key={p.id} className={`qi ${p.id === sel ? 'on' : ''}`} onClick={() => setSel(p.id)}><span className="grow" style={{ textAlign: 'start' }}>{pick(p)}</span><span className="muted small ltr">{p.code}</span></button>
        ))}</div>
      </section>
      <section className="card stack" style={{ gridColumn: 'span 8', alignSelf: 'start' }}>
        <h2 className="card-t">{t('bomFor')} {pick(procs.find((p) => p.id === sel))}</h2>
        <p className="caption muted">{t('bomHint')}</p>
        {lines.map((l, i) => (
          <div key={i} className="row">
            <select className="input grow" value={l.item_id} disabled={readOnly} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, item_id: e.target.value } : x)))}>
              <option value="">—</option>{items.map((it) => <option key={it.id} value={it.id}>{pick(it)} ({un(it.unit)})</option>)}
            </select>
            <input className="input num" style={{ width: 110 }} type="number" min={0.01} step="any" value={l.qty} disabled={readOnly} aria-label={t('quantity')}
              onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: Number(e.target.value) } : x)))} />
            {!readOnly && <button className="btn btn-sm btn-outline" aria-label={t('remove')} onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button>}
          </div>
        ))}
        {!readOnly && <div className="row">
          <button className="btn btn-sm btn-outline" onClick={() => setLines([...lines, { item_id: '', qty: 1 }])}><Icon name="plus" size="sm" />{t('addMaterial')}</button>
          <span className="grow" />
          <button className="btn btn-ink" onClick={save}>{t('save')}</button>
        </div>}
      </section>
    </div>
  );
}
