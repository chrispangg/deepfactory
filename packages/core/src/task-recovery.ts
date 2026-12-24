import type { BlueprintOrchestrator, RunTaskOutcome } from "./orchestrator.ts";

export interface TaskRecoveryLoopOptions {
  orchestrator: BlueprintOrchestrator;
  onOutcome?: (outcome: RunTaskOutcome) => void;
}

/**
 * Looks for Blueprint tasks that a stopped server left unfinished, and carries on with them. It takes
 * all of them, because their stages wait for a place like any other.
 */
export class TaskRecoveryLoop {
  private readonly orchestrator: BlueprintOrchestrator;
  private readonly onOutcome?: TaskRecoveryLoopOptions["onOutcome"];
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(options: TaskRecoveryLoopOptions) {
    this.orchestrator = options.orchestrator;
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
      while (this.timer) {
        const recovered = await this.orchestrator.recoverNextTask();
        if (!recovered) break;
        void recovered.outcome
          .then((outcome) => this.onOutcome?.(outcome))
          // The database is unreachable. The lease runs out, so a later look finds the task again.
          .catch(() => {});
      }
    } catch {
      // The next look tries again.
    } finally {
      this.polling = false;
    }
  }
}
