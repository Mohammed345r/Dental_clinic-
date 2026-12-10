-- Phase 1.1: patient wallet (16.3 LOY-WALLET), inventory with bills of materials (12.3 OPS-INV, FR-ODO-05),
-- and verification codes printed as QR on prescriptions and signed consents (FR-RX-06, FR-RX-08).

-- ───────────────────────────── Patient wallet (FR-WAL-01..06)
-- One wallet per patient per clinic: the balance is the sum of its posted movements and never goes below zero.
CREATE TABLE wallet_movements (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES patients(id),
  kind         text NOT NULL CHECK (kind IN ('payment', 'overpayment', 'refund', 'loyalty', 'referral', 'adjustment', 'transfer')),
  amount       numeric(12,2) NOT NULL CHECK (amount <> 0),     -- + into the wallet, − out of it
  status       text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'pending', 'rejected')),
  receipt_id   uuid REFERENCES receipts(id),
  refund_method text CHECK (refund_method IN ('cash', 'card', 'bank_transfer')),
  shift_id     uuid REFERENCES cash_shifts(id),                -- a cash refund leaves this drawer
  note         text,
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid REFERENCES users(id),
  decided_at   timestamptz,
  CHECK (kind <> 'refund' OR (amount < 0 AND refund_method IS NOT NULL))
);
CREATE INDEX wallet_movements_patient ON wallet_movements (patient_id, created_at);

-- ───────────────────────────── Inventory (FR-INV-01..03)
CREATE TABLE inventory_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sku           text NOT NULL,
  name_ar       text NOT NULL,
  name_en       text NOT NULL,
  unit          text NOT NULL DEFAULT 'pcs',
  reorder_level numeric(12,2) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku)
);

-- A batch lives in one place: a branch, or the central warehouse (branch_id NULL).
CREATE TABLE stock_batches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id     uuid NOT NULL REFERENCES inventory_items(id),
  branch_id   uuid REFERENCES branches(id),
  batch_no    text,
  expires_on  date,
  unit_cost   numeric(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  qty         numeric(12,2) NOT NULL CHECK (qty >= 0),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_batches_place ON stock_batches (item_id, branch_id, expires_on);

-- Every change in stock, signed. A use with no batch left is recorded without a batch (a shortage to fix by a count).
CREATE TABLE stock_movements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id     uuid NOT NULL REFERENCES inventory_items(id),
  batch_id    uuid REFERENCES stock_batches(id),
  branch_id   uuid REFERENCES branches(id),
  kind        text NOT NULL CHECK (kind IN ('receive', 'use', 'transfer_out', 'transfer_in', 'count', 'adjust')),
  qty         numeric(12,2) NOT NULL CHECK (qty <> 0),
  unit_cost   numeric(12,2),
  ref_type    text,                 -- 'charge' (procedure done), 'transfer', 'count'
  ref_id      uuid,
  note        text,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_item ON stock_movements (item_id, branch_id, created_at);

-- Bill of materials per procedure (FR-INV-02): completing it deducts these.
CREATE TABLE procedure_materials (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  procedure_id uuid NOT NULL REFERENCES procedures(id),
  item_id      uuid NOT NULL REFERENCES inventory_items(id),
  qty          numeric(12,2) NOT NULL CHECK (qty > 0),
  PRIMARY KEY (procedure_id, item_id)
);

-- ───────────────────────────── Verification codes for printed documents
ALTER TABLE prescriptions ADD COLUMN verify_code text UNIQUE;
ALTER TABLE consents ADD COLUMN verify_code text UNIQUE;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['wallet_movements', 'inventory_items', 'stock_batches', 'stock_movements', 'procedure_materials']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
