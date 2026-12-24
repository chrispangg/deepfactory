import { api } from "@/lib/api-client";
import {
  getSampleRunDetail,
  getSampleRunEvents,
  getSampleTaskDetail,
} from "@/lib/sample-data";
import type { EventRecord, RunDetailResponse, RunRecord, TaskDetailResponse } from "@/types/api";

/** Everything the API holds about one request, before it becomes a chat. */
export type ChatSource =
  | {
      kind: "task";
      detail: TaskDetailResponse;
      /** Each step's messages, scores and sub-agents, by run ID. */
      steps: ReadonlyMap<string, RunDetailResponse>;
      /** Missing for sample data. */
      loadedAt?: number;
    }
  | { kind: "run"; detail: RunDetailResponse; events: EventRecord[]; loadedAt?: number };

/** Finished steps don't change, so reloads reuse them. */
export type StepCache = Map<string, RunDetailResponse>;

function isSettled(run: RunRecord): boolean {
  return run.status === "succeeded" || run.status === "failed" || run.status === "cancelled";
}

async function loadStep(run: RunRecord, cache: StepCache): Promise<RunDetailResponse> {
  const cached = cache.get(run.id);
  if (cached && isSettled(cached.run) && cached.run.updatedAt === run.updatedAt) return cached;
  const step = await api.getRunDetail(run.id);
  cache.set(run.id, step);
  return step;
}

async function loadTask(taskId: string, cache: StepCache): Promise<ChatSource> {
  const detail = await api.getTaskDetail(taskId);
  const steps = await Promise.all(detail.runs.map((run) => loadStep(run, cache)));
  return {
    kind: "task",
    detail,
    steps: new Map(steps.map((step) => [step.run.id, step])),
    loadedAt: Date.now(),
  };
}

/** Loads the chat for a task or a run. A run that is one step of a task loads the whole task. */
export async function loadChat(id: string, cache: StepCache): Promise<ChatSource> {
  if (id.startsWith("task")) return loadTask(id, cache);
  const detail = await api.getRunDetail(id);
  if (detail.run.taskId) return loadTask(detail.run.taskId, cache);
  const { events } = await api.getRunEvents(id);
  return { kind: "run", detail, events, loadedAt: Date.now() };
}

export function loadSampleChat(id: string): ChatSource | null {
  const run = getSampleRunDetail(id);
  if (run && !run.run.taskId) return { kind: "run", detail: run, events: getSampleRunEvents(id) };

  const detail = getSampleTaskDetail(run?.run.taskId ?? id);
  if (!detail) return null;
  const steps = detail.runs.flatMap((step) => getSampleRunDetail(step.id) ?? []);
  return { kind: "task", detail, steps: new Map(steps.map((step) => [step.run.id, step])) };
}

export function eventKey(record: EventRecord): string {
  return `${record.runId ?? ""}:${record.seq}:${record.event.kind}`;
}

/** Adds events the stream delivered after the last load. */
export function withLiveEvents(source: ChatSource, live: EventRecord[]): ChatSource {
  const loaded = source.kind === "task" ? source.detail.events : source.events;
  const known = new Set(loaded.map(eventKey));
  const added = live.filter((record) => !known.has(eventKey(record)));
  if (added.length === 0) return source;
  const events = [...loaded, ...added];
  return source.kind === "task"
    ? { ...source, detail: { ...source.detail, events } }
    : { ...source, events };
}
