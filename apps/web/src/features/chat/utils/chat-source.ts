import type { EventRecord, RunDetailResponse, RunRecord, BlueprintRunDetailResponse } from "../../../types/api";

/** How to reach the server, which differs between the browser and the terminal. */
export interface ChatApi {
  getTaskDetail: (blueprintRunId: string) => Promise<BlueprintRunDetailResponse>;
  getRunDetail: (runId: string) => Promise<RunDetailResponse>;
  getRunEvents: (runId: string) => Promise<{ events: EventRecord[] }>;
}

/** Everything the API holds about one request, before it becomes a chat. */
export type ChatSource =
  | {
      kind: "task";
      detail: BlueprintRunDetailResponse;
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

async function loadStep(api: ChatApi, run: RunRecord, cache: StepCache): Promise<RunDetailResponse> {
  const cached = cache.get(run.id);
  if (cached && isSettled(cached.run) && cached.run.updatedAt === run.updatedAt) return cached;
  const step = await api.getRunDetail(run.id);
  cache.set(run.id, step);
  return step;
}

async function loadTask(api: ChatApi, blueprintRunId: string, cache: StepCache): Promise<ChatSource> {
  const detail = await api.getTaskDetail(blueprintRunId);
  const steps = await Promise.all(detail.runs.map((run) => loadStep(api, run, cache)));
  return {
    kind: "task",
    detail,
    steps: new Map(steps.map((step) => [step.run.id, step])),
    loadedAt: Date.now(),
  };
}

/** Loads the chat for a task or a run. A run that is one step of a task loads the whole task. */
export async function loadChat(api: ChatApi, id: string, cache: StepCache): Promise<ChatSource> {
  if (id.startsWith("task")) return loadTask(api, id, cache);
  const detail = await api.getRunDetail(id);
  if (detail.run.blueprintRunId) return loadTask(api, detail.run.blueprintRunId, cache);
  const { events } = await api.getRunEvents(id);
  return { kind: "run", detail, events, loadedAt: Date.now() };
}

export function runsOf(source: ChatSource | null): RunRecord[] {
  if (!source) return [];
  return source.kind === "task" ? source.detail.runs : [source.detail.run];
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
