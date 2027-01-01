import { randomUUID } from "node:crypto";
import type { ControlPlaneEventBus, LiveStreamMessage } from "./server.ts";

/**
 * Pluggable pub/sub transport for PostgreSQL `LISTEN`/`NOTIFY` (or compatible broker).
 * Defined independently of any specific DB driver so `@deepagentsdk/factory-core` stays decoupled
 * from `@deepagentsdk/factory-adapter-store-drizzle` and works with `Bun.SQL`, `pg`, or in-memory test transports.
 */
export interface PgNotifyTransport {
  publish(channel: string, payload: string): Promise<void>;
  subscribe(
    channel: string,
    onMessage: (payload: string) => void,
  ): Promise<() => Promise<void> | void>;
  close?(): Promise<void> | void;
}

export interface RunCancelHandler {
  cancelRun(runId: string): Promise<unknown>;
}

export type BridgeableStreamEventType = Exclude<LiveStreamMessage["type"], "connected">;

export type PgEventBusEnvelope =
  | {
      originReplicaId: string;
      kind: "stream";
      message: {
        type: BridgeableStreamEventType;
        blueprintRunId?: string;
        runId?: string;
        factoryId?: string;
        seq?: number;
        payload: unknown;
        ts?: string;
      };
    }
  | {
      originReplicaId: string;
      kind: "cancel_run";
      runId: string;
      requestedAt: string;
    };

export interface PgEventBusBridgeOptions {
  eventBus: ControlPlaneEventBus;
  transport: PgNotifyTransport;
  /** Optional local run engine (or cancel handler) invoked when a remote `cancel_run` arrives. */
  runEngine?: RunCancelHandler;
  /** Optional extra callback invoked on remote `cancel_run` notifications. */
  onRemoteCancelRun?: (runId: string) => Promise<void> | void;
  /** PostgreSQL LISTEN/NOTIFY channel name (defaults to "specfoundry_events"). */
  channel?: string;
  /** Unique replica identifier used to suppress self-echoes (defaults to random UUID). */
  replicaId?: string;
  /** Optional error sink for async publish/handler failures. */
  onError?: (err: unknown) => void;
}

const MAX_PG_NOTIFY_BYTES = 7_500;

const FORWARDED_STREAM_TYPES = new Set<LiveStreamMessage["type"]>([
  "event",
  "run_updated",
  "message_updated",
  "task_updated",
  "gate_opened",
  "gate_answered",
  "question_opened",
  "question_answered",
  "scores_updated",
  "factory_updated",
  "factory_message_updated",
  "library_document_updated",
  "blueprint_run_created",
  "blueprint_run_updated",
  "schedule_updated",
]);

function serializeEnvelopeSafely(envelope: PgEventBusEnvelope): string {
  const full = JSON.stringify(envelope);
  if (Buffer.byteLength(full, "utf8") <= MAX_PG_NOTIFY_BYTES) {
    return full;
  }

  if (envelope.kind === "stream") {
    // PostgreSQL NOTIFY enforces an 8000-byte limit; fall back to a compact metadata payload
    // so SSE subscribers still receive the real-time invalidation without pg_notify failing.
    const compact: PgEventBusEnvelope = {
      originReplicaId: envelope.originReplicaId,
      kind: "stream",
      message: {
        type: envelope.message.type,
        ...(envelope.message.blueprintRunId ? { blueprintRunId: envelope.message.blueprintRunId } : {}),
        ...(envelope.message.runId ? { runId: envelope.message.runId } : {}),
        ...(envelope.message.factoryId ? { factoryId: envelope.message.factoryId } : {}),
        ...(envelope.message.seq !== undefined ? { seq: envelope.message.seq } : {}),
        payload: { truncated: true },
        ...(envelope.message.ts ? { ts: envelope.message.ts } : {}),
      },
    };
    return JSON.stringify(compact);
  }

  return full;
}

/**
 * Cross-replica event bridge linking a local `ControlPlaneEventBus` (and optional
 * `CloudAgentRunEngine` cancel listener) to a PostgreSQL `LISTEN`/`NOTIFY` transport.
 *
 * - Attaches `originReplicaId` to every published envelope so each replica ignores its own echoes.
 * - Fans out remote `event`, `run_updated`, `message_updated`, `task_updated`, `gate_opened`,
 *   `gate_answered`, and `scores_updated` messages to local SSE subscribers without re-publishing them.
 * - Triggers local `runEngine.cancelRun(runId)` when a remote `cancel_run` signal arrives.
 */
export class PgEventBusBridge {
  readonly replicaId: string;
  readonly channel: string;
  private readonly eventBus: ControlPlaneEventBus;
  private readonly transport: PgNotifyTransport;
  private readonly runEngine?: RunCancelHandler;
  private readonly onRemoteCancelRun?: (runId: string) => Promise<void> | void;
  private readonly onError?: (err: unknown) => void;

  private unsubscribeBus: (() => void) | null = null;
  private unsubscribeTransport: (() => Promise<void> | void) | null = null;
  private remoteDispatchDepth = 0;
  private readonly remoteCancellingRuns = new Set<string>();
  private readonly pendingWork = new Set<Promise<void>>();
  private started = false;

  constructor(options: PgEventBusBridgeOptions) {
    this.eventBus = options.eventBus;
    this.transport = options.transport;
    this.runEngine = options.runEngine;
    this.onRemoteCancelRun = options.onRemoteCancelRun;
    this.channel = options.channel ?? "specfoundry_events";
    this.replicaId = options.replicaId ?? `replica-${randomUUID().slice(0, 8)}`;
    this.onError = options.onError;
  }

  get isStarted(): boolean {
    return this.started;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.unsubscribeTransport = await this.transport.subscribe(this.channel, (rawPayload) => {
      this.track(this.handleIncomingPayload(rawPayload));
    });

    this.unsubscribeBus = this.eventBus.subscribe((msg) => {
      if (this.remoteDispatchDepth > 0) return;
      if (!FORWARDED_STREAM_TYPES.has(msg.type)) return;

      const envelope: PgEventBusEnvelope = {
        originReplicaId: this.replicaId,
        kind: "stream",
        message: {
          type: msg.type as BridgeableStreamEventType,
          ...(msg.blueprintRunId !== undefined ? { blueprintRunId: msg.blueprintRunId } : {}),
          ...(msg.runId !== undefined ? { runId: msg.runId } : {}),
          ...(msg.factoryId !== undefined ? { factoryId: msg.factoryId } : {}),
          ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
          payload: msg.payload,
          ts: msg.ts,
        },
      };
      this.track(this.publishEnvelope(envelope));
    });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    this.unsubscribeBus?.();
    this.unsubscribeBus = null;

    if (this.unsubscribeTransport) {
      await this.unsubscribeTransport();
      this.unsubscribeTransport = null;
    }

    await this.flush();
  }

  /**
   * Broadcasts a cross-replica `cancel_run` signal so whichever worker replica currently
   * holds the active sandbox lease aborts execution promptly.
   */
  async publishCancelRun(runId: string): Promise<void> {
    if (this.remoteCancellingRuns.has(runId)) return;
    const envelope: PgEventBusEnvelope = {
      originReplicaId: this.replicaId,
      kind: "cancel_run",
      runId,
      requestedAt: new Date().toISOString(),
    };
    await this.publishEnvelope(envelope);
  }

  /** Waits for all in-flight async publishes and incoming remote handlers to settle. */
  async flush(): Promise<void> {
    while (this.pendingWork.size > 0) {
      await Promise.allSettled([...this.pendingWork]);
    }
  }

  private track(promise: Promise<void>): void {
    const tracked = promise.catch((err) => {
      this.onError?.(err);
    });
    this.pendingWork.add(tracked);
    void tracked.finally(() => {
      this.pendingWork.delete(tracked);
    });
  }

  private async publishEnvelope(envelope: PgEventBusEnvelope): Promise<void> {
    const serialized = serializeEnvelopeSafely(envelope);
    await this.transport.publish(this.channel, serialized);
  }

  private async handleIncomingPayload(rawPayload: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") return;
    const envelope = parsed as Partial<PgEventBusEnvelope>;
    if (typeof envelope.originReplicaId !== "string") return;

    // Suppress echoes of messages published by this replica
    if (envelope.originReplicaId === this.replicaId) return;

    if (envelope.kind === "stream" && envelope.message && typeof envelope.message === "object") {
      const msg = envelope.message;
      if (!FORWARDED_STREAM_TYPES.has(msg.type)) return;

      this.remoteDispatchDepth++;
      try {
        this.eventBus.publish({
          type: msg.type,
          ...(msg.blueprintRunId !== undefined ? { blueprintRunId: msg.blueprintRunId } : {}),
          ...(msg.runId !== undefined ? { runId: msg.runId } : {}),
          ...(msg.factoryId !== undefined ? { factoryId: msg.factoryId } : {}),
          ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
          payload: msg.payload,
        });
      } finally {
        this.remoteDispatchDepth--;
      }
      return;
    }

    if (envelope.kind === "cancel_run" && typeof envelope.runId === "string" && envelope.runId) {
      const runId = envelope.runId;
      this.remoteCancellingRuns.add(runId);
      try {
        if (this.runEngine) {
          await this.runEngine.cancelRun(runId);
        }
        if (this.onRemoteCancelRun) {
          await this.onRemoteCancelRun(runId);
        }
      } finally {
        this.remoteCancellingRuns.delete(runId);
      }
    }
  }
}
