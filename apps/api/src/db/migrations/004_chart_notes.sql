-- Notes on the tooth chart (design system OdontogramImage): one per tooth, plus a general note (tooth '').
CREATE TABLE chart_notes (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  tooth      text NOT NULL DEFAULT '',
  note       text NOT NULL CHECK (char_length(note) <= 1000),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (patient_id, tooth)
);
ALTER TABLE chart_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE chart_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chart_notes
  USING (app_is_platform() OR tenant_id = app_tenant()) WITH CHECK (app_is_platform() OR tenant_id = app_tenant());
