-- FR-ACC-03: support works inside a clinic only through a consent the owner gave, until it ends.
ALTER TABLE support_consents ADD COLUMN scope text NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'full'));
ALTER TABLE sessions ADD COLUMN support_user_id uuid;          -- platform user working in the clinic
ALTER TABLE sessions ADD COLUMN support_consent_id uuid REFERENCES support_consents(id);
ALTER TABLE sessions ADD COLUMN expires_at timestamptz;
ALTER TABLE audit_log ADD COLUMN via_support uuid;             -- every change made in a support session says so

-- FR-TRI-01..03: setup checklist, demo data, trial reminders.
CREATE TABLE platform_settings (key text PRIMARY KEY, value jsonb NOT NULL);
INSERT INTO platform_settings VALUES ('trial_reminder_days', '[7, 3, 1]');
ALTER TABLE subscriptions ADD COLUMN trial_reminders_sent int[] NOT NULL DEFAULT '{}';
ALTER TABLE tenants ADD COLUMN setup_dismissed_at timestamptz;
ALTER TABLE patients ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE appointments ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
