-- Sign-in hardening (FR-SEC-01, FR-ACC-03): second factor and password reset.
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN totp_last_step bigint;       -- a code cannot be used twice

-- Short-lived challenges used before there is a session, so they live outside tenant RLS
-- (read and written only through the platform connection in the auth routes).
CREATE TABLE auth_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('login', 'password_reset', 'totp_enroll')),
  method      text CHECK (method IN ('totp', 'sms', 'email')),
  token_hash  text NOT NULL UNIQUE,                         -- sha256 of what the client holds
  code_hash   text,                                         -- sha256 of a code we sent
  secret      text,                                         -- pending TOTP secret while enrolling
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_challenges_user ON auth_challenges (user_id, purpose) WHERE used_at IS NULL;
ALTER TABLE auth_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON auth_challenges USING (app_is_platform()) WITH CHECK (app_is_platform());
