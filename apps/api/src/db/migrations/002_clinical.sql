-- HOLOOL Dental — clinical core
-- Scheduling (12.1), patient medical file & alerts (13.1), odontogram (5.1),
-- treatment plans (7.1), billing (11.1), e-prescribing & consent (5.5).

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE tenants ADD COLUMN discount_approval_pct numeric(5,2) NOT NULL DEFAULT 10;   -- FR-TPL-05
ALTER TABLE tenants ADD COLUMN currency text NOT NULL DEFAULT 'EGP' CHECK (currency IN ('EGP', 'SAR', 'AED', 'USD'));
ALTER TABLE patients ADD COLUMN national_id text;
ALTER TABLE branches ADD COLUMN timezone text NOT NULL DEFAULT 'Africa/Cairo';
ALTER TABLE patients ADD COLUMN email text;

-- Gap-free document numbers per tenant (invoice, credit note, receipt).
CREATE TABLE doc_sequences (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind      text NOT NULL,
  last      int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, kind)
);

-- ───────────────────────────── Procedures & price lists ─────────────────────────────

CREATE TABLE procedures (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code          text NOT NULL,
  name_ar       text NOT NULL,
  name_en       text NOT NULL,
  category      text NOT NULL CHECK (category IN ('checkup', 'hygiene', 'restorative', 'endo', 'ortho', 'surgery', 'prosthetic', 'cosmetic', 'pediatric')),
  -- what the chart records when this procedure is planned or done (FR-ODO-02/03)
  chart_condition text CHECK (chart_condition IN ('filling', 'crown', 'missing', 'implant', 'root_canal', 'cosmetic', 'temp_crown')),
  per_surface   boolean NOT NULL DEFAULT false,
  default_minutes int NOT NULL DEFAULT 30 CHECK (default_minutes > 0),
  is_active     boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, code)
);

CREATE TABLE price_list (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  procedure_id uuid NOT NULL REFERENCES procedures(id) ON DELETE CASCADE,
  price        numeric(12,2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (branch_id, procedure_id)
);

-- ───────────────────────────── Medical file (FR-HIS-01/02, FR-MED-05/07) ─────────────────────────────

CREATE TABLE medical_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('condition', 'allergy', 'medication', 'lab', 'surgery', 'note')),
  -- normalised term for rule checks, e.g. 'penicillin', 'warfarin', 'pregnancy', 'kidney_disease'
  term         text NOT NULL,
  label        text NOT NULL,
  detail       text,
  severity     text CHECK (severity IN ('low', 'moderate', 'high')),
  source       text NOT NULL DEFAULT 'clinic' CHECK (source IN ('clinic', 'patient')),
  verified_by  uuid REFERENCES users(id),
  recorded_by  uuid,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  is_active    boolean NOT NULL DEFAULT true
);
CREATE INDEX medical_items_patient_idx ON medical_items (patient_id) WHERE is_active;

-- ───────────────────────────── Scheduling (FR-SCH-01..03) ─────────────────────────────

CREATE TABLE dentist_leaves (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  during    tstzrange NOT NULL,
  reason    text
);

CREATE TABLE appointments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL REFERENCES branches(id),
  patient_id    uuid NOT NULL REFERENCES patients(id),
  dentist_id    uuid NOT NULL REFERENCES users(id),
  chair         int NOT NULL CHECK (chair >= 1),
  during        tstzrange NOT NULL CHECK (NOT isempty(during)),
  category      text NOT NULL DEFAULT 'checkup',
  procedure_id  uuid REFERENCES procedures(id),
  note          text,
  status        text NOT NULL DEFAULT 'booked'
                CHECK (status IN ('booked', 'confirmed', 'arrived', 'in_chair', 'completed', 'no_show', 'cancelled')),
  cancel_reason text,
  arrived_at    timestamptz,
  seated_at     timestamptz,
  source        text NOT NULL DEFAULT 'clinic' CHECK (source IN ('clinic', 'online', 'voice', 'app')),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL)
);
-- No double booking of a dentist or a chair (live appointments only).
ALTER TABLE appointments ADD CONSTRAINT appt_no_dentist_overlap
  EXCLUDE USING gist (dentist_id WITH =, during WITH &&) WHERE (status NOT IN ('cancelled', 'no_show'));
ALTER TABLE appointments ADD CONSTRAINT appt_no_chair_overlap
  EXCLUDE USING gist (branch_id WITH =, chair WITH =, during WITH &&) WHERE (status NOT IN ('cancelled', 'no_show'));
CREATE INDEX appointments_branch_day_idx ON appointments USING gist (branch_id, during);

-- ───────────────────────────── Odontogram (FR-ODO-01..04) ─────────────────────────────
-- Append-only history: an entry is replaced by setting superseded_at, so the chart can be
-- rebuilt as it was at any moment (FR-ODO-04).

CREATE TABLE chart_entries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id    uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  tooth         text NOT NULL CHECK (tooth ~ '^[1-8][1-8]$'),              -- FDI, stored always
  surfaces      text[] NOT NULL DEFAULT '{}',                              -- M O D B L (L = lingual/palatal)
  condition     text NOT NULL CHECK (condition IN ('caries', 'filling', 'crown', 'missing', 'implant', 'root_canal',
                                                    'fracture', 'mobility', 'cosmetic', 'temp_crown', 'healthy')),
  state         text NOT NULL CHECK (state IN ('existing', 'planned', 'done')),
  procedure_id  uuid REFERENCES procedures(id),
  plan_item_id  uuid,
  note          text,
  recorded_by   uuid NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  CHECK (surfaces <@ ARRAY['M','O','D','B','L']::text[])
);
CREATE INDEX chart_entries_patient_idx ON chart_entries (patient_id, recorded_at);

-- ───────────────────────────── Treatment plans (FR-TPL-01..05) ─────────────────────────────

CREATE TABLE treatment_plans (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id         uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id          uuid NOT NULL REFERENCES branches(id),
  dentist_id         uuid NOT NULL REFERENCES users(id),
  title              text NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'presented', 'accepted', 'declined', 'completed', 'cancelled')),
  accepted_option_id uuid,
  accepted_at        timestamptz,
  acceptance         jsonb,                                  -- signer, signature image ref, device, channel
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plan_options (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id   uuid NOT NULL REFERENCES treatment_plans(id) ON DELETE CASCADE,
  label     text NOT NULL,
  position  int NOT NULL CHECK (position BETWEEN 1 AND 3),   -- FR-TPL-02: up to 3 options
  UNIQUE (plan_id, position)
);

CREATE TABLE plan_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  option_id      uuid NOT NULL REFERENCES plan_options(id) ON DELETE CASCADE,
  phase          int NOT NULL DEFAULT 1 CHECK (phase >= 1),
  session        int NOT NULL DEFAULT 1 CHECK (session >= 1),
  procedure_id   uuid NOT NULL REFERENCES procedures(id),
  tooth          text CHECK (tooth ~ '^[1-8][1-8]$'),
  surfaces       text[] NOT NULL DEFAULT '{}',
  fee            numeric(12,2) NOT NULL CHECK (fee >= 0),    -- from the branch price list; locked on acceptance
  discount       numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  discount_status text NOT NULL DEFAULT 'none' CHECK (discount_status IN ('none', 'pending', 'approved', 'rejected')),
  discount_approved_by uuid REFERENCES users(id),
  status         text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'done', 'cancelled')),
  completed_at   timestamptz,
  completed_by   uuid REFERENCES users(id),
  CHECK (discount <= fee)
);
ALTER TABLE chart_entries ADD CONSTRAINT chart_plan_item_fk FOREIGN KEY (plan_item_id) REFERENCES plan_items(id) ON DELETE SET NULL;

-- ───────────────────────────── Billing (FR-BIL-01..03) ─────────────────────────────

CREATE TABLE charges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES patients(id),
  branch_id    uuid NOT NULL REFERENCES branches(id),
  plan_item_id uuid UNIQUE REFERENCES plan_items(id),       -- a procedure posts once
  procedure_id uuid REFERENCES procedures(id),
  description  text NOT NULL,
  tooth        text,
  amount       numeric(12,2) NOT NULL,                       -- net of discount
  invoice_id   uuid,
  posted_by    uuid,
  posted_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cash_shifts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL REFERENCES branches(id),
  opened_by       uuid NOT NULL REFERENCES users(id),
  opened_at       timestamptz NOT NULL DEFAULT now(),
  opening_float   numeric(12,2) NOT NULL DEFAULT 0,
  closed_by       uuid REFERENCES users(id),
  closed_at       timestamptz,
  expected_cash   numeric(12,2),
  counted_cash    numeric(12,2),
  note            text
);
CREATE UNIQUE INDEX cash_shifts_one_open ON cash_shifts (branch_id, opened_by) WHERE closed_at IS NULL;

CREATE TABLE receipts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number      text NOT NULL,
  patient_id  uuid NOT NULL REFERENCES patients(id),
  branch_id   uuid NOT NULL REFERENCES branches(id),
  shift_id    uuid REFERENCES cash_shifts(id),
  total       numeric(12,2) NOT NULL CHECK (total > 0),
  received_by uuid NOT NULL REFERENCES users(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- Split payment = several lines on one receipt (FR-BIL-02).
CREATE TABLE payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  receipt_id  uuid NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  method      text NOT NULL CHECK (method IN ('cash', 'card', 'bank_transfer', 'local_wallet', 'patient_wallet')),
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  reference   text
);

CREATE TABLE invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number      text NOT NULL,
  kind        text NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'credit_note')),
  patient_id  uuid NOT NULL REFERENCES patients(id),
  branch_id   uuid NOT NULL REFERENCES branches(id),
  total       numeric(12,2) NOT NULL,
  reason      text,
  original_invoice_id uuid REFERENCES invoices(id),
  issued_by   uuid NOT NULL REFERENCES users(id),
  issued_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  CHECK (kind = 'invoice' OR (original_invoice_id IS NOT NULL AND reason IS NOT NULL))
);
ALTER TABLE charges ADD CONSTRAINT charges_invoice_fk FOREIGN KEY (invoice_id) REFERENCES invoices(id);

-- ───────────────────────────── E-prescribing & consent (FR-RX-01..08) ─────────────────────────────

-- Platform formulary (shared by all tenants; maintained by HOLOOL).
CREATE TABLE drugs (
  id          text PRIMARY KEY,                    -- e.g. 'amoxicillin-500-cap'
  generic     text NOT NULL,                       -- normalised generic name, e.g. 'amoxicillin'
  name_en     text NOT NULL,
  name_ar     text NOT NULL,
  form        text NOT NULL,
  strength    text NOT NULL,
  classes     text[] NOT NULL DEFAULT '{}'         -- e.g. {penicillin, beta_lactam, antibiotic}
);

CREATE TABLE prescriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id),
  branch_id   uuid NOT NULL REFERENCES branches(id),
  dentist_id  uuid NOT NULL REFERENCES users(id),
  appointment_id uuid REFERENCES appointments(id),
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'signed', 'cancelled')),
  signed_at   timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prescription_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  prescription_id uuid NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  drug_id         text NOT NULL REFERENCES drugs(id),
  dose            text NOT NULL,
  frequency       text NOT NULL,
  duration_days   int NOT NULL CHECK (duration_days > 0),
  instructions    text,
  alerts          jsonb NOT NULL DEFAULT '[]',     -- findings at the time it was added (FR-RX-03)
  override_reason text                             -- required for blocking alerts (FR-RX-04)
);

CREATE TABLE consent_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  procedure_category text,
  title_ar    text NOT NULL,
  title_en    text NOT NULL,
  body_ar     text NOT NULL,
  body_en     text NOT NULL,
  is_active   boolean NOT NULL DEFAULT true
);

CREATE TABLE consents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id),
  template_id uuid NOT NULL REFERENCES consent_templates(id),
  locale      text NOT NULL CHECK (locale IN ('ar', 'en')),
  body        text NOT NULL,                       -- text as signed
  link_token  text UNIQUE,                         -- signing on the patient's phone
  signed_at   timestamptz,
  signer_name text,
  signature   text,                                -- data URL / object-store key
  device      text,
  created_by  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── Row-level security for the new tables ─────────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['doc_sequences', 'procedures', 'price_list', 'medical_items', 'dentist_leaves', 'appointments', 'chart_entries',
                           'treatment_plans', 'plan_options', 'plan_items', 'charges', 'cash_shifts', 'receipts', 'payments',
                           'invoices', 'prescriptions', 'prescription_items', 'consent_templates', 'consents']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
