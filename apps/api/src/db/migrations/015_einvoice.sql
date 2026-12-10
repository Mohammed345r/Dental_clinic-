-- Phase 4a: tax e-invoicing (RCM-EINV, FR-EINV-01..03), local payment methods and card links (FR-EINV-04).

-- The clinic's tax identity. KSA: VAT number, CR, address (ZATCA); Egypt: registration number, branch and activity code (ETA).
-- Credentials for the authority (ZATCA CSID, ETA client id/secret) live here too, readable only inside the tenant.
ALTER TABLE tenants
  ADD COLUMN tax jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN einvoice_enabled boolean NOT NULL DEFAULT false;

-- KSA: private dental care for Saudi citizens is zero-rated; everyone else pays VAT.
ALTER TABLE patients ADD COLUMN nationality text CHECK (nationality ~ '^[A-Z]{2}$');

-- The tax split of each invoice. Price lists include VAT, so the total a patient owes never changes.
ALTER TABLE invoices
  ADD COLUMN subtotal numeric(12,2),
  ADD COLUMN vat numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN vat_rate numeric(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN vat_category text NOT NULL DEFAULT 'O' CHECK (vat_category IN ('S', 'Z', 'E', 'O'));
UPDATE invoices SET subtotal = total WHERE subtotal IS NULL;
ALTER TABLE invoices ALTER COLUMN subtotal SET NOT NULL;

-- One authority document per invoice or credit note: what was sent, what came back.
CREATE TABLE einvoice_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_id   uuid NOT NULL REFERENCES invoices(id),
  authority    text NOT NULL CHECK (authority IN ('ZATCA', 'ETA')),
  mode         text NOT NULL CHECK (mode IN ('clearance', 'reporting', 'receipt')),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cleared', 'reported', 'accepted', 'rejected')),
  icv          int NOT NULL,                      -- the tenant's document counter (ZATCA ICV)
  uuid         text NOT NULL,
  hash         text NOT NULL,                     -- this document's hash; the next one carries it as the previous hash
  previous_hash text NOT NULL,
  qr           text,
  document     text NOT NULL,                     -- UBL XML (ZATCA) or JSON (ETA)
  response     jsonb,
  errors       jsonb NOT NULL DEFAULT '[]',
  warnings     jsonb NOT NULL DEFAULT '[]',
  attempts     int NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  done_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id),
  UNIQUE (tenant_id, icv)
);
CREATE INDEX einvoice_pending ON einvoice_documents (status, created_at) WHERE status IN ('pending', 'rejected');

-- FR-EINV-04: the local ways to pay, per country.
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN
  ('cash', 'card', 'bank_transfer', 'local_wallet', 'patient_wallet', 'mada', 'apple_pay', 'fawry', 'valu', 'instapay', 'card_link'));

-- A card payment link sent to the patient by WhatsApp or SMS.
CREATE TABLE payment_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  patient_id  uuid NOT NULL REFERENCES patients(id),
  branch_id   uuid NOT NULL REFERENCES branches(id),
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  note        text,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'cancelled', 'expired')),
  created_by  uuid NOT NULL REFERENCES users(id),
  receipt_id  uuid REFERENCES receipts(id),
  provider_ref text,
  expires_at  timestamptz NOT NULL,
  paid_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['einvoice_documents', 'payment_links']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
