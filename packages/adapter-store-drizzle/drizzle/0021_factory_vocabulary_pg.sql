-- Factory / Task / Blueprint Run vocabulary rename.
-- Idempotent: safe to run on a fresh database (after 0001..0020), on an upgraded pre-0021
-- database, and on every Control Plane replica startup.

DO $$
DECLARE
  pair text[];
  pairs text[][] := ARRAY[
    ARRAY['workspaces', 'factories'],
    ARRAY['workspace_messages', 'factory_messages'],
    ARRAY['project_documents', 'library_documents'],
    ARRAY['project_document_revisions', 'library_document_revisions'],
    ARRAY['tasks', 'blueprint_runs'],
    ARRAY['project_tasks', 'tasks'],
    ARRAY['task_sessions', 'blueprint_run_sessions']
  ];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY pairs LOOP
    IF to_regclass(pair[1]) IS NOT NULL AND to_regclass(pair[2]) IS NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', pair[1], pair[2]);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  pair text[];
  pairs text[][] := ARRAY[
    ARRAY['factories', 'factory_choice', 'definition_mode'],
    ARRAY['factories', 'factory_name', 'definition_name'],
    ARRAY['factories', 'factory_source_json', 'definition_source_json'],
    ARRAY['factory_messages', 'workspace_id', 'factory_id'],
    ARRAY['coordinator_events', 'workspace_id', 'factory_id'],
    ARRAY['blueprint_runs', 'workspace_id', 'factory_id'],
    ARRAY['blueprint_runs', 'factory_name', 'definition_name'],
    ARRAY['blueprint_runs', 'factory_source', 'definition_source'],
    ARRAY['runs', 'workspace_id', 'factory_id'],
    ARRAY['runs', 'task_id', 'blueprint_run_id'],
    ARRAY['runs', 'factory_name', 'definition_name'],
    ARRAY['runs', 'factory_source', 'definition_source'],
    ARRAY['tasks', 'workspace_id', 'factory_id'],
    ARRAY['tasks', 'linked_task_ids_json', 'linked_blueprint_run_ids_json'],
    ARRAY['library_documents', 'workspace_id', 'factory_id'],
    ARRAY['blueprint_run_sessions', 'task_id', 'blueprint_run_id'],
    ARRAY['gates', 'task_id', 'blueprint_run_id'],
    ARRAY['user_questions', 'workspace_id', 'factory_id'],
    ARRAY['user_questions', 'task_id', 'blueprint_run_id'],
    ARRAY['events', 'task_id', 'blueprint_run_id'],
    ARRAY['scores', 'task_id', 'blueprint_run_id'],
    ARRAY['missing_scores', 'task_id', 'blueprint_run_id']
  ];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY pairs LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = pair[1]
        AND column_name = pair[2]
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = pair[1]
        AND column_name = pair[3]
    ) THEN
      EXECUTE format('ALTER TABLE %I RENAME COLUMN %I TO %I', pair[1], pair[2], pair[3]);
    END IF;
  END LOOP;
END $$;

-- Rename auto-generated primary key, unique, and foreign key constraints (and their
-- backing indexes) to the new vocabulary. Renaming unique constraints to the canonical
-- unique index names below lets CREATE UNIQUE INDEX IF NOT EXISTS reuse them.
DO $$
DECLARE
  item text[];
  items text[][] := ARRAY[
    ARRAY['factories', 'workspaces_pkey', 'factories_pkey'],
    ARRAY['factory_messages', 'workspace_messages_pkey', 'factory_messages_pkey'],
    ARRAY['blueprint_runs', 'tasks_pkey', 'blueprint_runs_pkey'],
    ARRAY['tasks', 'project_tasks_pkey', 'tasks_pkey'],
    ARRAY['blueprint_run_sessions', 'task_sessions_pkey', 'blueprint_run_sessions_pkey'],
    ARRAY['library_documents', 'project_documents_pkey', 'library_documents_pkey'],
    ARRAY['library_document_revisions', 'project_document_revisions_pkey', 'library_document_revisions_pkey'],
    ARRAY['factory_messages', 'workspace_messages_workspace_id_seq_key', 'idx_factory_messages_factory_seq_uniq'],
    ARRAY['tasks', 'project_tasks_workspace_id_task_key_key', 'idx_tasks_factory_key_uniq'],
    ARRAY['library_documents', 'project_documents_workspace_id_path_key', 'idx_library_documents_factory_path_uniq'],
    ARRAY['library_document_revisions', 'project_document_revisions_document_id_version_key', 'idx_library_doc_revisions_doc_ver_uniq'],
    ARRAY['factory_messages', 'workspace_messages_workspace_id_fkey', 'factory_messages_factory_id_fkey'],
    ARRAY['coordinator_events', 'coordinator_events_workspace_id_fkey', 'coordinator_events_factory_id_fkey'],
    ARRAY['blueprint_runs', 'tasks_snapshot_id_fkey', 'blueprint_runs_snapshot_id_fkey'],
    ARRAY['blueprint_runs', 'tasks_workspace_id_fkey', 'blueprint_runs_factory_id_fkey'],
    ARRAY['blueprint_run_sessions', 'task_sessions_task_id_fkey', 'blueprint_run_sessions_blueprint_run_id_fkey'],
    ARRAY['runs', 'runs_task_id_fkey', 'runs_blueprint_run_id_fkey'],
    ARRAY['runs', 'runs_workspace_id_fkey', 'runs_factory_id_fkey'],
    ARRAY['tasks', 'project_tasks_workspace_id_fkey', 'tasks_factory_id_fkey'],
    ARRAY['tasks', 'project_tasks_parent_task_id_fkey', 'tasks_parent_task_id_fkey'],
    ARRAY['library_documents', 'project_documents_workspace_id_fkey', 'library_documents_factory_id_fkey'],
    ARRAY['library_document_revisions', 'project_document_revisions_document_id_fkey', 'library_document_revisions_document_id_fkey'],
    ARRAY['gates', 'gates_task_id_fkey', 'gates_blueprint_run_id_fkey'],
    ARRAY['user_questions', 'user_questions_workspace_id_fkey', 'user_questions_factory_id_fkey'],
    ARRAY['user_questions', 'user_questions_task_id_fkey', 'user_questions_blueprint_run_id_fkey'],
    ARRAY['events', 'events_task_id_fkey', 'events_blueprint_run_id_fkey'],
    ARRAY['scores', 'scores_task_id_fkey', 'scores_blueprint_run_id_fkey'],
    ARRAY['missing_scores', 'missing_scores_task_id_fkey', 'missing_scores_blueprint_run_id_fkey']
  ];
BEGIN
  FOREACH item SLICE 1 IN ARRAY items LOOP
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass(item[1])
        AND conname = item[2]
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass(item[1])
        AND conname = item[3]
    ) THEN
      -- A previous partial migration may already have created the canonical index name.
      IF to_regclass(item[3]) IS NOT NULL THEN
        EXECUTE format('DROP INDEX IF EXISTS %I', item[3]);
      END IF;
      EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', item[1], item[2], item[3]);
    END IF;
  END LOOP;
END $$;

-- Drop legacy index names left over from renamed tables.
DROP INDEX IF EXISTS idx_workspaces_status_updated;
DROP INDEX IF EXISTS idx_project_tasks_ws_status_updated;
DROP INDEX IF EXISTS idx_project_tasks_ws_parent;
DROP INDEX IF EXISTS idx_project_documents_ws_path;
DROP INDEX IF EXISTS idx_project_doc_revisions_doc_ver;
DROP INDEX IF EXISTS idx_workspace_messages_ws_seq;
DROP INDEX IF EXISTS idx_coord_events_ws_status_avail;
DROP INDEX IF EXISTS pg_idx_tasks_status_updated;
DROP INDEX IF EXISTS idx_tasks_workspace;
DROP INDEX IF EXISTS idx_task_sessions_task;
DROP INDEX IF EXISTS idx_task_sessions_worker;
DROP INDEX IF EXISTS pg_idx_runs_task;
DROP INDEX IF EXISTS idx_runs_workspace;
DROP INDEX IF EXISTS pg_idx_gates_task;
DROP INDEX IF EXISTS pg_idx_user_questions_task;
DROP INDEX IF EXISTS pg_idx_user_questions_workspace;
DROP INDEX IF EXISTS pg_idx_events_task_seq;
DROP INDEX IF EXISTS pg_idx_scores_task;
DROP INDEX IF EXISTS pg_idx_missing_scores_task;

-- Create canonical indexes if a fresh database somehow skipped them.
CREATE INDEX IF NOT EXISTS idx_factories_status_updated ON factories (status, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_factory_key_uniq ON tasks (factory_id, task_key);
CREATE INDEX IF NOT EXISTS idx_tasks_factory_status_updated ON tasks (factory_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_factory_parent ON tasks (factory_id, parent_task_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_library_documents_factory_path_uniq ON library_documents (factory_id, path);
CREATE INDEX IF NOT EXISTS idx_library_documents_factory_path ON library_documents (factory_id, path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_library_doc_revisions_doc_ver_uniq ON library_document_revisions (document_id, version);
CREATE INDEX IF NOT EXISTS idx_library_doc_revisions_doc_ver ON library_document_revisions (document_id, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_messages_factory_seq_uniq ON factory_messages (factory_id, seq);
CREATE INDEX IF NOT EXISTS idx_factory_messages_factory_seq ON factory_messages (factory_id, seq);
CREATE INDEX IF NOT EXISTS idx_coord_events_factory_status_avail ON coordinator_events (factory_id, status, available_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_events_dedupe ON coordinator_events (factory_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blueprint_runs_status_updated ON blueprint_runs (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_blueprint_runs_factory ON blueprint_runs (factory_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_blueprint_run_sessions_run ON blueprint_run_sessions (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_blueprint_run_sessions_worker ON blueprint_run_sessions (blueprint_run_id, worker_name);
CREATE INDEX IF NOT EXISTS idx_runs_blueprint_run ON runs (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_factory ON runs (factory_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id);
CREATE INDEX IF NOT EXISTS idx_gates_blueprint_run ON gates (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_blueprint_run ON user_questions (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_factory ON user_questions (factory_id);
CREATE INDEX IF NOT EXISTS idx_events_blueprint_run_seq ON events (blueprint_run_id, seq);
CREATE INDEX IF NOT EXISTS idx_scores_blueprint_run ON scores (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_missing_scores_blueprint_run ON missing_scores (blueprint_run_id);
