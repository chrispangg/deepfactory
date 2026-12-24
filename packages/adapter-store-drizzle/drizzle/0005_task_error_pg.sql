-- Why a task failed, when none of its runs can say (such as reaching the Blueprint step limit)

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error_message TEXT;
