/**
 * Role editor — FR-PERM-01..04, FR-ROLE-02..04.
 * Every catalog module grouped by domain with one switch; modules outside the package are
 * locked and name the package or add-on that unlocks them; a dependency is confirmed in a dialog.
 */
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import { useApp } from '../app-context';
import { Dialog, PageTop } from '../Shell';
import { Icon } from '../icons';
import { domainName } from '../i18n';

interface Role { id: string; name_ar: string; name_en: string; description: string; is_owner: boolean; is_active: boolean; modules: string[] | null; users: number }
interface Mod { code: string; domain: string; name_ar: string; name_en: string; status: string; requires: string[]; locked: boolean; unlocked_by: { type: string; name_ar: string; name_en: string }[] }

export function RolesPage() {
  const { t, me, pick, locale, fail, toast, reload } = useApp();
  const [roles, setRoles] = useState<Role[]>([]);
  const [mods, setMods] = useState<Mod[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ name_ar: string; name_en: string; description: string; modules: Set<string> } | null>(null);
  const [deps, setDeps] = useState<{ module: string; requires: string }[] | null>(null);
  const isOwner = me!.user.is_owner;

  async function load(select?: string) {
    try {
      const [r, m] = await Promise.all([api<Role[]>('/clinic/roles'), api<Mod[]>('/clinic/modules')]);
      setRoles(r); setMods(m);
      const pickId = select ?? sel ?? r.find((x) => !x.is_owner)?.id ?? r[0]?.id;
      setSel(pickId ?? null);
    } catch (e) { fail(e); }
  }
  useEffect(() => { load(); }, []);

  const role = roles.find((r) => r.id === sel) ?? null;
  useEffect(() => {
    if (!role) return setDraft(null);
    setDraft({ name_ar: role.name_ar, name_en: role.name_en, description: role.description, modules: new Set(role.modules ?? []) });
  }, [role?.id, roles]);

  const byDomain = useMemo(() => {
    const g = new Map<string, Mod[]>();
    for (const m of mods) g.set(m.domain, [...(g.get(m.domain) ?? []), m]);
    return [...g.entries()];
  }, [mods]);
  const modName = (code: string) => pick(mods.find((m) => m.code === code)) || code;

  const dirty = !!role && !!draft && (draft.name_ar !== role.name_ar || draft.name_en !== role.name_en ||
    [...draft.modules].sort().join() !== [...(role.modules ?? [])].sort().join());
  const editable = isOwner && !!role && !role.is_owner;

  function toggle(code: string) {
    if (!draft) return;
    const next = new Set(draft.modules);
    next.has(code) ? next.delete(code) : next.add(code);
    setDraft({ ...draft, modules: next });
  }

  async function save(includeDeps = false) {
    if (!role || !draft) return;
    try {
      await api(`/clinic/roles/${role.id}`, { method: 'PUT', body: { ...draft, modules: [...draft.modules], include_dependencies: includeDeps } });
      setDeps(null); toast(t('saved')); await load(role.id); reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'missing_dependencies') return setDeps(e.details.missing);
      fail(e);
    }
  }

  async function create() {
    try {
      const r = await api<Role>('/clinic/roles', { method: 'POST', body: { name_ar: 'دور جديد', name_en: 'New role', modules: ['PLT-HIS'] } });
      await load(r.id);
    } catch (e) { fail(e); }
  }
  async function clone() {
    if (!role) return;
    try { const r = await api<Role>(`/clinic/roles/${role.id}/clone`, { method: 'POST', body: {} }); await load(r.id); } catch (e) { fail(e); }
  }

  return (
    <>
      <PageTop title={t('roles')} action={isOwner && <button className="btn btn-ink" onClick={create}><Icon name="plus" size="sm" />{t('newRole')}</button>} />
      <div className="grid" style={{ alignItems: 'start' }}>
        <div className="card c4 role-list" style={{ padding: 12 }}>
          {roles.map((r) => (
            <button key={r.id} className={r.id === sel ? 'on' : ''} onClick={() => setSel(r.id)}>
              <Icon name={r.is_owner ? 'security' : 'patients'} size="sm" />
              <span className="grow">{pick(r)}</span>
              {!r.is_active ? <span className="chip">{t('inactive')}</span> : <span className="caption muted">{r.users} {t('usersCount')}</span>}
            </button>
          ))}
        </div>

        {role && draft && (
          <div className="card c8 stack">
            {role.is_owner ? (
              <><h2 className="card-t">{pick(role)}</h2><div className="banner info"><Icon name="security" />{t('ownerFixed')}</div></>
            ) : (
              <div className="form two">
                <label className="lbl">{t('roleNameAr')}<input className="input" dir="rtl" disabled={!editable} value={draft.name_ar} onChange={(e) => setDraft({ ...draft, name_ar: e.target.value })} /></label>
                <label className="lbl">{t('roleNameEn')}<input className="input" dir="ltr" disabled={!editable} value={draft.name_en} onChange={(e) => setDraft({ ...draft, name_en: e.target.value })} /></label>
              </div>
            )}

            {!role.is_owner && byDomain.map(([domain, list]) => (
              <section key={domain} className="domain">
                <h3>{domainName(domain, locale)}</h3>
                {list.map((m) => {
                  const on = draft.modules.has(m.code) && !m.locked;
                  return (
                    <div key={m.code} className="mod">
                      <div className="grow">
                        <div className="row" style={{ gap: 8 }}>
                          <b className="small">{pick(m)}</b>
                          <span className="code">{m.code}</span>
                          {m.status !== 'HAVE' && m.status !== 'NEW' && <span className="chip chip-violet">{m.status}</span>}
                        </div>
                        {m.locked && (
                          <div className="caption muted row" style={{ gap: 6 }}>
                            <Icon name="lock" size="sm" />{t('locked')}
                            {m.unlocked_by.length > 0 && <> · {t('unlockWith')} {m.unlocked_by.map((u) => pick(u)).join(locale === 'ar' ? '، ' : ', ')}</>}
                          </div>
                        )}
                        {!m.locked && m.requires.length > 0 && <div className="caption muted">{t('requires')} {m.requires.map(modName).join(locale === 'ar' ? '، ' : ', ')}</div>}
                      </div>
                      <button type="button" role="switch" className="switch" aria-checked={on} aria-label={pick(m)}
                        disabled={!editable || m.locked} onClick={() => toggle(m.code)} />
                    </div>
                  );
                })}
              </section>
            ))}

            {editable && (
              <div className="row" style={{ justifyContent: 'flex-end', position: 'sticky', bottom: 0, background: 'var(--card)', paddingTop: 12, borderTop: '1px solid var(--line)' }}>
                <button className="btn btn-outline" onClick={clone}>{t('clone')}</button>
                <button className="btn btn-ink" disabled={!dirty} onClick={() => save(false)}>{t('save')}</button>
              </div>
            )}
          </div>
        )}
      </div>

      {deps && (
        <Dialog title={t('needsDeps')} onClose={() => setDeps(null)}>
          <div className="rows">{deps.map((d) => (
            <div key={d.module + d.requires}><b className="small">{modName(d.module)}</b><span className="muted small">{t('requires')}</span><b className="small">{modName(d.requires)}</b></div>
          ))}</div>
          <div className="acts">
            <button className="btn btn-outline" onClick={() => setDeps(null)}>{t('cancel')}</button>
            <button className="btn btn-ink" onClick={() => save(true)}>{t('grantDeps')}</button>
          </div>
        </Dialog>
      )}
    </>
  );
}
