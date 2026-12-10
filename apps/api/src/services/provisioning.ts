/** FR-WEB-05: on sign-up the system creates the tenant, its branches, the owner and the default roles. */
import type { Db } from '../db/pool.js';
import { hashPassword } from '../lib/password.js';
import { audit } from '../lib/audit.js';
import { setupClinic } from './clinical-setup.js';

export interface SignupInput {
  clinicName: string;
  country: 'EG' | 'SA' | 'AE' | 'OTHER';
  ownerName: string;
  mobile: string;
  email: string;
  password: string;
  branches: number;
  packageVersionId: string;
  trialDays: number;
  mode: 'trial' | 'paid';
  cycle: 'monthly' | 'yearly';
  currency: 'EGP' | 'SAR' | 'AED' | 'USD';
  kind: 'clinic' | 'partner';
  locale: 'ar' | 'en';
}

const DAY = 86_400_000;
const TZ: Record<string, string> = { EG: 'Africa/Cairo', SA: 'Asia/Riyadh', AE: 'Asia/Dubai', OTHER: 'UTC' };

export async function provisionTenant(db: Db, input: SignupInput) {
  const tenantId = (await db.query(
    `INSERT INTO tenants (kind, name, country, currency) VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.kind, input.clinicName, input.country, input.currency])).rows[0].id as string;

  const branchIds: string[] = [];
  for (let i = 0; i < input.branches; i++) {
    const name = i === 0 ? (input.locale === 'ar' ? 'الفرع الرئيسي' : 'Main branch') : (input.locale === 'ar' ? `فرع ${i + 1}` : `Branch ${i + 1}`);
    branchIds.push((await db.query('INSERT INTO branches (tenant_id, name, timezone) VALUES ($1, $2, $3) RETURNING id', [tenantId, name, TZ[input.country]])).rows[0].id);
  }

  const now = Date.now();
  const trialEnd = input.mode === 'trial' ? new Date(now + input.trialDays * DAY) : null;
  const periodEnd = trialEnd ?? new Date(now + (input.cycle === 'yearly' ? 365 : 30) * DAY);
  await db.query(
    `INSERT INTO subscriptions (tenant_id, package_version_id, state, billing_cycle, currency, trial_ends_at, current_period_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [tenantId, input.packageVersionId, input.mode === 'trial' ? 'trial' : 'active', input.cycle, input.currency, trialEnd, periodEnd]);

  // Default roles from the admin's templates (FR-ROLE-01, FR-ROLE-05).
  const templates = (await db.query('SELECT * FROM role_templates ORDER BY sort_order')).rows;
  let ownerRoleId = '';
  for (const t of templates) {
    if (input.kind === 'partner' && !t.is_owner) continue; // partners don't use clinic roles (FR-ACC-01)
    const roleId = (await db.query(
      `INSERT INTO roles (tenant_id, template_key, name_ar, name_en, is_owner) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tenantId, t.key, t.name_ar, t.name_en, t.is_owner])).rows[0].id;
    if (t.is_owner) ownerRoleId = roleId;
    await db.query(
      `INSERT INTO role_modules (role_id, tenant_id, module_code)
       SELECT $1, $2, module_code FROM role_template_modules WHERE template_key = $3`, [roleId, tenantId, t.key]);
  }

  const ownerId = (await db.query(
    `INSERT INTO users (tenant_id, name, email, mobile, password_hash, is_owner, locale) VALUES ($1, $2, $3, $4, $5, true, $6) RETURNING id`,
    [tenantId, input.ownerName, input.email, input.mobile, await hashPassword(input.password), input.locale])).rows[0].id as string;
  for (const b of branchIds) {
    await db.query('INSERT INTO user_branch_roles (user_id, tenant_id, branch_id, role_id) VALUES ($1, $2, $3, $4)', [ownerId, tenantId, b, ownerRoleId]);
  }

  if (input.kind === 'clinic') await setupClinic(db, tenantId, branchIds, input.currency);

  await audit(db, { tenantId, actorKind: 'system', actorId: null, action: 'tenant.create', entity: 'tenant', entityId: tenantId,
    after: { name: input.clinicName, mode: input.mode, packageVersionId: input.packageVersionId, branches: input.branches } });
  await db.query(
    `INSERT INTO outbox (tenant_id, channel, template, recipient, payload) VALUES ($1, 'email', 'welcome', $2, $3), ($1, 'whatsapp', 'welcome', $4, $3)`,
    [tenantId, input.email, JSON.stringify({ name: input.ownerName, clinic: input.clinicName, locale: input.locale }), input.mobile]);

  return { tenantId, ownerId, branchIds };
}
