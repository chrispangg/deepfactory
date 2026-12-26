import type {
  BenchmarkRunWithMatrix,
  BenchmarksResponse,
  BlueprintGraphPayload,
  CreateWorkspaceRequest,
  EnrichedGate,
  EventRecord,
  FactoryEditPrRequest,
  FactoryEditPrResponse,
  FactoryEditValidationResponse,
  FactoryFilesResponse,
  FactoryResponse,
  GateRecord,
  HealthProbeResponse,
  MissingScoreRecord,
  RepoFactoryCheck,
  RepoSecretMutationResponse,
  RepoSecretsListResponse,
  RunDetailResponse,
  RunDiffResponse,
  RunFactoryResponse,
  RunFilesResponse,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  ScoreRecord,
  ScoresResponse,
  SpendAnalyticsResponse,
  TaskBudget,
  TaskDetailResponse,
  TaskListItem,
  TaskRecord,
  UpdateWorkspaceRequest,
  WebhookDeliveriesResponse,
  WorkspaceDetailResponse,
  WorkspaceMessageRecord,
  WorkspaceRecord,
  WorkspaceSummaryItem,
} from "@/types/api";

export interface AuthMeResponse {
  authenticated: boolean;
  user: string | null;
  role: "admin" | "operator" | "viewer" | null;
  authEnabled: boolean;
  /** Other machines can use the server without signing in, and nobody chose that. */
  signInNotSetUp?: boolean;
}

export class ApiError extends Error {
  readonly status?: number;
  readonly unavailable: boolean;

  constructor(message: string, options?: { status?: number; unavailable?: boolean }) {
    super(message);
    this.name = "ApiError";
    this.status = options?.status;
    this.unavailable = Boolean(options?.unavailable);
  }
}

export function isApiUnavailableError(err: unknown): boolean {
  return err instanceof ApiError && err.unavailable;
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function isHtmlPayload(contentType: string, text: string): boolean {
  const lowerType = contentType.toLowerCase();
  if (lowerType.includes("text/html") || lowerType.includes("application/xhtml")) {
    return true;
  }
  const trimmed = text.trimStart();
  return trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<!doctype") || trimmed.startsWith("<html");
}

function extractErrorMessage(parsed: unknown, fallbackStatus: number): string {
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "error" in parsed &&
    typeof (parsed as { error?: unknown }).error === "string"
  ) {
    return (parsed as { error: string }).error;
  }
  return `Request failed (${fallbackStatus})`;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: "same-origin",
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new ApiError("Can't reach the server.", { unavailable: true });
  }

  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  const html = isHtmlPayload(contentType, text);
  const parsed = html ? { ok: false as const } : tryParseJson(text);

  if (!res.ok) {
    const unavailable =
      !parsed.ok && (res.status === 404 || res.status === 405 || res.status === 502 || res.status === 503 || res.status === 504);
    const errMsg = parsed.ok
      ? extractErrorMessage(parsed.value, res.status)
      : `Request failed (${res.status})`;
    throw new ApiError(errMsg, { status: res.status, unavailable });
  }

  if (html || !parsed.ok) {
    throw new ApiError("Control Plane API returned a non-JSON response.", {
      status: res.status,
      unavailable: true,
    });
  }

  return parsed.value as T;
}

async function postFactoryEditPr(
  path: string,
  body: FactoryEditPrRequest,
): Promise<FactoryEditPrResponse> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Can't reach the server.", { unavailable: true });
  }

  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  const html = isHtmlPayload(contentType, text);
  const parsed = html ? { ok: false as const } : tryParseJson(text);

  if (
    parsed.ok &&
    typeof parsed.value === "object" &&
    parsed.value !== null &&
    "ok" in parsed.value &&
    typeof (parsed.value as { ok?: unknown }).ok === "boolean"
  ) {
    return parsed.value as FactoryEditPrResponse;
  }

  const errMsg = parsed.ok
    ? extractErrorMessage(parsed.value, res.status)
    : `Request failed (${res.status})`;
  throw new ApiError(errMsg, {
    status: res.status,
    unavailable: html || !parsed.ok,
  });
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
  getHealth: () => requestJson<HealthProbeResponse>("/api/health"),
  getFactory: () => requestJson<FactoryResponse>("/api/factory"),
  listTasks: () =>
    requestJson<{ tasks: TaskListItem[]; blueprints?: Record<string, BlueprintGraphPayload> }>(
      "/api/tasks",
    ),
  getTaskDetail: (taskId: string) =>
    requestJson<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(taskId)}`),
  getTaskFactory: (taskId: string) =>
    requestJson<RunFactoryResponse>(`/api/tasks/${encodeURIComponent(taskId)}/factory`),
  validateTaskFactory: (
    taskId: string,
    body: { edits: Record<string, string>; baseFiles?: Array<{ path: string; content: string }> },
    signal?: AbortSignal,
  ) =>
    requestJson<FactoryEditValidationResponse>(
      `/api/tasks/${encodeURIComponent(taskId)}/factory/validate`,
      { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    ),
  openTaskFactoryPr: (taskId: string, body: FactoryEditPrRequest) =>
    postFactoryEditPr(`/api/tasks/${encodeURIComponent(taskId)}/factory/pr`, body),
  createTask: (body: { prompt: string; startStage?: string }) =>
    requestJson<{ task: TaskRecord; openGate?: GateRecord; scores?: ScoreRecord[] }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Returns as soon as the task exists, unlike `createTask`, which waits for it to stop. */
  startTask: (body: {
    prompt: string;
    repo?: RunRepoSpec;
    factory?: "repo" | "server";
    triggerSource?: string;
  }) =>
    requestJson<{ task: TaskRecord }>("/api/tasks?sync=false", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Stops every run of the task, with their child runs. */
  cancelTask: (taskId: string) =>
    requestJson<{ task: TaskRecord }>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
    }),
  /** Goes on where the task failed or was stopped, without repeating the stages before that. */
  retryTask: (taskId: string, budget?: TaskBudget) =>
    requestJson<{ task: TaskRecord }>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, {
      method: "POST",
      body: JSON.stringify(budget ? { budget } : {}),
    }),
  listOpenGates: () => requestJson<{ gates: EnrichedGate[] }>("/api/gates"),
  /** Comes back once the answer is saved. Without `sync=false` it waits until the task needs someone again. */
  respondToGate: (
    gateId: string,
    body: { answer: string; note?: string; answeredBy?: string },
  ) =>
    requestJson<{ gate: GateRecord }>(`/api/gates/${encodeURIComponent(gateId)}/respond?sync=false`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listScores: () => requestJson<ScoresResponse>("/api/scores"),

  /** Whether the repo has a factory that can run here. Starts nothing. */
  checkRepoFactory: (repo: RunRepoSpec, signal: AbortSignal) =>
    requestJson<RepoFactoryCheck>("/api/v1/repo-factory/check", {
      method: "POST",
      body: JSON.stringify({ repo }),
      signal,
    }),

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
    factory?: "repo" | "server";
    triggerSource?: string;
  }) =>
    requestJson<{ run: RunRecord; message: RunMessageRecord }>("/api/v1/runs", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getRunDetail: (runId: string) =>
    requestJson<RunDetailResponse>(`/api/v1/runs/${encodeURIComponent(runId)}`),
  getRunFactory: (runId: string) =>
    requestJson<RunFactoryResponse>(`/api/v1/runs/${encodeURIComponent(runId)}/factory`),
  validateRunFactory: (
    runId: string,
    body: { edits: Record<string, string>; baseFiles?: Array<{ path: string; content: string }> },
    signal?: AbortSignal,
  ) =>
    requestJson<FactoryEditValidationResponse>(
      `/api/v1/runs/${encodeURIComponent(runId)}/factory/validate`,
      { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    ),
  openRunFactoryPr: (runId: string, body: FactoryEditPrRequest) =>
    postFactoryEditPr(`/api/v1/runs/${encodeURIComponent(runId)}/factory/pr`, body),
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
    requestJson<{ scores: ScoreRecord[]; missingScores: MissingScoreRecord[] }>(`/api/v1/runs/${encodeURIComponent(runId)}/score`, {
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
  listWebhookDeliveries: (limit = 50) =>
    requestJson<WebhookDeliveriesResponse>(`/api/v1/webhooks/deliveries?limit=${limit}`),

  // Repository secrets (/api/v1/repo-secrets, admin-only)
  listRepoSecrets: () => requestJson<RepoSecretsListResponse>("/api/v1/repo-secrets"),
  setRepoSecret: (body: {
    codeForge?: string;
    repo: string;
    secretName: string;
    value: string;
  }) =>
    requestJson<RepoSecretMutationResponse>("/api/v1/repo-secrets", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  removeRepoSecret: (body: { codeForge?: string; repo: string; secretName: string }) =>
    requestJson<RepoSecretMutationResponse>("/api/v1/repo-secrets", {
      method: "DELETE",
      body: JSON.stringify(body),
    }),

  // Foreman Coordinator Workspaces (/api/v1/workspaces)
  listWorkspaces: (params?: { status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ workspaces: WorkspaceSummaryItem[] }>(
      `/api/v1/workspaces${query ? `?${query}` : ""}`,
    );
  },
  createWorkspace: (body: CreateWorkspaceRequest) =>
    requestJson<{ workspace: WorkspaceRecord }>("/api/v1/workspaces", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getWorkspace: (workspaceId: string, params?: { messagesLimit?: number; afterSeq?: number }) => {
    const qs = new URLSearchParams();
    if (params?.messagesLimit) qs.set("messagesLimit", String(params.messagesLimit));
    if (params?.afterSeq !== undefined) qs.set("afterSeq", String(params.afterSeq));
    const query = qs.toString();
    return requestJson<WorkspaceDetailResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}${query ? `?${query}` : ""}`,
    );
  },
  updateWorkspace: (workspaceId: string, body: UpdateWorkspaceRequest) =>
    requestJson<{ workspace: WorkspaceRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  sendWorkspaceMessage: (workspaceId: string, body: { content: string; author?: string }) =>
    requestJson<{ message: WorkspaceMessageRecord; event: Record<string, unknown> }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  attachToWorkspace: (workspaceId: string, body: { runId?: string; taskId?: string }) =>
    requestJson<{ workspace: WorkspaceRecord; run?: RunRecord; task?: TaskRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/attach`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
};
