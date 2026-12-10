-- Phase 4c: operations — lab cases (OPS-LAB, FR-LAB-01/02), dentist commission and monthly statements
-- (OPS-COMM, FR-COM-01..03), true cost and margin per procedure (OPS-COST, FR-CST-01/02), and ortho
-- contracts with instalments and revenue recognised over the treatment (RCM-ORTHO, FR-ORA-01/02).

-- Who did the procedure: the plan's dentist, or the user who recorded it. Commission and margin follow it.
ALTER TABLE charges ADD COLUMN dentist_id uuid REFERENCES users(id);
UPDATE charges c SET dentist_id = coalesce(
  (SELECT tp.dentist_id FROM plan_items pi JOIN plan_options po ON po.id = pi.option_id JOIN treatment_plans tp ON tp.id = po.plan_id WHERE pi.id = c.plan_item_id),
  c.posted_by);
CREATE INDEX charges_dentist ON charges (dentist_id, posted_at);

-- ── Lab cases
CREATE TABLE lab_cases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number        text NOT NULL,
  patient_id    uuid NOT NULL REFERENCES patients(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  dentist_id    uuid NOT NULL REFERENCES users(id),
  plan_item_id  uuid REFERENCES plan_items(id),     -- the planned crown / bridge / denture this job is for
  charge_id     uuid REFERENCES charges(id),        -- set when that procedure is done
  lab_name      text NOT NULL,                      -- an outside lab by name; connected partners come with LAB-PARTNER
  partner_id    uuid,
  work          text NOT NULL,                      -- e.g. "Zirconia crown"
  teeth         text[] NOT NULL DEFAULT '{}',
  shade         text,
  due_date      date,
  fit_appointment_id uuid REFERENCES appointments(id),
  status        text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'at_lab', 'returned', 'fitted', 'cancelled')),
  cost          numeric(12,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),   -- the lab's invoice for the job
  invoice_ref   text,
  remake_of     uuid REFERENCES lab_cases(id),
  remake_reason text CHECK (remake_reason IN ('fit', 'shade', 'contact', 'breakage', 'other')),
  notes         text,
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lab_cases_open ON lab_cases (tenant_id, due_date) WHERE status IN ('sent', 'at_lab');
CREATE INDEX lab_cases_patient ON lab_cases (patient_id);

-- Every step with its date and who recorded it (FR-LAB-01).
CREATE TABLE lab_case_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id    uuid NOT NULL REFERENCES lab_cases(id) ON DELETE CASCADE,
  status     text NOT NULL,
  note       text,
  by_user    uuid REFERENCES users(id),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lab_case_events_case ON lab_case_events (case_id, at);

-- ── Commission
CREATE TABLE commission_schemes (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  dentist_id    uuid NOT NULL REFERENCES users(id),
  -- production: % of fees done; collection: % of what was collected on them; per_procedure: a fixed amount
  -- per procedure code; salary_plus: a monthly salary plus % of production.
  basis         text NOT NULL CHECK (basis IN ('production', 'collection', 'per_procedure', 'salary_plus')),
  pct           numeric(5,2) NOT NULL DEFAULT 0 CHECK (pct BETWEEN 0 AND 100),
  salary        numeric(12,2) NOT NULL DEFAULT 0 CHECK (salary >= 0),
  per_procedure jsonb NOT NULL DEFAULT '{}',          -- { "CRN-ZR": 600, "default": 100 }
  deduct_lab    boolean NOT NULL DEFAULT true,         -- FR-COM-02: lab and partner costs come off the base
  updated_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dentist_id)
);

-- A month closed for payroll: the statement is frozen as it was sent (FR-COM-03).
CREATE TABLE commission_statements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  dentist_id  uuid NOT NULL REFERENCES users(id),
  month       date NOT NULL,                            -- first day of the month
  statement   jsonb NOT NULL,
  total       numeric(12,2) NOT NULL,
  closed_by   uuid NOT NULL REFERENCES users(id),
  closed_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dentist_id, month)
);

-- ── True cost: the clinic's cost of one chair hour (rent, staff, utilities), set by the owner (FR-CST-01).
ALTER TABLE tenants ADD COLUMN costing jsonb NOT NULL DEFAULT '{}';

-- ── Ortho contracts (RCM-ORTHO)
CREATE TABLE ortho_contracts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number         text NOT NULL,
  patient_id     uuid NOT NULL REFERENCES patients(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  dentist_id     uuid NOT NULL REFERENCES users(id),
  kind           text NOT NULL DEFAULT 'braces' CHECK (kind IN ('braces', 'aligners')),
  title          text NOT NULL,
  contract_value numeric(12,2) NOT NULL CHECK (contract_value > 0),
  down_payment   numeric(12,2) NOT NULL DEFAULT 0 CHECK (down_payment >= 0),
  instalments    int NOT NULL CHECK (instalments BETWEEN 0 AND 120),
  months         int NOT NULL CHECK (months BETWEEN 1 AND 120),   -- the treatment period revenue is spread over
  start_date     date NOT NULL,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  ended_on       date,
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (down_payment <= contract_value)
);
CREATE TABLE ortho_instalments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contract_id uuid NOT NULL REFERENCES ortho_contracts(id) ON DELETE CASCADE,
  seq         int NOT NULL,                              -- 0 is the down payment
  due_date    date NOT NULL,
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  charge_id   uuid REFERENCES charges(id),              -- billed to the patient's account when due
  UNIQUE (contract_id, seq)
);
CREATE INDEX ortho_instalments_due ON ortho_instalments (due_date) WHERE charge_id IS NULL;
-- An instalment's charge is the contract's, not production of the month: revenue follows the treatment.
ALTER TABLE charges ADD COLUMN ortho_contract_id uuid REFERENCES ortho_contracts(id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lab_cases', 'lab_case_events', 'commission_schemes', 'commission_statements', 'ortho_contracts', 'ortho_instalments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
