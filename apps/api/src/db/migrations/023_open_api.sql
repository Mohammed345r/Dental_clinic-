-- Phase 6c-2: open API and app marketplace (PLT-API, FR-API-01/02).

-- Third-party apps. HOLOOL registers and certifies them; only certified apps are listed and can be installed.
CREATE TABLE api_apps (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       text NOT NULL UNIQUE,
  secret_hash     text NOT NULL,
  name            text NOT NULL,
  developer       text NOT NULL,
  website         text,
  description_ar  text NOT NULL DEFAULT '',
  description_en  text NOT NULL DEFAULT '',
  category        text NOT NULL DEFAULT 'other',
  redirect_uris   text[] NOT NULL DEFAULT '{}',
  scopes          text[] NOT NULL DEFAULT '{}',      -- the most it may ask for
  webhook_url     text,
  webhook_secret  text,                              -- signs deliveries (HMAC-SHA256)
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'certified', 'suspended')),
  certified_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_installations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  app_id        uuid NOT NULL REFERENCES api_apps(id),
  scopes        text[] NOT NULL,                     -- what the owner granted
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  installed_by  uuid REFERENCES users(id),
  installed_at  timestamptz NOT NULL DEFAULT now(),
  removed_by    uuid REFERENCES users(id),
  removed_at    timestamptz,
  last_used_at  timestamptz,
  requests      bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX app_installations_one ON app_installations (tenant_id, app_id) WHERE status = 'active';

-- OAuth 2.0 authorization codes and tokens; only hashes are kept.
CREATE TABLE oauth_codes (
  code_hash        text PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id  uuid NOT NULL REFERENCES app_installations(id) ON DELETE CASCADE,
  redirect_uri     text NOT NULL,
  code_challenge   text,
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz
);

CREATE TABLE oauth_tokens (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id  uuid NOT NULL REFERENCES app_installations(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('access', 'refresh')),
  token_hash       text NOT NULL UNIQUE,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_installation ON oauth_tokens (installation_id);

-- Thin events: what happened and to which record; the app reads the rest through the API.
CREATE TABLE webhook_deliveries (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id  uuid NOT NULL REFERENCES app_installations(id) ON DELETE CASCADE,
  event            text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_status      int,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_installation ON webhook_deliveries (installation_id, id DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_installations', 'oauth_codes', 'oauth_tokens', 'webhook_deliveries']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
