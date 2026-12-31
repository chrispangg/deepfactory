-- The repo that brought its own factory, for tasks and runs that use one

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'snapshot_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE tasks ADD COLUMN IF NOT EXISTS factory_source JSONB$ddl$;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'runs' AND column_name = 'definition_source'
  ) THEN
    EXECUTE $ddl$ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory_source JSONB$ddl$;
  END IF;
END $migration$;
