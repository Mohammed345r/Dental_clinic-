/** Supplies marketplace (OPS-MKT, FR-MKT-01..04; GTM-SUPPLY): catalog and cart, orders from draft to stock, auto-reorder within a budget. */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtTime, type Key } from '../i18n';
import { Icon } from '../icons';
import { Dialog, PageTop } from '../Shell';
import { useUnit } from './Inventory';

interface Product {
  id: string; sku: string; name_ar: string; name_en: string; category: string; unit: string; pack_size: number; pack_ar: string | null; pack_en: string | null;
  price: number; vendor_id: string; vendor_ar: string; vendor_en: string; vendor_kind: 'holool' | 'distributor'; delivery_days: number; item_id: string | null;
}
interface Vendor { id: string; name_ar: string; name_en: string; kind: 'holool' | 'distributor'; delivery_days: number; delivery_fee: number; min_order: number }
interface Catalog { currency: string; products: Product[]; vendors: Vendor[] }
interface OrderRow {
  id: string; number: string; status: string; source: string; subtotal: number; delivery_fee: number; credit_used: number; total: number; over_budget: boolean;
  branch_id: string | null; branch_name: string | null; vendor_ar: string; vendor_en: string; vendor_kind: string; lines: number; expected_on: string | null; tracking_ref: string | null; created_at: string;
}
interface Line { id: string; product_id: string; packs: number; unit_price: number; received_packs: number | null; batch_no: string | null; expires_on: string | null; sku: string; name_ar: string; name_en: string; unit: string; pack_size: number; pack_ar: string | null; pack_en: string | null }
interface Order extends Omit<OrderRow, 'lines'> {
  vendor_ar: string; vendor_en: string; min_order: number; delivery_days: number; carrier: string | null; note: string | null; approved_by_name: string | null; received_by_name: string | null;
  lines: Line[]; events: { id: number; kind: string; actor_kind: string; actor_name: string | null; detail: Record<string, unknown>; created_at: string }[];
}
interface Spend { currency: string; budget: number | null; spent: number; left: number | null; credit: number; credit_used: number; credit_left: number; free_delivery: boolean }
interface StockItem { id: string; sku: string; name_ar: string; name_en: string; unit: string; reorder_level: number; here: number; low: boolean; supply_product_id: string | null; auto_reorder: boolean; reorder_packs: number | null }

/** Catalog names come in both languages: the clinic's one, else the other. */
function useTwo() {
  const { locale } = useApp();
  return (ar: string | null, en: string | null) => (locale === 'ar' ? ar ?? en : en ?? ar) ?? '';
}

const STAGES = ['draft', 'approved', 'confirmed', 'shipped', 'delivered', 'received'] as const;
const ST_CHIP: Record<string, string> = { draft: 'chip-warning', approved: 'chip-blue', confirmed: 'chip-blue', shipped: 'chip-violet', delivered: 'chip-mint', received: 'chip-mint', cancelled: 'chip-danger' };

export function SuppliesPage() {
  const { t } = useApp();
  const [params, setParams] = useSearchParams();
  const view = (params.get('view') ?? 'catalog') as 'catalog' | 'orders' | 'auto';
  const openId = params.get('o');
  const set = (k: string, v: string | null) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); setParams(p, { replace: true }); };
  const [drafts, setDrafts] = useState(0);
  const [tick, setTick] = useState(0);
  useEffect(() => { api<{ drafts: number }>('/clinic/supplies/orders/count').then((c) => setDrafts(c.drafts)).catch(() => undefined); }, [tick]);
  const refresh = () => setTick((n) => n + 1);

  return (
    <>
      <PageTop title={t('supplies')} sub={t('sp_sub')} />
      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        {(['catalog', 'orders', 'auto'] as const).map((k) => (
          <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => set('view', k === 'catalog' ? null : k)}>
            {t(`sp_${k}` as Key)}{k === 'orders' && drafts > 0 && <> · <span className="num">{drafts}</span></>}
          </button>
        ))}
      </div>
      {view === 'catalog' && <CatalogView onOrdered={(id) => { refresh(); const p = new URLSearchParams({ view: 'orders', o: id }); setParams(p, { replace: true }); }} />}
      {view === 'orders' && <OrdersView tick={tick} onOpen={(id) => set('o', id)} />}
      {view === 'auto' && <AutoView onSwept={refresh} />}
      {openId && <OrderDialog id={openId} onClose={() => set('o', null)} onChanged={refresh} />}
    </>
  );
}

function VendorChip({ kind }: { kind: string }) {
  const { t } = useApp();
  return <span className={`chip ${kind === 'holool' ? 'chip-blue' : ''}`}>{t(kind === 'holool' ? 'sp_holool' : 'sp_distributor')}</span>;
}

function CatalogView({ onOrdered }: { onOrdered: (id: string) => void }) {
  const two = useTwo();
  const { t, money, fail, me, readOnly } = useApp();
  const un = useUnit();
  const [cat, setCat] = useState<Catalog | null>(null);
  const [q, setQ] = useState('');
  const [vendor, setVendor] = useState('');
  const [category, setCategory] = useState('');
  const [qty, setQty] = useState<Record<string, number>>({});
  const [cart, setCart] = useState<Record<string, number>>({});
  const [place, setPlace] = useState(me!.branch.id);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { api<Catalog>('/clinic/supplies/catalog').then(setCat).catch(fail); }, []);

  const cats = useMemo(() => [...new Set((cat?.products ?? []).map((p) => p.category))], [cat]);
  const shown = (cat?.products ?? []).filter((p) => (!vendor || p.vendor_id === vendor) && (!category || p.category === category)
    && (!q || `${p.sku} ${p.name_ar} ${p.name_en}`.toLowerCase().includes(q.toLowerCase())));
  const byId = new Map((cat?.products ?? []).map((p) => [p.id, p]));
  const groups = new Map<string, Product[]>();
  for (const id of Object.keys(cart)) { const p = byId.get(id); if (p) groups.set(p.vendor_id, [...(groups.get(p.vendor_id) ?? []), p]); }
  const catName = (c: string) => { const k = `cat_${c}` as Key; const v = t(k); return v === k ? c : v; };

  async function order(vendorId: string) {
    const lines = (groups.get(vendorId) ?? []).map((p) => ({ product_id: p.id, packs: cart[p.id] }));
    setBusy(vendorId);
    try {
      const o = await api<{ id: string }>('/clinic/supplies/orders', { method: 'POST', body: { place, lines } });
      setCart((c) => Object.fromEntries(Object.entries(c).filter(([id]) => byId.get(id)?.vendor_id !== vendorId)));
      onOrdered(o.id);
    } catch (e) { fail(e); } finally { setBusy(null); }
  }

  if (!cat) return <div className="card muted">…</div>;
  return (
    <div className="sp-layout">
      <section className="card" style={{ minWidth: 0 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--space-2)' }}>
          <input className="input grow" style={{ minWidth: 200 }} placeholder={t('sp_search')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('sp_search')} />
          <select className="input" value={vendor} onChange={(e) => setVendor(e.target.value)} aria-label={t('sp_vendor')} style={{ width: 'auto' }}>
            <option value="">{t('sp_allVendors')}</option>
            {cat.vendors.map((v) => <option key={v.id} value={v.id}>{two(v.name_ar, v.name_en)}</option>)}
          </select>
          <select className="input" value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t('ads_category')} style={{ width: 'auto' }}>
            <option value="">{t('sp_allCats')}</option>
            {cats.map((c) => <option key={c} value={c}>{catName(c)}</option>)}
          </select>
        </div>
        <table className="tbl">
          <thead><tr><th>{t('sp_product')}</th><th>{t('sp_vendor')}</th><th>{t('sp_price')}</th>{!readOnly && <th style={{ width: 150 }}>{t('sp_packs')}</th>}</tr></thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <td>
                  <div className="row" style={{ gap: 6 }}><b>{two(p.name_ar, p.name_en)}</b>{p.item_id && <span className="chip chip-mint">{t('sp_inStock')}</span>}</div>
                  <div className="caption muted"><span className="num" dir="ltr">{p.sku}</span> · {two(p.pack_ar, p.pack_en) ?? `${p.pack_size} ${un(p.unit)}`} · {catName(p.category)}</div>
                </td>
                <td><div className="row" style={{ gap: 6, flexWrap: 'wrap' }}><span>{two(p.vendor_ar, p.vendor_en)}</span><VendorChip kind={p.vendor_kind} /></div>
                  <div className="caption muted">{t('sp_days').replace('{n}', String(p.delivery_days))}</div></td>
                <td><b className="num">{money(p.price)}</b><div className="caption muted num">{money(p.price / p.pack_size)} {t('sp_perUnit')}</div></td>
                {!readOnly && <td>
                  <div className="row" style={{ gap: 6 }}>
                    <input className="input num" type="number" min={1} step={1} style={{ width: 64 }} aria-label={t('sp_packs')} value={qty[p.id] ?? 1} onChange={(e) => setQty({ ...qty, [p.id]: Math.max(1, Number(e.target.value) || 1) })} />
                    <button className="btn btn-sm btn-outline" onClick={() => setCart({ ...cart, [p.id]: (cart[p.id] ?? 0) + (qty[p.id] ?? 1) })}><Icon name="plus" size="sm" />{t('sp_add')}</button>
                  </div>
                </td>}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {!readOnly && <aside className="card sp-cart">
        <div className="row"><h2 className="card-t grow">{t('sp_cart')}</h2><Icon name="supplies" /></div>
        {groups.size === 0 && <p className="caption muted" style={{ margin: 0 }}>{t('sp_cartEmpty')}</p>}
        {groups.size > 0 && <label className="lbl">{t('sp_deliverTo')}
          <select className="input" value={place} onChange={(e) => setPlace(e.target.value)}>
            {me!.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            {me!.user.is_owner && <option value="central">{t('sp_central')}</option>}
          </select></label>}
        {[...groups].map(([vid, ps]) => {
          const v = cat.vendors.find((x) => x.id === vid)!;
          const sub = ps.reduce((s, p) => s + p.price * cart[p.id], 0);
          return (
            <div key={vid} className="sp-cart-group">
              <div className="row" style={{ gap: 6 }}><b className="grow">{two(v.name_ar, v.name_en)}</b><VendorChip kind={v.kind} /></div>
              <ul className="sp-cart-lines">
                {ps.map((p) => (
                  <li key={p.id} className="row">
                    <span className="grow ellipsis">{two(p.name_ar, p.name_en)}</span>
                    <span className="num muted">× {cart[p.id]}</span>
                    <b className="num">{money(p.price * cart[p.id])}</b>
                    <button className="btn btn-sm" aria-label={t('sp_remove')} onClick={() => setCart(Object.fromEntries(Object.entries(cart).filter(([id]) => id !== p.id)))}>×</button>
                  </li>
                ))}
              </ul>
              <div className="row caption muted"><span className="grow">{t('sp_subtotal')}</span><span className="num">{money(sub)}</span></div>
              {v.min_order > 0 && <div className={`caption ${sub < v.min_order ? 'danger-t' : 'muted'}`}>{t('sp_minOrder').replace('{m}', money(v.min_order))}</div>}
              <button className="btn btn-ink btn-sm" disabled={busy === vid} onClick={() => order(vid)}>{t('sp_makeDraft')}</button>
            </div>
          );
        })}
      </aside>}
    </div>
  );
}

function OrdersView({ tick, onOpen }: { tick: number; onOpen: (id: string) => void }) {
  const two = useTwo();
  const { t, money, fail, locale } = useApp();
  const [status, setStatus] = useState<'open' | 'draft' | 'received' | 'cancelled' | 'all'>('open');
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  useEffect(() => { api<OrderRow[]>(`/clinic/supplies/orders?status=${status}`).then(setRows).catch(fail); }, [status, tick]);
  return (
    <section className="card">
      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        {(['open', 'draft', 'received', 'cancelled', 'all'] as const).map((s) => (
          <button key={s} role="tab" aria-selected={status === s} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>
            {t(s === 'open' ? 'sp_open' : s === 'all' ? 'sp_all' : `sp_st_${s}` as Key)}
          </button>
        ))}
      </div>
      {rows && rows.length === 0 && <p className="muted" style={{ margin: 0 }}>{t('sp_none')}</p>}
      {rows && rows.length > 0 && <table className="tbl">
        <thead><tr><th>{t('sp_number')}</th><th>{t('sp_vendor')}</th><th>{t('sp_place')}</th><th>{t('status')}</th><th>{t('sp_lines')}</th><th>{t('sp_total')}</th><th>{t('sp_expected')}</th></tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id} className="clickable" onClick={() => onOpen(o.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onOpen(o.id)}>
              <td><b className="num" dir="ltr">{o.number}</b><div className="caption muted">{fmtDate(o.created_at, locale)} · {t(`sp_src_${o.source}` as Key)}</div></td>
              <td>{two(o.vendor_ar, o.vendor_en)}</td>
              <td>{o.branch_name ?? t('sp_central')}</td>
              <td><div className="row" style={{ gap: 6, flexWrap: 'wrap' }}><span className={`chip ${ST_CHIP[o.status]}`}>{t(`sp_st_${o.status}` as Key)}</span>{o.over_budget && o.status === 'draft' && <span className="chip chip-danger">{t('sp_overBudget')}</span>}</div></td>
              <td className="num">{o.lines}</td>
              <td className="num"><b>{money(o.total)}</b></td>
              <td className="caption">{o.expected_on ? fmtDate(o.expected_on, locale) : '—'}{o.tracking_ref && <div className="muted num" dir="ltr">{o.tracking_ref}</div>}</td>
            </tr>
          ))}
        </tbody>
      </table>}
    </section>
  );
}

function OrderDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const two = useTwo();
  const { t, money, fail, toast, me, locale, readOnly } = useApp();
  const un = useUnit();
  const [o, setO] = useState<Order | null>(null);
  const [packs, setPacks] = useState<Record<string, number>>({});
  const [recv, setRecv] = useState<Record<string, { packs: number; batch_no: string; expires_on: string }> | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<Order>(`/clinic/supplies/orders/${id}`).then((x) => { setO(x); setPacks(Object.fromEntries(x.lines.map((l) => [l.product_id, l.packs]))); }).catch((e) => { fail(e); onClose(); });
  useEffect(() => { load(); }, [id]);

  async function act(path: string, body?: unknown) {
    setBusy(true);
    try { setO(await api<Order>(`/clinic/supplies/orders/${id}${path}`, { method: path ? 'POST' : 'PATCH', body: body ?? {} })); toast(t('saved')); onChanged(); setRecv(null); setCancelling(false); }
    catch (e) { fail(e); } finally { setBusy(false); }
  }
  if (!o) return <Dialog title="…" onClose={onClose}><p className="muted">…</p></Dialog>;
  const draft = o.status === 'draft';
  const changed = draft && o.lines.some((l) => packs[l.product_id] !== l.packs);
  const receivable = ['approved', 'confirmed', 'shipped', 'delivered'].includes(o.status);
  const stage = STAGES.indexOf(o.status as typeof STAGES[number]);
  const who = (e: Order['events'][number]) => e.actor_kind === 'system' ? t('sp_system') : e.actor_kind === 'admin' ? t('sp_logistics') : e.actor_name ?? '';

  return (
    <Dialog title={`${t('sp_number')} ${o.number}`} onClose={onClose} wide>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <span className={`chip ${ST_CHIP[o.status]}`}>{t(`sp_st_${o.status}` as Key)}</span>
        <span className="chip">{t(`sp_src_${o.source}` as Key)}</span>
        <span className="grow" />
        <span className="small"><b>{two(o.vendor_ar, o.vendor_en)}</b> · {t('sp_deliverTo')} {o.branch_name ?? t('sp_central')}</span>
      </div>
      {o.status !== 'cancelled' && <ol className="lab-track" aria-label={t('status')}>
        {STAGES.map((s, i) => <li key={s} className={`${i < stage ? 'done' : ''} ${i === stage ? 'on done' : ''}`}>{t(`sp_st_${s}` as Key)}</li>)}
      </ol>}
      {(o.tracking_ref || o.expected_on) && <p className="small" style={{ margin: 0 }}>
        {o.expected_on && <>{t('sp_expected')}: <b>{fmtDate(o.expected_on, locale)}</b> </>}
        {o.tracking_ref && <>· {o.carrier} <span className="num" dir="ltr">{o.tracking_ref}</span></>}
      </p>}
      {draft && o.over_budget && <div className="banner warning"><Icon name="notifications" size="sm" />{t('sp_overBudgetHint')}</div>}
      {recv && <p className="caption muted" style={{ margin: 0 }}>{t('sp_receiveHint')}</p>}

      <table className="tbl">
        <thead><tr><th>{t('sp_product')}</th><th>{t('sp_packs')}</th><th>{t('sp_price')}</th><th>{t('sp_total')}</th>{(recv || o.status === 'received') && <><th>{t('sp_received')}</th><th>{t('sp_batch')}</th><th>{t('sp_expiry')}</th></>}</tr></thead>
        <tbody>
          {o.lines.map((l) => {
            const r = recv?.[l.id];
            return (
              <tr key={l.id}>
                <td><b>{two(l.name_ar, l.name_en)}</b><div className="caption muted">{two(l.pack_ar, l.pack_en) ?? `${l.pack_size} ${un(l.unit)}`}</div></td>
                <td>{draft && !readOnly
                  ? <input className="input num" type="number" min={1} style={{ width: 72 }} aria-label={t('sp_packs')} value={packs[l.product_id] ?? l.packs} onChange={(e) => setPacks({ ...packs, [l.product_id]: Math.max(1, Number(e.target.value) || 1) })} />
                  : <span className="num">{l.packs}</span>}</td>
                <td className="num">{money(l.unit_price)}</td>
                <td className="num">{money(l.unit_price * (packs[l.product_id] ?? l.packs))}</td>
                {r && <>
                  <td><input className="input num" type="number" min={0} style={{ width: 72 }} aria-label={t('sp_received')} value={r.packs} onChange={(e) => setRecv({ ...recv!, [l.id]: { ...r, packs: Math.max(0, Number(e.target.value) || 0) } })} /></td>
                  <td><input className="input" style={{ width: 110 }} aria-label={t('sp_batch')} value={r.batch_no} onChange={(e) => setRecv({ ...recv!, [l.id]: { ...r, batch_no: e.target.value } })} /></td>
                  <td><input className="input" type="date" aria-label={t('sp_expiry')} value={r.expires_on} onChange={(e) => setRecv({ ...recv!, [l.id]: { ...r, expires_on: e.target.value } })} /></td>
                </>}
                {!r && o.status === 'received' && <><td className="num">{l.received_packs}</td><td className="num" dir="ltr">{l.batch_no ?? '—'}</td><td>{l.expires_on ? fmtDate(l.expires_on, locale) : '—'}</td></>}
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="sp-sum">
        <div className="row"><span className="grow muted">{t('sp_subtotal')}</span><span className="num">{money(o.subtotal)}</span></div>
        <div className="row"><span className="grow muted">{t('sp_delivery')}</span><span className="num">{o.delivery_fee ? money(o.delivery_fee) : t('sp_freeDelivery')}</span></div>
        {o.credit_used > 0 && <div className="row"><span className="grow muted">{t('sp_credit')}</span><span className="num">− {money(o.credit_used)}</span></div>}
        <div className="row"><b className="grow">{t('sp_total')}</b><b className="num">{money(o.total)}</b></div>
      </div>

      {cancelling && <label className="lbl">{t('sp_cancelReason')}<input className="input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></label>}

      {!readOnly && <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--space-2)' }}>
        {['draft', 'approved', 'confirmed'].includes(o.status) && (cancelling
          ? <button className="btn btn-outline danger-t" disabled={busy || reason.trim().length < 2} onClick={() => act('/cancel', { reason })}>{t('sp_cancel')}</button>
          : <button className="btn btn-outline" onClick={() => setCancelling(true)}>{t('sp_cancel')}</button>)}
        <span className="grow" />
        {draft && changed && <button className="btn btn-outline" disabled={busy} onClick={() => act('', { lines: o.lines.map((l) => ({ product_id: l.product_id, packs: packs[l.product_id] })) })}>{t('sp_saveLines')}</button>}
        {draft && !changed && <button className="btn btn-ink" disabled={busy || (o.over_budget && !me!.user.is_owner)} onClick={() => act('/approve')}><Icon name="check" size="sm" />{t('sp_approve')}</button>}
        {receivable && !recv && <button className="btn btn-ink" onClick={() => setRecv(Object.fromEntries(o.lines.map((l) => [l.id, { packs: l.packs, batch_no: '', expires_on: '' }])))}><Icon name="inventory" size="sm" />{t('sp_receive')}</button>}
        {recv && <button className="btn btn-ink" disabled={busy} onClick={() => act('/receive', { lines: o.lines.map((l) => ({ line_id: l.id, packs: recv[l.id].packs, batch_no: recv[l.id].batch_no || null, expires_on: recv[l.id].expires_on || null })) })}><Icon name="check" size="sm" />{t('sp_receive')}</button>}
      </div>}

      <h3 className="card-t" style={{ fontSize: 16 }}>{t('sp_history')}</h3>
      <ul className="sp-events">
        {o.events.map((e) => (
          <li key={e.id}><b>{t(`sp_ev_${e.kind}` as Key)}</b> <span className="muted">· {who(e)} · {fmtDate(e.created_at, locale)} {fmtTime(e.created_at, locale, me!.branch.timezone)}</span>
            {typeof e.detail.reason === 'string' && <div className="caption muted">{e.detail.reason}</div>}</li>
        ))}
      </ul>
    </Dialog>
  );
}

function AutoView({ onSwept }: { onSwept: () => void }) {
  const two = useTwo();
  const { t, money, fail, toast, me, readOnly } = useApp();
  const un = useUnit();
  const [spend, setSpend] = useState<Spend | null>(null);
  const [items, setItems] = useState<StockItem[] | null>(null);
  const [cat, setCat] = useState<Catalog | null>(null);
  const [edit, setEdit] = useState<Record<string, { supply_product_id: string | null; auto_reorder: boolean; reorder_packs: number | null }>>({});
  const [budget, setBudget] = useState('');
  const owner = me!.user.is_owner;
  const load = () => Promise.all([
    api<Spend>('/clinic/supplies/settings').then((s) => { setSpend(s); setBudget(s.budget == null ? '' : String(s.budget)); }),
    api<StockItem[]>('/clinic/inventory/items').then(setItems),
    api<Catalog>('/clinic/supplies/catalog').then(setCat),
  ]).catch(fail);
  useEffect(() => { load(); }, []);

  async function saveBudget() {
    try { setSpend(await api<Spend>('/clinic/supplies/settings', { method: 'PUT', body: { monthly_budget: budget === '' ? null : Number(budget) } })); toast(t('saved')); } catch (e) { fail(e); }
  }
  async function saveItem(it: StockItem) {
    const e = edit[it.id];
    try {
      await api(`/clinic/supplies/items/${it.id}`, { method: 'PUT', body: { supply_product_id: e.supply_product_id, auto_reorder: e.auto_reorder && !!e.supply_product_id, reorder_packs: e.reorder_packs } });
      toast(t('saved')); setEdit(({ [it.id]: _, ...rest }) => rest); load();
    } catch (x) { fail(x); }
  }
  async function sweep() {
    try { const r = await api<{ drafts: number; approved: number }>('/clinic/supplies/sweep', { method: 'POST' }); toast(t('sp_checked').replace('{d}', String(r.drafts)).replace('{a}', String(r.approved))); onSwept(); load(); } catch (e) { fail(e); }
  }
  if (!spend || !items || !cat) return <div className="card muted">…</div>;
  const pct = spend.budget ? Math.min(100, Math.round(spend.spent / spend.budget * 100)) : 0;
  const options = (it: StockItem) => [...cat.products].sort((a, b) => Number(b.sku === it.sku) - Number(a.sku === it.sku) || a.price - b.price);

  return (
    <>
      <div className="grid">
        <section className="card c4 stack">
          <span className="caption muted">{t('sp_budget')}</span>
          {owner && !readOnly
            ? <div className="row"><input className="input num grow" type="number" min={0} placeholder={t('sp_noBudget')} value={budget} onChange={(e) => setBudget(e.target.value)} aria-label={t('sp_budget')} />
                <button className="btn btn-outline btn-sm" onClick={saveBudget}>{t('save')}</button></div>
            : <b className="fig num">{spend.budget == null ? t('sp_noBudget') : money(spend.budget)}</b>}
        </section>
        <section className="card c4 stack">
          <span className="caption muted">{t('sp_spent')}</span>
          <b className="fig num">{money(spend.spent)}</b>
          {spend.budget != null && <><div className={`meter ${pct >= 100 ? 'full' : ''}`}><i style={{ width: `${pct}%` }} /></div>
            <span className="caption muted">{t('sp_left')}: <b className="num">{money(spend.left)}</b></span></>}
        </section>
        {(spend.credit > 0 || spend.free_delivery) && <section className="card c4 stack">
          <span className="caption muted">{t('sp_creditLeft')}</span>
          <b className="fig num">{money(spend.credit_left)}</b>
          {spend.credit > 0 && <div className="meter"><i style={{ width: `${Math.round(spend.credit_left / spend.credit * 100)}%` }} /></div>}
          {spend.free_delivery && <span className="chip chip-mint" style={{ alignSelf: 'flex-start' }}>{t('sp_freeDelivery')}</span>}
        </section>}
      </div>

      <section className="card">
        <div className="row">
          <div className="grow"><h2 className="card-t">{t('sp_autoT')}</h2><p className="caption muted" style={{ margin: 0 }}>{t('sp_autoHint')}</p></div>
          {!readOnly && <button className="btn btn-outline" onClick={sweep}><Icon name="cloud-sync" size="sm" />{t('sp_checkNow')}</button>}
        </div>
        <table className="tbl">
          <thead><tr><th>{t('sp_item')}</th><th>{t('sp_reorderAt')}</th><th style={{ width: '36%' }}>{t('sp_linkTo')}</th><th>{t('sp_autoOn')}</th><th>{t('sp_reorderPacks')}</th><th /></tr></thead>
          <tbody>
            {items.map((it) => {
              const e = edit[it.id] ?? { supply_product_id: it.supply_product_id, auto_reorder: it.auto_reorder, reorder_packs: it.reorder_packs };
              const put = (x: Partial<typeof e>) => setEdit({ ...edit, [it.id]: { ...e, ...x } });
              return (
                <tr key={it.id}>
                  <td><b>{two(it.name_ar, it.name_en)}</b><div className="caption muted"><span className="num">{it.here}</span> {un(it.unit)} {it.low && <span className="chip chip-warning">{t('lowStock')}</span>}</div></td>
                  <td className="num">{it.reorder_level}</td>
                  <td>
                    <select className="input" disabled={readOnly} value={e.supply_product_id ?? ''} aria-label={t('sp_linkTo')} onChange={(x) => put({ supply_product_id: x.target.value || null, ...(x.target.value ? {} : { auto_reorder: false }) })}>
                      <option value="">{t('sp_notLinked')}</option>
                      {options(it).map((p) => <option key={p.id} value={p.id}>{two(p.name_ar, p.name_en)} · {two(p.vendor_ar, p.vendor_en)} · {money(p.price)}</option>)}
                    </select>
                  </td>
                  <td><input type="checkbox" disabled={readOnly || !e.supply_product_id} checked={e.auto_reorder} aria-label={t('sp_autoOn')} onChange={(x) => put({ auto_reorder: x.target.checked })} /></td>
                  <td><input className="input num" type="number" min={1} disabled={readOnly || !e.supply_product_id} placeholder={t('sp_auto_default')} style={{ width: 80 }} aria-label={t('sp_reorderPacks')}
                    value={e.reorder_packs ?? ''} onChange={(x) => put({ reorder_packs: x.target.value === '' ? null : Math.max(1, Number(x.target.value)) })} /></td>
                  <td>{edit[it.id] && <button className="btn btn-sm btn-ink" onClick={() => saveItem(it)}>{t('save')}</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}
