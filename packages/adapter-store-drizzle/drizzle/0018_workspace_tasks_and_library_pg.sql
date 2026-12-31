-- Foreman Phase 2 (PR 2.1): Project Task Board and Versioned Workspace Library.
-- Idempotent DDL safe to run on every Control Plane replica startup.

DO $migration$
BEGIN
  IF to_regclass('factories') IS NULL THEN
    EXECUTE $ddl$
      ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS next_task_seq INTEGER NOT NULL DEFAULT 1;

      CREATE TABLE IF NOT EXISTS project_tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_key TEXT NOT NULL,
        parent_task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        priority TEXT NOT NULL DEFAULT 'medium',
        tags_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT,
        linked_run_ids_json TEXT NOT NULL DEFAULT '[]',
        linked_task_ids_json TEXT NOT NULL DEFAULT '[]',
        pr_refs_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (workspace_id, task_key)
      );
      CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_status_updated ON project_tasks (workspace_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_parent ON project_tasks (workspace_id, parent_task_id);

      CREATE TABLE IF NOT EXISTS project_documents (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        content_type TEXT NOT NULL,
        blob_key TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        etag TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        author_run_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (workspace_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_project_documents_ws_path ON project_documents (workspace_id, path);

      CREATE TABLE IF NOT EXISTS project_document_revisions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES project_documents(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        blob_key TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        author_kind TEXT NOT NULL,
        author_run_id TEXT,
        summary TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (document_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_project_doc_revisions_doc_ver ON project_document_revisions (document_id, version DESC);
    $ddl$;
  END IF;
END $migration$;
