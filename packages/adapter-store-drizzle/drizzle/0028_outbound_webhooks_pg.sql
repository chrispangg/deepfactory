-- Outbound webhook notifications: subscriptions + delivery outbox. Idempotent DDL safe on every
-- server startup.

CREATE TABLE IF NOT EXISTS notification_subscriptions (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_ciphertext TEXT,
  secret_last4 TEXT,
  events_json TEXT NOT NULL,
  format TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notification_subscriptions_factory
  ON notification_subscriptions (factory_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES notification_subscriptions(id) ON DELETE CASCADE,
  factory_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  error TEXT,
  response_ms INTEGER,
  next_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  UNIQUE (subscription_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_sub_created
  ON notification_deliveries (subscription_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status_next
  ON notification_deliveries (status, next_attempt_at);
