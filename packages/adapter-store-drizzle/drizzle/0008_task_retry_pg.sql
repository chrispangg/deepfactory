-- What a task may use, and when someone last retried it

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS budget JSONB;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS retried_at TIMESTAMPTZ;
