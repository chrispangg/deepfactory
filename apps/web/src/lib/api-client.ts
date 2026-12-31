import type {
  BenchmarkRunWithMatrix,
  BenchmarksResponse,
  BlueprintGraphPayload,
  CreateProjectTaskRequest,
  CreateWorkspaceRequest,
  EnrichedGate,
  EventRecord,
  EffectiveFactoryResponse,
  FactoryEditPrRequest,
  FactoryEditPrResponse,
  FactoryEditValidationResponse,
  FactoryFilesResponse,
  FactoryResponse,
  GateRecord,
  HealthProbeResponse,
  InvitationScope,
  MissingScoreRecord,
  OnboardingStatus,
  OrganizationDetailResponse,
  OrganizationFactoryMutationResponse,
  OrganizationFactoryPayload,
  OrganizationMemberRecord,
  OrganizationRecord,
  TeamDetailResponse,
  TeamFactoryMutationResponse,
  TeamFactoryPayload,
  TeamMemberRecord,
  TeamRecord,
  WorkspaceMemberRecord,
  WorkspaceRole,
  WorkspaceUserContextRecord,
  WorkspaceInviteCandidate,
  OnboardingUpdateRequest,
  ProjectDocumentContentResponse,
  ProjectDocumentRecord,
  ProjectDocumentRevisionRecord,
  ProjectTaskRecord,
  PromoteWorkspaceFactoryPrRequest,
  PromoteWorkspaceFactoryPrResponse,
  ProviderDefaultsRequest,
  ProviderDefaultsResponse,
  ProviderModelsResponse,
  ProviderMutationResponse,
  ProviderRemoveResponse,
  ProvidersListResponse,
  ProviderTestResponse,
  RepoFactoryCheck,
  RepoSecretMutationResponse,
  RepoSecretsListResponse,
  RollbackProjectDocumentRequest,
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
  UpdateProjectTaskRequest,
  UpdateWorkspaceRequest,
  UpsertProjectDocumentRequest,
  UserQuestionAnswer,
  UserQuestionRecord,
  WebhookDeliveriesResponse,
  WorkspaceDetailResponse,
  WorkspaceMessageRecord,
  WorkspaceRecord,
  WorkspaceSummaryItem,
} from "@/types/api";

export interface AuthProviders {
  emailPassword: boolean;
  google: boolean;
  github: boolean;
}

export interface AuthMeResponse {
  authenticated: boolean;
  /** Display identity (email) kept for older UI code; use name/email/userId for new code. */
  user: string | null;
  userId?: string | null;
  name?: string | null;
  email?: string | null;
  role: "admin" | "member" | "operator" | "viewer" | null;
  method?: string | null;
  authEnabled: boolean;
  /** True on a fresh install until the first instance admin signs up. */
  bootstrapRequired?: boolean;
  providers?: AuthProviders;
  /** Other machines can use the server without signing in, and nobody chose that. */
  signInNotSetUp?: boolean;
  isAdmin?: boolean;
  organizations?: OrganizationMemberRecord[];
  teams?: TeamMemberRecord[];
  workspaces?: WorkspaceMemberRecord[];
}

export interface AccountProfile {
  id: string;
  name: string;
  email: string;
  role: "admin" | "member";
  disabled?: boolean;
  emailVerified?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AccountApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  expiresAt?: string;
}

export interface AccountSession {
  id: string;
  createdAt: string;
  expiresAt: string;
  ipAddress?: string;
  userAgent?: string;
  current: boolean;
}

export interface AdminUserRecord {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
  role: "admin" | "member" | "viewer" | "operator";
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminInvitationRecord {
  id: string;
  email: string;
  role: string;
  scope?: InvitationScope;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  invitedBy?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  revokedAt?: string;
  createdAt: string;
  status: "pending" | "accepted" | "revoked" | "expired";
  token?: string;
  inviteUrl?: string;
}

export class ApiError extends Error {
  readonly status?: number;
  readonly unavailable: boolean;
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      status?: number;
      unavailable?: boolean;
      code?: string;
      data?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = options?.status;
    this.unavailable = Boolean(options?.unavailable);
    this.code = options?.code;
    this.data = options?.data;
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
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as { error?: unknown; message?: unknown };
    if (typeof record.error === "string") return record.error;
    if (typeof record.message === "string") return record.message;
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
    const data =
      parsed.ok && typeof parsed.value === "object" && parsed.value !== null
        ? (parsed.value as Record<string, unknown>)
        : undefined;
    const code = typeof data?.code === "string" ? data.code : undefined;
    throw new ApiError(errMsg, { status: res.status, unavailable, code, data });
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
  signUpEmail: (body: { name: string; email: string; password: string }) =>
    requestJson<{ user: { id: string; email: string; role?: string } }>("/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  signInEmail: (body: { email: string; password: string }) =>
    requestJson<{ user: { id: string; email: string; role?: string } }>("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  signInSocial: (provider: "google" | "github", callbackURL = "/") =>
    requestJson<{ url: string; redirect: boolean }>("/api/auth/sign-in/social", {
      method: "POST",
      body: JSON.stringify({ provider, callbackURL, disableRedirect: true }),
    }),
  claimInvite: (token: string) =>
    requestJson<{
      valid: boolean;
      email?: string;
      role?: string;
      scope?: InvitationScope;
      organizationId?: string;
      teamId?: string;
      workspaceId?: string;
      reason?: string;
    }>(`/api/auth/invite?token=${encodeURIComponent(token)}`),
  changePassword: (body: { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean }) =>
    requestJson<{ user: unknown }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  logout: () =>
    requestJson<{ success?: boolean; ok?: boolean }>("/api/auth/sign-out", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getAccount: () =>
    requestJson<{ user: AccountProfile; providers?: AuthProviders }>("/api/v1/account"),
  listApiKeys: () =>
    requestJson<{ apiKeys: AccountApiKey[] }>("/api/v1/account/api-keys"),
  createApiKey: (name: string) =>
    requestJson<{ key: string; token: string; apiKey: AccountApiKey & { key?: string } }>(
      "/api/v1/account/api-keys",
      { method: "POST", body: JSON.stringify({ name }) },
    ),
  revokeApiKey: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/account/api-keys/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listSessions: () =>
    requestJson<{ sessions: AccountSession[] }>("/api/v1/account/sessions"),
  revokeSession: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/account/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listUsers: () =>
    requestJson<{ users: AdminUserRecord[] }>("/api/v1/users"),
  updateUser: (id: string, patch: { role?: "admin" | "member"; disabled?: boolean; name?: string }) =>
    requestJson<{ user: AdminUserRecord }>(`/api/v1/users/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteUser: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/users/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listInvitations: () =>
    requestJson<{ invitations: AdminInvitationRecord[] }>("/api/v1/invitations"),
  createInvitation: (body: {
    email: string;
    role?: string;
    scope?: InvitationScope;
    organizationId?: string;
    teamId?: string;
    workspaceId?: string;
    expiresInHours?: number;
  }) =>
    requestJson<{ invitation: AdminInvitationRecord; token: string; inviteUrl: string }>(
      "/api/v1/invitations",
      { method: "POST", body: JSON.stringify(body) },
    ),
  acceptInvitation: (token: string) =>
    requestJson<{
      ok: boolean;
      invitation: { id: string; scope: InvitationScope; role: string };
    }>("/api/v1/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  regenerateInvitation: (id: string, expiresInHours?: number) =>
    requestJson<{ invitation: AdminInvitationRecord; token: string; inviteUrl: string }>(
      `/api/v1/invitations/${encodeURIComponent(id)}/regenerate`,
      {
        method: "POST",
        body: JSON.stringify(expiresInHours === undefined ? {} : { expiresInHours }),
      },
    ),
  revokeInvitation: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/invitations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  // Organizations, teams, workspaces, members & private context
  listOrganizations: () =>
    requestJson<{ organizations: OrganizationRecord[] }>("/api/v1/organizations"),
  createOrganization: (body: { name: string; slug?: string }) =>
    requestJson<{ organization: OrganizationRecord }>("/api/v1/organizations", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getOrganization: (id: string) =>
    requestJson<OrganizationDetailResponse>(`/api/v1/organizations/${encodeURIComponent(id)}`),
  getOrganizationFactory: (id: string) =>
    requestJson<OrganizationFactoryPayload>(
      `/api/v1/organizations/${encodeURIComponent(id)}/factory`,
    ),
  updateOrganizationFactory: (
    id: string,
    body: {
      files?: Record<string, string> | null;
      allowTeamFactoryOverride?: boolean;
      validateOnly?: boolean;
    },
  ) =>
    requestJson<OrganizationFactoryMutationResponse>(
      `/api/v1/organizations/${encodeURIComponent(id)}/factory`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  getOrganizationEffectiveFactory: (id: string) =>
    requestJson<EffectiveFactoryResponse>(
      `/api/v1/organizations/${encodeURIComponent(id)}/effective-factory`,
    ),
  updateOrganization: (id: string, body: { name?: string; slug?: string }) =>
    requestJson<{ organization: OrganizationRecord }>(
      `/api/v1/organizations/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  deleteOrganization: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/organizations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  addOrganizationMember: (orgId: string, body: { email?: string; userId?: string; role?: string }) =>
    requestJson<{ member: OrganizationMemberRecord }>(
      `/api/v1/organizations/${encodeURIComponent(orgId)}/members`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateOrganizationMember: (orgId: string, userId: string, role: string) =>
    requestJson<{ member: OrganizationMemberRecord }>(
      `/api/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  removeOrganizationMember: (orgId: string, userId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  listTeams: () => requestJson<{ teams: TeamRecord[] }>("/api/v1/teams"),
  createTeam: (orgId: string, name: string) =>
    requestJson<{ team: TeamRecord }>(
      `/api/v1/organizations/${encodeURIComponent(orgId)}/teams`,
      { method: "POST", body: JSON.stringify({ name }) },
    ),
  getTeam: (id: string) => requestJson<TeamDetailResponse>(`/api/v1/teams/${encodeURIComponent(id)}`),
  getTeamFactory: (id: string) =>
    requestJson<TeamFactoryPayload>(`/api/v1/teams/${encodeURIComponent(id)}/factory`),
  updateTeamFactory: (
    id: string,
    body: { files?: Record<string, string> | null; validateOnly?: boolean },
  ) =>
    requestJson<TeamFactoryMutationResponse>(`/api/v1/teams/${encodeURIComponent(id)}/factory`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getTeamEffectiveFactory: (id: string) =>
    requestJson<EffectiveFactoryResponse>(
      `/api/v1/teams/${encodeURIComponent(id)}/effective-factory`,
    ),
  updateTeam: (id: string, body: { name: string }) =>
    requestJson<{ team: TeamRecord }>(`/api/v1/teams/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteTeam: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/teams/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  addTeamMember: (teamId: string, body: { email?: string; userId?: string; role?: string }) =>
    requestJson<{ member: TeamMemberRecord }>(
      `/api/v1/teams/${encodeURIComponent(teamId)}/members`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateTeamMember: (teamId: string, userId: string, role: string) =>
    requestJson<{ member: TeamMemberRecord }>(
      `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  removeTeamMember: (teamId: string, userId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  getWorkspaceMembers: (workspaceId: string) =>
    requestJson<{ members: WorkspaceMemberRecord[] }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
    ),
  addWorkspaceMember: (
    workspaceId: string,
    body: { email?: string; userId?: string; role?: WorkspaceRole },
  ) =>
    requestJson<{ member: WorkspaceMemberRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateWorkspaceMember: (workspaceId: string, userId: string, role: WorkspaceRole) =>
    requestJson<{ member: WorkspaceMemberRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  removeWorkspaceMember: (workspaceId: string, userId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  getWorkspaceInviteCandidates: (workspaceId: string) =>
    requestJson<{ candidates: WorkspaceInviteCandidate[]; source: string }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invite-candidates`,
    ),
  getWorkspaceContext: (workspaceId: string) =>
    requestJson<{ context: WorkspaceUserContextRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/context`,
    ),
  updateWorkspaceContext: (workspaceId: string, preferences: Record<string, unknown>) =>
    requestJson<{ context: WorkspaceUserContextRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/context`,
      { method: "PATCH", body: JSON.stringify({ preferences }) },
    ),
  deleteWorkspace: (workspaceId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "DELETE",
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
  listOpenQuestions: () => requestJson<{ questions: UserQuestionRecord[] }>("/api/questions"),
  answerQuestion: (
    questionId: string,
    body: { answers: Array<Pick<UserQuestionAnswer, "question" | "selected" | "other">>; answeredBy?: string },
  ) =>
    requestJson<{ question: UserQuestionRecord }>(
      `/api/questions/${encodeURIComponent(questionId)}/answer`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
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

  // Provider credentials (/api/v1/providers, admin-only, write-only secrets)
  listProviders: () => requestJson<ProvidersListResponse>("/api/v1/providers"),
  setProviderKey: (provider: string, value: string) =>
    requestJson<ProviderMutationResponse>(`/api/v1/providers/${encodeURIComponent(provider)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    }),
  setProviderDefaultModel: (provider: string, defaultModel: string | null) =>
    requestJson<ProviderMutationResponse>(`/api/v1/providers/${encodeURIComponent(provider)}`, {
      method: "PATCH",
      body: JSON.stringify({ defaultModel }),
    }),
  removeProviderKey: (provider: string) =>
    requestJson<ProviderRemoveResponse>(`/api/v1/providers/${encodeURIComponent(provider)}`, {
      method: "DELETE",
    }),
  testProvider: (provider: string) =>
    requestJson<ProviderTestResponse>(`/api/v1/providers/${encodeURIComponent(provider)}/test`, {
      method: "POST",
    }),
  getProviderModels: (provider: string, refresh = false) =>
    requestJson<ProviderModelsResponse>(
      `/api/v1/providers/${encodeURIComponent(provider)}/models${refresh ? "?refresh=1" : ""}`,
    ),
  getProviderDefaults: () => requestJson<ProviderDefaultsResponse>("/api/v1/providers/defaults"),
  setProviderDefaults: (body: ProviderDefaultsRequest) =>
    requestJson<ProviderDefaultsResponse>("/api/v1/providers/defaults", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getOnboarding: () => requestJson<OnboardingStatus>("/api/v1/onboarding"),
  putOnboarding: (body: OnboardingUpdateRequest) =>
    requestJson<OnboardingStatus>("/api/v1/onboarding", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  // Factory Manager Workspaces (/api/v1/workspaces)
  listWorkspaces: (params?: {
    status?: string;
    limit?: number;
    kind?: "personal" | "shared";
    organizationId?: string;
    teamId?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.organizationId) qs.set("organizationId", params.organizationId);
    if (params?.teamId) qs.set("teamId", params.teamId);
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
  getWorkspaceEffectiveFactory: (workspaceId: string) =>
    requestJson<EffectiveFactoryResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/effective-factory`,
    ),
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

  // Promote Workspace to factory/ PR (/api/v1/workspaces/:id/promote-factory-pr)
  promoteWorkspaceFactoryPr: async (
    workspaceId: string,
    body: PromoteWorkspaceFactoryPrRequest = {},
  ): Promise<PromoteWorkspaceFactoryPrResponse> => {
    let res: Response;
    try {
      res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/promote-factory-pr`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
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
      return parsed.value as PromoteWorkspaceFactoryPrResponse;
    }
    const errMsg = parsed.ok
      ? extractErrorMessage(parsed.value, res.status)
      : `Request failed (${res.status})`;
    throw new ApiError(errMsg, {
      status: res.status,
      unavailable: html || !parsed.ok,
    });
  },

  // Workspace Project Task Board (/api/v1/workspaces/:id/tasks)
  listProjectTasks: (
    workspaceId: string,
    params?: { status?: string; tag?: string; limit?: number },
  ) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.tag) qs.set("tag", params.tag);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ tasks: ProjectTaskRecord[] }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks${query ? `?${query}` : ""}`,
    );
  },
  createProjectTask: (workspaceId: string, body: CreateProjectTaskRequest) =>
    requestJson<{ task: ProjectTaskRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  updateProjectTask: (
    workspaceId: string,
    taskIdOrKey: string,
    body: UpdateProjectTaskRequest,
  ) =>
    requestJson<{ task: ProjectTaskRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskIdOrKey)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  deleteProjectTask: (
    workspaceId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ) => {
    const qs =
      expectedVersion !== undefined
        ? `?expectedVersion=${encodeURIComponent(String(expectedVersion))}`
        : "";
    return requestJson<{ deleted: true; id: string; taskKey: string }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskIdOrKey)}${qs}`,
      { method: "DELETE" },
    );
  },

  // Workspace Library (/api/v1/workspaces/:id/documents)
  listProjectDocuments: (
    workspaceId: string,
    params?: { prefix?: string; limit?: number },
  ) => {
    const qs = new URLSearchParams();
    if (params?.prefix) qs.set("prefix", params.prefix);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ documents: ProjectDocumentRecord[] }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents${query ? `?${query}` : ""}`,
    );
  },
  getProjectDocumentContent: (
    workspaceId: string,
    target: { path?: string; id?: string; version?: number },
  ) => {
    const qs = new URLSearchParams();
    if (target.path !== undefined) qs.set("path", target.path);
    if (target.id !== undefined) qs.set("id", target.id);
    if (target.version !== undefined) qs.set("version", String(target.version));
    return requestJson<ProjectDocumentContentResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/content?${qs.toString()}`,
    );
  },
  upsertProjectDocument: (workspaceId: string, body: UpsertProjectDocumentRequest) =>
    requestJson<{
      document: ProjectDocumentRecord;
      revision: ProjectDocumentRevisionRecord;
      created: boolean;
    }>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteProjectDocument: (
    workspaceId: string,
    target: { id?: string; path?: string; expectedVersion?: number; expectedEtag?: string },
  ) =>
    requestJson<{ deleted: true; document: ProjectDocumentRecord }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents`,
      {
        method: "DELETE",
        body: JSON.stringify(target),
      },
    ),
  listProjectDocumentRevisions: (workspaceId: string, documentId: string, limit = 50) =>
    requestJson<{
      document: ProjectDocumentRecord;
      revisions: ProjectDocumentRevisionRecord[];
    }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(documentId)}/revisions?limit=${limit}`,
    ),
  rollbackProjectDocument: (
    workspaceId: string,
    documentId: string,
    body: RollbackProjectDocumentRequest,
  ) =>
    requestJson<{
      document: ProjectDocumentRecord;
      revision: ProjectDocumentRevisionRecord;
    }>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(documentId)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
};

export function workspaceDocumentRawUrl(
  workspaceId: string,
  path: string,
  version?: number,
): string {
  const qs = new URLSearchParams({ path, raw: "true" });
  if (version !== undefined) qs.set("version", String(version));
  return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/content?${qs.toString()}`;
}
