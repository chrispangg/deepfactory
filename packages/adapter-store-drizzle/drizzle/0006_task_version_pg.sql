-- How many steps of a task were saved, so that a step decided on old information isn't saved

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;
