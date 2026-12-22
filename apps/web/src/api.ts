import type {
  EnrichedGate,
  FactoryResponse,
  GateRecord,
  ScoreRecord,
  ScoresResponse,
  TaskDetailResponse,
  TaskListItem,
  TaskRecord,
} from "./types";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const errMsg =
      typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
        ? data.error
        : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export const api = {
  getFactory: () => requestJson<FactoryResponse>("/api/factory"),
  listTasks: () => requestJson<{ tasks: TaskListItem[] }>("/api/tasks"),
  getTaskDetail: (taskId: string) =>
    requestJson<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(taskId)}`),
  createTask: (body: { prompt: string; startStage?: string }) =>
    requestJson<{ task: TaskRecord; openGate?: GateRecord; scores?: ScoreRecord[] }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listGates: (all = false) =>
    requestJson<{ gates: EnrichedGate[] }>(`/api/gates${all ? "?all=true" : ""}`),
  respondToGate: (
    gateId: string,
    body: { answer: string; note?: string; answeredBy?: string },
  ) =>
    requestJson<{
      gate: GateRecord;
      task: TaskRecord;
      openGate?: GateRecord;
      scores: ScoreRecord[];
    }>(`/api/gates/${encodeURIComponent(gateId)}/respond`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listScores: () => requestJson<ScoresResponse>("/api/scores"),
};
