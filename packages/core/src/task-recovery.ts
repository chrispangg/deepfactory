import type { BlueprintOrchestrator, RunTaskOutcome } from "./orchestrator.ts";

export interface TaskRecoveryLoopOptions {
  orchestrator: BlueprintOrchestrator;
  /** How many recovered tasks to work on at once. Defaults to 4. */
  concurrency?: number;
  onOutcome?: (outcome: RunTaskOutcome) => void;
}

/** Looks for Blueprint tasks that a stopped server left unfinished, and carries on with them. */
export class TaskRecoveryLoop {
  private readonly orchestrator: BlueprintOrchestrator;
  private readonly concurrency: number;
  private readonly onOutcome?: TaskRecoveryLoopOptions["onOutcome"];
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private activeCount = 0;

  constructor(options: TaskRecoveryLoopOptions) {
    this.orchestrator = options.orchestrator;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.onOutcome = options.onOutcome;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.orchestrator.leaseTtlMs / 4);
    void this.tick();
    void this.orchestrator.removeLeftoverPushSandboxes().catch(() => {});
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      while (this.timer && this.activeCount < this.concurrency) {
        const recovered = await this.orchestrator.recoverNextTask();
        if (!recovered) break;
        this.activeCount += 1;
        void recovered.outcome
          .then((outcome) => this.onOutcome?.(outcome))
          // The database is unreachable. The lease runs out, so a later look finds the task again.
          .catch(() => {})
          .finally(() => {
            this.activeCount -= 1;
            void this.tick();
          });
      }
    } catch {
      // The next look tries again.
    } finally {
      this.polling = false;
    }
  }
}
