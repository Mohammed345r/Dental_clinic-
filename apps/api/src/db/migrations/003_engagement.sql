-- Patient engagement: reminders and replies (ENG-REM, FRD 8.1) and online booking (ENG-BOOK, FRD 8.2).

-- ── Outbox becomes a real send queue: scheduled, retried, cancellable, counted.
ALTER TABLE outbox
  ADD COLUMN status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'cancelled', 'skipped')),
  ADD COLUMN send_after     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN attempts       int NOT NULL DEFAULT 0,
  ADD COLUMN last_error     text,
  ADD COLUMN provider_ref   text,
  ADD COLUMN body           text,                                   -- the text as sent, for the clinic's message log
  ADD COLUMN patient_id     uuid REFERENCES patients(id) ON DELETE CASCADE,
  ADD COLUMN appointment_id uuid REFERENCES appointments(id) ON DELETE CASCADE,
  ADD COLUMN counted        boolean NOT NULL DEFAULT false;          -- FR-REM-03: counts against the monthly message limit
UPDATE outbox SET status = 'sent' WHERE sent_at IS NOT NULL;
CREATE INDEX outbox_due ON outbox (send_after) WHERE status = 'pending';
CREATE INDEX outbox_appointment ON outbox (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX outbox_recipient ON outbox (recipient, sent_at DESC);
CREATE INDEX outbox_counted ON outbox (tenant_id, sent_at) WHERE counted;

-- The clinic reads its own message log. Platform messages (no tenant) stay platform-only.
ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON outbox
  USING (app_is_platform() OR tenant_id = app_tenant())
  WITH CHECK (app_is_platform() OR tenant_id = app_tenant());

-- ── Reminder settings (FR-REM-01): hours before the visit, and the channel.
ALTER TABLE tenants
  ADD COLUMN reminder_hours   int[] NOT NULL DEFAULT '{48,3}',
  ADD COLUMN reminder_channel text NOT NULL DEFAULT 'whatsapp' CHECK (reminder_channel IN ('whatsapp', 'sms'));

-- ── Replies (FR-REM-02): a token for the link in each message; a reschedule request for the front desk.
ALTER TABLE appointments
  ADD COLUMN reply_token             text UNIQUE,
  ADD COLUMN confirmed_via           text CHECK (confirmed_via IN ('clinic', 'reply', 'link')),
  ADD COLUMN reschedule_requested_at timestamptz;

-- ── The clinic's public booking address (/book/<slug>); the owner can change it.
ALTER TABLE tenants ADD COLUMN slug text UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,39}$');
UPDATE tenants SET slug = 'c' || substr(md5(id::text), 1, 9);
ALTER TABLE tenants ALTER COLUMN slug SET NOT NULL, ALTER COLUMN slug SET DEFAULT ('c' || substr(md5(random()::text || clock_timestamp()::text), 1, 9));

-- ── Online booking (FR-BOOK-02): which services and dentists, slot length, buffer, notice, horizon, deposit.
ALTER TABLE branches
  ADD COLUMN online_booking jsonb NOT NULL DEFAULT
    '{"enabled": false, "slot_minutes": 15, "buffer_minutes": 0, "lead_hours": 2, "horizon_days": 30, "deposit": null}';
ALTER TABLE procedures
  ADD COLUMN online_bookable boolean NOT NULL DEFAULT false,
  ADD COLUMN recall_months   int CHECK (recall_months BETWEEN 1 AND 36);
ALTER TABLE dentist_profiles
  ADD COLUMN online_bookable boolean NOT NULL DEFAULT true;

-- Defaults for clinics that already exist (new clinics get them from clinical-data.ts).
UPDATE procedures SET online_bookable = true WHERE code IN ('EXAM', 'SCALE', 'WHITEN', 'ORTHO-CONS', 'PED-FLUOR');
UPDATE procedures SET recall_months = 6 WHERE code IN ('EXAM', 'SCALE', 'PED-FLUOR');
