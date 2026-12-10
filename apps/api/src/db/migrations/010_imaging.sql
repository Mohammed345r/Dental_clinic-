-- Domain 02, imaging (FRD 6): one store for X-rays, photos and scans, readable from every branch the
-- user works in (FR-CLD-01). The original file is kept byte for byte (FR-BRG-02); a PNG preview is
-- made for the browser.
CREATE TABLE images (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id     uuid NOT NULL REFERENCES patients(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  kind           text NOT NULL DEFAULT 'other' CHECK (kind IN ('bitewing', 'periapical', 'panoramic', 'cephalometric',
                   'intraoral_photo', 'extraoral_photo', 'cbct', 'scan', 'other')),
  taken_at       timestamptz NOT NULL DEFAULT now(),
  teeth          int[] NOT NULL DEFAULT '{}',
  -- the file as received
  original_key   text NOT NULL,
  original_name  text NOT NULL,
  format         text NOT NULL CHECK (format IN ('dicom', 'jpeg', 'png', 'tiff', 'stl', 'ply', 'obj')),
  bytes          bigint NOT NULL CHECK (bytes > 0),
  sha256         text NOT NULL,
  -- what the browser shows
  preview_key    text,
  thumb_key      text,
  width          int,
  height         int,
  pixel_spacing_mm numeric(8,5),        -- from DICOM, or set by calibrating on a known length
  dicom          jsonb,                 -- the tags a dentist cares about (modality, study date, manufacturer, patient name as sent)
  source         text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'bridge', 'camera')),
  device         text,
  client_ref     text,                  -- id the capturing device gave it: a retry after a dropped line is not a second image (FR-CLD-02)
  annotations    jsonb NOT NULL DEFAULT '[]',
  note           text,
  uploaded_by    uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  deleted_by     uuid,
  UNIQUE (tenant_id, client_ref)
);
CREATE INDEX images_patient ON images (patient_id, taken_at DESC) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX images_same_file ON images (patient_id, sha256) WHERE deleted_at IS NULL;

ALTER TABLE images ENABLE ROW LEVEL SECURITY;
ALTER TABLE images FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON images
  USING (app_is_platform() OR tenant_id = app_tenant())
  WITH CHECK (app_is_platform() OR tenant_id = app_tenant());
