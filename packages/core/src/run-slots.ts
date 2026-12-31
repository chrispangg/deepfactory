import { getRepoKey, type RunRecord } from "@deepagentsdk/factory-protocol";

/** A place for one run. Give it back with `release` when the run ends. */
export class RunSlot {
  /** Set once it's known which run has this place. */
  runId?: string;
  /** While this place is about to go to a run that could be of any repo. */
  isClaiming = false;

  constructor(
    /** Whether a waiting parent lent this place to one of its child runs. */
    readonly isLent: boolean,
    private readonly giveBack: (slot: RunSlot) => void,
    /** The repo the run's factory came from, as named by `getRepoKey`. */
    public repo?: string,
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
 *
 * Runs whose factory comes from the same repo get at most half of the places, and at least one.
 */
export class RunSlots {
  private readonly taken = new Set<RunSlot>();
  private readonly line: Array<{ repo?: string; onTurn: (slot: RunSlot) => void }> = [];
  private readonly waits = new Map<string, number>();
  private readonly limit: number;
  private readonly repoLimit: number;

  constructor(limit = Infinity) {
    this.limit = Math.max(1, limit);
    this.repoLimit = Math.max(1, Math.floor(this.limit / 2));
  }

  /** Waits for a place. Returns null if `signal` aborts first. */
  async take(signal?: AbortSignal, repo?: string): Promise<RunSlot | null> {
    if (signal?.aborted) return null;
    const turn = Promise.withResolvers<RunSlot | null>();
    const entry = { repo, onTurn: (slot: RunSlot) => turn.resolve(slot) };
    const leave = () => {
      const index = this.line.indexOf(entry);
      if (index !== -1) this.line.splice(index, 1);
      turn.resolve(null);
    };
    signal?.addEventListener("abort", leave, { once: true });
    this.line.push(entry);
    this.serveLine();
    try {
      return await turn.promise;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }

  /** Takes a free place immediately if one is available, without joining the wait line. */
  tryTake(repo?: string): RunSlot | null {
    if (this.busyCount >= this.limit) return null;
    const own = [...this.taken].filter((slot) => !slot.isLent).length;
    if (own >= this.limit) return null;
    if (repo && this.isFull(repo)) return null;
    return this.add(false, repo);
  }

  /** Takes a place that is lent to child runs, if there is one. Only use it for `waitingRunIds`. */
  takeLent(): RunSlot | null {
    return this.waits.size > 0 && this.busyCount < this.limit ? this.add(true) : null;
  }

  /** Finds a run for a place. `find` must pass over runs of the repos it's given. */
  async fill(
    slot: RunSlot,
    find: (fullRepos: string[]) => Promise<RunRecord | null>,
  ): Promise<RunRecord | null> {
    const repos = new Set([...this.taken].flatMap(({ repo }) => repo ?? []));
    const fullRepos = [...repos].filter((repo) => this.isFull(repo, slot.isLent));
    slot.isClaiming = true;
    try {
      const run = await find(fullRepos);
      if (run) {
        slot.runId = run.id;
        slot.repo = run.definitionSource && getRepoKey(run.definitionSource);
      }
      return run;
    } finally {
      slot.isClaiming = false;
      this.serveLine();
    }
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

  private isBusy({ runId }: RunSlot): boolean {
    return !runId || !this.waits.has(runId);
  }

  private get busyCount(): number {
    let count = 0;
    const byRepo = new Map<string, number>();
    for (const slot of this.taken) {
      if (!this.isBusy(slot)) continue;
      if (slot.repo) byRepo.set(slot.repo, (byRepo.get(slot.repo) ?? 0) + 1);
      else count += 1;
    }
    // A repo has more than its share while a parent goes on before its children end. That mustn't
    // take the places of others.
    for (const busy of byRepo.values()) count += Math.min(busy, this.repoLimit);
    return count;
  }

  private isFull(repo: string, isLent = false): boolean {
    const held = [...this.taken].filter((slot) => slot.repo === repo || slot.isClaiming);
    const busy = held.filter((slot) => this.isBusy(slot)).length;
    if (busy >= this.repoLimit) return true;
    return !isLent && held.filter((slot) => !slot.isLent).length >= this.repoLimit;
  }

  private add(isLent: boolean, repo?: string): RunSlot {
    const giveBack = (released: RunSlot) => {
      if (this.taken.delete(released)) this.serveLine();
    };
    const slot = new RunSlot(isLent, giveBack, repo);
    this.taken.add(slot);
    return slot;
  }

  private serveLine(): void {
    while (this.busyCount < this.limit) {
      const own = [...this.taken].filter((slot) => !slot.isLent).length;
      if (own >= this.limit) return;
      const index = this.line.findIndex(({ repo }) => !repo || !this.isFull(repo));
      if (index === -1) return;
      const [next] = this.line.splice(index, 1);
      next!.onTurn(this.add(false, next!.repo));
    }
  }
}
