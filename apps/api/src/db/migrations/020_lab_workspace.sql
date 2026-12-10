-- Phase 6a: the digital lab (FRD 15) and partner access (FRD 3.5).
-- LAB-WS case workspace (FR-LWS-01..06), LAB-FLOW design and production (FR-LFL-01..05),
-- LAB-PARTNER outside partners (FR-PRT-01..06, FR-PKG-14..16), LAB-COMMS case talk (FR-LCM-01..06).

-- ── The case gets a product, a material and a stage on the board.
ALTER TABLE lab_cases
  ADD COLUMN product_type text NOT NULL DEFAULT 'other'
    CHECK (product_type IN ('crown', 'bridge', 'veneer', 'implant_crown', 'aligners', 'denture', 'night_guard', 'other')),
  ADD COLUMN material text,
  ADD COLUMN stage text NOT NULL DEFAULT 'new'
    CHECK (stage IN ('new', 'design', 'approval', 'production', 'delivered', 'fitted', 'cancelled')),
  ADD COLUMN stage_at timestamptz NOT NULL DEFAULT now(),
  -- What a partner may know of the patient (FR-PRT-02): first name and initial, sex, age. Never phone, address or file.
  ADD COLUMN patient_ref text,
  ADD COLUMN dentist_name text,
  ADD COLUMN assigned_at timestamptz,
  ADD COLUMN delivered_at timestamptz;
UPDATE lab_cases SET stage = CASE status WHEN 'sent' THEN 'new' WHEN 'at_lab' THEN 'production' WHEN 'returned' THEN 'delivered' ELSE status END;
ALTER TABLE lab_cases ADD CONSTRAINT lab_cases_partner_fk FOREIGN KEY (partner_id) REFERENCES tenants(id);
CREATE INDEX lab_cases_partner ON lab_cases (partner_id, stage) WHERE partner_id IS NOT NULL;

-- History says who did what, on which side (FR-LWS-05): uploads and downloads too.
ALTER TABLE lab_case_events
  ALTER COLUMN status DROP NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'status',
  ADD COLUMN party text NOT NULL DEFAULT 'clinic' CHECK (party IN ('clinic', 'partner', 'system')),
  ADD COLUMN by_name text,
  ADD COLUMN detail jsonb NOT NULL DEFAULT '{}';

-- ── Partners (FR-PRT-01, FR-PKG-14/15): one row per clinic ↔ partner connection.
CREATE TABLE partner_links (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,   -- the clinic
  partner_tenant_id uuid REFERENCES tenants(id),                              -- set when the partner accepts
  clinic_name       text NOT NULL,
  name              text NOT NULL,
  email             text NOT NULL,
  kind              text NOT NULL DEFAULT 'lab' CHECK (kind IN ('lab', 'aligners', 'other')),
  status            text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'revoked')),
  token_hash        text UNIQUE,
  invited_by        uuid NOT NULL REFERENCES users(id),
  invited_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at       timestamptz,
  revoked_at        timestamptz,
  revoked_by        uuid REFERENCES users(id)
);
CREATE UNIQUE INDEX partner_links_once ON partner_links (tenant_id, partner_tenant_id) WHERE partner_tenant_id IS NOT NULL AND status <> 'revoked';
CREATE UNIQUE INDEX partner_links_email ON partner_links (tenant_id, lower(email)) WHERE status = 'invited';

-- ── Files on the case (FR-LWS-02, FR-LFL-01, FR-PRT-03/05): every version kept.
CREATE TABLE lab_case_files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id       uuid NOT NULL REFERENCES lab_cases(id) ON DELETE CASCADE,
  slot          text NOT NULL CHECK (slot IN ('scan', 'cbct', 'xray', 'photo', 'dsd', 'prescription', 'design', 'output', 'invoice', 'voice', 'other')),
  name          text NOT NULL,
  mime          text NOT NULL,
  bytes         bigint NOT NULL CHECK (bytes > 0),
  storage_key   text NOT NULL,
  image_id      uuid REFERENCES images(id),          -- when it came from the patient's imaging
  version       int NOT NULL DEFAULT 1,
  party         text NOT NULL CHECK (party IN ('clinic', 'partner')),
  uploaded_by   uuid NOT NULL REFERENCES users(id),
  uploaded_by_name text NOT NULL,
  shared        boolean NOT NULL DEFAULT true,       -- the partner sees only files the case needs (FR-PRT-02)
  -- design review (FR-LFL-02): only for slot = 'design'
  review        text CHECK (review IN ('pending', 'approved', 'rejected')),
  review_note   text,
  reviewed_by   uuid REFERENCES users(id),
  reviewed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lab_case_files_case ON lab_case_files (case_id, slot, version);

-- ── Step checklists (FR-LFL-03/04): the owner's list per product, copied onto each case.
CREATE TABLE lab_step_templates (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_type text NOT NULL,
  steps        jsonb NOT NULL,           -- [{ name, kind: 'design' | 'production' }]
  updated_by   uuid REFERENCES users(id),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, product_type)
);
CREATE TABLE lab_case_steps (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id      uuid NOT NULL REFERENCES lab_cases(id) ON DELETE CASCADE,
  position     int NOT NULL,
  name         text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('design', 'production')),
  done_at      timestamptz,
  done_by      uuid REFERENCES users(id),
  done_by_name text,
  party        text CHECK (party IN ('clinic', 'partner', 'system')),
  UNIQUE (case_id, position)
);

-- ── Case talk (FR-LCM-01..05)
CREATE TABLE lab_case_comments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id       uuid NOT NULL REFERENCES lab_cases(id) ON DELETE CASCADE,
  party         text NOT NULL CHECK (party IN ('clinic', 'partner')),
  author_id     uuid NOT NULL REFERENCES users(id),
  author_name   text NOT NULL,
  body          text NOT NULL DEFAULT '',
  lang          text NOT NULL DEFAULT 'ar' CHECK (lang IN ('ar', 'en')),
  translation   text,                                   -- into the other side's language (FR-LCM-03)
  tooth         text CHECK (tooth ~ '^\d{2}$'),
  pin           jsonb,                                  -- { file_id, x, y } as fractions of the picture
  mentions      uuid[] NOT NULL DEFAULT '{}',
  mention_partner boolean NOT NULL DEFAULT false,
  voice_file_id uuid REFERENCES lab_case_files(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lab_case_comments_case ON lab_case_comments (case_id, created_at);
CREATE TABLE lab_case_followers (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  case_id   uuid NOT NULL REFERENCES lab_cases(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (case_id, user_id)
);

-- ── Row security. The clinic owns every row; the partner sees a case only while it is assigned
-- to it and the connection is active, and through the case its files, steps and comments.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['partner_links', 'lab_case_files', 'lab_step_templates', 'lab_case_steps', 'lab_case_comments', 'lab_case_followers']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

CREATE POLICY partner_side ON partner_links
  USING (partner_tenant_id = app_tenant()) WITH CHECK (partner_tenant_id = app_tenant());

CREATE POLICY partner_side ON lab_cases
  USING (partner_id = app_tenant() AND EXISTS (
    SELECT 1 FROM partner_links pl WHERE pl.tenant_id = lab_cases.tenant_id AND pl.partner_tenant_id = app_tenant() AND pl.status = 'active'))
  WITH CHECK (partner_id = app_tenant());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lab_case_events', 'lab_case_steps', 'lab_case_comments']
  LOOP
    EXECUTE format($p$CREATE POLICY partner_side ON %I
                      USING (EXISTS (SELECT 1 FROM lab_cases c WHERE c.id = case_id AND c.partner_id = app_tenant()))
                      WITH CHECK (EXISTS (SELECT 1 FROM lab_cases c WHERE c.id = case_id AND c.partner_id = app_tenant()))$p$, t);
  END LOOP;
END $$;

-- Files the clinic kept to itself stay out of the partner's view (FR-PRT-02).
CREATE POLICY partner_side ON lab_case_files
  USING (shared AND EXISTS (SELECT 1 FROM lab_cases c WHERE c.id = case_id AND c.partner_id = app_tenant()))
  WITH CHECK (shared AND EXISTS (SELECT 1 FROM lab_cases c WHERE c.id = case_id AND c.partner_id = app_tenant()));

-- The partner reads who follows a case (to tell them it moved) but cannot change the list.
CREATE POLICY partner_read ON lab_case_followers FOR SELECT
  USING (EXISTS (SELECT 1 FROM lab_cases c WHERE c.id = case_id AND c.partner_id = app_tenant()));

-- A partner's work tells the clinic's people (FR-LCM-05/06): it may queue messages for a clinic it is
-- connected to. Who receives a patient or dentist message is filled in by the sender, not the partner.
CREATE POLICY partner_notify ON outbox FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM partner_links pl WHERE pl.tenant_id = outbox.tenant_id AND pl.partner_tenant_id = app_tenant() AND pl.status = 'active'));
