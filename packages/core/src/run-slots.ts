/** A place for one run. Give it back with `release` when the run ends. */
export class RunSlot {
  /** Set once it's known which run has this place. */
  runId?: string;

  constructor(
    /** Whether a waiting parent lent this place to one of its child runs. */
    readonly isLent: boolean,
    private readonly giveBack: (slot: RunSlot) => void,
  ) {}

  release(): void {
    this.giveBack(this);
  }
}

/**
 * Limits how many runs work at once on this server. Whoever asks first gets the next free place.
 *
 * A run that only waits for its child runs lends its place to them, or they could never start with
 * a limit of 1. Nobody else gets it, because every waiting run still has a sandbox: the server
 * would fill up with parents before any child could start.
 */
export class RunSlots {
  private readonly taken = new Set<RunSlot>();
  private readonly line: Array<(slot: RunSlot) => void> = [];
  private readonly waits = new Map<string, number>();
  private readonly limit: number;

  constructor(limit = Infinity) {
    this.limit = Math.max(1, limit);
  }

  /** Waits for a place. Returns null if `signal` aborts first. */
  async take(signal?: AbortSignal): Promise<RunSlot | null> {
    if (signal?.aborted) return null;
    const turn = Promise.withResolvers<RunSlot | null>();
    const onTurn = (slot: RunSlot) => turn.resolve(slot);
    const leave = () => {
      const index = this.line.indexOf(onTurn);
      if (index !== -1) this.line.splice(index, 1);
      turn.resolve(null);
    };
    signal?.addEventListener("abort", leave, { once: true });
    this.line.push(onTurn);
    this.serveLine();
    try {
      return await turn.promise;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }

  /** Takes a place that is lent to child runs, if there is one. Only use it for `waitingRunIds`. */
  takeLent(): RunSlot | null {
    return this.waits.size > 0 && this.busyCount < this.limit ? this.add(true) : null;
  }

  /** The runs that do nothing but wait for their child runs. */
  get waitingRunIds(): string[] {
    return [...this.waits.keys()];
  }

  async whileWaiting<T>(runId: string, wait: () => Promise<T>): Promise<T> {
    this.waits.set(runId, (this.waits.get(runId) ?? 0) + 1);
    this.serveLine();
    try {
      return await wait();
    } finally {
      const left = this.waits.get(runId)! - 1;
      if (left > 0) this.waits.set(runId, left);
      else this.waits.delete(runId);
    }
  }

  private get busyCount(): number {
    return [...this.taken].filter(({ runId }) => !runId || !this.waits.has(runId)).length;
  }

  private add(isLent: boolean): RunSlot {
    const slot = new RunSlot(isLent, (released) => {
      if (this.taken.delete(released)) this.serveLine();
    });
    this.taken.add(slot);
    return slot;
  }

  private serveLine(): void {
    while (this.line.length > 0 && this.busyCount < this.limit) {
      const own = [...this.taken].filter((slot) => !slot.isLent).length;
      if (own >= this.limit) return;
      this.line.shift()!(this.add(false));
    }
  }
}
