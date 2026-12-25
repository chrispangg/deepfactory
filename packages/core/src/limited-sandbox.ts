import type { SandboxAllocateRequest, SandboxHandle, SandboxLimits, SandboxProvider } from "@deepagentsdk/factory-protocol";

export const TIME_LIMIT_REACHED = "TIME_LIMIT_REACHED";
export const DISK_LIMIT_REACHED = "DISK_LIMIT_REACHED";

/** Why a run was stopped before it was done. */
export interface ReachedLimit {
  code: string;
  message: string;
}

/** How long a run's work may take to save, once the run has reached a limit. */
const SAVE_MS = 2 * 60_000;
/** Timers can't wait for longer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A sandbox that ends its processes when it reaches a limit. Its files stay a little longer, so that
 * they can be saved, and then it's removed even if nobody gave it back.
 */
export class LimitedSandbox {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private isOver = false;
  /** Settles once the processes have ended, if the sandbox reached a limit. */
  stopped: Promise<void> = Promise.resolve();

  private constructor(
    private readonly provider: SandboxProvider,
    readonly handle: SandboxHandle,
  ) {}

  static async allocate(
    provider: SandboxProvider,
    request: Omit<SandboxAllocateRequest, "limits" | "onDiskLimit">,
    options: { limits: SandboxLimits; onLimit: (limit: ReachedLimit) => void; saveMs?: number },
  ): Promise<LimitedSandbox> {
    const { limits, onLimit, saveMs = SAVE_MS } = options;
    let early: ReachedLimit | undefined;
    let reach = (limit: ReachedLimit) => {
      early = limit;
    };
    const handle = await provider.allocate({
      ...request,
      limits,
      onDiskLimit: (message) => reach({ code: DISK_LIMIT_REACHED, message }),
    });

    const sandbox = new LimitedSandbox(provider, handle);
    reach = (limit) => {
      if (sandbox.isOver) return;
      sandbox.isOver = true;
      sandbox.stopped = (provider.stopProcesses?.(handle) ?? Promise.resolve()).catch(() => {});
      sandbox.after(saveMs, () => void provider.release(handle).catch(() => {}));
      onLimit(limit);
    };
    if (early) reach(early);
    sandbox.after(limits.hours * 3_600_000, () => reach(describeTimeLimit(limits.hours)));
    return sandbox;
  }

  async release(): Promise<void> {
    this.isOver = true;
    for (const timer of this.timers) clearTimeout(timer);
    await this.provider.release(this.handle).catch(() => {});
  }

  private after(ms: number, run: () => void): void {
    this.timers.add(setTimeout(run, Math.min(ms, MAX_TIMER_MS)));
  }
}

function describeTimeLimit(hours: number): ReachedLimit {
  const time = `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return {
    code: TIME_LIMIT_REACHED,
    message: `This run worked for ${time}, the most a run may take on this server.`,
  };
}
