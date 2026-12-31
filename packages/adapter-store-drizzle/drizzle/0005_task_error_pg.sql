-- Why a task failed, when none of its runs can say (such as reaching the Blueprint step limit)

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'snapshot_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error_message TEXT$ddl$;
  END IF;
END $migration$;
