-- Phase 2 Ticket 2: per-(user, Factory) private Factory Manager context.
-- Scope legacy unscoped Factory messages/events/questions/summary to the Factory owner on migration.

ALTER TABLE factory_messages ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE coordinator_events ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_questions ADD COLUMN IF NOT EXISTS user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_factory_messages_factory_user_seq
  ON factory_messages (factory_id, user_id, seq);

CREATE TABLE IF NOT EXISTS factory_user_context (
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  session_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (factory_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_factory_user_context_factory_user
  ON factory_user_context (factory_id, user_id);

DO $$
DECLARE
  f RECORD;
  owner_id TEXT;
  now_ts TIMESTAMPTZ := NOW();
BEGIN
  FOR f IN SELECT id, owner_user_id, session_summary FROM factories LOOP
    owner_id := f.owner_user_id;
    IF owner_id IS NULL THEN
      SELECT id INTO owner_id FROM auth_users
      ORDER BY (role = 'admin') DESC, created_at ASC, id ASC LIMIT 1;
    END IF;
    IF owner_id IS NULL THEN
      CONTINUE;
    END IF;
    UPDATE factory_messages SET user_id = owner_id WHERE factory_id = f.id AND user_id IS NULL;
    UPDATE coordinator_events SET user_id = owner_id WHERE factory_id = f.id AND user_id IS NULL;
    UPDATE user_questions SET user_id = owner_id WHERE factory_id = f.id AND user_id IS NULL;
    IF f.session_summary IS NOT NULL AND length(f.session_summary) > 0 THEN
      INSERT INTO factory_user_context
        (factory_id, user_id, preferences_json, session_summary, created_at, updated_at)
      VALUES (f.id, owner_id, '{}'::jsonb, f.session_summary, now_ts, now_ts)
      ON CONFLICT (factory_id, user_id) DO UPDATE SET
        session_summary = COALESCE(factory_user_context.session_summary, EXCLUDED.session_summary),
        updated_at = now_ts;
      UPDATE factories SET session_summary = NULL WHERE id = f.id;
    END IF;
  END LOOP;
END $$;
