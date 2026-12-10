-- Phase 4b: insurance — payers and their rules, patient policies, eligibility (RCM-ELIG), clean claims
-- (RCM-SCRUB), the denial queue and appeals (RCM-DENY), the insurance coordinator (RCM-AIC), and the
-- country claim rails (RCM-RAILS: Nphies in KSA, eClaimLink / Shafafiya in the UAE, UHIA and TPAs in Egypt).

CREATE TABLE payers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  rail        text NOT NULL DEFAULT 'manual' CHECK (rail IN ('nphies', 'eclaimlink', 'shafafiya', 'uhia', 'tpa', 'manual')),
  payer_code  text,                                  -- the payer's id on its rail (Nphies license, eClaimLink payer id...)
  -- Coverage % by procedure category, co-pay, annual limit, codes that need X-rays / pre-authorisation /
  -- a narrative, frequency limits, exclusions and waiting periods. See domain/insurance.ts.
  rules       jsonb NOT NULL DEFAULT '{}',
  policy_text text,                                  -- the policy document as text, for the coordinator (FR-AIC-01)
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE patient_policies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id),
  payer_id    uuid NOT NULL REFERENCES payers(id),
  member_no   text NOT NULL,
  policy_no   text,
  class       text,                                  -- the plan tier on the card (VIP, A, B...)
  valid_from  date,
  valid_to    date,
  is_active   boolean NOT NULL DEFAULT true,
  -- The last eligibility answer: eligible, coverage by category, co-pay, limit and what is left (FR-ELG-01).
  eligibility jsonb,
  checked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX patient_policies_patient ON patient_policies (patient_id) WHERE is_active;

CREATE TABLE eligibility_checks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  policy_id      uuid NOT NULL REFERENCES patient_policies(id),
  appointment_id uuid REFERENCES appointments(id),
  result         jsonb NOT NULL,
  rail_ref       text,
  checked_by     uuid REFERENCES users(id),            -- null: the nightly check before the visit
  created_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE appointments ADD COLUMN eligibility_id uuid REFERENCES eligibility_checks(id);

CREATE TABLE claims (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number         text NOT NULL,
  patient_id     uuid NOT NULL REFERENCES patients(id),
  policy_id      uuid NOT NULL REFERENCES patient_policies(id),
  payer_id       uuid NOT NULL REFERENCES payers(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  dentist_id     uuid REFERENCES users(id),
  kind           text NOT NULL DEFAULT 'claim' CHECK (kind IN ('claim', 'preauth')),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'partial', 'paid', 'rejected', 'appealed', 'closed')),
  total          numeric(12,2) NOT NULL,             -- the fees
  claimed        numeric(12,2) NOT NULL,             -- the insurance share asked for
  approved       numeric(12,2),
  paid           numeric(12,2) NOT NULL DEFAULT 0,
  issues         jsonb NOT NULL DEFAULT '[]',        -- the scrubber's findings (FR-CLM-01)
  narrative      text,
  narrative_status text NOT NULL DEFAULT 'none' CHECK (narrative_status IN ('none', 'draft', 'approved')),
  preauth_ref    text,
  rail_ref       text,
  denial_code    text,
  denial_reason  text,
  appeal_letter  text,
  appeal_status  text CHECK (appeal_status IN ('draft', 'submitted', 'won', 'lost')),
  submitted_at   timestamptz,
  decided_at     timestamptz,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);
CREATE INDEX claims_status ON claims (tenant_id, status);

CREATE TABLE claim_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id    uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  charge_id   uuid REFERENCES charges(id),
  plan_item_id uuid REFERENCES plan_items(id),       -- a pre-authorisation is for planned work
  procedure_id uuid REFERENCES procedures(id),
  code        text NOT NULL,
  category    text NOT NULL,
  description text NOT NULL,
  tooth       text,
  service_date date NOT NULL,
  amount      numeric(12,2) NOT NULL,
  claimed     numeric(12,2) NOT NULL,
  approved    numeric(12,2),
  image_ids   uuid[] NOT NULL DEFAULT '{}',          -- the X-rays attached (FR-CLM-02)
  denial_code text
);
CREATE UNIQUE INDEX claim_items_charge ON claim_items (charge_id) WHERE charge_id IS NOT NULL;

-- What the payer paid, as reconciled from the rail or entered by hand.
CREATE TABLE claim_payments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id   uuid NOT NULL REFERENCES claims(id),
  amount     numeric(12,2) NOT NULL CHECK (amount > 0),
  reference  text,
  paid_at    date NOT NULL DEFAULT current_date,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The insurance share of a charge is not the patient's to pay: the account shows it apart.
ALTER TABLE charges ADD COLUMN insurance_share numeric(12,2) NOT NULL DEFAULT 0;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payers', 'patient_policies', 'eligibility_checks', 'claims', 'claim_items', 'claim_payments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

-- The clinic's own connection to each rail (provider license, endpoint, credentials). Never sent to the browser.
ALTER TABLE tenants ADD COLUMN rails jsonb NOT NULL DEFAULT '{}';
