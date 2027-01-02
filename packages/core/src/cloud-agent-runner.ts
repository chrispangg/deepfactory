import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  AttachmentRef,
  CodeForgeAdapter,
  EventRecord,
  FactoryResolution,
  FactorySnapshotRecord,
  FactorySource,
  FactorySourceFile,
  HarnessAdapter,
  HarnessCommandSpec,
  InlineSubagentRecord,
  ModelEndpoint,
  NormalizedEvent,
  RunGitOutcome,
  RunMailboxKind,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  SandboxHandle,
  SandboxLimits,
  SandboxProvider,
  SecretProvider,
  SecretScope,
  StateStore,
  TaskBudget,
  BlueprintRunRecord,
  UsageMetrics,
} from "@deepagentsdk/factory-protocol";
import { DEFAULT_SANDBOX_IMAGE, getRepoKey, resolveInSandbox, withBothSettingNames } from "@deepagentsdk/factory-protocol";
import {
  computeRunnerHash,
  type CompiledFactory,
  type McpServerEntry,
  type ResolvedRunner,
  type ResolvedWorker,
} from "@deepagentsdk/factory-spec";
import {
  checkRunBudget,
  SecretRedactor,
  type RunBudgetConfig,
} from "./auth-guardrails.ts";
import { resolveRunBudgetWithPolicy } from "./budget-policy.ts";
import {
  applyChildChanges,
  assertHandoffFits,
  describeChanges,
  mergeChanges,
  readHandoff,
  startFromSnapshots,
  type ApplyResult,
  type ChildChanges,
} from "./child-handoff.ts";
import { DEFAULT_COORDINATOR_DEBOUNCE_MS } from "./coordinator-loop.ts";
import { saveFactoryVersion } from "./factory-version.ts";
import { pinFactoryResolution } from "./org-factory.ts";
import { resolveEnvironmentAuth, resolveRunAgent, resolveWorkerModel } from "./harness-launch.ts";
import { providerAuthEnv, type ProviderCredentialStore } from "./provider-credentials.ts";
import { buildHookStagedFiles, HookStagingError } from "./hooks-staging.ts";
import {
  assertStagedOutsideWorkspace,
  ensureHarnessRuntimeDir,
  HarnessStagingError,
  harnessRuntimeDir,
  stageHarnessFiles,
} from "./harness-runtime-dir.ts";
import { addSecondAttemptNote, planCutOffRun, SERVER_STOPPED } from "./interrupted-run.ts";
import { LimitedSandbox, type ReachedLimit } from "./limited-sandbox.ts";
import { DEFAULT_RUN_LIMITS, MAX_CHILD_RUNS } from "./run-limits.ts";
import { ModelConnector, type ModelAccess } from "./model-access.ts";
import { isTransientPiConnectionError } from "./pi-harness.ts";
import {
  buildInlineSubagentSystemPrompt,
  compressInlineSubagentSummary,
  deriveInlineSubagentTitle,
  inlineSubagentRuntimeDir,
  isTerminalInlineSubagent,
  isolateSubagentHarness,
  readInlineSubagentRecords,
  resolveInlineSubagentsConfig,
  type InlineSubagentsConfig,
  type ResolvedInlineSubagentsConfig,
} from "./in-sandbox-subagents.ts";
import {
  buildPreAgentDiagnostics,
  classifyPreAgentError,
  classifyPreAgentModelConnection,
  PRE_AGENT_RETRY_CODE,
  preAgentRetryDelayMs,
  preAgentRunErrorCode,
  resolvePreAgentRetryOptions,
  sanitizeDiagnosticText,
  type PreAgentErrorClassification,
  type PreAgentRetryOptions,
  type ResolvedPreAgentRetryOptions,
} from "./pre-agent-retry.ts";
import { ModelGateway, type ModelSession } from "./model-gateway.ts";
import type { ModelCall, ModelPrices } from "./model-usage.ts";
import { joinNames, type StageConflict } from "./parallel-stages.ts";
import { getSpendingDay, type RepoBudget } from "./repo-budget.ts";
import type { RepoFactories } from "./repo-factories.ts";
import { isSafeModel } from "./repo-factory-limits.ts";
import { assertRepoStart } from "./repo-spec.ts";
import { RunSlots, type RunSlot } from "./run-slots.ts";
import {
  buildMultiAgentSystemPromptHint,
  createRunScopedToken,
  MULTI_AGENT_MCP_PATH,
  MULTI_AGENT_MCP_SERVER_NAME,
} from "./multi-agent-mcp.ts";
import {
  syncRunOutcomeToTasks,
  type LibraryDocumentUpdatedCallback,
  type TaskUpdatedCallback,
} from "./task-run-sync.ts";
import { TASK_LIMIT_REACHED } from "./task-limit.ts";
import { describeUnknownPrice, UsageLimits } from "./usage-limits.ts";
import { finalizeCancelledWorkflowJob, type WorkflowLifecycleRuntime } from "./workflow-lifecycle.ts";
import {
  normalizeAllowedWritePaths,
  FactoryLibrary,
  type FactoryStoreQuotas,
} from "./workspace-library.ts";
import {
  buildFactoryWorkerContextSection,
  harvestFactoryMediaFromSandbox,
  materializeFactoryStoreInSandbox,
  stageAttachmentsInSandbox,
  type StagedAttachment,
} from "./workspace-store-sandbox.ts";
import {
  captureWorkspaceSnapshot,
  execInSandbox,
  hydrateWorkspaceRepo,
  pushBranchAndOpenPr,
  removeLegacyStagedFiles,
  restoreWorkspaceSnapshot,
  type HydrateRepoResult,
  type RepoCacheAdapter,
  type WorkspaceSnapshotBundle,
} from "./workspace-snapshot.ts";
import { describeLeftoverConflicts } from "./workspace-merge.ts";
import {
  buildResponseSchemaInstruction,
  buildSchemaRetryMessage,
  compileStructuredOutputValidator,
  DEFAULT_SCHEMA_MAX_RETRIES,
  dynamicWorkerSpecFromInput,
  isDynamicWorkerRun,
  pinDynamicWorkerSpec,
  readDynamicWorkerInput,
  resolveDynamicWorkerSkills,
  validateDynamicWorkerSpec,
  validateResponseSchema,
  type DynamicWorkerParentDefaults,
  type DynamicWorkerSpec,
  type PinnedDynamicWorkerSpec,
  type StructuredOutputValidator,
  type ValidatedDynamicWorkerSpec,
} from "./dynamic-workers.ts";

export interface MultiAgentMcpConfig {
  /** Base URL reachable from inside sandboxes (e.g. http://127.0.0.1:3000 or http://host.docker.internal:3000). */
  controlPlaneUrl: string;
  /** Shared HMAC secret used to sign run-scoped MCP bearer tokens. */
  tokenSecret: string;
  /** Enable automatic injection of deepfactory-agents MCP server into runs (default true). */
  enabled?: boolean;
}

export interface SpawnInlineSubagentRequest {
  prompt: string;
  title?: string;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
}

export interface WaitForInlineSubagentsOptions {
  /** Only wait for these subagent IDs. Omit to wait for all inline subagents of the run. */
  ids?: string[];
  timeoutMs: number;
  pollIntervalMs?: number;
}

export interface WaitForInlineSubagentsResult {
  completed: boolean;
  timedOut: boolean;
  subagents: InlineSubagentRecord[];
}

export interface CreateCloudRunRequest {
  prompt: string;
  title?: string;
  worker?: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  runner?: string;
  repo?: RunRepoSpec;
  triggerSource?: string;
  externalRef?: string;
  parentRunId?: string;
  /** Optional Factory Manager workspace ID owning this independent worker run. */
  factoryId?: string;
  /** Optional board Task ID linked to this run for automatic status/PR syncing. */
  taskId?: string;
  /** @deprecated Legacy alias for `taskId`. */
  projectTaskId?: string;
  /** Optional explicit normalized Factory Library paths this worker run is permitted to write. */
  allowedWritePaths?: string[];
  author?: string;
  /** Optional Blueprint task ownership fields (set by BlueprintOrchestrator). */
  blueprintRunId?: string;
  stageName?: string;
  scopePath?: string[];
  resumeSessionId?: string;
  restoreSnapshotKey?: string;
  /**
   * The snapshot of the worker's own session, restored for its session files only when the run's
   * workspace comes from another snapshot (a Blueprint stage that continues a worker's conversation).
   */
  sessionSnapshotKey?: string;
  /** Snapshots that make up the parent's files, which a child run starts from. */
  startSnapshotKeys?: string[];
  /** The runs whose work this one merges, for stages that ran at the same time. */
  mergedRunIds?: string[];
  /** The task session (worker conversation) this run belongs to. */
  sessionId?: string;
  /** The factory to use. Defaults to the one of `parentRunId`, or else the server's current one. */
  factory?: CompiledFactory;
  /** The repo `factory` came from, unless it's the server's own. A child run takes its parent's. */
  definitionSource?: FactorySource;
  /** Source files captured for `factory` when starting from a repo factory. */
  factoryFiles?: FactorySourceFile[];
  /** Which Factory definition was chosen and why; pinned with the snapshot. */
  factoryResolution?: FactoryResolution;
  /** Optional per-run token / USD cost budget override. */
  budget?: RunBudgetConfig;
  /**
   * Internal only (workflow runtime): run-scoped dynamic worker spec. Never accepted from the
   * public REST API; validated and pinned on the child run in `inputs.dynamicWorker`.
   */
  dynamicWorker?: DynamicWorkerSpec;
  /**
   * Internal only: JSON Schema (AJV draft 2020-12, <= 16 KiB) the child run's final reply must
   * match. Stored in `inputs.responseSchema`, result in `outputs.structuredOutput`.
   */
  responseSchema?: Record<string, unknown>;
}

/** What the server did itself, without an agent. */
export interface FinishedWork {
  summary: string;
  gitOutcome?: RunGitOutcome;
}

/** The work of stages that ran at the same time, in one snapshot. */
export interface MergedStages {
  snapshotKey: string;
  gitOutcome?: RunGitOutcome;
  /** Both versions of these are in the snapshot. */
  conflicts: StageConflict[];
  /** Changed files that couldn't be merged. */
  leftOut: string[];
}

export interface RunDiffPayload {
  runId: string;
  snapshotKey: string;
  capturedAt: string;
  branchName?: string;
  baseSha?: string;
  headSha?: string;
  stats: { filesChanged: number; insertions: number; deletions: number };
  unifiedDiff: string;
  untrackedFiles: string[];
}

export interface CloudAgentRunEngineOptions {
  /** The server's current factory, for new runs. Replace it with `setFactory`. */
  factory?: CompiledFactory;
  stateStore: StateStore;
  artifactStore: ArtifactStore;
  sandboxProvider: SandboxProvider;
  secretProvider: SecretProvider;
  /** Without it, a run whose factory comes from a repo doesn't start. */
  repoFactories?: RepoFactories;
  harnesses: Record<string, HarnessAdapter>;
  codeForges?: Record<string, CodeForgeAdapter>;
  /** Optional host-side bare Git mirror cache used to accelerate local sandbox clones. */
  repoCache?: RepoCacheAdapter;
  /** Optional global harness override (e.g. "mock"). */
  forceHarnessType?: string;
  /** Credentials saved in Settings → Providers. Without it, the active store is used if one is set. */
  providerCredentials?: ProviderCredentialStore;
  /** Lease duration in ms for worker heartbeats (default 60_000). */
  leaseTtlMs?: number;
  /** Maximum patch size in bytes passed between parent and child runs (default `MAX_SNAPSHOT_BYTES`). */
  maxHandoffBytes?: number;
  /** Debounce delay in ms applied to background `child_run_finished` coordinator wake events (default 3_000). */
  coordinatorDebounceMs?: number;
  /** What one run may use. Defaults to `DEFAULT_RUN_LIMITS`. */
  limits?: Partial<SandboxLimits>;
  /**
   * How many queued runs and Blueprint stages work at once on this server. Runs started directly
   * with `executeRun` don't count, unless their factory comes from a repo. Without it, there is no
   * limit.
   */
  concurrency?: number;
  /** Optional in-sandbox Multi-Agent MCP bridge configuration. */
  multiAgentMcp?: MultiAgentMcpConfig;
  /** Optional limits/timeouts for in-sandbox (shared-workspace) subagents. */
  inlineSubagents?: InlineSubagentsConfig;
  /** Optional default per-run token / USD cost budget guardrails. */
  budgets?: RunBudgetConfig & TaskBudget & { repos?: Partial<RepoBudget> };
  /** Prices for models that DeepFactory doesn't know, or to use instead of the ones it does. */
  modelPrices?: ModelPrices;
  /** Bounded fresh-sandbox retries for transient pre-agent placement/network failures. */
  preAgentRetry?: PreAgentRetryOptions;
  /** Structured-output retries before failing with RESPONSE_SCHEMA_INVALID (default 2). */
  schemaMaxRetries?: number;
  /**
   * Public base URL that reaches this server (e.g. a Cloudflare Tunnel hostname). With it, remote
   * sandboxes call the model gateway and the MCP bridge through it, instead of their agents calling
   * model providers with the real keys inside the sandbox.
   */
  publicUrl?: string;
  onRunEvent?: (
    runId: string,
    event: NormalizedEvent,
    meta: { blueprintRunId?: string; stageName?: string; seq?: number },
  ) => void;
  onRunUpdated?: (run: RunRecord) => void;
  onMessageUpdated?: (message: RunMessageRecord) => void;
  /** Optional shared FactoryLibrary instance (defaults to stateStore + artifactStore). */
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  /** Optional Workspace Store ("Library") storage quotas when creating the default FactoryLibrary. */
  workspaceStoreQuotas?: FactoryStoreQuotas;
  onTaskUpdated?: TaskUpdatedCallback;
  /** @deprecated Use `onTaskUpdated`. */
  onProjectTaskUpdated?: TaskUpdatedCallback;
  onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
}

function mergeUsage(prev: UsageMetrics | undefined, next: UsageMetrics | undefined): UsageMetrics | undefined {
  if (!prev) return next;
  if (!next) return prev;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    ...((prev.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0) > 0
      ? { cachedInputTokens: (prev.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0) }
      : {}),
    ...(prev.costUsd !== undefined || next.costUsd !== undefined
      ? { costUsd: (prev.costUsd ?? 0) + (next.costUsd ?? 0) }
      : {}),
  };
}

function deriveTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? prompt.trim();
  return firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 69)}...`;
}

/** The run's title without the name of its Blueprint stage, which says nothing about the change. */
function getPullRequestTitle({ id, title, stageName, inputs }: RunRecord): string {
  if (!title) return deriveTitle(String(inputs?.prompt ?? id));
  return stageName ? title.replace(`[${stageName}] `, "") : title;
}

/** Says in the chat that a merge left conflicts, and what someone can do about them. */
function describeLeftoverForChat(leftover: string, run: RunRecord): string {
  const advice = run.blueprintRunId
    ? "Unless a later stage resolves them, they stay in the task's work and its pull request. If you start a new run to resolve them, name these files."
    : "They're part of this run's changes, and of its pull request if it opens one. Reply to have the agent resolve them.";
  return `${leftover} ${advice}`;
}

/** What a pull request's description says besides the summary. */
function describePullRequestProblems(problems: { leftover?: string; missingFiles?: string[] }): string[] {
  const { leftover, missingFiles = [] } = problems;
  return [
    ...(leftover ? [`### Unresolved conflicts\n\n${leftover}`] : []),
    ...(missingFiles.length > 0 ? [`### Missing files\n\n${describeMissingFiles(missingFiles)}`] : []),
  ];
}

function findLeftoverConflicts({ git }: WorkspaceSnapshotBundle): string | undefined {
  if (!git?.restorePatch) return undefined;
  return describeLeftoverConflicts({
    patch: Buffer.from(git.restorePatch, "base64"),
    otherPaths: git.unsavedFiles ?? [],
  });
}

function describeMissingFiles(paths: string[]): string {
  const named = paths.slice(0, 5).join(", ");
  const rest = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
  return `Some files from the last turn weren't saved, so they're missing from the workspace: ${named}${rest}. Snapshots leave out new files past 25 MiB in total, and files in nested git repositories.`;
}

const SESSION_NOT_RESTORED_MESSAGE =
  "The earlier conversation couldn't be restored, so the agent started a new one. It has the code changes made so far, but it can't see the earlier messages. Repeat anything from them that it still needs.";

const LOST_WORK_NOTE =
  " The changes from this turn couldn't be saved, so the next reply starts without them.";

/** Events that show real agent work, unlike usage emitted for a failed model call. */
const AGENT_ACTIVITY: ReadonlySet<NormalizedEvent["kind"]> = new Set([
  "assistant_text",
  "tool_use",
  "tool_result",
]);

/** Events that release held output; usage starts event flow so budgets apply promptly. */
const AGENT_OUTPUT_START: ReadonlySet<NormalizedEvent["kind"]> = new Set([
  "assistant_text",
  "tool_use",
  "tool_result",
  "usage",
]);

/** Emits one structured, redacted line per pre-agent retry or failed run. */
function logRunDiagnostic(
  event: "pre_agent_retry" | "run_failure",
  runId: string,
  data: Record<string, unknown>,
  redactor: SecretRedactor,
): void {
  try {
    const safe = redactor.redactUnknown({ runId, ...data }) as Record<string, unknown>;
    console.warn(`[cloud-agent-run] ${event} ${JSON.stringify(safe)}`);
  } catch {
    console.warn(`[cloud-agent-run] ${event} ${JSON.stringify({ runId })}`);
  }
}

function sleepForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extractRunBudget(inputs: Record<string, unknown> | undefined): RunBudgetConfig | undefined {
  const raw = inputs?.budget;
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as { maxRunCostUsd?: unknown; maxRunTokens?: unknown };
  const maxRunCostUsd =
    typeof obj.maxRunCostUsd === "number" && Number.isFinite(obj.maxRunCostUsd)
      ? obj.maxRunCostUsd
      : undefined;
  const maxRunTokens =
    typeof obj.maxRunTokens === "number" && Number.isFinite(obj.maxRunTokens)
      ? obj.maxRunTokens
      : undefined;
  if (maxRunCostUsd === undefined && maxRunTokens === undefined) return undefined;
  return {
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    ...(maxRunTokens !== undefined ? { maxRunTokens } : {}),
  };
}

/** A Blueprint stage or merge run is a child of its task's foreman run, not a sub-agent child run. */
function isBlueprintStageRun(run: Pick<RunRecord, "blueprintRunId" | "stageName" | "inputs">): boolean {
  if (!run.blueprintRunId) return false;
  return run.stageName !== undefined || Array.isArray(run.inputs?.mergedRunIds);
}

/** Whether a run is a sub-agent child run (spawn_child_run), not a Blueprint stage run. */
function isSubAgentChildRun(run: Pick<RunRecord, "blueprintRunId" | "stageName" | "inputs" | "parentRunId">): boolean {
  return Boolean(run.parentRunId) && !isBlueprintStageRun(run);
}

function readStartSnapshotKeys(run: RunRecord): string[] {
  const keys = run.inputs?.startSnapshotKeys;
  return Array.isArray(keys) ? keys.map(String) : [];
}

function resolveRunner(factory: CompiledFactory | undefined, runnerName?: string): ResolvedRunner {
  if (runnerName && factory?.runners[runnerName]) {
    return factory.runners[runnerName]!;
  }
  const firstFactoryRunner = factory ? Object.values(factory.runners)[0] : undefined;
  if (!runnerName && firstFactoryRunner) {
    return firstFactoryRunner;
  }
  const dockerImage = runnerName?.includes(":") || runnerName?.includes("/")
    ? runnerName
    : DEFAULT_SANDBOX_IMAGE;
  return {
    name: runnerName ?? "default",
    os: "linux",
    linux: { dockerImage },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: computeRunnerHash({
      os: "linux",
      dockerImage,
      setupCommands: [],
    }),
  };
}

/**
 * A repo's factory was checked as a whole, so its runs may only use what's in it. Agents can ask for
 * a worker or model through their tools, and those requests end up here too.
 */
function assertFitsSource(
  source: FactorySource,
  factory: CompiledFactory | undefined,
  { worker, runner, model, reasoningLevel, repo }: CreateCloudRunRequest,
): void {
  const label = `${source.owner}/${source.name}`;
  if (!factory) throw new Error(`The factory in ${label} is missing.`);
  for (const [kind, name, known] of [
    ["worker", worker?.trim(), factory.workers],
    ["runner", runner?.trim(), factory.runners],
  ] as const) {
    if (name && !Object.hasOwn(known, name)) {
      throw new Error(`The factory in ${label} has no ${kind} called "${name}".`);
    }
  }
  if (!isSafeModel(model?.trim() || undefined, reasoningLevel?.trim() || undefined)) {
    throw new Error("This model or reasoning level isn't allowed.");
  }
  const isOtherRepo =
    repo &&
    (repo.cloneUrl ||
      repo.codeForge !== source.codeForge ||
      repo.owner !== source.owner ||
      repo.name !== source.name);
  if (isOtherRepo) throw new Error(`The factory in ${label} can only work on ${label}.`);
}

interface ResolvedDynamicWorkerRun {
  spec: ValidatedDynamicWorkerSpec;
  pinned: PinnedDynamicWorkerSpec;
  workerName: string;
  harnessType: string;
  model?: string;
  reasoningLevel?: string;
  runnerName?: string;
  responseSchema?: Record<string, unknown>;
}

function parentAgentDefaults(parent: RunRecord): DynamicWorkerParentDefaults {
  return {
    harness: parent.harnessType,
    ...(parent.model ? { model: parent.model } : {}),
    ...(parent.reasoningLevel ? { reasoningLevel: parent.reasoningLevel } : {}),
  };
}

/**
 * Validates a dynamic worker child request against the parent's pinned factory and resolves the
 * inherited harness/model/reasoning/runner. The spec can only narrow or choose validated agent
 * values; it can never add secrets, network, hooks, MCP servers, runners or spawn permissions.
 */
function resolveDynamicWorkerRequest(params: {
  req: CreateCloudRunRequest;
  effectiveFactory: CompiledFactory | undefined;
  harnesses: Record<string, HarnessAdapter>;
  parent: RunRecord | null;
  triggerSource: string;
}): ResolvedDynamicWorkerRun {
  const { req, effectiveFactory, harnesses, parent } = params;
  if (!parent) throw new Error("A dynamic worker run must have a parent run.");
  const normalized = validateDynamicWorkerSpec(req.dynamicWorker, {
    ...(effectiveFactory ? { factory: effectiveFactory } : {}),
    harnesses,
    parentDefaults: parentAgentDefaults(parent),
  });
  if (!normalized.ok) {
    throw new Error(`Invalid dynamic worker spec: ${normalized.problems.join(" ")}`);
  }
  const spec = normalized.spec;
  const requestedWorker = req.worker?.trim();
  if (requestedWorker && requestedWorker !== spec.name) {
    throw new Error(
      `Dynamic worker '${spec.name}' doesn't match the requested worker '${requestedWorker}'.`,
    );
  }
  const harnessType = spec.harness ?? parent.harnessType;
  if (!Object.hasOwn(harnesses, harnessType)) {
    throw new Error(
      `Unsupported agent '${harnessType}'. Available: ${Object.keys(harnesses).join(", ")}`,
    );
  }
  const model = spec.model ?? parent.model;
  const reasoningLevel = spec.reasoningLevel ?? parent.reasoningLevel;
  if (!isSafeModel(model, reasoningLevel)) {
    throw new Error("This model or reasoning level isn't allowed.");
  }
  let responseSchema: Record<string, unknown> | undefined;
  if (req.responseSchema !== undefined) {
    const checked = validateResponseSchema(req.responseSchema);
    if (!checked.ok) throw new Error(checked.problems.join(" "));
    responseSchema = checked.schema;
  }
  const jobId = params.triggerSource.startsWith("workflow:")
    ? params.triggerSource.slice("workflow:".length).trim() || undefined
    : undefined;
  return {
    spec,
    pinned: pinDynamicWorkerSpec(spec, jobId),
    workerName: spec.name,
    harnessType,
    ...(model ? { model } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(parent.runnerName ? { runnerName: parent.runnerName } : {}),
    ...(responseSchema ? { responseSchema } : {}),
  };
}

/** Where a child's files came from, for whoever started it. */
export interface ChildStart {
  /** Parent files the child doesn't have: they hold a secret, or were too large. */
  leftOut: string[];
  /** Set when the child couldn't get the parent's current files. */
  warning?: string;
}

/** The sandbox of a run in progress. Work on its files takes turns, because it shares temporary files. */
interface ActiveWorkspace {
  handle: SandboxHandle;
  repoMeta?: HydrateRepoResult;
  redactor: SecretRedactor;
  lastTask: Promise<unknown>;
}

function inTurn<T>(workspace: ActiveWorkspace, task: () => Promise<T>): Promise<T> {
  const result = workspace.lastTask.then(task);
  workspace.lastTask = result.catch(() => {});
  return result;
}

interface ActiveExecutionControl {
  runAbort: AbortController;
  turnAbort: AbortController;
}

/** The live sandbox and callbacks an in-sandbox subagent shares with its parent run. */
interface InlineSubagentHost {
  runId: string;
  run: RunRecord;
  handle: SandboxHandle;
  workspace: ActiveWorkspace;
  harness: HarnessAdapter;
  model?: string;
  reasoningLevel?: string;
  modelAuthEnv: Record<string, string>;
  baseAuthEnv: Record<string, string>;
  modelEndpoints?: ModelEndpoint[];
  modelToken?: string;
  worker?: ResolvedWorker;
  factory?: CompiledFactory;
  definitionSource?: FactorySource;
  secretScope: SecretScope;
  repoMeta?: HydrateRepoResult;
  containerIsolation: boolean;
  baseSystemPrompt: string;
  workspaceContext?: string;
  redactor: SecretRedactor;
  runAbort: AbortSignal;
  getTurnSignal: () => AbortSignal;
  emit: (event: NormalizedEvent) => Promise<void>;
  countUsage: (usage: UsageMetrics) => Promise<void>;
  checkLease: () => Promise<void>;
  getCumulativeUsage: () => UsageMetrics | undefined;
  effectiveBudget?: RunBudgetConfig;
  records: InlineSubagentRecord[];
  active: Map<string, { controller: AbortController; promise: Promise<InlineSubagentRecord> }>;
  /** Spawns that are still validating/staging; they count toward the concurrency cap. */
  starting: Map<string, AbortController>;
  pending: Map<string, Promise<InlineSubagentRecord>>;
}

const RUN_POLL_MS = 200;

function isLeaseLive(run: RunRecord): boolean {
  return run.leaseExpiresAt !== undefined && Date.parse(run.leaseExpiresAt) > Date.now();
}

/** Another server took over the run, or this one gave it up to stop. What it did after that must not count. */
class RunReleasedError extends Error {}

export class UnknownWorkerError extends Error {}

/** The Run cannot accept a reply in its current state. */
export class RunFollowUpConflictError extends Error {}

/** Finds the named worker, or the foreman without a name. A run must never start as no worker at all. */
function findWorker(factory: CompiledFactory | undefined, name?: string): ResolvedWorker | undefined {
  if (!factory) return undefined;
  if (!name) return factory.workers[factory.foreman];
  if (!Object.hasOwn(factory.workers, name)) {
    const names = Object.keys(factory.workers).join(", ");
    throw new UnknownWorkerError(`Worker '${name}' isn't in this factory. Choose one of: ${names}.`);
  }
  return factory.workers[name];
}

/** A run's worker can have left the factory since it was queued. The factory's own policy applies then. */
function findNetworkPolicy(factory: CompiledFactory | undefined, workerName: string) {
  const isKnown = factory && Object.hasOwn(factory.workers, workerName);
  return (isKnown ? factory.workers[workerName] : factory)?.networkPolicy;
}

export class CloudAgentRunEngine {
  private factory?: CompiledFactory;
  private readonly stateStore: StateStore;
  private readonly artifactStore: ArtifactStore;
  private readonly factoryLibrary: FactoryLibrary;
  private readonly sandboxProvider: SandboxProvider;
  private readonly secretProvider: SecretProvider;
  private readonly repoFactories?: RepoFactories;
  private readonly harnesses: Record<string, HarnessAdapter>;
  private readonly codeForges: Record<string, CodeForgeAdapter>;
  private readonly repoCache?: RepoCacheAdapter;
  private readonly forceHarnessType?: string;
  private readonly providerCredentials?: ProviderCredentialStore;
  private readonly leaseTtlMs: number;
  private readonly maxHandoffBytes?: number;
  private readonly coordinatorDebounceMs: number;
  private readonly limits: SandboxLimits;
  private readonly inlineSubagents: ResolvedInlineSubagentsConfig;
  private readonly preAgentRetry: ResolvedPreAgentRetryOptions;
  private readonly schemaMaxRetries: number;
  readonly usageLimits: UsageLimits;
  private multiAgentMcp?: MultiAgentMcpConfig;
  private readonly onRunEvent?: CloudAgentRunEngineOptions["onRunEvent"];
  private readonly onRunUpdated?: CloudAgentRunEngineOptions["onRunUpdated"];
  private readonly onMessageUpdated?: CloudAgentRunEngineOptions["onMessageUpdated"];
  private onTaskUpdated?: TaskUpdatedCallback;
  private onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
  private readonly modelGateway: ModelGateway;
  private readonly modelConnector = new ModelConnector();
  /** The server's public base URL, when remote sandboxes can reach it (e.g. through a tunnel). */
  private readonly publicUrl?: string;
  private readonly activeControllers = new Map<string, ActiveExecutionControl>();
  private readonly activeRedactors = new Map<string, SecretRedactor>();
  private readonly activeWorkspaces = new Map<string, ActiveWorkspace>();
  private readonly activeInlineHosts = new Map<string, InlineSubagentHost>();
  /** Serializes merges into a run's `outputs` JSON so a subagent record can't clobber the parent's summary. */
  private readonly runOutputUpdates = new Map<string, Promise<void>>();
  /** Who holds the lease of each run in progress. */
  private readonly leaseOwners = new Map<string, string>();
  /** Pushes that must finish before the server stops. */
  private readonly pushes = new Set<Promise<void>>();
  private isStopping = false;
  private hasReleasedRuns = false;
  /** Child runs of repos' factories are counted and saved one at a time. */
  private lastChildStart: Promise<unknown> = Promise.resolve();
  /** Stops a run from waiting for its turn. */
  private readonly runsInLine = new Map<string, AbortController>();
  readonly slots: RunSlots;
  private wakeCallback?: () => void;
  private coordinatorWakeCallback?: (factoryId: string, delayMs: number) => void;

  constructor(options: CloudAgentRunEngineOptions) {
    this.factory = options.factory;
    this.stateStore = options.stateStore;
    this.artifactStore = options.artifactStore;
    this.factoryLibrary =
      options.factoryLibrary ??
      options.workspaceLibrary ??
      new FactoryLibrary({
        stateStore: options.stateStore,
        artifactStore: options.artifactStore,
        quotas: options.workspaceStoreQuotas,
      });
    this.sandboxProvider = options.sandboxProvider;
    this.secretProvider = options.secretProvider;
    this.repoFactories = options.repoFactories;
    this.harnesses = options.harnesses;
    this.codeForges = options.codeForges ?? {};
    this.repoCache = options.repoCache;
    this.forceHarnessType = options.forceHarnessType;
    this.providerCredentials = options.providerCredentials;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.maxHandoffBytes = options.maxHandoffBytes;
    this.coordinatorDebounceMs = Math.max(0, options.coordinatorDebounceMs ?? DEFAULT_COORDINATOR_DEBOUNCE_MS);
    this.limits = { ...DEFAULT_RUN_LIMITS, ...options.limits };
    this.preAgentRetry = resolvePreAgentRetryOptions(options.preAgentRetry);
    this.schemaMaxRetries =
      options.schemaMaxRetries !== undefined &&
      Number.isFinite(options.schemaMaxRetries) &&
      options.schemaMaxRetries >= 0
        ? Math.floor(options.schemaMaxRetries)
        : DEFAULT_SCHEMA_MAX_RETRIES;
    this.slots = new RunSlots(options.concurrency);
    this.inlineSubagents = resolveInlineSubagentsConfig(options.inlineSubagents);
    this.usageLimits = new UsageLimits(options);
    this.publicUrl = options.publicUrl?.trim().replace(/\/+$/, "") || undefined;
    this.modelGateway = new ModelGateway(options.modelPrices, { publicUrl: this.publicUrl });
    this.multiAgentMcp = options.multiAgentMcp;
    this.onRunEvent = options.onRunEvent;
    this.onRunUpdated = options.onRunUpdated;
    this.onMessageUpdated = options.onMessageUpdated;
    this.onTaskUpdated = options.onTaskUpdated ?? options.onProjectTaskUpdated;
    this.onProjectDocumentUpdated = options.onProjectDocumentUpdated;
  }

  /** Takes a model request from a sandbox through the server's public URL (`/model-gateway/...`). */
  handleModelGatewayRequest(req: Request): Promise<Response> {
    return this.modelGateway.handle(req);
  }

  getFactoryLibrary(): FactoryLibrary {
    return this.factoryLibrary;
  }

  /** The harness adapters configured on this server (validation uses their names). */
  getHarnesses(): Record<string, HarnessAdapter> {
    return this.harnesses;
  }

  /** The factory a run started with (pinned snapshot), or the server's current one. */
  async resolveRunFactory(run: RunRecord): Promise<CompiledFactory | undefined> {
    return (await this.findFactoryVersion(run))?.compiledIr ?? this.factory;
  }

  /** Whether this server holds the run's live workspace (needed to merge child changes). */
  hasActiveWorkspace(runId: string): boolean {
    return this.activeWorkspaces.has(runId);
  }

  /** Redacts a value with the run's active secret redactor (when it has one). */
  redactForRun(runId: string, value: unknown): unknown {
    const redactor = this.activeRedactors.get(runId);
    return redactor ? redactor.redactUnknown(value) : value;
  }

  /** Appends and broadcasts an event on a run through the same path as run events. */
  async emitRunEvent(runId: string, event: NormalizedEvent): Promise<void> {
    await this.emit(runId, event);
  }

  /** Workflow completions are persisted by the same transaction as their terminal rows. */
  workflowLifecycleFor(runId: string): WorkflowLifecycleRuntime {
    return {
      stateStore: this.stateStore,
      redactEvent: (event) => this.activeRedactors.get(runId)?.redactEvent(event) ?? event,
      publish: (record) => this.publishRunEvent(runId, record),
      cancelRun: (childRunId) => this.cancelRun(childRunId),
    };
  }

  setTaskUpdatedCallback(fn: TaskUpdatedCallback | undefined): void {
    this.onTaskUpdated = fn;
  }

  /** @deprecated Use `setTaskUpdatedCallback`. */
  setProjectTaskUpdatedCallback(fn: TaskUpdatedCallback | undefined): void {
    this.setTaskUpdatedCallback(fn);
  }

  setProjectDocumentUpdatedCallback(fn: LibraryDocumentUpdatedCallback | undefined): void {
    this.onProjectDocumentUpdated = fn;
  }

  /** Changes the factory for new runs. The others keep the one they started with. */
  setFactory(factory: CompiledFactory): void {
    this.factory = factory;
  }

  setMultiAgentMcpConfig(config: MultiAgentMcpConfig | undefined): void {
    this.multiAgentMcp = config;
  }

  getMultiAgentMcpConfig(): MultiAgentMcpConfig | undefined {
    return this.multiAgentMcp;
  }

  getCodeForge(forge: string): CodeForgeAdapter | undefined {
    return this.codeForges[forge];
  }

  setWakeCallback(fn: () => void): void {
    this.wakeCallback = fn;
  }

  /** Wakes a worker pool after a caller linked a deferred run to a Task. */
  wakeRuns(): void {
    this.wakeCallback?.();
  }

  setCoordinatorWakeCallback(fn: ((factoryId: string, delayMs: number) => void) | undefined): void {
    this.coordinatorWakeCallback = fn;
  }

  /**
   * Validates an agent run request without writing anything. Used before creating a Task and
   * starting a Run atomically, so an invalid worker/harness/repo leaves no orphan Task behind.
   */
  async validateRunRequest(req: CreateCloudRunRequest): Promise<void> {
    const prompt = req.prompt.trim();
    if (!prompt) throw new Error("Field 'prompt' is required.");
    const parent = req.parentRunId ? await this.stateStore.getRun(req.parentRunId) : null;
    if (req.parentRunId && !parent) throw new Error(`Run '${req.parentRunId}' not found.`);
    const definitionSource = req.definitionSource ?? parent?.definitionSource;
    const parentVersion = parent && !req.factory ? await this.findFactoryVersion(parent) : undefined;
    const effectiveFactory = req.factory ?? parentVersion?.compiledIr ?? this.factory;
    const triggerSource = req.triggerSource ?? (req.blueprintRunId ? "blueprint" : "api");
    const dynamic =
      req.dynamicWorker !== undefined
        ? resolveDynamicWorkerRequest({
            req,
            effectiveFactory,
            harnesses: this.harnesses,
            parent,
            triggerSource,
          })
        : undefined;
    if (definitionSource) {
      assertFitsSource(
        definitionSource,
        effectiveFactory,
        dynamic && parent
          ? {
              ...req,
              worker: parent.workerName,
              runner: parent.runnerName,
              ...(dynamic.model ? { model: dynamic.model } : {}),
              ...(dynamic.reasoningLevel ? { reasoningLevel: dynamic.reasoningLevel } : {}),
            }
          : req,
      );
    }
    if (dynamic) {
      assertRepoStart(req.repo);
      return;
    }
    if (req.responseSchema !== undefined) {
      const checked = validateResponseSchema(req.responseSchema);
      if (!checked.ok) throw new Error(checked.problems.join(" "));
    }
    const worker = findWorker(effectiveFactory, req.worker?.trim());
    const { harnessType } = resolveRunAgent(req, worker, this.forceHarnessType, {
      credentials: this.providerCredentials,
    });
    if (!this.harnesses[harnessType]) {
      throw new Error(
        `Unsupported agent '${harnessType}'. Available: ${Object.keys(this.harnesses).join(", ")}`,
      );
    }
    assertRepoStart(req.repo);
  }

  async enqueueRun(
    req: CreateCloudRunRequest,
    opts?: {
      deferWake?: boolean;
      claimImmediately?: { leaseOwner: string };
      /** Saves the new run and its first message, for a caller that saves more along with them. */
      save?: (run: RunRecord, message: RunMessageRecord) => Promise<void>;
      /** Saves the run as finished. No agent starts. */
      finished?: FinishedWork;
      /** Publish a new Task's link after saving the first message, before any worker can claim it. */
      publishTaskCreation?: (runId: string) => Promise<void>;
    },
  ): Promise<{
    run: RunRecord;
    message: RunMessageRecord;
    /** False when cancellation or a change of owner prevented release to the worker queue. */
    queueReleased?: boolean;
  }> {
    const finished = opts?.finished;
    if (opts?.publishTaskCreation && (opts.save || finished || opts.claimImmediately || !req.taskId)) {
      throw new Error("Task creation requires a Task ID and a new Run using the default queue.");
    }
    const prompt = req.prompt.trim();
    if (!prompt) {
      throw new Error("Field 'prompt' is required.");
    }

    const parent = req.parentRunId ? await this.stateStore.getRun(req.parentRunId) : null;
    let inheritedFactoryId = req.factoryId;
    if (!inheritedFactoryId && parent) {
      inheritedFactoryId = parent.factoryId;
      if (!inheritedFactoryId && parent.blueprintRunId) {
        inheritedFactoryId = (await this.stateStore.getBlueprintRun(parent.blueprintRunId))?.factoryId;
      }
    }
    const definitionSource = req.definitionSource ?? parent?.definitionSource;
    const parentVersion = parent && !req.factory ? await this.findFactoryVersion(parent) : undefined;
    const effectiveFactory = req.factory ?? parentVersion?.compiledIr ?? this.factory;
    const triggerSource = req.triggerSource ?? (req.blueprintRunId ? "blueprint" : "api");
    const dynamic =
      req.dynamicWorker !== undefined
        ? resolveDynamicWorkerRequest({
            req,
            effectiveFactory,
            harnesses: this.harnesses,
            parent,
            triggerSource,
          })
        : undefined;
    if (definitionSource) {
      assertFitsSource(
        definitionSource,
        effectiveFactory,
        dynamic && parent
          ? {
              ...req,
              worker: parent.workerName,
              runner: parent.runnerName,
              ...(dynamic.model ? { model: dynamic.model } : {}),
              ...(dynamic.reasoningLevel ? { reasoningLevel: dynamic.reasoningLevel } : {}),
            }
          : req,
      );
    }

    let worker: ResolvedWorker | undefined;
    let harnessType: string;
    let model: string | undefined;
    let reasoningLevel: string | undefined;
    let runnerName: string | undefined;
    let workerName: string;
    let responseSchema: Record<string, unknown> | undefined;
    if (dynamic) {
      harnessType = dynamic.harnessType;
      model = dynamic.model;
      reasoningLevel = dynamic.reasoningLevel;
      runnerName = dynamic.runnerName;
      workerName = dynamic.workerName;
      responseSchema = dynamic.responseSchema;
    } else {
      worker = findWorker(effectiveFactory, req.worker?.trim());
      const agent = resolveRunAgent(req, worker, this.forceHarnessType, {
        credentials: this.providerCredentials,
      });
      harnessType = agent.harnessType;
      model = agent.model;
      reasoningLevel = agent.reasoningLevel;
      runnerName = req.runner?.trim() || worker?.runner || undefined;
      workerName = req.worker?.trim() || worker?.name || "adhoc";
      if (req.responseSchema !== undefined) {
        const checked = validateResponseSchema(req.responseSchema);
        if (!checked.ok) throw new Error(checked.problems.join(" "));
        responseSchema = checked.schema;
      }
    }
    if (!this.harnesses[harnessType]) {
      throw new Error(
        `Unsupported agent '${harnessType}'. Available: ${Object.keys(this.harnesses).join(", ")}`,
      );
    }

    assertRepoStart(req.repo);
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    let factorySnapshotId = parentVersion?.id;
    if (!factorySnapshotId && effectiveFactory && !req.blueprintRunId) {
      factorySnapshotId = await saveFactoryVersion(
        this.stateStore,
        effectiveFactory,
        definitionSource?.commit,
        req.factoryFiles,
      );
    }
    const blueprintTask =
      req.blueprintRunId && !parent ? await this.stateStore.getBlueprintRun(req.blueprintRunId) : null;
    const factoryResolution = pinFactoryResolution(
      req.factoryResolution ?? parent?.factoryResolution ?? blueprintTask?.factoryResolution,
      factorySnapshotId ?? blueprintTask?.snapshotId,
    );

    const requestedRepo: RunRepoSpec | undefined = dynamic
      ? parent?.repoSpec
        ? { ...parent.repoSpec, workingBranch: undefined, autoCreatePr: false }
        : undefined
      : req.repo;
    const repoSpec: RunRepoSpec | undefined = requestedRepo
      ? {
          ...requestedRepo,
          baseBranch: requestedRepo.baseBranch?.trim() || "main",
          workingBranch:
            requestedRepo.workingBranch?.trim() ||
            `deepfactory/${runId}`,
          autoCreatePr: requestedRepo.autoCreatePr ?? false,
          prDraft: requestedRepo.prDraft ?? true,
        }
      : undefined;

    const allowedWritePaths =
      req.allowedWritePaths && req.allowedWritePaths.length > 0
        ? normalizeAllowedWritePaths(req.allowedWritePaths)
        : undefined;
    // A dynamic worker inherits the parent/root run's budget scope; its spec cannot add or widen one.
    const inheritedBudget =
      req.budget ??
      (dynamic &&
      parent?.inputs?.budget &&
      typeof parent.inputs.budget === "object" &&
      !Array.isArray(parent.inputs.budget)
        ? (parent.inputs.budget as RunBudgetConfig)
        : undefined);

    const run: RunRecord = {
      id: runId,
      ...(req.blueprintRunId ? { blueprintRunId: req.blueprintRunId } : {}),
      ...(inheritedFactoryId ? { factoryId: inheritedFactoryId } : {}),
      ...(req.parentRunId ? { parentRunId: req.parentRunId } : {}),
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      scopePath: req.scopePath ?? [],
      ...(req.stageName ? { stageName: req.stageName } : {}),
      title: req.title?.trim() || deriveTitle(prompt),
      triggerSource,
      ...(req.externalRef ? { externalRef: req.externalRef } : {}),
      ...(effectiveFactory ? { factoryName: effectiveFactory.name } : {}),
      ...(factorySnapshotId ? { factorySnapshotId } : {}),
      ...(definitionSource ? { definitionSource } : {}),
      ...(factoryResolution ? { factoryResolution } : {}),
      workerName,
      harnessType,
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(runnerName ? { runnerName } : {}),
      ...(req.resumeSessionId ? { harnessSessionId: req.resumeSessionId } : {}),
      ...(req.restoreSnapshotKey ? { workspaceSnapshotKey: req.restoreSnapshotKey } : {}),
      ...(repoSpec ? { repoSpec } : {}),
      status: finished ? "succeeded" : opts?.claimImmediately ? "running" : "queued",
      ...(finished
        ? { outputs: { summary: finished.summary }, gitOutcome: finished.gitOutcome, finishedAt: now }
        : {}),
      ...(opts?.claimImmediately
        ? {
            leaseOwner: opts.claimImmediately.leaseOwner,
            leaseExpiresAt: new Date(Date.now() + this.leaseTtlMs).toISOString(),
          }
        : {}),
      inputs: {
        prompt,
        ...(dynamic ? { dynamicWorker: dynamic.pinned } : {}),
        ...(responseSchema ? { responseSchema } : {}),
        ...(req.resumeSessionId ? { resumed: true } : {}),
        ...(inheritedBudget ? { budget: inheritedBudget } : {}),
        ...(req.sessionSnapshotKey ? { sessionSnapshotKey: req.sessionSnapshotKey } : {}),
        ...(req.startSnapshotKeys ? { startSnapshotKeys: req.startSnapshotKeys } : {}),
        ...(req.mergedRunIds ? { mergedRunIds: req.mergedRunIds } : {}),
        ...(req.taskId || req.projectTaskId
          ? { taskId: req.taskId ?? req.projectTaskId, projectTaskId: req.taskId ?? req.projectTaskId }
          : {}),
        ...(allowedWritePaths && allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
        ...(finished ? { hasNoAgent: true } : {}),
      },
      createdAt: now,
      startedAt: now,
      updatedAt: now,
    };

    const firstMessage = {
      runId,
      role: "user" as const,
      ...(req.author ? { author: req.author } : {}),
      content: prompt,
      ...(finished
        ? { status: "completed" as const, snapshotKey: req.restoreSnapshotKey, startedAt: now, finishedAt: now }
        : { status: "queued" as const }),
      createdAt: now,
    };
    // A deferred wake alone cannot stop another server polling the queue. Reserve the stored
    // row while the public Run and its first two events keep their usual queued state.
    const reservation = opts?.publishTaskCreation && {
      owner: `before-queue:${randomUUID()}`,
      publish: opts.publishTaskCreation,
    };
    const save = async (): Promise<RunMessageRecord> => {
      if (opts?.save) {
        const message = { id: `msg-${randomUUID().slice(0, 8)}`, seq: 1, ...firstMessage };
        await opts.save(run, message);
        return message;
      }
      await this.stateStore.createRun(
        reservation
          ? {
              ...run,
              status: "running",
              // Recovery takes over the lease, so the owner name alone cannot identify a partial start.
              inputs: { ...run.inputs, awaitingTaskCreation: true },
              leaseOwner: reservation.owner,
              leaseExpiresAt: new Date(Date.now() + this.leaseTtlMs).toISOString(),
            }
          : run,
      );
      return this.stateStore.appendRunMessage(firstMessage);
    };
    let message: RunMessageRecord;
    let unreleased: RunRecord | undefined;
    try {
      message = await (parent?.definitionSource ? this.saveChildInTurn(parent, save) : save());
      if (reservation && !(await this.stateStore.renewRunLease(runId, reservation.owner, this.leaseTtlMs))) {
        // Recovery can cancel the Run before this insert finishes, missing its first message.
        await this.stateStore.updateRunMessage(message.id, {
          status: "cancelled",
          finishedAt: new Date().toISOString(),
        });
        throw new Error("The server lost the Task start lease while saving the first message.");
      }

      const emitMeta = { blueprintRunId: run.blueprintRunId, stageName: run.stageName };
      await this.emit(
        runId,
        {
          kind: "user_message",
          messageId: message.id,
          content: message.content,
          ...(message.author ? { author: message.author } : {}),
        },
        emitMeta,
      );
      if (finished) {
        await this.emit(runId, { kind: "assistant_text", text: finished.summary }, emitMeta);
        await this.emit(runId, { kind: "run_status", status: "succeeded" }, emitMeta);
      } else if (!opts?.claimImmediately) {
        await this.emit(runId, { kind: "run_status", status: "queued" }, emitMeta);
      }

      this.onRunUpdated?.(run);
      this.onMessageUpdated?.(message);
      if (reservation) {
        await reservation.publish(runId);
        unreleased = await this.releaseTaskStart(run, reservation.owner);
      }
    } catch (error) {
      if (reservation) await this.cancelTaskStart(runId, reservation.owner);
      throw error;
    }

    if (unreleased) {
      const first = (await this.stateStore.listRunMessages(runId)).find((m) => m.id === message.id);
      return { run: unreleased, message: first ?? message, queueReleased: false };
    }
    if (!opts?.deferWake) this.wakeCallback?.();
    return { run, message, ...(reservation ? { queueReleased: true } : {}) };
  }

  /** Release a published start or return the Run that a stop or another owner kept out of the queue. */
  private async releaseTaskStart(run: RunRecord, owner: string): Promise<RunRecord | undefined> {
    if (await this.stateStore.renewRunLease(run.id, owner, this.leaseTtlMs)) {
      // Clear the recovery marker only after publication. A concurrent stop still vetoes release.
      await this.stateStore.updateRun(run.id, { inputs: run.inputs });
      if (await this.stateStore.restartRun(run.id, owner)) return;
    }
    const current = await this.stateStore.getRun(run.id);
    if (!current) throw new Error(`Run '${run.id}' no longer exists.`);
    if (
      current.cancelRequestedAt &&
      current.leaseOwner === owner &&
      (await this.stateStore.renewRunLease(run.id, owner, this.leaseTtlMs))
    ) {
      // No worker started, so the owner can settle the requested stop now.
      return this.finishRun(run.id, "cancelled");
    }
    return current;
  }

  /** Ordinary completion would add a missing link and publish an update for an unannounced Task. */
  private async cancelTaskStart(runId: string, owner: string): Promise<void> {
    if (!(await this.stateStore.renewRunLease(runId, owner, this.leaseTtlMs))) return;
    const pending = await this.stateStore.requestRunCancel(runId, new Date().toISOString());
    if (pending?.leaseOwner !== owner) return;
    const { awaitingTaskCreation: _, ...inputs } = pending.inputs ?? {};
    const cancelled = await this.recordRunEnd(runId, "cancelled", { inputs });
    this.onRunUpdated?.(cancelled);
  }

  async submitFollowUp(
    runId: string,
    req: { content: string; author?: string },
    opts?: { deferWake?: boolean },
  ): Promise<{ run: RunRecord; message: RunMessageRecord }> {
    const content = req.content.trim();
    if (!content) {
      throw new Error("Field 'content' is required.");
    }

    const existing = await this.stateStore.getRun(runId);
    if (!existing) {
      throw new Error(`Run '${runId}' not found.`);
    }
    if (existing.status === "paused_on_gate") {
      throw new RunFollowUpConflictError(
        `Run '${runId}' is waiting on a human gate; respond to the open gate instead of sending a follow-up.`,
      );
    }
    if (existing.blueprintRunId) {
      const blueprintRun = await this.stateStore.getBlueprintRun(existing.blueprintRunId);
      if (blueprintRun?.awaitingTaskCreation) {
        throw new RunFollowUpConflictError(
          `Run '${runId}' cannot accept a follow-up before its Task is announced.`,
        );
      }
    }

    const now = new Date().toISOString();
    const message = await this.stateStore.appendRunMessage({
      runId,
      role: "user",
      ...(req.author ? { author: req.author } : {}),
      content,
      status: "queued",
      createdAt: now,
    });

    await this.emit(runId, {
      kind: "user_message",
      messageId: message.id,
      content: message.content,
      ...(message.author ? { author: message.author } : {}),
    });

    let updatedRun = existing;
    if (
      existing.status === "succeeded" ||
      existing.status === "failed" ||
      existing.status === "cancelled"
    ) {
      await this.stateStore.requeueRun(runId);
      updatedRun = (await this.stateStore.getRun(runId)) ?? { ...existing, status: "queued" };
      await this.emit(runId, {
        kind: "run_status",
        status: "queued",
        reason: "Follow-up queued; resuming run from latest workspace snapshot.",
      });
      this.onRunUpdated?.(updatedRun);
    }

    this.onMessageUpdated?.(message);
    if (!opts?.deferWake) {
      this.wakeCallback?.();
    }
    return { run: updatedRun, message };
  }

  async cancelRun(runId: string): Promise<RunRecord> {
    const now = new Date().toISOString();
    const updated = await this.stateStore.requestRunCancel(runId, now);
    if (!updated) {
      throw new Error(`Run '${runId}' not found.`);
    }

    // Mark any queued messages as cancelled when run is immediately cancelled
    if (updated.status === "cancelled") {
      const messages = await this.stateStore.listRunMessages(runId);
      for (const m of messages) {
        if (m.status === "queued") {
          await this.stateStore.updateRunMessage(m.id, { status: "cancelled", finishedAt: now });
        }
      }
      await this.notifyWorkspaceRunFinished(updated);
    }

    await this.haltRun(updated);
    await this.cancelWorkflowJobsForRoot(runId, now);
    return updated;
  }

  /**
   * Cancels every queued/running workflow job of a root run and its non-terminal step children.
   * Emits workflow step/job completion events so SSE viewers see the cascade.
   */
  private async cancelWorkflowJobsForRoot(runId: string, at: string): Promise<void> {
    const jobs = await this.stateStore.listWorkflowJobsForRun(runId);
    const runtime = this.workflowLifecycleFor(runId);
    for (const job of jobs) {
      if (job.status === "completed" || job.status === "failed") continue;
      await finalizeCancelledWorkflowJob({
        ...runtime,
        job,
        reason: "The root run was cancelled.",
        finishedAt: at,
      });
    }
  }

  /** Tells the app about a run that was changed elsewhere. */
  announceRun(run: RunRecord): void {
    this.onRunUpdated?.(run);
  }

  /** Stops the work of a run that is saved as stopped, if this server does it, and tells the app. */
  async haltRun(run: RunRecord): Promise<void> {
    const ctrl = this.activeControllers.get(run.id);
    if (ctrl) {
      ctrl.runAbort.abort();
      ctrl.turnAbort.abort();
    }
    this.runsInLine.get(run.id)?.abort();

    await this.emit(
      run.id,
      { kind: "run_status", status: run.status, reason: "Cancellation requested by user." },
      { blueprintRunId: run.blueprintRunId, stageName: run.stageName },
    );
    this.onRunUpdated?.(run);
  }

  async interruptRun(runId: string): Promise<RunRecord> {
    const run = await this.stateStore.getRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    if (run.status !== "running") {
      throw new Error(`Run '${runId}' is not currently running (status='${run.status}').`);
    }

    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.turnAbort.abort();
    }
    return run;
  }

  /**
   * Waits for pull requests that are being opened, and starts no more of them. The next server can't
   * tell whether one was opened.
   */
  async finishPushes(): Promise<void> {
    this.isStopping = true;
    await Promise.all(this.pushes);
  }

  /** Gives up the leases of the runs in progress, so that the next server can carry on at once. */
  async releaseRuns(): Promise<void> {
    this.hasReleasedRuns = true;
    await Promise.allSettled(
      [...this.leaseOwners].map(([runId, owner]) => this.stateStore.renewRunLease(runId, owner, 0)),
    );
  }

  /**
   * Takes one run that a stopped server left unfinished, and ends it or puts it back in line.
   * Returns null if there is none, or a promise that settles once that is done.
   */
  async recoverNextRun(runId?: string): Promise<{ settled: Promise<void> } | null> {
    if (this.isStopping) return null;
    const owner = `recovery-${randomUUID().slice(0, 8)}`;
    const run = await this.stateStore.claimCutOffRun(owner, this.leaseTtlMs, runId);
    return run && { settled: this.settleCutOffRun(run, owner) };
  }

  private async settleCutOffRun(run: RunRecord, owner: string): Promise<void> {
    if (run.inputs?.awaitingTaskCreation === true) {
      return this.cancelTaskStart(run.id, owner);
    }
    const messages = await this.stateStore.listRunMessages(run.id);
    const childRuns = await this.listChildRuns(run.id);
    const plan = planCutOffRun({ run, messages, childRuns });
    const snapshotKey = messages.filter((m) => m.snapshotKey).at(-1)?.snapshotKey;
    if (snapshotKey && snapshotKey !== run.workspaceSnapshotKey) {
      await this.saveTurnResult(run.id, snapshotKey);
    }
    await this.clearCutOffTurn(run.id, messages);
    // That can take a while, and another server may have claimed the run since.
    if (!(await this.stateStore.renewRunLease(run.id, owner, this.leaseTtlMs / 2))) return;
    if (plan.action === "end") {
      const { cancelRequestedAt } = (await this.stateStore.getRun(run.id))!;
      await (cancelRequestedAt
        ? this.finishRun(run.id, "cancelled")
        : this.finishRun(run.id, plan.status, plan.error));
      return;
    }

    if (plan.restarts?.status === "running") {
      await this.stateStore.updateRunMessage(plan.restarts.id, { status: "queued" });
      this.onMessageUpdated?.({ ...plan.restarts, status: "queued" });
    }
    if (!(await this.stateStore.restartRun(run.id, owner, plan.restarts?.id))) {
      const fresh = await this.stateStore.getRun(run.id);
      if (fresh?.leaseOwner === owner) await this.finishRun(run.id, "cancelled");
      return;
    }
    const emitMeta = { blueprintRunId: run.blueprintRunId, stageName: run.stageName };
    if (plan.restarts) {
      const notice = { code: SERVER_STOPPED, message: plan.reason, fatal: false };
      await this.emit(run.id, { kind: "error", ...notice }, emitMeta);
    }
    await this.emit(run.id, { kind: "run_status", status: "queued", reason: plan.reason }, emitMeta);
    this.onRunUpdated?.((await this.stateStore.getRun(run.id))!);
    this.wakeCallback?.();
  }

  /** The engine saves a turn on its message first, so the server can stop before the run has it. */
  async saveTurnResult(runId: string, workspaceSnapshotKey: string): Promise<void> {
    let summary = "";
    let harnessSessionId: string | undefined;
    for (const { event } of await this.stateStore.listEvents({ runId })) {
      if (event.kind === "session_init") harnessSessionId = event.sessionId;
      if (event.kind === "assistant_text") summary = event.text;
      if (event.kind === "run_completed" && event.summary) summary = event.summary;
    }
    await this.stateStore.updateRun(runId, {
      workspaceSnapshotKey,
      outputs: { summary },
      ...(harnessSessionId ? { harnessSessionId } : {}),
    });
    const diff = await this.getRunDiff(runId);
    if (!diff?.branchName) return;
    const { gitOutcome } = (await this.stateStore.getRun(runId))!;
    const { stats, branchName, baseSha, headSha } = diff;
    await this.stateStore.updateRun(runId, {
      gitOutcome: { ...gitOutcome, ...stats, branchName, baseSha, headSha },
    });
  }

  /**
   * Removes the sandbox of a cut-off turn, where its agent may still be working, and stops the child
   * runs it started, and theirs. If the turn starts again, it starts its own, and nobody would
   * collect the work of these.
   */
  private async clearCutOffTurn(runId: string, messages: RunMessageRecord[]): Promise<void> {
    await this.releaseLeftoverSandbox(runId);
    const turnStart = messages.find((m) => m.status === "running")?.startedAt;
    if (turnStart) await this.stopChildRuns(runId, turnStart);
  }

  /** Stops the unfinished child runs of a run, and theirs, that were created from `since` on. */
  async stopChildRuns(parentRunId: string, since = ""): Promise<void> {
    for (const child of await this.stateStore.listRuns({ parentRunId, limit: 1000 })) {
      if (child.createdAt! < since) continue;
      if (child.status === "queued" || child.status === "running") await this.cancelRun(child.id);
      await this.stopChildRuns(child.id);
    }
  }

  /** Ends a stage's run that a stopped server left unfinished, which also ends the run's token. */
  async endInterruptedRun(
    runId: string,
    status: "succeeded" | "failed" | "cancelled",
    error?: { code: string; message: string },
  ): Promise<RunRecord> {
    await this.clearCutOffTurn(runId, await this.stateStore.listRunMessages(runId));
    return this.finishRun(runId, status, error);
  }

  private async recordRunEnd(
    runId: string,
    status: "succeeded" | "failed" | "cancelled",
    { error, inputs }: { error?: { code: string; message: string }; inputs?: RunRecord["inputs"] },
  ): Promise<RunRecord> {
    const finishedAt = new Date().toISOString();
    for (const message of await this.stateStore.listRunMessages(runId)) {
      if (message.status !== "queued" && message.status !== "running") continue;
      const settled = { status: status === "cancelled" ? status : ("failed" as const), finishedAt };
      await this.stateStore.updateRunMessage(message.id, settled);
      this.onMessageUpdated?.({ ...message, ...settled });
    }
    await this.stateStore.updateRun(runId, {
      status,
      ...(inputs ? { inputs } : {}),
      ...(error ? { errorCode: error.code, errorMessage: error.message } : {}),
      finishedAt,
    });
    const run = (await this.stateStore.getRun(runId))!;
    const emitMeta = { blueprintRunId: run.blueprintRunId, stageName: run.stageName };
    if (error) await this.emit(runId, { kind: "error", ...error, fatal: true }, emitMeta);
    await this.emit(
      runId,
      { kind: "run_status", status, ...(error ? { reason: error.message } : {}) },
      emitMeta,
    );
    return run;
  }

  private async finishRun(
    runId: string,
    status: "succeeded" | "failed" | "cancelled",
    error?: { code: string; message: string },
  ): Promise<RunRecord> {
    const run = await this.recordRunEnd(runId, status, { error });
    await this.reportToParent(run);
    await this.notifyWorkspaceRunFinished(run);
    this.onRunUpdated?.(run);
    return run;
  }

  /** Enqueues a deduplicated background coordinator wake event and syncs linked board tasks when a factory-linked worker run finishes. */
  private async notifyWorkspaceRunFinished(run: RunRecord): Promise<void> {
    if (!run.factoryId || run.blueprintRunId || run.parentRunId) return;
    if (run.status !== "succeeded" && run.status !== "failed" && run.status !== "cancelled") return;
    try {
      await syncRunOutcomeToTasks(this.stateStore, run, this.onTaskUpdated);
    } catch {
      // Never fail run completion if project task sync fails.
    }
    const nowMs = Date.now();
    const finishedAt = run.finishedAt ?? new Date(nowMs).toISOString();
    const availableAt = new Date(nowMs + this.coordinatorDebounceMs).toISOString();
    const dedupeKey = `run:${run.id}:${run.status}:${finishedAt}`;
    const redactor = new SecretRedactor();
    const rawSummary = typeof run.outputs?.summary === "string" ? run.outputs.summary : undefined;
    const summary = rawSummary ? redactor.redactString(rawSummary).slice(0, 1_000) : undefined;
    const errorMessage = run.errorMessage ? redactor.redactString(run.errorMessage).slice(0, 500) : undefined;
    try {
      const event = await this.stateStore.enqueueCoordinatorEvent({
        factoryId: run.factoryId,
        kind: "child_run_finished",
        dedupeKey,
        payload: {
          runId: run.id,
          workerName: run.workerName,
          ...(run.title ? { title: redactor.redactString(run.title).slice(0, 200) } : {}),
          status: run.status,
          ...(summary ? { summary } : {}),
          ...(run.errorCode ? { errorCode: run.errorCode } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(run.gitOutcome ? { gitOutcome: run.gitOutcome } : {}),
          finishedAt,
        },
        availableAt,
        createdAt: new Date(nowMs).toISOString(),
      });
      if (event) {
        this.coordinatorWakeCallback?.(run.factoryId, this.coordinatorDebounceMs);
      }
    } catch {
      // Never fail run completion if workspace no longer exists or event enqueue fails.
    }
  }

  /** Tells the parent of a child run how it ended. */
  private async reportToParent(run: RunRecord): Promise<void> {
    if (!run.parentRunId || isBlueprintStageRun(run)) return;
    const summary = typeof run.outputs?.summary === "string" ? run.outputs.summary : "";
    await this.stateStore.postMailboxMessage({
      fromRunId: run.id,
      toRunId: run.parentRunId,
      kind: "result",
      body:
        run.status === "succeeded"
          ? summary || `Child run ${run.id} completed successfully.`
          : `Child run ${run.id} ended with status=${run.status}${run.errorMessage ? `: ${run.errorMessage}` : ""}`,
      createdAt: run.finishedAt!,
    });
  }

  /** Removes the sandboxes a stopped server left for a run. Nobody may be working on the run. */
  async releaseLeftoverSandbox(runId: string): Promise<void> {
    await this.sandboxProvider.releaseLeftover?.(runId).catch(() => {});
  }

  /**
   * Pushes the work a finished Blueprint run saved, and opens its pull request. The run's sandbox is
   * gone by then, so this puts the files back in a new one. The run gets `gitOutcome.pushStarted`
   * just before the push and `gitOutcome.pushed` after it. With only the first, there may be a pull
   * request that nobody saved.
   */
  async openPullRequest(
    runId: string,
    options: {
      factory?: CompiledFactory;
      repo: RunRepoSpec;
      blueprintRunId: string;
      /** What the pull request's description says about the work. */
      summary: string;
      /** Throw from this to leave everything as it is. */
      onBeforePush: () => Promise<void>;
      /** Called once the run has `pushStarted`. Throw from this if the push must not go on after all. */
      onPushStarted: () => Promise<void>;
    },
  ): Promise<void> {
    const run = (await this.stateStore.getRun(runId))!;
    const snapshotKey = run.workspaceSnapshotKey;
    if (!snapshotKey) return;
    // Nothing else tells the app that the task is past its last stage.
    this.onRunUpdated?.(run);
    const repoSpec = { ...options.repo, autoCreatePr: true };
    await this.inTaskSandbox({ ...options, run, repo: repoSpec, snapshotKey }, async (workspace) => {
      const { missingFiles, checkLimits, ...target } = workspace;
      await removeLegacyStagedFiles(this.sandboxProvider, target.handle);
      const saved = await this.artifactStore.get(snapshotKey);
      const leftover = saved
        ? findLeftoverConflicts(JSON.parse(new TextDecoder().decode(saved)) as WorkspaceSnapshotBundle)
        : undefined;

      const savedOutcome = { filesChanged: 0, insertions: 0, deletions: 0, ...run.gitOutcome };
      const gitOutcome = await pushBranchAndOpenPr({
        ...target,
        sandbox: this.sandboxProvider,
        runId,
        title: getPullRequestTitle(run),
        intro: `Automated changes from DeepFactory task \`${options.blueprintRunId}\`.`,
        summary: options.summary,
        notes: describePullRequestProblems({ leftover, missingFiles }),
        repoSpec,
        gitOutcome: savedOutcome,
        onBeforePush: async () => {
          checkLimits();
          await options.onBeforePush();
          await this.stateStore.updateRun(runId, {
            repoSpec,
            gitOutcome: { ...savedOutcome, pushStarted: true },
          });
          await options.onPushStarted();
        },
      });
      if (!gitOutcome.pushed) return;
      await this.stateStore.updateRun(runId, { gitOutcome });
      this.onRunUpdated?.((await this.stateStore.getRun(runId))!);
    });
  }

  /**
   * Merges the work of stages that ran at the same time, in the order given, and saves the result.
   * No agent takes part. The same work always gives the same result, so this can start over.
   */
  async mergeStages(options: {
    factory: CompiledFactory;
    repo: RunRepoSpec;
    blueprintRunId: string;
    /** The files they all started from. */
    startSnapshotKey?: string;
    /** Each stage with its last run. */
    branches: Array<{ stage: string; run: RunRecord }>;
  }): Promise<MergedStages> {
    const { branches, startSnapshotKey } = options;
    const run = branches.at(-1)!.run;
    return this.inTaskSandbox({ ...options, run, snapshotKey: startSnapshotKey }, async (workspace) => {
      const { handle, repoMeta, checkLimits } = workspace;
      const shared = { artifacts: this.artifactStore, sandbox: this.sandboxProvider, handle };
      const conflicts: MergedStages["conflicts"] = [];
      const leftOut = [...workspace.missingFiles];
      const merged: string[] = [];
      for (const { stage, run } of branches) {
        const key = run.workspaceSnapshotKey;
        const changes = key && (await readHandoff(this.artifactStore, key, { isSameTask: true }));
        if (!changes) continue;
        leftOut.push(...changes.leftOut);
        const result = await mergeChanges({
          ...shared,
          changes,
          startSnapshotKeys: startSnapshotKey ? [startSnapshotKey] : [],
          label: run.id,
          who: { ours: merged.length > 0 ? joinNames(merged) : "the stages before", theirs: `'${stage}'` },
          allowConflicts: true,
          isSameTask: true,
        });
        checkLimits();
        if (result.problem) {
          const hint = result.problem === "old-git" ? " Merging takes git 2.38 or newer in the sandbox." : "";
          throw new Error(`the changes from '${stage}' don't fit: ${result.detail}.${hint}`);
        }
        conflicts.push(...result.conflicts.map((conflict) => ({ ...conflict, stage })));
        merged.push(`'${stage}'`);
      }
      const { snapshotKey, gitOutcome } = await captureWorkspaceSnapshot({
        ...shared,
        runId: run.id,
        messageId: "merged",
        harnessType: run.harnessType,
        sessionStatePaths: [],
        repoMeta,
        // Each stage's files were small enough to save, so what they add up to is kept as well.
        maxSnapshotBytes: Infinity,
      });
      checkLimits();
      return { snapshotKey, gitOutcome, conflicts, leftOut: [...new Set(leftOut)] };
    });
  }

  /** Puts a task's files in a sandbox of their own, without an agent, for as long as `use` takes. */
  private async inTaskSandbox<T>(
    options: {
      factory?: CompiledFactory;
      repo: RunRepoSpec;
      blueprintRunId: string;
      /** Its worker decides which runner the sandbox gets. No agent may be working on it. */
      run: RunRecord;
      snapshotKey?: string;
    },
    use: (workspace: {
      handle: SandboxHandle;
      repoMeta: HydrateRepoResult;
      codeForge?: CodeForgeAdapter;
      secretScope: SecretScope;
      missingFiles: string[];
      /** Throws once the sandbox has reached a limit. What its commands did since then may be incomplete. */
      checkLimits: () => void;
    }) => Promise<T>,
  ): Promise<T> {
    const { repo, run, blueprintRunId, snapshotKey } = options;
    const factory = options.factory ?? this.factory;
    const codeForge = this.codeForges[repo.codeForge ?? "github"];
    const secretScope = {
      factoryName: factory?.name ?? "deepfactory",
      workerName: run.workerName,
      purpose: "worker" as const,
    };
    const sandbox = this.sandboxProvider;

    // A server that stopped halfway through this may have left its sandbox behind.
    await this.releaseLeftoverSandbox(run.id);
    const target = await sandbox.resolveRunner(resolveRunner(factory, run.runnerName));
    let reachedLimit: ReachedLimit | undefined;
    const limited = await LimitedSandbox.allocate(
      sandbox,
      {
        blueprintRunId,
        runId: run.id,
        target,
        isServerFactory: !run.definitionSource,
        env: {},
        networkPolicy: findNetworkPolicy(factory, run.workerName),
      },
      {
        limits: this.limits,
        onLimit: (limit) => {
          reachedLimit = limit;
        },
      },
    );
    const { handle } = limited;
    const checkLimits = () => {
      if (reachedLimit) throw new Error(reachedLimit.message);
    };
    try {
      const repoMeta = await hydrateWorkspaceRepo({
        sandbox,
        handle,
        runId: run.id,
        repoSpec: repo,
        codeForge,
        repoCache: this.repoCache,
        secretScope,
      });
      const { missingFiles } = snapshotKey
        ? await restoreWorkspaceSnapshot({
            artifacts: this.artifactStore,
            sandbox,
            handle,
            snapshotKey,
            filesOnly: true,
          })
        : { missingFiles: [] };
      return await use({ handle, repoMeta, codeForge, secretScope, missingFiles, checkLimits });
    } finally {
      await limited.release();
    }
  }

  async listChildRuns(parentRunId: string): Promise<RunRecord[]> {
    return this.stateStore.listRuns({ parentRunId, limit: 100 });
  }

  /**
   * Starts a run for another run. The child gets a copy of the parent's files as they are now, and
   * leaves its changes for the parent to apply: it has a branch of its own and opens no pull
   * request. Pass `repo` for an independent run from a clean clone instead. Without `worker`, the
   * child gets its parent's.
   */
  async spawnChildRun(
    parentRunId: string,
    req: Omit<CreateCloudRunRequest, "parentRunId" | "startSnapshotKeys">,
    opts?: { deferWake?: boolean; claimImmediately?: { leaseOwner: string } },
  ): Promise<{
    run: RunRecord;
    message: RunMessageRecord;
    mailbox: RunMailboxMessage;
    start?: ChildStart;
  }> {
    const parent = await this.stateStore.getRun(parentRunId);
    if (!parent) {
      throw new Error(`Parent run '${parentRunId}' not found.`);
    }
    if (isDynamicWorkerRun(parent)) {
      throw new Error("A dynamic worker run can't start child runs.");
    }

    const dynamic = req.dynamicWorker !== undefined;
    // Enforce Open Factory Spec spawnableBy guardrails when targeting a factory worker.
    // Dynamic worker specs are run-scoped, so spawnableBy does not apply to them.
    const factory = (await this.findFactoryVersion(parent))?.compiledIr ?? this.factory;
    const workerName = req.worker?.trim();
    if (!dynamic) {
      const targetWorker = findWorker(factory, workerName || parent.workerName);
      if (
        workerName &&
        targetWorker &&
        !targetWorker.spawnableBy.includes(parent.workerName)
      ) {
        throw new Error(
          `Worker '${parent.workerName}' is not permitted to spawn worker '${workerName}' (spawnableBy: [${targetWorker.spawnableBy.join(", ")}]).`,
        );
      }
    }

    await this.assertMayStartChild(parent);
    const reachedLimit = await this.usageLimits.findReachedLimit(parent);
    if (reachedLimit) {
      throw new Error(`${reachedLimit} No child runs can start any more. Finish with what you have.`);
    }

    const childRepo = dynamic
      ? parent.repoSpec
        ? { ...parent.repoSpec, workingBranch: undefined, autoCreatePr: false }
        : undefined
      : req.repo ?? (parent.repoSpec
          ? { ...parent.repoSpec, workingBranch: undefined, autoCreatePr: false }
          : undefined);
    const { snapshotKeys, ...start }: ChildStart & { snapshotKeys?: string[] } =
      (dynamic || !req.repo) && parent.repoSpec
        ? await this.saveFilesForChild(parent)
        : { leftOut: [] };

    const created = await this.enqueueRun(
      {
        ...req,
        ...(dynamic ? {} : { worker: workerName || parent.workerName }),
        parentRunId,
        triggerSource: req.triggerSource ?? `parent:${parentRunId}`,
        ...(childRepo ? { repo: childRepo } : { repo: undefined }),
        ...(snapshotKeys ? { startSnapshotKeys: snapshotKeys } : {}),
        author: req.author ?? `parent:${parentRunId}`,
      },
      opts,
    );
    // A stop finds the child runs that exist when it's saved, so it may have missed this one.
    if ((await this.stateStore.getRun(parentRunId))?.cancelRequestedAt) {
      await this.cancelRun(created.run.id);
      throw new Error("This run was stopped, so it can't start child runs.");
    }

    const mailbox = await this.stateStore.postMailboxMessage({
      fromRunId: parentRunId,
      toRunId: created.run.id,
      kind: "message",
      body: req.prompt.trim(),
      createdAt: new Date().toISOString(),
    });

    return {
      ...created,
      mailbox,
      ...(start.leftOut.length > 0 || start.warning ? { start } : {}),
    };
  }

  private saveChildInTurn<T>(parent: RunRecord, save: () => Promise<T>): Promise<T> {
    const saved = this.lastChildStart.then(async () => {
      await this.assertMayStartChild(parent);
      return save();
    });
    this.lastChildStart = saved.catch(() => {});
    return saved;
  }

  /** Keeps a factory from a repo from filling the server with runs. */
  private async assertMayStartChild(parent: RunRecord): Promise<void> {
    if (!parent.definitionSource) return;
    if (isSubAgentChildRun(parent)) {
      throw new Error("A child run can't start child runs of its own when its factory comes from a repo.");
    }
    const task = parent.blueprintRunId ? await this.stateStore.getBlueprintRun(parent.blueprintRunId) : null;
    const runs = task
      ? await this.stateStore.listRunTree(task.id)
      : await this.stateStore.listRuns({ parentRunId: parent.id, limit: 1000 });
    // A retry or a reply is new work that a person asked for.
    const reply = (await this.stateStore.listRunMessages(parent.id))
      .filter((message) => message.startedAt && message.seq > 1)
      .at(-1);
    const since = [task?.retriedAt ?? "", reply?.startedAt ?? ""].sort().at(-1)!;
    const children = runs.filter(
      (run) => run.parentRunId && !isBlueprintStageRun(run) && run.createdAt! >= since,
    );
    if (children.length >= MAX_CHILD_RUNS) {
      throw new Error(
        `This task has started ${MAX_CHILD_RUNS} child runs, the most it may start when its factory comes from a repo. Finish with what you have.`,
      );
    }
  }

  /** Finds or makes the snapshot a new child starts from. */
  private async saveFilesForChild(
    parent: RunRecord,
  ): Promise<ChildStart & { snapshotKeys?: string[] }> {
    const workspace = this.activeWorkspaces.get(parent.id);
    let snapshotKey = parent.workspaceSnapshotKey;
    let earlierKeys = readStartSnapshotKeys(parent);
    let warning: string | undefined;
    if (workspace) {
      const { handle, repoMeta, redactor } = workspace;
      const saved = await inTurn(workspace, () =>
        captureWorkspaceSnapshot({
          artifacts: this.artifactStore,
          sandbox: this.sandboxProvider,
          handle,
          runId: parent.id,
          messageId: `for-child-${randomUUID().slice(0, 8)}`,
          harnessType: parent.harnessType,
          sessionStatePaths: [],
          redactor,
          // The child clones from the remote, which doesn't have the commit this run's own parent left it.
          repoMeta: repoMeta && { ...repoMeta, baseSha: repoMeta.remoteBaseSha ?? repoMeta.baseSha },
        }),
      );
      snapshotKey = saved.snapshotKey;
      earlierKeys = [];
    } else if (parent.status === "running" || parent.status === "cancelling") {
      warning = snapshotKey
        ? "The parent is running on another server, so the child starts from the files its last message left. It doesn't have changes made since."
        : "The parent is running on another server, so the child starts from a clean clone, without the parent's changes.";
    }
    if (!snapshotKey) return { leftOut: [], ...(warning ? { warning } : {}) };

    const handoff = await readHandoff(this.artifactStore, snapshotKey);
    if (!handoff?.baseSha) {
      return {
        leftOut: [],
        warning: "The parent's files couldn't be copied, so the child starts from a clean clone.",
      };
    }
    assertHandoffFits(handoff, { maxBytes: this.maxHandoffBytes });
    return { snapshotKeys: [...earlierKeys, snapshotKey], leftOut: handoff.leftOut, ...(warning ? { warning } : {}) };
  }

  private async getFinishedChild(parentRunId: string, childRunId: string): Promise<RunRecord> {
    const child = await this.stateStore.getRun(childRunId);
    if (!child || child.parentRunId !== parentRunId) {
      throw new Error(`Run '${childRunId}' isn't a child of run '${parentRunId}'.`);
    }
    if (child.status !== "succeeded" && child.status !== "failed" && child.status !== "cancelled") {
      throw new Error(`Child run '${childRunId}' hasn't finished (status: ${child.status}).`);
    }
    return child;
  }

  /** What a finished child changed, compared with the files it started from. */
  async getChildChanges(
    parentRunId: string,
    childRunId: string,
    opts?: { path?: string; offset?: number },
  ): Promise<ChildChanges & { status: RunRecord["status"] }> {
    const child = await this.getFinishedChild(parentRunId, childRunId);
    const handoff = child.workspaceSnapshotKey
      ? await readHandoff(this.artifactStore, child.workspaceSnapshotKey)
      : null;
    return { status: child.status, ...describeChanges(handoff ?? { files: [], leftOut: [] }, opts) };
  }

  /** Merges a finished child's changes into the workspace of its running parent. */
  async applyChildChanges(
    parentRunId: string,
    childRunId: string,
    opts: { allowConflicts?: boolean; allowUnfinished?: boolean } = {},
  ): Promise<ApplyResult & { leftOut: string[] }> {
    const child = await this.getFinishedChild(parentRunId, childRunId);
    if (child.status !== "succeeded" && !opts.allowUnfinished) {
      throw new Error(
        `Child run '${childRunId}' ended as ${child.status}, so its changes may be incomplete. Review them first, then set allowUnfinished to apply them anyway.`,
      );
    }
    const workspace = this.activeWorkspaces.get(parentRunId);
    if (!workspace) {
      throw new Error(`Run '${parentRunId}' has no workspace on this server to apply changes to.`);
    }
    const changes = child.workspaceSnapshotKey
      ? await readHandoff(this.artifactStore, child.workspaceSnapshotKey)
      : null;
    const result = await inTurn(workspace, () =>
      applyChildChanges({
        artifacts: this.artifactStore,
        sandbox: this.sandboxProvider,
        handle: workspace.handle,
        childRunId,
        changes: changes ?? { files: [], leftOut: [] },
        startSnapshotKeys: readStartSnapshotKeys(child),
        allowConflicts: opts.allowConflicts,
        maxBytes: this.maxHandoffBytes,
      }),
    );
    return { ...result, leftOut: changes?.leftOut ?? [] };
  }

  /** Queues an update to a run's `outputs` JSON without overwriting concurrent keys. */
  private queueRunOutputPatch(runId: string, patch: Record<string, unknown>): Promise<void> {
    const previous = this.runOutputUpdates.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const current = await this.stateStore.getRun(runId);
      if (!current) return;
      await this.stateStore.updateRun(runId, {
        outputs: { ...(current.outputs ?? {}), ...patch },
      });
    });
    this.runOutputUpdates.set(runId, next);
    void next
      .finally(() => {
        if (this.runOutputUpdates.get(runId) === next) this.runOutputUpdates.delete(runId);
      })
      .catch(() => {});
    return next;
  }

  private async persistInlineSubagents(host: InlineSubagentHost): Promise<void> {
    const snapshot = host.records.map((record) => ({
      ...record,
      ...(record.usage ? { usage: { ...record.usage } } : {}),
    }));
    await this.queueRunOutputPatch(host.runId, { inlineSubagents: snapshot });
  }

  private async announceRunById(runId: string): Promise<void> {
    const latest = await this.stateStore.getRun(runId);
    if (latest) this.onRunUpdated?.(latest);
  }

  /** Lists the inline subagents of a run: live ones from the active sandbox, or the saved records. */
  async listInlineSubagents(runId: string): Promise<InlineSubagentRecord[]> {
    const host = this.activeInlineHosts.get(runId);
    if (host) {
      return host.records.map((record) => ({
        ...record,
        ...(record.usage ? { usage: { ...record.usage } } : {}),
      }));
    }
    const run = await this.stateStore.getRun(runId);
    return readInlineSubagentRecords(run?.outputs);
  }

  /**
   * Starts an inline subagent in the parent run's live sandbox, sharing its workspace and git
   * working tree. Returns as soon as the process is running; wait with `waitForInlineSubagents`.
   */
  async spawnInlineSubagent(
    callerRunId: string,
    req: SpawnInlineSubagentRequest,
  ): Promise<InlineSubagentRecord> {
    if (!this.inlineSubagents.enabled) {
      throw new Error("In-sandbox subagents are disabled on this server.");
    }
    const callerRun = await this.stateStore.getRun(callerRunId);
    if (callerRun && isDynamicWorkerRun(callerRun)) {
      throw new Error("A dynamic worker run can't start in-sandbox subagents.");
    }
    const host = this.activeInlineHosts.get(callerRunId);
    if (!host) {
      throw new Error(
        `Run '${callerRunId}' has no active sandbox on this server, so it can't start an in-sandbox subagent. Use spawn_child_run for a separate sandbox.`,
      );
    }
    if (host.runAbort.aborted || host.getTurnSignal().aborted) {
      throw new Error("This run is stopping or its turn was interrupted, so it can't start an in-sandbox subagent.");
    }
    const parent = await this.stateStore.getRun(callerRunId);
    if (
      !parent ||
      parent.cancelRequestedAt ||
      parent.status === "succeeded" ||
      parent.status === "failed" ||
      parent.status === "cancelled"
    ) {
      throw new Error(`Run '${callerRunId}' is no longer active, so it can't start an in-sandbox subagent.`);
    }
    const prompt = typeof req.prompt === "string" ? req.prompt.trim() : "";
    if (!prompt) throw new Error("Tool argument 'prompt' is required.");

    const startingCount = host.active.size + host.starting.size;
    if (startingCount >= this.inlineSubagents.maxConcurrentPerRun) {
      throw new Error(
        `Run '${callerRunId}' already has ${startingCount} in-sandbox subagent${startingCount === 1 ? "" : "s"} running (limit: ${this.inlineSubagents.maxConcurrentPerRun}). Wait for one to finish before starting another, or use spawn_child_run for a separate sandbox.`,
      );
    }
    if (host.records.length + host.starting.size >= this.inlineSubagents.maxPerRun) {
      throw new Error(
        `Run '${callerRunId}' has started ${host.records.length} in-sandbox subagents, the most it may start (${this.inlineSubagents.maxPerRun}).`,
      );
    }
    const subagentId = `sub-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    host.starting.set(subagentId, controller);
    try {
    const reachedLimit = await this.usageLimits.findReachedLimit(parent);
    if (reachedLimit) {
      throw new Error(`${reachedLimit} No in-sandbox subagents can start any more. Finish with what you have.`);
    }
    const budgetCheck = checkRunBudget(
      host.getCumulativeUsage() ?? parent.usage,
      host.effectiveBudget,
    );
    if (budgetCheck.exceeded) {
      throw new Error(`${budgetCheck.reason} No in-sandbox subagents can start any more.`);
    }

    const requestedWorker = typeof req.worker === "string" ? req.worker.trim() : "";
    let targetWorker = host.worker;
    if (requestedWorker) {
      const found = host.factory ? findWorker(host.factory, requestedWorker) : undefined;
      if (!found) {
        if (requestedWorker === parent.workerName && host.worker) targetWorker = host.worker;
        else {
          const names = host.factory ? Object.keys(host.factory.workers).join(", ") : "";
          throw new UnknownWorkerError(
            `Worker '${requestedWorker}' isn't in this factory.${names ? ` Choose one of: ${names}.` : ""}`,
          );
        }
      } else {
        targetWorker = found;
      }
      if (targetWorker && !targetWorker.spawnableBy.includes(parent.workerName)) {
        throw new Error(
          `Worker '${parent.workerName}' is not permitted to spawn worker '${requestedWorker}' (spawnableBy: [${targetWorker.spawnableBy.join(", ")}]).`,
        );
      }
    }

    const requestedHarness = typeof req.harness === "string" ? req.harness.trim() : "";
    const harnessType = requestedHarness || host.harness.type;
    const baseHarness =
      harnessType === host.harness.type ? host.harness : this.harnesses[harnessType];
    if (!baseHarness) {
      throw new Error(
        `Unsupported agent '${harnessType}'. Available: ${Object.keys(this.harnesses).join(", ")}`,
      );
    }

    const inheritedModel = resolveWorkerModel(targetWorker, harnessType);
    const sameHarness = harnessType === host.harness.type;
    const workerChanged = Boolean(requestedWorker) && targetWorker !== host.worker;
    const model =
      (typeof req.model === "string" && req.model.trim()) ||
      (workerChanged
        ? inheritedModel.model
        : sameHarness
          ? host.model
          : inheritedModel.model) ||
      undefined;
    const reasoningLevel =
      (typeof req.reasoningLevel === "string" && req.reasoningLevel.trim()) ||
      (workerChanged
        ? inheritedModel.reasoningLevel
        : sameHarness
          ? host.reasoningLevel
          : inheritedModel.reasoningLevel) ||
      undefined;
    if (host.definitionSource) {
      assertFitsSource(host.definitionSource, host.factory, {
        prompt,
        ...(requestedWorker ? { worker: requestedWorker } : {}),
        harness: harnessType,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
      });
    }

    const parentTurnSignal = host.getTurnSignal();
    const spawnSignal = AbortSignal.any([
      host.runAbort,
      parentTurnSignal,
      controller.signal,
    ]);

    try {
      let authEnv: Record<string, string>;
      if (!requestedWorker || targetWorker === host.worker) {
        authEnv = { ...host.modelAuthEnv };
      } else {
        authEnv = { ...host.modelAuthEnv };
        const envAuth = resolveEnvironmentAuth(
          baseHarness,
          targetWorker,
          providerAuthEnv(process.env, this.providerCredentials),
        );
        for (const [name, value] of Object.entries(envAuth)) {
          if (authEnv[name]) continue;
          const endpointUsesKey = host.modelEndpoints?.some((endpoint) => endpoint.keyName === name);
          authEnv[name] = endpointUsesKey && host.modelToken ? host.modelToken : value;
        }
        if (harnessType !== "mock" && targetWorker) {
          const secretNames = new Set<string>(targetWorker.secrets);
          if (
            targetWorker.execution.kind === "harness" &&
            targetWorker.execution.harness.auth?.source === "secret" &&
            targetWorker.execution.harness.auth.secretName
          ) {
            secretNames.add(targetWorker.execution.harness.auth.secretName);
          }
          if (secretNames.size > 0) {
            const resolved = host.definitionSource
              ? this.repoFactories!.secrets.resolve(host.definitionSource, [...secretNames])
              : await this.secretProvider.resolve([...secretNames], {
                  factoryName: host.secretScope.factoryName,
                  workerName: targetWorker.name,
                  purpose: "worker",
                });
            for (const [name, value] of Object.entries(resolved)) {
              const endpointUsesKey = host.modelEndpoints?.some(
                (endpoint) => endpoint.keyName === name,
              );
              authEnv[name] = endpointUsesKey && host.modelToken ? host.modelToken : value;
            }
          }
        }
      }

      const parentRuntimeDir = harnessRuntimeDir(host.harness);
      const subRuntimeDir = inlineSubagentRuntimeDir(parentRuntimeDir, subagentId);
      let isolated = isolateSubagentHarness(baseHarness, subRuntimeDir);
      await ensureHarnessRuntimeDir(this.sandboxProvider, host.handle, subRuntimeDir, {
        harnessType: isolated.type,
        signal: spawnSignal,
      });

      const subMcpServers: Record<string, McpServerEntry> = {};
      for (const [name, entry] of Object.entries(targetWorker?.mcpServers ?? {})) {
        if (name === MULTI_AGENT_MCP_SERVER_NAME) continue;
        subMcpServers[name] = entry;
      }
      const targetHooks = targetWorker?.hooks ?? [];
      if (host.definitionSource && targetHooks.length > 0) {
        throw new HookStagingError(
          "UNSUPPORTED_HOOK_FORMAT",
          "Hooks aren't allowed in a repository's own factory.",
        );
      }
      const baseWorkerPrompt =
        targetWorker?.prompt ??
        host.baseSystemPrompt ??
        "You are a DeepFactory cloud software engineering agent. Inspect the workspace, make requested changes carefully, verify with tests, and summarize your work clearly.";
      const subSystemPrompt = buildInlineSubagentSystemPrompt({
        parentRunId: callerRunId,
        subagentId,
        basePrompt: baseWorkerPrompt,
        ...(host.workspaceContext ? { workspaceContext: host.workspaceContext } : {}),
      });
      const staged = await stageHarnessFiles({
        sandbox: this.sandboxProvider,
        handle: host.handle,
        harness: isolated,
        signal: spawnSignal,
        validate: (files, activeHarness) =>
          assertStagedOutsideWorkspace(
            Object.keys(files),
            host.handle.workspaceDir,
            activeHarness.type,
          ),
        build: async (activeHarness) => {
          const runtimeDir = resolveInSandbox(
            host.handle.rootDir,
            harnessRuntimeDir(activeHarness),
          );
          const stagedHooks =
            targetHooks.length > 0
              ? await buildHookStagedFiles(
                  targetHooks,
                  activeHarness.type,
                  runtimeDir,
                  (hookPath) => this.sandboxProvider.getFiles(host.handle, [hookPath]),
                )
              : {};
          return {
            ...activeHarness.buildStagedFiles({
              systemPrompt: subSystemPrompt,
              skills: targetWorker?.skills ?? [],
              mcpServers: subMcpServers,
              ...(targetHooks.length > 0 ? { hooks: targetHooks } : {}),
              ...(host.handle.rootDir ? { rootDir: host.handle.rootDir } : {}),
              modelEndpoints: host.modelEndpoints,
            }),
            ...stagedHooks,
          };
        },
      });
      isolated = staged.harness;

      const cmdSpec = isolated.buildCommand({
        prompt,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        authEnv,
        ...(host.modelEndpoints ? { modelEndpoints: host.modelEndpoints } : {}),
        containerIsolation: this.sandboxProvider.capabilities.containerIsolation === true,
        ...(host.handle.rootDir ? { rootDir: host.handle.rootDir } : {}),
      });

      const rawTitle = typeof req.title === "string" && req.title.trim()
        ? req.title.trim()
        : deriveInlineSubagentTitle(prompt);
      const title = host.redactor.redactString(rawTitle);
      const safePrompt = host.redactor.redactString(prompt);
      const record: InlineSubagentRecord = {
        id: subagentId,
        parentRunId: callerRunId,
        mode: "inline",
        title,
        prompt: safePrompt,
        workerName: targetWorker?.name ?? parent.workerName,
        harnessType: isolated.type,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        status: "running",
        startedAt: new Date().toISOString(),
      };
      host.records.push(record);
      await this.persistInlineSubagents(host);
      await host.emit({
        kind: "subagent_started",
        subagentId,
        parentRunId: callerRunId,
        mode: "inline",
        ...(title ? { title } : {}),
        prompt: safePrompt,
        workerName: record.workerName,
        harnessType: record.harnessType,
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
      });
      await this.announceRunById(callerRunId);

      const execution = this.executeInlineSubagent({
        host,
        record,
        harness: isolated,
        cmdSpec,
        parentSignal: spawnSignal,
        controller,
      });
      const tracked = execution.finally(() => {
        const current = host.active.get(subagentId);
        if (current?.controller === controller) host.active.delete(subagentId);
      });
      host.active.set(subagentId, { controller, promise: tracked });
      host.pending.set(subagentId, tracked);
      return record;
    } catch (error) {
      if (host.records.some((record) => record.id === subagentId)) {
        // Record was created before a later error; keep the failure observable.
        const record = host.records.find((entry) => entry.id === subagentId)!;
        record.status = "failed";
        record.finishedAt = new Date().toISOString();
        record.errorCode = "SUBAGENT_START_FAILED";
        record.errorMessage = host.redactor.redactString(
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
    } finally {
      host.starting.delete(subagentId);
    }
  }

  /** Waits for one or all inline subagents of a run to finish, bounded by `timeoutMs`. */
  async waitForInlineSubagents(
    runId: string,
    options: WaitForInlineSubagentsOptions,
  ): Promise<WaitForInlineSubagentsResult> {
    const deadline = Date.now() + Math.max(0, options.timeoutMs);
    const pollMs = Math.max(10, options.pollIntervalMs ?? 50);
    let ids = options.ids?.filter(Boolean);
    const readRecords = async (): Promise<InlineSubagentRecord[]> => {
      const host = this.activeInlineHosts.get(runId);
      if (host) { ids ??= host.records.map((record) => record.id); return host.records.filter((record) => ids!.includes(record.id)); }
      const run = await this.stateStore.getRun(runId);
      ids ??= readInlineSubagentRecords(run?.outputs).map((record) => record.id);
      return readInlineSubagentRecords(run?.outputs).filter((record) => ids!.includes(record.id));
    };
    while (true) {
      const records = await readRecords();
      const allDone = records.every((record) => isTerminalInlineSubagent(record.status));
      if (allDone || Date.now() >= deadline) {
        return { completed: allDone, timedOut: !allDone && Date.now() >= deadline, subagents: records };
      }
      const host = this.activeInlineHosts.get(runId);
      const pending = host
        ? [...(ids ?? host.active.keys())]
            .map((id) => host.pending.get(id))
            .filter((promise): promise is Promise<InlineSubagentRecord> => Boolean(promise))
        : [];
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending as Promise<InlineSubagentRecord>[]),
          Bun.sleep(Math.max(0, Math.min(pollMs, deadline - Date.now()))),
        ]);
      } else {
        await Bun.sleep(Math.max(0, Math.min(pollMs, deadline - Date.now())));
      }
    }
  }

  /** Cancels one inline subagent of a run, if it is still active on this server. */
  async cancelInlineSubagent(runId: string, subagentId: string): Promise<InlineSubagentRecord | null> {
    const host = this.activeInlineHosts.get(runId);
    if (!host) {
      const records = await this.listInlineSubagents(runId);
      return records.find((record) => record.id === subagentId) ?? null;
    }
    const active = host.active.get(subagentId);
    const starting = host.starting.get(subagentId);
    active?.controller.abort();
    starting?.abort();
    const pending = host.pending.get(subagentId);
    if (pending) await Promise.allSettled([pending]);
    return host.records.find((record) => record.id === subagentId) ?? null;
  }

  private async executeInlineSubagent(params: {
    host: InlineSubagentHost;
    record: InlineSubagentRecord;
    harness: HarnessAdapter;
    cmdSpec: HarnessCommandSpec;
    parentSignal: AbortSignal;
    controller: AbortController;
  }): Promise<InlineSubagentRecord> {
    const { host, record, harness, cmdSpec, parentSignal, controller } = params;
    const startedMs = Date.parse(record.startedAt);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.inlineSubagents.timeoutMs);
    let lineBuf = "";
    let stderrTail = "";
    let exitCode = 0;
    let lastSummary = "";
    let agentResult: Extract<NormalizedEvent, { kind: "run_completed" }> | undefined;
    let fatalError: { code: string; message: string } | undefined;
    let reportedUsage: UsageMetrics | undefined;
    let sessionId: string | undefined;
    const modelCalledByServer = Boolean(host.modelEndpoints && host.modelEndpoints.length > 0);
    // Includes any secrets resolved for a worker override, which the parent's redactor may not know.
    const subRedactor = new SecretRedactor({
      ...host.baseAuthEnv,
      ...host.modelAuthEnv,
      ...cmdSpec.env,
    });
    const redact = (text: string) => host.redactor.redactString(subRedactor.redactString(text));

    const processEvent = async (event: NormalizedEvent): Promise<void> => {
      if (event.kind === "session_init") {
        sessionId = event.sessionId;
        record.harnessSessionId = event.sessionId;
      }
      if (event.kind === "assistant_text") lastSummary = event.text;
      if (event.kind === "run_completed") {
        agentResult = event;
        if (event.summary) lastSummary = event.summary;
      }
      if (event.kind === "error" && event.fatal) {
        fatalError = { code: event.code, message: event.message };
      }
      const usage =
        event.kind === "usage"
          ? event.usage
          : event.kind === "run_completed"
            ? event.usage
            : undefined;
      if (usage) {
        reportedUsage = mergeUsage(reportedUsage, usage);
        record.usage = reportedUsage;
      }
      await host.emit({
        kind: "subagent_event",
        subagentId: record.id,
        parentRunId: host.runId,
        event: subRedactor.redactEvent(event),
      });
      if (usage && !modelCalledByServer) await host.countUsage(usage);
    };

    try {
      const signal = AbortSignal.any([parentSignal, controller.signal]);
      for await (const chunk of this.sandboxProvider.execStream(host.handle, {
        cmd: cmdSpec.cmd,
        env: {
          ...cmdSpec.env,
          DEEPFACTORY_RUN_ID: host.runId,
          DEEPFACTORY_PARENT_RUN_ID: host.runId,
          DEEPFACTORY_SUBAGENT_ID: record.id,
        },
        signal,
      })) {
        if (chunk.stream === "stderr") {
          stderrTail = (stderrTail + chunk.data).slice(-20_000);
          continue;
        }
        if (chunk.stream === "stdout") {
          lineBuf += chunk.data;
          const lines = lineBuf.split("\n");
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const event = harness.parseOutputLine(line);
            if (!event) continue;
            await processEvent(event);
            if (signal.aborted) break;
          }
          if (signal.aborted) break;
        } else if (chunk.stream === "exit") {
          exitCode = chunk.code;
        }
      }
      if (!signal.aborted && lineBuf.trim()) {
        const event = harness.parseOutputLine(lineBuf);
        if (event) await processEvent(event);
      }
    } catch (error) {
      if (!parentSignal.aborted && !timedOut && !controller.signal.aborted) {
        fatalError ??= {
          code: "SUBAGENT_EXECUTION_ERROR",
          message: redact(error instanceof Error ? error.message : String(error)),
        };
      }
    } finally {
      clearTimeout(timeout);
      const durationMs = Math.max(0, Date.now() - startedMs);
      let status: InlineSubagentRecord["status"];
      let errorCode: string | undefined;
      let errorMessage: string | undefined;
      if (timedOut) {
        status = "failed";
        errorCode = "SUBAGENT_TIMEOUT";
        errorMessage = `Inline subagent '${record.id}' exceeded the ${Math.round(this.inlineSubagents.timeoutMs / 1000)} second timeout and was stopped.`;
      } else if (parentSignal.aborted || controller.signal.aborted) {
        status = "cancelled";
        errorCode = "SUBAGENT_CANCELLED";
        errorMessage = parentSignal.aborted
          ? "The parent run, its turn or its budget stopped, so the inline subagent was cancelled."
          : "The inline subagent was cancelled.";
      } else if (agentResult?.status === "cancelled") {
        status = "cancelled";
        errorCode = fatalError?.code ?? "SUBAGENT_CANCELLED";
        errorMessage = fatalError?.message;
      } else if (agentResult?.status === "failed" || exitCode !== 0 || (fatalError && !agentResult)) {
        status = "failed";
        errorCode = fatalError?.code ?? (exitCode !== 0 ? "SUBAGENT_EXIT_NONZERO" : "SUBAGENT_FAILED");
        const detail =
          agentResult?.status === "failed"
            ? agentResult.summary
            : exitCode !== 0
              ? (stderrTail.trim() || `exit ${exitCode}`).slice(-1_000)
              : fatalError?.message;
        errorMessage = fatalError?.message ??
          `Inline subagent '${record.id}' failed${detail ? `: ${detail}` : "."}`;
      } else {
        status = "succeeded";
      }

      record.status = status;
      record.finishedAt = new Date().toISOString();
      record.durationMs = durationMs;
      if (sessionId) record.harnessSessionId = sessionId;
      if (reportedUsage) record.usage = reportedUsage;
      const rawSummary = lastSummary || agentResult?.summary;
      record.summary = compressInlineSubagentSummary(
        rawSummary ? redact(rawSummary) : undefined,
        this.inlineSubagents.maxSummaryChars,
      );
      if (errorCode) record.errorCode = errorCode;
      if (errorMessage) {
        record.errorMessage = redact(sanitizeDiagnosticText(errorMessage));
      }
      try {
        await this.persistInlineSubagents(host);
      } catch {
        // Keep the completion event/state even if an outputs update races with a stopped store.
      }
      try {
        await host.emit({
          kind: "subagent_completed",
          subagentId: record.id,
          parentRunId: host.runId,
          mode: "inline",
          status,
          ...(record.title ? { title: record.title } : {}),
          ...(record.summary ? { summary: record.summary } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
          ...(record.usage ? { usage: record.usage } : {}),
          durationMs,
          ...(record.harnessSessionId ? { harnessSessionId: record.harnessSessionId } : {}),
        });
      } catch {
        // The parent may already be gone; persisted outputs still hold the result.
      }
      try {
        await this.announceRunById(host.runId);
      } catch {
        // Best-effort UI notification.
      }
    }
    return record;
  }

  /** Cancels or drains active inline subagents before a parent turn snapshot is taken. */
  private async settleInlineSubagents(
    host: InlineSubagentHost,
    options: { cancel: boolean },
  ): Promise<void> {
    if (options.cancel) {
      for (const { controller } of host.active.values()) controller.abort();
      for (const controller of host.starting.values()) controller.abort();
    }
    // A spawn may still be staging; let it either finish or abort before snapshotting.
    while (host.starting.size > 0) {
      await Bun.sleep(10);
    }
    if (options.cancel && host.active.size > 0) {
      for (const { controller } of host.active.values()) controller.abort();
    }
    await Promise.allSettled([...host.pending.values()]);
  }

  /** Ends the active inline subagent host of a run, cancelling whatever is still running. */
  private async shutdownInlineHost(host: InlineSubagentHost | undefined): Promise<void> {
    if (!host) return;
    await this.settleInlineSubagents(host, { cancel: true });
    if (this.activeInlineHosts.get(host.runId) === host) {
      this.activeInlineHosts.delete(host.runId);
    }
  }

  /** Marks a run as doing nothing but wait for its children, so that they can use its place. */
  async whileWaiting<T>(runId: string, wait: () => Promise<T>): Promise<T> {
    return this.slots.whileWaiting(runId, () => {
      this.wakeCallback?.();
      return wait();
    });
  }

  async postMailboxMessage(params: {
    fromRunId: string;
    toRunId: string;
    body: string;
    kind?: RunMailboxKind;
  }): Promise<RunMailboxMessage> {
    const body = params.body.trim();
    if (!body) throw new Error("Field 'body' is required.");
    const toRun = await this.stateStore.getRun(params.toRunId);
    if (!toRun) throw new Error(`Target run '${params.toRunId}' not found.`);
    return this.stateStore.postMailboxMessage({
      fromRunId: params.fromRunId,
      toRunId: params.toRunId,
      kind: params.kind ?? "message",
      body,
      createdAt: new Date().toISOString(),
    });
  }

  async listMailboxMessages(runId: string): Promise<RunMailboxMessage[]> {
    return this.stateStore.listMailboxMessages(runId);
  }

  async getSnapshotBundle(
    runId: string,
  ): Promise<{ snapshotKey: string; bundle: WorkspaceSnapshotBundle } | null> {
    const run = await this.stateStore.getRun(runId);
    if (!run?.workspaceSnapshotKey) return null;

    const raw = await this.artifactStore.get(run.workspaceSnapshotKey);
    if (!raw) return null;

    const bundle = JSON.parse(new TextDecoder().decode(raw)) as WorkspaceSnapshotBundle;
    return { snapshotKey: run.workspaceSnapshotKey, bundle };
  }

  async getRunDiff(runId: string): Promise<RunDiffPayload | null> {
    const run = await this.stateStore.getRun(runId);
    if (!run?.workspaceSnapshotKey) return null;

    const raw = await this.artifactStore.get(run.workspaceSnapshotKey);
    if (!raw) return null;

    const bundle = JSON.parse(new TextDecoder().decode(raw)) as WorkspaceSnapshotBundle;
    if (!bundle.git) {
      return {
        runId,
        snapshotKey: run.workspaceSnapshotKey,
        capturedAt: bundle.capturedAt,
        stats: { filesChanged: 0, insertions: 0, deletions: 0 },
        unifiedDiff: "",
        untrackedFiles: [],
      };
    }

    return {
      runId,
      snapshotKey: run.workspaceSnapshotKey,
      capturedAt: bundle.capturedAt,
      branchName: bundle.git.workingBranch,
      baseSha: bundle.git.baseSha,
      headSha: bundle.git.headSha,
      stats: bundle.git.stats,
      unifiedDiff: bundle.git.uncommittedDiff,
      untrackedFiles: Object.keys(bundle.git.untrackedFiles),
    };
  }

  /**
   * Makes sure only this caller works on the run. If another worker got to it first, this waits
   * until that one is done and returns false.
   */
  private async holdRun(runId: string, leaseOwner: string): Promise<boolean> {
    while (true) {
      const run = await this.stateStore.getRun(runId);
      if (!run) throw new Error(`Run '${runId}' not found.`);
      if (run.status === "queued") {
        if (await this.stateStore.claimRun(runId, leaseOwner, this.leaseTtlMs)) return true;
      } else if (run.status !== "running" && run.status !== "cancelling") {
        return false;
      } else if (run.leaseOwner === leaseOwner) {
        return true;
      } else if (!isLeaseLive(run)) {
        await (await this.recoverNextRun(runId))?.settled;
      }
      await Bun.sleep(RUN_POLL_MS);
    }
  }

  /**
   * Runs a queued Blueprint stage once this server has a place for it. `beforeStart` runs when its
   * turn comes, and can throw to leave the stage queued. It gets in line before this returns, so that
   * stages keep the order they were started in.
   */
  async executeStage(
    run: RunRecord,
    leaseOwner: string,
    opts: { factoryOverride: CompiledFactory; beforeStart: () => Promise<void> },
  ): Promise<RunRecord> {
    const runId = run.id;
    return this.withSlot(run, async () => {
      await opts.beforeStart();
      // Someone may have stopped it through another server.
      if (!(await this.stateStore.claimRun(runId, leaseOwner, this.leaseTtlMs))) {
        return (await this.stateStore.getRun(runId))!;
      }
      // Until now this was when the stage got in line, and the wait isn't part of its working time.
      await this.stateStore.updateRun(runId, { startedAt: new Date().toISOString() });
      return this.executeRun(runId, leaseOwner, { factoryOverride: opts.factoryOverride, hasSlot: true });
    });
  }

  /** Waits for a place for the run. If it's stopped before then, `work` doesn't start. */
  private async withSlot(run: RunRecord, work: () => Promise<RunRecord>): Promise<RunRecord> {
    const runId = run.id;
    const inLine = new AbortController();
    this.runsInLine.set(runId, inLine);
    try {
      // Join the line before any database read so a slow store can't reorder queued stages.
      const repo = run.definitionSource && getRepoKey(run.definitionSource);
      const slotPromise = this.slots.take(inLine.signal, repo);
      const settled = (current: RunRecord | null) =>
        Boolean(
          current &&
            (current.status === "cancelled" ||
              current.status === "succeeded" ||
              current.status === "failed" ||
              current.cancelRequestedAt),
        );
      // Cancellation may have happened before the run reached the line. Remembering the abort
      // controller first makes later cancels abort the wait, and this check aborts waits for
      // earlier cancels — otherwise a stopped queued run waits for a place that never comes.
      const currentCheck = this.stateStore
        .getRun(runId)
        .then((current) => {
          if (settled(current)) inLine.abort();
          return current;
        })
        .catch(() => null);
      const slot = await slotPromise;
      const current = await currentCheck;
      if (!slot) return (await this.stateStore.getRun(runId)) ?? run;
      if (settled(current)) {
        slot.release();
        return current!;
      }
      slot.runId = runId;
      try {
        return await work();
      } finally {
        slot.release();
      }
    } finally {
      this.runsInLine.delete(runId);
    }
  }

  /** The factory a run started with, or null for a run from before that was saved. */
  /** Attachments linked through the run's Task, Blueprint Run, or originating Factory message. */
  private async resolveRunAttachments(run: RunRecord): Promise<AttachmentRef[]> {
    const out: AttachmentRef[] = [];
    const seen = new Set<string>();
    const add = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const ref = item as AttachmentRef;
        if (typeof ref.path !== "string" || !ref.path || seen.has(ref.path)) continue;
        seen.add(ref.path);
        out.push(ref);
      }
    };

    let factoryId = run.factoryId;
    const inputs = run.inputs ?? {};
    if (run.blueprintRunId) {
      const blueprintRun = await this.stateStore
        .getBlueprintRun(run.blueprintRunId)
        .catch(() => null);
      if (blueprintRun) {
        if (!factoryId) factoryId = blueprintRun.factoryId;
        add(blueprintRun.attachments);
        const payload = blueprintRun.triggerPayload ?? {};
        add(payload.attachments);
        const payloadTaskId =
          typeof payload._taskId === "string"
            ? payload._taskId
            : typeof payload._projectTaskId === "string"
              ? payload._projectTaskId
              : undefined;
        if (payloadTaskId && factoryId) {
          const task = await this.stateStore.getTask(factoryId, payloadTaskId).catch(() => null);
          add(task?.attachments);
        }
        const payloadMessageId =
          typeof payload.messageId === "string" ? payload.messageId : undefined;
        if (payloadMessageId && factoryId) {
          const messages = await this.stateStore
            .listFactoryMessages(factoryId, { limit: 200 })
            .catch(() => []);
          add(messages.find((message) => message.id === payloadMessageId)?.attachments);
        }
      }
    }

    const taskId =
      typeof inputs.taskId === "string"
        ? inputs.taskId
        : typeof inputs.projectTaskId === "string"
          ? inputs.projectTaskId
          : undefined;
    if (taskId && factoryId) {
      const task = await this.stateStore.getTask(factoryId, taskId).catch(() => null);
      add(task?.attachments);
    }

    const messageId =
      typeof inputs.messageId === "string"
        ? inputs.messageId
        : typeof inputs.factoryMessageId === "string"
          ? inputs.factoryMessageId
          : undefined;
    if (messageId && factoryId) {
      const messages = await this.stateStore
        .listFactoryMessages(factoryId, { limit: 200 })
        .catch(() => []);
      add(messages.find((message) => message.id === messageId)?.attachments);
    }
    return out;
  }

  private async findFactoryVersion(run: RunRecord): Promise<FactorySnapshotRecord | null> {
    const task =
      !run.factorySnapshotId && run.blueprintRunId ? await this.stateStore.getBlueprintRun(run.blueprintRunId) : null;
    const id = run.factorySnapshotId ?? task?.snapshotId;
    return id ? this.stateStore.getSnapshot(id) : null;
  }

  /** The factory a run started with. A run without a saved one keeps the current one from here on. */
  private async keepFactoryVersion(run: RunRecord): Promise<CompiledFactory | undefined> {
    const saved = await this.findFactoryVersion(run);
    const factory = saved?.compiledIr ?? this.factory;
    if (!saved && factory) {
      const factorySnapshotId = await saveFactoryVersion(this.stateStore, factory);
      await this.stateStore.updateRun(run.id, { factorySnapshotId });
    }
    return factory;
  }

  /**
   * Executes all currently queued messages for a run (standalone or Blueprint stage) inside a sandbox,
   * supporting repo hydration, snapshot restore/capture, live follow-up chaining,
   * in-sandbox Multi-Agent MCP bridge injection, lease heartbeats, cancellation, and opt-in GitHub PR delivery.
   */
  async executeRun(
    runId: string,
    leaseOwner = `local-worker:${randomUUID().slice(0, 8)}`,
    opts?: {
      factoryOverride?: CompiledFactory;
      /** Set when the caller holds a place for the run. */
      hasSlot?: boolean;
    },
  ): Promise<RunRecord> {
    if (!opts?.hasSlot) {
      const run = await this.stateStore.getRun(runId);
      if (run?.definitionSource) {
        return this.withSlot(run, () => this.executeRun(runId, leaseOwner, { ...opts, hasSlot: true }));
      }
    }
    if (!(await this.holdRun(runId, leaseOwner))) return (await this.stateStore.getRun(runId))!;
    const initialRun = (await this.stateStore.getRun(runId))!;

    const emitMeta = { blueprintRunId: initialRun.blueprintRunId, stageName: initialRun.stageName };
    const effectiveFactory = opts?.factoryOverride ?? (await this.keepFactoryVersion(initialRun));
    const parentRun = initialRun.parentRunId ? await this.stateStore.getRun(initialRun.parentRunId) : null;

    // A dynamic worker run is re-validated against the pinned factory snapshot at start.
    const dynamicInput = readDynamicWorkerInput(initialRun.inputs);
    let dynamicSpec: ValidatedDynamicWorkerSpec | undefined;
    if (dynamicInput !== undefined) {
      if (!parentRun) {
        return this.finishRun(runId, "failed", {
          code: "INVALID_DYNAMIC_WORKER",
          message: "A dynamic worker run needs a parent run.",
        });
      }
      const validated = validateDynamicWorkerSpec(dynamicWorkerSpecFromInput(dynamicInput), {
        ...(effectiveFactory ? { factory: effectiveFactory } : {}),
        harnesses: this.harnesses,
        parentDefaults: parentAgentDefaults(parentRun),
      });
      if (!validated.ok) {
        return this.finishRun(runId, "failed", {
          code: "INVALID_DYNAMIC_WORKER",
          message: `Invalid dynamic worker spec: ${validated.problems.join(" ")}`,
        });
      }
      dynamicSpec = validated.spec;
      if (dynamicSpec.name !== initialRun.workerName) {
        return this.finishRun(runId, "failed", {
          code: "INVALID_DYNAMIC_WORKER",
          message: `The pinned dynamic worker '${dynamicSpec.name}' doesn't match the run's worker '${initialRun.workerName}'.`,
        });
      }
    }

    let responseSchema: Record<string, unknown> | undefined;
    let structuredValidator: StructuredOutputValidator | undefined;
    if (initialRun.inputs?.responseSchema !== undefined) {
      const checked = validateResponseSchema(initialRun.inputs.responseSchema);
      if (!checked.ok) {
        return this.finishRun(runId, "failed", {
          code: "INVALID_RESPONSE_SCHEMA",
          message: checked.problems.join(" "),
        });
      }
      responseSchema = checked.schema;
      structuredValidator = compileStructuredOutputValidator(responseSchema);
    }

    const factoryWorker = dynamicSpec
      ? parentRun
        ? effectiveFactory?.workers[parentRun.workerName]
        : undefined
      : effectiveFactory?.workers[initialRun.workerName];
    const worker = dynamicSpec ? undefined : factoryWorker;
    const networkWorkerName = dynamicSpec
      ? factoryWorker?.name ?? parentRun?.workerName ?? initialRun.workerName
      : initialRun.workerName;
    const { definitionSource } = initialRun;
    if (definitionSource) {
      // The settings can have changed since the run was created.
      const workerLabel = dynamicSpec
        ? parentRun?.workerName ?? initialRun.workerName
        : initialRun.workerName;
      const message = !this.repoFactories
        ? "This server can't run factories from repos."
        : (this.repoFactories.offReason ??
          (factoryWorker ? undefined : `The factory has no worker called "${workerLabel}".`));
      if (message) return this.finishRun(runId, "failed", { code: "REPO_FACTORY_REFUSED", message });
    }
    const registeredHarness = this.harnesses[initialRun.harnessType];
    if (!registeredHarness) {
      const failedAt = new Date().toISOString();
      await this.stateStore.updateRun(runId, {
        status: "failed",
        errorCode: "UNSUPPORTED_HARNESS",
        errorMessage: `Agent '${initialRun.harnessType}' isn't set up on this server.`,
        finishedAt: failedAt,
      });
      const failed = (await this.stateStore.getRun(runId))!;
      this.onRunUpdated?.(failed);
      return failed;
    }
    let harness: HarnessAdapter = registeredHarness;

    const isSubAgent = isSubAgentChildRun(initialRun);
    if (isSubAgent || initialRun.definitionSource) {
      const [first] = await this.stateStore.listRunMessages(runId);
      const isReply = first !== undefined && first.status !== "queued";
      const mayGoOn = isReply && !initialRun.definitionSource;
      const reachedLimit = mayGoOn ? undefined : await this.usageLimits.findReachedLimit(initialRun);
      if (reachedLimit) {
        const message = `${reachedLimit} This ${isSubAgent ? "child run" : "run"} didn't start.`;
        return this.finishRun(runId, "failed", { code: TASK_LIMIT_REACHED, message });
      }
    }

    const runAbort = new AbortController();
    const control: ActiveExecutionControl = {
      runAbort,
      turnAbort: new AbortController(),
    };
    this.activeControllers.set(runId, control);

    // Another server takes over this run or its task if this one doesn't respond, for example
    // because it froze. What this server does after that must not count.
    let takenOver = false;
    this.leaseOwners.set(runId, leaseOwner);
    const checkLease = async () => {
      if (
        !takenOver &&
        !this.hasReleasedRuns &&
        (await this.stateStore.renewRunLease(runId, leaseOwner, this.leaseTtlMs))
      ) {
        return;
      }
      takenOver = true;
      runAbort.abort();
      control.turnAbort.abort();
      throw new RunReleasedError();
    };

    // Background lease heartbeat + cross-replica cancel polling
    const heartbeatMs = Math.max(50, Math.floor(this.leaseTtlMs / 3));
    const heartbeat = setInterval(() => {
      void (async () => {
        try {
          await checkLease();
          const fresh = await this.stateStore.getRun(runId);
          if (fresh?.cancelRequestedAt && !runAbort.signal.aborted) {
            runAbort.abort();
            control.turnAbort.abort();
          }
        } catch {
          // Best-effort heartbeat
        }
      })();
    }, heartbeatMs);

    const secretScope = {
      factoryName: effectiveFactory?.name ?? "deepfactory",
      workerName: networkWorkerName,
      purpose: "worker" as const,
    };

    let sandbox: LimitedSandbox | undefined;
    let handle: SandboxHandle | null = null;
    let sessionId = initialRun.harnessSessionId;
    let latestSnapshotKey = initialRun.workspaceSnapshotKey;
    let latestGitOutcome: RunGitOutcome | undefined = initialRun.repoSpec?.autoCreatePr
      ? { filesChanged: 0, insertions: 0, deletions: 0, ...initialRun.gitOutcome, pushStarted: false }
      : initialRun.gitOutcome;
    let cumulativeUsage: UsageMetrics | undefined = initialRun.usage;
    let reportedModel = initialRun.reportedModel;
    let lastSummary =
      typeof initialRun.outputs?.summary === "string" ? initialRun.outputs.summary : "";
    let structuredOutput: unknown;
    let structuredOutputSet = false;
    let schemaRetries = 0;
    let finalStatus: RunRecord["status"] = "succeeded";
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    let reachedLimit: ReachedLimit | undefined;
    let isFinished = false;
    let effectiveBudget: RunBudgetConfig | undefined;
    let redactor = new SecretRedactor();
    let repoMeta: HydrateRepoResult | undefined;
    let workspace: ActiveWorkspace | undefined;
    let inlineHost: InlineSubagentHost | undefined;
    /** Conflicts that a merge left in the workspace, as of the last turn. */
    let leftover: string | undefined;
    let modelSession: ModelSession | undefined;
    let activeTurn: { message: RunMessageRecord; saved: boolean } | undefined;
    let modelAccess: ModelAccess = { authEnv: {} };
    let preAgentAttempts = 0;
    /** Whether the current turn produced real agent work, for pre-agent failure classification. */
    let sawAgentActivity = false;
    const maxPreAgentAttempts = this.preAgentRetry.maxAttempts;
    let lastPreAgentFailure:
      | { classification: PreAgentErrorClassification; diagnostics: Record<string, unknown> }
      | undefined;
    let failureDiagnostics: Record<string, unknown> | undefined;
    let preAgentSetupFailed = false;
    const preAgentFailureHistory: Array<Record<string, unknown>> = [];

    const stopAtLimit = async (limit: ReachedLimit) => {
      if (reachedLimit || takenOver) return;
      reachedLimit = limit;
      try {
        await this.emit(runId, { kind: "error", ...limit, fatal: true }, emitMeta);
      } finally {
        modelSession?.setRoutes([]);
        runAbort.abort();
        control.turnAbort.abort();
      }
    };
    const failAtLimit = ({ code, message }: ReachedLimit) => {
      finalStatus = "failed";
      errorCode = code;
      errorMessage = message;
    };
    /** Adds what a model reply, or an agent's turn, used, and stops the run at its limit. */
    const countUsage = async (usage: UsageMetrics) => {
      // Merge before awaiting so concurrent parent/subagent usage events can't overwrite each other.
      cumulativeUsage = mergeUsage(cumulativeUsage, usage);
      await this.emit(runId, { kind: "usage", usage }, emitMeta);
      const budgetCheck = checkRunBudget(cumulativeUsage, effectiveBudget);
      if (budgetCheck.exceeded && !isFinished) {
        await stopAtLimit({ code: "BUDGET_EXCEEDED", message: budgetCheck.reason });
      }
    };
    /** The same for what a repo's factory may spend. The run's own usage is saved before this. */
    const checkRepoSpending = async (model: string, costUsd: number | undefined) => {
      if (costUsd === undefined) {
        return stopAtLimit({ code: "MODEL_PRICE_UNKNOWN", message: describeUnknownPrice(model) });
      }
      const reached = await this.usageLimits.findReachedLimit(initialRun);
      if (reached) await stopAtLimit({ code: TASK_LIMIT_REACHED, message: `${reached} This run was stopped.` });
    };
    const unpricedModels = new Set<string>();
    const warnAboutPrice = async (model: string) => {
      if (unpricedModels.has(model)) return;
      unpricedModels.add(model);
      const task = initialRun.blueprintRunId ? await this.stateStore.getBlueprintRun(initialRun.blueprintRunId) : null;
      const { maxTaskCostUsd } = task
        ? await this.usageLimits.resolveTaskLimit(task)
        : await this.usageLimits.resolveStandaloneLimit(initialRun.definitionSource);
      if (!effectiveBudget?.maxRunCostUsd && !maxTaskCostUsd) return;
      const message = `DeepFactory doesn't know what '${model}' costs, so limits in dollars don't count it. Add it to 'modelPrices' in runtime.yaml.`;
      await this.emit(runId, { kind: "error", code: "MODEL_PRICE_UNKNOWN", message, fatal: false }, emitMeta);
    };

    // Never fails the turn. If the session is lost, the next reply that needs it says so.
    const runSessionCommand = async (
      target: SandboxHandle,
      { cmd, env }: HarnessCommandSpec,
    ) => {
      await execInSandbox(this.sandboxProvider, target, cmd, {
        cwd: target.workspaceDir,
        env,
      }).catch(() => {});
    };

    const reportMissingFiles = async (missingFiles: string[]) => {
      if (missingFiles.length === 0) return;
      const message = describeMissingFiles(missingFiles);
      await this.emit(runId, { kind: "error", code: "SNAPSHOT_FILES_MISSING", message, fatal: false }, emitMeta);
    };

    const reportRestoreWarnings = async (warnings: string[]) => {
      for (const message of warnings) {
        await this.emit(
          runId,
          { kind: "error", code: "SNAPSHOT_COMMIT_RESTORE_FALLBACK", message, fatal: false },
          emitMeta,
        );
      }
    };

    const saveTurn = async (
      target: SandboxHandle,
      turn: NonNullable<typeof activeTurn>,
    ) => {
      await sandbox?.stopped;
      if (sessionId && harness.buildSessionExport) {
        const { rootDir } = target;
        await runSessionCommand(target, harness.buildSessionExport({ sessionId, rootDir }));
      }
      const capture = () =>
        captureWorkspaceSnapshot({
          artifacts: this.artifactStore,
          sandbox: this.sandboxProvider,
          handle: target,
          runId,
          messageId: turn.message.id,
          harnessType: harness.type,
          harnessSessionId: sessionId,
          sessionStatePaths: harness.sessionStatePaths,
          redactor,
          repoMeta,
        });
      const captured = await (workspace ? inTurn(workspace, capture) : capture());
      turn.saved = true;
      latestSnapshotKey = captured.snapshotKey;
      if (captured.gitOutcome) {
        latestGitOutcome = { ...latestGitOutcome, ...captured.gitOutcome };
      }
      return captured.bundle;
    };

    // Everything that can throw belongs in here. The worker pool drops errors from this method, so
    // one thrown outside would leave the run "running" with nothing to explain it.
    try {
      const policy = await this.usageLimits.getEffectivePolicy();
      effectiveBudget = resolveRunBudgetWithPolicy(policy, extractRunBudget(initialRun.inputs));
      const startIso = new Date().toISOString();
      await this.stateStore.updateRun(runId, {
        status: "running",
        startedAt: initialRun.startedAt || startIso,
        updatedAt: startIso,
        ...(latestGitOutcome ? { gitOutcome: latestGitOutcome } : {}),
      });
      await this.emit(runId, { kind: "run_status", status: "running" }, emitMeta);
      this.onRunUpdated?.((await this.stateStore.getRun(runId))!);

      let resolvedSecrets: Record<string, string> = {};
      if (harness.type !== "mock" && factoryWorker) {
        const secretNames = new Set<string>(factoryWorker.secrets);
        if (
          factoryWorker.execution.kind === "harness" &&
          factoryWorker.execution.harness.auth?.source === "secret" &&
          factoryWorker.execution.harness.auth.secretName
        ) {
          secretNames.add(factoryWorker.execution.harness.auth.secretName);
        }
        if (secretNames.size > 0) {
          resolvedSecrets = definitionSource
            ? this.repoFactories!.secrets.resolve(definitionSource, [...secretNames])
            : await this.secretProvider.resolve([...secretNames], secretScope);
        }
      }
      const authEnv = {
        ...resolveEnvironmentAuth(harness, factoryWorker, providerAuthEnv(process.env, this.providerCredentials)),
        ...resolvedSecrets,
      };

      const parentTask = initialRun.blueprintRunId ? await this.stateStore.getBlueprintRun(initialRun.blueprintRunId) : null;
      const effectiveWorkspaceId = initialRun.factoryId ?? parentTask?.factoryId;
      const rawAllowedWritePaths = Array.isArray(initialRun.inputs?.allowedWritePaths)
        ? initialRun.inputs.allowedWritePaths.filter((p): p is string => typeof p === "string")
        : [];
      const allowedWritePaths =
        effectiveWorkspaceId && rawAllowedWritePaths.length > 0
          ? normalizeAllowedWritePaths(rawAllowedWritePaths)
          : [];

      // Prepare optional in-sandbox Multi-Agent MCP bridge (scoped strictly to this runId,
      // plus workspace/role/allowedWritePaths claims for workspace-linked worker runs)
      const mcpEnabled =
        Boolean(this.multiAgentMcp?.controlPlaneUrl && this.multiAgentMcp?.tokenSecret) &&
        this.multiAgentMcp?.enabled !== false;
      let mcpUrl = mcpEnabled
        ? `${this.multiAgentMcp!.controlPlaneUrl.replace(/\/+$/, "")}${MULTI_AGENT_MCP_PATH}`
        : undefined;
      const mcpRunToken =
        mcpEnabled && mcpUrl
          ? createRunScopedToken(
              runId,
              this.multiAgentMcp!.tokenSecret,
              undefined,
              effectiveWorkspaceId
                ? {
                    factoryId: effectiveWorkspaceId,
                    role: "worker",
                    ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
                  }
                : undefined,
            )
          : undefined;
      if (harness.findModelRoutes) {
        const { definitionSource } = initialRun;
        const countCall = async ({ model, usage }: ModelCall) => {
          if (definitionSource && usage.costUsd) {
            await this.stateStore.addRepoSpending(getRepoKey(definitionSource), getSpendingDay(), usage.costUsd);
          }
          if (takenOver) return;
          await countUsage(usage);
          await this.stateStore.updateRun(runId, { usage: cumulativeUsage });
          if (definitionSource && !isFinished) await checkRepoSpending(model, usage.costUsd);
          else if (usage.costUsd === undefined) await warnAboutPrice(model);
        };
        modelSession = this.modelGateway.open(countCall, { isStrict: definitionSource !== undefined });
      }
      redactor = new SecretRedactor({
        ...authEnv,
        ...(modelSession ? { __MODEL_TOKEN__: modelSession.token } : {}),
        ...(mcpRunToken ? { __SF_MCP_TOKEN__: mcpRunToken } : {}),
      });
      this.activeRedactors.set(runId, redactor);
      const baseMcpUrl = mcpUrl;
      const runner = resolveRunner(effectiveFactory, initialRun.runnerName);
      const target = await this.sandboxProvider.resolveRunner(runner);
      await this.stateStore.updateRun(runId, { sandboxTarget: target.targetRef });
      const reportLostSession = () =>
        this.emit(
          runId,
          {
            kind: "error",
            code: "SESSION_NOT_RESTORED",
            message: SESSION_NOT_RESTORED_MESSAGE,
            fatal: false,
          },
          emitMeta,
        );

      const emitPreAgentRetry = async (
        classification: PreAgentErrorClassification,
        diagnostics: Record<string, unknown>,
        options: { nextAttempt: number; modelConnection?: boolean },
      ): Promise<void> => {
        const attempt = Number(diagnostics.attempt ?? 1);
        const maxAttempts = Number(diagnostics.maxAttempts ?? this.preAgentRetry.maxAttempts);
        const code = String(diagnostics.code ?? classification.code);
        const reason = redactor.redactString(String(diagnostics.reason ?? classification.reason));
        const metadata = redactor.redactUnknown({
          ...diagnostics,
          nextAttempt: options.nextAttempt,
        }) as Record<string, unknown>;
        const message = `Pre-agent attempt ${attempt} of ${maxAttempts} failed (${code}): ${reason || "unknown error"}. Retrying on a fresh sandbox.`;
        await this.emit(
          runId,
          { kind: "error", code: PRE_AGENT_RETRY_CODE, message, fatal: false, metadata },
          emitMeta,
        );
        if (options.modelConnection) {
          await this.emit(
            runId,
            {
              kind: "error",
              code: "MODEL_CONNECTION_RETRY",
              message: `Agent '${harness.type}' couldn't reach its model before doing any work${reason ? ` (${reason})` : ""}. Trying once more in a fresh sandbox.`,
              fatal: false,
              metadata,
            },
            emitMeta,
          );
        }
        logRunDiagnostic(
          "pre_agent_retry",
          runId,
          {
            attempt,
            nextAttempt: options.nextAttempt,
            maxAttempts,
            code,
            classification: classification.classification,
            retryable: classification.retryable,
            harnessType: harness.type,
            reason,
            sandboxId: metadata.sandboxId,
            provider: metadata.provider,
            providerSandboxId: metadata.providerSandboxId,
            region: metadata.region,
            image: metadata.image,
            sandboxUid: metadata.sandboxUid,
          },
          redactor,
        );
      };

      const cleanupPreAgentAttempt = async (): Promise<void> => {
        await this.shutdownInlineHost(inlineHost);
        inlineHost = undefined;
        this.activeWorkspaces.delete(runId);
        await workspace?.lastTask.catch(() => {});
        workspace = undefined;
        modelSession?.setRoutes([]);
        const failedSandbox = sandbox;
        sandbox = undefined;
        handle = null;
        repoMeta = undefined;
        harness = registeredHarness;
        modelAccess = { authEnv };
        if (failedSandbox) await failedSandbox.release().catch(() => {});
      };

      preAgentLoop: for (let attempt = 1; attempt <= maxPreAgentAttempts; attempt += 1) {
        preAgentAttempts = attempt;
        sawAgentActivity = false;
        let retryFreshSandbox = false;
        let sessionIdBeforeTurn: string | undefined;
        let hasSavedSession = false;
        let mcpUrl = baseMcpUrl;
        preAgentSetupFailed = false;
        lastPreAgentFailure = undefined;
        try {
          harness = registeredHarness;
          modelAccess = { authEnv };
          repoMeta = undefined;
          workspace = undefined;
          mcpUrl = baseMcpUrl;
          const serverUrls: string[] = mcpUrl ? [mcpUrl] : [];
          if (modelSession) serverUrls.push(modelSession.url);

          sandbox = await LimitedSandbox.allocate(
            this.sandboxProvider,
            {
              blueprintRunId: initialRun.blueprintRunId,
              runId,
              target,
              isServerFactory: !initialRun.definitionSource,
              // Secrets go to the agent's own process, because the sandbox's environment can be read by
              // anything in it for as long as it exists.
              env: withBothSettingNames({ DEEPFACTORY_RUN_ID: runId }),
              networkPolicy: findNetworkPolicy(effectiveFactory, networkWorkerName),
              serverUrls,
            },
            { limits: this.limits, onLimit: (limit) => void stopAtLimit(limit).catch(() => {}) },
          );
          handle = sandbox.handle;
          // A sandbox that can't use the egress proxy (ComputeSDK, Azure ACA) reaches the MCP bridge
          // through the server's public URL, when it has one.
          if (mcpUrl) {
            mcpUrl =
              handle.serverUrls?.[0] ??
              (this.publicUrl ? `${this.publicUrl}${MULTI_AGENT_MCP_PATH}` : mcpUrl);
          }

          if (modelSession) {
            modelAccess = await this.modelConnector.connect({
              session: modelSession,
              sessionUrl:
                handle.serverUrls?.at(-1) ??
                (handle.rootDir ? modelSession.url : modelSession.publicUrl),
              harness,
              sandbox: this.sandboxProvider,
              handle,
              targetRef: target.targetRef,
              authEnv,
              model: initialRun.model,
              signal: runAbort.signal,
            });
          }

          if (initialRun.definitionSource && !modelAccess.endpoints && !harness.callsNoModel) {
            const reason = modelAccess.reason ?? `the server doesn't support '${harness.type}'`;
            throw new Error(
              `A repo's own factory only runs with agents whose model the server calls, so that it can limit what they spend. This agent would call its model itself, because ${reason}.`,
            );
          }

          // Phase A: Hydrate repository if configured
          if (initialRun.repoSpec) {
            // A request the agent left open mustn't change files while they're committed.
            this.activeWorkspaces.delete(runId);
            const forgeName = initialRun.repoSpec.codeForge ?? "github";
            const codeForge = this.codeForges[forgeName];
            repoMeta = await hydrateWorkspaceRepo({
              sandbox: this.sandboxProvider,
              handle,
              runId,
              repoSpec: initialRun.repoSpec,
              codeForge,
              repoCache: this.repoCache,
              secretScope,
              signal: runAbort.signal,
            });
            const snapshotKeys = readStartSnapshotKeys(initialRun);
            if (snapshotKeys.length > 0) {
              const isSameTask = !isSubAgentChildRun(initialRun);
              const start = await startFromSnapshots({
                artifacts: this.artifactStore,
                sandbox: this.sandboxProvider,
                handle,
                snapshotKeys,
                repoMeta,
                isSameTask,
                maxBytes: this.maxHandoffBytes,
                signal: runAbort.signal,
              });
              repoMeta = start.repoMeta;
              // A parent hears about these when it starts its child.
              if (isSameTask && !latestSnapshotKey) await reportMissingFiles(start.leftOut);
              await reportRestoreWarnings(start.warnings);
            }
          }

          // Restore prior snapshot for cloud-to-cloud follow-up or Blueprint stage continuation
          if (latestSnapshotKey) {
            const { missingFiles, hasSession, warnings } = await restoreWorkspaceSnapshot({
              artifacts: this.artifactStore,
              sandbox: this.sandboxProvider,
              handle,
              snapshotKey: latestSnapshotKey,
              signal: runAbort.signal,
            });
            hasSavedSession = hasSession;
            await reportMissingFiles(missingFiles);
            await reportRestoreWarnings(warnings);
          }
          // A Blueprint stage that continues its worker's conversation restores the workspace from the
          // stage before it, so the worker's session files come from the session's own snapshot.
          const sessionSnapshotKey =
            typeof initialRun.inputs?.sessionSnapshotKey === "string"
              ? initialRun.inputs.sessionSnapshotKey
              : undefined;
          if (sessionSnapshotKey && sessionSnapshotKey !== latestSnapshotKey) {
            try {
              const { hasSession } = await restoreWorkspaceSnapshot({
                artifacts: this.artifactStore,
                sandbox: this.sandboxProvider,
                handle,
                snapshotKey: sessionSnapshotKey,
                sessionOnly: true,
                signal: runAbort.signal,
              });
              hasSavedSession = hasSavedSession || hasSession;
            } catch {
              // The workspace is still there; the agent then starts a new conversation and reports it.
            }
          }

          // Stage harness system prompt, skills, MCP servers (including deepfactory-agents bridge), and worker hooks
          const dynamicSkills = dynamicSpec
            ? resolveDynamicWorkerSkills(effectiveFactory, dynamicSpec.skills)
            : undefined;
          const stagedMcpServers: Record<string, McpServerEntry> = dynamicSpec
            ? {}
            : { ...(worker?.mcpServers ?? {}) };
          const defaultSystemPrompt =
            "You are a DeepFactory cloud software engineering agent. Inspect the workspace, make requested changes carefully, verify with tests, and summarize your work clearly.";
          let stagedSystemPrompt = dynamicSpec
            ? dynamicSpec.systemPrompt
            : worker?.prompt ?? defaultSystemPrompt;

          if (mcpEnabled && mcpUrl && mcpRunToken) {
            stagedMcpServers[MULTI_AGENT_MCP_SERVER_NAME] = {
              url: mcpUrl,
              headers: { Authorization: `Bearer ${mcpRunToken}` },
            };
            stagedSystemPrompt = `${stagedSystemPrompt.trim()}${buildMultiAgentSystemPromptHint(runId, {
              isChild: isSubAgent && readStartSnapshotKeys(initialRun).length > 0,
              dynamicWorker: Boolean(dynamicSpec),
              ...(dynamicSpec
                ? { maxChildRuns: 0 }
                : initialRun.definitionSource
                  ? { maxChildRuns: isSubAgent ? 0 : MAX_CHILD_RUNS }
                  : {}),
            })}`;
          }

          // Portable zero-bind-mount Factory Library materialization & auto-context injection
          let workspaceContext: string | undefined;
          if (effectiveWorkspaceId) {
            const workspaceRecord = await this.stateStore.getFactory(effectiveWorkspaceId);
            if (workspaceRecord) {
              const materialized = await materializeFactoryStoreInSandbox({
                sandbox: this.sandboxProvider,
                handle,
                factoryLibrary: this.factoryLibrary,
                factoryId: effectiveWorkspaceId,
                runId,
                redactor,
                signal: runAbort.signal,
              });
              const runAttachments = await this.resolveRunAttachments(initialRun).catch(() => []);
              let stagedAttachments: StagedAttachment[] = [];
              if (runAttachments.length > 0) {
                try {
                  const staged = await stageAttachmentsInSandbox({
                    sandbox: this.sandboxProvider,
                    handle,
                    factoryLibrary: this.factoryLibrary,
                    factoryId: effectiveWorkspaceId,
                    attachments: runAttachments,
                    signal: runAbort.signal,
                  });
                  stagedAttachments = staged.staged;
                  for (const skipped of staged.skipped) {
                    console.warn(
                      `[cloud-agent-run] attachment skipped run=${runId} path=${skipped.path} reason=${skipped.reason}`,
                    );
                  }
                } catch (err) {
                  console.warn(
                    `[cloud-agent-run] attachment staging failed run=${runId}: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
              workspaceContext = buildFactoryWorkerContextSection({
                workspace: workspaceRecord,
                runId,
                storeDir: materialized.storeDir,
                mediaDir: materialized.mediaDir,
                materializedPaths: materialized.materializedPaths,
                memoryContent: materialized.memoryContent,
                allowedWritePaths,
                mcpLibraryToolsAvailable: Boolean(mcpEnabled && mcpUrl && mcpRunToken),
                ...(stagedAttachments.length > 0
                  ? {
                      attachments: stagedAttachments.map(({ sandboxPath, filename }) => ({
                        sandboxPath,
                        filename,
                      })),
                    }
                  : {}),
                redactor,
              });
              stagedSystemPrompt = `${stagedSystemPrompt.trim()}${workspaceContext}`;
            }
          }

          if (responseSchema) {
            stagedSystemPrompt = `${stagedSystemPrompt.trim()}${buildResponseSchemaInstruction(responseSchema)}`;
          }

          const workerHooks = dynamicSpec ? [] : worker?.hooks ?? [];
          if (definitionSource && workerHooks.length > 0) {
            throw new HookStagingError(
              "UNSUPPORTED_HOOK_FORMAT",
              "Hooks aren't allowed in a repository's own factory.",
            );
          }
          const activeHandle = handle;
          if (latestSnapshotKey) {
            await removeLegacyStagedFiles(this.sandboxProvider, handle, runAbort.signal);
          }
          const staged = await stageHarnessFiles({
            sandbox: this.sandboxProvider,
            handle: activeHandle,
            harness,
            signal: runAbort.signal,
            validate: (files, activeHarness) =>
              assertStagedOutsideWorkspace(
                Object.keys(files),
                activeHandle.workspaceDir,
                activeHarness.type,
              ),
            build: async (activeHarness) => {
              const runtimeDir = resolveInSandbox(
                activeHandle.rootDir,
                harnessRuntimeDir(activeHarness),
              );
              const stagedHooks =
                workerHooks.length > 0
                  ? await buildHookStagedFiles(
                      workerHooks,
                      activeHarness.type,
                      runtimeDir,
                      (hookPath) => this.sandboxProvider.getFiles(activeHandle, [hookPath]),
                    )
                  : {};
              return {
                ...activeHarness.buildStagedFiles({
                  systemPrompt: stagedSystemPrompt,
                  skills: dynamicSpec ? dynamicSkills ?? [] : worker?.skills ?? [],
                  mcpServers: stagedMcpServers,
                  ...(workerHooks.length > 0 ? { hooks: workerHooks } : {}),
                  ...(activeHandle.rootDir ? { rootDir: activeHandle.rootDir } : {}),
                  modelEndpoints: modelAccess.endpoints,
                }),
                ...stagedHooks,
              };
            },
          });
          harness = staged.harness;

          if (sessionId && hasSavedSession && harness.buildSessionImport) {
            const { rootDir } = handle;
            await runSessionCommand(handle, harness.buildSessionImport({ sessionId, rootDir }));
          }

          workspace = { handle, repoMeta, redactor, lastTask: Promise.resolve() };
          this.activeWorkspaces.set(runId, workspace);
          const hostStartedAt = new Date().toISOString();
          let hadStaleInlineSubagents = false;
          const priorInlineRecords = readInlineSubagentRecords(initialRun.outputs).map((record) => {
            if (record.status !== "running") return record;
            hadStaleInlineSubagents = true;
            return {
              ...record,
              status: "cancelled" as const,
              finishedAt: hostStartedAt,
              errorCode: record.errorCode ?? "PARENT_RESTARTED",
              errorMessage:
                record.errorMessage ??
                "The parent run restarted before this inline subagent finished.",
            };
          });
          inlineHost = {
            runId,
            run: initialRun,
            handle,
            workspace,
            harness,
            ...(initialRun.model ? { model: initialRun.model } : {}),
            ...(initialRun.reasoningLevel ? { reasoningLevel: initialRun.reasoningLevel } : {}),
            modelAuthEnv: modelAccess.authEnv,
            baseAuthEnv: authEnv,
            ...(modelAccess.endpoints ? { modelEndpoints: modelAccess.endpoints } : {}),
            ...(modelSession ? { modelToken: modelSession.token } : {}),
            ...(worker ? { worker } : {}),
            ...(effectiveFactory ? { factory: effectiveFactory } : {}),
            ...(definitionSource ? { definitionSource } : {}),
            secretScope,
            ...(repoMeta ? { repoMeta } : {}),
            containerIsolation: this.sandboxProvider.capabilities.containerIsolation === true,
            baseSystemPrompt: dynamicSpec
              ? dynamicSpec.systemPrompt
              : worker?.prompt ?? defaultSystemPrompt,
            ...(workspaceContext ? { workspaceContext } : {}),
            redactor,
            runAbort: runAbort.signal,
            getTurnSignal: () => control.turnAbort.signal,
            emit: (event) => this.emit(runId, event, emitMeta),
            countUsage,
            checkLease,
            getCumulativeUsage: () => cumulativeUsage,
            ...(effectiveBudget ? { effectiveBudget } : {}),
            records: priorInlineRecords,
            active: new Map(),
            starting: new Map(),
            pending: new Map(),
          };
          this.activeInlineHosts.set(runId, inlineHost);
          if (hadStaleInlineSubagents && inlineHost) {
            await this.persistInlineSubagents(inlineHost).catch(() => {});
          }
        } catch (error) {
          preAgentSetupFailed = true;
          if (takenOver || runAbort.signal.aborted || reachedLimit) throw error;
          const classification = classifyPreAgentError(error, { harness: registeredHarness });
          const diagnostics = buildPreAgentDiagnostics({
            attempt,
            maxAttempts: maxPreAgentAttempts,
            classification,
            handle,
            harnessType: registeredHarness.type,
            extra: { phase: "setup" },
          });
          lastPreAgentFailure = { classification, diagnostics };
          if (!classification.retryable || attempt >= maxPreAgentAttempts) throw error;
          preAgentFailureHistory.push({
            attempt,
            code: classification.code,
            classification: classification.classification,
            retryable: classification.retryable,
            reason: classification.reason,
            phase: "setup",
          });
          const nextAttempt = attempt + 1;
          await emitPreAgentRetry(classification, diagnostics, { nextAttempt });
          await cleanupPreAgentAttempt();
          const delay = preAgentRetryDelayMs(attempt, this.preAgentRetry);
          await sleepForRetry(delay, runAbort.signal);
          if (takenOver || runAbort.signal.aborted) throw error;
          continue preAgentLoop;
        }

        if (!handle) throw new Error("Pre-agent setup finished without a sandbox handle.");
        let isFirstTurn = true;

        // Phase B: Execute all queued turns inside this live sandbox
        try {
        while (true) {
        if (reachedLimit) {
          failAtLimit(reachedLimit);
          break;
        }
        if (runAbort.signal.aborted) {
          finalStatus = "cancelled";
          break;
        }

        await checkLease();
        const freshRun = await this.stateStore.getRun(runId);
        if (freshRun?.cancelRequestedAt) {
          finalStatus = "cancelled";
          break;
        }

        const messages = await this.stateStore.listRunMessages(runId);
        if (messages.length === 0) {
          // The server stopped after it saved the run, and before its first message.
          const content = String(initialRun.inputs?.prompt ?? "");
          const createdAt = new Date().toISOString();
          messages.push(
            await this.stateStore.appendRunMessage({ runId, role: "user", content, status: "queued", createdAt }),
          );
        }
        const nextMsg = messages.find((m) => m.status === "queued");
        if (!nextMsg) break;

        control.turnAbort = new AbortController();
        const combinedAbort = AbortSignal.any([runAbort.signal, control.turnAbort.signal]);

        // A second attempt keeps the first start, because the chat puts a message there.
        const msgStartIso = nextMsg.startedAt ?? new Date().toISOString();
        await this.stateStore.updateRunMessage(nextMsg.id, {
          status: "running",
          startedAt: msgStartIso,
        });
        const turn = {
          message: { ...nextMsg, status: "running" as const, startedAt: msgStartIso },
          saved: false,
        };
        activeTurn = turn;
        this.onMessageUpdated?.(turn.message);

        const warnings = [...(handle.warnings ?? []), ...(modelAccess.warning ? [modelAccess.warning] : [])];
        if (isFirstTurn && warnings.length > 0) {
          // Every reply starts a new sandbox, so without this check a long chat would repeat them.
          const shown = new Set(
            (await this.stateStore.listEvents({ runId })).map(({ event }) =>
              event.kind === "error" ? event.message : undefined,
            ),
          );
          for (const { code, message } of warnings) {
            if (shown.has(message)) continue;
            await this.emit(runId, { kind: "error", code, message, fatal: false }, emitMeta);
          }
        }

        if (
          isFirstTurn &&
          !sessionId &&
          !hasSavedSession &&
          harness.sessionStatePaths.length > 0 &&
          messages.some((m) => m.snapshotKey)
        ) {
          await reportLostSession();
        }
        const expectsSession = !isFirstTurn || hasSavedSession;
        isFirstTurn = false;

        sessionIdBeforeTurn = sessionId;
        const cmdSpec = harness.buildCommand({
          prompt:
            nextMsg.startedAt && nextMsg.id === initialRun.restartedMessageId
              ? addSecondAttemptNote(nextMsg.content)
              : nextMsg.content,
          model: initialRun.model,
          reasoningLevel: initialRun.reasoningLevel,
          resumeSessionId: sessionId,
          authEnv: modelAccess.authEnv,
          modelEndpoints: modelAccess.endpoints,
          containerIsolation: this.sandboxProvider.capabilities.containerIsolation === true,
          ...(handle.rootDir ? { rootDir: handle.rootDir } : {}),
        });

        let lineBuf = "";
        let exitCode = 0;
        let stderrTail = "";
        // The last one counts: some agents recover after they report a failure.
        let agentResult: Extract<NormalizedEvent, { kind: "run_completed" }> | undefined;

        const saveReportedModel = async (reported: string | undefined) => {
          const model = reported && redactor.redactString(reported).trim();
          if (!model || model === reportedModel) return;
          reportedModel = model;
          await this.stateStore.updateRun(runId, { reportedModel });
          const updated = await this.stateStore.getRun(runId);
          if (updated) this.onRunUpdated?.(updated);
        };

        let announcedSessionId: string | undefined;
        const processParsedEvent = async (event: NormalizedEvent): Promise<boolean> => {
          if (takenOver) return false;
          if (event.kind === "session_init") {
            await saveReportedModel(event.model);
            if (event.sessionId === announcedSessionId) return true;
            announcedSessionId = event.sessionId;
          }
          // An agent whose models the server calls could say anything about its usage.
          const { usage, ...shownEvent } = "usage" in event ? event : { ...event, usage: undefined };
          if (event.kind !== "usage") await this.emit(runId, shownEvent as NormalizedEvent, emitMeta);
          if (event.kind === "session_init") sessionId = event.sessionId;
          if (event.kind === "assistant_text") lastSummary = redactor.redactString(event.text);
          if (event.kind === "run_completed") {
            agentResult = event;
            if (event.summary) lastSummary = redactor.redactString(event.summary);
          }
          if (usage && !modelAccess.endpoints) await countUsage(usage);
          return !reachedLimit;
        };

        // Until the agent gets to work, hold its events back: if the session can't be
        // resumed, the turn starts over and they'd only confuse people.
        const heldEvents: NormalizedEvent[] = [];
        let agentStarted = !sessionId;
        sawAgentActivity = false;
        let earlyOutput = "";
        const flushHeldEvents = async (): Promise<boolean> => {
          for (const event of heldEvents.splice(0)) {
            if (!(await processParsedEvent(event))) return false;
          }
          return true;
        };
        const receiveEvent = async (event: NormalizedEvent): Promise<boolean> => {
          if (AGENT_ACTIVITY.has(event.kind)) sawAgentActivity = true;
          heldEvents.push(event);
          agentStarted ||= AGENT_OUTPUT_START.has(event.kind);
          return agentStarted ? flushHeldEvents() : true;
        };

        for await (const chunk of this.sandboxProvider.execStream(handle, {
          cmd: cmdSpec.cmd,
          env: { ...cmdSpec.env, ...(mcpUrl ? withBothSettingNames({ DEEPFACTORY_MCP_URL: mcpUrl }) : {}) },
          signal: combinedAbort,
        })) {
          if (!agentStarted && chunk.stream !== "exit") {
            earlyOutput = (earlyOutput + chunk.data).slice(-20_000);
          }
          if (chunk.stream === "stderr") stderrTail = (stderrTail + chunk.data).slice(-20_000);
          if (chunk.stream === "stdout") {
            lineBuf += chunk.data;
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const line of lines) {
              const event = harness.parseOutputLine(line);
              if (!event) continue;
              const ok = await receiveEvent(event);
              if (!ok) break;
            }
            if (reachedLimit) break;
          } else if (chunk.stream === "exit") {
            exitCode = chunk.code;
          }
        }

        if (!reachedLimit && lineBuf.trim()) {
          const event = harness.parseOutputLine(lineBuf);
          if (event) {
            await receiveEvent(event);
          }
        }

        const failureSummary =
          agentResult?.status === "failed"
            ? agentResult.summary
            : exitCode !== 0
              ? redactor.redactString(stderrTail).trim()
              : undefined;
        const transientPiConnection =
          !sawAgentActivity &&
          (agentResult?.status === "failed" || exitCode !== 0) &&
          isTransientPiConnectionError(failureSummary);
        if (transientPiConnection && !combinedAbort.aborted) {
          const classification = classifyPreAgentModelConnection(failureSummary, {
            ...(handle?.sandboxId ? { sandboxId: handle.sandboxId } : {}),
            ...(handle?.metadata ? { metadata: handle.metadata } : {}),
          });
          const diagnostics = buildPreAgentDiagnostics({
            attempt,
            maxAttempts: maxPreAgentAttempts,
            classification,
            handle,
            harnessType: harness.type,
            extra: { phase: "model_connect", messageId: nextMsg.id },
          });
          lastPreAgentFailure = { classification, diagnostics };
          if (attempt < maxPreAgentAttempts) {
            preAgentFailureHistory.push({
              attempt,
              code: classification.code,
              classification: classification.classification,
              retryable: classification.retryable,
              reason: classification.reason,
              phase: "model_connect",
            });
            await emitPreAgentRetry(classification, diagnostics, {
              nextAttempt: attempt + 1,
              modelConnection: true,
            });
            sessionId = sessionIdBeforeTurn;
            await this.stateStore.updateRunMessage(nextMsg.id, { status: "queued" });
            activeTurn = undefined;
            retryFreshSandbox = true;
            break;
          }
        }

        if (!agentStarted && exitCode !== 0 && !combinedAbort.aborted) {
          const sessionLost = harness.isResumeFailure
            ? harness.isResumeFailure(earlyOutput)
            : !expectsSession;
          if (sessionLost) {
            // Queued again, so the next pass picks up this message and starts a new session.
            sessionId = undefined;
            await reportLostSession();
            await this.stateStore.updateRunMessage(nextMsg.id, { status: "queued" });
            activeTurn = undefined;
            continue;
          }
        }
        await flushHeldEvents();
        // Pi, for one, exits with 0 even when its model request failed.
        const agentFailed = exitCode !== 0 || agentResult?.status === "failed";
        if (inlineHost) {
          await this.settleInlineSubagents(inlineHost, {
            cancel: combinedAbort.aborted || reachedLimit !== undefined || agentFailed,
          });
        }
        await modelSession?.settle();
        await checkLease();

        // Capture workspace snapshot after every turn for seamless continuation & diff inspection
        leftover = findLeftoverConflicts(await saveTurn(handle, turn));
        if (effectiveWorkspaceId && !takenOver) {
          await harvestFactoryMediaFromSandbox({
            sandbox: this.sandboxProvider,
            handle,
            factoryLibrary: this.factoryLibrary,
            factoryId: effectiveWorkspaceId,
            runId,
            redactor,
            onDocumentUpdated: this.onProjectDocumentUpdated,
          }).catch(() => {});
        }
        if (leftover) {
          const message = describeLeftoverForChat(leftover, initialRun);
          await this.emit(
            runId,
            { kind: "error", code: "CONFLICTS_NOT_RESOLVED", message, fatal: false },
            emitMeta,
          );
        }

        const msgEndIso = new Date().toISOString();
        const turnInterrupted = control.turnAbort.signal.aborted && !runAbort.signal.aborted;
        const turnCancelled = runAbort.signal.aborted && !reachedLimit;
        const turnStatus: RunMessageRecord["status"] = reachedLimit
          ? "failed"
          : turnCancelled
            ? "cancelled"
            : turnInterrupted
              ? "cancelled"
              : agentFailed
                ? "failed"
                : "completed";

        await this.stateStore.updateRunMessage(nextMsg.id, {
          status: turnStatus,
          snapshotKey: latestSnapshotKey,
          finishedAt: msgEndIso,
        });
        this.onMessageUpdated?.({
          ...nextMsg,
          status: turnStatus,
          snapshotKey: latestSnapshotKey,
          finishedAt: msgEndIso,
        });

        const currentOutputs = (await this.stateStore.getRun(runId))?.outputs ?? {};
        await this.stateStore.updateRun(runId, {
          ...(sessionId ? { harnessSessionId: sessionId } : {}),
          workspaceSnapshotKey: latestSnapshotKey,
          ...(latestGitOutcome ? { gitOutcome: latestGitOutcome } : {}),
          ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
          outputs: { ...currentOutputs, summary: lastSummary },
        });
        activeTurn = undefined;

        if (reachedLimit) {
          failAtLimit(reachedLimit);
          break;
        }
        if (turnCancelled) {
          finalStatus = "cancelled";
          break;
        }
        if (turnInterrupted) {
          // Interrupt ends current turn cleanly and loops to check for next follow-up
          continue;
        }
        if (agentFailed) {
          finalStatus = "failed";
          errorCode = exitCode === 0 ? "HARNESS_REPORTED_FAILURE" : "HARNESS_EXIT_NONZERO";
          const reported = agentResult?.status === "failed" ? agentResult.summary : undefined;
          // Redact before cutting, which could leave a part of a secret that isn't recognized.
          const details = reported ?? redactor.redactString(stderrTail).trim().slice(-1_000);
          errorMessage =
            exitCode === 0
              ? `Agent '${harness.type}' failed: ${details || "it didn't say why."}`
              : exitCode === 127
                ? `Agent '${harness.type}' exited with code 127, which usually means '${cmdSpec.cmd[0]}' is not installed in sandbox '${target.targetRef}'. Use an image that has it, such as '${DEFAULT_SANDBOX_IMAGE}'.`
                : `Agent '${harness.type}' exited with code ${exitCode}${details ? `: ${details}` : "."}`;
          break;
        }
        if (structuredValidator && responseSchema) {
          const checked = structuredValidator.parseFinalSummary(lastSummary);
          if (checked.ok) {
            structuredOutput = checked.value;
            structuredOutputSet = true;
          } else if (schemaRetries < this.schemaMaxRetries) {
            schemaRetries += 1;
            const retryContent = buildSchemaRetryMessage(checked.error, responseSchema);
            const retryMessage = await this.stateStore.appendRunMessage({
              runId,
              role: "user",
              author: "system:response-schema",
              content: retryContent,
              status: "queued",
              createdAt: new Date().toISOString(),
            });
            await this.emit(
              runId,
              {
                kind: "user_message",
                messageId: retryMessage.id,
                content: retryMessage.content,
                ...(retryMessage.author ? { author: retryMessage.author } : {}),
              },
              emitMeta,
            );
            this.onMessageUpdated?.(retryMessage);
            continue;
          } else {
            finalStatus = "failed";
            errorCode = "RESPONSE_SCHEMA_INVALID";
            errorMessage = `The final reply didn't match the required JSON response schema after ${
              schemaRetries + 1
            } attempt${schemaRetries === 0 ? "" : "s"}: ${redactor.redactString(checked.error)}`;
            break;
          }
        }
        }
        } catch (error) {
          if (takenOver || runAbort.signal.aborted || reachedLimit) throw error;
          const classification = classifyPreAgentError(error, {
            harness: registeredHarness,
            sawAgentActivity,
          });
          if (
            !activeTurn ||
            !classification.retryable ||
            classification.code !== "AGENT_MODEL_CONNECTION"
          ) {
            throw error;
          }
          const diagnostics = buildPreAgentDiagnostics({
            attempt,
            maxAttempts: maxPreAgentAttempts,
            classification,
            handle,
            harnessType: registeredHarness.type,
            extra: { phase: "model_connect", messageId: activeTurn.message.id },
          });
          lastPreAgentFailure = { classification, diagnostics };
          if (attempt >= maxPreAgentAttempts) throw error;
          preAgentFailureHistory.push({
            attempt,
            code: classification.code,
            classification: classification.classification,
            retryable: classification.retryable,
            reason: classification.reason,
            phase: "model_connect",
          });
          await emitPreAgentRetry(classification, diagnostics, {
            nextAttempt: attempt + 1,
            modelConnection: true,
          });
          sessionId = sessionIdBeforeTurn;
          await this.stateStore.updateRunMessage(activeTurn.message.id, { status: "queued" });
          activeTurn = undefined;
          retryFreshSandbox = true;
        }

        if (retryFreshSandbox) {
          await cleanupPreAgentAttempt();
          const delay = preAgentRetryDelayMs(attempt, this.preAgentRetry);
          await sleepForRetry(delay, runAbort.signal);
          if (takenOver || runAbort.signal.aborted) {
            finalStatus = "cancelled";
            break preAgentLoop;
          }
          continue preAgentLoop;
        }
        break preAgentLoop;
      }

      await this.shutdownInlineHost(inlineHost);
      inlineHost = undefined;

      // Phase C: Opt-in branch push & PR creation on success
      if (
        finalStatus === "succeeded" &&
        initialRun.repoSpec?.autoCreatePr &&
        repoMeta &&
        latestGitOutcome &&
        handle
      ) {
        // A request the agent left open mustn't change files while they're committed.
        this.activeWorkspaces.delete(runId);
        await workspace?.lastTask;
        const forgeName = initialRun.repoSpec.codeForge ?? "github";
        const gitOutcome = latestGitOutcome;
        const push = Promise.withResolvers<void>();
        try {
          const pushed = await pushBranchAndOpenPr({
            sandbox: this.sandboxProvider,
            handle: handle!,
            runId,
            title: getPullRequestTitle(initialRun),
            summary: lastSummary,
            notes: describePullRequestProblems({ leftover }),
            repoSpec: initialRun.repoSpec,
            repoMeta,
            gitOutcome,
            codeForge: this.codeForges[forgeName],
            secretScope,
            commitEnv: modelAccess.authEnv,
            onBeforePush: async () => {
              if (reachedLimit) throw new Error(reachedLimit.message);
              await checkLease();
              if (this.isStopping) {
                takenOver = true;
                throw new RunReleasedError();
              }
              this.pushes.add(push.promise);
              await this.stateStore.updateRun(runId, {
                gitOutcome: { ...gitOutcome, pushStarted: true, pushed: false },
              });
              // Whoever takes over or stops the run from here on sees that this push started.
              await checkLease();
              if ((await this.stateStore.getRun(runId))?.cancelRequestedAt) {
                runAbort.abort();
                throw new Error("The run was stopped before its push.");
              }
            },
          });
          if (pushed !== gitOutcome) latestGitOutcome = { ...pushed, pushStarted: true };
          // Removing the sandbox can take a while, and a restart must not lose track of the PR.
          await this.stateStore.updateRun(runId, { gitOutcome: latestGitOutcome });
        } finally {
          push.resolve();
          this.pushes.delete(push.promise);
        }
      }
    } catch (err) {
      await this.shutdownInlineHost(inlineHost);
      inlineHost = undefined;
      if (!takenOver) await checkLease().catch(() => {});
      // A turn cut short by an error still leaves work in the sandbox, which is about to be released.
      let lostWork = false;
      if (!takenOver && handle && activeTurn && !activeTurn.saved) {
        await saveTurn(handle, activeTurn).catch(() => {
          lostWork = true;
        });
      }

      if (reachedLimit) {
        failAtLimit(reachedLimit);
        if (lostWork) errorMessage += LOST_WORK_NOTE;
      } else if (takenOver || runAbort.signal.aborted) {
        finalStatus = "cancelled";
      } else {
        finalStatus = "failed";
        const classification = lastPreAgentFailure?.classification ?? classifyPreAgentError(err, {
          harness: registeredHarness,
          sawAgentActivity,
        });
        const thrown = typeof err === "object" && err !== null ? (err as { code?: unknown; name?: unknown }) : undefined;
        const harnessReportedFailure =
          thrown?.code === "HARNESS_REPORTED_FAILURE" ||
          thrown?.name === "HarnessReportedFailure" ||
          (err instanceof Error && /^Agent '[^']+' failed:/i.test(err.message));
        errorCode = preAgentSetupFailed && lastPreAgentFailure
          ? preAgentRunErrorCode(err, classification)
          : err instanceof HarnessStagingError
            ? err.code
            : harnessReportedFailure
              ? "HARNESS_REPORTED_FAILURE"
              : "RUN_EXECUTION_ERROR";
        errorMessage = redactor.redactString(
          sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        );
        if (lostWork) errorMessage += LOST_WORK_NOTE;
        const diagnostics =
          preAgentSetupFailed && lastPreAgentFailure
            ? { ...lastPreAgentFailure.diagnostics }
            : buildPreAgentDiagnostics({
                attempt: preAgentAttempts || 1,
                maxAttempts: maxPreAgentAttempts,
                classification:
                  classification.retryable && classification.code === "AGENT_MODEL_CONNECTION"
                    ? classification
                    : { ...classification, retryable: false },
                handle,
                harnessType: harness.type,
                extra: { phase: "execution", errorCode },
              });
        failureDiagnostics = redactor.redactUnknown(diagnostics) as Record<string, unknown>;
        if (preAgentFailureHistory.length > 0) {
          failureDiagnostics = redactor.redactUnknown({
            ...failureDiagnostics,
            retries: preAgentFailureHistory,
          }) as Record<string, unknown>;
        }
        await this.emit(
          runId,
          {
            kind: "error",
            code: errorCode,
            message: errorMessage,
            fatal: true,
            ...(failureDiagnostics ? { metadata: failureDiagnostics } : {}),
          },
          emitMeta,
        );
      }
    } finally {
      clearInterval(heartbeat);
      await this.shutdownInlineHost(inlineHost).catch(() => {});
      inlineHost = undefined;
      this.activeControllers.delete(runId);
      this.activeWorkspaces.delete(runId);
      await workspace?.lastTask;
      await sandbox?.release();
      isFinished = true;
      await modelSession?.close();
    }

    if (!takenOver) await checkLease().catch(() => {});
    // While the server stops, `releaseRuns` still needs it.
    if (!this.isStopping) this.leaseOwners.delete(runId);
    if (takenOver) {
      this.activeRedactors.delete(runId);
      return (await this.stateStore.getRun(runId))!;
    }

    const safeErrorMessage = errorMessage
      ? redactor.redactString(sanitizeDiagnosticText(errorMessage))
      : undefined;
    const safeSummary = redactor.redactString(lastSummary);
    const finishedAt = new Date().toISOString();
    if (finalStatus === "failed") {
      if (!failureDiagnostics) {
        if (lastPreAgentFailure) {
          failureDiagnostics = redactor.redactUnknown({ ...lastPreAgentFailure.diagnostics }) as Record<string, unknown>;
        } else {
          const baseClassification: PreAgentErrorClassification =
            errorCode === "HARNESS_REPORTED_FAILURE" &&
            !sawAgentActivity &&
            isTransientPiConnectionError(errorMessage)
              ? classifyPreAgentError(
                  { code: errorCode, message: errorMessage ?? errorCode },
                  { harness: registeredHarness, sawAgentActivity },
                )
              : {
                  retryable: false,
                  classification: "fatal",
                  code: errorCode ?? "RUN_EXECUTION_ERROR",
                  reason: sanitizeDiagnosticText(safeErrorMessage ?? errorCode ?? "The run failed."),
                  ...(handle?.metadata ? { metadata: handle.metadata } : {}),
                  ...(handle?.sandboxId ? { sandboxId: handle.sandboxId } : {}),
                };
          failureDiagnostics = buildPreAgentDiagnostics({
            attempt: preAgentAttempts || 1,
            maxAttempts: maxPreAgentAttempts,
            classification: baseClassification,
            handle,
            harnessType: harness.type,
            extra: { phase: "execution", errorCode },
          });
        }
      }
      failureDiagnostics = redactor.redactUnknown({
        ...failureDiagnostics,
        attempt: preAgentAttempts || failureDiagnostics.attempt || 1,
        attempts: preAgentAttempts || failureDiagnostics.attempts || 1,
        maxAttempts: maxPreAgentAttempts,
        ...(preAgentFailureHistory.length > 0 ? { retries: preAgentFailureHistory } : {}),
      }) as Record<string, unknown>;
    }
    try {
      if (activeTurn && finalStatus === "failed") {
        const settled = {
          status: "failed" as const,
          ...(activeTurn.saved ? { snapshotKey: latestSnapshotKey } : {}),
          finishedAt,
        };
        await this.stateStore.updateRunMessage(activeTurn.message.id, settled);
        this.onMessageUpdated?.({ ...activeTurn.message, ...settled });
      }
      if (finalStatus === "cancelled") {
        const remaining = await this.stateStore.listRunMessages(runId);
        for (const m of remaining) {
          if (m.status === "queued" || m.status === "running") {
            await this.stateStore.updateRunMessage(m.id, { status: "cancelled", finishedAt });
          }
        }
      }

      const finalOutputs = (await this.stateStore.getRun(runId))?.outputs ?? {};
      await this.stateStore.updateRun(runId, {
        status: finalStatus,
        ...(sessionId ? { harnessSessionId: sessionId } : {}),
        ...(latestSnapshotKey ? { workspaceSnapshotKey: latestSnapshotKey } : {}),
        ...(latestGitOutcome ? { gitOutcome: latestGitOutcome } : {}),
        ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
        outputs: {
          ...finalOutputs,
          summary: safeSummary,
          ...(structuredOutputSet ? { structuredOutput } : {}),
          ...(failureDiagnostics ? { preAgentDiagnostics: failureDiagnostics } : {}),
        },
        ...(errorCode ? { errorCode } : {}),
        ...(safeErrorMessage ? { errorMessage: safeErrorMessage } : {}),
        finishedAt,
      });

      if (finalStatus === "failed") {
        logRunDiagnostic(
          "run_failure",
          runId,
          {
            errorCode: errorCode ?? "RUN_EXECUTION_ERROR",
            classification: failureDiagnostics?.classification ?? "fatal",
            code: failureDiagnostics?.code ?? errorCode ?? "RUN_EXECUTION_ERROR",
            attempts: preAgentAttempts || 1,
            maxAttempts: maxPreAgentAttempts,
            harnessType: harness.type,
            sandboxId: failureDiagnostics?.sandboxId,
            provider: failureDiagnostics?.provider,
            providerSandboxId: failureDiagnostics?.providerSandboxId,
            region: failureDiagnostics?.region,
            image: failureDiagnostics?.image,
            sandboxUid: failureDiagnostics?.sandboxUid,
            reason: failureDiagnostics?.reason ?? safeErrorMessage,
          },
          redactor,
        );
      }

      await this.emit(
        runId,
        {
          kind: "run_status",
          status: finalStatus,
          ...(safeErrorMessage ? { reason: safeErrorMessage } : {}),
          ...(finalStatus === "failed" && failureDiagnostics
            ? { metadata: failureDiagnostics }
            : {}),
        },
        emitMeta,
      );
    } finally {
      this.activeRedactors.delete(runId);
    }

    const finalRun = (await this.stateStore.getRun(runId))!;
    await this.reportToParent(finalRun);
    await this.notifyWorkspaceRunFinished(finalRun);
    this.onRunUpdated?.(finalRun);
    return finalRun;
  }

  private async emit(
    runId: string,
    event: NormalizedEvent,
    meta?: { blueprintRunId?: string; stageName?: string },
  ): Promise<void> {
    const redactor = this.activeRedactors.get(runId);
    const safeEvent = redactor ? redactor.redactEvent(event) : event;
    const rec = await this.stateStore.appendEvent({
      ...(meta?.blueprintRunId ? { blueprintRunId: meta.blueprintRunId } : {}),
      runId,
      ...(meta?.stageName ? { stageName: meta.stageName } : {}),
      event: safeEvent,
      ts: new Date().toISOString(),
    });
    this.publishRunEvent(runId, rec);
  }

  private publishRunEvent(runId: string, rec: EventRecord): void {
    this.onRunEvent?.(runId, rec.event, {
      ...(rec.blueprintRunId ? { blueprintRunId: rec.blueprintRunId } : {}),
      ...(rec.stageName ? { stageName: rec.stageName } : {}),
      seq: rec.seq,
    });
  }
}

export interface RunWorkerPoolOptions {
  engine: CloudAgentRunEngine;
  stateStore: StateStore;
  workerId?: string;
  pollIntervalMs?: number;
  leaseTtlMs?: number;
}

/**
 * Durable background worker pool that claims queued Cloud Agent Runs via
 * `StateStore.claimNextRunnableRun` (`FOR UPDATE SKIP LOCKED` on Postgres,
 * transactional claim on SQLite) and executes them concurrently, within the engine's limit.
 * Blueprint stages share that limit, so the pool takes its turn between them.
 */
export class RunWorkerPool {
  private readonly engine: CloudAgentRunEngine;
  private readonly stateStore: StateStore;
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseTtlMs: number;
  /** The place for the next run, once it's this pool's turn. */
  private slot: RunSlot | null = null;
  private inLine: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private lookAgain = false;
  private running = false;

  constructor(options: RunWorkerPoolOptions) {
    this.engine = options.engine;
    this.stateStore = options.stateStore;
    this.workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.engine.setWakeCallback(() => this.wake());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.inLine?.abort();
    this.slot?.release();
    this.slot = null;
  }

  wake(): void {
    if (!this.running) return;
    void this.tick();
  }

  async tick(): Promise<void> {
    if (!this.running) return;
    this.lookAgain = true;
    if (this.polling) return;
    this.polling = true;
    try {
      while (this.running && this.lookAgain) {
        this.lookAgain = false;
        await this.recoverRuns();
        const started = (await this.startChildRun()) || (await this.startNextRun());
        if (started) this.lookAgain = true;
      }
    } catch {
      // The next look tries again.
    } finally {
      this.polling = false;
    }
  }

  /** Deciding what becomes of a run doesn't need a place. If its agent starts again, that does. */
  private async recoverRuns(): Promise<void> {
    while (true) {
      const recovered = await this.engine.recoverNextRun();
      if (!recovered) return;
      // Its lease runs out if this fails, so a later look finds the run again.
      void recovered.settled.catch(() => {});
    }
  }

  /** Uses a place that a waiting parent lent, so this doesn't have to stand in line. */
  private async startChildRun(): Promise<boolean> {
    const slot = this.engine.slots.takeLent();
    if (!slot) return false;
    return this.startRun(slot, { parentRunIds: this.engine.slots.waitingRunIds });
  }

  private async startNextRun(): Promise<boolean> {
    if (!this.slot) {
      this.joinLine();
      return false;
    }
    const slot = this.slot;
    this.slot = null;
    return this.startRun(slot);
  }

  private joinLine(): void {
    if (this.inLine) return;
    const inLine = new AbortController();
    this.inLine = inLine;
    void this.engine.slots.take(inLine.signal).then((slot) => {
      this.inLine = null;
      if (!slot) return;
      if (!this.running) return slot.release();
      this.slot = slot;
      void this.tick();
    });
  }

  private async startRun(slot: RunSlot, filter?: { parentRunIds: string[] }): Promise<boolean> {
    let claimed: RunRecord | null = null;
    try {
      claimed = await this.engine.slots.fill(slot, (exceptRepos) =>
        this.stateStore.claimNextRunnableRun(this.workerId, this.leaseTtlMs, { ...filter, exceptRepos }),
      );
    } finally {
      if (!claimed) slot.release();
    }
    if (!claimed) return false;
    void this.engine
      .executeRun(claimed.id, this.workerId, { hasSlot: true })
      .catch(() => {
        // Errors are recorded on the RunRecord inside executeRun
      })
      .finally(() => {
        slot.release();
        void this.tick();
      });
    return true;
  }
}
