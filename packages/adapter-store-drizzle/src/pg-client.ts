import { createHash } from "node:crypto";
import { SQL } from "bun";
import migration0001 from "../drizzle/0001_init_pg.sql" with { type: "text" };
import migration0002 from "../drizzle/0002_webhook_deliveries_pg.sql" with { type: "text" };
import migration0003 from "../drizzle/0003_cloud_agent_runs_pg.sql" with { type: "text" };
import migration0004 from "../drizzle/0004_slices_9_10_pg.sql" with { type: "text" };
import migration0005 from "../drizzle/0005_task_error_pg.sql" with { type: "text" };
import migration0006 from "../drizzle/0006_task_version_pg.sql" with { type: "text" };
import migration0007 from "../drizzle/0007_run_restart_pg.sql" with { type: "text" };
import migration0008 from "../drizzle/0008_task_retry_pg.sql" with { type: "text" };
import migration0009 from "../drizzle/0009_run_factory_version_pg.sql" with { type: "text" };
import migration0010 from "../drizzle/0010_settings_pg.sql" with { type: "text" };
import migration0011 from "../drizzle/0011_run_reported_model_pg.sql" with { type: "text" };
import migration0012 from "../drizzle/0012_factory_source_pg.sql" with { type: "text" };
import migration0013 from "../drizzle/0013_repo_spending_pg.sql" with { type: "text" };
import migration0014 from "../drizzle/0014_missing_scores_pg.sql" with { type: "text" };
import migration0015 from "../drizzle/0015_server_model_usage_pg.sql" with { type: "text" };
import migration0016 from "../drizzle/0016_factory_snapshot_files_pg.sql" with { type: "text" };
import migration0017 from "../drizzle/0017_foreman_workspaces_pg.sql" with { type: "text" };
import migration0018 from "../drizzle/0018_workspace_tasks_and_library_pg.sql" with { type: "text" };
import migration0019 from "../drizzle/0019_task_sessions_foreman_pg.sql" with { type: "text" };
import migration0020 from "../drizzle/0020_user_questions_pg.sql" with { type: "text" };
import migration0021 from "../drizzle/0021_better_auth_pg.sql" with { type: "text" };
import migration0022 from "../drizzle/0022_factory_vocabulary_pg.sql" with { type: "text" };
import migration0023 from "../drizzle/0023_unify_task_linked_runs_pg.sql" with { type: "text" };
import migration0024 from "../drizzle/0024_idempotency_keys_pg.sql" with { type: "text" };
import migration0025 from "../drizzle/0025_factory_tenancy_acl_pg.sql" with { type: "text" };
import migration0026 from "../drizzle/0026_factory_user_context_pg.sql" with { type: "text" };
import migration0027 from "../drizzle/0027_org_team_factory_definitions_pg.sql" with { type: "text" };
import migration0028 from "../drizzle/0028_outbound_webhooks_pg.sql" with { type: "text" };
import migration0029 from "../drizzle/0029_audit_log_pg.sql" with { type: "text" };
import migration0030 from "../drizzle/0030_remove_personal_factory_pg.sql" with { type: "text" };
import migration0031 from "../drizzle/0031_factory_schedules_pg.sql" with { type: "text" };
import migration0032 from "../drizzle/0032_dynamic_workflows_pg.sql" with { type: "text" };
import migration0033 from "../drizzle/0033_workflow_plan_graph_pg.sql" with { type: "text" };
import migration0034 from "../drizzle/0034_attachments_pg.sql" with { type: "text" };
import migration0035 from "../drizzle/0035_blueprint_run_task_creation_hold_pg.sql" with { type: "text" };
import migration0036 from "../drizzle/0036_budget_settings_pg.sql" with { type: "text" };
import { PgStateStore, type PgQueryExecutor, type PgQueryResult, type PgStateStoreOptions } from "./pg-store.ts";

// Imported, not read from disk, so they are also there when the CLI is built as one file.
const MIGRATIONS = [
  migration0001,
  migration0002,
  migration0003,
  migration0004,
  migration0005,
  migration0006,
  migration0007,
  migration0008,
  migration0009,
  migration0010,
  migration0011,
  migration0012,
  migration0013,
  migration0014,
  migration0015,
  migration0016,
  migration0017,
  migration0018,
  migration0019,
  migration0020,
  migration0021,
  migration0022,
  migration0023,
  migration0024,
  migration0025,
  migration0026,
  migration0027,
  migration0028,
  migration0029,
  migration0030,
  migration0031,
  migration0032,
  migration0033,
  migration0034,
  migration0035,
  migration0036,
];

export function splitSqlStatements(sqlText: string): string[] {
  const withoutComments = sqlText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      return trimmed.startsWith("--") ? "" : line;
    })
    .join("\n");

  const statements: string[] = [];
  let current = "";
  let singleQuoted = false;
  let dollarTag: string | null = null;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!;
    if (dollarTag !== null) {
      current += ch;
      if (withoutComments.startsWith(dollarTag, i)) {
        current += dollarTag.slice(1);
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (singleQuoted) {
      current += ch;
      if (ch === "'") {
        if (withoutComments[i + 1] === "'") {
          current += "'";
          i++;
        } else {
          singleQuoted = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      singleQuoted = true;
      current += ch;
      continue;
    }
    if (ch === "$") {
      const match = /^\$[A-Za-z_0-9]*\$/.exec(withoutComments.slice(i));
      if (match) {
        dollarTag = match[0];
        current += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === ";") {
      const stmt = current.trim();
      if (stmt.length > 0) statements.push(stmt);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

export function loadPgMigrationStatements(): string[] {
  return MIGRATIONS.flatMap(splitSqlStatements);
}

const MIGRATION_META_TABLE = "_deepfactory_migrations";
const MIGRATION_SCHEMA_HASH = createHash("sha256")
  .update(MIGRATIONS.join("\n-- next-migration --\n"))
  .digest("hex");

const CATALOG_HASH_SUBQUERY = `(
  SELECT COALESCE(
    md5(string_agg(c.relname || ':' || a.attname, ',' ORDER BY c.relname, a.attname)),
    ''
  )
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid
  WHERE n.nspname = current_schema()
    AND c.relkind = 'r'
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND c.relname <> '${MIGRATION_META_TABLE}'
)`;

/**
 * Applies bundled PostgreSQL DDL migrations idempotently (`CREATE TABLE/INDEX IF NOT EXISTS`).
 * Skips redundant DDL statements when `_deepfactory_migrations` already matches both the
 * bundled migration hash and the live table/column catalog fingerprint. Safe to invoke on
 * every Control Plane replica startup.
 */
export async function migratePgStateStore(pg: PgQueryExecutor): Promise<number> {
  try {
    const reg = await pg.query<{ reg?: string | null }>(
      `SELECT to_regclass('${MIGRATION_META_TABLE}') AS reg`,
    );
    if (reg.rows[0]?.reg) {
      const existing = await pg.query<{
        schema_hash?: string;
        catalog_hash?: string;
        live_catalog_hash?: string;
      }>(
        `SELECT schema_hash, catalog_hash, ${CATALOG_HASH_SUBQUERY} AS live_catalog_hash
         FROM ${MIGRATION_META_TABLE}
         WHERE id = 1`,
      );
      const row = existing.rows[0];
      if (
        row?.schema_hash === MIGRATION_SCHEMA_HASH &&
        typeof row.catalog_hash === "string" &&
        row.catalog_hash === row.live_catalog_hash
      ) {
        return 0;
      }
    }
  } catch {
    // Fall through to full idempotent migration if the fast-path probe is unsupported.
  }

  const statements = loadPgMigrationStatements();
  for (const stmt of statements) {
    await pg.query(stmt);
  }
  await pg.query(
    `CREATE TABLE IF NOT EXISTS ${MIGRATION_META_TABLE} (
      id INTEGER PRIMARY KEY,
      schema_hash TEXT NOT NULL,
      catalog_hash TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  );
  await pg.query(
    `INSERT INTO ${MIGRATION_META_TABLE} (id, schema_hash, catalog_hash, applied_at)
     VALUES (1, $1, ${CATALOG_HASH_SUBQUERY}, NOW())
     ON CONFLICT (id) DO UPDATE SET
       schema_hash = EXCLUDED.schema_hash,
       catalog_hash = EXCLUDED.catalog_hash,
       applied_at = NOW()`,
    [MIGRATION_SCHEMA_HASH],
  );
  return statements.length;
}

export interface BunPgOptions {
  /** Connection URL (e.g. postgres://specfoundry:secret@postgres:5432/specfoundry). */
  url: string;
  /** Maximum pooled connections (defaults to 10). */
  max?: number;
}

/**
 * Native Bun.SQL-backed PgQueryExecutor for PostgreSQL (zero external driver dependencies).
 */
export class BunPgQueryExecutor implements PgQueryExecutor {
  private readonly sql: SQL;

  constructor(options: BunPgOptions | { sql: SQL }) {
    this.sql =
      "sql" in options ? options.sql : new SQL({ url: options.url, max: options.max ?? 10 });
  }

  async query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<PgQueryResult<T>> {
    const result =
      params && params.length > 0
        ? await this.sql.unsafe<T[]>(text, params)
        : await this.sql.unsafe<T[]>(text);

    const rows = Array.isArray(result) ? (result as T[]) : [];
    const count = (result as { count?: number } | undefined)?.count;
    return {
      rows,
      ...(typeof count === "number" ? { rowCount: count } : { rowCount: rows.length }),
    };
  }

  async transaction<T>(use: (pg: PgQueryExecutor) => Promise<T>): Promise<T> {
    return (await this.sql.begin((sql) => use(new BunPgQueryExecutor({ sql })))) as T;
  }

  async close(): Promise<void> {
    await this.sql.close();
  }
}

export interface ConnectPgStateStoreOptions extends PgStateStoreOptions {
  maxConnections?: number;
  /** Apply bundled DDL migrations on startup (defaults to true). */
  autoMigrate?: boolean;
  /** Startup connection retry attempts when booting alongside Postgres in Compose/Dokploy (defaults to 10). */
  maxRetries?: number;
  /** Initial retry delay in milliseconds (defaults to 500ms, linear backoff capped at 3000ms). */
  retryDelayMs?: number;
}

/**
 * Connects to PostgreSQL with startup retry, runs idempotent DDL migrations by default,
 * and returns a ready-to-use `PgStateStore`.
 */
export async function connectPgStateStore(
  url: string,
  options: ConnectPgStateStoreOptions = {},
): Promise<PgStateStore> {
  const executor = new BunPgQueryExecutor({
    url,
    max: options.maxConnections,
  });

  const maxRetries = options.maxRetries ?? 10;
  const baseDelay = options.retryDelayMs ?? 500;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await executor.query("SELECT 1");
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        const delay = Math.min(baseDelay * attempt, 3000);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  if (lastError) {
    await executor.close().catch(() => {});
    throw new Error(
      `Failed to connect to PostgreSQL after ${maxRetries} attempt(s): ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  if (options.autoMigrate !== false) {
    await migratePgStateStore(executor);
  }

  return new PgStateStore(executor, {
    notifyChannel: options.notifyChannel,
  });
}
