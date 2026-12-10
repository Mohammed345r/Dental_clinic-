-- Phase 2d: device bridge (FR-BRG-01/03, FR-CLD-02), scans (FR-SCN-01/02), offline replay (FR-OFF-02).

-- FR-BRG-03: the device list the HOLOOL Admin keeps. Not tenant data: every clinic reads it.
CREATE TABLE device_models (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('sensor', 'panoramic', 'cbct', 'intraoral_camera', 'intraoral_scanner', 'cad')),
  vendor      text NOT NULL,
  model       text NOT NULL,
  -- how the bridge reaches it: open standards for every device, a vendor integration where one exists
  protocols   text[] NOT NULL DEFAULT '{folder}' CHECK (protocols <@ ARRAY['folder', 'dicom', 'twain', 'stl', 'ply', 'obj', 'vendor_api']),
  integration text NOT NULL DEFAULT 'open' CHECK (integration IN ('open', 'vendor')),
  default_kind text NOT NULL DEFAULT 'other',      -- image kind for its captures (bitewing, panoramic, scan…)
  folder_hint text,                                -- where its software usually exports, shown at setup
  notes       text,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vendor, model)
);

-- A computer in the clinic running the bridge agent, paired with a one-time code.
CREATE TABLE bridge_agents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches(id),
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  version      text,
  os           text,
  paired_by    uuid NOT NULL REFERENCES users(id),
  paired_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  queued       int NOT NULL DEFAULT 0,             -- files waiting on the agent (offline, or no patient open)
  revoked_at   timestamptz
);
CREATE TABLE bridge_pairings (
  code_hash  text PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL REFERENCES branches(id),
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- FR-BRG-03: the clinic selects its devices per chair, and which agent and folder serve each.
CREATE TABLE chair_devices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  chair           int NOT NULL CHECK (chair >= 1),
  device_model_id uuid NOT NULL REFERENCES device_models(id),
  agent_id        uuid REFERENCES bridge_agents(id) ON DELETE SET NULL,
  watch_folder    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, chair, device_model_id)
);

-- FR-BRG-01: the patient open at a chair; captures from that chair's devices go into this file.
CREATE TABLE chair_focus (
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  chair      int NOT NULL,
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  kind       text,
  teeth      int[] NOT NULL DEFAULT '{}',
  set_by     uuid NOT NULL REFERENCES users(id),
  set_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, chair)
);

ALTER TABLE images ADD COLUMN agent_id uuid REFERENCES bridge_agents(id) ON DELETE SET NULL;
ALTER TABLE images ADD COLUMN chair int;

-- FR-OFF-02: a request replayed after reconnection with the same key returns the first answer.
CREATE TABLE idempotency_keys (
  key        text PRIMARY KEY,
  tenant_id  uuid REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    uuid,
  method     text NOT NULL,
  url        text NOT NULL,
  status     int NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idempotency_created_idx ON idempotency_keys (created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bridge_agents', 'bridge_pairings', 'chair_devices', 'chair_focus', 'idempotency_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;

-- A starting device list; the Admin edits it (FR-BRG-03).
INSERT INTO device_models (kind, vendor, model, protocols, integration, default_kind, folder_hint) VALUES
  ('sensor', 'Generic', 'Any DICOM / image-export sensor', '{folder,dicom,twain}', 'open', 'periapical', 'The folder the sensor software exports to'),
  ('sensor', 'Carestream', 'RVG 6200', '{folder,dicom,twain}', 'open', 'periapical', 'C:\CSH_Export'),
  ('sensor', 'Dentsply Sirona', 'Schick 33', '{folder,dicom,twain}', 'open', 'periapical', 'C:\Schick Export'),
  ('sensor', 'Vatech', 'EzSensor HD', '{folder,dicom,twain}', 'open', 'periapical', 'C:\EzDent-i\Export'),
  ('panoramic', 'Planmeca', 'ProMax 2D', '{folder,dicom}', 'open', 'panoramic', 'Romexis DICOM export folder'),
  ('panoramic', 'Vatech', 'PaX-i', '{folder,dicom}', 'open', 'panoramic', 'C:\EzDent-i\Export'),
  ('cbct', 'Carestream', 'CS 8100 3D', '{folder,dicom}', 'open', 'cbct', 'CS Imaging DICOM export folder'),
  ('intraoral_camera', 'Generic', 'USB intraoral camera', '{folder}', 'open', 'intraoral_photo', 'Camera software save folder'),
  ('intraoral_scanner', '3Shape', 'TRIOS 5', '{folder,stl,ply}', 'open', 'scan', 'TRIOS export folder'),
  ('intraoral_scanner', 'Medit', 'i700', '{folder,stl,ply,obj}', 'open', 'scan', 'Medit Link export folder'),
  ('intraoral_scanner', 'Dentsply Sirona', 'Primescan', '{folder,stl}', 'open', 'scan', 'Connect Case Center export'),
  ('cad', 'exocad', 'DentalCAD', '{folder,stl}', 'open', 'scan', 'exocad project output folder');
