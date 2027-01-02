import type {
  CompiledFactory,
  HookSource,
  McpServerEntry,
  NetworkPolicy,
  ResolvedRunner,
  ResolvedSkill,
} from "@deepagentsdk/factory-spec";
import type { ExecStreamChunk, NormalizedEvent, UsageMetrics } from "./events.ts";
import type { PageCursor } from "./pagination.ts";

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
  blueprintRunId?: string;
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
  blueprintRunId?: string;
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

export type BlueprintRunStatus =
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
  /** The Blueprint Run session that owns this scope's conversation. */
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

/** What a whole Blueprint Run may use, with all its child runs. Without a value, that isn't limited. */
export interface TaskBudget {
  /** Input and output tokens. */
  maxTaskTokens?: number;
  maxTaskCostUsd?: number;
}

/** Saved admin budget overrides (Settings → Budgets & Limits). */
export interface BudgetSettingsOverrides {
  agentRun?: { maxRunTokens?: number; maxRunCostUsd?: number };
  blueprintRun?: { maxTaskTokens?: number; maxTaskCostUsd?: number };
  repos?: { maxTaskTokens?: number; maxTaskCostUsd?: number; maxDayCostUsd?: number };
}

/** Durable saved budget overrides with optimistic version metadata. */
export interface SavedBudgetSettingsRecord extends BudgetSettingsOverrides {
  version: number;
  updatedAt: string;
  updatedBy?: string;
}

export interface BudgetSettingsSaveInput {
  /** `null` asserts that no saved overrides exist yet. */
  expectedVersion: number | null;
  overrides: BudgetSettingsOverrides;
  updatedAt: string;
  updatedBy?: string;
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

/** Where the Factory definition a Task, Run or Factory resolved to came from. */
export type FactoryResolutionSource =
  | "repo"
  | "factory"
  | "team"
  | "organization"
  | "instance";

/**
 * Why a Task, Run or Factory uses a particular Factory definition. Pinned alongside the saved
 * Factory snapshot so later organization/team definition changes do not rewrite history.
 */
export interface FactoryResolution {
  source: FactoryResolutionSource;
  reason: string;
  factoryName: string;
  /** Saved snapshot id of the Factory definition version that was pinned. */
  factorySnapshotId?: string;
  organizationId?: string;
  teamId?: string;
  factoryId?: string;
  definitionMode?: FactoryDefinitionMode;
  definitionName?: string;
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
 * A validated Open Factory Spec Factory definition stored for an organization default or a team
 * override. Files are relative to the Factory definition root (`factory.yaml`, `workers/...`). The
 * snapshot id is the deterministic `saveFactoryVersion` id saved whenever the definition changes.
 */
export interface FactoryDefinitionConfig {
  factoryName: string;
  files: Record<string, string>;
  snapshotId: string;
  updatedAt: string;
  updatedByUserId?: string;
}
/** @deprecated Use FactoryDefinitionConfig. */
export type FactoryConfigRecord = FactoryDefinitionConfig;

export interface OrganizationFactorySettingsRecord {
  organizationId: string;
  /** Whether teams in this organization may define their own Factory definition override. */
  allowTeamDefinitionOverride: boolean;
  defaultFactoryDefinition: FactoryDefinitionConfig | null;
  /** @deprecated Alias of allowTeamDefinitionOverride. */
  allowTeamFactoryOverride: boolean;
  /** @deprecated Alias of defaultFactoryDefinition. */
  defaultFactory: FactoryDefinitionConfig | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamFactoryOverrideRecord {
  teamId: string;
  organizationId: string;
  factoryDefinition: FactoryDefinitionConfig | null;
  /** @deprecated Alias of factoryDefinition. */
  factory: FactoryDefinitionConfig | null;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentRef {
  /** Factory Library document path under `media/attachments/` (e.g. `media/attachments/<uuid>.png`). */
  path: string;
  /** `image/png`, `image/jpeg`, `image/webp`, or `image/gif`. */
  contentType: string;
  sizeBytes: number;
  filename?: string;
}

export interface BlueprintRunRecord {
  id: string;
  snapshotId: string;
  /** Optional Factory this Blueprint Run belongs to. */
  factoryId?: string;
  /** Missing when the task uses the server's own factory. */
  definitionSource?: FactorySource;
  /** Which repo/Factory/team/organization/instance Factory definition this Blueprint Run pinned. */
  factoryResolution?: FactoryResolution;
  triggerSource: string;
  triggerPayload?: Record<string, unknown>;
  prompt: string;
  attachments?: AttachmentRef[];
  status: BlueprintRunStatus;
  scopeStack: ScopeFrame[];
  /** Why the task failed, when none of its runs can say. */
  errorMessage?: string;
  /** Final or stage pull request URL, derived from its runs when exposed by the API. */
  prUrl?: string;
  /** Pull request references produced by its runs, derived when exposed by the API. */
  prRefs?: TaskPrRef[];
  /** What this task may use, where that differs from the server's limits. */
  budget?: TaskBudget;
  /** When someone last retried it. Stages from before that don't count towards the stage limit. */
  retriedAt?: string;
  /** An unpublished start cannot execute or retry, even after a stop or lease transfer. */
  awaitingTaskCreation?: boolean;
  /** Goes up by one with every step that `StateStore.commitBlueprintRunStep` saves, and with a stop or retry. */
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
export interface BlueprintRunSessionRecord {
  id: string;
  blueprintRunId: string;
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

export type RunKind = "agent" | "blueprint";

export interface RunRecord {
  id: string;
  /** API discriminator for a Cloud Agent Run. Not persisted as a column. */
  kind?: "agent";
  /** Present for Factory Blueprint runs; omitted for standalone Cloud Agent Runs. */
  blueprintRunId?: string;
  /** Optional Factory Manager workspace this run belongs to. */
  factoryId?: string;
  parentRunId?: string;
  /** The task session (worker conversation) this run belongs to. */
  sessionId?: string;
  scopePath: string[];
  stageName?: string;
  title?: string;
  triggerSource?: string;
  externalRef?: string;
  definitionName?: string;
  /**
   * The saved factory this run started with. Blueprint stages don't have it, because they use the
   * one of their task. Runs from earlier versions get it when they next start.
   */
  factorySnapshotId?: string;
  /** Missing when the run uses the server's own factory. */
  definitionSource?: FactorySource;
  /** Which repo/Factory/team/organization/instance Factory definition this Run pinned. */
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
  attachments?: AttachmentRef[];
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
  factoryId?: string;
  parentRunId?: string;
  externalRef?: string;
  limit?: number;
  /** Keyset cursor from a previous page (`updated_at DESC, id DESC`). */
  cursor?: PageCursor;
}

export type FactoryStatus = "active" | "paused" | "archived";
export type FactoryDefinitionMode = "auto" | "repo" | "server";
export type FactoryKind = "private" | "shared";
export type FactoryMemberRole = "owner" | "manager" | "approver" | "viewer";
export type OrganizationRole = "owner" | "admin" | "member";
export type TeamRole = "admin" | "member";
export type ScopedInvitationTargetType = "organization" | "team" | "factory";

export interface FactoryRecord {
  id: string;
  name: string;
  /** Owning organization. Absent for private standalone factories. */
  organizationId?: string;
  /** Owning team within the organization. Absent for private standalone factories. */
  teamId?: string;
  /** User who owns this factory (the creator, with an explicit owner membership). */
  ownerUserId?: string;
  kind?: FactoryKind;
  goal?: string;
  instructions?: string;
  definitionMode: FactoryDefinitionMode;
  definitionName?: string;
  definitionSource?: FactorySource;
  /** 0..N attached repositories (`[]` for docs/research factories). */
  repos: RunRepoSpec[];
  status: FactoryStatus;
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

export interface FactoryListFilter {
  status?: FactoryStatus | FactoryStatus[];
  /** Exact, case-sensitive factory name match. */
  name?: string;
  organizationId?: string;
  teamId?: string;
  ownerUserId?: string;
  kind?: FactoryKind | FactoryKind[];
  limit?: number;
  /** Keyset cursor from a previous page (`updated_at DESC, id DESC`). */
  cursor?: PageCursor;
}

export interface FactoryUpdatePatch {
  name?: string;
  goal?: string | null;
  instructions?: string | null;
  definitionMode?: FactoryDefinitionMode;
  definitionName?: string | null;
  definitionSource?: FactorySource | null;
  repos?: RunRepoSpec[];
  status?: FactoryStatus;
  organizationId?: string | null;
  teamId?: string | null;
  ownerUserId?: string | null;
  kind?: FactoryKind;
  sessionSummary?: string | null;
  lastWakeAt?: string | null;
  wakeCountWindow?: number;
  wakeWindowStartedAt?: string | null;
  updatedAt?: string;
}

export interface OrganizationRecord {
  id: string;
  name: string;
  slug?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationMemberRecord {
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
  organizationId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberRecord {
  teamId: string;
  userId: string;
  role: TeamRole;
  createdAt: string;
  /** Enriched by API responses for member lists. */
  name?: string;
  email?: string;
}

export interface FactoryMemberRecord {
  factoryId: string;
  userId: string;
  role: FactoryMemberRole;
  createdAt: string;
  /** Enriched by API responses for member lists. */
  name?: string;
  email?: string;
}

export interface ScopedInvitationRecord {
  id: string;
  tokenHash: string;
  email: string;
  targetType: ScopedInvitationTargetType;
  targetId: string;
  role: string;
  invitedBy?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  revokedAt?: string;
  createdAt: string;
}

export type FactoryMessageRole = "user" | "assistant" | "system";

export interface FactoryMessageRecord {
  id: string;
  factoryId: string;
  seq: number;
  role: FactoryMessageRole;
  content: string;
  attachments?: AttachmentRef[];
  /** User whose private Factory Manager conversation this message belongs to. */
  userId?: string;
  toolCalls?: unknown[];
  triggerEventIds?: string[];
  usage?: UsageMetrics;
  createdAt: string;
}

/** Per-(user, Factory) private Factory Manager context: preferences and rolling session summary. */
export interface FactoryUserContextRecord {
  factoryId: string;
  userId: string;
  /** e.g. `privateInstructions`, `includeSharedLibrary`; visible only to this user. */
  preferences: Record<string, unknown>;
  sessionSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FactoryUserContextPatch {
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
  factoryId: string;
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
  factory: FactoryRecord;
  events: CoordinatorEventRecord[];
}

export type TaskStatus =
  | "queued"
  | "in_progress"
  | "needs_you"
  | "in_review"
  | "done"
  | "cancelled";

export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface TaskPrRef {
  url: string;
  number?: number;
  repo?: string;
  title?: string;
  state?: "open" | "draft" | "merged" | "closed";
}

export interface TaskRecord {
  id: string;
  factoryId: string;
  /** Monotonic per-factory key, e.g. `DF-1`, `DF-2`. */
  taskKey: string;
  parentTaskId?: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: TaskPriority;
  tags: string[];
  notes?: string;
  attachments?: AttachmentRef[];
  /** Top-level Run IDs (Agent `run-*` and Blueprint Run `task-*`) linked to this Task. */
  linkedRunIds: string[];
  prRefs: TaskPrRef[];
  /** Which Factory definition this Task resolved and pinned when it was created. */
  factoryResolution?: FactoryResolution;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskCreateInput {
  id?: string;
  factoryId: string;
  parentTaskId?: string;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
  notes?: string;
  attachments?: AttachmentRef[];
  linkedRunIds?: string[];
  /** @deprecated Blueprint Run link alias merged into `linkedRunIds`. */
  linkedBlueprintRunIds?: string[];
  /** @deprecated Legacy Task link alias merged into `linkedRunIds`. */
  linkedTaskIds?: string[];
  prRefs?: TaskPrRef[];
  factoryResolution?: FactoryResolution;
  createdAt: string;
  updatedAt?: string;
}

export interface TaskUpdatePatch {
  parentTaskId?: string | null;
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  tags?: string[];
  notes?: string | null;
  attachments?: AttachmentRef[];
  linkedRunIds?: string[];
  /** @deprecated Blueprint Run link alias mapped into `linkedRunIds`. */
  linkedBlueprintRunIds?: string[];
  /** @deprecated Legacy Task link alias mapped into `linkedRunIds`. */
  linkedTaskIds?: string[];
  prRefs?: TaskPrRef[];
  factoryResolution?: FactoryResolution | null;
  updatedAt?: string;
}

export interface TaskListFilter {
  status?: TaskStatus | TaskStatus[];
  priority?: TaskPriority | TaskPriority[];
  parentTaskId?: string | null;
  tag?: string;
  limit?: number;
  /** Keyset cursor from a previous page (`updated_at DESC, id DESC`). */
  cursor?: PageCursor;
}

export type LibraryDocumentAuthorKind = "human" | "manager" | "foreman" | "worker";

export interface LibraryDocumentRecord {
  id: string;
  factoryId: string;
  /** Normalized workspace-relative taxonomy path (e.g. `MEMORY.md`, `docs/arch.md`). */
  path: string;
  contentType: string;
  /** Content-addressed ArtifactStore key: `factories/<factoryId>/blobs/<sha256>`. */
  blobKey: string;
  sizeBytes: number;
  version: number;
  etag: string;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryDocumentRevisionRecord {
  id: string;
  documentId: string;
  version: number;
  blobKey: string;
  sizeBytes: number;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  createdAt: string;
}

export interface LibraryDocumentUpsertInput {
  id?: string;
  factoryId: string;
  path: string;
  contentType: string;
  blobKey: string;
  sizeBytes: number;
  etag: string;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  /** Optional optimistic version check (`0` asserts create-only). */
  expectedVersion?: number;
  /** Optional optimistic ETag check (e.g. from `If-Match`). */
  expectedEtag?: string;
  nowIso?: string;
}

export interface LibraryDocumentListFilter {
  prefix?: string;
  limit?: number;
  /** Keyset cursor from a previous page (`path ASC, id ASC`). */
  cursor?: PageCursor;
}

export interface LibraryDocumentRollbackInput {
  factoryId: string;
  documentId: string;
  targetVersion: number;
  authorKind: LibraryDocumentAuthorKind;
  authorRunId?: string;
  summary?: string;
  etag?: string;
  expectedVersion?: number;
  expectedEtag?: string;
  nowIso?: string;
}

export type VersionConflictCode =
  | "TASK_VERSION_CONFLICT"
  | "LIBRARY_DOCUMENT_VERSION_CONFLICT";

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
  blueprintRunId: string;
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
  blueprintRunId?: string;
  runId?: string;
  stageName?: string;
  seq: number;
  event: NormalizedEvent;
  ts: string;
}

export interface ScoreRecord {
  id: string;
  blueprintRunId?: string;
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
  blueprintRunId?: string;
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
  blueprintRunId?: string;
  /** The Factory that run belongs to, when it is one. */
  factoryId?: string;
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

// ---------------------------------------------------------------------------
// Dynamic Workflows (jobs, run-scoped dynamic workers, durable steps)
// ---------------------------------------------------------------------------

export type WorkflowJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type WorkflowStepStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";
export type WorkflowStepChanges = "apply" | "none";

/** Display-only declarative graph metadata for a workflow plan (never changes script behavior). */
export type WorkflowPlanGraphNodeKind = "agent" | "verify" | "synthesize" | "loop" | "revise";
export type WorkflowPlanGraphEdgeKind = "next" | "loop" | "revise" | "branch";

export interface WorkflowPlanGraphPhase {
  id: string;
  title: string;
}

export interface WorkflowPlanGraphNode {
  id: string;
  /** Canonical worker name from the plan's `workers` list. */
  worker: string;
  title: string;
  phase?: string;
  kind?: WorkflowPlanGraphNodeKind;
  notes?: string;
}

export interface WorkflowPlanGraphEdge {
  id: string;
  from: string;
  to: string;
  kind?: WorkflowPlanGraphEdgeKind;
  label?: string;
}

export interface WorkflowPlanGraph {
  phases?: WorkflowPlanGraphPhase[];
  nodes: WorkflowPlanGraphNode[];
  edges?: WorkflowPlanGraphEdge[];
}

export interface WorkflowJobLimits {
  /** Most agent() calls (child runs) this job may start. */
  maxAgents?: number;
  /** Most child runs this job may run at once. */
  maxParallel?: number;
}

export interface WorkflowJobRecord {
  id: string;
  parentRunId: string;
  factoryId?: string;
  planRevision: number;
  status: WorkflowJobStatus;
  script: string;
  args: unknown;
  limits: WorkflowJobLimits;
  /** Display-only plan graph metadata, when the foreman declared one. */
  graph?: WorkflowPlanGraph;
  result?: unknown;
  error?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
}

export interface WorkflowJobInput {
  id: string;
  parentRunId: string;
  factoryId?: string;
  planRevision: number;
  status?: WorkflowJobStatus;
  script: string;
  args?: unknown;
  limits?: WorkflowJobLimits;
  graph?: WorkflowPlanGraph;
  createdAt: string;
  updatedAt?: string;
}

export interface WorkflowJobPatch {
  status?: WorkflowJobStatus;
  result?: unknown;
  error?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  updatedAt?: string;
}

export interface WorkflowWorkerRecord {
  id: string;
  jobId: string;
  parentRunId: string;
  name: string;
  /** The validated DynamicWorkerSpec pinned for this job. */
  spec: Record<string, unknown>;
  createdAt: string;
}

export interface WorkflowStepRecord {
  id: string;
  jobId: string;
  parentRunId: string;
  ordinal: number;
  callHash: string;
  workerName: string;
  title?: string;
  /** Plan graph node this call displays under, when provided on `agent()`. */
  nodeId?: string;
  prompt: string;
  schema?: Record<string, unknown>;
  changes: WorkflowStepChanges;
  childRunId?: string;
  status: WorkflowStepStatus;
  result?: unknown;
  error?: string;
  usage?: UsageMetrics;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface WorkflowStepPatch {
  callHash?: string;
  workerName?: string;
  title?: string | null;
  nodeId?: string | null;
  prompt?: string;
  schema?: Record<string, unknown> | null;
  changes?: WorkflowStepChanges;
  childRunId?: string | null;
  status?: WorkflowStepStatus;
  result?: unknown;
  error?: string | null;
  usage?: UsageMetrics | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** A completion and its redacted root-run event share one commit. */
interface WorkflowCompletion {
  finishedAt: string;
  result?: unknown;
  error?: string | null;
  /** Synchronous and side effect free. Live delivery happens after commit. */
  redactEvent?: (event: NormalizedEvent) => NormalizedEvent;
}

export interface WorkflowStepCompletion extends WorkflowCompletion {
  step: Pick<WorkflowStepRecord, "id" | "jobId" | "ordinal" | "callHash">;
  status: "succeeded" | "failed" | "cancelled";
  usage?: UsageMetrics;
  /** Executors must still own the job. Explicit cancellation can come from another server. */
  leaseOwner?: string;
}

export type WorkflowJobCompletion = WorkflowCompletion & { jobId: string } & (
  | { status: "completed" | "failed"; leaseOwner: string }
  | { status: "cancelled"; leaseOwner?: never }
);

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

// ---------------------------------------------------------------------------
// Factory Schedules (cron jobs)
// ---------------------------------------------------------------------------

export type FactoryScheduleKind = "agent" | "blueprint";

/** Launch configuration stored on a Factory Schedule; validated again when it fires. */
export interface FactoryScheduleLaunch {
  prompt: string;
  title?: string;
  repo?: RunRepoSpec;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  runner?: string;
  startStage?: string;
  budget?: TaskBudget | { maxRunTokens?: number; maxRunCostUsd?: number };
}

export interface FactoryScheduleRecord {
  /** Stable schedule id (`sched_<hex>`). */
  id: string;
  factoryId: string;
  name: string;
  description?: string;
  /** 5-field UTC cron expression (`minute hour day-of-month month day-of-week`). */
  cron: string;
  enabled: boolean;
  kind: FactoryScheduleKind;
  launch: FactoryScheduleLaunch;
  lastRunAt?: string;
  lastRunId?: string;
  lastError?: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  /** Computed on read: the next UTC fire time, or null when the expression never fires. */
  nextRunAt?: string | null;
}

export interface FactoryScheduleInput {
  id: string;
  factoryId: string;
  name: string;
  description?: string;
  cron: string;
  enabled?: boolean;
  kind: FactoryScheduleKind;
  launch: FactoryScheduleLaunch;
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface FactorySchedulePatch {
  name?: string;
  description?: string | null;
  cron?: string;
  enabled?: boolean;
  kind?: FactoryScheduleKind;
  launch?: FactoryScheduleLaunch;
  lastRunAt?: string | null;
  lastRunId?: string | null;
  lastError?: string | null;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// Outbound Webhook Notifications
// ---------------------------------------------------------------------------

export type NotificationKind = "t3code" | "teams" | "generic";
export type NotificationFormat = "t3code" | "teams" | "generic";

export type NotificationEventType =
  | "run_updated"
  | "blueprint_run_created"
  | "blueprint_run_updated"
  | "task_updated"
  | "gate_opened"
  | "gate_answered"
  | "question_opened"
  | "question_answered"
  | "library_document_updated"
  | "factory_updated"
  | "scores_updated"
  | "notification.test";

export interface NotificationSubscriptionRecord {
  id: string;
  factoryId: string;
  kind: NotificationKind;
  name: string;
  url: string;
  /** AEAD ciphertext, or null when the destination has no signing secret (Teams). */
  secretCiphertext?: string | null;
  /** Last 4 characters of the plaintext secret, for display only. */
  secretLast4?: string | null;
  events: string[];
  format: NotificationFormat;
  enabled: boolean;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationSubscriptionInput {
  id: string;
  factoryId: string;
  kind: NotificationKind;
  name: string;
  url: string;
  secretCiphertext?: string | null;
  secretLast4?: string | null;
  events: string[];
  format: NotificationFormat;
  enabled?: boolean;
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface NotificationSubscriptionPatch {
  name?: string;
  url?: string;
  secretCiphertext?: string | null;
  secretLast4?: string | null;
  events?: string[];
  enabled?: boolean;
  updatedAt?: string;
}

export type NotificationDeliveryStatus =
  | "pending"
  | "delivering"
  | "delivered"
  | "failed"
  | "dead";

export interface NotificationDeliveryRecord {
  id: string;
  subscriptionId: string;
  factoryId: string;
  eventId: string;
  eventType: string;
  /** Redacted rendered body (the exact JSON sent for the destination format). */
  payloadJson: string;
  status: NotificationDeliveryStatus;
  attempt: number;
  httpStatus?: number | null;
  error?: string | null;
  responseMs?: number | null;
  nextAttemptAt?: string | null;
  createdAt: string;
  deliveredAt?: string | null;
}

export interface NotificationDeliveryInput {
  id: string;
  subscriptionId: string;
  factoryId: string;
  eventId: string;
  eventType: string;
  payloadJson: string;
  status?: NotificationDeliveryStatus;
  attempt?: number;
  httpStatus?: number | null;
  error?: string | null;
  responseMs?: number | null;
  nextAttemptAt?: string | null;
  createdAt: string;
  deliveredAt?: string | null;
}

export interface NotificationDeliveryFailure {
  attempt: number;
  status: "failed" | "dead";
  httpStatus?: number | null;
  error?: string | null;
  responseMs?: number | null;
  nextAttemptAt?: string | null;
}

export interface NotificationDeliveryCompletion {
  httpStatus?: number | null;
  responseMs?: number | null;
  deliveredAt: string;
}

/**
 * Canonical outbound event delivered to external notification subscribers.
 * Uses the same vocabulary as the schema=2 Control Plane SSE stream.
 */
export interface CanonicalOutboundEvent {
  id: string;
  type: NotificationEventType;
  occurredAt: string;
  factoryId: string;
  sequence: number;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Security Audit Log
// ---------------------------------------------------------------------------

export interface AuditEventRecord {
  id: string;
  timestamp: string;
  actorUserId?: string;
  actorName?: string;
  actorEmail?: string;
  actorRole?: string;
  action: string;
  targetType: string;
  targetId?: string;
  factoryId?: string;
  organizationId?: string;
  teamId?: string;
  metadata: Record<string, unknown>;
  userAgent?: string;
}

export interface AuditEventInput {
  id?: string;
  timestamp?: string;
  actorUserId?: string;
  actorName?: string;
  actorEmail?: string;
  actorRole?: string;
  action: string;
  targetType: string;
  targetId?: string;
  factoryId?: string;
  organizationId?: string;
  teamId?: string;
  metadata?: Record<string, unknown>;
  userAgent?: string;
}

export interface AuditEventListFilter {
  action?: string;
  /** Matches actor user id, name, or email (case-insensitive substring). */
  actor?: string;
  actorUserId?: string;
  targetType?: string;
  targetId?: string;
  factoryId?: string;
  organizationId?: string;
  teamId?: string;
  /** When true, excludes events tied to a specific Factory (no Factory content leakage). */
  excludeFactoryScoped?: boolean;
  since?: string;
  until?: string;
  cursor?: { id: string; timestamp: string };
  limit?: number;
}

export interface IdempotencyKeyRecord {
  /** Scoped principal identity (auth user/role/factories or credential fingerprint). */
  principal: string;
  /** SHA-256 hex of the raw `Idempotency-Key` header; raw keys are never stored. */
  keyHash: string;
  method: string;
  /** Request path including query string. */
  path: string;
  /** SHA-256 hex of the request body. */
  requestHash: string;
  responseStatus: number;
  responseBody: string;
  createdAt: string;
  expiresAt: string;
}

/** One move of a task, saved as a whole or not at all. */
export interface BlueprintRunStep {
  blueprintRunId: string;
  /** Who holds the task's lease. */
  leaseOwner: string;
  /** The task's version when this step was decided. */
  version: number;
  task: Partial<Pick<BlueprintRunRecord, "status" | "scopeStack" | "errorMessage">>;
  /** The run that starts next, with its first message. */
  run?: { record: RunRecord; message: RunMessageRecord };
  /** The approval to ask for. Its run becomes `paused_on_gate`. */
  gate?: GateRecord;
}

/** Puts a failed or stopped task back to work. */
export interface BlueprintRunRetry {
  blueprintRunId: string;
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
  role: "admin" | "member";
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
  role: "admin" | "member";
  tokenHash: string;
  invitedBy?: string;
  expiresAt?: string;
  createdAt?: string;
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
export interface TenancyStore {
  /** Ensures a default organization + team owned by `ownerUserId` for legacy shared Factory migration. */
  ensureDefaultOrganization(input: {
    ownerUserId: string;
    ownerName?: string;
  }): Promise<{ organization: OrganizationRecord; team: TeamRecord }>;

  listOrganizations(): Promise<OrganizationRecord[]>;
  getOrganization(id: string): Promise<OrganizationRecord | null>;
  createOrganization(input: {
    id?: string;
    name: string;
    slug?: string;
    createdBy?: string;
    createdAt?: string;
  }): Promise<OrganizationRecord>;
  updateOrganization(
    id: string,
    patch: { name?: string; slug?: string | null; updatedAt?: string },
  ): Promise<OrganizationRecord | null>;
  deleteOrganization(id: string): Promise<boolean>;

  listOrganizationMembers(organizationId: string): Promise<OrganizationMemberRecord[]>;
  getOrganizationMember(
    organizationId: string,
    userId: string,
  ): Promise<OrganizationMemberRecord | null>;
  upsertOrganizationMember(
    organizationId: string,
    userId: string,
    role: OrganizationRole,
    createdAt?: string,
  ): Promise<OrganizationMemberRecord>;
  removeOrganizationMember(organizationId: string, userId: string): Promise<boolean>;
  listOrganizationMembershipsForUser(userId: string): Promise<OrganizationMemberRecord[]>;

  getOrganizationFactorySettings(
    organizationId: string,
  ): Promise<OrganizationFactorySettingsRecord>;
  saveOrganizationFactorySettings(
    organizationId: string,
    patch: {
      allowTeamDefinitionOverride?: boolean;
      defaultFactoryDefinition?: FactoryDefinitionConfig | null;
      /** @deprecated Alias of allowTeamDefinitionOverride. */
      allowTeamFactoryOverride?: boolean;
      /** @deprecated Alias of defaultFactoryDefinition. */
      defaultFactory?: FactoryDefinitionConfig | null;
      updatedAt?: string;
    },
  ): Promise<OrganizationFactorySettingsRecord>;

  getTeamFactoryOverride(teamId: string): Promise<TeamFactoryOverrideRecord | null>;
  saveTeamFactoryOverride(
    teamId: string,
    organizationId: string,
    patch: {
      factoryDefinition?: FactoryDefinitionConfig | null;
      /** @deprecated Alias of factoryDefinition. */
      factory?: FactoryDefinitionConfig | null;
      updatedAt?: string;
    },
  ): Promise<TeamFactoryOverrideRecord>;

  listTeams(organizationId?: string): Promise<TeamRecord[]>;
  getTeam(id: string): Promise<TeamRecord | null>;
  createTeam(input: {
    id?: string;
    organizationId: string;
    name: string;
    createdAt?: string;
  }): Promise<TeamRecord>;
  updateTeam(
    id: string,
    patch: { name?: string; updatedAt?: string },
  ): Promise<TeamRecord | null>;
  deleteTeam(id: string): Promise<boolean>;

  listTeamMembers(teamId: string): Promise<TeamMemberRecord[]>;
  getTeamMember(teamId: string, userId: string): Promise<TeamMemberRecord | null>;
  upsertTeamMember(
    teamId: string,
    userId: string,
    role: TeamRole,
    createdAt?: string,
  ): Promise<TeamMemberRecord>;
  removeTeamMember(teamId: string, userId: string): Promise<boolean>;
  listTeamMembershipsForUser(userId: string): Promise<TeamMemberRecord[]>;

  listFactoryMembers(factoryId: string): Promise<FactoryMemberRecord[]>;
  getFactoryMember(factoryId: string, userId: string): Promise<FactoryMemberRecord | null>;
  upsertFactoryMember(
    factoryId: string,
    userId: string,
    role: FactoryMemberRole,
    createdAt?: string,
  ): Promise<FactoryMemberRecord>;
  removeFactoryMember(factoryId: string, userId: string): Promise<boolean>;
  listFactoryMembershipsForUser(userId: string): Promise<FactoryMemberRecord[]>;

  createScopedInvitation(input: {
    id?: string;
    tokenHash: string;
    email: string;
    targetType: ScopedInvitationTargetType;
    targetId: string;
    role: string;
    invitedBy?: string;
    expiresAt?: string;
    createdAt?: string;
  }): Promise<ScopedInvitationRecord>;
  listScopedInvitations(filter?: {
    targetType?: ScopedInvitationTargetType;
    targetId?: string;
    email?: string;
  }): Promise<ScopedInvitationRecord[]>;
  getScopedInvitation(id: string): Promise<ScopedInvitationRecord | null>;
  getScopedInvitationByTokenHash(tokenHash: string): Promise<ScopedInvitationRecord | null>;
  acceptScopedInvitation(id: string, userId: string, acceptedAt: string): Promise<boolean>;
  revokeScopedInvitation(id: string, revokedAt: string): Promise<boolean>;
}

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

/** The publisher keeps its identity even if recovery takes over the execution lease. */
export interface BlueprintRunStartHold {
  owner: string;
  expiresAt: string;
}

export interface StateStore {
  readonly id: string;
  /** Changes nothing if there is a snapshot with this id. */
  saveSnapshot(snapshot: FactorySnapshotRecord): Promise<void>;
  getSnapshot(id: string): Promise<FactorySnapshotRecord | null>;

  /** With a hold, atomically reserve the new queued Run and its first lease for Task creation. */
  createBlueprintRun(
    task: Omit<BlueprintRunRecord, "version" | "awaitingTaskCreation">,
    hold?: BlueprintRunStartHold,
  ): Promise<void>;
  /**
   * Only the original publisher can clear the reservation. Return true if the Run is now queued
   * for execution. Preserve a concurrent stop or recovery lease and return false in those cases.
   */
  releaseBlueprintRunStart(id: string, owner: string): Promise<boolean>;
  getBlueprintRun(id: string): Promise<BlueprintRunRecord | null>;
  listBlueprintRuns(limit?: number, cursor?: PageCursor): Promise<BlueprintRunRecord[]>;
  updateBlueprintRun(id: string, patch: Partial<Pick<BlueprintRunRecord, "status" | "scopeStack" | "errorMessage" | "attachments" | "updatedAt">>): Promise<void>;
  /**
   * Leases one unfinished task that nobody is working on: its lease has run out, or it has none, no
   * run of it has a live lease, and it hasn't changed for `leaseTtlMs`. Includes a task still
   * marked as waiting although its approval has been answered. Two callers never get the same task.
   * If `awaitingTaskCreation` is set, the new owner must cancel the start without running stages.
   */
  claimNextRunnableBlueprintRun(leaseOwner: string, leaseTtlMs: number): Promise<BlueprintRunRecord | null>;
  /**
   * Takes the lease on an unfinished task, which makes it "running". Returns false, and changes
   * nothing, if someone holds it or Task creation has yet to be published.
   */
  leaseBlueprintRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  /**
   * Renews a queued start reservation or a running task's lease. Returns false without changes
   * if the task ended, waits, or has a different owner. A TTL of 0 allows immediate recovery.
   */
  renewBlueprintRunLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  /**
   * Saves a step in one transaction. Returns false, and changes nothing, if the lease went to
   * someone else or the task isn't at `version` any more. A task with several approvals only starts
   * to wait if none of them has been answered by now. Otherwise it stays "running", with its lease.
   */
  commitBlueprintRunStep(step: BlueprintRunStep): Promise<boolean>;
  /**
   * Stops an unfinished task in one transaction: the task ends as "cancelled", its open approvals
   * expire, and all its runs and their child runs are asked to stop, or end if they were queued.
   * Returns the runs this changed, or null if it changed nothing, because the task had ended or
   * its latest run has `gitOutcome.pushStarted` without `pushed`. When `expectedLeaseOwner` is set,
   * stop only if it still owns the lease. A stop cannot publish a pending Task.
   */
  stopBlueprintRun(id: string, stoppedAt: string, expectedLeaseOwner?: string): Promise<RunRecord[] | null>;
  /**
   * Saves a retry in one transaction, after which anyone can lease the task at once. Returns false,
   * and changes nothing, if Task creation is pending, the version changed, a run is unfinished, or
   * the task neither ended nor waits for an approval.
   */
  retryBlueprintRun(retry: BlueprintRunRetry): Promise<boolean>;

  createSession(session: BlueprintRunSessionRecord): Promise<void>;
  getSession(id: string): Promise<BlueprintRunSessionRecord | null>;
  /**
   * Updates the resumable state of a session. Returns the updated record, or null if it doesn't
   * exist.
   */
  updateSession(
    id: string,
    patch: Partial<
      Pick<
        BlueprintRunSessionRecord,
        "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt"
      >
    >,
  ): Promise<BlueprintRunSessionRecord | null>;
  /** The task's sessions, oldest first. */
  listSessionsForBlueprintRun(blueprintRunId: string): Promise<BlueprintRunSessionRecord[]>;

  createRun(run: RunRecord): Promise<void>;
  getRun(id: string): Promise<RunRecord | null>;
  listRuns(filter?: RunListFilter): Promise<RunRecord[]>;
  updateRun(id: string, patch: Partial<RunRecord>): Promise<void>;
  listRunsForBlueprintRun(blueprintRunId: string): Promise<RunRecord[]>;
  /** The task's runs, their child runs, and so on down, in no particular order. */
  listRunTree(blueprintRunId: string): Promise<RunRecord[]>;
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
  listGatesForBlueprintRun(blueprintRunId: string): Promise<GateRecord[]>;
  /** Answers an open approval and lets its task go on. Returns false if it isn't open any more. */
  answerGate(
    id: string,
    answer: { responseAnswer: string; responseNote?: string; answeredBy?: string; answeredAt: string },
  ): Promise<boolean>;

  createUserQuestion(question: UserQuestionRecord): Promise<void>;
  getUserQuestion(id: string): Promise<UserQuestionRecord | null>;
  listUserQuestions(filter?: {
    runId?: string;
    blueprintRunId?: string;
    factoryId?: string;
    userId?: string;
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
  listEvents(filter: { blueprintRunId?: string; runId?: string; stageName?: string; afterSeq?: number }): Promise<EventRecord[]>;

  /** Also forgets that the scorer had no score for the same run, or for the task if there's no run. */
  saveScore(score: ScoreRecord): Promise<void>;
  listScoresForBlueprintRun(blueprintRunId: string): Promise<ScoreRecord[]>;
  listScoresForRun(runId: string): Promise<ScoreRecord[]>;
  /** Replaces what an earlier try of the scorer left for the same run or task. */
  saveMissingScore(missing: MissingScoreRecord): Promise<void>;
  listMissingScores(filter: { blueprintRunId: string } | { runId: string }): Promise<MissingScoreRecord[]>;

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

  // Factory Schedules (cron jobs that start Agent or Blueprint Runs).
  createFactorySchedule(input: FactoryScheduleInput): Promise<FactoryScheduleRecord>;
  listFactorySchedules(factoryId: string): Promise<FactoryScheduleRecord[]>;
  /** Enabled schedules across all factories, for the server-side cron ticker. */
  listEnabledFactorySchedules(): Promise<FactoryScheduleRecord[]>;
  getFactorySchedule(id: string): Promise<FactoryScheduleRecord | null>;
  updateFactorySchedule(
    id: string,
    patch: FactorySchedulePatch,
  ): Promise<FactoryScheduleRecord | null>;
  deleteFactorySchedule(id: string): Promise<boolean>;

  /** Looks up a stored idempotent response scoped by principal and key hash. */
  getIdempotencyKey(principal: string, keyHash: string): Promise<IdempotencyKeyRecord | null>;
  /** Stores an idempotent response; ignores an existing row for the same principal and key hash. */
  saveIdempotencyKey(record: IdempotencyKeyRecord): Promise<void>;
  /** Deletes expired idempotency records and returns how many were removed. */
  purgeExpiredIdempotencyKeys(nowIso: string): Promise<number>;

  /** Something the server decided for itself on an earlier start, or null. */
  getSetting(name: string): Promise<string | null>;
  /** Saves the value unless there is one already, and returns the one that's saved. */
  saveSettingOnce(name: string, value: string): Promise<string>;

  /** Saved admin budget overrides, or null when nothing has been saved. */
  getBudgetSettings(): Promise<SavedBudgetSettingsRecord | null>;
  /**
   * Replaces the saved budget overrides only when the current version matches
   * `expectedVersion` (`null` means no row yet). Returns null on a version conflict.
   */
  saveBudgetSettings(input: BudgetSettingsSaveInput): Promise<SavedBudgetSettingsRecord | null>;

  /** Lists recent recorded webhook deliveries (most recent first). */
  listWebhookDeliveries?(limit?: number): Promise<WebhookDeliveryRecord[]>;

  // Outbound webhook notifications (SQLite and PostgreSQL stores implement these).
  createNotificationSubscription(
    input: NotificationSubscriptionInput,
  ): Promise<NotificationSubscriptionRecord>;
  listNotificationSubscriptions(factoryId: string): Promise<NotificationSubscriptionRecord[]>;
  getNotificationSubscription(id: string): Promise<NotificationSubscriptionRecord | null>;
  updateNotificationSubscription(
    id: string,
    patch: NotificationSubscriptionPatch,
  ): Promise<NotificationSubscriptionRecord | null>;
  deleteNotificationSubscription(id: string): Promise<boolean>;
  enqueueNotificationDelivery(
    input: NotificationDeliveryInput,
  ): Promise<NotificationDeliveryRecord>;
  claimDueNotificationDeliveries(
    now: string,
    limit?: number,
  ): Promise<NotificationDeliveryRecord[]>;
  completeNotificationDelivery(
    id: string,
    completion: NotificationDeliveryCompletion,
  ): Promise<NotificationDeliveryRecord | null>;
  failNotificationDelivery(
    id: string,
    failure: NotificationDeliveryFailure,
  ): Promise<NotificationDeliveryRecord | null>;
  listNotificationDeliveries(
    subscriptionId: string,
    limit?: number,
  ): Promise<NotificationDeliveryRecord[]>;
  getNotificationDelivery(id: string): Promise<NotificationDeliveryRecord | null>;
  replayNotificationDelivery(
    id: string,
    now: string,
  ): Promise<NotificationDeliveryRecord | null>;
  /** Atomically increments and returns the per-Factory outbound event sequence. */
  nextNotificationSequence?(factoryId: string): Promise<number>;

  // Durable append-only security audit log (SQLite and PostgreSQL stores implement these).
  appendAuditEvent(input: AuditEventInput): Promise<AuditEventRecord>;
  listAuditEvents(filter?: AuditEventListFilter): Promise<AuditEventRecord[]>;

  // Dynamic Workflows (durable jobs, job-scoped workers, steps).
  createWorkflowJob(input: WorkflowJobInput): Promise<WorkflowJobRecord>;
  getWorkflowJob(id: string): Promise<WorkflowJobRecord | null>;
  listWorkflowJobsForRun(parentRunId: string): Promise<WorkflowJobRecord[]>;
  /** Claims the oldest queued job, or a running job whose lease expired. */
  claimNextWorkflowJob(leaseOwner: string, leaseTtlMs: number): Promise<WorkflowJobRecord | null>;
  renewWorkflowJobLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  updateWorkflowJob(id: string, patch: WorkflowJobPatch): Promise<WorkflowJobRecord | null>;
  /** Commit a job and its events, cancelling active steps first on failure or cancellation.
   * Only the winner receives events. A previously marked cancellation can finish its cascade. */
  commitWorkflowJob(input: WorkflowJobCompletion): Promise<{ job: WorkflowJobRecord; events: EventRecord[] } | null>;
  /** Marks every queued/running workflow job of a root run cancelled and returns the affected jobs. */
  cancelWorkflowJobsForRun(parentRunId: string, finishedAt: string): Promise<WorkflowJobRecord[]>;
  addWorkflowWorkers(workers: WorkflowWorkerRecord[]): Promise<void>;
  listWorkflowWorkers(jobId: string): Promise<WorkflowWorkerRecord[]>;
  upsertWorkflowStep(step: WorkflowStepRecord): Promise<WorkflowStepRecord>;
  /** Executors cannot start a step after losing the lease or reopen an already settled call. */
  upsertWorkflowStep(step: WorkflowStepRecord, leaseOwner: string): Promise<WorkflowStepRecord | null>;
  getWorkflowStepByOrdinal(jobId: string, ordinal: number): Promise<WorkflowStepRecord | null>;
  listWorkflowSteps(jobId: string): Promise<WorkflowStepRecord[]>;
  /** A guarded write requires the active call and lease. It cannot replace an attached child. */
  updateWorkflowStep(
    id: string,
    patch: WorkflowStepPatch,
    guard?: { callHash: string; leaseOwner: string },
  ): Promise<WorkflowStepRecord | null>;
  /** Return the winner for this call, or null for a missing/replaced call or lost lease.
   * Only the writer receives the committed event. */
  commitWorkflowStep(input: WorkflowStepCompletion): Promise<{ step: WorkflowStepRecord; event?: EventRecord } | null>;
  /** Deletes cached steps after an ordinal (a changed earlier call invalidates later replay cache). */
  deleteWorkflowStepsAfterOrdinal(jobId: string, ordinal: number): Promise<number>;

  createFactory(
    factory: Omit<FactoryRecord, "version" | "wakeCountWindow"> & { wakeCountWindow?: number },
  ): Promise<FactoryRecord>;
  getFactory(id: string): Promise<FactoryRecord | null>;
  deleteFactory?(id: string): Promise<boolean>;
  listFactories(filter?: FactoryListFilter): Promise<FactoryRecord[]>;
  /**
   * Updates a factory and increments `version`. When `expectedVersion` is provided, returns
   * `null` without modifying the row if the factory does not exist or its version does not match.
   */
  updateFactory(
    id: string,
    patch: FactoryUpdatePatch,
    expectedVersion?: number,
  ): Promise<FactoryRecord | null>;

  appendFactoryMessage(
    msg: Omit<FactoryMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<FactoryMessageRecord>;
  listFactoryMessages(
    factoryId: string,
    options?: { limit?: number; afterSeq?: number; userId?: string },
  ): Promise<FactoryMessageRecord[]>;

  /** Per-(user, Factory) private Factory Manager context (preferences + rolling summary). */
  getFactoryUserContext?(
    factoryId: string,
    userId: string,
  ): Promise<FactoryUserContextRecord | null>;
  saveFactoryUserContext?(
    factoryId: string,
    userId: string,
    patch: FactoryUserContextPatch,
  ): Promise<FactoryUserContextRecord>;
  /** Moves legacy unscoped Factory messages/events/summary to the Factory owner's private context. */
  assignFactoryPrivateDataToUser?(factoryId: string, userId: string): Promise<void>;

  /**
   * Enqueues a coordinator wake event. When `dedupeKey` is non-empty and an event with the same
   * `(factoryId, dedupeKey)` already exists, returns `null` without inserting a duplicate.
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
    factoryId: string,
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
  renewFactoryLease(factoryId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>;
  releaseFactoryLease(factoryId: string, leaseOwner: string): Promise<boolean>;

  attachRunToFactory(runId: string, factoryId: string | null): Promise<RunRecord | null>;
  attachBlueprintRunToFactory(blueprintRunId: string, factoryId: string | null): Promise<BlueprintRunRecord | null>;
  listBlueprintRunsForFactory(
    factoryId: string,
    limit?: number,
    cursor?: PageCursor,
  ): Promise<BlueprintRunRecord[]>;

  createTask(input: TaskCreateInput): Promise<TaskRecord>;
  /** Looks up a task by `id` or `taskKey` (e.g. `DF-1`) within the factory. */
  getTask(factoryId: string, taskIdOrKey: string): Promise<TaskRecord | null>;
  /**
   * Every Task in this Factory whose linkedRunIds contains runId or whose ID or key
   * the Run names explicitly. Return each Task once in board order, without a page limit.
   */
  listTasksForRun(
    factoryId: string,
    runId: string,
    explicitTaskIdOrKey?: string,
  ): Promise<TaskRecord[]>;
  listTasks(
    factoryId: string,
    filter?: TaskListFilter,
  ): Promise<TaskRecord[]>;
  /**
   * Updates a project task and increments `version`. Returns `null` when the task does not exist.
   * Throws `VersionConflictError` when `expectedVersion` does not match the current row.
   */
  updateTask(
    factoryId: string,
    taskIdOrKey: string,
    patch: TaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<TaskRecord | null>;
  /**
   * Deletes a project task. Returns `false` when the task does not exist.
   * Throws `VersionConflictError` when `expectedVersion` does not match the current row.
   */
  deleteTask(
    factoryId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean>;

  /**
   * Creates or updates a Factory Library document and appends a revision row atomically.
   * Throws `VersionConflictError` when `expectedVersion` or `expectedEtag` fails to match.
   */
  upsertLibraryDocument(
    input: LibraryDocumentUpsertInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
    created: boolean;
  }>;
  getLibraryDocument(factoryId: string, documentId: string): Promise<LibraryDocumentRecord | null>;
  getLibraryDocumentByPath(factoryId: string, path: string): Promise<LibraryDocumentRecord | null>;
  listLibraryDocuments(
    factoryId: string,
    filter?: LibraryDocumentListFilter,
  ): Promise<LibraryDocumentRecord[]>;
  /** Returns aggregate file count and total byte size of active Library documents in a factory. */
  getLibraryDocumentUsage?(factoryId: string): Promise<{ fileCount: number; totalBytes: number }>;
  /**
   * Deletes a Factory Library document (and cascades its revisions). Returns `null` if not found.
   * Throws `VersionConflictError` when `expectedVersion` or `expectedEtag` fails to match.
   */
  deleteLibraryDocument(
    factoryId: string,
    target: { id?: string; path?: string },
    options?: { expectedVersion?: number; expectedEtag?: string },
  ): Promise<LibraryDocumentRecord | null>;
  listLibraryDocumentRevisions(
    factoryId: string,
    documentId: string,
    options?: { limit?: number },
  ): Promise<LibraryDocumentRevisionRecord[]>;
  getLibraryDocumentRevision(
    factoryId: string,
    documentId: string,
    version: number,
  ): Promise<LibraryDocumentRevisionRecord | null>;
  /**
   * Rolls back a document to a prior revision by appending a new monotonic revision pointing to
   * that revision's blob (preserving full revision history). Returns `null` if the document or
   * target revision does not exist. Throws `VersionConflictError` on stale `expectedVersion`/`expectedEtag`.
   */
  rollbackLibraryDocument(
    input: LibraryDocumentRollbackInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
  } | null>;
  /** Accounts, invitations and personal API keys (present on SQLite and PostgreSQL stores). */
  auth?: AuthStore;
  /** Organizations, teams, factory memberships and scoped invitations (present on SQLite and PostgreSQL stores). */
  tenancy?: TenancyStore;
}

// ---------------------------------------------------------------------------
// 6. GateNotifier & TriggerIngress
// ---------------------------------------------------------------------------

export interface BlueprintRunSummary {
  id: string;
  factoryName: string;
  prompt: string;
  status: BlueprintRunStatus;
}

export interface GateNotifier {
  readonly id: string;
  notifyGateOpened(gate: GateRecord, task: BlueprintRunSummary): Promise<void>;
  notifyGateResolved?(gate: GateRecord, task: BlueprintRunSummary): Promise<void>;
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

/** Outbound event delivery port: captures canonical events and delivers signed webhooks. */
export interface EventWebhookDispatcher {
  readonly id: string;
  enqueue(events: CanonicalOutboundEvent[]): Promise<void>;
  deliverDue(now?: Date, limit?: number): Promise<number>;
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
