import type {
  BenchmarkRunWithMatrix,
  BenchmarksResponse,
  BlueprintGraphPayload,
  CreateTaskRequest,
  CreateTaskResponse,
  CreateFactoryRequest,
  RunKind,
  RunSummary,
  TaskStartRequest,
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
  OnboardingStatus,
  OnboardingUpdateRequest,
  LibraryDocumentContentResponse,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  TaskRecord,
  PromoteFactoryPrRequest,
  PromoteFactoryPrResponse,
  ProviderDefaultsRequest,
  ProviderDefaultsResponse,
  ProviderModelsResponse,
  ProviderMutationResponse,
  ProviderRemoveResponse,
  ProvidersListResponse,
  ProviderTestResponse,
  BudgetSettingsResponse,
  BudgetSettingsUpdateRequest,
  RepoFactoryCheck,
  RepoSecretMutationResponse,
  RepoSecretsListResponse,
  RollbackLibraryDocumentRequest,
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
  BlueprintRunDetailResponse,
  BlueprintRunListItem,
  BlueprintRunRecord,
  UpdateTaskRequest,
  UpdateFactoryRequest,
  UpsertLibraryDocumentRequest,
  UserQuestionAnswer,
  UserQuestionRecord,
  WebhookDeliveriesResponse,
  FactoryDetailResponse,
  FactoryMessageRecord,
  OrganizationFactoryMutationResponse,
  OrganizationFactoryPayload,
  TeamFactoryMutationResponse,
  TeamFactoryPayload,
  EffectiveFactoryResponse,
  FactoryRecord,
  FactorySummaryItem,
  FactoryUserContextRecord,
  FactoryMemberRecord,
  FactoryInviteCandidate,
  FactoryRole,
  OrganizationDetailResponse,
  OrganizationMemberRecord,
  OrganizationRecord,
  TeamDetailResponse,
  TeamMemberRecord,
  TeamRecord,
  InvitationScope,
  NotificationCreateRequest,
  NotificationDeliveryActionResponse,
  NotificationDeliveryListResponse,
  NotificationMutationResponse,
  NotificationSubscriptionListResponse,
  NotificationUpdateRequest,
  AuditEventListResponse,
  AuditQuery,
  CreateFactoryScheduleRequest,
  UpdateFactoryScheduleRequest,
  FactoryScheduleRecord,
  FactoryScheduleRunResponse,
} from "@/types/api";

export type AuthRole =
  | "admin"
  | "member"
  | "operator"
  | "viewer"
  | "owner"
  | "manager"
  | "approver";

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
  role: AuthRole | null;
  method?: string | null;
  authEnabled: boolean;
  /** Present for factory-scoped keys and sessions; undefined means all factories. */
  factories?: string[];
  /** True on a fresh install until the first instance admin signs up. */
  bootstrapRequired?: boolean;
  providers?: AuthProviders;
  /** Other machines can use the server without signing in, and nobody chose that. */
  signInNotSetUp?: boolean;
  isAdmin?: boolean;
  factoryRoles?: Record<string, string>;
  organizationRoles?: Record<string, string>;
  teamRoles?: Record<string, string>;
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
  targetType?: "organization" | "team" | "factory";
  targetId?: string;
  organizationId?: string;
  teamId?: string;
  factoryId?: string;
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
      targetType?: "organization" | "team" | "factory";
      targetId?: string;
      organizationId?: string;
      teamId?: string;
      factoryId?: string;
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
  createInvitation: (body: { email: string; role?: string; expiresInHours?: number }) =>
    requestJson<{ invitation: AdminInvitationRecord; token: string; inviteUrl: string }>(
      "/api/v1/invitations",
      { method: "POST", body: JSON.stringify(body) },
    ),
  acceptInvitation: (token: string) =>
    requestJson<{
      accepted: boolean;
      invitation: AdminInvitationRecord;
      targetType: "organization" | "team" | "factory";
      targetId: string;
      role: string;
    }>("/api/v1/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  listScopedInvitations: () =>
    requestJson<{ invitations: AdminInvitationRecord[] }>("/api/v1/scoped-invitations"),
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
      defaultFactoryDefinition?: Record<string, string> | null;
      allowTeamDefinitionOverride?: boolean;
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
    requestJson<{ organization: OrganizationRecord }>(`/api/v1/organizations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteOrganization: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/organizations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listOrganizationMembers: (orgId: string) =>
    requestJson<{ members: OrganizationMemberRecord[] }>(
      `/api/v1/organizations/${encodeURIComponent(orgId)}/members`,
    ),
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
    body: {
      files?: Record<string, string> | null;
      factoryDefinitionOverride?: Record<string, string> | null;
      validateOnly?: boolean;
    },
  ) =>
    requestJson<TeamFactoryMutationResponse>(`/api/v1/teams/${encodeURIComponent(id)}/factory`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteTeamFactory: (id: string) =>
    requestJson<TeamFactoryMutationResponse>(`/api/v1/teams/${encodeURIComponent(id)}/factory`, {
      method: "DELETE",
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
    requestJson<{ ok: boolean }>(`/api/v1/teams/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listTeamMembers: (teamId: string) =>
    requestJson<{ members: TeamMemberRecord[] }>(`/api/v1/teams/${encodeURIComponent(teamId)}/members`),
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
  getFactoryMembers: (factoryId: string) =>
    requestJson<{ members: FactoryMemberRecord[] }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/members`,
    ),
  addFactoryMember: (
    factoryId: string,
    body: { email?: string; userId?: string; role?: FactoryRole },
  ) =>
    requestJson<{ member: FactoryMemberRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/members`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateFactoryMember: (factoryId: string, userId: string, role: FactoryRole) =>
    requestJson<{ member: FactoryMemberRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  removeFactoryMember: (factoryId: string, userId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  getFactoryInviteCandidates: (factoryId: string) =>
    requestJson<{ candidates: FactoryInviteCandidate[]; source: string }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/invite-candidates`,
    ),
  getFactoryContext: (factoryId: string) =>
    requestJson<{ context: FactoryUserContextRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/context`,
    ),
  updateFactoryContext: (
    factoryId: string,
    patch: { preferences?: Record<string, unknown>; sessionSummary?: string | null },
  ) =>
    requestJson<{ context: FactoryUserContextRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/context`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  listTargetInvitations: (scope: "organization" | "team" | "factory", targetId: string) =>
    requestJson<{ invitations: AdminInvitationRecord[] }>(
      scope === "organization"
        ? `/api/v1/organizations/${encodeURIComponent(targetId)}/invitations`
        : scope === "team"
          ? `/api/v1/teams/${encodeURIComponent(targetId)}/invitations`
          : `/api/v1/factories/${encodeURIComponent(targetId)}/invitations`,
    ),
  createTargetInvitation: (
    scope: "organization" | "team" | "factory",
    targetId: string,
    body: { email: string; role: string; expiresInHours?: number },
  ) =>
    requestJson<{ invitation: AdminInvitationRecord; token: string; inviteUrl: string }>(
      scope === "organization"
        ? `/api/v1/organizations/${encodeURIComponent(targetId)}/invitations`
        : scope === "team"
          ? `/api/v1/teams/${encodeURIComponent(targetId)}/invitations`
          : `/api/v1/factories/${encodeURIComponent(targetId)}/invitations`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  regenerateTargetInvitation: (
    scope: "organization" | "team" | "factory",
    targetId: string,
    inviteId: string,
    expiresInHours?: number,
  ) =>
    requestJson<{ invitation: AdminInvitationRecord; token: string; inviteUrl: string }>(
      (scope === "organization"
        ? `/api/v1/organizations/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`
        : scope === "team"
          ? `/api/v1/teams/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`
          : `/api/v1/factories/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`) +
        "/regenerate",
      { method: "POST", body: JSON.stringify(expiresInHours === undefined ? {} : { expiresInHours }) },
    ),
  revokeTargetInvitation: (
    scope: "organization" | "team" | "factory",
    targetId: string,
    inviteId: string,
  ) =>
    requestJson<{ ok: boolean }>(
      (scope === "organization"
        ? `/api/v1/organizations/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`
        : scope === "team"
          ? `/api/v1/teams/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`
          : `/api/v1/factories/${encodeURIComponent(targetId)}/invitations/${encodeURIComponent(inviteId)}`) +
        "/revoke",
      { method: "POST" },
    ),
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
  getHealth: () => requestJson<HealthProbeResponse>("/api/health"),
  getFactory: () => requestJson<FactoryResponse>("/api/factory"),
  listBlueprintRuns: async () => {
    const { runs, blueprints } = await requestJson<{
      runs: Array<Record<string, unknown>>;
      blueprints?: Record<string, BlueprintGraphPayload>;
    }>("/api/v1/runs?kind=blueprint");
    const tasks = runs.map((summary) => {
      const {
        kind: _kind,
        title: _title,
        taskId: _taskId,
        prUrl,
        prRefs,
        currentStage: _currentStage,
        runsCount,
        activeStage,
        stages,
        agents,
        openGate,
        openGates,
        scores,
        missingScores,
        ...record
      } = summary;
      const task = {
        ...record,
        kind: "blueprint",
        ...(typeof prUrl === "string" ? { prUrl } : {}),
        ...(Array.isArray(prRefs) ? { prRefs } : {}),
      } as unknown as BlueprintRunRecord;
      return {
        task,
        runsCount: typeof runsCount === "number" ? runsCount : 0,
        ...(typeof activeStage === "string" ? { activeStage } : {}),
        ...(Array.isArray(stages) ? { stages } : {}),
        ...(Array.isArray(agents) ? { agents } : {}),
        ...(openGate && typeof openGate === "object" ? { openGate } : {}),
        ...(Array.isArray(openGates) ? { openGates } : {}),
        scores: Array.isArray(scores) ? (scores as ScoreRecord[]) : [],
        ...(Array.isArray(missingScores)
          ? { missingScores: missingScores as MissingScoreRecord[] }
          : {}),
      } as BlueprintRunListItem;
    });
    return { tasks, blueprints: blueprints ?? {} };
  },
  getTaskDetail: async (blueprintRunId: string): Promise<BlueprintRunDetailResponse> => {
    const response = await requestJson<Record<string, unknown>>(
      `/api/v1/runs/${encodeURIComponent(blueprintRunId)}`,
    );
    const { run, kind: _kind, ...rest } = response;
    return {
      ...(rest as unknown as Omit<BlueprintRunDetailResponse, "task" | "kind">),
      kind: "blueprint",
      task: run as BlueprintRunRecord,
    };
  },
  getTaskFactory: (blueprintRunId: string) =>
    requestJson<RunFactoryResponse>(`/api/v1/runs/${encodeURIComponent(blueprintRunId)}/factory`),
  validateTaskFactory: (
    blueprintRunId: string,
    body: { edits: Record<string, string>; baseFiles?: Array<{ path: string; content: string }> },
    signal?: AbortSignal,
  ) =>
    requestJson<FactoryEditValidationResponse>(
      `/api/v1/runs/${encodeURIComponent(blueprintRunId)}/factory/validate`,
      { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    ),
  openTaskFactoryPr: (blueprintRunId: string, body: FactoryEditPrRequest) =>
    postFactoryEditPr(`/api/v1/runs/${encodeURIComponent(blueprintRunId)}/factory/pr`, body),
  createBlueprintRun: async (body: { prompt: string; startStage?: string }) => {
    const res = await requestJson<{ run: BlueprintRunRecord; kind?: string }>(
      "/api/v1/runs?sync=true",
      {
        method: "POST",
        body: JSON.stringify({ kind: "blueprint", ...body }),
      },
    );
    return { task: res.run };
  },
  /** Returns as soon as the Blueprint Run exists, unlike `createBlueprintRun`, which waits for it to stop. */
  startTask: async (body: {
    prompt: string;
    repo?: RunRepoSpec;
    factory?: "repo" | "server";
    triggerSource?: string;
  }) => {
    const res = await requestJson<{ run: BlueprintRunRecord; kind?: string }>("/api/v1/runs", {
      method: "POST",
      body: JSON.stringify({ kind: "blueprint", ...body }),
    });
    return { task: res.run };
  },
  /** Stops every run of the Blueprint Run, with their child runs. */
  cancelTask: async (blueprintRunId: string) => {
    const res = await requestJson<{ run: BlueprintRunRecord }>(
      `/api/v1/runs/${encodeURIComponent(blueprintRunId)}/cancel`,
      { method: "POST" },
    );
    return { task: res.run };
  },
  /** Goes on where the Blueprint Run failed or was stopped, without repeating the stages before that. */
  retryBlueprintRun: async (blueprintRunId: string, budget?: TaskBudget) => {
    const res = await requestJson<{ run: BlueprintRunRecord }>(
      `/api/v1/runs/${encodeURIComponent(blueprintRunId)}/retry`,
      {
        method: "POST",
        body: JSON.stringify(budget ? { budget } : {}),
      },
    );
    return { task: res.run };
  },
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

  // Runs (/api/v1/runs; Agent and Blueprint Runs)
  listRuns: (params?: {
    status?: string;
    standalone?: boolean;
    harness?: string;
    limit?: number;
    kind?: "agent" | "blueprint" | "all";
    factoryId?: string;
    taskId?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.standalone === true) qs.set("standalone", "true");
    if (params?.harness) qs.set("harness", params.harness);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.factoryId) qs.set("factoryId", params.factoryId);
    if (params?.taskId) qs.set("taskId", params.taskId);
    const query = qs.toString();
    return requestJson<{ runs: RunRecord[] }>(`/api/v1/runs${query ? `?${query}` : ""}`);
  },
  createRun: (body: {
    kind?: "agent" | "blueprint";
    prompt: string;
    title?: string;
    worker?: string;
    harness?: string;
    model?: string;
    reasoningLevel?: string;
    runner?: string;
    repo?: RunRepoSpec;
    factory?: "repo" | "server";
    factoryId?: string;
    taskId?: string;
    taskKey?: string;
    startStage?: string;
    triggerSource?: string;
    externalRef?: string;
    parentRunId?: string;
    author?: string;
    budget?: { maxRunTokens?: number; maxRunCostUsd?: number; maxTaskTokens?: number; maxTaskCostUsd?: number };
  }) =>
    requestJson<{ run: RunRecord; kind?: RunKind; message?: RunMessageRecord; messages?: RunMessageRecord[] }>("/api/v1/runs", {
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
  // Server budgets & limits (/api/v1/settings/budgets, admin-only)
  getBudgetSettings: () => requestJson<BudgetSettingsResponse>("/api/v1/settings/budgets"),
  saveBudgetSettings: (body: BudgetSettingsUpdateRequest) =>
    requestJson<BudgetSettingsResponse>("/api/v1/settings/budgets", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  resetBudgetSettings: (expectedVersion: number) =>
    requestJson<BudgetSettingsResponse>(
      `/api/v1/settings/budgets?expectedVersion=${expectedVersion}`,
      { method: "DELETE" },
    ),
  getOnboarding: () => requestJson<OnboardingStatus>("/api/v1/onboarding"),
  putOnboarding: (body: OnboardingUpdateRequest) =>
    requestJson<OnboardingStatus>("/api/v1/onboarding", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  // Factory Manager Workspaces (/api/v1/factories)
  listFactories: (params?: {
    status?: string;
    limit?: number;
    kind?: "private" | "shared";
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
    return requestJson<{ factories: FactorySummaryItem[] }>(
      `/api/v1/factories${query ? `?${query}` : ""}`,
    );
  },
  createFactory: (body: CreateFactoryRequest) =>
    requestJson<{ factory: FactoryRecord }>("/api/v1/factories", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getFactoryDetail: (factoryId: string, params?: { messagesLimit?: number; afterSeq?: number }) => {
    const qs = new URLSearchParams();
    if (params?.messagesLimit) qs.set("messagesLimit", String(params.messagesLimit));
    if (params?.afterSeq !== undefined) qs.set("afterSeq", String(params.afterSeq));
    const query = qs.toString();
    return requestJson<FactoryDetailResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}${query ? `?${query}` : ""}`,
    );
  },
  getFactoryEffectiveFactory: (factoryId: string) =>
    requestJson<EffectiveFactoryResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/effective-factory`,
    ),
  updateFactory: (factoryId: string, body: UpdateFactoryRequest) =>
    requestJson<{ factory: FactoryRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  deleteFactory: (factoryId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/factories/${encodeURIComponent(factoryId)}`, {
      method: "DELETE",
    }),
  sendFactoryMessage: (factoryId: string, body: { content: string; author?: string }) =>
    requestJson<{ message: FactoryMessageRecord; event: Record<string, unknown> }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  attachToFactory: (factoryId: string, body: { runId?: string; blueprintRunId?: string; taskId?: string }) =>
    requestJson<{ factory: FactoryRecord; run?: RunRecord; blueprintRun?: BlueprintRunRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/attach`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  // Promote Workspace to factory/ PR (/api/v1/factories/:id/promote-factory-pr)
  promoteFactoryPr: async (
    factoryId: string,
    body: PromoteFactoryPrRequest = {},
  ): Promise<PromoteFactoryPrResponse> => {
    let res: Response;
    try {
      res = await fetch(
        `/api/v1/factories/${encodeURIComponent(factoryId)}/promote-factory-pr`,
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
      return parsed.value as PromoteFactoryPrResponse;
    }
    const errMsg = parsed.ok
      ? extractErrorMessage(parsed.value, res.status)
      : `Request failed (${res.status})`;
    throw new ApiError(errMsg, {
      status: res.status,
      unavailable: html || !parsed.ok,
    });
  },

  // Factory Schedules (cron jobs that start Agent or Blueprint Runs)
  listFactorySchedules: (factoryId: string) =>
    requestJson<{ schedules: FactoryScheduleRecord[] }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules`,
    ),
  createFactorySchedule: (factoryId: string, body: CreateFactoryScheduleRequest) =>
    requestJson<{ schedule: FactoryScheduleRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateFactorySchedule: (
    factoryId: string,
    scheduleId: string,
    body: UpdateFactoryScheduleRequest,
  ) =>
    requestJson<{ schedule: FactoryScheduleRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(scheduleId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  deleteFactorySchedule: (factoryId: string, scheduleId: string) =>
    requestJson<{ ok: boolean; deleted: boolean; id: string }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(scheduleId)}`,
      { method: "DELETE" },
    ),
  runFactorySchedule: (factoryId: string, scheduleId: string) =>
    requestJson<FactoryScheduleRunResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(scheduleId)}/run`,
      { method: "POST" },
    ),

  // Workspace Project Task Board (/api/v1/factories/:id/tasks)
  listTasks: (
    factoryId: string,
    params?: { status?: string; tag?: string; limit?: number },
  ) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.tag) qs.set("tag", params.tag);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ tasks: TaskRecord[] }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks${query ? `?${query}` : ""}`,
    );
  },
  createTask: (factoryId: string, body: CreateTaskRequest) =>
    requestJson<CreateTaskResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  listTaskRuns: (factoryId: string, taskIdOrKey: string) =>
    requestJson<{ runs: RunSummary[] }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskIdOrKey)}/runs`,
    ),
  startTaskRun: (
    factoryId: string,
    taskIdOrKey: string,
    body: TaskStartRequest,
  ) =>
    requestJson<{ run: RunRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskIdOrKey)}/runs`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  updateTask: (
    factoryId: string,
    taskIdOrKey: string,
    body: UpdateTaskRequest,
  ) =>
    requestJson<{ task: TaskRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskIdOrKey)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  deleteTask: (
    factoryId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ) => {
    const qs =
      expectedVersion !== undefined
        ? `?expectedVersion=${encodeURIComponent(String(expectedVersion))}`
        : "";
    return requestJson<{ deleted: true; id: string; taskKey: string }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskIdOrKey)}${qs}`,
      { method: "DELETE" },
    );
  },

  // Workspace Library (/api/v1/factories/:id/documents)
  listLibraryDocuments: (
    factoryId: string,
    params?: { prefix?: string; limit?: number },
  ) => {
    const qs = new URLSearchParams();
    if (params?.prefix) qs.set("prefix", params.prefix);
    if (params?.limit) qs.set("limit", String(params.limit));
    const query = qs.toString();
    return requestJson<{ documents: LibraryDocumentRecord[] }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents${query ? `?${query}` : ""}`,
    );
  },
  getLibraryDocumentContent: (
    factoryId: string,
    target: { path?: string; id?: string; version?: number },
  ) => {
    const qs = new URLSearchParams();
    if (target.path !== undefined) qs.set("path", target.path);
    if (target.id !== undefined) qs.set("id", target.id);
    if (target.version !== undefined) qs.set("version", String(target.version));
    return requestJson<LibraryDocumentContentResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/content?${qs.toString()}`,
    );
  },
  upsertLibraryDocument: (factoryId: string, body: UpsertLibraryDocumentRequest) =>
    requestJson<{
      document: LibraryDocumentRecord;
      revision: LibraryDocumentRevisionRecord;
      created: boolean;
    }>(`/api/v1/factories/${encodeURIComponent(factoryId)}/documents`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteLibraryDocument: (
    factoryId: string,
    target: { id?: string; path?: string; expectedVersion?: number; expectedEtag?: string },
  ) =>
    requestJson<{ deleted: true; document: LibraryDocumentRecord }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents`,
      {
        method: "DELETE",
        body: JSON.stringify(target),
      },
    ),
  listLibraryDocumentRevisions: (factoryId: string, documentId: string, limit = 50) =>
    requestJson<{
      document: LibraryDocumentRecord;
      revisions: LibraryDocumentRevisionRecord[];
    }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/${encodeURIComponent(documentId)}/revisions?limit=${limit}`,
    ),
  rollbackLibraryDocument: (
    factoryId: string,
    documentId: string,
    body: RollbackLibraryDocumentRequest,
  ) =>
    requestJson<{
      document: LibraryDocumentRecord;
      revision: LibraryDocumentRevisionRecord;
    }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/${encodeURIComponent(documentId)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  // Outbound webhook notifications (/api/v1/factories/:id/notifications)
  listNotifications: (factoryId: string) =>
    requestJson<NotificationSubscriptionListResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications`,
    ),
  createNotification: (factoryId: string, body: NotificationCreateRequest) =>
    requestJson<NotificationMutationResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateNotification: (
    factoryId: string,
    subscriptionId: string,
    body: NotificationUpdateRequest,
  ) =>
    requestJson<NotificationMutationResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications/${encodeURIComponent(subscriptionId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  deleteNotification: (factoryId: string, subscriptionId: string) =>
    requestJson<{ ok: boolean; deleted: boolean; id: string }>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications/${encodeURIComponent(subscriptionId)}`,
      { method: "DELETE" },
    ),
  testNotification: (factoryId: string, subscriptionId: string) =>
    requestJson<NotificationDeliveryActionResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications/${encodeURIComponent(subscriptionId)}/test`,
      { method: "POST" },
    ),
  listNotificationDeliveries: (
    factoryId: string,
    subscriptionId: string,
    limit = 20,
  ) =>
    requestJson<NotificationDeliveryListResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/notifications/${encodeURIComponent(subscriptionId)}/deliveries?limit=${encodeURIComponent(String(limit))}`,
    ),
  replayNotificationDelivery: (deliveryId: string) =>
    requestJson<NotificationDeliveryActionResponse>(
      `/api/v1/notifications/deliveries/${encodeURIComponent(deliveryId)}/replay`,
      { method: "POST" },
    ),

  // Durable security audit log (read-only)
  listFactoryAudit: (factoryId: string, query: AuditQuery = {}) =>
    requestJson<AuditEventListResponse>(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/audit${auditQueryString(query)}`,
    ),
  listOrganizationAudit: (organizationId: string, query: AuditQuery = {}) =>
    requestJson<AuditEventListResponse>(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/audit${auditQueryString(query)}`,
    ),
  listAdminAudit: (query: AuditQuery = {}) =>
    requestJson<AuditEventListResponse>(`/api/v1/admin/audit${auditQueryString(query)}`),
};

function auditQueryString(query: AuditQuery): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    qs.set(key, String(value));
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

export function factoryDocumentRawUrl(
  factoryId: string,
  path: string,
  version?: number,
): string {
  const qs = new URLSearchParams({ path, raw: "true" });
  if (version !== undefined) qs.set("version", String(version));
  return `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/content?${qs.toString()}`;
}
