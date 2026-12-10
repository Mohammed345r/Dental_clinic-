-- Phase 5a: practice intelligence (FRD domain 06) — KPI dashboards (BI-KPI), morning huddle (BI-HUDDLE),
-- missed-treatment engine (BI-MISSED), cash forecast with what-if (BI-FCST), no-show prediction and smart
-- fill (BI-NOSHOW), group roll-up, export and a read-only reporting API (BI-GROUP).

-- ── Settings (owner): huddle time and roles; no-show actions.
ALTER TABLE tenants
  ADD COLUMN huddle jsonb NOT NULL DEFAULT '{"send": false, "time": "08:00", "roles": []}',
  ADD COLUMN noshow jsonb NOT NULL DEFAULT '{"threshold": 0.35, "extra_reminder": true, "deposit": false, "deposit_amount": 0}';

-- ── FR-NSH-01: the score at booking, with the factors behind it.
ALTER TABLE appointments
  ADD COLUMN noshow_risk    numeric(4,3) CHECK (noshow_risk BETWEEN 0 AND 1),
  ADD COLUMN noshow_factors jsonb,
  ADD COLUMN waitlist_id    uuid;

-- ── FR-HUD-02: one WhatsApp briefing per branch per day.
CREATE TABLE huddle_sends (
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  day        date NOT NULL,
  recipients int NOT NULL DEFAULT 0,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, day)
);

-- ── FR-NSH-03: patients waiting for an earlier or any slot.
CREATE TABLE waitlist (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches(id),
  patient_id   uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  dentist_id   uuid REFERENCES users(id),             -- null = any dentist
  procedure_id uuid REFERENCES procedures(id),
  minutes      int NOT NULL DEFAULT 30 CHECK (minutes BETWEEN 5 AND 480),
  earliest     date NOT NULL DEFAULT current_date,
  latest       date,
  note         text,
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'booked', 'removed')),
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX waitlist_open ON waitlist (branch_id, earliest) WHERE status = 'waiting';
CREATE UNIQUE INDEX waitlist_one_per_patient ON waitlist (branch_id, patient_id) WHERE status = 'waiting';

-- A freed slot offered to several waiting patients at once; the first to confirm books it.
CREATE TABLE slot_offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches(id),
  freed_from   uuid REFERENCES appointments(id),      -- the cancelled visit
  dentist_id   uuid NOT NULL REFERENCES users(id),
  chair        int NOT NULL,
  during       tstzrange NOT NULL,
  category     text NOT NULL,
  procedure_id uuid REFERENCES procedures(id),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'taken', 'expired')),
  taken_by     uuid REFERENCES waitlist(id),
  appointment_id uuid REFERENCES appointments(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE slot_offer_sends (
  offer_id     uuid NOT NULL REFERENCES slot_offers(id) ON DELETE CASCADE,
  waitlist_id  uuid NOT NULL REFERENCES waitlist(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  answer       text CHECK (answer IN ('accepted', 'too_late', 'declined')),
  answered_at  timestamptz,
  PRIMARY KEY (offer_id, waitlist_id)
);

-- ── FR-MIS-02: outreach on unscheduled treatment, so the list shows who was already contacted.
CREATE TABLE treatment_outreach (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  plan_id     uuid REFERENCES treatment_plans(id) ON DELETE SET NULL,
  channel     text NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'call')),
  outcome     text CHECK (outcome IN ('no_answer', 'will_book', 'booked', 'not_now', 'declined')),
  note        text,
  by_user     uuid NOT NULL REFERENCES users(id),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX treatment_outreach_patient ON treatment_outreach (patient_id, at DESC);

-- ── FR-FCS-01: costs that repeat (rent, salaries, subscriptions) for the cash-out side of the forecast.
CREATE TABLE recurring_costs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id   uuid REFERENCES branches(id),           -- null = the whole clinic
  label       text NOT NULL,
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  every       text NOT NULL DEFAULT 'month' CHECK (every IN ('week', 'month')),
  starts_on   date NOT NULL DEFAULT current_date,
  ends_on     date,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- FR-FCS-02: saved what-if scenarios, compared side by side.
CREATE TABLE forecast_scenarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  params      jsonb NOT NULL,    -- { add_chairs, add_dentists, price_change_pct, extra_cost_month }
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ── FR-GRP-02: read-only reporting API keys. Only the hash is kept; the key is shown once.
CREATE TABLE api_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  prefix      text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  scopes      text[] NOT NULL DEFAULT '{reporting:read}',
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at  timestamptz
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['huddle_sends', 'waitlist', 'slot_offers', 'slot_offer_sends', 'treatment_outreach', 'recurring_costs', 'forecast_scenarios', 'api_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
