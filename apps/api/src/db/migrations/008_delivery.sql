-- Delivery receipts from WhatsApp (and SMS gateways that report them).
ALTER TABLE outbox ADD COLUMN delivery text CHECK (delivery IN ('delivered', 'read'));
ALTER TABLE outbox ADD COLUMN delivered_at timestamptz;
CREATE INDEX outbox_provider_ref ON outbox (provider_ref) WHERE provider_ref IS NOT NULL;
