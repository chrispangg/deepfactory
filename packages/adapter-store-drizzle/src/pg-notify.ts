import { SQL } from "bun";
import type { PgQueryExecutor } from "./pg-store.ts";

const VALID_CHANNEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertValidChannel(channel: string): void {
  if (!VALID_CHANNEL_RE.test(channel) || Buffer.byteLength(channel, "utf8") > 63) {
    throw new Error(
      `Invalid PostgreSQL LISTEN/NOTIFY channel '${channel}'. Must match /^[a-zA-Z_][a-zA-Z0-9_]*$/ and be <= 63 bytes.`,
    );
  }
}

export interface PgListenSubscriptionLike {
  unlisten(): Promise<void> | void;
}

/**
 * Structural Postgres client interface supporting Bun's native `SQL` (`listen`/`notify`/`unsafe`),
 * node-postgres `pg.Client` (`query`/`on`/`off`), or any minimal `PgQueryExecutor` (polling fallback).
 */
export interface PgNotifyClientLike {
  notify?(channel: string, payload?: string): Promise<void>;
  listen?(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten?: () => void,
  ): Promise<PgListenSubscriptionLike>;
  unsafe?<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  query?: PgQueryExecutor["query"];
  on?(event: string, listener: (msg: { channel?: string; payload?: string }) => void): unknown;
  off?(event: string, listener: (msg: { channel?: string; payload?: string }) => void): unknown;
  removeListener?(
    event: string,
    listener: (msg: { channel?: string; payload?: string }) => void,
  ): unknown;
  close?(): Promise<void> | void;
}

export interface BunPgNotifyTransportOptions {
  /** PostgreSQL connection URL used to open a Bun.SQL client when `client` is not supplied. */
  url?: string;
  /** Optional pre-configured Bun.SQL / pg.Client / PgQueryExecutor instance. */
  client?: PgNotifyClientLike;
  /** Max pooled connections when constructing a Bun.SQL client from `url` (defaults to 4). */
  maxConnections?: number;
  /** Polling interval in ms when falling back to DB polling (defaults to 500). */
  pollIntervalMs?: number;
  /**
   * Optional custom fallback poller invoked when the driver exposes neither `listen` nor `on("notification")`.
   * Returns raw serialized payloads ready for `onMessage`.
   */
  fallbackPoll?: (channel: string, sinceIso: string) => Promise<string[]>;
  /** Optional error sink for background polling or listener errors. */
  onError?: (err: unknown) => void;
}

/**
 * PostgreSQL `pg_notify` + `LISTEN` transport for cross-replica Control Plane event fan-out.
 *
 * - Publishes via `SELECT pg_notify($1, $2)` (or native `sql.notify`).
 * - Subscribes via Bun's native `sql.listen(channel, cb)` when available, node-postgres
 *   `LISTEN` + `notification` event if supported, or automatically falls back to
 *   low-latency polling of the `events` table when the underlying driver does not expose `LISTEN`.
 */
export class BunPgNotifyTransport {
  private readonly client: PgNotifyClientLike;
  private readonly ownsClient: boolean;
  private readonly pollIntervalMs: number;
  private readonly fallbackPoll?: (channel: string, sinceIso: string) => Promise<string[]>;
  private readonly onError?: (err: unknown) => void;
  private readonly cleanups = new Set<() => Promise<void> | void>();

  constructor(options: BunPgNotifyTransportOptions) {
    if (options.client) {
      this.client = options.client;
      this.ownsClient = false;
    } else if (options.url) {
      const sql = new SQL({
        url: options.url,
        max: options.maxConnections ?? 4,
      });
      this.client = sql as unknown as PgNotifyClientLike;
      this.ownsClient = true;
    } else {
      throw new Error("BunPgNotifyTransport requires either 'url' or 'client'.");
    }

    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 500);
    this.fallbackPoll = options.fallbackPoll;
    this.onError = options.onError;
  }

  async publish(channel: string, payload: string): Promise<void> {
    assertValidChannel(channel);
    if (typeof this.client.query === "function") {
      await this.client.query("SELECT pg_notify($1, $2)", [channel, payload]);
      return;
    }
    if (typeof this.client.unsafe === "function") {
      await this.client.unsafe("SELECT pg_notify($1, $2)", [channel, payload]);
      return;
    }
    if (typeof this.client.notify === "function") {
      await this.client.notify(channel, payload);
      return;
    }
    throw new Error("Configured Postgres client does not support pg_notify.");
  }

  async subscribe(
    channel: string,
    onMessage: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    assertValidChannel(channel);

    // 1. Native Bun.SQL LISTEN support
    if (typeof this.client.listen === "function") {
      const subscription = await this.client.listen(channel, (payload) => {
        onMessage(payload);
      });
      const unsub = async () => {
        this.cleanups.delete(unsub);
        await subscription.unlisten();
      };
      this.cleanups.add(unsub);
      return unsub;
    }

    // 2. node-postgres pg.Client LISTEN + 'notification' event support
    if (typeof this.client.on === "function" && typeof this.client.query === "function") {
      const listener = (msg: { channel?: string; payload?: string }) => {
        if (msg.channel === channel && typeof msg.payload === "string") {
          onMessage(msg.payload);
        }
      };
      this.client.on("notification", listener);
      await this.client.query(`LISTEN "${channel}"`);

      const unsub = async () => {
        this.cleanups.delete(unsub);
        if (typeof this.client.off === "function") {
          this.client.off("notification", listener);
        } else if (typeof this.client.removeListener === "function") {
          this.client.removeListener("notification", listener);
        }
        await this.client.query?.(`UNLISTEN "${channel}"`);
      };
      this.cleanups.add(unsub);
      return unsub;
    }

    // 3. Fallback polling when driver doesn't expose raw LISTEN
    let watermark = new Date().toISOString();
    const seenIds = new Set<string>();
    let polling = false;
    let stopped = false;

    const tick = async () => {
      if (stopped || polling) return;
      polling = true;
      try {
        if (this.fallbackPoll) {
          const payloads = await this.fallbackPoll(channel, watermark);
          watermark = new Date().toISOString();
          for (const p of payloads) {
            onMessage(p);
          }
          return;
        }

        const rows = await this.pollEventsTable(watermark);
        for (const row of rows) {
          const id = String(row.id ?? "");
          if (id && seenIds.has(id)) continue;
          if (id) {
            seenIds.add(id);
            if (seenIds.size > 2_000) {
              const oldest = seenIds.values().next().value;
              if (oldest) seenIds.delete(oldest);
            }
          }

          const ts = row.ts instanceof Date ? row.ts.toISOString() : String(row.ts ?? "");
          if (ts && ts > watermark) watermark = ts;

          const parsedEvent =
            typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
          onMessage(
            JSON.stringify({
              originReplicaId: "pg-poll-fallback",
              kind: "stream",
              message: {
                type: "event",
                ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
                ...(row.run_id ? { runId: String(row.run_id) } : {}),
                seq: Number(row.seq ?? 0),
                payload: parsedEvent,
                ts,
              },
            }),
          );
        }
      } catch (err) {
        this.onError?.(err);
      } finally {
        polling = false;
      }
    };

    const timer = setInterval(() => {
      void tick();
    }, this.pollIntervalMs);

    const unsub = async () => {
      stopped = true;
      clearInterval(timer);
      this.cleanups.delete(unsub);
    };
    this.cleanups.add(unsub);
    return unsub;
  }

  private async pollEventsTable(sinceIso: string): Promise<Array<Record<string, unknown>>> {
    const sqlText = `SELECT id, blueprint_run_id, run_id, stage_name, seq, payload, ts
       FROM events
       WHERE ts >= $1::timestamptz
       ORDER BY ts ASC, seq ASC
       LIMIT 100`;
    if (typeof this.client.query === "function") {
      const res = await this.client.query(sqlText, [sinceIso]);
      return res.rows;
    }
    if (typeof this.client.unsafe === "function") {
      const rows = await this.client.unsafe(sqlText, [sinceIso]);
      return Array.isArray(rows) ? rows : [];
    }
    return [];
  }

  async close(): Promise<void> {
    const pending = [...this.cleanups];
    this.cleanups.clear();
    for (const unsub of pending) {
      await unsub();
    }
    if (this.ownsClient) {
      await this.client.close?.();
    }
  }
}
