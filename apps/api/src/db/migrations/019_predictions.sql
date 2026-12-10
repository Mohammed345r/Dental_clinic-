-- Phase 5b: clinical prediction models (FRD §9): caries risk (PRD-CARIES), perio progression and tooth loss
-- (PRD-PERIO), surgical risk alerts (PRD-SURG) and the pilot oral–systemic screen (PRD-SYS).
-- FR-PRD-01..06: every score keeps its factors, model version and date; scores are recomputed when their
-- inputs change; dentists agree or disagree; missing key inputs give "insufficient data"; the Admin manages versions.

-- Platform-wide: which version of each model is live. The rules themselves are code (domain/predictions.ts);
-- rolling back means making an earlier version active again.
CREATE TABLE prediction_model_versions (
  model         text NOT NULL,
  version       text NOT NULL,
  notes_en      text NOT NULL DEFAULT '',
  notes_ar      text NOT NULL DEFAULT '',
  released_at   timestamptz NOT NULL DEFAULT now(),
  is_active     boolean NOT NULL DEFAULT false,
  activated_at  timestamptz,
  activated_by  uuid,
  PRIMARY KEY (model, version)
);
CREATE UNIQUE INDEX prediction_model_one_active ON prediction_model_versions (model) WHERE is_active;

-- Habits the record does not otherwise hold (FR-CAR-01 diet and fluoride, FR-PRP-01 smoking, FR-SYS-02 BMI).
CREATE TABLE patient_risk_factors (
  patient_id          uuid PRIMARY KEY REFERENCES patients(id) ON DELETE CASCADE,
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sugar               text CHECK (sugar IN ('low', 'moderate', 'high')),
  fluoride            text CHECK (fluoride IN ('none', 'toothpaste', 'toothpaste_plus')),
  smoking             text CHECK (smoking IN ('never', 'former', 'current')),
  cigarettes_per_day  int CHECK (cigarettes_per_day BETWEEN 0 AND 100),
  height_cm           numeric(5,1) CHECK (height_cm BETWEEN 50 AND 250),
  weight_kg           numeric(5,1) CHECK (weight_kg BETWEEN 10 AND 350),
  updated_by          uuid,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE predictions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  model            text NOT NULL,
  version          text NOT NULL,
  -- '' for a patient-level score; the plan item id for a surgical check
  subject          text NOT NULL DEFAULT '',
  status           text NOT NULL CHECK (status IN ('scored', 'insufficient')),
  level            text CHECK (level IN ('low', 'moderate', 'high', 'extreme')),
  value            numeric(8,4),
  result           jsonb NOT NULL DEFAULT '{}',
  factors          jsonb NOT NULL DEFAULT '[]',
  missing          text[] NOT NULL DEFAULT '{}',
  inputs_hash      text NOT NULL,
  computed_at      timestamptz NOT NULL DEFAULT now(),
  superseded_at    timestamptz,
  acknowledged_by  uuid REFERENCES users(id),
  acknowledged_at  timestamptz,
  ack_note         text
);
CREATE UNIQUE INDEX predictions_current ON predictions (patient_id, model, subject) WHERE superseded_at IS NULL;
CREATE INDEX predictions_model_idx ON predictions (model, version);

CREATE TABLE prediction_feedback (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  prediction_id  uuid NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id),
  agree          boolean NOT NULL,
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (prediction_id, user_id)
);

-- FR-SUR-01: inferior alveolar nerve proximity of a lower third molar on a CBCT. AI proposes, the dentist decides.
CREATE TABLE nerve_assessments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id     uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  image_id       uuid NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  tooth          text NOT NULL CHECK (tooth IN ('38', '48')),
  ai_class       text CHECK (ai_class IN ('no_contact', 'within_2mm', 'contact')),
  ai_confidence  numeric(4,3),
  ai_note        text,
  ai_model       text,
  class          text CHECK (class IN ('no_contact', 'within_2mm', 'contact')),
  decided_by     uuid REFERENCES users(id),
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (image_id, tooth)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['patient_risk_factors', 'predictions', 'prediction_feedback', 'nerve_assessments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

-- The prevention and maintenance procedures the models suggest (FR-CAR-03, FR-PRP-03, FR-SUR-01),
-- added to clinics that already exist; new clinics get them from the starter list.
SET LOCAL app.platform = 'on';
WITH v(code, name_en, name_ar, category, minutes, egp, recall) AS (VALUES
  ('SEALANT', 'Fissure sealant', 'سد الشقوق', 'pediatric', 20, 300, NULL::int),
  ('DIET-CNS', 'Diet counselling', 'استشارة غذائية للأسنان', 'hygiene', 15, 150, NULL::int),
  ('SRP', 'Scaling & root planing (quadrant)', 'تنظيف عميق وتسوية الجذور (ربع فك)', 'hygiene', 60, 1200, NULL::int),
  ('PERIO-MAINT', 'Periodontal maintenance', 'متابعة اللثة الدورية', 'hygiene', 45, 900, 3),
  ('CORONECT', 'Coronectomy', 'إزالة تاج ضرس العقل', 'surgery', 60, 2500, NULL::int)
), ins AS (
  INSERT INTO procedures (tenant_id, code, name_ar, name_en, category, per_surface, default_minutes, recall_months)
  SELECT t.id, v.code, v.name_ar, v.name_en, v.category, false, v.minutes, v.recall
    FROM tenants t CROSS JOIN v
   WHERE EXISTS (SELECT 1 FROM procedures p WHERE p.tenant_id = t.id)
     AND NOT EXISTS (SELECT 1 FROM procedures p WHERE p.tenant_id = t.id AND p.code = v.code)
  RETURNING id, tenant_id, code
)
INSERT INTO price_list (tenant_id, branch_id, procedure_id, price)
SELECT ins.tenant_id, b.id, ins.id,
       round(v.egp * CASE s.currency WHEN 'SAR' THEN 0.08 WHEN 'AED' THEN 0.08 WHEN 'USD' THEN 0.02 ELSE 1 END, 2)
  FROM ins JOIN v ON v.code = ins.code JOIN branches b ON b.tenant_id = ins.tenant_id
  LEFT JOIN subscriptions s ON s.tenant_id = ins.tenant_id;
