-- HOLOOL Dental — core platform schema
-- Covers FRD sections 2.2 (tenancy), 3 (packages & subscriptions), 4 (roles & permissions),
-- 13.4 (security / audit) and a minimal PLT-HIS patient file.
--
-- Tenant isolation (FR-TEN-01) is enforced twice:
--   1. every query in the API is scoped by tenant_id, and
--   2. PostgreSQL row-level security on every tenant table, keyed on the
--      transaction-local setting app.tenant_id (see src/db/tx.ts).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ───────────────────────────── Platform (owned by HOLOOL) ─────────────────────────────

CREATE TABLE platform_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'support')),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- 3.1 Module catalog (FR-PKG-01..03)
CREATE TABLE modules (
  code         text PRIMARY KEY,                       -- e.g. CLN-ODO
  domain       text NOT NULL,                          -- e.g. 01 Charting
  name_ar      text NOT NULL,
  name_en      text NOT NULL,
  description  text NOT NULL DEFAULT '',
  status       text NOT NULL CHECK (status IN ('HAVE', 'NEW', 'BETA')),
  kind         text NOT NULL CHECK (kind IN ('core', 'optional', 'addon')),
  audience     text NOT NULL DEFAULT 'clinic' CHECK (audience IN ('clinic', 'partner')),
  admin_enabled_only boolean NOT NULL DEFAULT false,   -- Phase 2/3 prediction models
  sort_order   int NOT NULL DEFAULT 0
);

CREATE TABLE module_dependencies (
  module_code   text NOT NULL REFERENCES modules(code) ON DELETE CASCADE,
  requires_code text NOT NULL REFERENCES modules(code) ON DELETE CASCADE,
  PRIMARY KEY (module_code, requires_code),
  CHECK (module_code <> requires_code)
);

-- 3.2 Package builder (FR-PKG-04..11)
CREATE TABLE packages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           text NOT NULL UNIQUE,
  audience       text NOT NULL CHECK (audience IN ('clinic', 'partner')),
  visibility     text NOT NULL DEFAULT 'hidden' CHECK (visibility IN ('published', 'hidden', 'private')),
  private_token  text UNIQUE,                          -- direct link for negotiated deals
  is_archived    boolean NOT NULL DEFAULT false,
  display_order  int NOT NULL DEFAULT 0,
  recommended    boolean NOT NULL DEFAULT false,
  current_version_id uuid,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- A package is immutable once a subscription points at it: edits create a new version
-- (FR-PKG-10). Subscriptions move to a newer version at renewal, or at once when the
-- admin chooses "apply to current subscribers".
CREATE TABLE package_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id     uuid NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  version        int NOT NULL,
  name_ar        text NOT NULL,
  name_en        text NOT NULL,
  tagline_ar     text NOT NULL DEFAULT '',
  tagline_en     text NOT NULL DEFAULT '',
  target_segment text NOT NULL DEFAULT '',
  trial_days     int NOT NULL DEFAULT 14 CHECK (trial_days >= 0),
  limits         jsonb NOT NULL,                       -- see src/domain/limits.ts
  prices         jsonb NOT NULL,                       -- [{currency, cycle, amount}]
  yearly_discount_pct numeric(5,2) NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (package_id, version)
);
ALTER TABLE packages ADD CONSTRAINT packages_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES package_versions(id);

CREATE TABLE package_version_modules (
  package_version_id uuid NOT NULL REFERENCES package_versions(id) ON DELETE CASCADE,
  module_code        text NOT NULL REFERENCES modules(code),
  PRIMARY KEY (package_version_id, module_code)
);

-- FR-PKG-08 add-ons: an extra module or an extra limit
CREATE TABLE addons (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE,
  name_ar      text NOT NULL,
  name_en      text NOT NULL,
  audience     text NOT NULL DEFAULT 'clinic' CHECK (audience IN ('clinic', 'partner')),
  module_code  text REFERENCES modules(code),
  limit_key    text,
  limit_amount int,
  prices       jsonb NOT NULL,
  is_active    boolean NOT NULL DEFAULT true,
  CHECK ((module_code IS NOT NULL) <> (limit_key IS NOT NULL)),
  CHECK (limit_key IS NULL OR limit_amount > 0)
);

-- FR-PKG-09 coupons
CREATE TABLE coupons (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE,
  kind         text NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value        numeric(12,2) NOT NULL CHECK (value > 0),
  currency     text,
  valid_from   timestamptz NOT NULL,
  valid_to     timestamptz NOT NULL,
  usage_cap    int,
  used_count   int NOT NULL DEFAULT 0,
  package_ids  uuid[] NOT NULL DEFAULT '{}',
  CHECK (valid_to > valid_from),
  CHECK (kind = 'percent' AND value <= 100 OR kind = 'fixed' AND currency IS NOT NULL)
);

-- FR-WEB-06 leads
CREATE TABLE leads (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('demo', 'sales')),
  name       text NOT NULL,
  clinic     text,
  mobile     text,
  email      text,
  country    text,
  message    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- FR-ROLE-05 default role templates (copied into each new tenant)
CREATE TABLE role_templates (
  key        text PRIMARY KEY,
  name_ar    text NOT NULL,
  name_en    text NOT NULL,
  is_owner   boolean NOT NULL DEFAULT false,
  sort_order int NOT NULL DEFAULT 0
);
CREATE TABLE role_template_modules (
  template_key text NOT NULL REFERENCES role_templates(key) ON DELETE CASCADE,
  module_code  text NOT NULL REFERENCES modules(code),
  PRIMARY KEY (template_key, module_code)
);

-- ───────────────────────────── Tenants ─────────────────────────────

CREATE TABLE tenants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL DEFAULT 'clinic' CHECK (kind IN ('clinic', 'partner')),
  name            text NOT NULL,
  country         text NOT NULL CHECK (country IN ('EG', 'SA', 'AE', 'OTHER')),
  tooth_numbering text NOT NULL DEFAULT 'FDI' CHECK (tooth_numbering IN ('FDI', 'ADA')),
  hijri_dates     boolean NOT NULL DEFAULT false,
  require_2fa     boolean NOT NULL DEFAULT false,         -- FR-SEC-01
  session_timeout_min int NOT NULL DEFAULT 30,            -- FR-SEC-02
  audio_retention_days int NOT NULL DEFAULT 30,           -- FR-SCR-04
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text NOT NULL,
  city       text,
  chairs     int NOT NULL DEFAULT 1 CHECK (chairs >= 0),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

-- 3.4 subscription lifecycle
CREATE TABLE subscriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  package_version_id uuid NOT NULL REFERENCES package_versions(id),
  pending_package_version_id uuid REFERENCES package_versions(id),  -- downgrade at renewal (FR-SUB-02)
  state              text NOT NULL CHECK (state IN ('trial', 'active', 'past_due', 'suspended', 'cancelled')),
  billing_cycle      text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'yearly')),
  currency           text NOT NULL CHECK (currency IN ('EGP', 'SAR', 'AED', 'USD')),
  trial_ends_at      timestamptz,
  current_period_end timestamptz NOT NULL,
  past_due_since     timestamptz,
  grace_days         int NOT NULL DEFAULT 7,
  cancelled_at       timestamptz,
  data_delete_after  timestamptz,                        -- cancelled + 90 days
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_addons (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  addon_id        uuid NOT NULL REFERENCES addons(id),
  quantity        int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Admin-enabled pilot modules (Phase 2/3 prediction models) per tenant
CREATE TABLE tenant_module_grants (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  module_code text NOT NULL REFERENCES modules(code),
  PRIMARY KEY (tenant_id, module_code)
);

-- ───────────────────────────── IAM ─────────────────────────────

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  email         text,
  mobile        text,
  password_hash text,                                   -- null until the invite is accepted
  locale        text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar', 'en')),
  is_owner      boolean NOT NULL DEFAULT false,
  is_active     boolean NOT NULL DEFAULT true,
  invite_token  text UNIQUE,
  totp_secret   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR mobile IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_mobile_uq ON users (mobile) WHERE mobile IS NOT NULL;

-- FR-USR-05 dentist professional profile
CREATE TABLE dentist_profiles (
  user_id          uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  license_number   text NOT NULL,
  specialty        text NOT NULL,
  commission_scheme jsonb NOT NULL DEFAULT '{}',
  working_hours    jsonb NOT NULL DEFAULT '{}'           -- { branchId: [{day, from, to}] }
);

CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  template_key text,
  name_ar      text NOT NULL,
  name_en      text NOT NULL,
  description  text NOT NULL DEFAULT '',
  is_owner     boolean NOT NULL DEFAULT false,          -- FR-ROLE-04: fixed, all modules
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Modules a role grants. Stored as the owner set them; the effective grant at request
-- time is (role modules ∩ tenant entitlements), so a module lost on downgrade is revoked
-- at once and comes back by itself when the module returns (FR-PERM-06).
CREATE TABLE role_modules (
  role_id     uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  module_code text NOT NULL REFERENCES modules(code),
  PRIMARY KEY (role_id, module_code)
);

-- FR-USR-02: one role per user per branch
CREATE TABLE user_branch_roles (
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  role_id   uuid NOT NULL REFERENCES roles(id),
  PRIMARY KEY (user_id, branch_id)
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      uuid,                                    -- users.id or platform_users.id
  kind         text NOT NULL CHECK (kind IN ('tenant', 'platform')),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- FR-ACC-03 support access with the owner's time-limited consent
CREATE TABLE support_consents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  granted_by  uuid NOT NULL REFERENCES users(id),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── Audit (FR-ACC-04, FR-SEC-03, NFR-09) ─────────────────────────────

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid,                                     -- null for platform-level events
  actor_kind  text NOT NULL CHECK (actor_kind IN ('user', 'platform', 'system', 'patient', 'partner')),
  actor_id    uuid,
  action      text NOT NULL,                            -- e.g. role.update, patient.read
  entity      text NOT NULL,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  reason      text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_tenant_at_idx ON audit_log (tenant_id, at DESC);

-- Append-only: no tenant user (nor the app) may edit or delete audit rows.
CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- Outbox for messages (welcome message, package-change notices, trial reminders…)
CREATE TABLE outbox (
  id         bigserial PRIMARY KEY,
  tenant_id  uuid,
  channel    text NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp', 'push', 'in_app')),
  template   text NOT NULL,
  recipient  text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}',
  sent_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── Patient file (PLT-HIS, PLT-SHARED) ─────────────────────────────

-- FR-TEN-03: one file per patient per tenant, shared by all branches.
CREATE TABLE patients (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  record_no     text NOT NULL,
  first_name    text NOT NULL,
  last_name     text NOT NULL,
  mobile        text,
  birth_date    date,
  sex           text CHECK (sex IN ('M', 'F')),
  locale        text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar', 'en')),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, record_no)
);
-- Branches a patient belongs to (registered or visited) — drives FR-USR-03 visibility.
CREATE TABLE patient_branches (
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  PRIMARY KEY (patient_id, branch_id)
);

-- ───────────────────────────── Row-level security ─────────────────────────────
-- app.tenant_id is set per transaction by the API. app.platform = 'on' is set only for
-- platform-admin work (package builder, tenant list, signup provisioning).

CREATE FUNCTION app_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;
CREATE FUNCTION app_is_platform() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.platform', true), '') = 'on'
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['branches', 'subscriptions', 'subscription_addons', 'tenant_module_grants',
                           'users', 'dentist_profiles', 'roles', 'role_modules', 'user_branch_roles',
                           'support_consents', 'patients', 'patient_branches']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (app_is_platform() OR id = app_tenant())
  WITH CHECK (app_is_platform() OR id = app_tenant());

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_log FOR SELECT
  USING (app_is_platform() OR tenant_id = app_tenant());
CREATE POLICY audit_insert ON audit_log FOR INSERT
  WITH CHECK (app_is_platform() OR tenant_id = app_tenant() OR tenant_id IS NULL);

-- Sessions are looked up before the tenant is known (login, token check).
-- They hold no patient data, so they stay outside RLS.
