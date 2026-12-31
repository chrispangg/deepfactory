-- Ticket 4: server-backed idempotency keys for mutating API requests.
-- Stores only a hash of the Idempotency-Key header, scoped by principal, plus the
-- request fingerprint (method/path/body hash) and the cached response status/body.
-- Idempotent: safe to run on a fresh database and on every Control Plane replica startup.

CREATE TABLE IF NOT EXISTS idempotency_keys (
  principal TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (principal, key_hash)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires ON idempotency_keys (expires_at);
