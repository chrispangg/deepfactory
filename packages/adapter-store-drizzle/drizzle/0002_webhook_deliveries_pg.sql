CREATE TABLE IF NOT EXISTS webhook_deliveries (
  webhook_name TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (webhook_name, delivery_id)
);
