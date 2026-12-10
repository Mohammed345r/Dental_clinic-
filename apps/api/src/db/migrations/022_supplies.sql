-- Phase 6c: supplies marketplace and delivery (OPS-MKT, FR-MKT-01..04; GTM-SUPPLY, FR-SUP-01/02).

-- The catalog is the platform's: HOLOOL and the distributors it approves. Every clinic reads it; only the Admin writes.
CREATE TABLE supply_vendors (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name_ar        text NOT NULL,
  name_en        text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('holool', 'distributor')),
  currency       text NOT NULL CHECK (currency IN ('EGP', 'SAR', 'AED', 'USD')),
  delivery_days  int NOT NULL DEFAULT 2 CHECK (delivery_days BETWEEN 0 AND 60),
  delivery_fee   numeric(12,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  min_order      numeric(12,2) NOT NULL DEFAULT 0 CHECK (min_order >= 0),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name_en, currency)
);

CREATE TABLE supply_products (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id   uuid NOT NULL REFERENCES supply_vendors(id),
  sku         text NOT NULL,
  name_ar     text NOT NULL,
  name_en     text NOT NULL,
  category    text NOT NULL DEFAULT 'general',
  unit        text NOT NULL DEFAULT 'pcs',              -- the stock unit, as the clinic counts it
  pack_size   numeric(12,2) NOT NULL DEFAULT 1 CHECK (pack_size > 0),  -- stock units in one pack
  pack_ar     text,
  pack_en     text,
  price       numeric(12,2) NOT NULL CHECK (price >= 0), -- per pack, in the vendor's currency
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vendor_id, sku)
);
CREATE INDEX supply_products_vendor ON supply_products (vendor_id, category);

-- A clinic's stock item can be tied to a catalog product, and reordered on its own (FR-MKT-04).
ALTER TABLE inventory_items
  ADD COLUMN supply_product_id uuid REFERENCES supply_products(id),
  ADD COLUMN auto_reorder boolean NOT NULL DEFAULT false,
  ADD COLUMN reorder_packs numeric(12,2) CHECK (reorder_packs IS NULL OR reorder_packs > 0);

CREATE TABLE supply_settings (
  tenant_id      uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  monthly_budget numeric(12,2) CHECK (monthly_budget IS NULL OR monthly_budget >= 0),
  updated_by     uuid REFERENCES users(id),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE purchase_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number        text NOT NULL,
  vendor_id     uuid NOT NULL REFERENCES supply_vendors(id),
  branch_id     uuid REFERENCES branches(id),           -- deliver to; NULL = the central warehouse
  status        text NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'approved', 'confirmed', 'shipped', 'delivered', 'received', 'cancelled')),
  source        text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'alert', 'auto')),
  currency      text NOT NULL,
  subtotal      numeric(12,2) NOT NULL DEFAULT 0,
  delivery_fee  numeric(12,2) NOT NULL DEFAULT 0,
  credit_used   numeric(12,2) NOT NULL DEFAULT 0,
  total         numeric(12,2) NOT NULL DEFAULT 0,       -- what the clinic pays: subtotal + delivery - credit
  over_budget   boolean NOT NULL DEFAULT false,
  note          text,
  created_by    uuid REFERENCES users(id),
  approved_by   uuid REFERENCES users(id),
  approved_at   timestamptz,
  confirmed_at  timestamptz,
  shipped_at    timestamptz,
  carrier       text,
  tracking_ref  text,
  expected_on   date,
  delivered_at  timestamptz,
  received_at   timestamptz,
  received_by   uuid REFERENCES users(id),
  cancelled_at  timestamptz,
  cancel_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);
CREATE INDEX purchase_orders_status ON purchase_orders (tenant_id, status, created_at DESC);
CREATE INDEX purchase_orders_all ON purchase_orders (status, created_at DESC);

CREATE TABLE purchase_order_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  po_id          uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id     uuid NOT NULL REFERENCES supply_products(id),
  item_id        uuid REFERENCES inventory_items(id),
  packs          numeric(12,2) NOT NULL CHECK (packs > 0),
  unit_price     numeric(12,2) NOT NULL,                -- per pack, fixed when the line was added
  received_packs numeric(12,2),
  batch_no       text,
  expires_on     date,
  UNIQUE (po_id, product_id)
);

CREATE TABLE purchase_order_events (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  po_id       uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  actor_kind  text NOT NULL CHECK (actor_kind IN ('user', 'admin', 'system')),
  actor_id    uuid,
  detail      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX purchase_order_events_po ON purchase_order_events (po_id, id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['supply_settings', 'purchase_orders', 'purchase_order_lines', 'purchase_order_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (app_is_platform() OR tenant_id = app_tenant()) WITH CHECK (app_is_platform() OR tenant_id = app_tenant())', t);
  END LOOP;
END $$;
