-- FR-AIX-01..03: AI reads radiographs; the dentist accepts, rejects or edits each finding.
-- FR-IQC-01/02: quality flags at capture, and retakes counted per operator and branch.
ALTER TABLE images
  ADD COLUMN ai_status  text CHECK (ai_status IN ('pending', 'done', 'failed', 'unavailable')),
  ADD COLUMN ai_model   text,
  ADD COLUMN ai_at      timestamptz,
  ADD COLUMN ai_error   text,
  ADD COLUMN quality    jsonb,                                -- { issues: [{code, severity, note}], retake_suggested }
  ADD COLUMN retake_of  uuid REFERENCES images(id);           -- this image replaces a flagged one

CREATE TABLE image_findings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  image_id     uuid NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES patients(id),
  kind         text NOT NULL CHECK (kind IN ('caries', 'bone_loss', 'periapical_lesion', 'calculus', 'restoration',
                                             'crown', 'root_canal', 'implant', 'missing')),
  tooth        text CHECK (tooth ~ '^[1-8][1-8]$'),
  surfaces     text[] NOT NULL DEFAULT '{}' CHECK (surfaces <@ ARRAY['M','O','D','B','L']::text[]),
  box          jsonb NOT NULL,                              -- {x, y, w, h} in original image pixels
  confidence   numeric(4,3) CHECK (confidence BETWEEN 0 AND 1),
  severity     text CHECK (severity IN ('initial', 'moderate', 'advanced')),
  note         text,
  source       text NOT NULL DEFAULT 'ai' CHECK (source IN ('ai', 'dentist')),
  status       text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected')),
  edited       boolean NOT NULL DEFAULT false,              -- the dentist changed what the AI proposed
  decided_by   uuid REFERENCES users(id),
  decided_at   timestamptz,
  chart_entry_ids uuid[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX image_findings_image ON image_findings (image_id);
CREATE INDEX image_findings_patient ON image_findings (patient_id) WHERE status = 'accepted';

-- What each AI call cost, per tenant and feature: AI credits (FR-SCR-05) and the platform's own bill.
CREATE TABLE ai_usage (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  feature       text NOT NULL,                              -- radiograph, scribe, referral, …
  model         text NOT NULL,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  units         numeric(10,2) NOT NULL DEFAULT 0,           -- minutes of audio for the scribe
  entity_id     uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_month ON ai_usage (tenant_id, feature, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['image_findings', 'ai_usage']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
