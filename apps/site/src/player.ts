export type Stage = "plan" | "build" | "check" | "handoff";

/** One time through a stage, taken from the demo's recording. */
export interface Visit {
  stage: Stage;
  /** What the agent did, and how many milliseconds in. */
  does: Array<{ at: number; what: string }>;
  ms: number;
  /** Lines and files the change had grown to by the end of it. */
  lines: number;
  files: number;
  /** Ends by asking for approval. */
  asks: boolean;
  answer?: "approved" | "revise";
}

export interface Run {
  request: string;
  visits: Visit[];
}

export const RUN_NAMES = ["done", "working", "approval", "revised", "added"] as const;
export type RunName = (typeof RUN_NAMES)[number];
export type Runs = Record<RunName, Run>;

/** `travel` is on the way to a stage, `ask` waits for the visitor, and `leave` is out of the door. */
export type Phase = "travel" | "work" | "ask" | "leave" | "done" | "failed";
export type News = Phase | "step" | "off" | "waking" | "on";

/** Seconds between two stages. */
const TRAVEL = 1.15;
const LEAVE = 2;
/** The recorded agent is quick already. A little slower is easier to follow. */
const PACE = 1.25;
/** Seconds before work goes on after a power cut. A real server can take a minute. */
export const WAKING = 2.4;

/**
 * Plays a recorded run and answers the visitor. It knows nothing about drawing, so the page can use
 * it with the 3D scene, with a still picture, or with neither.
 */
export class Player {
  phase: Phase = "travel";
  /** Seconds into the phase. */
  t = 0;
  index = 0;
  isPowered = true;
  /** Seconds until work goes on after the power came back. */
  waking = 0;
  isSecondAttempt = false;
  name: RunName = "approval";
  private step = -1;
  private listeners: Array<(news: News) => void> = [];

  constructor(private readonly runs: Runs) {}

  onChange(listener: (news: News) => void) {
    this.listeners.push(listener);
  }

  private tell(news: News) {
    for (const listener of this.listeners) listener(news);
  }

  private enter(phase: Phase) {
    this.phase = phase;
    this.t = 0;
    this.step = -1;
    this.tell(phase);
  }

  start(name: RunName) {
    this.name = name;
    this.index = 0;
    this.isSecondAttempt = false;
    this.enter("travel");
  }

  get run() {
    return this.runs[this.name];
  }

  /** The stage it's at, or the last one once the work has left. */
  get visit(): Visit {
    return this.run.visits[Math.min(this.index, this.run.visits.length - 1)]!;
  }

  /** The stage before, which is finished. */
  get last(): Visit | undefined {
    return this.run.visits[this.index - 1];
  }

  get isRunning() {
    return this.isPowered && this.waking === 0;
  }

  private get duration() {
    if (this.phase === "travel") return TRAVEL;
    if (this.phase === "leave") return LEAVE;
    if (this.phase === "work") return (this.visit.ms / 1000) * PACE;
    return Number.POSITIVE_INFINITY;
  }

  /** From 0 to 1 through the phase. */
  get progress() {
    return Math.min(1, this.t / this.duration);
  }

  /** The stages whose work is saved, in the order they first finished. */
  get finished(): Stage[] {
    const count = this.phase === "ask" ? this.index + 1 : this.index;
    return [...new Set(this.run.visits.slice(0, count).map(({ stage }) => stage))];
  }

  get isPlanReady() {
    return this.finished.includes("plan") || (this.phase === "work" && this.isRunning && this.progress > 0.6);
  }

  /** Lines in the change so far. A stage that's cut short loses its own. */
  get lines() {
    const saved = this.last?.lines ?? 0;
    if (this.phase !== "work" || !this.isRunning) return saved;
    return Math.round(saved + (this.visit.lines - saved) * Math.min(1, this.progress * 1.6));
  }

  /** What the agent is doing right now, in the recording's words. */
  get doing() {
    return this.visit.does[this.step]?.what ?? "";
  }

  tick(dt: number) {
    if (!this.isPowered) return;
    if (this.waking > 0) {
      this.waking = Math.max(0, this.waking - dt);
      if (this.waking === 0) this.carryOn();
      return;
    }
    this.t += dt;
    if (this.phase === "work") {
      const at = (this.t / PACE) * 1000;
      const step = this.visit.does.findLastIndex((tool) => tool.at <= at);
      if (step !== this.step) {
        this.step = step;
        this.tell("step");
      }
    }
    if (this.t < this.duration) return;
    if (this.phase === "travel") this.enter("work");
    else if (this.phase === "leave") this.enter("done");
    else if (this.phase === "work") {
      this.isSecondAttempt = false;
      if (this.visit.asks) this.enter("ask");
      else this.next();
    }
  }

  private next() {
    this.index += 1;
    this.enter(this.index < this.run.visits.length ? "travel" : "leave");
  }

  get canAnswer() {
    return this.phase === "ask" && this.isRunning;
  }

  approve() {
    if (this.canAnswer) this.next();
  }

  /** The recording has one round of changes, so the second question can only be approved. */
  get canRevise() {
    return this.canAnswer && this.name === "approval";
  }

  revise() {
    if (!this.canRevise) return;
    this.name = "revised";
    this.next();
  }

  cutPower() {
    if (!this.isPowered) return;
    this.isPowered = false;
    this.waking = 0;
    this.tell("off");
  }

  restorePower() {
    if (this.isPowered) return;
    this.isPowered = true;
    this.waking = WAKING;
    this.tell("waking");
  }

  /**
   * What the server does after a restart (`planInterruptedRun` in `packages/core`): finished stages
   * stay finished, an approval keeps waiting, and a stage that was cut short starts again once.
   */
  private carryOn() {
    if (this.phase !== "work") return this.tell("on");
    if (this.isSecondAttempt) return this.enter("failed");
    this.isSecondAttempt = true;
    this.enter("work");
  }

  /** Try again in the app: only the stage that was cut short runs again. */
  retry() {
    if (this.phase !== "failed" || !this.isRunning) return;
    this.isSecondAttempt = false;
    this.enter("work");
  }
}
