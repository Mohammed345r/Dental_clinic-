import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useApp } from '../app-context';
import { Dialog, PageTop } from '../Shell';
import { Icon } from '../icons';

interface User { id: string; name: string; email: string | null; mobile: string | null; is_owner: boolean; is_active: boolean; invite_pending: boolean; assignments: { branch_id: string; role_id: string }[] }
interface Role { id: string; name_ar: string; name_en: string; is_owner: boolean; is_active: boolean }

export function UsersPage() {
  const { t, me, pick, fail, toast } = useApp();
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [inviting, setInviting] = useState(false);
  const branchName = (id: string) => me!.branches.find((b) => b.id === id)?.name ?? '—';
  const roleName = (id: string) => pick(roles.find((r) => r.id === id));

  async function load() {
    try { const [u, r] = await Promise.all([api<User[]>('/clinic/users'), api<Role[]>('/clinic/roles')]); setUsers(u); setRoles(r); } catch (e) { fail(e); }
  }
  useEffect(() => { load(); }, []);

  async function deactivate(u: User) {
    if (!confirm(`${t('deactivate')}: ${u.name}?`)) return;
    try { await api(`/clinic/users/${u.id}/deactivate`, { method: 'POST', body: {} }); toast(t('saved')); load(); } catch (e) { fail(e); }
  }

  return (
    <>
      <PageTop title={t('users')} action={<button className="btn btn-ink" onClick={() => setInviting(true)}><Icon name="plus" size="sm" />{t('invite')}</button>} />
      <div className="card">
        <table className="tbl">
          <thead><tr><th>{t('name')}</th><th>{t('branch')} · {t('role')}</th><th>{t('status')}</th><th /></tr></thead>
          <tbody>{users.map((u) => (
            <tr key={u.id}>
              <td><div className="row"><span className="av sm">{u.name.slice(0, 1)}</span><div><b>{u.name}</b><div className="muted small ltr">{u.email ?? u.mobile}</div></div></div></td>
              <td className="small">{u.assignments.map((a) => <div key={a.branch_id}>{branchName(a.branch_id)} · <b>{roleName(a.role_id)}</b></div>)}</td>
              <td>{!u.is_active ? <span className="chip">{t('inactive')}</span> : u.invite_pending ? <span className="chip chip-warning dot">{t('invitePending')}</span> : <span className="chip chip-mint dot">{t('active')}</span>}</td>
              <td style={{ textAlign: 'end' }}>{u.is_active && !u.is_owner && <button className="btn btn-outline btn-sm" onClick={() => deactivate(u)}>{t('deactivate')}</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {inviting && <Invite roles={roles.filter((r) => r.is_active && (me!.user.is_owner || !r.is_owner))} onClose={() => setInviting(false)} onSaved={() => { setInviting(false); toast(t('inviteSent')); load(); }} />}
    </>
  );
}

function Invite({ roles, onClose, onSaved }: { roles: Role[]; onClose: () => void; onSaved: () => void }) {
  const { t, me, pick, locale, fail } = useApp();
  const [f, setF] = useState({ name: '', email: '', mobile: '' });
  const [assign, setAssign] = useState<Record<string, string>>({ [me!.branch.id]: roles.find((r) => !r.is_owner)?.id ?? '' });
  async function submit(e: FormEvent) {
    e.preventDefault();
    const assignments = Object.entries(assign).filter(([, r]) => r).map(([branch_id, role_id]) => ({ branch_id, role_id }));
    try {
      await api('/clinic/users', { method: 'POST', body: { name: f.name, email: f.email || undefined, mobile: f.mobile || undefined, locale, assignments } });
      onSaved();
    } catch (e) { fail(e); }
  }
  return (
    <Dialog title={t('invite')} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label className="lbl">{t('name')}<input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <div className="form two">
          <label className="lbl">{t('email')}<input className="input ltr" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
          <label className="lbl">{t('mobile')}<input className="input ltr" inputMode="tel" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></label>
        </div>
        {/* FR-USR-02: one role per branch */}
        <div className="rows">{me!.branches.map((b) => (
          <div key={b.id}><span className="grow">{b.name}</span>
            <select className="input" style={{ width: 220 }} aria-label={`${t('role')} — ${b.name}`} value={assign[b.id] ?? ''} onChange={(e) => setAssign({ ...assign, [b.id]: e.target.value })}>
              <option value="">—</option>
              {roles.map((r) => <option key={r.id} value={r.id}>{pick(r)}</option>)}
            </select>
          </div>
        ))}</div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('cancel')}</button>
          <button className="btn btn-ink">{t('invite')}</button>
        </div>
      </form>
    </Dialog>
  );
}
