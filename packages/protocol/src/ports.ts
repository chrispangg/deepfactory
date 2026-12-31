import type {
  CompiledFactory,
  HookSource,
  McpServerEntry,
  NetworkPolicy,
  ResolvedRunner,
  ResolvedSkill,
} from "@deepagentsdk/factory-spec";
import type { ExecStreamChunk, NormalizedEvent, UsageMetrics } from "./events.ts";

// ---------------------------------------------------------------------------
// 1. SandboxProvider (Docker, Azure Container Apps Dynamic Sessions, K8s, Rust runnerd)
// ---------------------------------------------------------------------------

/**
 * Image sandboxes use when a runner doesn't name one. Built locally from `deploy/sandbox/Dockerfile`,
 * never pulled. Raise the tag whenever that Dockerfile changes: derived runner images are cached by it.
 */
export const DEFAULT_SANDBOX_IMAGE = "deepfactory-agents:3";

export interface SandboxCapabilities {
  supportedOs: Array<"linux" | "macos" | "windows">;
  networkPolicyEnforcement: "strict" | "best-effort" | "none";
  supportsLiveExec: boolean;
  maxSessionDurationSec?: number;
  /**
   * Set when each run gets a container of its own, so a harness may switch off its CLI's built-in
   * sandbox. Leave it unset when commands run directly on the host.
   */
  containerIsolation?: boolean;
}

export interface ResolvedRuntimeTarget {
  providerId: string;
  runnerName: string;
  runnerHash: string;
  /** Image ref (Docker/K8s) or pre-warmed session pool endpoint/name (Azure ACA Sandboxes). */
  targetRef: string;
  metadata?: Record<string, unknown>;
}

export interface SandboxHandle {
  sandboxId: string;
  providerId: string;
  taskId?: string;
  runId: string;
  workspaceDir: string;
  /**
   * Directory that stands in for `/`, for sandboxes that share the host's filesystem. It's outside
   * `workspaceDir`. Absent when the sandbox has a filesystem of its own.
   */
  rootDir?: string;
  /**
   * The request's `serverUrls`, in the same order, as addresses that work inside the sandbox.
   * Absent when the original ones do.
   */
  serverUrls?: string[];
  /** Shown in the run, for example when the sandbox is smaller than its runner asked for. */
  warnings?: SandboxWarning[];
  metadata?: Record<string, unknown>;
}

export interface SandboxWarning {
  code: string;
  message: string;
}

/** Where an absolute sandbox path really is, given `SandboxHandle.rootDir`. Leaves relative paths alone. */
export function resolveInSandbox(rootDir: string | undefined, path: string): string {
  return rootDir && path.startsWith("/") ? `${rootDir}${path}` : path;
}

/** The most one run may use. */
export interface SandboxLimits {
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  hours: number;
}

export interface SandboxAllocateRequest {
  taskId?: string;
  runId: string;
  target: ResolvedRuntimeTarget;
  /**
   * Set for the server's own factory, whose author is trusted. Without it, the author may be hostile:
   * the runner can't ask for more than `limits`, and `allowedHosts` doesn't open private addresses.
   */
  isServerFactory?: boolean;
  /** The engine ends the run after `hours`. The rest is up to the provider, as far as it can. */
  limits?: SandboxLimits;
  /** Called once if the sandbox uses too much disk. It still has its files, so they can be saved. */
  onDiskLimit?: (message: string) => void;
  env: Record<string, string>;
  networkPolicy?: NetworkPolicy | null;
  /**
   * What the sandbox may call on the server, whatever its `networkPolicy` says. It may call nothing
   * else there. A URL that ends in "/" opens everything below it, any other only its own path.
   */
  serverUrls?: string[];
}

export interface SandboxExecRequest {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  /** Optional abort signal for deterministic run cancellation / turn interrupt. */
  signal?: AbortSignal;
}

export interface SandboxProvider {
  readonly id: string;
  readonly capabilities: SandboxCapabilities;

  resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget>;
  allocate(req: SandboxAllocateRequest): Promise<SandboxHandle>;
  putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void>;
  /**
   * Returns the contents of each path, leaving out missing ones. For a folder, returns every file
   * below it, keyed by the folder's path plus the file's path inside it.
   *
   * The agent controls these files. Never follow a link outside the sandbox.
   */
  getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>>;
  execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk>;
  /** Ends everything that runs in the sandbox, whatever started it, and keeps the files. */
  stopProcesses?(handle: SandboxHandle): Promise<void>;
  release(handle: SandboxHandle): Promise<void>;
  /** Removes what a stopped server left of a run's sandbox, if sandboxes can outlive the server. */
  releaseLeftover?(runId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 2. HarnessAdapter (claude-code, codex, cursor-cli, mock)
// ---------------------------------------------------------------------------

/** A model provider that an agent's CLI calls with a key. */
export interface ModelRoute {
  /** Names the provider, for example "openrouter". Letters, digits, "-" and "_" only. */
  id: string;
  /** Which provider's API it speaks. */
  api: "openai" | "anthropic" | "gemini";
  /** The base URL, up to where the CLI adds a path such as `/responses` or `/v1/messages`. */
  upstream: string;
  /** The environment variable that holds the key. */
  keyName: string;
}

export interface ModelEndpoint extends ModelRoute {
  /** What the CLI must call instead of `upstream`. Its key there is already in `authEnv`. */
  url: string;
}

export interface HarnessModelRequest {
  /** The CLI's environment, which includes what the sandbox image sets. */
  env: Record<string, string>;
  model?: string;
  /** Runs a command in the sandbox and returns its output, stopping it once that contains `until`. */
  run(cmd: string[], options?: { env?: Record<string, string>; until?: string }): Promise<string>;
}

/** Why an agent has to call its model itself, as the end of a sentence that starts with "because". */
export class ModelRouteError extends Error {}

/**
 * A sandbox file operation failed for a reason worth retrying on another placement (for example
 * EACCES creating a staged runtime directory). It is non-fatal to the provider contract when the
 * engine can fall back to a writable directory or a fresh sandbox.
 */
export class SandboxStagingError extends Error {
  readonly code: "SANDBOX_STAGING_PERMISSION_DENIED";
  readonly transient = true;
  readonly path?: string;

  constructor(
    message: string,
    options: { code?: "SANDBOX_STAGING_PERMISSION_DENIED"; path?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SandboxStagingError";
    this.code = options.code ?? "SANDBOX_STAGING_PERMISSION_DENIED";
    if (options.path !== undefined) this.path = options.path;
  }
}

export interface HarnessStageContext {
  systemPrompt: string;
  skills: ResolvedSkill[];
  mcpServers: Record<string, McpServerEntry>;
  /** Optional Open Factory Spec hook sources to stage & enforce inside the sandbox. */
  hooks?: HookSource[];
  /** Optional Factory root directory used to resolve local relative hook paths. */
  factoryRoot?: string;
  /** `SandboxHandle.rootDir`. Pass absolute paths through `resolveInSandbox`, including those written into files. */
  rootDir?: string;
  /** See `HarnessCommandRequest.modelEndpoints`. */
  modelEndpoints?: ModelEndpoint[];
}

export interface HarnessCommandRequest {
  prompt: string;
  model?: string;
  reasoningLevel?: string | null;
  resumeSessionId?: string;
  authEnv: Record<string, string>;
  /** `SandboxHandle.rootDir`. Pass absolute paths through `resolveInSandbox`, as in `buildStagedFiles`. */
  rootDir?: string;
  /** `SandboxCapabilities.containerIsolation` of the sandbox this command will run in. */
  containerIsolation?: boolean;
  /**
   * Set when the server calls the model for the agent. Point the CLI at each `url`: the real keys
   * aren't in the sandbox.
   */
  modelEndpoints?: ModelEndpoint[];
}

export interface HarnessSessionRequest {
  sessionId: string;
  /** `SandboxHandle.rootDir`. Pass absolute paths through `resolveInSandbox`, as in `buildStagedFiles`. */
  rootDir?: string;
}

export interface HarnessCommandSpec {
  cmd: string[];
  env: Record<string, string>;
}

export interface HarnessAdapter {
  readonly type: string;
  /**
   * Files and folders in the sandbox that hold the conversation, saved so that a later sandbox can
   * resume it. Leave out anything that holds credentials.
   */
  readonly sessionStatePaths: string[];
  /**
   * Base directory inside the sandbox for staged runtime files (default `/run/factory/<type>`).
   * When it is not writable, the run engine retries staging in `/tmp/.deepfactory/<harness>` unless
   * this was explicitly configured.
   */
  readonly runtimeDir?: string;
  /** True when `runtimeDir` came from explicit configuration and must not be replaced by fallback. */
  readonly runtimeDirExplicit?: boolean;
  /**
   * Returns a copy of this adapter that stages runtime files into `runtimeDir`. Built-in adapters
   * implement it so the run engine can retry in a writable fallback directory.
   */
  withRuntimeDir?(runtimeDir: string): HarnessAdapter;
  /** Provider keys this CLI can use, passed through for workers with `auth.source: environment`. */
  readonly environmentAuthKeys?: string[];
  /**
   * Finds the model providers this CLI will call, so that the server can call them for it, keep
   * their keys out of the sandbox and count what they report. Throws a `ModelRouteError` if the
   * server can't. Without this method, the CLI gets the keys and its own counts are used.
   *
   * It runs before anything from a repository is in the sandbox.
   */
  findModelRoutes?(req: HarnessModelRequest): Promise<ModelRoute[]>;
  /** Set for a stand-in that never calls a model, so that nothing has to count what it costs. */
  readonly callsNoModel?: boolean;

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string>;
  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec;
  parseOutputLine(line: string): NormalizedEvent | null;

  /**
   * For CLIs that don't keep each conversation in its own files: a command that writes one to
   * `sessionStatePaths`, run after every turn.
   */
  buildSessionExport?(req: HarnessSessionRequest): HarnessCommandSpec;
  /** Loads what `buildSessionExport` wrote, once it's back in place in a new sandbox. */
  buildSessionImport?(req: HarnessSessionRequest): HarnessCommandSpec;
  /**
   * Whether the CLI's output says it couldn't resume the session, because it's missing or damaged.
   * The turn then runs again in a new session. Without this method, that happens when no session
   * files were saved.
   */
  isResumeFailure?(output: string): boolean;
}

// ---------------------------------------------------------------------------
// 3. ArtifactStore (Local FS, Azure Blob Storage, S3)
// ---------------------------------------------------------------------------

export interface ArtifactRef {
  key: string;
  sizeBytes: number;
  contentType?: string;
  etag?: string;
}

export interface ArtifactStore {
  readonly id: string;
  put(key: string, data: Uint8Array, meta?: Record<string, string>): Promise<ArtifactRef>;
  get(key: string): Promise<Uint8Array | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 4. SecretProvider (dotenv, Azure Key Vault, AWS Secrets Manager, Vault)
// ---------------------------------------------------------------------------

export interface SecretScope {
  factoryName: string;
  workerName?: string;
  purpose: "worker" | "webhook" | "scorer";
}

export interface SecretProvider {
  readonly id: string;
  resolve(names: string[], scope: SecretScope): Promise<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// 5. StateStore (Explicit DB Blueprint FSM: SQLite locally -> Postgres in cloud)
// ---------------------------------------------------------------------------

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_on_gate"
  | "completed"
  | "failed"
  | "cancelled";

export interface ScopeFrame {
  scopePath: string[];
  currentStage: string;
  scopeWorker: string;
  /** The task session that owns this scope's conversation. */
  sessionId?: string;
  /**
   * The task's latest run when it reached `currentStage`, or null if it had none. A later run
   * belongs to this visit to the stage, which the stage's name can't tell when a stage repeats.
   * Tasks saved by versions before this field don't have it.
   */
  previousRunId?: string | null;
  /** The last attempt at `currentStage` that someone retried. A later run belongs to the new attempt. */
  retriedRunId?: string;
  /** Set while `currentStage` and others next to it run at the same time. Only the last frame has it. */
  parallel?: ParallelStages;
}

/** Stages that run at the same time, from their start until their work is merged. */
export interface ParallelStages {
  /** The session of the scope that started these stages; branch sessions are its children. */
  sessionId?: string;
  /** The task's latest run when they started, or null if it had none. */
  startRunId: string | null;
  /** The files that every branch starts from. Without it, they start from a clone. */
  startSnapshotKey?: string;
  /** In the order the Blueprint lists them, which is also the order they're merged in. */
  branches: ParallelBranch[];
  /** The run that merges the branches, once all of them have finished. */
  mergeRunId?: string;
}

/** One of the stages that run at the same time. If it's a group, the stages inside it take turns. */
export interface ParallelBranch {
  stage: string;
  /** Where the branch is. Empty once it has finished. */
  scopeStack: ScopeFrame[];
  /** The branch's latest run, or null before its first. */
  lastRunId: string | null;
  /** Where the Blueprint goes after `stage`, once the branch has finished. */
  nextStage?: string;
}

/** What a whole task may use, with all its child runs. Without a value, that isn't limited. */
export interface TaskBudget {
  /** Input and output tokens. */
  maxTaskTokens?: number;
  maxTaskCostUsd?: number;
}

export type FactoryFileCategory =
  | "manifest"
  | "worker"
  | "stage"
  | "scorer"
  | "runner"
  | "automation"
  | "webhook"
  | "skill"
  | "benchmark";

export interface FactorySourceFile {
  path: string;
  category: FactoryFileCategory;
  language: "yaml" | "markdown";
  sizeBytes: number;
  content: string;
}

export interface FactorySnapshotRecord {
  id: string;
  factoryName: string;
  gitSha?: string;
  compiledIr: CompiledFactory;
  /** Source files from the exact factory version this snapshot was built from. */
  files?: FactorySourceFile[];
  createdAt: string;
}

/**
 * The repo that brought its own factory, and where in it that was read. The author may be hostile.
 * Limits and secrets go by this repo, because two repos with the same files share a saved version.
 */
export interface FactorySource {
  codeForge: CodeForgeAdapter["forge"];
  owner: string;
  name: string;
  /** The repo's default branch. The code can come from another one. */
  branch: string;
  commit: string;
}

export type RepoIdentity = Pick<FactorySource, "codeForge" | "owner" | "name">;

/** The same for every spelling of a repo's name that leads to the same repo. */
export function getRepoKey({ codeForge, owner, name }: RepoIdentity): string {
  return `${codeForge}/${owner}/${name}`.toLowerCase();
}

/** Where the factory an organization/team/workspace resolved to came from. */
export type FactoryResolutionSource =
  | "repo"
  | "workspace"
  | "team"
  | "organization"
  | "instance";

/**
 * Why a task, run or workspace uses a particular factory. Pinned alongside the factory snapshot
 * so later organization/team setting changes do not rewrite history.
 */
export interface FactoryResolution {
  source: FactoryResolutionSource;
  reason: string;
  factoryName: string;
  /** Saved snapshot id of the factory version that was pinned. */
  factorySnapshotId?: string;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  workspaceChoice?: WorkspaceFactoryChoice;
  /** Set when a team override exists but the organization toggle is off. */
  teamOverrideIgnored?: boolean;
  repository?: {
    codeForge?: string;
    owner?: string;
    name?: string;
    branch?: string;
    commit?: string;
  };
}

/**
 * A validated Open Factory Spec stored for an organization default or a team override.
 * Files are relative to the factory root (`factory.yaml`, `workers/...`). The snapshot id is the
 * deterministic `saveFactoryVersion` id saved whenever the config is updated.
 */
export interface FactoryConfigRecord {
  factoryName: string;
  files: Record<string, string>;
  snapshotId: string;
  updatedAt: string;
  updatedByUserId?: string;
}

export interface OrganizationFactorySettingsRecord {
  organizationId: string;
  /** Whether teams in this organization may define their own default factory override. */
  allowTeamFactoryOverride: boolean;
  defaultFactory: FactoryConfigRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamFactoryOverrideRecord {
  teamId: string;
  organizationId: string;
  factory: FactoryConfigRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  snapshotId: string;
  /** Optional Factory Manager workspace this Blueprint task belongs to. */
  workspaceId?: string;
  /** User who created a standalone task; it lives in their personal space when no workspace is set. */
  ownerUserId?: string;
  /** Missing when the task uses the server's own factory. */
  factorySource?: FactorySource;
  /** Which organization/team/repo/instance factory this task was pinned to and why. */
  factoryResolution?: FactoryResolution;
  triggerSource: string;
  triggerPayload?: Record<string, unknown>;
  prompt: string;
  status: TaskStatus;
  scopeStack: ScopeFrame[];
  /** Why the task failed, when none of its runs can say. */
  errorMessage?: string;
  /** What this task may use, where that differs from the server's limits. */
  budget?: TaskBudget;
  /** When someone last retried it. Stages from before that don't count towards the stage limit. */
  retriedAt?: string;
  /** Goes up by one with every step that `StateStore.commitTaskStep` saves, and with a stop or retry. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus =
  | "queued"
  | "running"
  | "paused_on_gate"
  | "succeeded"
  | "failed"
  | "cancelling"
  | "cancelled";

export interface RunRepoSpec {
  codeForge?: "github" | "gitlab" | "azure-devops" | "origin" | "bitbucket";
  owner?: string;
  name?: string;
  /** Explicit git clone URL or local repo path (overrides forge/owner/name when set). */
  cloneUrl?: string;
  baseBranch?: string;
  /** The full id of the commit to start from. Needs `baseBranch`, whose latest is the default. */
  commit?: string;
  workingBranch?: string;
  /** Opt-in branch push & PR creation when the run produces changes (default false). */
  autoCreatePr?: boolean;
  prDraft?: boolean;
}

export interface RunGitOutcome {
  baseSha?: string;
  headSha?: string;
  branchName?: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /**
   * False from when an agent starts, and true from just before its work is pushed. True without
   * `pushed` means nobody knows how that ended. Earlier versions didn't set it for every run.
   */
  pushStarted?: boolean;
  pushed?: boolean;
  prUrl?: string;
  prNumber?: number;
}

/** One worker's agent conversation for a task (a "session" in Warp's model). */
export interface TaskSessionRecord {
  id: string;
  taskId: string;
  /** The worker that owns this conversation. The root session's worker is the factory foreman. */
  workerName: string;
  /** True for the root session: the foreman's conversation and the work-item thread. */
  isRoot?: boolean;
  /** The session that dispatched this one. */
  parentSessionId?: string;
  /** Where the session was first created (empty for the root session). */
  scopePath: string[];
  /** The long-lived run that owns the conversation (the foreman run). */
  primaryRunId?: string;
  /** Harness session to resume on the next run of this session. */
  harnessSessionId?: string;
  /** Snapshot bundle to restore on the next run of this session. */
  latestSnapshotKey?: string;
  /** The latest run that joined this session. */
  latestRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export type InlineSubagentStatus = "running" | "succeeded" | "failed" | "cancelled";

/**
 * A subagent that runs inside its parent Cloud Agent Run's sandbox, sharing the same workspace,
 * working tree and environment. Unlike a child run (`parentRunId`), an inline subagent has no
 * RunRecord of its own and its file edits are immediately part of the parent's workspace.
 */
export interface InlineSubagentRecord {
  id: string;
  parentRunId: string;
  /** Always `inline`: it runs in the parent's sandbox, not a copied workspace or a new sandbox. */
  mode: "inline";
  title?: string;
  prompt: string;
  workerName: string;
  harnessType: string;
  model?: string;
  reasoningLevel?: string;
  status: InlineSubagentStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  /** The subagent harness's own session id, when it reports one. */
  harnessSessionId?: string;
  /** Redacted, bounded final summary (or the last assistant text when the harness gave no summary). */
  summary?: string;
  errorCode?: string;
  errorMessage?: string;
  /** What this subagent reported using. Counted against the parent run's budget. */
  usage?: UsageMetrics;
}

export interface RunRecord {
  id: string;
  /** Present for Factory Blueprint runs; omitted for standalone Cloud Agent Runs. */
  taskId?: string;
  /** Optional Factory Manager workspace this run belongs to. */
  workspaceId?: string;
  /** User who created a standalone run; it lives in their personal space when no workspace is set. */
  ownerUserId?: string;
  parentRunId?: string;
  /** The task session (worker conversation) this run belongs to. */
  sessionId?: string;
  scopePath: string[];
  stageName?: string;
  title?: string;
  triggerSource?: string;
  externalRef?: string;
  factoryName?: string;
  /**
   * The saved factory this run started with. Blueprint stages don't have it, because they use the
   * one of their task. Runs from earlier versions get it when they next start.
   */
  factorySnapshotId?: string;
  /** Missing when the run uses the server's own factory. */
  factorySource?: FactorySource;
  /** Which organization/team/repo/instance factory this run was pinned to and why. */
  factoryResolution?: FactoryResolution;
  workerName: string;
  harnessType: string;
  /** The model asked for. Missing when the agent was left to use its own default. */
  model?: string;
  /** The model the agent said it used. Not every agent says. */
  reportedModel?: string;
  reasoningLevel?: string;
  runnerName?: string;
  harnessSessionId?: string;
  sandboxTarget?: string;
  repoSpec?: RunRepoSpec;
  workspaceSnapshotKey?: string;
  gitOutcome?: RunGitOutcome;
  status: RunStatus;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  usage?: UsageMetrics;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  cancelRequestedAt?: string;
  /** The message whose turn starts again, or did, because the server stopped during it. */
  restartedMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt?: string;
  startedAt: string;
  finishedAt?: string;
  updatedAt?: string;
}

export type RunMessageStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface RunMessageRecord {
  id: string;
  runId: string;
  seq: number;
  role: "user" | "system";
  author?: string;
  content: string;
  status: RunMessageStatus;
  snapshotKey?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface RunListFilter {
  status?: RunStatus | RunStatus[];
  harnessType?: string;
  standaloneOnly?: boolean;
  workspaceId?: string;
  parentRunId?: string;
  externalRef?: string;
  limit?: number;
}

export type WorkspaceStatus = "active" | "paused" | "archived";
export type WorkspaceFactoryChoice = "auto" | "repo" | "server";
export type WorkspaceKind = "personal" | "shared";
export type WorkspaceRole = "owner" | "editor" | "viewer";
export type OrganizationRole = "owner" | "admin" | "member";
export type TeamRole = "admin" | "member";
export type InvitationScope = "instance" | "organization" | "team" | "workspace";

export interface WorkspaceRecord {
  id: string;
  name: string;
  /** Organization that owns a shared workspace. Personal spaces have no organization. */
  organizationId?: string;
  /** Team that owns a shared workspace, when it is team-scoped. */
  teamId?: string;
  /** User who owns this workspace (always set for personal spaces). */
  ownerUserId?: string;
  /** `personal` spaces are private to their owner; `shared` spaces use explicit membership. */
  kind: WorkspaceKind;
  goal?: string;
  instructions?: string;
  factoryChoice: WorkspaceFactoryChoice;
  factoryName?: string;
  factorySource?: FactorySource;
  /** 0..N attached repositories (`[]` for docs/research workspaces). */
  repos: RunRepoSpec[];
  status: WorkspaceStatus;
  version: number;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  lastWakeAt?: string;
  wakeCountWindow: number;
  wakeWindowStartedAt?: string;
  sessionSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceListFilter {
  status?: WorkspaceStatus | WorkspaceStatus[];
  kind?: WorkspaceKind;
  organizationId?: string;
  teamId?: string;
  ownerUserId?: string;
  limit?: number;
}

export interface WorkspaceUpdatePatch {
  name?: string;
  organizationId?: string | null;
  teamId?: string | null;
  ownerUserId?: string | null;
  kind?: WorkspaceKind;
  goal?: string | null;
  instructions?: string | null;
  factoryChoice?: WorkspaceFactoryChoice;
  factoryName?: string | null;
  factorySource?: FactorySource | null;
  repos?: RunRepoSpec[];
  status?: WorkspaceStatus;
  sessionSummary?: string | null;
  lastWakeAt?: string | null;
  wakeCountWindow?: number;
  wakeWindowStartedAt?: string | null;
  updatedAt?: string;
}

export type WorkspaceMessageRole = "user" | "assistant" | "system";

export interface WorkspaceMessageRecord {
  id: string;
  workspaceId: string;
  seq: number;
  role: WorkspaceMessageRole;
  content: string;
  /** User whose private Factory Manager conversation this message belongs to. */
  userId?: string;
  toolCalls?: unknown[];
  triggerEventIds?: string[];
  usage?: UsageMetrics;
  createdAt: string;
}

/** Per-(user, workspace) private Factory Manager context: preferences and rolling session summary. */
export interface WorkspaceUserContextRecord {
  workspaceId: string;
  userId: string;
  /** e.g. `privateInstructions`, `includeSharedLibrary`; visible only to this user. */
  preferences: Record<string, unknown>;
  sessionSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceUserContextPatch {
  preferences?: Record<string, unknown>;
  sessionSummary?: string | null;
}

export type CoordinatorEventStatus = "pending" | "processing" | "done" | "failed";

export type CoordinatorEventKind =
  | "user_message"
  | "child_run_finished"
  | "blueprint_gate_opened"
  | "blueprint_task_finished"
  | "pr_event";

export interface CoordinatorEventRecord {
  id: string;
  workspaceId: string;
  kind: CoordinatorEventKind;
  dedupeKey?: string;
  /** User whose private Factory Manager context handles this event (owner for background events). */
  userId?: string;
  payload: Record<string, unknown>;
  status: CoordinatorEventStatus;
  attempts: number;
  availableAt: string;
  errorMessage?: string;
  createdAt: string;
  processedAt?: string;
}

export interface CoordinatorEventBatch {
  workspace: WorkspaceRecord;
  events: CoordinatorEventRecord[];
}

export type ProjectTaskStatus =
  | "queued"
  | "in_progress"
  | "needs_you"
  | "in_review"
  | "done"
  | "cancelled";

export type ProjectTaskPriority = "low" | "medium" | "high" | "urgent";

export interface ProjectTaskPrRef {
  url: string;
  number?: number;
  repo?: string;
  title?: string;
  state?: "open" | "draft" | "merged" | "closed";
}

export interface ProjectTaskRecord {
  id: string;
  workspaceId: string;
  /** Monotonic per-workspace key, e.g. `DF-1`, `DF-2`. */
  taskKey: string;
  parentTaskId?: string;
  title: string;
  description?: string;
  status: ProjectTaskStatus;
  priority: ProjectTaskPriority;
  tags: string[];
  notes?: string;
  linkedRunIds: string[];
  linkedTaskIds: string[];
  prRefs: ProjectTaskPrRef[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectTaskCreateInput {
  id?: string;
  workspaceId: string;
  parentTaskId?: string;
  title: string;
  description?: string;
  status?: ProjectTaskStatus;
  priority?: ProjectTaskPriority;
  tags?: string[];
  notes?: string;
  linkedRunIds?: string[];
  linkedTaskIds?: string[];
  prRefs?: ProjectTaskPrRef[];
  createdAt: string;
  updatedAt?: string;
}

export interface ProjectTaskUpdatePatch {
  parentTaskId?: string | null;
  title?: string;
  description?: string | null;
  status?: ProjectTaskStatus;
  priority?: ProjectTaskPriority;
  tags?: string[];
  notes?: string | null;
  linkedRunIds?: string[];
  linkedTaskIds?: string[];
  prRefs?: ProjectTaskPrRef[];
  updatedAt?: string;
}

export interface ProjectTaskListFilter {
  status?: ProjectTaskStatus | ProjectTaskStatus[];
  parentTaskId?: string | null;
  tag?: string;
  limit?: number;
}

export type ProjectDocumentAuthorKind = "human" | "manager" | "foreman" | "worker";

export interface ProjectDocumentRecord {
  id: string;
  workspaceId: string;
  /** Normalized workspace-relative taxonomy path (e.g. `MEMORY.md`, `docs/arch.md`). */
  path: string;
  contentType: string;
  /** Content-addressed ArtifactStore key: `workspaces/<workspaceId>/blobs/<sha256>`. */
  blobKey: string;
  sizeBytes: number;
  version: number;
  etag: string;
  authorKind: ProjectDocumentAuthorKind;
  authorRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDocumentRevisionRecord {
  id: string;
  documentId: string;
  version: number;
  blobKey: string;
  sizeBytes: number;
  authorKind: ProjectDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  createdAt: string;
}

export interface ProjectDocumentUpsertInput {
  id?: string;
  workspaceId: string;
  path: string;
  contentType: string;
  blobKey: string;
  sizeBytes: number;
  etag: string;
  authorKind: ProjectDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  /** Optional optimistic version check (`0` asserts create-only). */
  expectedVersion?: number;
  /** Optional optimistic ETag check (e.g. from `If-Match`). */
  expectedEtag?: string;
  nowIso?: string;
}

export interface ProjectDocumentListFilter {
  prefix?: string;
  limit?: number;
}

export interface ProjectDocumentRollbackInput {
  workspaceId: string;
  documentId: string;
  targetVersion: number;
  authorKind: ProjectDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  etag?: string;
  expectedVersion?: number;
  expectedEtag?: string;
  nowIso?: string;
}

export type VersionConflictCode =
  | "PROJECT_TASK_VERSION_CONFLICT"
  | "PROJECT_DOCUMENT_VERSION_CONFLICT";

/** Raised by StateStore mutations when optimistic `expectedVersion` or `expectedEtag` fails. */
export class VersionConflictError extends Error {
  readonly code: VersionConflictCode;
  readonly entityId: string;
  readonly expectedVersion?: number;
  readonly currentVersion?: number;
  readonly expectedEtag?: string;
  readonly currentEtag?: string;

  constructor(opts: {
    code: VersionConflictCode;
    entityId: string;
    message: string;
    expectedVersion?: number;
    currentVersion?: number;
    expectedEtag?: string;
    currentEtag?: string;
  }) {
    super(opts.message);
    this.name = "VersionConflictError";
    this.code = opts.code;
    this.entityId = opts.entityId;
    this.expectedVersion = opts.expectedVersion;
    this.currentVersion = opts.currentVersion;
    this.expectedEtag = opts.expectedEtag;
    this.currentEtag = opts.currentEtag;
  }
}

export interface GateRecord {
  id: string;
  taskId: string;
  runId: string;
  stageName: string;
  gateName: string;
  /** "question" for an ad-hoc question the foreman asked; omitted/"gate" for a blueprint gate. */
  kind?: "gate" | "question";
  prompt: string;
  expectedOutputs: string;
  /** "expired" when the task was stopped before anyone answered. */
  status: "open" | "answered" | "expired";
  responseAnswer?: string;
  responseNote?: string;
  answeredBy?: string;
  checkpointKey?: string;
  createdAt: string;
  answeredAt?: string;
}

export interface EventRecord {
  id: string;
  taskId?: string;
  runId?: string;
  stageName?: string;
  seq: number;
  event: NormalizedEvent;
  ts: string;
}

export interface ScoreRecord {
  id: string;
  taskId?: string;
  runId?: string;
  stageName?: string;
  scorerName: string;
  label: string;
  score: number;
  passed: boolean;
  rationale: string;
  modelUsed?: string;
  createdAt: string;
}

/** A scorer whose model gave no answer that can be used. There's no score then, good or bad. */
export interface MissingScoreRecord {
  taskId?: string;
  /** Left out when the scorer looks at the whole task. */
  runId?: string;
  stageName?: string;
  scorerName: string;
  model?: string;
  /** Shown to people, so it never holds a key or anything the model provider sent. */
  reason: string;
  createdAt: string;
}

export type RunMailboxKind = "message" | "result" | "question" | "status";

/** One choice an agent offers when asking the user a question. */
export interface UserQuestionOption {
  label: string;
  description?: string;
  /** True for the single recommended option. Its label always ends with "(Recommended)". */
  recommended?: boolean;
}

/** One multiple-choice question asked by an agent. */
export interface UserQuestionItem {
  /** Optional short heading shown above the question. */
  header?: string;
  question: string;
  /** Whether the user may select more than one option. */
  multiSelect?: boolean;
  options: UserQuestionOption[];
}

/** The user's answer to one question in a UserQuestionRecord. */
export interface UserQuestionAnswer {
  header?: string;
  question: string;
  /** Labels of the options the user selected. */
  selected: string[];
  /** Free-form answer, when the user typed one instead of (or in addition to) the options. */
  other?: string;
  /** Display text for the answer (the selected labels and/or the free-form text). */
  text: string;
}

/**
 * An agent's AskUserQuestion call, persisted so the chat UI can show its options and
 * the agent can receive the user's answer.
 */
export interface UserQuestionRecord {
  id: string;
  /** The run that asked. */
  runId?: string;
  /** The Blueprint task that run belongs to, when it is one. */
  taskId?: string;
  /** The workspace that run belongs to, when it is one. */
  workspaceId?: string;
  /** User whose private Factory Manager conversation asked the question, when not a shared task/run. */
  userId?: string;
  questions: UserQuestionItem[];
  status: "open" | "answered";
  answers?: UserQuestionAnswer[];
  answeredBy?: string;
  createdAt: string;
  answeredAt?: string;
}

export interface RunMailboxMessage {
  id: string;
  fromRunId: string;
  toRunId: string;
  kind: RunMailboxKind;
  body: string;
  readAt?: string;
  createdAt: string;
}

export type BenchmarkRunStatus = "running" | "completed" | "failed";

export interface BenchmarkRunRecord {
  id: string;
  suiteSlug: string;
  suiteName: string;
  factoryName: string;
  status: BenchmarkRunStatus;
  createdAt: string;
  finishedAt?: string;
}

export interface BenchmarkTrialRecord {
  id: string;
  benchmarkRunId: string;
  suiteSlug: string;
  configName: string;
  taskSlug: string;
  runId?: string;
  status: "succeeded" | "failed";
  /** Null, like `passed`, if the model that should have graded the trial gave no answer. */
  score: number | null;
  passed: boolean | null;
  /** Why it got this score, or none. */
  rationale: string;
  durationMs: number;
  usage?: UsageMetrics;
  createdAt: string;
}

export interface WebhookDeliveryRecord {
  webhookName: string;
  deliveryId: string;
  receivedAt: string;
}

/** One move of a task, saved as a whole or not at all. */
export interface TaskStep {
  taskId: string;
  /** Who holds the task's lease. */
  leaseOwner: string;
  /** The task's version when this step was decided. */
  version: number;
  task: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage">>;
  /** The run that starts next, with its first message. */
  run?: { record: RunRecord; message: RunMessageRecord };
  /** The approval to ask for. Its run becomes `paused_on_gate`. */
  gate?: GateRecord;
}

/** Puts a failed or stopped task back to work. */
export interface TaskRetry {
  taskId: string;
  /** The task's version when this was decided. */
  version: number;
  scopeStack: ScopeFrame[];
  budget?: TaskBudget;
  retriedAt: string;
  /** Approvals to open again that the task was stopped at. */
  reopen?: Array<{ gateId: string; runId: string }>;
  /** Whether there's nothing to do until someone answers an approval. */
  waits?: boolean;
  /** Pushes the run's work again. With `requeue`, the run does that itself. */
  push?: { runId: string; gitOutcome: RunGitOutcome; requeue: boolean };
}


/** A user account stored by the Better Auth adapter. */
export interface AuthUserRecord {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
  role: "admin" | "member" | "operator" | "viewer";
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthInvitationRecord {
  id: string;
  email: string;
  /** Target role in the invited scope: instance admin/member, org owner/admin/member, team admin/member, workspace owner/editor/viewer. */
  role: string;
  scope: InvitationScope;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  tokenHash: string;
  invitedBy?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  revokedAt?: string;
  createdAt: string;
}

export interface PersonalApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  expiresAt?: string;
}

/** The Drizzle database handle Better Auth's drizzle adapter needs. */
export interface BetterAuthDatabaseHandle {
  provider: "sqlite" | "pg";
  db: unknown;
  schema: Record<string, unknown>;
}

export interface AuthInvitationInput {
  id?: string;
  email: string;
  role: string;
  scope?: InvitationScope;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  tokenHash: string;
  invitedBy?: string;
  expiresAt?: string;
  createdAt?: string;
}

// ---------------------------------------------------------------------------
// Multi-tenant organizations, teams, workspaces and memberships
// ---------------------------------------------------------------------------

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  logo?: string;
  metadata?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationMemberRecord {
  id: string;
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  createdAt: string;
  /** Enriched by API responses for member lists. */
  name?: string;
  email?: string;
}

export interface TeamRecord {
  id: string;
  name: string;
  organizationId: string;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberRecord {
  id: string;
  teamId: string;
  userId: string;
  role: TeamRole;
  createdAt: string;
  organizationId?: string;
  /** Enriched by API responses for member lists. */
  name?: string;
  email?: string;
}

export interface WorkspaceMemberRecord {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: string;
  updatedAt: string;
  /** Enriched by API responses for member lists. */
  name?: string;
  email?: string;
}

export interface OrganizationSettingsRecord {
  organizationId: string;
  settings: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface TenancyStore {
  listOrganizations(): Promise<OrganizationRecord[]>;
  getOrganization(id: string): Promise<OrganizationRecord | null>;
  getOrganizationBySlug(slug: string): Promise<OrganizationRecord | null>;
  createOrganization(input: {
    id?: string;
    name: string;
    slug: string;
    logo?: string;
    metadata?: string;
    createdAt?: string;
    updatedAt?: string;
  }): Promise<OrganizationRecord>;
  updateOrganization(
    id: string,
    patch: Partial<Pick<OrganizationRecord, "name" | "slug" | "logo" | "metadata" | "updatedAt">>,
  ): Promise<OrganizationRecord | null>;
  deleteOrganization(id: string): Promise<boolean>;

  listOrganizationMembers(organizationId: string): Promise<OrganizationMemberRecord[]>;
  getOrganizationMember(organizationId: string, userId: string): Promise<OrganizationMemberRecord | null>;
  addOrganizationMember(
    organizationId: string,
    userId: string,
    role: OrganizationRole,
  ): Promise<OrganizationMemberRecord>;
  updateOrganizationMember(
    organizationId: string,
    userId: string,
    role: OrganizationRole,
  ): Promise<OrganizationMemberRecord | null>;
  removeOrganizationMember(organizationId: string, userId: string): Promise<boolean>;
  listOrganizationMembershipsForUser(userId: string): Promise<OrganizationMemberRecord[]>;

  getOrganizationSettings(organizationId: string): Promise<OrganizationSettingsRecord>;
  saveOrganizationSettings(
    organizationId: string,
    settings: Record<string, unknown>,
  ): Promise<OrganizationSettingsRecord>;

  getOrganizationFactorySettings(
    organizationId: string,
  ): Promise<OrganizationFactorySettingsRecord>;
  saveOrganizationFactorySettings(
    organizationId: string,
    patch: {
      allowTeamFactoryOverride?: boolean;
      defaultFactory?: FactoryConfigRecord | null;
      updatedAt?: string;
    },
  ): Promise<OrganizationFactorySettingsRecord>;

  getTeamFactoryOverride(teamId: string): Promise<TeamFactoryOverrideRecord | null>;
  saveTeamFactoryOverride(
    teamId: string,
    organizationId: string,
    patch: { factory?: FactoryConfigRecord | null; updatedAt?: string },
  ): Promise<TeamFactoryOverrideRecord>;

  listTeams(organizationId?: string): Promise<TeamRecord[]>;
  getTeam(id: string): Promise<TeamRecord | null>;
  createTeam(input: {
    id?: string;
    name: string;
    organizationId: string;
    createdAt?: string;
    updatedAt?: string;
  }): Promise<TeamRecord>;
  updateTeam(id: string, patch: Partial<Pick<TeamRecord, "name" | "updatedAt">>): Promise<TeamRecord | null>;
  deleteTeam(id: string): Promise<boolean>;

  listTeamMembers(teamId: string): Promise<TeamMemberRecord[]>;
  getTeamMember(teamId: string, userId: string): Promise<TeamMemberRecord | null>;
  addTeamMember(teamId: string, userId: string, role: TeamRole): Promise<TeamMemberRecord>;
  updateTeamMember(teamId: string, userId: string, role: TeamRole): Promise<TeamMemberRecord | null>;
  removeTeamMember(teamId: string, userId: string): Promise<boolean>;
  listTeamMembershipsForUser(userId: string): Promise<TeamMemberRecord[]>;

  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRecord[]>;
  getWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRecord | null>;
  addWorkspaceMember(
    workspaceId: string,
    userId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord>;
  updateWorkspaceMember(
    workspaceId: string,
    userId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord | null>;
  removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean>;
  listWorkspaceMembershipsForUser(userId: string): Promise<WorkspaceMemberRecord[]>;

  setRunOwner(runId: string, ownerUserId: string | null): Promise<void>;
  setTaskOwner(taskId: string, ownerUserId: string | null): Promise<void>;
  assignUnownedRuns(workspaceId: string, ownerUserId: string): Promise<number>;
  assignUnownedTasks(workspaceId: string, ownerUserId: string): Promise<number>;
}

export interface PersonalApiKeyInput {
  id?: string;
  userId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  createdAt?: string;
  expiresAt?: string;
}

/**
 * Account, invitation and personal API key storage. Implemented by both SQLite and PostgreSQL
 * StateStores so authentication behaves the same on every deployment.
 */
export interface AuthStore {
  getBetterAuthDatabase(): BetterAuthDatabaseHandle;
  countUsers(): Promise<number>;
  listUsers(): Promise<AuthUserRecord[]>;
  getUser(id: string): Promise<AuthUserRecord | null>;
  getUserByEmail(email: string): Promise<AuthUserRecord | null>;
  updateAuthUser(
    id: string,
    patch: Partial<Pick<AuthUserRecord, "name" | "email" | "role" | "disabled" | "updatedAt">>,
  ): Promise<AuthUserRecord | null>;
  deleteAuthUser(id: string): Promise<boolean>;

  createInvitation(input: AuthInvitationInput): Promise<AuthInvitationRecord>;
  listInvitations(): Promise<AuthInvitationRecord[]>;
  getInvitation(id: string): Promise<AuthInvitationRecord | null>;
  getInvitationByTokenHash(tokenHash: string): Promise<AuthInvitationRecord | null>;
  acceptInvitation(id: string, userId: string, acceptedAt: string): Promise<boolean>;
  revokeInvitation(id: string, revokedAt: string): Promise<boolean>;
  updateInvitationToken(
    id: string,
    tokenHash: string,
    expiresAt: string | undefined,
  ): Promise<AuthInvitationRecord | null>;

  createPersonalApiKey(input: PersonalApiKeyInput): Promise<PersonalApiKeyRecord>;
  listPersonalApiKeys(userId: string): Promise<PersonalApiKeyRecord[]>;
  findPersonalApiKeyByHash(keyHash: string): Promise<PersonalApiKeyRecord | null>;
  touchPersonalApiKey(id: string, lastUsedAt: string): Promise<void>;
  revokePersonalApiKey(id: string, userId: string, revokedAt: string): Promise<boolean>;
}

export interface StateStore {
  readonly id: string;
  /** Changes nothing if there is a snapshot with this id. */
  saveSnapshot(snapshot: FactorySnapshotRecord): Promise<void>;
  getSnapshot(id: string): Promise<FactorySnapshotRecord | null>;

  createTask(task: Omit<TaskRecord, "version">): Promise<void>;
  getTask(id: string): Promise<TaskRecord | null>;
  listTasks(limit?: number): Promise<TaskRecord[]>;
  updateTask(id: string, patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>): Promise<void>;
  /**
   * Leases one unfinished task that nobody is working on: its lease has run out, or it has none, no
   * run of it has a live lease, and it hasn't changed for `leaseTtlMs`. Includes a task still
   * marked as waiting although its approval has been answered. Two callers never get the same task.
   */
  claimNextRunnableTask(leaseOwner: string, leaseTtlMs: number): Promise<TaskRecord | null>;
  /**
   * Takes the lease on an unfinished task, which makes it "running". Returns false, and changes
   * nothing, if someone holds it.
   */
  leaseTask(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  /**
   * Returns false, and changes nothing, once the task has ended, waits, or isn't `leaseOwner`'s any
   * more. A `leaseTtlMs` of 0 lets anyone claim the task at once.
   */
  renewTaskLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  /**
   * Saves a step in one transaction. Returns false, and changes nothing, if the lease went to
   * someone else or the task isn't at `version` any more. A task with several approvals only starts
   * to wait if none of them has been answered by now. Otherwise it stays "running", with its lease.
   */
  commitTaskStep(step: TaskStep): Promise<boolean>;
  /**
   * Stops an unfinished task in one transaction: the task ends as "cancelled", its open approvals
   * expire, and all its runs and their child runs are asked to stop, or end if they were queued.
   * Returns the runs this changed, or null if it changed nothing, because the task had ended or
   * its latest run has `gitOutcome.pushStarted` without `pushed`.
   */
  stopTask(id: string, stoppedAt: string): Promise<RunRecord[] | null>;
  /**
   * Saves a retry in one transaction, after which anyone can lease the task at once. Returns false,
   * and changes nothing, if the task isn't at `version`, has an unfinished run, or neither has ended
   * nor waits for an approval.
   */
  retryTask(retry: TaskRetry): Promise<boolean>;

  createSession(session: TaskSessionRecord): Promise<void>;
  getSession(id: string): Promise<TaskSessionRecord | null>;
  /**
   * Updates the resumable state of a session. Returns the updated record, or null if it doesn't
   * exist.
   */
  updateSession(
    id: string,
    patch: Partial<
      Pick<
        TaskSessionRecord,
        "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt"
      >
    >,
  ): Promise<TaskSessionRecord | null>;
  /** The task's sessions, oldest first. */
  listSessionsForTask(taskId: string): Promise<TaskSessionRecord[]>;

  createRun(run: RunRecord): Promise<void>;
  getRun(id: string): Promise<RunRecord | null>;
  listRuns(filter?: RunListFilter): Promise<RunRecord[]>;
  updateRun(id: string, patch: Partial<RunRecord>): Promise<void>;
  listRunsForTask(taskId: string): Promise<RunRecord[]>;
  /** The task's runs, their child runs, and so on down, in no particular order. */
  listRunTree(taskId: string): Promise<RunRecord[]>;
  /**
   * Leases the oldest queued run that is free to start. A Blueprint task starts its own stages, so
   * a run of one is only free once the task has ended, when it holds a reply. A child run isn't
   * free while its parent may have lost its server. Pass `parentRunIds` to look only at the child
   * runs of those runs, and `exceptRepos` to pass over runs whose factory came from these repos, as
   * named by `getRepoKey`.
   */
  claimNextRunnableRun(
    leaseOwner: string,
    leaseTtlMs: number,
    filter?: { parentRunIds?: string[]; exceptRepos?: string[] },
  ): Promise<RunRecord | null>;
  /** Leases this run. Returns false if it isn't queued any more. */
  claimRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  /** Queues an ended run again, without its error or the request to stop it. */
  requeueRun(id: string): Promise<void>;
  /**
   * Leases a run whose server stopped while it was "running" or "cancelling", unless it belongs to
   * an unfinished Blueprint task, which takes care of its own. This ends the run's access token.
   *
   * The lease is only for deciding what becomes of the run, and is half as long as usual. Working
   * runs renew theirs well before that, so a run with half a lease or less may have lost its
   * server. Its child runs aren't handed out until that is settled, except to stop them.
   *
   * A run that an earlier version started without a lease is only handed out if someone stopped it
   * or `runId` asks for it, and after a whole lease without an update.
   */
  claimCutOffRun(leaseOwner: string, leaseTtlMs: number, runId?: string): Promise<RunRecord | null>;
  /**
   * Queues a run from `claimCutOffRun` again. Returns false, and changes nothing, if someone else
   * holds its lease or asked for it to stop.
   */
  restartRun(id: string, leaseOwner: string, restartedMessageId?: string): Promise<boolean>;
  renewRunLease(runId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  requestRunCancel(runId: string, requestedAt: string): Promise<RunRecord | null>;

  appendRunMessage(msg: Omit<RunMessageRecord, "id" | "seq">): Promise<RunMessageRecord>;
  listRunMessages(runId: string): Promise<RunMessageRecord[]>;
  updateRunMessage(id: string, patch: Partial<RunMessageRecord>): Promise<void>;

  createGate(gate: GateRecord): Promise<void>;
  getGate(id: string): Promise<GateRecord | null>;
  listOpenGates(): Promise<GateRecord[]>;
  listGatesForTask(taskId: string): Promise<GateRecord[]>;
  /** Answers an open approval and lets its task go on. Returns false if it isn't open any more. */
  answerGate(
    id: string,
    answer: { responseAnswer: string; responseNote?: string; answeredBy?: string; answeredAt: string },
  ): Promise<boolean>;

  createUserQuestion(question: UserQuestionRecord): Promise<void>;
  getUserQuestion(id: string): Promise<UserQuestionRecord | null>;
  listUserQuestions(filter?: {
    runId?: string;
    taskId?: string;
    workspaceId?: string;
    status?: UserQuestionRecord["status"];
  }): Promise<UserQuestionRecord[]>;
  /** Answers an open user question. Returns false if it isn't open any more. */
  answerUserQuestion(
    id: string,
    answer: { answers: UserQuestionAnswer[]; answeredBy?: string; answeredAt: string },
  ): Promise<boolean>;

  /**
   * Adds to what the factory of a repo spent on a day, such as "2026-12-31", and returns that day's
   * total. `repo` is named by `getRepoKey`. Add 0 to only read it.
   */
  addRepoSpending(repo: string, day: string, costUsd: number): Promise<number>;
  /**
   * Adds to what the server's own model requests used for a task, or for a run without one, and
   * returns the total. Add nothing to only read it, and less than nothing to correct it.
   */
  addServerModelUsage(
    workId: string,
    usage: { tokens: number; costUsd: number },
  ): Promise<{ tokens: number; costUsd: number }>;

  appendEvent(event: Omit<EventRecord, "id" | "seq">): Promise<EventRecord>;
  listEvents(filter: { taskId?: string; runId?: string; stageName?: string; afterSeq?: number }): Promise<EventRecord[]>;

  /** Also forgets that the scorer had no score for the same run, or for the task if there's no run. */
  saveScore(score: ScoreRecord): Promise<void>;
  listScoresForTask(taskId: string): Promise<ScoreRecord[]>;
  listScoresForRun(runId: string): Promise<ScoreRecord[]>;
  /** Replaces what an earlier try of the scorer left for the same run or task. */
  saveMissingScore(missing: MissingScoreRecord): Promise<void>;
  listMissingScores(filter: { taskId: string } | { runId: string }): Promise<MissingScoreRecord[]>;

  postMailboxMessage(msg: Omit<RunMailboxMessage, "id">): Promise<RunMailboxMessage>;
  listMailboxMessages(runId: string): Promise<RunMailboxMessage[]>;
  markMailboxRead(id: string, readAt: string): Promise<void>;

  createBenchmarkRun(run: BenchmarkRunRecord): Promise<void>;
  updateBenchmarkRun(id: string, patch: Partial<BenchmarkRunRecord>): Promise<void>;
  getBenchmarkRun(id: string): Promise<BenchmarkRunRecord | null>;
  listBenchmarkRuns(limit?: number): Promise<BenchmarkRunRecord[]>;
  saveBenchmarkTrial(trial: BenchmarkTrialRecord): Promise<void>;
  listBenchmarkTrials(benchmarkRunId: string): Promise<BenchmarkTrialRecord[]>;

  /**
   * Atomically records a webhook/schedule delivery ID for idempotency.
   * Returns true if newly recorded (caller should process), false if already seen (duplicate).
   */
  recordWebhookDelivery(webhookName: string, deliveryId: string): Promise<boolean>;

  /** Something the server decided for itself on an earlier start, or null. */
  getSetting(name: string): Promise<string | null>;
  /** Saves the value unless there is one already, and returns the one that's saved. */
  saveSettingOnce(name: string, value: string): Promise<string>;

  /** Lists recent recorded webhook deliveries (most recent first). */
  listWebhookDeliveries?(limit?: number): Promise<WebhookDeliveryRecord[]>;

  createWorkspace(
    workspace: Omit<WorkspaceRecord, "version" | "wakeCountWindow" | "kind"> & { wakeCountWindow?: number; kind?: WorkspaceKind },
  ): Promise<WorkspaceRecord>;
  getWorkspace(id: string): Promise<WorkspaceRecord | null>;
  listWorkspaces(filter?: WorkspaceListFilter): Promise<WorkspaceRecord[]>;
  /**
   * Updates a workspace and increments `version`. When `expectedVersion` is provided, returns
   * `null` without modifying the row if the workspace does not exist or its version does not match.
   */
  updateWorkspace(
    id: string,
    patch: WorkspaceUpdatePatch,
    expectedVersion?: number,
  ): Promise<WorkspaceRecord | null>;
  deleteWorkspace?(id: string): Promise<boolean>;

  appendWorkspaceMessage(
    msg: Omit<WorkspaceMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<WorkspaceMessageRecord>;
  listWorkspaceMessages(
    workspaceId: string,
    options?: { limit?: number; afterSeq?: number; userId?: string },
  ): Promise<WorkspaceMessageRecord[]>;

  /** Per-(user, workspace) private Factory Manager context (preferences + rolling summary). */
  getWorkspaceUserContext?(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceUserContextRecord | null>;
  saveWorkspaceUserContext?(
    workspaceId: string,
    userId: string,
    patch: WorkspaceUserContextPatch,
  ): Promise<WorkspaceUserContextRecord>;
  /** Moves legacy unscoped workspace messages/events/summary to the workspace owner's private context. */
  assignWorkspacePrivateDataToUser?(workspaceId: string, userId: string): Promise<void>;

  /**
   * Enqueues a coordinator wake event. When `dedupeKey` is non-empty and an event with the same
   * `(workspaceId, dedupeKey)` already exists, returns `null` without inserting a duplicate.
   */
  enqueueCoordinatorEvent(
    event: Omit<
      CoordinatorEventRecord,
      "id" | "status" | "attempts" | "availableAt" | "processedAt"
    > & {
      id?: string;
      availableAt?: string;
    },
  ): Promise<CoordinatorEventRecord | null>;
  listCoordinatorEvents(
    workspaceId: string,
    options?: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number },
  ): Promise<CoordinatorEventRecord[]>;
  /**
   * Atomically leases one active workspace with ready wake events (`availableAt <= now`) and
   * marks those events as `processing`. Two concurrent callers never claim the same workspace.
   */
  claimNextCoordinatorBatch(
    leaseOwner: string,
    leaseTtlMs: number,
    options?: { nowIso?: string; maxEvents?: number },
  ): Promise<CoordinatorEventBatch | null>;
  completeCoordinatorEvents(
    eventIds: string[],
    outcome:
      | { status: "done"; processedAt?: string }
      | { status: "failed"; errorMessage: string; retryAt?: string; processedAt?: string },
  ): Promise<void>;
  renewWorkspaceLease(workspaceId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  releaseWorkspaceLease(workspaceId: string, leaseOwner: string): Promise<boolean>;

  attachRunToWorkspace(runId: string, workspaceId: string | null): Promise<RunRecord | null>;
  attachTaskToWorkspace(taskId: string, workspaceId: string | null): Promise<TaskRecord | null>;
  listTasksForWorkspace(workspaceId: string, limit?: number): Promise<TaskRecord[]>;

  createProjectTask(input: ProjectTaskCreateInput): Promise<ProjectTaskRecord>;
  /** Looks up a project task by `id` or `taskKey` (e.g. `DF-1`) within the workspace. */
  getProjectTask(workspaceId: string, taskIdOrKey: string): Promise<ProjectTaskRecord | null>;
  listProjectTasks(
    workspaceId: string,
    filter?: ProjectTaskListFilter,
  ): Promise<ProjectTaskRecord[]>;
  /**
   * Updates a project task and increments `version`. Returns `null` when the task does not exist.
   * Throws `VersionConflictError` when `expectedVersion` does not match the current row.
   */
  updateProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    patch: ProjectTaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<ProjectTaskRecord | null>;
  /**
   * Deletes a project task. Returns `false` when the task does not exist.
   * Throws `VersionConflictError` when `expectedVersion` does not match the current row.
   */
  deleteProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean>;

  /**
   * Creates or updates a workspace Library document and appends a revision row atomically.
   * Throws `VersionConflictError` when `expectedVersion` or `expectedEtag` fails to match.
   */
  upsertProjectDocument(
    input: ProjectDocumentUpsertInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
    created: boolean;
  }>;
  getProjectDocument(workspaceId: string, documentId: string): Promise<ProjectDocumentRecord | null>;
  getProjectDocumentByPath(workspaceId: string, path: string): Promise<ProjectDocumentRecord | null>;
  listProjectDocuments(
    workspaceId: string,
    filter?: ProjectDocumentListFilter,
  ): Promise<ProjectDocumentRecord[]>;
  /** Returns aggregate file count and total byte size of active Library documents in a workspace. */
  getProjectDocumentUsage?(workspaceId: string): Promise<{ fileCount: number; totalBytes: number }>;
  /**
   * Deletes a workspace Library document (and cascades its revisions). Returns `null` if not found.
   * Throws `VersionConflictError` when `expectedVersion` or `expectedEtag` fails to match.
   */
  deleteProjectDocument(
    workspaceId: string,
    target: { id?: string; path?: string },
    options?: { expectedVersion?: number; expectedEtag?: string },
  ): Promise<ProjectDocumentRecord | null>;
  listProjectDocumentRevisions(
    workspaceId: string,
    documentId: string,
    options?: { limit?: number },
  ): Promise<ProjectDocumentRevisionRecord[]>;
  getProjectDocumentRevision(
    workspaceId: string,
    documentId: string,
    version: number,
  ): Promise<ProjectDocumentRevisionRecord | null>;
  /**
   * Rolls back a document to a prior revision by appending a new monotonic revision pointing to
   * that revision's blob (preserving full revision history). Returns `null` if the document or
   * target revision does not exist. Throws `VersionConflictError` on stale `expectedVersion`/`expectedEtag`.
   */
  rollbackProjectDocument(
    input: ProjectDocumentRollbackInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
  } | null>;
  /** Accounts, invitations and personal API keys (present on SQLite and PostgreSQL stores). */
  auth?: AuthStore;
  /** Organizations, teams, workspace membership and tenancy migrations. */
  tenancy?: TenancyStore;
}

// ---------------------------------------------------------------------------
// 6. GateNotifier & TriggerIngress
// ---------------------------------------------------------------------------

export interface TaskSummary {
  id: string;
  factoryName: string;
  prompt: string;
  status: TaskStatus;
}

export interface GateNotifier {
  readonly id: string;
  notifyGateOpened(gate: GateRecord, task: TaskSummary): Promise<void>;
  notifyGateResolved?(gate: GateRecord, task: TaskSummary): Promise<void>;
}

export interface IncomingHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  rawBody: Uint8Array;
}

export interface NormalizedTriggerEvent {
  provider: string;
  event: string;
  deliveryId?: string;
  payload: Record<string, unknown>;
}

export interface TriggerIngress {
  readonly provider: string;
  verifyAndNormalize(req: IncomingHttpRequest): Promise<NormalizedTriggerEvent | null>;
}

// ---------------------------------------------------------------------------
// 7. CodeForgeAdapter (GitHub, GitLab, Azure DevOps, Origin, Bitbucket)
// ---------------------------------------------------------------------------

export interface CreatePullRequestInput {
  owner: string;
  repo: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface PullRequestResult {
  number: number;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
}

export interface CodeForgeAdapter {
  readonly forge: "github" | "gitlab" | "azure-devops" | "origin" | "bitbucket";
  /**
   * The forge's address, such as `https://github.com`. Git only gets the headers below for
   * repositories with this scheme, host and port.
   */
  readonly webBaseUrl: string;
  getCloneUrl(owner: string, repo: string): string;
  resolveGitAuthHeaders(scope: SecretScope): Promise<Record<string, string>>;
  /**
   * The host's own name for a repo. Hosts still answer to a renamed repo's old name, so without this
   * one repo can pass for two. Null if the host doesn't say.
   */
  getRepoName?(
    owner: string,
    repo: string,
    scope: SecretScope,
  ): Promise<{ owner: string; name: string } | null>;
  createOrUpdatePullRequest(
    input: CreatePullRequestInput,
    scope: SecretScope,
  ): Promise<PullRequestResult>;
  postPullRequestComment?(input: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
  }): Promise<{ url?: string }>;
}
