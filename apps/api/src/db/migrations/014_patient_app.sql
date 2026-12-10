-- Phase 3: the patient app (FRD 17), family and loyalty (16.4), referral program (16.5), patient medical file (17.3).

-- One account per mobile number across every HOLOOL clinic (FR-MOB-01). Platform tables: never readable
-- from a clinic's transaction.
CREATE TABLE patient_accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mobile        text NOT NULL UNIQUE,
  name          text,
  locale        text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar', 'en')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  deletion_requested_at timestamptz
);
CREATE TABLE patient_otps (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mobile      text NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  code_hash   text NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX patient_otps_mobile_idx ON patient_otps (mobile, created_at);
CREATE TABLE patient_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES patient_accounts(id) ON DELETE CASCADE,
  device       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
-- What the patient adds to their own file (FR-MED-03/04). Copies go to the clinics they share with.
CREATE TABLE patient_entries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES patient_accounts(id) ON DELETE CASCADE,
  -- A family member's entry is about that member's record in one clinic; NULL = the account holder.
  subject_tenant_id  uuid REFERENCES tenants(id) ON DELETE CASCADE,
  subject_patient_id uuid REFERENCES patients(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination')),
  term          text NOT NULL,
  label         text NOT NULL,
  detail        text,
  severity      text CHECK (severity IN ('low', 'moderate', 'high')),
  data          jsonb NOT NULL DEFAULT '{}',
  entry_date    date,
  file_key      text,
  file_name     text,
  file_type     text,
  via_ai        boolean NOT NULL DEFAULT false,
  hidden        boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);
CREATE INDEX patient_entries_account_idx ON patient_entries (account_id) WHERE deleted_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['patient_accounts', 'patient_otps', 'patient_sessions', 'patient_entries']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (app_is_platform()) WITH CHECK (app_is_platform())', t);
  END LOOP;
END $$;

-- Which clinic records an account may open (FR-MOB-02/03/05): its own, and family members it pays for.
CREATE TABLE patient_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id    uuid NOT NULL REFERENCES patient_accounts(id) ON DELETE CASCADE,
  patient_id    uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  relation      text NOT NULL CHECK (relation IN ('self', 'family')),
  linked_via    text NOT NULL CHECK (linked_via IN ('invite', 'booking', 'family')),
  share_medical boolean NOT NULL DEFAULT true,         -- FR-MED-06
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);
CREATE UNIQUE INDEX patient_links_one ON patient_links (account_id, patient_id) WHERE revoked_at IS NULL;
CREATE INDEX patient_links_patient_idx ON patient_links (patient_id) WHERE revoked_at IS NULL;

CREATE TABLE patient_invites (
  token_hash  text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  created_by  uuid NOT NULL REFERENCES users(id),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Family accounts (FR-FAM-01): one payer sees and pays the members' balances.
CREATE TABLE families (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payer_patient_id uuid NOT NULL REFERENCES patients(id),
  name             text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE patients
  ADD COLUMN family_id uuid REFERENCES families(id) ON DELETE SET NULL,
  ADD COLUMN referral_code text,
  ADD COLUMN referred_by uuid REFERENCES patients(id),
  ADD COLUMN referral_rewarded_at timestamptz,
  -- FR-MOB-06: when each consent was given (NULL = not given or withdrawn).
  ADD COLUMN consent_marketing_at timestamptz,
  ADD COLUMN consent_recording_at timestamptz,
  ADD COLUMN consent_sharing_at timestamptz;
CREATE UNIQUE INDEX patients_referral_code ON patients (tenant_id, referral_code) WHERE referral_code IS NOT NULL;

-- Loyalty (FR-FAM-03/04): points become wallet money at the clinic's rate; they may expire.
ALTER TABLE tenants
  ADD COLUMN loyalty jsonb NOT NULL DEFAULT '{"enabled": false, "points_per_100": 0, "points_per_visit": 0, "points_per_review": 0, "money_per_point": 0.1, "expiry_days": null}',
  ADD COLUMN referral_reward numeric(12,2) NOT NULL DEFAULT 0;
CREATE TABLE loyalty_points (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  points      int NOT NULL,
  money       numeric(12,2) NOT NULL,
  reason      text NOT NULL CHECK (reason IN ('payment', 'visit', 'review', 'expiry')),
  ref_id      uuid,
  expires_at  timestamptz,
  expired_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reason, ref_id)
);

-- Patient-reported entries in the clinic's medical history (FR-MED-05) and the new sections (FR-MED-01).
ALTER TABLE medical_items DROP CONSTRAINT IF EXISTS medical_items_kind_check;
ALTER TABLE medical_items ADD CONSTRAINT medical_items_kind_check
  CHECK (kind IN ('condition', 'allergy', 'medication', 'lab', 'radiology', 'surgery', 'report', 'vaccination', 'note'));
ALTER TABLE medical_items ADD COLUMN patient_entry_id uuid, ADD COLUMN data jsonb NOT NULL DEFAULT '{}', ADD COLUMN verified_at timestamptz;
CREATE UNIQUE INDEX medical_items_entry ON medical_items (patient_entry_id, patient_id) WHERE patient_entry_id IS NOT NULL;

-- FR-MED-02: the clinic chooses which visit notes the patient sees.
ALTER TABLE clinical_notes ADD COLUMN shared_with_patient boolean NOT NULL DEFAULT false;

-- FR-MOB-07: copy of my data / delete my account, handled by the clinic under its retention rules.
CREATE TABLE data_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  account_id  uuid,
  kind        text NOT NULL CHECK (kind IN ('export', 'deletion')),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'refused')),
  note        text,
  closed_by   uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['patient_links', 'patient_invites', 'families', 'loyalty_points', 'data_requests']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

-- Reading a patient's own uploads (FR-MED-04) is not billed to a clinic.
ALTER TABLE ai_usage ALTER COLUMN tenant_id DROP NOT NULL;
