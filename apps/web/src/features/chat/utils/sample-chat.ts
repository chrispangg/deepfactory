import { getSampleRunDetail, getSampleRunEvents, getSampleTaskDetail } from "@/lib/sample-data";
import type { ChatSource } from "./chat-source";

export function loadSampleChat(id: string): ChatSource | null {
  const run = getSampleRunDetail(id);
  if (run && !run.run.blueprintRunId) return { kind: "run", detail: run, events: getSampleRunEvents(id) };

  const detail = getSampleTaskDetail(run?.run.blueprintRunId ?? id);
  if (!detail) return null;
  const steps = detail.runs.flatMap((step) => getSampleRunDetail(step.id) ?? []);
  return { kind: "task", detail, steps: new Map(steps.map((step) => [step.run.id, step])) };
}
