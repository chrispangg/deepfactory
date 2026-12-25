import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { PgStateStore, type PgQueryExecutor, type PgQueryResult, type PgStateStoreOptions } from "./pg-store.ts";

const MIGRATION_FILES = [
  "0001_init_pg.sql",
  "0002_webhook_deliveries_pg.sql",
  "0003_cloud_agent_runs_pg.sql",
  "0004_slices_9_10_pg.sql",
  "0005_task_error_pg.sql",
  "0006_task_version_pg.sql",
  "0007_run_restart_pg.sql",
  "0008_task_retry_pg.sql",
  "0009_run_factory_version_pg.sql",
  "0010_settings_pg.sql",
  "0011_run_reported_model_pg.sql",
  "0012_factory_source_pg.sql",
  "0013_repo_spending_pg.sql",
] as const;

export function splitSqlStatements(sqlText: string): string[] {
  const withoutComments = sqlText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      return trimmed.startsWith("--") ? "" : line;
    })
    .join("\n");

  return withoutComments
    .split(";")
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

export function loadPgMigrationStatements(): string[] {
  const drizzleDir = join(import.meta.dir, "..", "drizzle");
  const statements: string[] = [];
  for (const filename of MIGRATION_FILES) {
    const raw = readFileSync(join(drizzleDir, filename), "utf8");
    statements.push(...splitSqlStatements(raw));
  }
  return statements;
}

/**
 * Applies bundled PostgreSQL DDL migrations idempotently (`CREATE TABLE/INDEX IF NOT EXISTS`).
 * Safe to invoke on every Control Plane replica startup.
 */
export async function migratePgStateStore(pg: PgQueryExecutor): Promise<number> {
  const statements = loadPgMigrationStatements();
  for (const stmt of statements) {
    await pg.query(stmt);
  }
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
