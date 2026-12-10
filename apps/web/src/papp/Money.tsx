/** Account, wallet, points, family and referrals in the app (FR-MOB-05, FR-FAM-01..05, FR-RFP-01..04). */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApp } from '../app-context';
import type { Key } from '../i18n';
import { Icon } from '../icons';
import { papi } from './api';
import { dateIn, Frame, ProfileHead, usePatient, useProfile } from './PatientApp';

interface Account {
  charges: { id: string; description: string | null; name_ar: string | null; name_en: string | null; tooth: number | null; amount: number; posted_at: string }[];
  receipts: { id: string; number: string; total: number; received_at: string }[];
  totals: { charged: number; credited: number; paid: number; balance: number };
}
interface Wallet { balance: number; held: number; available: number; points: { points: number; earned: number } | null; movements: { id: string; kind: string; amount: number; status: string; created_at: string }[] }

export function MoneyTab() {
  const { t, locale, pick, fail } = useApp();
  const { p, has, money, base } = useProfile();
  const [acc, setAcc] = useState<Account | null>(null);
  const [w, setW] = useState<Wallet | null>(null);
  const load = () => {
    if (has('payments')) papi<Account>(`/p/${p.id}/account`).then(setAcc).catch(fail);
    if (has('wallet')) papi<Wallet>(`/p/${p.id}/wallet`).then(setW).catch(fail);
  };
  useEffect(() => { setAcc(null); setW(null); load(); }, [p.id]);
  const lines = acc ? [
    ...acc.charges.map((c) => ({ id: c.id, at: c.posted_at, label: pick({ name_ar: c.name_ar ?? c.description ?? '', name_en: c.name_en ?? c.description ?? '' }) + (c.tooth ? ` · ${c.tooth}` : ''), amount: c.amount })),
    ...acc.receipts.map((r) => ({ id: r.id, at: r.received_at, label: r.number, amount: -r.total })),
  ].sort((a, b) => b.at.localeCompare(a.at)) : [];
  return (
    <Frame>
      <ProfileHead />
      <div className="money-cards">
        {acc && <div className="card dark"><span className="muted small">{t('pa_balance')}</span><div className="fig num">{money(acc.totals.balance)}</div></div>}
        {w && <div className="card mint"><span className="muted small">{t('pa_wallet')}</span><div className="fig num">{money(w.available)}</div>{w.points && <span className="small">{t('pa_points')}: <b className="num">{w.points.points}</b></span>}</div>}
      </div>
      {(has('family') || has('referrals')) && (
        <div className="qa two">
          {has('family') && <Link to={`${base}/family`}><span className="it"><Icon name="branches" /></span>{t('pa_family')}</Link>}
          {has('referrals') && <Link to={`${base}/refer`}><span className="it"><Icon name="patients" /></span>{t('pa_refer')}</Link>}
        </div>
      )}
      {acc && lines.length > 0 && (<>
        <span className="lbl">{t('pa_statement')}</span>
        <div className="card rows">
          {lines.map((l) => (
            <div key={l.id}><div className="grow"><b className="small">{l.label}</b><div className="small muted">{dateIn(l.at, locale)}</div></div>
              <span className={`num ${l.amount < 0 ? 'ok-t' : ''}`}>{l.amount < 0 ? '−' : ''}{money(Math.abs(l.amount))}</span></div>
          ))}
        </div>
      </>)}
      {w && w.movements.length > 0 && (<>
        <span className="lbl">{t('pa_movements')}</span>
        <div className="card rows">
          {w.movements.map((m) => (
            <div key={m.id}><div className="grow"><b className="small">{t(`pa_wk_${m.kind}` as Key)}</b><div className="small muted">{dateIn(m.created_at, locale)}</div></div>
              <span className={`num ${m.amount > 0 ? 'ok-t' : ''}`}>{m.amount > 0 ? '+' : '−'}{money(Math.abs(m.amount))}</span></div>
          ))}
        </div>
      </>)}
    </Frame>
  );
}

interface Family { family: { name: string; payer: boolean } | null; members: { first_name: string; last_name: string; is_payer: boolean; me: boolean; balance?: number | null; wallet?: number; points?: number }[] }

export function FamilyPage() {
  const { t, fail, toast } = useApp();
  const { me } = usePatient();
  const { p, money, base } = useProfile();
  const [f, setF] = useState<Family | null>(null);
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const load = () => papi<Family>(`/p/${p.id}/family`).then(setF).catch(fail);
  useEffect(() => { load(); }, [p.id]);
  // Members the account can send to: the other profiles at this clinic.
  const targets = me.profiles.filter((x) => x.id !== p.id && x.clinic === p.clinic);
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    try { await papi(`/p/${p.id}/wallet/transfer`, { body: { to, amount: Number(amount) } }); toast(t('pa_sent')); setAmount(''); load(); } catch (x) { fail(x); }
  };
  return (
    <Frame title={f?.family?.name ?? t('pa_family')} back={`${base}/money`}>
      {f && !f.family && <div className="card empty"><Icon name="branches" size="lg" /><p>{t('pa_noFamily')}</p></div>}
      {f?.family?.payer && <p className="muted small">{t('pa_familyLead')}</p>}
      {f?.family && (
        <div className="card rows">
          {f.members.map((m, i) => (
            <div key={i}>
              <span className="av sm">{m.first_name.slice(0, 1)}</span>
              <div className="grow"><b>{m.first_name} {m.last_name}</b>{m.is_payer && <span className="chip chip-blue" style={{ marginInlineStart: 6 }}>{t('pa_payer')}</span>}
                {m.wallet !== undefined && <div className="small muted num">{t('pa_wallet')} {money(m.wallet)} · {t('pa_points')} {m.points}{m.balance != null ? ` · ${t('pa_balance')} ${money(m.balance)}` : ''}</div>}
              </div>
            </div>
          ))}
        </div>
      )}
      {f?.family && targets.length > 0 && !p.read_only && (
        <form className="card stack" onSubmit={send}>
          <b>{t('pa_transfer')}</b>
          <label className="lbl">{t('pa_to')}<select className="input" required value={to} onChange={(e) => setTo(e.target.value)}><option value="" disabled>—</option>{targets.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
          <label className="lbl">{t('pa_amount')}<input className="input" type="number" min="1" step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <button className="btn btn-ink">{t('pa_send')}</button>
        </form>
      )}
    </Frame>
  );
}

export function ReferPage() {
  const { t, locale, fail, toast } = useApp();
  const { p, money, base } = useProfile();
  const [r, setR] = useState<{ code: string; link: string; reward: number; earned: number; referred: { first_name: string; created_at: string; rewarded: boolean }[] } | null>(null);
  useEffect(() => { papi(`/p/${p.id}/referral`).then(setR).catch(fail); }, [p.id]);
  const share = async () => {
    if (!r) return;
    const text = `${p.clinic} — ${r.link}`;
    try {
      if (navigator.share) await navigator.share({ title: p.clinic, text, url: r.link });
      else { await navigator.clipboard.writeText(r.link); toast(t('pa_copied')); }
    } catch { /* closed */ }
  };
  return (
    <Frame title={t('pa_refer')} back={`${base}/home`}>
      {r && (<>
        <div className="card dark stack" style={{ gap: 10 }}>
          <p className="small" style={{ margin: 0 }}>{t('pa_referLead')}</p>
          <div className="pair-code" dir="ltr">{r.code}</div>
          {r.reward > 0 && <span className="small">{t('pa_reward')}: <b className="num">{money(r.reward)}</b></span>}
          <button className="btn btn-brand" onClick={share}><Icon name="messages" size="sm" />{t('pa_share')}</button>
        </div>
        <div className="row"><span className="grow lbl">{t('pa_referred')}</span><span className="small">{t('pa_earned')} <b className="num">{money(r.earned)}</b></span></div>
        {r.referred.length > 0 ? (
          <div className="card rows">
            {r.referred.map((x, i) => <div key={i}><span className="av sm">{x.first_name.slice(0, 1)}</span><div className="grow"><b>{x.first_name}</b><div className="small muted">{dateIn(x.created_at, locale)}</div></div>
              <span className={`chip ${x.rewarded ? 'chip-mint' : ''}`}>{t(x.rewarded ? 'pa_rewarded' : 'pa_waitingVisit')}</span></div>)}
          </div>
        ) : <div className="card empty"><Icon name="patients" size="lg" /><p>{t('pa_nothing')}</p></div>}
      </>)}
    </Frame>
  );
}
