import type {
  BenchmarkRunWithMatrix,
  BenchmarksResponse,
  EnrichedGate,
  EventRecord,
  FactoryFileSaveResponse,
  FactoryFilesResponse,
  FactoryResponse,
  GateRecord,
  HealthResponse,
  RunDetailResponse,
  RunDiffResponse,
  RunFilesResponse,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  ScoreRecord,
  ScoresResponse,
  SpendAnalyticsResponse,
  TaskDetailResponse,
  TaskListItem,
  TaskRecord,
  WebhookDeliveriesResponse,
} from "@/types/api";

export interface AuthMeResponse {
  authenticated: boolean;
  user: string | null;
  role: "admin" | "operator" | "viewer" | null;
  authEnabled: boolean;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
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
  getAuthMe: () => requestJson<AuthMeResponse>("/api/auth/me"),
  login: (apiKey: string) =>
    requestJson<AuthMeResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    }),
  logout: () =>
    requestJson<{ ok: boolean; authenticated: boolean }>("/api/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getHealth: () => requestJson<HealthResponse>("/api/health"),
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

  // Cloud Agent Runs (/api/v1/runs)
  listRuns: (params?: { status?: string; standalone?: boolean; harness?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.standalone === true) qs.set("standalone", "true");
    if (params?.harness) qs.set("harness", params.harness);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ runs: RunRecord[] }>(`/api/v1/runs${query ? `?${query}` : ""}`);
  },
  createRun: (body: {
    prompt: string;
    title?: string;
    worker?: string;
    harness?: string;
    model?: string;
    runner?: string;
    repo?: RunRepoSpec;
    triggerSource?: string;
  }) =>
    requestJson<{ run: RunRecord; message: RunMessageRecord }>("/api/v1/runs", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getRunDetail: (runId: string) =>
    requestJson<RunDetailResponse>(`/api/v1/runs/${encodeURIComponent(runId)}`),
  getRunEvents: (runId: string, afterSeq?: number) => {
    const qs = afterSeq !== undefined ? `?afterSeq=${afterSeq}` : "";
    return requestJson<{ events: EventRecord[] }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/events${qs}`,
    );
  },
  getRunDiff: (runId: string) =>
    requestJson<RunDiffResponse>(`/api/v1/runs/${encodeURIComponent(runId)}/diff`),
  sendRunFollowUp: (runId: string, body: { content: string; author?: string }) =>
    requestJson<{ run: RunRecord; message: RunMessageRecord }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/followups`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  cancelRun: (runId: string) =>
    requestJson<{ run: RunRecord }>(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
    }),
  interruptRun: (runId: string) =>
    requestJson<{ run: RunRecord }>(`/api/v1/runs/${encodeURIComponent(runId)}/interrupt`, {
      method: "POST",
    }),
  scoreRun: (runId: string, scorerSlug?: string) =>
    requestJson<{ scores: ScoreRecord[] }>(`/api/v1/runs/${encodeURIComponent(runId)}/score`, {
      method: "POST",
      body: JSON.stringify(scorerSlug ? { scorerSlug } : {}),
    }),
  spawnChildRun: (
    parentRunId: string,
    body: { prompt: string; worker?: string; harness?: string; title?: string },
  ) =>
    requestJson<{ run: RunRecord; mailbox: RunMailboxMessage }>(
      `/api/v1/runs/${encodeURIComponent(parentRunId)}/children`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  postMailboxMessage: (
    fromRunId: string,
    body: { toRunId: string; body: string; kind?: RunMailboxMessage["kind"] },
  ) =>
    requestJson<{ message: RunMailboxMessage }>(
      `/api/v1/runs/${encodeURIComponent(fromRunId)}/mailbox`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  // Benchmarks (/api/v1/benchmarks)
  listBenchmarks: () => requestJson<BenchmarksResponse>("/api/v1/benchmarks"),
  runBenchmarkSuite: (suiteSlug: string) =>
    requestJson<BenchmarkRunWithMatrix>(
      `/api/v1/benchmarks/${encodeURIComponent(suiteSlug)}/run`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  // Tier 3 Platform APIs
  getSpendAnalytics: () => requestJson<SpendAnalyticsResponse>("/api/v1/analytics/spend"),
  getRunFiles: (runId: string) =>
    requestJson<RunFilesResponse>(`/api/v1/runs/${encodeURIComponent(runId)}/files`),
  listFactoryFiles: () => requestJson<FactoryFilesResponse>("/api/v1/factory/files"),
  saveFactoryFile: async (body: {
    path: string;
    content: string;
    validateOnly?: boolean;
  }): Promise<FactoryFileSaveResponse> => {
    const res = await fetch("/api/v1/factory/files", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (res.ok || (res.status === 400 && Array.isArray(data.diagnostics))) {
      return data as unknown as FactoryFileSaveResponse;
    }
    const errMsg =
      typeof data.error === "string" ? data.error : `Request failed (${res.status})`;
    throw new Error(errMsg);
  },
  listWebhookDeliveries: (limit = 50) =>
    requestJson<WebhookDeliveriesResponse>(`/api/v1/webhooks/deliveries?limit=${limit}`),
};
