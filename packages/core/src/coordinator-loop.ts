import { randomUUID } from "node:crypto";
import type {
  CoordinatorEventRecord,
  StateStore,
  UsageMetrics,
  FactoryMessageRecord,
  FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import { SecretRedactor } from "./auth-guardrails.ts";
import { findReachedWorkspaceDailySpendLimit } from "./coordinator-tools.ts";
import { RunSlots, type RunSlot } from "./run-slots.ts";

export const DEFAULT_COORDINATOR_DEBOUNCE_MS = 3_000;
export const DEFAULT_COORDINATOR_MAX_CONCURRENT_TURNS = 4;
export const DEFAULT_COORDINATOR_MAX_WAKES_PER_HOUR = 30;
export const DEFAULT_COORDINATOR_WAKE_WINDOW_MS = 60 * 60 * 1_000;
export const DEFAULT_COORDINATOR_MAX_ATTEMPTS = 3;
export const DEFAULT_COORDINATOR_RETRY_BASE_DELAY_MS = 5_000;

export interface CoordinatorTurnInput {
  workspace: FactoryRecord;
  events: CoordinatorEventRecord[];
  /** User whose private Factory Manager context this turn handles. */
  userId?: string;
  /** Aborted when CoordinatorLoop is stopping or the workspace lease is lost mid-turn. */
  signal: AbortSignal;
  /** Lease owner ID held for this turn. */
  leaseOwner: string;
}

export interface CoordinatorTurnResult {
  assistantMessage?: FactoryMessageRecord;
  sessionSummary?: string;
  usage?: UsageMetrics;
}

/**
 * Shared interface implemented by PR 1.3's direct server-side LLM turn runner,
 * optional CLI-harness sandbox fallback, and mock/stub runners in tests.
 */
export interface CoordinatorTurnRunner {
  runTurn(input: CoordinatorTurnInput): Promise<CoordinatorTurnResult | void>;
}

export interface CoordinatorLoopOptions {
  stateStore: StateStore;
  turnRunner: CoordinatorTurnRunner;
  workerId?: string;
  /** Dedicated concurrency lane for Factory Manager turns (default 4). Isolated from coding worker RunSlots. */
  maxConcurrentTurns?: number;
  /** Polling interval in ms (default 500ms). */
  pollIntervalMs?: number;
  /** Lease TTL in ms for workspace turn heartbeats (default 60_000ms). */
  leaseTtlMs?: number;
  /** Per-workspace wake cap within `wakeWindowMs` (default 30/hour). */
  maxWakesPerHour?: number;
  /** Optional per-workspace UTC daily spend cap (USD) enforced before waking a turn runner. */
  maxDailySpendUsd?: number;
  /** Window length in ms for wake rate limiting (default 1 hour). */
  wakeWindowMs?: number;
  /** Max execution attempts before permanently failing an event (default 3). */
  maxAttempts?: number;
  /** Base backoff delay in ms for failed turns (default 5_000ms; doubles per attempt). */
  retryBaseDelayMs?: number;
  /** Max events claimed per workspace turn (default 100). */
  maxEventsPerTurn?: number;
  secretRedactor?: SecretRedactor;
  /** Injectable wall-clock function (ms since epoch) for deterministic tests. */
  now?: () => number;
  onTurnCompleted?: (info: {
    workspace: FactoryRecord;
    events: CoordinatorEventRecord[];
    result?: CoordinatorTurnResult;
  }) => void;
  onTurnFailed?: (info: {
    workspace: FactoryRecord;
    events: CoordinatorEventRecord[];
    error: string;
    exhausted: boolean;
  }) => void;
  onRateLimited?: (info: {
    workspace: FactoryRecord;
    events: CoordinatorEventRecord[];
    retryAt: string;
  }) => void;
  onBudgetExceeded?: (info: {
    workspace: FactoryRecord;
    events: CoordinatorEventRecord[];
    reason: string;
    retryAt: string;
  }) => void;
}

/**
 * Background coordinator wake loop modeled on `RunWorkerPool` and `TaskRecoveryLoop`:
 * - Uses its own dedicated `RunSlots` lane so coding worker saturation never deadlocks Factory Manager.
 * - Claims active workspaces with ready wake events via DB leasing (`FOR UPDATE SKIP LOCKED` on PG,
 *   `BEGIN IMMEDIATE` on SQLite), serializing turns per workspace across replicas.
 * - Coalesces background events arriving within `debounceMs` into one turn while waking immediately
 *   (`0ms`) for user messages.
 * - Enforces per-workspace wake rate limits, lease renewal heartbeats, retry backoff, and graceful shutdown.
 */
export class CoordinatorLoop {
  private readonly stateStore: StateStore;
  private readonly turnRunner: CoordinatorTurnRunner;
  readonly workerId: string;
  readonly slots: RunSlots;
  private readonly pollIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly maxWakesPerHour: number;
  private readonly maxDailySpendUsd?: number;
  private readonly wakeWindowMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxEventsPerTurn: number;
  private readonly redactor: SecretRedactor;
  private readonly now: () => number;
  private readonly onTurnCompleted?: CoordinatorLoopOptions["onTurnCompleted"];
  private readonly onTurnFailed?: CoordinatorLoopOptions["onTurnFailed"];
  private readonly onRateLimited?: CoordinatorLoopOptions["onRateLimited"];
  private readonly onBudgetExceeded?: CoordinatorLoopOptions["onBudgetExceeded"];

  private slot: RunSlot | null = null;
  private inLine: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private delayedWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pollPromise: Promise<void> | null = null;
  private lookAgain = false;
  private running = false;
  private readonly activeTurns = new Set<Promise<void>>();
  private readonly activeAborts = new Set<AbortController>();

  constructor(options: CoordinatorLoopOptions) {
    this.stateStore = options.stateStore;
    this.turnRunner = options.turnRunner;
    this.workerId = options.workerId ?? `coordinator-${randomUUID().slice(0, 8)}`;
    this.slots = new RunSlots(options.maxConcurrentTurns ?? DEFAULT_COORDINATOR_MAX_CONCURRENT_TURNS);
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.maxWakesPerHour = Math.max(1, options.maxWakesPerHour ?? DEFAULT_COORDINATOR_MAX_WAKES_PER_HOUR);
    this.maxDailySpendUsd =
      options.maxDailySpendUsd !== undefined &&
      Number.isFinite(options.maxDailySpendUsd) &&
      options.maxDailySpendUsd > 0
        ? options.maxDailySpendUsd
        : undefined;
    this.wakeWindowMs = Math.max(1_000, options.wakeWindowMs ?? DEFAULT_COORDINATOR_WAKE_WINDOW_MS);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_COORDINATOR_MAX_ATTEMPTS);
    this.retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? DEFAULT_COORDINATOR_RETRY_BASE_DELAY_MS);
    this.maxEventsPerTurn = Math.max(1, Math.min(options.maxEventsPerTurn ?? 100, 200));
    this.redactor = options.secretRedactor ?? new SecretRedactor();
    this.now = options.now ?? (() => Date.now());
    this.onTurnCompleted = options.onTurnCompleted;
    this.onTurnFailed = options.onTurnFailed;
    this.onRateLimited = options.onRateLimited;
    this.onBudgetExceeded = options.onBudgetExceeded;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      // A debounced background wake is pending; let its timer fire so events that
      // arrived within the debounce window are claimed in one coalesced turn.
      if (this.delayedWakeTimer) return;
      void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
  }

  /**
   * Stops claiming new coordinator turns, aborts in-flight turns, and waits for them to
   * release their workspace leases cleanly.
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.delayedWakeTimer) {
      clearTimeout(this.delayedWakeTimer);
      this.delayedWakeTimer = null;
    }
    this.inLine?.abort();
    this.inLine = null;
    this.slot?.release();
    this.slot = null;
    for (const ctrl of this.activeAborts) {
      ctrl.abort();
    }
    if (this.activeTurns.size > 0) {
      await Promise.allSettled([...this.activeTurns]);
    }
  }

  /**
   * Wakes the loop immediately (`delayMs <= 0`, e.g. user message) or schedules a coalesced
   * wake just after a background debounce window (`delayMs > 0`).
   */
  wake(delayMs = 0): void {
    if (!this.running) return;
    if (delayMs <= 0) {
      if (this.delayedWakeTimer) {
        clearTimeout(this.delayedWakeTimer);
        this.delayedWakeTimer = null;
      }
      void this.tick();
      return;
    }
    if (this.delayedWakeTimer) {
      clearTimeout(this.delayedWakeTimer);
    }
    this.delayedWakeTimer = setTimeout(() => {
      this.delayedWakeTimer = null;
      if (this.running) void this.tick();
    }, delayMs + 20);
  }

  /** Executes one claim cycle (also useful directly in deterministic unit tests). */
  async tick(): Promise<void> {
    if (!this.running) return;
    this.lookAgain = true;
    if (this.pollPromise) return this.pollPromise;
    const run = (async () => {
      try {
        while (this.running && this.lookAgain) {
          this.lookAgain = false;
          const started = await this.startNextTurn();
          if (started) this.lookAgain = true;
        }
      } catch {
        // Transient store error; next poll tries again.
      } finally {
        this.pollPromise = null;
      }
    })();
    this.pollPromise = run;
    return run;
  }

  /** Waits until all currently executing turns settle. */
  async waitForIdle(): Promise<void> {
    while (this.activeTurns.size > 0) {
      await Promise.allSettled([...this.activeTurns]);
    }
  }

  private async startNextTurn(): Promise<boolean> {
    let slot = this.slot;
    this.slot = null;
    if (!slot) {
      slot = this.slots.tryTake();
      if (!slot) {
        this.joinLine();
        return false;
      }
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let batch = null;
    try {
      batch = await this.stateStore.claimNextCoordinatorBatch(this.workerId, this.leaseTtlMs, {
        nowIso,
        maxEvents: this.maxEventsPerTurn,
      });
    } finally {
      if (!batch) slot.release();
    }

    if (!batch) return false;

    const turnPromise = this.executeBatch(batch.factory, batch.events)
      .catch(() => {
        // Handled and recorded inside executeBatch.
      })
      .finally(() => {
        slot.release();
        this.activeTurns.delete(turnPromise);
        if (this.running) void this.tick();
      });

    this.activeTurns.add(turnPromise);
    return true;
  }

  private joinLine(): void {
    if (this.inLine || !this.running) return;
    const inLine = new AbortController();
    this.inLine = inLine;
    void this.slots.take(inLine.signal).then((slot) => {
      if (this.inLine === inLine) this.inLine = null;
      if (!slot) return;
      if (!this.running) {
        slot.release();
        return;
      }
      this.slot = slot;
      void this.tick();
    });
  }

  private async executeBatch(
    workspace: FactoryRecord,
    events: CoordinatorEventRecord[],
  ): Promise<void> {
    const eventIds = events.map((e) => e.id);
    const abortCtrl = new AbortController();
    this.activeAborts.add(abortCtrl);

    const heartbeatIntervalMs = Math.max(50, Math.floor(this.leaseTtlMs / 3));
    const heartbeat = setInterval(() => {
      void this.stateStore
        .renewFactoryLease(workspace.id, this.workerId, this.leaseTtlMs)
        .then((renewed) => {
          if (!renewed) abortCtrl.abort();
        })
        .catch(() => {});
    }, heartbeatIntervalMs);

    try {
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();

      const windowStartMs = workspace.wakeWindowStartedAt
        ? Date.parse(workspace.wakeWindowStartedAt)
        : Number.NaN;
      const inWindow =
        Number.isFinite(windowStartMs) && nowMs - windowStartMs >= 0 && nowMs - windowStartMs < this.wakeWindowMs;
      const currentWakeCount = inWindow ? workspace.wakeCountWindow : 0;

      if (currentWakeCount >= this.maxWakesPerHour) {
        const retryAt = new Date(windowStartMs + this.wakeWindowMs).toISOString();
        const errorMessage = `Workspace '${workspace.id}' reached wake rate limit (${this.maxWakesPerHour} wakes per window). Deferred until ${retryAt}.`;
        await this.stateStore.completeCoordinatorEvents(eventIds, {
          status: "failed",
          errorMessage,
          retryAt,
        });
        this.onRateLimited?.({ workspace, events, retryAt });
        return;
      }

      if (this.maxDailySpendUsd !== undefined) {
        const budgetReason = await findReachedWorkspaceDailySpendLimit(
          this.stateStore,
          workspace.id,
          this.maxDailySpendUsd,
          { now: this.now },
        );
        if (budgetReason) {
          const nextUtcMidnight = new Date(nowMs);
          nextUtcMidnight.setUTCHours(24, 0, 0, 0);
          const retryAt = nextUtcMidnight.toISOString();
          await this.stateStore.completeCoordinatorEvents(eventIds, {
            status: "failed",
            errorMessage: budgetReason,
            retryAt,
          });
          this.onBudgetExceeded?.({ workspace, events, reason: budgetReason, retryAt });
          return;
        }
      }

      const nextWindowStartedAt = inWindow ? workspace.wakeWindowStartedAt! : nowIso;
      const updatedWorkspace =
        (await this.stateStore.updateFactory(workspace.id, {
          lastWakeAt: nowIso,
          wakeCountWindow: currentWakeCount + 1,
          wakeWindowStartedAt: nextWindowStartedAt,
          updatedAt: nowIso,
        })) ?? {
          ...workspace,
          lastWakeAt: nowIso,
          wakeCountWindow: currentWakeCount + 1,
          wakeWindowStartedAt: nextWindowStartedAt,
        };

      // Group events by the user whose private Factory Manager context should handle them.
      // Background events with no actor belong to the Factory owner.
      const groups = new Map<string, CoordinatorEventRecord[]>();
      for (const event of events) {
        const audience = event.userId?.trim() || workspace.ownerUserId || "";
        const existing = groups.get(audience);
        if (existing) existing.push(event);
        else groups.set(audience, [event]);
      }
      if (groups.size === 0) groups.set(workspace.ownerUserId || "", []);

      const doneAt = new Date(this.now()).toISOString();
      for (const [audience, groupEvents] of groups) {
        const result = await this.turnRunner.runTurn({
          workspace: updatedWorkspace,
          events: groupEvents,
          ...(audience ? { userId: audience } : {}),
          signal: abortCtrl.signal,
          leaseOwner: this.workerId,
        });
        if (result && result.sessionSummary !== undefined) {
          const safeSummary = this.redactor.redactString(result.sessionSummary);
          if (audience) {
            await this.stateStore.saveFactoryUserContext?.(workspace.id, audience, {
              sessionSummary: safeSummary,
            });
          } else {
            await this.stateStore.updateFactory(workspace.id, {
              sessionSummary: safeSummary,
              updatedAt: doneAt,
            });
          }
        }
        this.onTurnCompleted?.({
          workspace: updatedWorkspace,
          events: groupEvents,
          ...(result ? { result } : {}),
        });
      }

      await this.stateStore.completeCoordinatorEvents(eventIds, {
        status: "done",
        processedAt: doneAt,
      });
    } catch (err) {
      const failNowMs = this.now();
      const failNowIso = new Date(failNowMs).toISOString();
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeError = this.redactor.redactString(rawMessage);

      // On graceful server shutdown, re-queue interrupted events immediately without counting as permanent failure.
      if (!this.running && abortCtrl.signal.aborted) {
        await this.stateStore
          .completeCoordinatorEvents(eventIds, {
            status: "failed",
            errorMessage: "Coordinator loop stopped while turn was in progress.",
            retryAt: failNowIso,
          })
          .catch(() => {});
        return;
      }

      const retryable = events.filter((e) => e.attempts < this.maxAttempts);
      const exhausted = events.filter((e) => e.attempts >= this.maxAttempts);

      if (retryable.length > 0) {
        const maxAttempt = Math.max(...retryable.map((e) => e.attempts));
        const backoffMs = this.retryBaseDelayMs * 2 ** Math.max(0, maxAttempt - 1);
        const retryAt = new Date(failNowMs + backoffMs).toISOString();
        await this.stateStore.completeCoordinatorEvents(
          retryable.map((e) => e.id),
          {
            status: "failed",
            errorMessage: safeError,
            retryAt,
          },
        );
      }

      if (exhausted.length > 0) {
        await this.stateStore.completeCoordinatorEvents(
          exhausted.map((e) => e.id),
          {
            status: "failed",
            errorMessage: safeError,
            processedAt: failNowIso,
          },
        );
      }

      this.onTurnFailed?.({
        workspace,
        events,
        error: safeError,
        exhausted: exhausted.length > 0 && retryable.length === 0,
      });
    } finally {
      clearInterval(heartbeat);
      this.activeAborts.delete(abortCtrl);
      await this.stateStore.releaseFactoryLease(workspace.id, this.workerId).catch(() => {});
    }
  }
}
