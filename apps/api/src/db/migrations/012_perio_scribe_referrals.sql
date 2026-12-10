-- Phase 2c: perio chart (FR-PER-01..04), ambient scribe and signed notes (FR-SCR-01..05), referral letters (FR-REFL-01/02).

CREATE TABLE perio_exams (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches(id),
  examiner_id  uuid NOT NULL REFERENCES users(id),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final')),
  -- { "16": { "mobility": 1, "furcation": 0, "missing": false, "sites": { "MB": { "pd": 3, "rec": 1, "bop": true, "sup": false, "plaque": true } } } }
  data         jsonb NOT NULL DEFAULT '{}',
  summary      jsonb NOT NULL DEFAULT '{}',     -- domain/perio.ts summarize(): the perio risk model reads this (FR-PER-04)
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finalized_at timestamptz
);
CREATE INDEX perio_exams_patient_idx ON perio_exams (patient_id, created_at DESC);
CREATE UNIQUE INDEX perio_one_draft ON perio_exams (patient_id) WHERE status = 'draft';

-- Signed clinical notes: typed by the dentist or drafted by the scribe and signed. Never edited after signing.
CREATE TABLE clinical_notes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id     uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL REFERENCES branches(id),
  appointment_id uuid REFERENCES appointments(id),
  author_id      uuid NOT NULL REFERENCES users(id),
  source         text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'scribe')),
  body           jsonb NOT NULL,   -- complaint, findings, procedures[], plan, prescriptions[], next_visit
  signed_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX clinical_notes_patient_idx ON clinical_notes (patient_id, signed_at DESC);

CREATE TABLE scribe_sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id        uuid NOT NULL REFERENCES branches(id),
  appointment_id   uuid REFERENCES appointments(id),
  dentist_id       uuid NOT NULL REFERENCES users(id),
  consent_method   text NOT NULL CHECK (consent_method IN ('verbal', 'signed')),
  consent_by       uuid NOT NULL REFERENCES users(id),     -- who recorded the patient's consent
  consent_at       timestamptz NOT NULL DEFAULT now(),
  language         text NOT NULL DEFAULT 'ar-EG' CHECK (language IN ('ar-EG', 'ar-SA', 'en-US')),
  status           text NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'ended', 'drafted', 'signed', 'discarded')),
  transcript       text NOT NULL DEFAULT '',
  audio_key        text,
  audio_seconds    int NOT NULL DEFAULT 0,
  minutes_charged  int NOT NULL DEFAULT 0,
  audio_expires_at timestamptz,
  draft            jsonb,
  ai_model         text,
  ai_error         text,
  note_id          uuid REFERENCES clinical_notes(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz
);
CREATE INDEX scribe_patient_idx ON scribe_sessions (patient_id, created_at DESC);
CREATE INDEX scribe_audio_expiry_idx ON scribe_sessions (audio_expires_at) WHERE audio_key IS NOT NULL;

CREATE TABLE referral_letters (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id    uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL REFERENCES branches(id),
  author_id     uuid NOT NULL REFERENCES users(id),
  to_name       text NOT NULL,
  to_specialty  text,
  to_clinic     text,
  to_email      text,
  to_mobile     text,
  reason        text NOT NULL,
  locale        text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar', 'en')),
  body          text NOT NULL DEFAULT '',
  image_ids     uuid[] NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent')),
  ai_model      text,
  approved_by   uuid REFERENCES users(id),
  approved_at   timestamptz,
  share_token   text UNIQUE,
  sent_via      text[] NOT NULL DEFAULT '{}',
  sent_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX referral_patient_idx ON referral_letters (patient_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['perio_exams', 'clinical_notes', 'scribe_sessions', 'referral_letters']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
