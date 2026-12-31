import type { Recording, Tape } from "../../demo/recording";
import { RUN_NAMES, type Run, type Runs, type Stage, type Visit } from "./src/player";

/** Boils a recorded task down to what the scene shows: each stage, how long it took and what it did. */
function runOf({ prompt, frames }: Tape): Run {
  const last = frames.at(-1)!;
  const visits: Array<Visit & { startedAt: number }> = [];
  for (const { event, ts, stageName, runId } of last.detail.events) {
    const at = Date.parse(ts);
    if (event.kind === "user_message") {
      // The Factory Foreman's own run has no Blueprint stage; stage events drive the scene.
      if (!stageName) continue;
      visits.push({ stage: stageName as Stage, startedAt: at, does: [], ms: 0, lines: 0, files: 0, asks: false });
    }
    const visit = visits.at(-1);
    if (!visit) continue;
    if (event.kind === "tool_use") {
      const input = event.input as { path?: string; command?: string };
      visit.does.push({ at: at - visit.startedAt, what: `${event.name} ${input.path ?? input.command}` });
    } else if (event.kind === "run_completed") {
      const stats = last.diffs[runId ?? ""]?.stats;
      visit.ms = at - visit.startedAt;
      visit.lines = stats?.insertions ?? 0;
      visit.files = stats?.filesChanged ?? 0;
    } else if (event.kind === "gate_opened") {
      visit.asks = true;
    } else if (event.kind === "gate_answered") {
      visit.answer = event.answer as Visit["answer"];
    }
  }
  return { request: prompt, visits: visits.map(({ startedAt, ...visit }) => visit) };
}

export const runsOf = ({ tapes }: Recording) =>
  Object.fromEntries(RUN_NAMES.map((name) => [name, runOf(tapes[name])])) as Runs;
