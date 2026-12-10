/** The printed invoice or credit note (FR-BIL-03, FR-EINV-01/02): lines, the VAT split, and the tax authority's QR code. */
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../app-context';
import { fmtDate, fmtMoney } from '../i18n';
import { Icon, LogoMark } from '../icons';
import { useQr } from './Print';

interface Invoice {
  id: string; number: string; kind: 'invoice' | 'credit_note'; issued_at: string; reason: string | null; original_number: string | null;
  total: number; subtotal: number; vat: number; vat_rate: number; vat_category: 'S' | 'Z' | 'E' | 'O'; currency: string;
  clinic: string; branch: string; first_name: string; last_name: string; record_no: string;
  seller: { name: string; vat_number: string | null } | null;
  einvoice_status: string | null; authority: 'ZATCA' | 'ETA' | null; qr: string | null; einvoice_uuid: string | null; icv: number | null;
  lines: { description: string; tooth: string | null; amount: number; name_ar: string | null; name_en: string | null }[];
}

export function InvoicePrintPage() {
  const { id } = useParams();
  const { t, locale, fail } = useApp();
  const nav = useNavigate();
  const [inv, setInv] = useState<Invoice | null>(null);
  useEffect(() => { api<Invoice>(`/clinic/invoices/${id}`).then(setInv).catch(fail); }, [id]);
  // ZATCA's QR is the TLV itself (read by the authority's app); ETA's is a link to the receipt.
  const qr = useQr(inv?.qr ?? null);
  const L = (ar: string, en: string) => (locale === 'ar' ? ar : en);
  useEffect(() => { if (inv) document.title = `${inv.number} · ${inv.first_name} ${inv.last_name}`; }, [inv]);
  if (!inv) return null;
  const money = (n: number) => fmtMoney(n, locale, inv.currency);
  const title = inv.kind === 'credit_note' ? t('inv_creditNote') : inv.authority === 'ZATCA' || inv.vat > 0 ? t('inv_taxInvoice') : t('inv_invoice');
  const cat = inv.vat_category === 'Z' ? t('inv_zero') : inv.vat_category === 'E' ? t('inv_exempt') : `${inv.vat_rate}%`;
  return (
    <div className="print-wrap">
      <div className="print-bar no-print">
        <button className="btn btn-outline" onClick={() => (history.length > 1 ? nav(-1) : window.close())}>{t('back')}</button>
        <span className="grow caption muted">{t('printHint')}</span>
        <button className="btn btn-ink" onClick={() => window.print()}><Icon name="clinical-records" size="sm" />{t('printPdf')}</button>
      </div>
      {inv.einvoice_status && inv.einvoice_status !== 'reported' && inv.einvoice_status !== 'cleared' && inv.einvoice_status !== 'accepted' &&
        <div className="banner warning no-print">{t('ei_title')}: {t(`eis_${inv.einvoice_status}` as never)}</div>}
      <article className="sheet" dir={locale === 'ar' ? 'rtl' : 'ltr'} lang={locale}>
        <header className="sheet-hd">
          <div className="grow">
            <div className="sheet-clinic">{inv.seller?.name ?? inv.clinic}</div>
            <div className="sheet-sub">{inv.branch}</div>
            {inv.seller?.vat_number && <div className="sheet-sub">{inv.authority === 'ETA' ? t('ei_rin') : t('ei_vatNo')} <bdi dir="ltr">{inv.seller.vat_number}</bdi></div>}
          </div>
          <div className="sheet-dr"><b>{title}</b><div className="sheet-sub"><bdi dir="ltr">{inv.number}</bdi></div></div>
        </header>
        <div className="sheet-pt">
          <span><span className="sheet-k">{L('المريض', 'Patient')}</span> <b>{inv.first_name} {inv.last_name}</b></span>
          <span><span className="sheet-k">{L('رقم الملف', 'File no.')}</span> <bdi dir="ltr">{inv.record_no}</bdi></span>
          <span><span className="sheet-k">{L('التاريخ', 'Date')}</span> {fmtDate(inv.issued_at, locale)} <bdi dir="ltr">{new Date(inv.issued_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</bdi></span>
          {inv.original_number && <span><span className="sheet-k">{t('inv_of')}</span> <bdi dir="ltr">{inv.original_number}</bdi></span>}
        </div>
        <section className="sheet-body">
          <table className="tbl sheet-tbl">
            <tbody>
              {inv.kind === 'credit_note'
                ? <tr><td>{inv.reason}</td><td className="end num">{money(inv.total)}</td></tr>
                : inv.lines.map((l, i) => (
                  <tr key={i}><td>{l.name_ar ? (locale === 'ar' ? l.name_ar : l.name_en) : l.description}{l.tooth && <span className="num"> · {l.tooth}</span>}</td><td className="end num">{money(l.amount)}</td></tr>
                ))}
            </tbody>
            <tfoot>
              <tr><td>{t('subtotal')}</td><td className="end num">{money(inv.subtotal)}</td></tr>
              <tr><td>{t('vat')} ({cat})</td><td className="end num">{money(inv.vat)}</td></tr>
              <tr><th>{t('total')}</th><th className="end num">{money(inv.total)}</th></tr>
            </tfoot>
          </table>
        </section>
        <footer className="sheet-ft">
          {qr ? <div className="sheet-qr" dangerouslySetInnerHTML={{ __html: qr }} /> : null}
          <div className="grow">
            {inv.authority && <div>{t('inv_scan')}</div>}
            {inv.einvoice_uuid && <div className="sheet-url" dir="ltr">{inv.authority} · {inv.authority === 'ZATCA' ? `ICV ${inv.icv} · ` : ''}{inv.einvoice_uuid}</div>}
          </div>
          <span className="sheet-brand"><LogoMark /> HOLOOL Dental</span>
        </footer>
      </article>
    </div>
  );
}
