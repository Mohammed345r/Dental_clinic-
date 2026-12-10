-- Phase 6b: omnichannel inbox (LOY-INBOX, FRD 16.1) and ambient coaching (LOY-COACH, FRD 16.2).

-- Messenger and Instagram replies go out through the clinic's own page.
ALTER TABLE outbox DROP CONSTRAINT IF EXISTS outbox_channel_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_channel_check
  CHECK (channel IN ('email', 'sms', 'whatsapp', 'push', 'in_app', 'messenger', 'instagram'));

-- FR-OMN-01: the channels a clinic connected. external_id routes an inbound message to its clinic:
-- the Facebook page id, the Instagram account id, the WhatsApp phone_number_id, the SMS number, or the
-- clinic's slug for the website chat.
CREATE TABLE inbox_channels (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel      text NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'messenger', 'instagram', 'webchat')),
  external_id  text NOT NULL,
  label        text NOT NULL,
  access_token text,                        -- page token for the Messenger and Instagram send API; never returned
  bot_enabled  boolean NOT NULL DEFAULT false,
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX inbox_channels_route ON inbox_channels (channel, external_id);

-- FR-OMN-02: one thread per patient across channels. A thread with no patient is a lead.
CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patient_id       uuid REFERENCES patients(id) ON DELETE SET NULL,
  branch_id        uuid REFERENCES branches(id),
  contact_name     text,
  contact_phone    text,
  handles          jsonb NOT NULL DEFAULT '{}',   -- { messenger: psid, instagram: igsid, webchat: [visitor hashes] }
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'closed')),
  handler          text NOT NULL DEFAULT 'agent' CHECK (handler IN ('bot', 'agent')),
  assignee_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  team_role_id     uuid REFERENCES roles(id) ON DELETE SET NULL,
  last_channel     text,
  last_message_at  timestamptz,
  last_preview     text,
  unread           int NOT NULL DEFAULT 0,
  opened_at        timestamptz NOT NULL DEFAULT now(),   -- start of the current open spell (FR-OMN-07)
  first_reply_at   timestamptz,                          -- first agent reply in this spell
  awaiting_since   timestamptz,                          -- oldest message from the contact not yet answered
  bot_turns        int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX conversations_patient ON conversations (tenant_id, patient_id) WHERE patient_id IS NOT NULL;
CREATE INDEX conversations_phone ON conversations (tenant_id, contact_phone);
CREATE INDEX conversations_list ON conversations (tenant_id, status, last_message_at DESC);

CREATE TABLE conversation_messages (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('in', 'out', 'note', 'event')),
  channel          text NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'messenger', 'instagram', 'webchat', 'app', 'internal')),
  body             text NOT NULL DEFAULT '',
  author_kind      text NOT NULL CHECK (author_kind IN ('contact', 'agent', 'bot', 'system')),
  author_id        uuid REFERENCES users(id) ON DELETE SET NULL,
  author_name      text,
  template_id      uuid,
  outbox_id        bigint,
  external_ref     text,
  visitor          text,          -- the website-chat visitor a message belongs to (hash), so a visitor sees only their own chat
  response_seconds int,           -- for an agent reply: how long the contact waited (FR-OMN-07)
  detail           jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_messages_thread ON conversation_messages (conversation_id, id);
CREATE INDEX conversation_messages_stats ON conversation_messages (tenant_id, created_at) WHERE response_seconds IS NOT NULL;

-- FR-OMN-04: replies the owner approved; agent assist suggests only these.
CREATE TABLE reply_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title       text NOT NULL,
  body        text NOT NULL,
  locale      text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar', 'en')),
  use_for_bot boolean NOT NULL DEFAULT false,
  active      boolean NOT NULL DEFAULT true,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- FR-OMN-07: one row each time a conversation is closed.
CREATE TABLE conversation_resolutions (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  channel          text,
  opened_at        timestamptz NOT NULL,
  closed_at        timestamptz NOT NULL DEFAULT now(),
  first_reply_seconds int
);
CREATE INDEX conversation_resolutions_stats ON conversation_resolutions (tenant_id, closed_at);

-- FR-CCH-01..04: one review per scribe session with consent. Only the person reviewed and the
-- Clinic Owner read it; managers get branch trends, never a review or a transcript.
CREATE TABLE coaching_reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id     uuid NOT NULL UNIQUE REFERENCES scribe_sessions(id) ON DELETE CASCADE,
  patient_id     uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL REFERENCES branches(id),
  subject_id     uuid NOT NULL REFERENCES users(id),
  visit_at       timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'failed')),
  score          int CHECK (score BETWEEN 1 AND 5),         -- how well the plan was explained
  summary        text NOT NULL DEFAULT '',
  strengths      text[] NOT NULL DEFAULT '{}',
  improvements   text[] NOT NULL DEFAULT '{}',
  unanswered     text[] NOT NULL DEFAULT '{}',
  themes         jsonb NOT NULL DEFAULT '{}',              -- what was said: options, cost, benefits, risks, visuals, next steps, questions invited
  model          text,
  error          text,
  read_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coaching_reviews_subject ON coaching_reviews (tenant_id, subject_id, visit_at DESC);
CREATE INDEX coaching_reviews_branch ON coaching_reviews (tenant_id, branch_id, visit_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inbox_channels', 'conversations', 'conversation_messages', 'reply_templates', 'conversation_resolutions', 'coaching_reviews']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (app_is_platform() OR tenant_id = app_tenant())
                      WITH CHECK (app_is_platform() OR tenant_id = app_tenant())$p$, t);
  END LOOP;
END $$;
