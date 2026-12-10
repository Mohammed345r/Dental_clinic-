/** FR-SCN-02: send scans, photos and the lab prescription to CAD software or a lab as one ZIP. */
import { useState, type FormEvent } from 'react';
import { ApiError, session } from '../../api';
import { useApp } from '../../app-context';
import { type Key } from '../../i18n';
import { Dialog } from '../../Shell';
import type { Img } from './Imaging';

const RESTORATIONS = ['crown', 'bridge', 'veneer', 'inlay_onlay', 'implant_crown', 'implant_bridge', 'denture', 'night_guard', 'aligner', 'surgical_guide', 'other'] as const;

export function CasePackageDialog({ patientId, imgs, onClose }: { patientId: string; imgs: Img[]; onClose: () => void }) {
  const { t, fail, toast } = useApp();
  const teeth0 = [...new Set(imgs.flatMap((i) => i.teeth))];
  const [f, setF] = useState({ restoration: 'crown', teeth: teeth0.join(' '), material: '', shade: '', due_date: '', notes: '' });
  const [busy, setBusy] = useState(false);
  async function go(e: FormEvent) {
    e.preventDefault();
    const teeth = f.teeth.split(/[\s,،]+/).filter(Boolean).map(Number);
    setBusy(true);
    try {
      const res = await fetch(`/v1/clinic/patients/${patientId}/case-package`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}`, ...(session.branch ? { 'x-branch-id': session.branch } : {}) },
        body: JSON.stringify({ image_ids: imgs.map((i) => i.id), rx: { restoration: f.restoration, teeth, material: f.material || undefined, shade: f.shade || undefined, due_date: f.due_date || undefined, notes: f.notes || undefined } }),
      });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new ApiError(res.status, d.error ?? 'error', d.message ?? res.statusText, d.details); }
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'case.zip';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob()); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast(t('cp_ready')); onClose();
    } catch (x) { fail(x); } finally { setBusy(false); }
  }
  return (
    <Dialog title={t('cp_title')} onClose={onClose}>
      <form className="stack" onSubmit={go}>
        <p className="caption muted" style={{ margin: 0 }}>{t('cp_hint')}</p>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{imgs.map((i) => <span key={i.id} className="chip"><bdi className="ltr">{i.original_name}</bdi> · {t(`ik_${i.kind}` as Key)}</span>)}</div>
        <div className="row">
          <label className="lbl grow">{t('cp_restoration')}<select className="input" value={f.restoration} onChange={(e) => setF({ ...f, restoration: e.target.value })}>
            {RESTORATIONS.map((r) => <option key={r} value={r}>{t(`cpr_${r}` as Key)}</option>)}</select></label>
          <label className="lbl grow">{t('cp_teeth')}<input className="input num" dir="ltr" required pattern="[0-9 ,،]+" value={f.teeth} placeholder="36 37" onChange={(e) => setF({ ...f, teeth: e.target.value })} /></label>
        </div>
        <div className="row">
          <label className="lbl grow">{t('cp_material')}<input className="input" value={f.material} placeholder="Zirconia" onChange={(e) => setF({ ...f, material: e.target.value })} /></label>
          <label className="lbl" style={{ width: 110 }}>{t('cp_shade')}<input className="input ltr" dir="ltr" value={f.shade} placeholder="A2" onChange={(e) => setF({ ...f, shade: e.target.value })} /></label>
          <label className="lbl" style={{ width: 170 }}>{t('cp_due')}<input className="input" type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></label>
        </div>
        <label className="lbl">{t('cp_notes')}<textarea className="input" rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
        <p className="caption muted" style={{ margin: 0 }}>{t('cp_back')}</p>
        <div className="acts"><button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button><button className="btn btn-ink" disabled={busy}>{t('cp_download')}</button></div>
      </form>
    </Dialog>
  );
}
