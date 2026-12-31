import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  FactoryConfigRecord,
  FactoryResolution,
  FactorySnapshotRecord,
  FactorySource,
  FactorySourceFile,
  GateRecord,
  IncomingHttpRequest,
  NormalizedEvent,
  ProjectDocumentAuthorKind,
  ProjectTaskPriority,
  ProjectTaskPrRef,
  ProjectTaskStatus,
  ProjectTaskUpdatePatch,
  RepoIdentity,
  RunMailboxKind,
  RunRecord,
  RunRepoSpec,
  RunStatus,
  MissingScoreRecord,
  ScoreRecord,
  SecretProvider,
  StateStore,
  TaskBudget,
  TaskRecord,
  UserQuestionAnswer,
  UserQuestionRecord,
  WorkspaceFactoryChoice,
  WorkspaceKind,
  WorkspaceRecord,
  WorkspaceRole,
  WorkspaceStatus,
  WorkspaceUpdatePatch,
  OrganizationRole,
  InvitationScope,
} from "@deepagentsdk/factory-protocol";
import { getRepoKey, VersionConflictError } from "@deepagentsdk/factory-protocol";
import type {
  BlueprintEdge,
  CompiledFactory,
  Diagnostic,
  ResolvedBlueprint,
} from "@deepagentsdk/factory-spec";
import {
  buildSetCookieHeader,
  checkAuthenticatedRequest,
  parseCookieHeader,
  requireAdminRole,
  sha256Hex as sha256HexForInvite,
  SecretRedactor,
  type AuthenticatedPrincipal,
  type ControlPlaneAuthConfig,
  type RunBudgetConfig,
} from "./auth-guardrails.ts";
import { createAccountsService, INVITE_COOKIE_NAME } from "./accounts.ts";
import {
  DEFAULT_ORGANIZATION_ID,
  isOrganizationRole,
  isTeamRole,
  isWorkspaceRole,
  organizationRoleCanManage,
  organizationRoleCanOwn,
  principalIsInstanceAdmin,
  slugifyOrganizationName,
  teamRoleCanManage,
  workspaceRoleCanWrite,
  workspaceRoleCanManage,
} from "./tenancy.ts";
import packageJson from "../package.json";
import { AutomationDispatcher } from "./automation-dispatcher.ts";
import { summarizeBenchmarkTrials, type BenchmarkEngine } from "./benchmark-engine.ts";
import {
  fetchProviderModels,
  getProvider,
  HARNESS_OPTIONS,
  isProviderId,
  isModelProviderId,
  modelForHarness,
  ProviderCatalogueError,
  PROVIDER_IDS,
  testProviderConnection,
  type ProviderId,
} from "./provider-catalogue.ts";
import {
  ProviderCredentialError,
  type OnboardingStep,
  type ProviderCredentialStore,
} from "./provider-credentials.ts";
import { type CloudAgentRunEngine, type RunWorkerPool, UnknownWorkerError } from "./cloud-agent-runner.ts";
import { MODEL_GATEWAY_PATH } from "./model-gateway.ts";
import type { CoordinatorLoop } from "./coordinator-loop.ts";
import { CronScheduler } from "./cron.ts";
import {
  explainIgnoredComment,
  handleGitHubPrCommentTrigger,
  parseAgentMentionCommand,
  parseGitHubCommentRoles,
  verifyAndHandleSlackWebhook,
  verifyAndHandleTeamsWebhook,
} from "./interactive-triggers.ts";
import { MULTI_AGENT_MCP_PATH, MultiAgentMcpServer } from "./multi-agent-mcp.ts";
import { parseUserQuestionAnswers, UserQuestionValidationError } from "./user-questions.ts";
import { TaskConflictError, type BlueprintOrchestrator, type RunTaskOutcome } from "./orchestrator.ts";
import { getMergeName } from "./parallel-stages.ts";
import {
  buildProjectDocumentUpdatedPayload,
  buildProjectTaskUpdatedPayload,
} from "./project-task-sync.ts";
import {
  buildRepoFactoryLimits,
  type RepoFactoryLimits,
} from "./repo-factory-limits.ts";
import {
  RepoFactoryEditor,
  type FactoryEditPrSummary,
} from "./repo-factory-editor.ts";
import { isSafePathPart, RepoFactoryReader, RepoFactoryReadError } from "./repo-factory-reader.ts";
import { assertRepoStart, createRepoFilter, findRepo } from "./repo-spec.ts";
import { TaskRecoveryLoop } from "./task-recovery.ts";
import { collectFactorySourceFiles, handlePlatformApiRequest } from "./platform-api.ts";
import {
  buildFactoryConfigRecord,
  buildFactoryResolution,
  resolveServerFactoryChain,
  resolveWorkspaceEffectiveFactory,
  resolveWorkspaceServerFactory,
  summarizeCompiledFactory,
  validateFactoryConfigFiles,
  type FactorySummary,
  type WorkspaceEffectiveFactory,
} from "./org-factory.ts";
import {
  RepoFactoryRefusedError,
  type ChosenFactory,
  type FactoryChoice,
  type RepoFactories,
} from "./repo-factories.ts";
import { ScorerEngine } from "./scorer-engine.ts";
import { readInlineSubagentRecords } from "./in-sandbox-subagents.ts";
import { removeLeftoverPushes } from "./server-push.ts";
import { parseTaskBudget } from "./task-limit.ts";
import { listTaskAgents, summarizeTaskStages, type TaskAgent, type TaskStage } from "./task-stages.ts";
import {
  deriveTaskSessions,
  findRootSession,
  reconcileTaskSessions,
  summarizeTaskSessions,
  type TaskSessionSummary,
} from "./task-sessions.ts";
import { verifyAndNormalizeGitHubWebhook, verifyCustomWebhook } from "./webhook-ingress.ts";
import {
  normalizeWorkspaceLibraryPrefix,
  parseIfMatchHeader,
  WorkspaceLibrary,
  WorkspaceLibraryError,
  type WorkspaceStoreQuotas,
} from "./workspace-library.ts";
import {
  buildWorkspaceFactoryFiles,
  resolvePromoteTargetRepo,
} from "./workspace-promote.ts";

/**
 * What a client can count on, so it doesn't have to compare versions. Add a name when the API gains
 * something that a client must not assume, and never change what a name means.
 */
const BASE_API_FEATURES = [
  "answer-in-background",
  "provider-credentials",
  "repo-check",
  "repo-commit",
  "repo-filter",
] as const;

const CODE_HOSTS = ["github", "gitlab", "azure-devops", "origin", "bitbucket"] as const;
const WORKSPACE_STATUSES = new Set<WorkspaceStatus>(["active", "paused", "archived"]);
const WORKSPACE_FACTORY_CHOICES = new Set<WorkspaceFactoryChoice>(["auto", "repo", "server"]);
const PROJECT_TASK_STATUSES = new Set<ProjectTaskStatus>([
  "queued",
  "in_progress",
  "needs_you",
  "in_review",
  "done",
  "cancelled",
]);
const PROJECT_TASK_PRIORITIES = new Set<ProjectTaskPriority>(["low", "medium", "high", "urgent"]);
const PROJECT_TASK_PR_STATES = new Set(["open", "draft", "merged", "closed"]);
const PROJECT_DOCUMENT_AUTHOR_KINDS = new Set<ProjectDocumentAuthorKind>([
  "human",
  "manager",
  "foreman", // legacy rows written before the Factory Manager rename
  "worker",
]);
const ACTIVE_RUN_STATUSES = new Set<RunStatus>(["queued", "running", "paused_on_gate", "cancelling"]);
const ACTIVE_TASK_STATUSES = new Set(["queued", "running", "waiting_on_gate"]);
const COMMON_WORKSPACE_SECRET_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "AZURE_DEVOPS_TOKEN",
  "ORIGIN_TOKEN",
  "BITBUCKET_TOKEN",
  "NPM_READ_TOKEN",
];

/** How many of the newest tasks or runs a `repo` filter looks through. */
const REPO_FILTER_DEPTH = 1000;

export interface BlueprintGraphNode {
  id: string;
  label: string;
  /** The stage's `displayName` in factory.yaml. */
  displayName?: string;
  /** `merge` is where the work of stages that ran at the same time comes together. */
  kind: "start" | "end" | "leaf" | "scope" | "merge";
  /** Only for `merge`: the stages whose work it combines. */
  merges?: string[];
  worker?: string;
  scopePath: string[];
  gates: Array<{ name: string; prompt: string; outputs: string; when?: string }>;
  prompt?: string;
  promptFile?: string;
  inputs?: string;
  outputs?: string;
}

export interface BlueprintGraphEdge {
  id: string;
  source: string;
  target: string;
  when?: string;
  conditional: boolean;
}

export interface BlueprintGraphPayload {
  rootWorker?: string;
  nodes: BlueprintGraphNode[];
  edges: BlueprintGraphEdge[];
}

export interface LiveStreamMessage {
  type:
    | "connected"
    | "task_updated"
    | "run_updated"
    | "message_updated"
    | "event"
    | "gate_opened"
    | "gate_answered"
    | "question_opened"
    | "question_answered"
    | "scores_updated"
    | "workspace_updated"
    | "workspace_message_updated"
    | "project_task_updated"
    | "project_document_updated";
  taskId?: string;
  runId?: string;
  workspaceId?: string;
  seq?: number;
  payload: unknown;
  ts: string;
}

export interface WorkspaceSummaryItem {
  workspace: WorkspaceRecord;
  activeRunsCount: number;
  activeTasksCount: number;
  openGatesCount: number;
  effectiveFactory?: WorkspaceEffectiveFactory;
}

export class ControlPlaneEventBus {
  private readonly listeners = new Set<(msg: LiveStreamMessage) => void>();

  subscribe(fn: (msg: LiveStreamMessage) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  publish(msg: Omit<LiveStreamMessage, "ts">): void {
    const full: LiveStreamMessage = { ...msg, ts: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // Ignore disconnected subscriber errors
      }
    }
  }
}

export function buildBlueprintGraph(factory: CompiledFactory): BlueprintGraphPayload {
  if (!factory.blueprint) {
    return {
      rootWorker: factory.foreman,
      nodes: [
        { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
        {
          id: "__foreman__",
          label: factory.foreman,
          kind: "leaf",
          worker: factory.foreman,
          scopePath: [],
          gates: [],
          prompt: factory.workers[factory.foreman]?.prompt,
        },
        { id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] },
      ],
      edges: [
        { id: "e-start-foreman", source: "__start__", target: "__foreman__", conditional: false },
        { id: "e-foreman-end", source: "__foreman__", target: "__end__", conditional: false },
      ],
    };
  }

  const nodes: BlueprintGraphNode[] = [
    { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
  ];
  const edges: BlueprintGraphEdge[] = [];

  /** Work that goes on to the first of the parallel stages starts all of them. */
  const enter = (to: BlueprintEdge[], parallel: string[][] = []): BlueprintEdge[] =>
    to.flatMap((edge) => {
      const together = parallel.find(([first]) => first === edge.stage) ?? [edge.stage];
      return together.map((stage) => ({ ...edge, stage }));
    });

  for (const edge of enter(factory.blueprint.start, factory.blueprint.parallel)) {
    edges.push({
      id: `e-__start__-${edge.stage}`,
      source: "__start__",
      target: edge.stage,
      ...(edge.when ? { when: edge.when } : {}),
      conditional: Boolean(edge.when),
    });
  }

  /** Replaces `end` with whatever follows the scope, which needs both conditions to hold. */
  const leaveScope = (to: BlueprintEdge[], afterScope: BlueprintEdge[]): BlueprintEdge[] =>
    to.flatMap((edge) => {
      if (edge.stage !== "end") return [edge];
      return afterScope.map((next) => {
        const when = [edge.when, next.when].filter(Boolean).join(" ");
        return { stage: next.stage, ...(when ? { when } : {}) };
      });
    });

  const walkStages = (
    { stages, parallel = [], worker }: Omit<ResolvedBlueprint, "start" | "stageIndex">,
    scopePath: string[],
    /** Where the work goes once this scope reaches its `end`. */
    afterScope: BlueprintEdge[],
  ) => {
    const addEdges = (source: string, to: BlueprintEdge[]) =>
      leaveScope(to, afterScope).forEach((edge, idx) => {
        edges.push({
          id: `e-${source}-${edge.stage}-${idx}`,
          source,
          target: edge.stage,
          ...(edge.when ? { when: edge.when } : {}),
          conditional: Boolean(edge.when),
        });
      });
    // The file links parallel stages one after another, for servers that don't know `parallel`.
    const inOrder = Object.values(stages).flatMap((stage) => {
      const together = parallel.find((names) => names.includes(stage.name));
      if (!together) return [stage];
      return together[0] === stage.name ? together.map((name) => stages[name]!) : [];
    });
    for (const stage of inOrder) {
      const together = parallel.find((names) => names.includes(stage.name));
      const isLast = together?.at(-1) === stage.name;
      const repeats = stage.to.filter((edge) => edge.stage === stage.name);
      const onward = stage.to.filter((edge) => edge.stage !== stage.name);
      const mergeName = together && getMergeName(together);
      const to = mergeName
        ? [...repeats, ...(isLast ? [{ stage: mergeName }] : onward.map((edge) => ({ ...edge, stage: mergeName })))]
        : enter(stage.to, parallel);
      if (stage.kind === "leaf") {
        nodes.push({
          id: stage.name,
          label: stage.name,
          ...(stage.displayName ? { displayName: stage.displayName } : {}),
          kind: "leaf",
          worker: stage.worker,
          scopePath,
          gates: stage.gates.map((g) => ({
            name: g.name,
            prompt: g.prompt,
            outputs: g.outputs,
            ...(g.when ? { when: g.when } : {}),
          })),
          prompt: stage.prompt,
          ...(stage.promptFile ? { promptFile: stage.promptFile } : {}),
          ...(stage.inputs ? { inputs: stage.inputs } : {}),
          ...(stage.outputs ? { outputs: stage.outputs } : {}),
        });
      } else {
        nodes.push({
          id: stage.name,
          label: stage.name,
          ...(stage.displayName ? { displayName: stage.displayName } : {}),
          kind: "scope",
          worker: stage.worker,
          scopePath,
          gates: stage.gates.map((g) => ({
            name: g.name,
            prompt: g.prompt,
            outputs: g.outputs,
            ...(g.when ? { when: g.when } : {}),
          })),
        });
        for (const innerStart of enter(stage.start, stage.parallel)) {
          edges.push({
            id: `e-${stage.name}-entry-${innerStart.stage}`,
            source: stage.name,
            target: innerStart.stage,
            ...(innerStart.when ? { when: innerStart.when } : {}),
            conditional: Boolean(innerStart.when),
          });
        }
        walkStages(stage, [...scopePath, stage.name], leaveScope(to, afterScope));
      }

      addEdges(stage.name, to);
      if (mergeName && isLast) {
        nodes.push({ id: mergeName, label: "Merge", kind: "merge", merges: together, worker, scopePath, gates: [] });
        addEdges(mergeName, enter(onward, parallel));
      }
    }
  };

  walkStages(factory.blueprint, [], [{ stage: "__end__" }]);
  nodes.push({ id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] });

  return {
    rootWorker: factory.blueprint.worker,
    nodes,
    edges,
  };
}

export interface RunFactoryPayload {
  snapshotId: string;
  sourceKind: "repo" | "server";
  factorySource?: FactorySource;
  resolution?: FactoryResolution;
  gitSha?: string;
  factory: {
    name: string;
    schemaVersion: string;
    description?: string;
    foreman: string;
    repositories: Array<{ codeForge: string; owner: string; name: string; deferred?: boolean }>;
    runners: Record<string, { name: string; os: string; arch?: string; runnerHash: string }>;
    workers: Record<
      string,
      {
        name: string;
        role: string;
        runner?: string;
        secrets: string[];
        mcpServers: Record<string, unknown>;
        skills: Array<{ name: string; scope: string }>;
        execution: CompiledFactory["workers"][string]["execution"];
      }
    >;
    scorers: Record<
      string,
      { name: string; slug: string; passingScore: number; samplingRate: number; model?: string }
    >;
  };
  blueprintGraph: BlueprintGraphPayload;
  files: FactorySourceFile[];
  filesAvailable: boolean;
  /** Whether and how this run's factory can be edited via a pull request. */
  edit?: {
    canEdit: boolean;
    reason?: string;
    editRevision?: string;
    openPrs?: FactoryEditPrSummary[];
  };
}

function summarizeFactoryInfo(factory: CompiledFactory): RunFactoryPayload["factory"] {
  const runners: RunFactoryPayload["factory"]["runners"] = {};
  for (const [key, runner] of Object.entries(factory.runners)) {
    runners[key] = {
      name: runner.name,
      os: runner.os,
      ...(runner.arch ? { arch: runner.arch } : {}),
      runnerHash: runner.runnerHash,
    };
  }
  const workers: RunFactoryPayload["factory"]["workers"] = {};
  for (const [key, worker] of Object.entries(factory.workers)) {
    workers[key] = {
      name: worker.name,
      role: worker.role,
      ...(worker.runner ? { runner: worker.runner } : {}),
      secrets: worker.secrets,
      mcpServers: worker.mcpServers,
      skills: worker.skills.map(({ name, scope }) => ({ name, scope })),
      execution: worker.execution,
    };
  }
  const scorers: RunFactoryPayload["factory"]["scorers"] = {};
  for (const [key, scorer] of Object.entries(factory.scorers)) {
    scorers[key] = {
      name: scorer.name,
      slug: scorer.slug,
      passingScore: scorer.passingScore,
      samplingRate: scorer.samplingRate,
      ...(scorer.model ? { model: scorer.model } : {}),
    };
  }
  return {
    name: factory.name,
    schemaVersion: factory.schemaVersion,
    ...(factory.description ? { description: factory.description } : {}),
    foreman: factory.foreman,
    repositories: factory.repositories.map(({ codeForge, owner, name, deferred }) => ({
      codeForge,
      owner,
      name,
      ...(deferred ? { deferred } : {}),
    })),
    runners,
    workers,
    scorers,
  };
}

function buildRunFactoryPayload(
  snapshot: FactorySnapshotRecord,
  factorySource: FactorySource | undefined,
  currentFactory: CompiledFactory,
  edit?: RunFactoryPayload["edit"],
  resolution?: FactoryResolution,
): RunFactoryPayload {
  const gitSha = factorySource?.commit ?? snapshot.gitSha;
  let files = snapshot.files;
  let filesAvailable = Array.isArray(files) && files.length > 0;
  // Legacy server-factory snapshots saved before source-file capture can still read disk when
  // the server's live compiled factory is unchanged. Never guess if it changed or came from a repo.
  if (!filesAvailable && !factorySource && currentFactory.rootDir) {
    if (JSON.stringify(snapshot.compiledIr) === JSON.stringify(currentFactory)) {
      const liveFiles = collectFactorySourceFiles(currentFactory.rootDir, currentFactory);
      if (liveFiles.length > 0) {
        files = liveFiles;
        filesAvailable = true;
      }
    }
  }
  return {
    snapshotId: snapshot.id,
    sourceKind: factorySource ? "repo" : "server",
    ...(factorySource ? { factorySource } : {}),
    ...(gitSha ? { gitSha } : {}),
    ...(resolution ? { resolution } : {}),
    factory: summarizeFactoryInfo(snapshot.compiledIr),
    blueprintGraph: buildBlueprintGraph(snapshot.compiledIr),
    files: files ?? [],
    filesAvailable,
    ...(edit ? { edit } : {}),
  };
}

/**
 * The task's worker sessions for the API. Tasks saved before sessions existed get their sessions
 * rebuilt from their runs.
 */
async function buildTaskSessions(
  stateStore: StateStore,
  task: TaskRecord,
  snapshot: FactorySnapshotRecord | null,
  runs: RunRecord[],
  gates: GateRecord[],
): Promise<{
  sessions: TaskSessionSummary[];
  foremanRunId?: string;
  sessionByRunId: Record<string, string>;
}> {
  const stored = await stateStore.listSessionsForTask(task.id);
  const options = {
    taskId: task.id,
    ...(snapshot ? { rootWorker: snapshot.compiledIr.foreman } : {}),
  };
  const { sessions, sessionByRunId } =
    stored.length > 0
      ? reconcileTaskSessions(stored, runs, options)
      : deriveTaskSessions(runs, options);
  const root = findRootSession(sessions);
  return {
    sessions: summarizeTaskSessions(sessions, runs, gates, sessionByRunId),
    ...(root?.primaryRunId ? { foremanRunId: root.primaryRunId } : {}),
    sessionByRunId,
  };
}

export interface ControlPlaneRuntimeInfo {
  state: string;
  artifacts: string;
  secrets: string;
  sandbox: string;
  harnesses: string[];
  defaultHarnessOverride?: string;
}

export interface ControlPlaneDeps {
  /** The factory to start with. A save in Factory Studio replaces it for everything that starts later. */
  factory: CompiledFactory;
  onFactoryReloaded?: (factory: CompiledFactory) => void;
  stateStore: StateStore;
  /** Optional ArtifactStore powering /api/v1/runs/:id/files when runEngine is omitted. */
  artifactStore?: ArtifactStore;
  orchestrator: BlueprintOrchestrator;
  /** Optional Cloud Agent Run Engine powering /api/v1/runs. */
  runEngine?: CloudAgentRunEngine;
  /** Optional ScorerEngine powering on-demand run scoring (/api/v1/runs/:id/score). */
  scorerEngine?: ScorerEngine;
  /** Optional BenchmarkEngine powering /api/v1/benchmarks. */
  benchmarkEngine?: BenchmarkEngine;
  /** Optional background RunWorkerPool managed by startControlPlaneServer. */
  workerPool?: RunWorkerPool;
  /** Optional background CoordinatorLoop managed by startControlPlaneServer. */
  coordinatorLoop?: CoordinatorLoop;
  /**
   * Whether startControlPlaneServer starts workerPool when provided, and carries on with Blueprint
   * tasks that a stopped server left unfinished. Defaults to true.
   */
  enableWorker?: boolean;
  /** Whether the Factory Manager workspace API & feature are enabled. Defaults to true. */
  enableCoordinator?: boolean;
  /** Optional cap on simultaneously active child runs and Blueprint tasks per workspace. */
  maxActiveChildrenPerWorkspace?: number;
  /** Optional UTC daily spend cap (USD) per workspace across coordinator turns and workspace runs. */
  maxDailySpendUsd?: number;
  /** Optional Workspace Store ("Library") storage quotas. */
  workspaceStoreQuotas?: WorkspaceStoreQuotas;
  /** Optional shared WorkspaceLibrary instance (defaults to runEngine.getWorkspaceLibrary() or stateStore + artifactStore). */
  workspaceLibrary?: WorkspaceLibrary;
  /** Optional extra SecretRedactor applied to persisted/streamed workspace text. */
  secretRedactor?: SecretRedactor;
  /** Shared HMAC secret for /api/v1/mcp/multi-agent run-scoped bearer tokens. */
  mcpTokenSecret?: string;
  /** Control plane base URL reachable from inside sandboxes for /api/v1/mcp/multi-agent. */
  mcpControlPlaneUrl?: string;
  /** Whose GitHub comments may start agents. Falls back to DEEPFACTORY_GITHUB_COMMENT_ROLES. */
  githubCommentRoles?: string;
  /** Optional CodeForge adapters (e.g. GitHub PR comment replies). */
  codeForges?: Record<string, CodeForgeAdapter>;
  secretProvider?: SecretProvider;
  /** Global provider credentials (Settings → Providers). Without it the provider API answers 501. */
  providerCredentials?: ProviderCredentialStore;
  /** For tests: stands in for fetch when testing a provider key or listing its models. */
  providerFetch?: typeof fetch;
  /** Lets a run use the factory in its repo. Without it, everything uses `factory`. */
  repoFactories?: RepoFactories;
  eventBus?: ControlPlaneEventBus;
  /** Optional built web UI directory (e.g. apps/web/out) for single-binary `deepfactory serve`. */
  staticDir?: string;
  /** Whether startControlPlaneServer starts the UTC cron polling loop. Defaults to true. */
  enableCron?: boolean;
  /** Active pluggable provider summary exposed on /api/health. */
  runtimeInfo?: ControlPlaneRuntimeInfo;
  /** Optional Control Plane authentication & RBAC config. */
  auth?: ControlPlaneAuthConfig;
  /** Public URL used for OAuth callback URLs and trusted origins. */
  publicUrl?: string;
  /** Makes the app warn that anyone who can reach the server can use it. */
  signInNotSetUp?: boolean;
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function readCookieToken(req: Request): string | undefined {
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return cookies[INVITE_COOKIE_NAME];
}

/** A request that couldn't start something. Says which problems a repo's factory has, if it was that. */
function refusalResponse(error: unknown): Response {
  return jsonResponse(
    {
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof RepoFactoryRefusedError
        ? { code: "REPO_FACTORY_REFUSED", problems: error.problems }
        : {}),
    },
    400,
  );
}

function isCrossSiteWrite(req: Request): boolean {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) return false;
  const fetchSite = req.headers.get("sec-fetch-site");
  if (!fetchSite) return false;
  return fetchSite !== "same-origin" && fetchSite !== "none";
}

function serveStaticFile(staticDir: string, pathname: string): Response | null {
  const root = resolve(staticDir);
  if (!existsSync(root)) return null;

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (decodedPathname.includes("\0")) {
    return new Response("Forbidden", { status: 403 });
  }

  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const isWithinRoot = (candidate: string) =>
    candidate === root || candidate.startsWith(rootPrefix);
  const isExistingFile = (candidate: string) =>
    isWithinRoot(candidate) && existsSync(candidate) && statSync(candidate).isFile();

  const buildFileResponse = (filePath: string, status = 200): Response => {
    const ext = extname(filePath).toLowerCase();
    const contentType =
      ext === "" && decodedPathname === "/api/search"
        ? "application/json; charset=utf-8"
        : (MIME_TYPES[ext] ?? "application/octet-stream");
    const headers: Record<string, string> = { "content-type": contentType };
    if (status === 200 && decodedPathname.startsWith("/_next/static/")) {
      headers["cache-control"] = "public, max-age=31536000, immutable";
    }
    return new Response(readFileSync(filePath), { status, headers });
  };

  if (decodedPathname === "/") {
    const rootIndex = join(root, "index.html");
    return isExistingFile(rootIndex) ? buildFileResponse(rootIndex) : null;
  }

  // Copyable /invite/<token> links map to the static /invite page; the client reads the token.
  if (/^\/invite\/[^/]+\/?$/.test(decodedPathname)) {
    for (const candidate of [join(root, "invite.html"), join(root, "invite", "index.html")]) {
      if (isExistingFile(candidate)) return buildFileResponse(candidate);
    }
  }

  const trimmed = decodedPathname.replace(/^\/+|\/+$/g, "");
  const resolved = resolve(root, trimmed);
  if (!isWithinRoot(resolved)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (isExistingFile(resolved)) {
    return buildFileResponse(resolved);
  }

  const dirIndex = join(resolved, "index.html");
  if (isExistingFile(dirIndex)) {
    return buildFileResponse(dirIndex);
  }

  const htmlFile = `${resolved}.html`;
  if (isExistingFile(htmlFile)) {
    return buildFileResponse(htmlFile);
  }

  if (decodedPathname.startsWith("/api/")) {
    return null;
  }

  const isDocsRoute = decodedPathname === "/docs" || decodedPathname.startsWith("/docs/");
  const isMissingAsset =
    decodedPathname.startsWith("/_next/") ||
    (extname(trimmed).length > 0 && extname(trimmed).toLowerCase() !== ".html");

  if (isDocsRoute || isMissingAsset) {
    const notFoundPage = join(root, "404.html");
    if (isDocsRoute && isExistingFile(notFoundPage)) {
      return buildFileResponse(notFoundPage, 404);
    }
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const fallback = join(root, "index.html");
  if (!existsSync(fallback)) return null;
  return buildFileResponse(fallback);
}

export interface TaskListItem {
  task: TaskRecord;
  runsCount: number;
  activeStage?: string;
  /** One entry for each Blueprint stage the task has run. */
  stages: TaskStage[];
  /** Each agent and model that worked on the task, in the order they started. */
  agents: TaskAgent[];
  /** The approval that has been open the longest. */
  openGate?: GateRecord;
  /** Every open approval, oldest first. */
  openGates: GateRecord[];
  scores: ScoreRecord[];
  missingScores: MissingScoreRecord[];
}

function publishOutcome(eventBus: ControlPlaneEventBus, outcome: RunTaskOutcome): void {
  const taskId = outcome.task.id;
  const workspaceMeta = outcome.task.workspaceId ? { workspaceId: outcome.task.workspaceId } : {};
  eventBus.publish({ type: "task_updated", taskId, ...workspaceMeta, payload: outcome.task });
  for (const gate of outcome.openGates) {
    eventBus.publish({ type: "gate_opened", taskId, ...workspaceMeta, payload: gate });
  }
  if (outcome.scores.length + outcome.missingScores.length > 0) {
    eventBus.publish({ type: "scores_updated", taskId, payload: outcome.scores });
  }
}

/** Slack and Teams show the person this text. They'd hide an error status behind one of their own. */
function answerUnknownWorker(err: unknown) {
  if (!(err instanceof UnknownWorkerError)) throw err;
  return { ok: true as const, status: 200, body: { type: "message", text: err.message } };
}

function clampQueryLimit(raw: string | null, defaultLimit: number, maxLimit = 200): number {
  if (raw === null || raw.trim() === "") return defaultLimit;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return defaultLimit;
  return Math.max(1, Math.min(Math.floor(parsed), maxLimit));
}

function validateWorkspaceRepos(
  raw: unknown,
): { ok: true; repos: RunRepoSpec[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Field 'repos' must be an array of repository specifications." };
  }
  const repos: RunRepoSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `Field 'repos[${i}]' must be an object.` };
    }
    const obj = entry as Record<string, unknown>;
    if (obj.codeForge !== undefined) {
      if (
        typeof obj.codeForge !== "string" ||
        !(CODE_HOSTS as readonly string[]).includes(obj.codeForge)
      ) {
        return {
          ok: false,
          error: `Field 'repos[${i}].codeForge' must be one of: ${CODE_HOSTS.join(", ")}.`,
        };
      }
    }
    for (const strKey of ["owner", "name", "cloneUrl", "baseBranch", "commit", "workingBranch"] as const) {
      if (obj[strKey] !== undefined && typeof obj[strKey] !== "string") {
        return { ok: false, error: `Field 'repos[${i}].${strKey}' must be a string.` };
      }
    }
    for (const boolKey of ["autoCreatePr", "prDraft"] as const) {
      if (obj[boolKey] !== undefined && typeof obj[boolKey] !== "boolean") {
        return { ok: false, error: `Field 'repos[${i}].${boolKey}' must be a boolean.` };
      }
    }
    const spec: RunRepoSpec = {
      ...(typeof obj.codeForge === "string"
        ? { codeForge: obj.codeForge as RunRepoSpec["codeForge"] }
        : {}),
      ...(typeof obj.owner === "string" ? { owner: obj.owner } : {}),
      ...(typeof obj.name === "string" ? { name: obj.name } : {}),
      ...(typeof obj.cloneUrl === "string" ? { cloneUrl: obj.cloneUrl } : {}),
      ...(typeof obj.baseBranch === "string" ? { baseBranch: obj.baseBranch } : {}),
      ...(typeof obj.commit === "string" ? { commit: obj.commit } : {}),
      ...(typeof obj.workingBranch === "string" ? { workingBranch: obj.workingBranch } : {}),
      ...(typeof obj.autoCreatePr === "boolean" ? { autoCreatePr: obj.autoCreatePr } : {}),
      ...(typeof obj.prDraft === "boolean" ? { prDraft: obj.prDraft } : {}),
    };
    repos.push(spec);
  }
  return { ok: true, repos };
}

function validateStringArrayField(
  raw: unknown,
  fieldName: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `Field '${fieldName}' must be an array of strings.` };
  }
  const values: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry !== "string" || !entry.trim()) {
      return { ok: false, error: `Field '${fieldName}[${i}]' must be a non-empty string.` };
    }
    values.push(entry.trim());
  }
  return { ok: true, values };
}

function validateProjectTaskPrRefs(
  raw: unknown,
): { ok: true; prRefs: ProjectTaskPrRef[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Field 'prRefs' must be an array of pull request references." };
  }
  const prRefs: ProjectTaskPrRef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) {
        return { ok: false, error: `Field 'prRefs[${i}]' must be a non-empty URL string or object.` };
      }
      prRefs.push({ url: trimmed });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `Field 'prRefs[${i}]' must be an object with 'url'.` };
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.url !== "string" || !obj.url.trim()) {
      return { ok: false, error: `Field 'prRefs[${i}].url' must be a non-empty string.` };
    }
    if (
      obj.number !== undefined &&
      (typeof obj.number !== "number" || !Number.isInteger(obj.number) || obj.number <= 0)
    ) {
      return { ok: false, error: `Field 'prRefs[${i}].number' must be a positive integer.` };
    }
    if (obj.repo !== undefined && typeof obj.repo !== "string") {
      return { ok: false, error: `Field 'prRefs[${i}].repo' must be a string.` };
    }
    if (obj.title !== undefined && typeof obj.title !== "string") {
      return { ok: false, error: `Field 'prRefs[${i}].title' must be a string.` };
    }
    if (
      obj.state !== undefined &&
      (typeof obj.state !== "string" || !PROJECT_TASK_PR_STATES.has(obj.state))
    ) {
      return {
        ok: false,
        error: `Field 'prRefs[${i}].state' must be one of: open, draft, merged, closed.`,
      };
    }
    prRefs.push({
      url: obj.url.trim(),
      ...(typeof obj.number === "number" ? { number: obj.number } : {}),
      ...(typeof obj.repo === "string" ? { repo: obj.repo } : {}),
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      ...(typeof obj.state === "string"
        ? { state: obj.state as ProjectTaskPrRef["state"] }
        : {}),
    });
  }
  return { ok: true, prRefs };
}

function parseExpectedVersionField(
  raw: unknown,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, error: "Field 'expectedVersion' must be a non-negative integer." };
  }
  return { ok: true, value: raw };
}

function parseExpectedVersionQuery(
  raw: string | null,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === null || raw.trim() === "") return { ok: true, value: undefined };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { ok: false, error: "Query parameter 'expectedVersion' must be a non-negative integer." };
  }
  return { ok: true, value: parsed };
}

// ---------------------------------------------------------------------------
// Provider credentials API (/api/v1/providers, /api/v1/onboarding)
//
// Secrets are write-only: `value` is accepted only in a JSON request body, and no response, error
// message or log line ever carries the value, its ciphertext, the key or anything past the last 4
// characters. Rows go through `providerRow`, which copies whitelisted public fields only.
// ---------------------------------------------------------------------------

const PROVIDER_BODY_LIMIT_BYTES = 8192;
const PROVIDER_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/~@-]{0,199}$/;

export interface ProviderRowPayload {
  id: ProviderId;
  label: string;
  kind: "model-provider" | "service" | "sandbox";
  envVar: string;
  source: "stored" | "env" | "none";
  masked: string | null;
  status: "untested" | "ok" | "error" | null;
  lastTestedAt: string | null;
  lastError: string | null;
  addedBy: string | null;
  addedAt: string | null;
  defaultModel: string | null;
  isDefault: boolean;
  unlocks: string[];
  testable: boolean;
  hasModelCatalogue: boolean;
}

function providerRow(store: ProviderCredentialStore, id: ProviderId): ProviderRowPayload {
  const entry = getProvider(id)!;
  const record = store.get(id);
  const source: ProviderRowPayload["source"] = record
    ? "stored"
    : store.sourceOf(id) === "env"
      ? "env"
      : "none";
  return {
    id: entry.id,
    label: entry.label,
    kind: entry.kind,
    envVar: entry.envVar,
    source,
    masked: record ? (record.maskLast4 ? `••••${record.maskLast4}` : "••••") : null,
    status: record ? record.status : null,
    lastTestedAt: record ? record.lastTestedAt : null,
    lastError: record ? record.lastError : null,
    addedBy: record ? record.addedBy : null,
    addedAt: record ? record.addedAt : null,
    defaultModel: store.defaultModelOf(id),
    isDefault: store.defaults()?.provider === id,
    unlocks: [...entry.unlocks],
    testable: entry.testable,
    hasModelCatalogue: entry.hasModelCatalogue,
  };
}

function providerDefaultsPayload(store: ProviderCredentialStore): {
  harness: string;
  provider: ProviderId | null;
  model: string | null;
  modelString: string | null;
} | null {
  const defaults = store.defaults();
  if (!defaults) return null;
  const modelString =
    defaults.harness === "mock" || !defaults.provider || !defaults.model
      ? null
      : modelForHarness(defaults.provider, defaults.model, defaults.harness);
  return {
    harness: defaults.harness,
    provider: defaults.provider,
    model: defaults.model,
    modelString,
  };
}

function providerHarnessOptions(store: ProviderCredentialStore) {
  return HARNESS_OPTIONS.map((harness) => ({
    id: harness.id,
    name: harness.name,
    providers: [...harness.providers],
    available:
      harness.providers.length === 0 ||
      harness.providers.some((provider) => store.sourceOf(provider) !== "none"),
  }));
}

function providerListPayload(store: ProviderCredentialStore) {
  return {
    providers: PROVIDER_IDS.map((id) => providerRow(store, id)),
    defaults: providerDefaultsPayload(store),
    harnesses: providerHarnessOptions(store),
  };
}

function providerHealthPayload(store: ProviderCredentialStore) {
  return { configured: store.configuredCount(), defaults: providerDefaultsPayload(store) };
}

function onboardingPayload(
  store: ProviderCredentialStore,
  authEnabled: boolean,
  principal: AuthenticatedPrincipal | null,
) {
  const canManage = !authEnabled || principal?.role === "admin";
  const hasStoredCredential = PROVIDER_IDS.some((id) => store.sourceOf(id) === "stored");
  const hasEnvCredential = PROVIDER_IDS.some((id) => store.envSecret(id) !== undefined);
  const state = store.onboarding();
  const everConfigured = store.everConfigured;
  const required =
    authEnabled &&
    canManage &&
    !hasStoredCredential &&
    !hasEnvCredential &&
    !everConfigured &&
    state.status !== "done" &&
    state.status !== "skipped";
  const showBanner = canManage && !hasStoredCredential && !hasEnvCredential && !required;
  return {
    authEnabled,
    required,
    showBanner,
    canManage,
    status: state.status,
    step: state.step,
    hasStoredCredential,
    hasEnvCredential,
    configuredProviders: store.configuredCount(),
  };
}

type ProviderBodyRead = { ok: true; body: Record<string, unknown> } | { ok: false; response: Response };

async function readProviderJsonBody(req: Request): Promise<ProviderBodyRead> {
  const declared = req.headers.get("content-length");
  if (declared !== null && declared.trim() !== "" && Number(declared) > PROVIDER_BODY_LIMIT_BYTES) {
    return { ok: false, response: jsonResponse({ error: "Request body is too large." }, 413) };
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return { ok: false, response: jsonResponse({ error: "Invalid JSON body." }, 400) };
  }
  if (Buffer.byteLength(text, "utf8") > PROVIDER_BODY_LIMIT_BYTES) {
    return { ok: false, response: jsonResponse({ error: "Request body is too large." }, 413) };
  }
  let parsed: unknown;
  try {
    parsed = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { ok: false, response: jsonResponse({ error: "Invalid JSON body." }, 400) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: jsonResponse({ error: "Invalid JSON body." }, 400) };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

interface ProviderApiContext {
  store: ProviderCredentialStore;
  principal: AuthenticatedPrincipal | null;
  fetchImpl?: typeof fetch;
  /** Registered harness ids: the six built-ins plus any custom harness from runtime.yaml. */
  harnessIds: readonly string[];
}

function providerActor(principal: AuthenticatedPrincipal | null): string {
  return principal?.user ?? "local";
}

function providerStorageFailure(action: string, provider: string, actor: string, err: unknown): Response {
  const message = err instanceof ProviderCredentialError ? err.message : "The credential store could not be written.";
  console.warn(`[providers] ${action} provider=${provider} actor=${actor} outcome=error`);
  return jsonResponse({ error: `Couldn't save the credential: ${message}` }, 500);
}

/** `/api/v1/providers*` — every route here is behind `requireAdminRole` in the caller. */
async function handleProviderCredentialsApi(
  req: Request,
  url: URL,
  pathname: string,
  ctx: ProviderApiContext,
): Promise<Response> {
  const { store } = ctx;
  const actor = providerActor(ctx.principal);
  const methodNotAllowed = () => jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);

  if (pathname === "/api/v1/providers") {
    if (req.method !== "GET") return methodNotAllowed();
    return jsonResponse(providerListPayload(store));
  }

  const segments = pathname.slice("/api/v1/providers/".length).split("/");
  const [first, ...tail] = segments;

  // Literal routes come before `:id`. Rotate is an action, so POST is the documented verb; PUT is
  // accepted too because the route table lists it and some clients send it.
  if (tail.length === 0 && first === "rotate") {
    if (req.method !== "POST" && req.method !== "PUT") return methodNotAllowed();
    try {
      const result = store.rotate();
      console.info(`[providers] rotate provider=- actor=${actor} outcome=ok rotated=${result.rotated}`);
      return jsonResponse({ ok: true, rotated: result.rotated, activeKid: result.activeKid });
    } catch (err) {
      if (err instanceof ProviderCredentialError) return providerStorageFailure("rotate", "-", actor, err);
      throw err;
    }
  }

  if (tail.length === 0 && first === "defaults") {
    if (req.method === "GET") return jsonResponse({ defaults: providerDefaultsPayload(store) });
    if (req.method !== "PUT") return methodNotAllowed();
    const parsed = await readProviderJsonBody(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const harnessRaw = body.harness;
    try {
      if (harnessRaw === null) {
        store.setDefaults(null);
      } else {
        if (typeof harnessRaw !== "string" || !ctx.harnessIds.includes(harnessRaw)) {
          const shown = typeof harnessRaw === "string" ? harnessRaw : "";
          return jsonResponse({ error: `Unknown harness '${shown}'.` }, 400);
        }
        const harness = harnessRaw;
        const providerRaw = body.provider;
        const modelRaw = body.model;
        if (harness === "mock") {
          if (
            (providerRaw !== undefined && providerRaw !== null) ||
            (modelRaw !== undefined && modelRaw !== null)
          ) {
            return jsonResponse({ error: "The practice agent has no provider or model." }, 400);
          }
          store.setDefaults({ harness, provider: null, model: null });
        } else {
          if (typeof providerRaw !== "string" || !isModelProviderId(providerRaw)) {
            return jsonResponse(
              { error: `Unknown provider '${typeof providerRaw === "string" ? providerRaw : ""}'.` },
              400,
            );
          }
          const provider = providerRaw as ProviderId;
          if (store.sourceOf(provider) === "none") {
            return jsonResponse(
              { error: `'${provider}' has no credential, so ${harness} can't use it.` },
              400,
            );
          }
          const harnessOption = HARNESS_OPTIONS.find((option) => option.id === harness);
          if (harnessOption && !harnessOption.providers.includes(provider)) {
            return jsonResponse({ error: `'${provider}' doesn't unlock ${harness}.` }, 400);
          }
          const model = typeof modelRaw === "string" ? modelRaw.trim() : "";
          if (!model || model.length > 200) {
            return jsonResponse({ error: "Field 'model' is required." }, 400);
          }
          store.setDefaults({ harness, provider, model });
        }
      }
    } catch (err) {
      if (err instanceof ProviderCredentialError) return providerStorageFailure("defaults", "-", actor, err);
      throw err;
    }
    console.info(`[providers] defaults provider=- actor=${actor} outcome=stored`);
    return jsonResponse({ defaults: providerDefaultsPayload(store) });
  }

  if (!first || !isProviderId(first)) {
    return jsonResponse({ error: `Unknown provider '${first ?? ""}'.` }, 404);
  }
  const id: ProviderId = first;
  const entry = getProvider(id)!;

  if (tail.length === 0) {
    if (req.method === "PUT") {
      const parsed = await readProviderJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const value = parsed.body.value;
      if (typeof value !== "string") {
        return jsonResponse({ error: "Field 'value' is required and must be a string." }, 400);
      }
      try {
        store.set(id, value, actor);
      } catch (err) {
        if (err instanceof ProviderCredentialError) {
          if (err.kind === "validation") return jsonResponse({ error: err.message }, 400);
          return providerStorageFailure("set", id, actor, err);
        }
        throw err;
      }
      console.info(`[providers] set provider=${id} actor=${actor} outcome=stored`);
      return jsonResponse({ provider: providerRow(store, id) });
    }

    if (req.method === "PATCH") {
      const parsed = await readProviderJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const rawModel = parsed.body.defaultModel;
      if (rawModel !== null && (typeof rawModel !== "string" || !PROVIDER_MODEL_ID_RE.test(rawModel))) {
        return jsonResponse(
          {
            error:
              "Field 'defaultModel' must be null or a model id (letters, digits, . _ : / ~ @ -, up to 200 characters).",
          },
          400,
        );
      }
      try {
        store.setDefaultModel(id, rawModel);
      } catch (err) {
        if (err instanceof ProviderCredentialError) return providerStorageFailure("setDefaultModel", id, actor, err);
        throw err;
      }
      console.info(`[providers] setDefaultModel provider=${id} actor=${actor} outcome=stored`);
      return jsonResponse({ provider: providerRow(store, id) });
    }

    if (req.method === "DELETE") {
      let removed: boolean;
      try {
        removed = store.remove(id);
      } catch (err) {
        if (err instanceof ProviderCredentialError) return providerStorageFailure("remove", id, actor, err);
        throw err;
      }
      if (!removed) {
        const envSet = store.sourceOf(id) === "env";
        const error = envSet
          ? `No stored credential for '${id}'. ${entry.envVar} is set in the environment.`
          : `No stored credential for '${id}'.`;
        return jsonResponse({ error }, 404);
      }
      console.info(`[providers] remove provider=${id} actor=${actor} outcome=removed`);
      return jsonResponse({ ok: true, provider: providerRow(store, id) });
    }

    return methodNotAllowed();
  }

  if (tail.length === 1 && tail[0] === "test") {
    if (req.method !== "POST") return methodNotAllowed();
    if (!entry.testable) {
      return jsonResponse({ error: `${entry.id} tokens have no test endpoint.` }, 400);
    }
    const storedSecret = store.resolveSecret(id);
    const secret = storedSecret ?? store.envSecret(id);
    if (secret === undefined) {
      return jsonResponse(
        { error: `'${id}' has no stored credential and ${entry.envVar} is not set.` },
        409,
      );
    }
    const persisted = storedSecret !== undefined;
    let result: { ok: boolean; status?: number; error?: string };
    try {
      result = await testProviderConnection(id, secret, {
        ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
      });
    } catch (err) {
      if (err instanceof ProviderCatalogueError) return jsonResponse({ error: err.message }, 400);
      throw err;
    }
    if (persisted) {
      try {
        store.setStatus(id, result.ok ? "ok" : "error", result.ok ? null : (result.error ?? null));
      } catch (err) {
        if (err instanceof ProviderCredentialError) return providerStorageFailure("test", id, actor, err);
        throw err;
      }
    }
    console.info(`[providers] test provider=${id} actor=${actor} outcome=${result.ok ? "ok" : "error"}`);
    if (!result.ok) {
      console.warn(`[providers] test failed provider=${id} status=${result.status ?? "network"}`);
    }
    return jsonResponse({
      ok: result.ok,
      persisted,
      checkedAt: new Date().toISOString(),
      provider: providerRow(store, id),
      ...(result.ok ? {} : { error: result.error ?? "The provider rejected the key." }),
    });
  }

  if (tail.length === 1 && tail[0] === "models") {
    if (req.method !== "GET") return methodNotAllowed();
    if (!entry.hasModelCatalogue) {
      return jsonResponse({ error: `'${entry.id}' has no model catalogue.` }, 400);
    }
    const fetchedAt = new Date().toISOString();
    const builtin = (fallbackReason: string) => ({
      provider: id,
      source: "builtin" as const,
      fetchedAt,
      models: entry.builtinModels.map((model) => ({ ...model })),
      fallbackReason,
    });
    const secret = store.resolveSecret(id) ?? store.envSecret(id);
    if (secret === undefined) {
      return jsonResponse(builtin(`No credential is configured for '${id}'.`));
    }
    const refresh = url.searchParams.get("refresh") === "1";
    try {
      const result = await fetchProviderModels(id, secret, {
        ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
        refresh,
      });
      if (result.ok && result.models) {
        return jsonResponse({ provider: id, source: "live", fetchedAt, models: result.models });
      }
      return jsonResponse(builtin(result.reason ?? "The provider's model list could not be read."));
    } catch (err) {
      if (err instanceof ProviderCatalogueError) return jsonResponse({ error: err.message }, 400);
      return jsonResponse(builtin("The provider's model list could not be read."));
    }
  }

  return jsonResponse({ error: "Not found." }, 404);
}

/** `/api/v1/onboarding` — GET for any signed-in role, PUT for admins only. */
async function handleOnboardingApi(
  req: Request,
  ctx: ProviderApiContext & { authEnabled: boolean },
): Promise<Response> {
  const { store } = ctx;
  if (req.method === "GET") {
    return jsonResponse(onboardingPayload(store, ctx.authEnabled, ctx.principal));
  }
  const adminCheck = requireAdminRole(ctx.authEnabled, ctx.principal);
  if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
  if (req.method !== "PUT") {
    return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
  }
  const parsed = await readProviderJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const status = parsed.body.status;
  if (status !== "in_progress" && status !== "done" && status !== "skipped") {
    return jsonResponse({ error: "Field 'status' must be 'in_progress', 'done' or 'skipped'." }, 400);
  }
  let step: OnboardingStep | null = null;
  if (status === "in_progress") {
    const rawStep = parsed.body.step;
    if (rawStep !== "add-key" && rawStep !== "choose-default") {
      return jsonResponse(
        { error: "Field 'step' must be 'add-key' or 'choose-default' while in progress." },
        400,
      );
    }
    step = rawStep;
  } else if (status === "done") {
    if (parsed.body.step !== "done") {
      return jsonResponse({ error: "Status 'done' requires step 'done'." }, 400);
    }
    step = "done";
  }
  try {
    store.setOnboarding({ status, step }, providerActor(ctx.principal));
  } catch (err) {
    if (err instanceof ProviderCredentialError) {
      return providerStorageFailure("onboarding", "-", providerActor(ctx.principal), err);
    }
    throw err;
  }
  return jsonResponse(onboardingPayload(store, ctx.authEnabled, ctx.principal));
}

export function createControlPlaneHandler(deps: ControlPlaneDeps): (req: Request) => Promise<Response> {
  const eventBus = deps.eventBus ?? new ControlPlaneEventBus();
  let currentFactory = deps.factory;
  let blueprintGraph = buildBlueprintGraph(currentFactory);
  const repoReader = new RepoFactoryReader();
  const repoFactoryEditor = new RepoFactoryEditor();
  const accounts = createAccountsService({
    stateStore: deps.stateStore,
    config: deps.auth,
    ...(deps.publicUrl ? { baseUrl: deps.publicUrl } : {}),
  });
  const authConfig = accounts.config;
  const repoFactories = deps.repoFactories?.withSignIn(authConfig.enabled);
  const coordinatorEnabled = deps.enableCoordinator !== false;
  const apiFeatures: string[] = coordinatorEnabled
    ? [...BASE_API_FEATURES, "manager", "foreman"]
    : [...BASE_API_FEATURES];
  const providerHarnessIds = [
    ...new Set([...HARNESS_OPTIONS.map((harness) => harness.id), ...(deps.runtimeInfo?.harnesses ?? [])]),
  ];
  const workspaceLibrary =
    deps.workspaceLibrary ??
    deps.runEngine?.getWorkspaceLibrary() ??
    (deps.artifactStore
      ? new WorkspaceLibrary({
          stateStore: deps.stateStore,
          artifactStore: deps.artifactStore,
          quotas: deps.workspaceStoreQuotas,
        })
      : null);

  const getWorkspaceRedactors = async (): Promise<SecretRedactor[]> => {
    const secrets: Record<string, string> = {};
    if (deps.secretProvider) {
      const names = new Set<string>(COMMON_WORKSPACE_SECRET_NAMES);
      for (const worker of Object.values(currentFactory.workers)) {
        for (const name of worker.secrets) names.add(name);
      }
      const results = await Promise.allSettled(
        [...names].map((name) =>
          deps.secretProvider!.resolve([name], {
            factoryName: currentFactory.name,
            purpose: "worker",
          }),
        ),
      );
      for (const result of results) {
        if (result.status === "fulfilled") {
          Object.assign(secrets, result.value);
        }
      }
    }
    if (authConfig.sessionSecret) secrets.__SESSION_SECRET__ = authConfig.sessionSecret;
    if (deps.mcpTokenSecret) secrets.__MCP_TOKEN_SECRET__ = deps.mcpTokenSecret;

    const list: SecretRedactor[] = [new SecretRedactor(secrets)];
    if (deps.secretRedactor) list.push(deps.secretRedactor);
    return list;
  };

  const redactWorkspaceText = async (text: string): Promise<string> => {
    const redactors = await getWorkspaceRedactors();
    return redactors.reduce((acc, r) => r.redactString(acc), text);
  };

  const buildEditMeta = (
    factorySource: FactorySource | undefined,
    filesAvailable: boolean,
    principal: AuthenticatedPrincipal | null,
  ): NonNullable<RunFactoryPayload["edit"]> => {
    if (!factorySource) {
      return { canEdit: false, reason: "This run uses the server's factory." };
    }
    if (!filesAvailable) {
      return { canEdit: false, reason: "Factory files aren't available for this run." };
    }
    if (principal?.role === "viewer") {
      return { canEdit: false, reason: "Your account has read-only access." };
    }
    if (!repoFactories) {
      return { canEdit: false, reason: "This server doesn't have repo-factory support enabled." };
    }
    if (repoFactories.offReason) {
      return { canEdit: false, reason: repoFactories.offReason };
    }
    if (!repoFactories.getForge(factorySource.codeForge)) {
      return {
        canEdit: false,
        reason: `Code host "${factorySource.codeForge}" isn't configured on this server.`,
      };
    }
    const state = repoFactoryEditor.getEditState(factorySource);
    return {
      canEdit: true,
      editRevision: state.editRevision,
      openPrs: state.openPrs,
    };
  };

  const handleRunFactoryAction = async (
    target: { snapshot: FactorySnapshotRecord; factorySource?: FactorySource },
    action: "validate" | "pr",
    req: Request,
    principal: AuthenticatedPrincipal | null,
  ): Promise<Response> => {
    const { snapshot, factorySource } = target;
    if (!factorySource) {
      return jsonResponse(
        {
          ok: false,
          code: "not_repo_factory",
          error: "Only runs using a repository's factory can be edited as a pull request.",
        },
        400,
      );
    }
    if (!repoFactories || repoFactories.offReason) {
      return jsonResponse(
        {
          ok: false,
          code: "not_repo_factory",
          error: repoFactories?.offReason ?? "This server doesn't have repo-factory support enabled.",
        },
        400,
      );
    }

    let body: {
      edits?: unknown;
      baseCommit?: unknown;
      baseFiles?: unknown;
      title?: unknown;
      body?: unknown;
      expectedEditRevision?: unknown;
      allowConcurrentPr?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonResponse({ ok: false, code: "invalid_path", error: "Invalid JSON body." }, 400);
    }

    if (!body || typeof body.edits !== "object" || body.edits === null || Array.isArray(body.edits)) {
      return jsonResponse(
        { ok: false, code: "invalid_path", error: "Field 'edits' must be an object mapping file paths to contents." },
        400,
      );
    }
    const edits = body.edits as Record<string, string>;

    let baseFiles: FactorySourceFile[];
    if (Array.isArray(body.baseFiles)) {
      baseFiles = [];
      for (const item of body.baseFiles) {
        if (
          typeof item !== "object" ||
          item === null ||
          typeof (item as { path?: unknown }).path !== "string" ||
          typeof (item as { content?: unknown }).content !== "string"
        ) {
          return jsonResponse(
            { ok: false, code: "invalid_path", error: "Each entry in 'baseFiles' must include string 'path' and 'content'." },
            400,
          );
        }
        const entry = item as { path: string; content: string; category?: FactorySourceFile["category"]; language?: FactorySourceFile["language"] };
        baseFiles.push({
          path: entry.path,
          content: entry.content,
          category: entry.category ?? "manifest",
          language: entry.language ?? (entry.path.endsWith(".md") ? "markdown" : "yaml"),
          sizeBytes: Buffer.byteLength(entry.content, "utf8"),
        });
      }
    } else {
      baseFiles = snapshot.files ?? [];
    }

    if (baseFiles.length === 0) {
      return jsonResponse(
        { ok: false, code: "invalid_path", error: "Factory files aren't available for this run." },
        400,
      );
    }

    const currentRepo = await repoFactories.findCurrentName(factorySource);
    const forge = repoFactories.getForge(currentRepo.codeForge);
    if (!forge) {
      return jsonResponse(
        {
          ok: false,
          code: "not_repo_factory",
          error: `Code host "${currentRepo.codeForge}" isn't configured on this server.`,
        },
        400,
      );
    }
    const limits = repoFactories.getLimits(currentRepo, currentFactory);

    if (action === "validate") {
      const result = await repoFactoryEditor.validate({
        repo: currentRepo,
        limits,
        baseFiles,
        edits,
      });
      return jsonResponse(result, 200);
    }

    const rawBaseCommit =
      typeof body.baseCommit === "string" && body.baseCommit.trim()
        ? body.baseCommit.trim()
        : factorySource.commit;
    if (!/^[0-9a-f]{40}$/.test(rawBaseCommit)) {
      return jsonResponse(
        { ok: false, code: "invalid_path", error: "Field 'baseCommit' must be a 40-character git commit SHA." },
        400,
      );
    }

    const result = await repoFactoryEditor.proposePullRequest({
      forge,
      repo: currentRepo,
      limits,
      defaultBranchHint: factorySource.branch,
      pinnedCommit: factorySource.commit,
      baseCommit: rawBaseCommit,
      baseFiles,
      edits,
      ...(typeof body.title === "string" && body.title.trim() ? { title: body.title.trim() } : {}),
      ...(typeof body.body === "string" && body.body.trim() ? { body: body.body.trim() } : {}),
      ...(principal?.user ? { author: principal.user } : {}),
      ...(typeof body.expectedEditRevision === "string"
        ? { expectedEditRevision: body.expectedEditRevision }
        : {}),
      ...(body.allowConcurrentPr === true ? { allowConcurrentPr: true } : {}),
    });
    return jsonResponse(result, result.status);
  };

  const resolveExecutionFactory = async (
    repo: RunRepoSpec | undefined,
    requested: FactoryChoice | undefined,
    workspace: WorkspaceRecord | undefined,
  ): Promise<{ chosen: ChosenFactory; resolution: FactoryResolution }> => {
    if (requested !== undefined && requested !== "repo" && requested !== "server") {
      throw new Error("'factory' must be 'repo' or 'server'.");
    }
    // Before the choice, which fills in the branch that a commit needs.
    assertRepoStart(repo);
    const workspaceChoice =
      workspace && workspace.kind !== "personal" ? workspace.factoryChoice : "auto";
    const effectiveChoice: FactoryChoice | undefined =
      requested ?? (workspaceChoice === "auto" ? undefined : workspaceChoice);
    let chosen: ChosenFactory;
    if (repoFactories) {
      chosen = await repoFactories.choose(repo, effectiveChoice, currentFactory);
    } else {
      if (effectiveChoice === "repo") {
        throw new RepoFactoryRefusedError("This server can't run factories from repos.");
      }
      chosen = repo ? { repo } : {};
    }
    const workspaceChoiceField =
      workspace && workspace.kind !== "personal" ? workspace.factoryChoice : undefined;
    if (chosen.factory) {
      const source = chosen.factorySource;
      const label = source ? `${source.owner}/${source.name}` : "the selected repository";
      return {
        chosen,
        resolution: {
          source: "repo",
          reason: source
            ? `Using the repository factory from ${label} on ${source.branch} at ${source.commit.slice(0, 7)}.`
            : `Using the repository factory from ${label}.`,
          factoryName: chosen.factory.name,
          ...(workspace ? { workspaceId: workspace.id } : {}),
          ...(workspaceChoiceField ? { workspaceChoice: workspaceChoiceField } : {}),
          ...(source
            ? {
                repository: {
                  codeForge: source.codeForge,
                  owner: source.owner,
                  name: source.name,
                  branch: source.branch,
                  commit: source.commit,
                },
              }
            : {}),
        },
      };
    }
    const serverResolved = await resolveWorkspaceServerFactory({
      stateStore: deps.stateStore,
      instanceFactory: currentFactory,
      ...(workspace ? { workspace } : {}),
    });
    const reasonPrefix =
      requested === "server"
        ? "Explicit server factory selection; "
        : workspaceChoiceField === "server"
          ? "Workspace factory choice is 'server'; "
          : workspace && workspace.kind === "personal" && repo
            ? "No repository factory applies; "
            : workspaceChoiceField === "repo"
              ? "Workspace factory choice is 'repo' but no repository factory was selected; "
              : undefined;
    const resolution = buildFactoryResolution(serverResolved, {
      ...(workspace ? { workspaceId: workspace.id } : {}),
      ...(workspaceChoiceField ? { workspaceChoice: workspaceChoiceField } : {}),
      ...(reasonPrefix ? { reasonPrefix } : {}),
    });
    const serverChosen: ChosenFactory = {
      ...chosen,
      ...(serverResolved.factory ? { factory: serverResolved.factory } : {}),
      ...(serverResolved.factoryFiles ? { factoryFiles: serverResolved.factoryFiles } : {}),
    };
    return { chosen: serverChosen, resolution };
  };

  const codeForges = CODE_HOSTS.flatMap(
    (host) => deps.codeForges?.[host] ?? deps.runEngine?.getCodeForge(host) ?? [],
  );

  /** Keeps the work on one repo. A renamed repo is also found by its old name, which clones still have. */
  const keepWithRepo = async <T>(
    wanted: string,
    items: T[],
    getRepo: (item: T) => RunRepoSpec | undefined,
  ): Promise<T[]> => {
    const getCloneUrl = ({ codeForge = "github", owner, name }: RunRepoSpec) =>
      owner && name ? codeForges.find(({ forge }) => forge === codeForge)?.getCloneUrl(owner, name) : undefined;
    const named = /^([^/:\s]+)\/([^/:\s]+)$/.exec(wanted);
    const found = findRepo(wanted, codeForges);
    // A name can be on any host, but only the ones with work are worth asking.
    const asked = named
      ? codeForges
          .filter(({ forge }) => items.some((item) => (getRepo(item)?.codeForge ?? "github") === forge))
          .map(({ forge }) => ({ codeForge: forge, owner: named[1]!, name: named[2]! }))
      : found
        ? [found]
        : [];
    const renamed = await Promise.all(
      asked.map(async (repo) => {
        const current = await repoFactories?.findCurrentName(repo);
        return current && getRepoKey(current) !== getRepoKey(repo) ? getCloneUrl(current) : undefined;
      }),
    );
    const filters = [wanted, ...renamed.filter((address) => address !== undefined)].map((address) =>
      createRepoFilter(address, getCloneUrl),
    );
    return items.filter((item) => filters.some((isWanted) => isWanted(getRepo(item))));
  };

  /** By saved version, which never changes. Without the prompts, because a list can have many. */
  const savedGraphs = new Map<string, BlueprintGraphPayload>();
  const getSavedGraph = async (snapshotId: string): Promise<BlueprintGraphPayload | null> => {
    const known = savedGraphs.get(snapshotId);
    if (known) return known;
    const snapshot = await deps.stateStore.getSnapshot(snapshotId);
    if (!snapshot) return null;
    const graph = buildBlueprintGraph(snapshot.compiledIr);
    const compact = {
      ...graph,
      nodes: graph.nodes.map(({ prompt: _prompt, inputs: _inputs, outputs: _outputs, ...node }) => node),
    };
    if (savedGraphs.size >= 200) savedGraphs.delete(savedGraphs.keys().next().value!);
    savedGraphs.set(snapshotId, compact);
    return compact;
  };

  const broadcastOutcome = (outcome: RunTaskOutcome) => publishOutcome(eventBus, outcome);

  const executeTaskAndBroadcast = async (taskId: string) => {
    const outcome = await deps.orchestrator.runUntilBlocked(taskId);
    broadcastOutcome(outcome);
    return outcome;
  };

  const executeTaskInBackground = (taskId: string) => {
    void executeTaskAndBroadcast(taskId).catch((err) => {
      eventBus.publish({
        type: "event",
        taskId,
        payload: {
          kind: "error",
          code: "ORCHESTRATOR_ERROR",
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        } satisfies NormalizedEvent,
      });
    });
  };

  const dispatcher = new AutomationDispatcher({
    getFactory: () => currentFactory,
    orchestrator: deps.orchestrator,
    runEngine: deps.runEngine,
    runSync: true,
    onTaskUpdated: broadcastOutcome,
    onRunUpdated: (run) => {
      eventBus.publish({ type: "run_updated", runId: run.id, payload: run });
    },
  });

  const toIncomingRequest = async (req: Request, pathname: string): Promise<IncomingHttpRequest> => {
    const headers: Record<string, string | undefined> = {};
    req.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const rawBody = new Uint8Array(await req.arrayBuffer());
    return { method: req.method, path: pathname, headers, rawBody };
  };

  const githubCommentRoles = parseGitHubCommentRoles(
    deps.githubCommentRoles ?? process.env.DEEPFACTORY_GITHUB_COMMENT_ROLES,
  );

  const mcpTokenSecret =
    deps.mcpTokenSecret ??
    deps.runEngine?.getMultiAgentMcpConfig()?.tokenSecret ??
    process.env.DEEPFACTORY_MCP_SECRET ??
    randomBytes(32).toString("hex");

  const multiAgentMcp = deps.runEngine
    ? new MultiAgentMcpServer({
        stateStore: deps.stateStore,
        runEngine: deps.runEngine,
        orchestrator: deps.orchestrator,
        workspaceLibrary: workspaceLibrary ?? undefined,
        getFactory: () => currentFactory,
        secretRedactor: deps.secretRedactor,
        maxActiveChildrenPerWorkspace: deps.maxActiveChildrenPerWorkspace,
        maxDailySpendUsd: deps.maxDailySpendUsd,
        onTaskStarted: executeTaskInBackground,
        onProjectTaskUpdated: (task, action) => {
          eventBus.publish({
            type: "project_task_updated",
            workspaceId: task.workspaceId,
            payload: buildProjectTaskUpdatedPayload(task, action),
          });
        },
        onProjectDocumentUpdated: (doc, action) => {
          eventBus.publish({
            type: "project_document_updated",
            workspaceId: doc.workspaceId,
            payload: buildProjectDocumentUpdatedPayload(doc, action),
          });
        },
        onUserQuestionOpened: (question) => {
          eventBus.publish({
            type: "question_opened",
            ...(question.taskId ? { taskId: question.taskId } : {}),
            ...(question.runId ? { runId: question.runId } : {}),
            ...(question.workspaceId ? { workspaceId: question.workspaceId } : {}),
            payload: question,
          });
        },
        tokenSecret: mcpTokenSecret,
      })
    : null;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const { pathname } = url;

    // === In-Sandbox Multi-Agent MCP Bridge (authenticated via HMAC run-scoped Bearer token) ===
    if (pathname === MULTI_AGENT_MCP_PATH) {
      if (!multiAgentMcp) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured for Multi-Agent MCP." },
          501,
        );
      }
      return multiAgentMcp.handleHttpRequest(req);
    }

    // === External Webhook Ingress (authenticated via HMAC signature / secret token) ===
    if (pathname === "/webhooks/github" && req.method === "POST") {
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      const incoming = await toIncomingRequest(req, pathname);
      const verified = await verifyAndNormalizeGitHubWebhook({
        factoryName: currentFactory.name,
        req: incoming,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
      });
      if (!verified.ok) {
        return jsonResponse({ error: verified.error }, verified.status);
      }
      if (verified.duplicate) {
        return jsonResponse({
          accepted: true,
          duplicate: true,
          deliveryId: verified.event.deliveryId,
          event: verified.event.event,
          dispatched: [],
        });
      }
      const ignored = explainIgnoredComment(verified.event.payload, githubCommentRoles);
      if (ignored) {
        return jsonResponse({
          accepted: true,
          duplicate: false,
          deliveryId: verified.event.deliveryId,
          event: verified.event.event,
          ignored,
          dispatched: [],
        });
      }
      const prCommand = deps.runEngine ? parseAgentMentionCommand(verified.event) : null;
      const prTrigger =
        prCommand && deps.runEngine
          ? await handleGitHubPrCommentTrigger({
              command: prCommand,
              stateStore: deps.stateStore,
              runEngine: deps.runEngine,
              codeForge: deps.codeForges?.github ?? deps.runEngine.getCodeForge("github"),
              sync: url.searchParams.get("sync") === "true",
            })
          : null;

      const dispatched = await dispatcher.dispatch(verified.event);
      return jsonResponse({
        accepted: true,
        duplicate: false,
        deliveryId: verified.event.deliveryId,
        event: verified.event.event,
        ...(prTrigger
          ? {
              ok: true,
              action: prTrigger.action,
              runId: prTrigger.runId,
              externalRef: prTrigger.externalRef,
              replyPosted: prTrigger.replyPosted,
              ...(prTrigger.replyUrl ? { replyUrl: prTrigger.replyUrl } : {}),
            }
          : {}),
        dispatched: dispatched.map((d) => ({
          automation: d.automationName,
          ...(d.mode ? { mode: d.mode } : {}),
          ...(d.task ? { taskId: d.task.id, status: d.task.status } : {}),
          ...(d.run ? { runId: d.run.id, status: d.run.status } : {}),
        })),
      });
    }

    if (pathname === "/webhooks/slack" && req.method === "POST") {
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      const incoming = await toIncomingRequest(req, pathname);
      const result = await verifyAndHandleSlackWebhook({
        factoryName: currentFactory.name,
        req: incoming,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
        runEngine: deps.runEngine,
        sync: url.searchParams.get("sync") === "true",
      }).catch(answerUnknownWorker);
      if (!result.ok) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse(result.body, result.status);
    }

    if (pathname === "/webhooks/teams" && req.method === "POST") {
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const incoming = await toIncomingRequest(req, pathname);
      const result = await verifyAndHandleTeamsWebhook({
        factoryName: currentFactory.name,
        req: incoming,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
        runEngine: deps.runEngine,
        sync: url.searchParams.get("sync") === "true",
      }).catch(answerUnknownWorker);
      if (!result.ok) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse(result.body, result.status);
    }

    const customWebhookMatch = pathname.match(/^\/webhooks\/([^/]+)$/);
    if (customWebhookMatch && req.method === "POST") {
      const webhookName = decodeURIComponent(customWebhookMatch[1]!);
      const webhook = currentFactory.webhooks[webhookName];
      if (!webhook) {
        return jsonResponse({ error: `Unknown webhook '${webhookName}'.` }, 404);
      }
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      const incoming = await toIncomingRequest(req, pathname);
      const verified = await verifyCustomWebhook({
        factoryName: currentFactory.name,
        webhook,
        req: incoming,
        queryParams: url.searchParams,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
      });
      if (!verified.ok) {
        return jsonResponse({ error: verified.error }, verified.status);
      }
      if (verified.duplicate) {
        return jsonResponse({
          accepted: true,
          duplicate: true,
          deliveryId: verified.event.deliveryId,
          event: verified.event.event,
          dispatched: [],
        });
      }
      const dispatched = await dispatcher.dispatch(verified.event);
      return jsonResponse({
        accepted: true,
        duplicate: false,
        deliveryId: verified.event.deliveryId,
        event: verified.event.event,
        dispatched: dispatched.map((d) => ({
          automation: d.automationName,
          ...(d.mode ? { mode: d.mode } : {}),
          ...(d.task ? { taskId: d.task.id, status: d.task.status } : {}),
          ...(d.run ? { runId: d.run.id, status: d.run.status } : {}),
        })),
      });
    }

    // Sandboxes that can't use the Docker egress proxy (ComputeSDK, Azure ACA) call the model
    // gateway through the server's public URL. The gateway checks each run's own token, so this
    // comes before the Control Plane's own API authentication.
    if (pathname.startsWith(`${MODEL_GATEWAY_PATH}/`)) {
      if (!deps.runEngine) {
        return jsonResponse({ error: "CloudAgentRunEngine is not configured on this server." }, 501);
      }
      return deps.runEngine.handleModelGatewayRequest(req);
    }

    if (isCrossSiteWrite(req)) {
      return jsonResponse(
        { error: "Cross-site state-changing request rejected (Sec-Fetch-Site policy)." },
        403,
      );
    }

    // === API Routes ===
    if (pathname === "/api/health" && req.method === "GET") {
      try {
        await deps.stateStore.listTasks(1);
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            error: `StateStore health check failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
          503,
        );
      }

      return jsonResponse({
        ok: true,
        factoryName: currentFactory.name,
        schemaVersion: currentFactory.schemaVersion,
        authEnabled: authConfig.enabled,
        counts: {
          workers: Object.keys(currentFactory.workers).length,
          runners: Object.keys(currentFactory.runners).length,
          stages: currentFactory.blueprint
            ? Object.keys(currentFactory.blueprint.stageIndex).length
            : 0,
          scorers: Object.keys(currentFactory.scorers).length,
        },
        ...(deps.runtimeInfo
          ? {
              runtime: {
                ...deps.runtimeInfo,
                // Whether a run uses the factory in its repo, if that has one.
                repoFactories: repoFactories !== undefined && !repoFactories.offReason,
                ...(repoFactories?.offReason ? { repoFactoriesOffReason: repoFactories.offReason } : {}),
              },
            }
          : {}),
        ...(deps.providerCredentials ? { providers: providerHealthPayload(deps.providerCredentials) } : {}),
      });
    }

    // === Auth Endpoints ===
    if (pathname === "/api/auth/me" && req.method === "GET") {
      if (!authConfig.enabled) {
        return jsonResponse({
          authenticated: false,
          user: null,
          role: null,
          authEnabled: false,
          ...(deps.signInNotSetUp ? { signInNotSetUp: true } : {}),
        });
      }
      const current = await accounts.resolvePrincipal(req);
      const bootstrapRequired = await accounts.bootstrapRequired();
      return jsonResponse({
        authenticated: Boolean(current),
        user: current?.email ?? null,
        userId: current?.userId ?? null,
        name: current?.name ?? null,
        email: current?.email ?? null,
        role: current?.role ?? null,
        isAdmin: current ? principalIsInstanceAdmin(current) : false,
        method: current?.method ?? null,
        organizations: current?.orgMemberships ?? [],
        teams: current?.teamMemberships ?? [],
        workspaces: current?.workspaceMemberships ?? [],
        authEnabled: true,
        bootstrapRequired,
        providers: accounts.providers(),
        ...(deps.signInNotSetUp ? { signInNotSetUp: true } : {}),
      });
    }

    // Validates an invite link and remembers it in a short-lived cookie for the OAuth/email signup.
    if (pathname === "/api/auth/invite" || pathname === "/api/auth/invite/claim") {
      let token = url.searchParams.get("token") ?? "";
      if (req.method === "POST") {
        try {
          const body = (await req.json()) as { token?: string };
          token = body.token ?? token;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
      } else if (req.method !== "GET") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      const inspection = await accounts.inspectInvitation(token);
      if (!inspection.valid) return jsonResponse(inspection, 404);
      const secure =
        authConfig.secureCookie ??
        (url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https");
      return new Response(JSON.stringify(inspection), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": buildSetCookieHeader(INVITE_COOKIE_NAME, token, {
            maxAgeSec: 60 * 60,
            secure,
          }),
        },
      });
    }

    // Better Auth routes (/api/auth/sign-in/*, /api/auth/sign-up/*, /api/auth/callback/*,
    // /api/auth/get-session, /api/auth/sign-out, /api/auth/change-password, ...).
    if (pathname.startsWith("/api/auth/")) {
      return accounts.handleAuthRequest(req);
    }

    // Static Fumadocs search index (public documentation asset under /api/search)
    if (pathname === "/api/search" && req.method === "GET" && deps.staticDir) {
      const staticSearchRes = serveStaticFile(deps.staticDir, pathname);
      if (staticSearchRes) {
        return staticSearchRes;
      }
    }

    // === Control Plane Authentication & RBAC Middleware for /api/* & /api/v1/* ===
    let principal: AuthenticatedPrincipal | null = null;
    if (pathname.startsWith("/api/") && authConfig.enabled) {
      principal = await accounts.resolvePrincipal(req);
      const authResult = checkAuthenticatedRequest(req, true, principal);
      if (!authResult.ok) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
    }
    /** With sign-in on, the name always comes from the signed-in account, so nobody can write as someone else. */
    const getAuthor = (claimed: string | undefined) => principal?.user ?? (claimed?.trim() || undefined);

    // === Central tenancy / content authorization ===
    const tenancyService = accounts.tenancy;
    const isAuthEnforced = authConfig.enabled;
    const isInstanceAdmin = principalIsInstanceAdmin(principal);
    const principalUserId = principal?.userId;

    const requirePrincipalId = (): string | null => {
      if (!isAuthEnforced) return principalUserId ?? "local";
      return principalUserId ?? null;
    };

    const getOrgRole = async (organizationId: string): Promise<OrganizationRole | null> => {
      if (!principalUserId) return null;
      const member = await deps.stateStore.tenancy?.getOrganizationMember(organizationId, principalUserId);
      return member?.role ?? null;
    };
    const getTeamRole = async (teamId: string) => {
      if (!principalUserId) return null;
      return (await deps.stateStore.tenancy?.getTeamMember(teamId, principalUserId))?.role ?? null;
    };
    const enrichMembers = async <T extends { userId: string }>(
      members: T[],
    ): Promise<Array<T & { name?: string; email?: string }>> => {
      const users = (await deps.stateStore.auth?.listUsers()) ?? [];
      const byId = new Map(users.map((user) => [user.id, user]));
      return members.map((member) => {
        const user = byId.get(member.userId);
        return user ? { ...member, name: user.name, email: user.email } : member;
      });
    };
    const publicWorkspace = (workspace: WorkspaceRecord): WorkspaceRecord => {
      const { sessionSummary: _privateSummary, ...rest } = workspace;
      return rest;
    };
    /** Context key for the current caller: their user id, or "local" when sign-in is off. */
    const privateContextUserId = (): string =>
      isAuthEnforced ? (principalUserId ?? "anonymous") : "local";
    const canManageOrg = async (organizationId: string) =>
      isInstanceAdmin || organizationRoleCanManage(await getOrgRole(organizationId));
    const canOwnOrg = async (organizationId: string) =>
      isInstanceAdmin || organizationRoleCanOwn(await getOrgRole(organizationId));
    const canManageTeam = async (teamId: string, organizationId?: string) => {
      if (isInstanceAdmin) return true;
      if (teamRoleCanManage(await getTeamRole(teamId))) return true;
      if (organizationId) return organizationRoleCanManage(await getOrgRole(organizationId));
      return false;
    };

    const organizationFactoryPayload = async (orgId: string) => {
      const orgSettings = await deps.stateStore.tenancy!.getOrganizationFactorySettings(orgId);
      const resolved = await resolveServerFactoryChain({
        stateStore: deps.stateStore,
        instanceFactory: currentFactory,
        organizationId: orgId,
      });
      return {
        organizationId: orgId,
        allowTeamFactoryOverride: orgSettings.allowTeamFactoryOverride,
        defaultFactory: orgSettings.defaultFactory,
        effectiveFactory: buildFactoryResolution(resolved),
      };
    };

    const teamFactoryPayload = async (team: {
      id: string;
      name: string;
      organizationId: string;
    }) => {
      const orgSettings = await deps.stateStore.tenancy!.getOrganizationFactorySettings(
        team.organizationId,
      );
      const override = await deps.stateStore.tenancy!.getTeamFactoryOverride(team.id);
      const resolved = await resolveServerFactoryChain({
        stateStore: deps.stateStore,
        instanceFactory: currentFactory,
        organizationId: team.organizationId,
        teamId: team.id,
      });
      const overrideIgnored = Boolean(
        override?.factory && !orgSettings.allowTeamFactoryOverride,
      );
      return {
        teamId: team.id,
        teamName: team.name,
        organizationId: team.organizationId,
        allowTeamFactoryOverride: orgSettings.allowTeamFactoryOverride,
        factoryOverride: override?.factory ?? null,
        overrideIgnored,
        effectiveFactory: buildFactoryResolution(resolved),
      };
    };

    const authorizeWorkspace = async (
      workspaceId: string,
      level: "read" | "write" | "manage",
    ): Promise<{ ok: true; workspace: WorkspaceRecord; role: WorkspaceRole } | { ok: false; response: Response }> => {
      const workspace = await deps.stateStore.getWorkspace(workspaceId);
      if (!workspace) {
        return { ok: false, response: jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404) };
      }
      if (!isAuthEnforced) {
        return { ok: true, workspace, role: "owner" };
      }
      if (!principalUserId) {
        return { ok: false, response: jsonResponse({ error: "Authentication required." }, 401) };
      }
      const role = await tenancyService.workspaceRole(principalUserId, workspace);
      if (!role) {
        return {
          ok: false,
          response: jsonResponse(
            {
              error:
                workspace.kind === "personal"
                  ? "Personal spaces are visible only to their owner."
                  : "You are not a member of this workspace.",
            },
            403,
          ),
        };
      }
      if (level === "write" && !workspaceRoleCanWrite(role)) {
        return { ok: false, response: jsonResponse({ error: "Your workspace role is read-only." }, 403) };
      }
      if (level === "manage" && !workspaceRoleCanManage(role)) {
        return { ok: false, response: jsonResponse({ error: "Only the workspace owner can manage this workspace." }, 403) };
      }
      return { ok: true, workspace, role };
    };

    const authorizeRun = async (
      runId: string,
      write: boolean,
    ): Promise<{ ok: true; run: NonNullable<Awaited<ReturnType<typeof deps.stateStore.getRun>>> } | { ok: false; response: Response }> => {
      const run = await deps.stateStore.getRun(runId);
      if (!run) return { ok: false, response: jsonResponse({ error: `Run '${runId}' not found.` }, 404) };
      if (!isAuthEnforced) return { ok: true, run };
      if (!principalUserId) return { ok: false, response: jsonResponse({ error: "Authentication required." }, 401) };
      const allowed = write
        ? await tenancyService.canWriteRun(principalUserId, run)
        : await tenancyService.canReadRun(principalUserId, run);
      if (!allowed) {
        return {
          ok: false,
          response: jsonResponse(
            { error: write ? "You don't have write access to this run." : "You don't have access to this run." },
            403,
          ),
        };
      }
      return { ok: true, run };
    };

    const authorizeTask = async (
      taskId: string,
      write: boolean,
    ): Promise<{ ok: true; task: NonNullable<Awaited<ReturnType<typeof deps.stateStore.getTask>>> } | { ok: false; response: Response }> => {
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return { ok: false, response: jsonResponse({ error: `Task '${taskId}' not found.` }, 404) };
      if (!isAuthEnforced) return { ok: true, task };
      if (!principalUserId) return { ok: false, response: jsonResponse({ error: "Authentication required." }, 401) };
      const allowed = write
        ? await tenancyService.canWriteTask(principalUserId, task)
        : await tenancyService.canReadTask(principalUserId, task);
      if (!allowed) {
        return {
          ok: false,
          response: jsonResponse(
            { error: write ? "You don't have write access to this task." : "You don't have access to this task." },
            403,
          ),
        };
      }
      return { ok: true, task };
    };

    const canReadRunRecord = async (run: { workspaceId?: string; ownerUserId?: string }) => {
      if (!isAuthEnforced) return true;
      if (!principalUserId) return false;
      return tenancyService.canReadRun(principalUserId, run);
    };
    const canReadTaskRecord = async (task: { workspaceId?: string; ownerUserId?: string }) => {
      if (!isAuthEnforced) return true;
      if (!principalUserId) return false;
      return tenancyService.canReadTask(principalUserId, task);
    };
    const canManageInvitationScope = async (invite: {
      scope?: InvitationScope;
      organizationId?: string;
      teamId?: string;
      workspaceId?: string;
    }) => {
      if (!isAuthEnforced) return true;
      if (!principalUserId) return false;
      if (isInstanceAdmin) return true;
      const scope = invite.scope ?? "instance";
      if (scope === "instance") return false;
      if (scope === "organization") {
        return invite.organizationId ? organizationRoleCanManage(await getOrgRole(invite.organizationId)) : false;
      }
      if (scope === "team") {
        if (!invite.teamId) return false;
        const team = await deps.stateStore.tenancy?.getTeam(invite.teamId);
        return canManageTeam(invite.teamId, team?.organizationId);
      }
      if (scope === "workspace") {
        if (!invite.workspaceId) return false;
        const workspace = await deps.stateStore.getWorkspace(invite.workspaceId);
        if (!workspace || workspace.kind === "personal") return false;
        return workspaceRoleCanManage(await tenancyService.workspaceRole(principalUserId, workspace));
      }
      return false;
    };

    // === Account, personal API keys, sessions ===
    if (pathname === "/api/v1/account" && req.method === "GET") {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      const user = accounts ? await deps.stateStore.auth?.getUser(principal.userId) : null;
      return jsonResponse({
        user: user
          ? {
              id: user.id,
              name: user.name,
              email: user.email,
              role: user.role,
              disabled: user.disabled,
              emailVerified: user.emailVerified,
              createdAt: user.createdAt,
              updatedAt: user.updatedAt,
            }
          : {
              id: principal.userId,
              name: principal.name,
              email: principal.email,
              role: principal.role === "admin" ? "admin" : "member",
            },
        organizations: principal.orgMemberships ?? [],
        teams: principal.teamMemberships ?? [],
        workspaces: principal.workspaceMemberships ?? [],
        providers: accounts.providers(),
      });
    }

    if (pathname === "/api/v1/account/api-keys") {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      if (req.method === "GET") {
        return jsonResponse({ apiKeys: await accounts.listPersonalApiKeys(principal.userId) });
      }
      if (req.method === "POST") {
        let body: { name?: string } = {};
        try {
          const text = await req.text();
          if (text.trim()) body = JSON.parse(text) as { name?: string };
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        try {
          const created = await accounts.createPersonalApiKey(principal.userId, body.name ?? "");
          return jsonResponse({
            apiKey: { ...created, lastUsedAt: undefined },
            key: created.key,
            token: created.key,
            apiKeyRecord: {
              id: created.id,
              name: created.name,
              keyPrefix: created.keyPrefix,
              createdAt: created.createdAt,
            },
          }, 201);
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const accountApiKeyMatch = pathname.match(/^\/api\/v1\/account\/api-keys\/([^/]+)(?:\/revoke)?$/);
    if (accountApiKeyMatch && (req.method === "DELETE" || req.method === "POST")) {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      const id = decodeURIComponent(accountApiKeyMatch[1]!);
      const revoked = await accounts.revokePersonalApiKey(principal.userId, id);
      if (!revoked) return jsonResponse({ error: "API key not found." }, 404);
      return jsonResponse({ ok: true });
    }

    if (pathname === "/api/v1/account/sessions" && req.method === "GET") {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      return jsonResponse({ sessions: await accounts.listSessions(req) });
    }
    const accountSessionMatch = pathname.match(/^\/api\/v1\/account\/sessions\/([^/]+)(?:\/revoke)?$/);
    if (accountSessionMatch && (req.method === "DELETE" || req.method === "POST")) {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      const id = decodeURIComponent(accountSessionMatch[1]!);
      const revoked = await accounts.revokeSession(req, id);
      if (!revoked) return jsonResponse({ error: "Session not found." }, 404);
      return jsonResponse({ ok: true });
    }

    // === Instance admin: users and invitations ===
    if (pathname === "/api/v1/users") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      if (req.method === "GET") {
        return jsonResponse({ users: await accounts.listUsers() });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const userIdMatch = pathname.match(/^\/api\/v1\/users\/([^/]+)$/);
    if (userIdMatch) {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      const id = decodeURIComponent(userIdMatch[1]!);
      if (req.method === "PATCH" || req.method === "PUT") {
        let body: { role?: string; disabled?: boolean; name?: string } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const patch: { role?: "admin" | "member"; disabled?: boolean; name?: string } = {};
        if (body.role !== undefined) {
          if (body.role !== "admin" && body.role !== "member") {
            return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
          }
          patch.role = body.role;
        }
        if (body.disabled !== undefined) patch.disabled = Boolean(body.disabled);
        if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
        try {
          const user = await accounts.updateUser(id, patch, principal?.userId);
          return jsonResponse({ user });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: msg }, msg === "User not found." ? 404 : 400);
        }
      }
      if (req.method === "DELETE") {
        try {
          await accounts.deleteUser(id, principal?.userId);
          return jsonResponse({ ok: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: msg }, msg === "User not found." ? 404 : 400);
        }
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    if (pathname === "/api/v1/invitations/accept" && req.method === "POST") {
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      let body: { token?: unknown } = {};
      try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
      const token = typeof body.token === "string" ? body.token.trim() : readCookieToken(req);
      if (!token) return jsonResponse({ error: "Field 'token' is required." }, 400);
      const invite = await deps.stateStore.auth?.getInvitationByTokenHash(sha256HexForInvite(token));
      if (!invite) return jsonResponse({ error: "Invitation not found." }, 404);
      if (invite.acceptedAt) return jsonResponse({ error: "This invitation has already been used." }, 409);
      if (invite.revokedAt) return jsonResponse({ error: "This invitation was revoked." }, 409);
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
        return jsonResponse({ error: "This invitation has expired." }, 410);
      }
      if (invite.email.toLowerCase() !== principal.email.toLowerCase()) {
        return jsonResponse({ error: "This invitation is for a different email address." }, 403);
      }
      if (invite.scope === "workspace" && invite.workspaceId) {
        const workspace = await deps.stateStore.getWorkspace(invite.workspaceId);
        if (!workspace) return jsonResponse({ error: "Workspace not found." }, 404);
        if (workspace.kind === "personal") return jsonResponse({ error: "Personal spaces cannot have invitations." }, 400);
      }
      const accepted = await deps.stateStore.auth?.acceptInvitation(invite.id, principal.userId, new Date().toISOString());
      if (!accepted) return jsonResponse({ error: "This invitation has already been used." }, 409);
      await tenancyService.applyInvitation(invite, principal.userId);
      return jsonResponse({ ok: true, invitation: { id: invite.id, scope: invite.scope ?? "instance", role: invite.role } });
    }

    if (pathname === "/api/v1/invitations") {
      if (req.method === "GET") {
        if (isAuthEnforced && !isInstanceAdmin) {
          if (!principalUserId) return jsonResponse({ error: "Authentication required." }, 401);
          const memberships = await tenancyService.getMemberships(principalUserId);
          let ownsSharedWorkspace = false;
          for (const m of memberships.workspaces) {
            if (m.role !== "owner") continue;
            const workspace = await deps.stateStore.getWorkspace(m.workspaceId);
            if (workspace && workspace.kind !== "personal") {
              ownsSharedWorkspace = true;
              break;
            }
          }
          const canManageSome = memberships.organizations.some((m) => m.role === "owner" || m.role === "admin") ||
            memberships.teams.some((m) => m.role === "admin") ||
            ownsSharedWorkspace;
          if (!canManageSome) {
            return jsonResponse({ error: "Forbidden: admin access required." }, 403);
          }
        }
        const all = await accounts.listInvitations();
        const visible: typeof all = [];
        for (const invite of all) {
          if (await canManageInvitationScope(invite)) visible.push(invite);
        }
        return jsonResponse({ invitations: visible });
      }
      if (req.method === "POST") {
        let body: {
          email?: string;
          role?: string;
          scope?: string;
          organizationId?: string;
          teamId?: string;
          workspaceId?: string;
          expiresInHours?: number;
        } = {};
        try {
          const text = await req.text();
          if (text.trim()) body = JSON.parse(text) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (!body.email || typeof body.email !== "string") {
          return jsonResponse({ error: "Field 'email' is required." }, 400);
        }
        const scope: InvitationScope =
          body.scope === undefined
            ? "instance"
            : body.scope === "instance" || body.scope === "organization" || body.scope === "team" || body.scope === "workspace"
              ? body.scope
              : ("" as InvitationScope);
        if (!scope) {
          return jsonResponse({ error: "Field 'scope' must be one of: instance, organization, team, workspace." }, 400);
        }
        if (scope === "instance") {
          const adminCheck = requireAdminRole(authConfig.enabled, principal);
          if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
        } else if (scope === "organization") {
          if (!body.organizationId) return jsonResponse({ error: "Field 'organizationId' is required." }, 400);
          const org = await deps.stateStore.tenancy?.getOrganization(body.organizationId);
          if (!org) return jsonResponse({ error: "Organization not found." }, 404);
          if (!(await canManageOrg(org.id))) return jsonResponse({ error: "Forbidden: you cannot invite members to this organization." }, 403);
        } else if (scope === "team") {
          if (!body.teamId) return jsonResponse({ error: "Field 'teamId' is required." }, 400);
          const team = await deps.stateStore.tenancy?.getTeam(body.teamId);
          if (!team) return jsonResponse({ error: "Team not found." }, 404);
          if (!(await canManageTeam(team.id, team.organizationId))) return jsonResponse({ error: "Forbidden: you cannot invite members to this team." }, 403);
        } else if (scope === "workspace") {
          if (!body.workspaceId) return jsonResponse({ error: "Field 'workspaceId' is required." }, 400);
          const workspace = await deps.stateStore.getWorkspace(body.workspaceId);
          if (!workspace) return jsonResponse({ error: "Workspace not found." }, 404);
          if (workspace.kind === "personal") return jsonResponse({ error: "Personal spaces cannot have invitations." }, 400);
          if (!isAuthEnforced) {
            // allowed
          } else if (!isInstanceAdmin && !(principalUserId && await workspaceRoleCanManage(await tenancyService.workspaceRole(principalUserId, workspace)))) {
            return jsonResponse({ error: "Forbidden: only the workspace owner can invite members." }, 403);
          }
        }
        try {
          const created = await accounts.createInvitation(
            {
              email: body.email,
              scope,
              ...(body.role !== undefined ? { role: body.role } : {}),
              ...(body.organizationId ? { organizationId: body.organizationId } : {}),
              ...(body.teamId ? { teamId: body.teamId } : {}),
              ...(body.workspaceId ? { workspaceId: body.workspaceId } : {}),
              ...(typeof body.expiresInHours === "number" ? { expiresInHours: body.expiresInHours } : {}),
            },
            principal?.userId,
          );
          return jsonResponse({
            invitation: created,
            token: created.token,
            inviteUrl: created.inviteUrl,
          }, 201);
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const invitationIdMatch = pathname.match(/^\/api\/v1\/invitations\/([^/]+)(?:\/(regenerate))?$/);
    if (invitationIdMatch) {
      const id = decodeURIComponent(invitationIdMatch[1]!);
      const invites = await accounts.listInvitations();
      const existingInvite = invites.find((invite) => invite.id === id);
      if (!existingInvite) return jsonResponse({ error: "Invitation not found." }, 404);
      if (!(await canManageInvitationScope(existingInvite))) {
        return jsonResponse({ error: "Forbidden: you cannot manage this invitation." }, 403);
      }
      if (invitationIdMatch[2] === "regenerate") {
        if (req.method !== "POST") return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
        let expiresInHours: number | undefined;
        try {
          const text = await req.text();
          if (text.trim()) {
            const body = JSON.parse(text) as { expiresInHours?: number };
            if (typeof body.expiresInHours === "number") expiresInHours = body.expiresInHours;
          }
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const created = await accounts.regenerateInvitation(id, expiresInHours);
        if (!created) return jsonResponse({ error: "Pending invitation not found." }, 404);
        return jsonResponse({ invitation: created, token: created.token, inviteUrl: created.inviteUrl });
      }
      if (req.method === "DELETE") {
        const revoked = await accounts.revokeInvitation(id);
        if (!revoked) return jsonResponse({ error: "Pending invitation not found." }, 404);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    // === Organizations, teams and membership management ===
    const lookupUserForMembership = async (body: { userId?: unknown; email?: unknown }) => {
      if (typeof body.userId === "string" && body.userId.trim()) {
        return await deps.stateStore.auth?.getUser(body.userId.trim()) ?? null;
      }
      if (typeof body.email === "string" && body.email.trim()) {
        return await deps.stateStore.auth?.getUserByEmail(body.email.trim().toLowerCase()) ?? null;
      }
      return null;
    };

    if (pathname === "/api/v1/organizations") {
      if (req.method === "GET") {
        const orgs = (await deps.stateStore.tenancy?.listOrganizations()) ?? [];
        if (!isAuthEnforced || isInstanceAdmin) return jsonResponse({ organizations: orgs });
        if (!principalUserId) return jsonResponse({ error: "Authentication required." }, 401);
        const memberships = await deps.stateStore.tenancy?.listOrganizationMembershipsForUser(principalUserId) ?? [];
        const ids = new Set(memberships.map((m) => m.organizationId));
        return jsonResponse({ organizations: orgs.filter((org) => ids.has(org.id)) });
      }
      if (req.method === "POST") {
        if (!authConfig.enabled && !principal) {
          // auth disabled: allow local bootstrap operations
        }
        let body: { name?: unknown; slug?: unknown; logo?: unknown; metadata?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (typeof body.name !== "string" || !body.name.trim()) return jsonResponse({ error: "Field 'name' is required." }, 400);
        const baseSlug = typeof body.slug === "string" && body.slug.trim()
          ? slugifyOrganizationName(body.slug)
          : slugifyOrganizationName(body.name);
        let slug = baseSlug;
        for (let attempt = 1; attempt < 100; attempt++) {
          if (!(await deps.stateStore.tenancy?.getOrganizationBySlug(slug))) break;
          slug = `${baseSlug}-${attempt + 1}`;
        }
        const org = await deps.stateStore.tenancy!.createOrganization({
          name: body.name.trim(),
          slug,
          ...(typeof body.logo === "string" && body.logo.trim() ? { logo: body.logo.trim() } : {}),
          ...(typeof body.metadata === "string" ? { metadata: body.metadata } : {}),
        });
        if (principalUserId) {
          await deps.stateStore.tenancy!.addOrganizationMember(org.id, principalUserId, "owner");
          const team = await deps.stateStore.tenancy!.createTeam({ name: "General", organizationId: org.id });
          await deps.stateStore.tenancy!.addTeamMember(team.id, principalUserId, "admin");
        }
        await deps.stateStore.tenancy!.getOrganizationSettings(org.id);
        return jsonResponse({ organization: org }, 201);
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgSingleMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)$/);
    if (orgSingleMatch) {
      const orgId = decodeURIComponent(orgSingleMatch[1]!);
      const org = await deps.stateStore.tenancy?.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      const isOrgMember = principalUserId ? Boolean(await getOrgRole(orgId)) : false;
      if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
      }
      if (req.method === "GET") {
        const rawMembers = await deps.stateStore.tenancy?.listOrganizationMembers(orgId) ?? [];
        const members = await enrichMembers(rawMembers);
        const teams = await deps.stateStore.tenancy?.listTeams(orgId) ?? [];
        const settings = await deps.stateStore.tenancy?.getOrganizationSettings(orgId);
        const orgWorkspaces = await deps.stateStore.listWorkspaces({ organizationId: orgId, limit: 200 });
        const workspaces = await Promise.all(
          orgWorkspaces.map(async (workspace) => {
            const wsMembers = await deps.stateStore.tenancy?.listWorkspaceMembers(workspace.id) ?? [];
            return {
              id: workspace.id,
              name: workspace.name,
              organizationId: workspace.organizationId,
              teamId: workspace.teamId,
              ownerUserId: workspace.ownerUserId,
              kind: workspace.kind,
              status: workspace.status,
              version: workspace.version,
              memberCount: wsMembers.length,
              createdAt: workspace.createdAt,
              updatedAt: workspace.updatedAt,
            };
          }),
        );
        const factoryPayload = await organizationFactoryPayload(orgId);
        return jsonResponse({
          organization: org,
          members,
          teams,
          workspaces,
          settings: settings?.settings ?? {},
          role: await getOrgRole(orgId),
          factorySettings: {
            allowTeamFactoryOverride: factoryPayload.allowTeamFactoryOverride,
            defaultFactory: factoryPayload.defaultFactory,
          },
          effectiveFactory: factoryPayload.effectiveFactory,
        });
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        if (!(await canManageOrg(orgId))) return jsonResponse({ error: "Forbidden: organization admin access required." }, 403);
        let body: { name?: unknown; slug?: unknown; logo?: unknown; metadata?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const patch: Record<string, unknown> = {};
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !body.name.trim()) return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
          patch.name = body.name.trim();
        }
        if (body.slug !== undefined) {
          if (typeof body.slug !== "string" || !body.slug.trim()) return jsonResponse({ error: "Field 'slug' must be a non-empty string." }, 400);
          patch.slug = slugifyOrganizationName(body.slug);
        }
        if (body.logo !== undefined) patch.logo = typeof body.logo === "string" ? body.logo.trim() : null;
        if (body.metadata !== undefined) patch.metadata = typeof body.metadata === "string" ? body.metadata : null;
        try {
          const updated = await deps.stateStore.tenancy!.updateOrganization(orgId, patch as never);
          return jsonResponse({ organization: updated });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      if (req.method === "DELETE") {
        if (!(await canOwnOrg(orgId))) return jsonResponse({ error: "Forbidden: organization owner access required." }, 403);
        await deps.stateStore.tenancy!.deleteOrganization(orgId);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgFactoryMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/factory$/);
    if (orgFactoryMatch) {
      const orgId = decodeURIComponent(orgFactoryMatch[1]!);
      const org = await deps.stateStore.tenancy?.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      const isOrgMember = principalUserId ? Boolean(await getOrgRole(orgId)) : false;
      if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
      }
      const canManage = await canManageOrg(orgId);
      if (req.method === "GET") {
        return jsonResponse({ ...(await organizationFactoryPayload(orgId)), canManage });
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        if (!canManage) {
          return jsonResponse({ error: "Forbidden: organization admin access required." }, 403);
        }
        let body: {
          files?: unknown;
          defaultFactory?: unknown;
          allowTeamFactoryOverride?: unknown;
          validateOnly?: unknown;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (
          body.allowTeamFactoryOverride !== undefined &&
          typeof body.allowTeamFactoryOverride !== "boolean"
        ) {
          return jsonResponse({ error: "Field 'allowTeamFactoryOverride' must be a boolean." }, 400);
        }
        const hasFactory =
          Object.hasOwn(body, "files") || Object.hasOwn(body, "defaultFactory");
        if (!hasFactory && body.allowTeamFactoryOverride === undefined) {
          return jsonResponse(
            { error: "Provide 'files', 'defaultFactory', or 'allowTeamFactoryOverride'." },
            400,
          );
        }
        let diagnostics: Diagnostic[] = [];
        let summary: FactorySummary | undefined;
        const validateOnly = body.validateOnly === true;
        let defaultFactoryPatch: FactoryConfigRecord | null | undefined;
        if (hasFactory) {
          const raw = Object.hasOwn(body, "files") ? body.files : body.defaultFactory;
          if (raw === null) {
            defaultFactoryPatch = null;
          } else if (validateOnly) {
            const checked = validateFactoryConfigFiles(raw);
            if (!checked.ok || !checked.compiled) {
              return jsonResponse(
                {
                  error: "Factory configuration failed Open Factory Spec v0.2.0 validation.",
                  code: "INVALID_FACTORY",
                  diagnostics: checked.diagnostics,
                },
                400,
              );
            }
            return jsonResponse({
              ok: true,
              saved: false,
              ...(await organizationFactoryPayload(orgId)),
              canManage,
              diagnostics: checked.diagnostics,
              summary: summarizeCompiledFactory(checked.compiled),
            });
          } else {
            const built = await buildFactoryConfigRecord(deps.stateStore, raw, {
              ...(principalUserId ? { updatedByUserId: principalUserId } : {}),
            });
            if (!built.ok) {
              return jsonResponse(
                {
                  error: built.error,
                  code: built.code,
                  diagnostics: built.diagnostics,
                },
                built.status ?? 400,
              );
            }
            diagnostics = built.diagnostics;
            summary = built.summary;
            defaultFactoryPatch = built.record;
          }
        }
        await deps.stateStore.tenancy!.saveOrganizationFactorySettings(orgId, {
          ...(body.allowTeamFactoryOverride !== undefined
            ? { allowTeamFactoryOverride: body.allowTeamFactoryOverride as boolean }
            : {}),
          ...(defaultFactoryPatch !== undefined ? { defaultFactory: defaultFactoryPatch } : {}),
        });
        const payload = await organizationFactoryPayload(orgId);
        return jsonResponse({
          ok: true,
          saved: true,
          ...payload,
          canManage,
          diagnostics,
          ...(summary ? { summary } : {}),
        });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgEffectiveFactoryMatch = pathname.match(
      /^\/api\/v1\/organizations\/([^/]+)\/effective-factory$/,
    );
    if (orgEffectiveFactoryMatch && req.method === "GET") {
      const orgId = decodeURIComponent(orgEffectiveFactoryMatch[1]!);
      const org = await deps.stateStore.tenancy?.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      const isOrgMember = principalUserId ? Boolean(await getOrgRole(orgId)) : false;
      if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
      }
      const payload = await organizationFactoryPayload(orgId);
      return jsonResponse({
        organizationId: orgId,
        allowTeamFactoryOverride: payload.allowTeamFactoryOverride,
        defaultFactory: payload.defaultFactory,
        effectiveFactory: payload.effectiveFactory,
      });
    }

    const orgMembersMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (orgMembersMatch) {
      const orgId = decodeURIComponent(orgMembersMatch[1]!);
      const targetUserId = orgMembersMatch[2] ? decodeURIComponent(orgMembersMatch[2]) : undefined;
      const org = await deps.stateStore.tenancy?.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      if (req.method === "GET" && !targetUserId) {
        const isOrgMember = principalUserId ? Boolean(await getOrgRole(orgId)) : false;
        if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
          return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
        }
        return jsonResponse({ members: await enrichMembers(await deps.stateStore.tenancy!.listOrganizationMembers(orgId)) });
      }
      const selfOrgLeave =
        req.method === "DELETE" &&
        Boolean(targetUserId && principalUserId && targetUserId === principalUserId);
      if (!(await canManageOrg(orgId)) && !selfOrgLeave) {
        return jsonResponse({ error: "Forbidden: organization admin access required." }, 403);
      }
      if (!targetUserId && req.method === "POST") {
        let body: { userId?: unknown; email?: unknown; role?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const user = await lookupUserForMembership(body);
        if (!user) return jsonResponse({ error: "User not found." }, 404);
        const role = body.role === undefined ? "member" : body.role;
        if (!isOrganizationRole(role)) return jsonResponse({ error: "Role must be 'owner', 'admin' or 'member'." }, 400);
        const member = await deps.stateStore.tenancy!.addOrganizationMember(orgId, user.id, role);
        return jsonResponse({ member }, 201);
      }
      if (targetUserId && (req.method === "PATCH" || req.method === "PUT")) {
        let body: { role?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (!isOrganizationRole(body.role)) return jsonResponse({ error: "Role must be 'owner', 'admin' or 'member'." }, 400);
        const existing = await deps.stateStore.tenancy!.getOrganizationMember(orgId, targetUserId);
        if (!existing) return jsonResponse({ error: "Organization member not found." }, 404);
        if (existing.role === "owner" && body.role !== "owner") {
          const owners = (await deps.stateStore.tenancy!.listOrganizationMembers(orgId)).filter((m) => m.role === "owner");
          if (owners.length <= 1) return jsonResponse({ error: "At least one organization owner is required." }, 400);
        }
        const member = await deps.stateStore.tenancy!.updateOrganizationMember(orgId, targetUserId, body.role);
        return jsonResponse({ member });
      }
      if (targetUserId && req.method === "DELETE") {
        const existing = await deps.stateStore.tenancy!.getOrganizationMember(orgId, targetUserId);
        if (!existing) return jsonResponse({ error: "Organization member not found." }, 404);
        if (existing.role === "owner") {
          const owners = (await deps.stateStore.tenancy!.listOrganizationMembers(orgId)).filter((m) => m.role === "owner");
          if (owners.length <= 1) return jsonResponse({ error: "At least one organization owner is required." }, 400);
        }
        await deps.stateStore.tenancy!.removeOrganizationMember(orgId, targetUserId);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgTeamsMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/teams(?:\/([^/]+))?$/);
    if (orgTeamsMatch) {
      const orgId = decodeURIComponent(orgTeamsMatch[1]!);
      const teamIdPath = orgTeamsMatch[2] ? decodeURIComponent(orgTeamsMatch[2]) : undefined;
      const org = await deps.stateStore.tenancy?.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      const isOrgMember = principalUserId ? Boolean(await getOrgRole(orgId)) : false;
      if (req.method === "GET" && !teamIdPath) {
        if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
          return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
        }
        return jsonResponse({ teams: await deps.stateStore.tenancy!.listTeams(orgId) });
      }
      if (!teamIdPath && req.method === "POST") {
        if (!(await canManageOrg(orgId))) return jsonResponse({ error: "Forbidden: organization admin access required." }, 403);
        let body: { name?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (typeof body.name !== "string" || !body.name.trim()) return jsonResponse({ error: "Field 'name' is required." }, 400);
        const team = await deps.stateStore.tenancy!.createTeam({ name: body.name.trim(), organizationId: orgId });
        return jsonResponse({ team }, 201);
      }
      if (teamIdPath) {
        const team = await deps.stateStore.tenancy!.getTeam(teamIdPath);
        if (!team || team.organizationId !== orgId) return jsonResponse({ error: "Team not found." }, 404);
        if (req.method === "GET") {
          if (isAuthEnforced && !isInstanceAdmin && !isOrgMember) {
            return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
          }
          return jsonResponse({
            team,
            members: await enrichMembers(await deps.stateStore.tenancy!.listTeamMembers(team.id)),
          });
        }
        if (req.method === "PATCH" || req.method === "PUT") {
          if (!(await canManageTeam(team.id, orgId))) return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
          let body: { name?: unknown } = {};
          try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
          if (typeof body.name !== "string" || !body.name.trim()) return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
          const updated = await deps.stateStore.tenancy!.updateTeam(team.id, { name: body.name.trim() });
          return jsonResponse({ team: updated });
        }
        if (req.method === "DELETE") {
          if (!(await canManageTeam(team.id, orgId))) return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
          await deps.stateStore.tenancy!.deleteTeam(team.id);
          return jsonResponse({ ok: true });
        }
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    if (pathname === "/api/v1/teams" && req.method === "GET") {
      const allTeams = (await deps.stateStore.tenancy?.listTeams()) ?? [];
      if (!isAuthEnforced || isInstanceAdmin) return jsonResponse({ teams: allTeams });
      const memberships = principalUserId ? await deps.stateStore.tenancy?.listTeamMembershipsForUser(principalUserId) ?? [] : [];
      const ids = new Set(memberships.map((m) => m.teamId));
      const orgMemberships = principalUserId ? await deps.stateStore.tenancy?.listOrganizationMembershipsForUser(principalUserId) ?? [] : [];
      const adminOrgs = new Set(orgMemberships.filter((m) => m.role === "owner" || m.role === "admin").map((m) => m.organizationId));
      return jsonResponse({ teams: allTeams.filter((team) => ids.has(team.id) || adminOrgs.has(team.organizationId)) });
    }

    const teamSingleMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)$/);
    if (teamSingleMatch) {
      const teamId = decodeURIComponent(teamSingleMatch[1]!);
      const team = await deps.stateStore.tenancy?.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      const member = principalUserId ? await getTeamRole(teamId) : null;
      const orgMember = principalUserId ? await getOrgRole(team.organizationId) : null;
      if (isAuthEnforced && !isInstanceAdmin && !member && !orgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this team." }, 403);
      }
      if (req.method === "GET") {
        const factoryPayload = await teamFactoryPayload(team);
        return jsonResponse({
          team,
          members: await enrichMembers(await deps.stateStore.tenancy!.listTeamMembers(teamId)),
          organizationId: team.organizationId,
          allowTeamFactoryOverride: factoryPayload.allowTeamFactoryOverride,
          factoryOverride: factoryPayload.factoryOverride,
          overrideIgnored: factoryPayload.overrideIgnored,
          effectiveFactory: factoryPayload.effectiveFactory,
        });
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        if (!(await canManageTeam(teamId, team.organizationId))) return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
        let body: { name?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (typeof body.name !== "string" || !body.name.trim()) return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
        return jsonResponse({ team: await deps.stateStore.tenancy!.updateTeam(teamId, { name: body.name.trim() }) });
      }
      if (req.method === "DELETE") {
        if (!(await canManageTeam(teamId, team.organizationId))) return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
        await deps.stateStore.tenancy!.deleteTeam(teamId);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamFactoryMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)\/factory$/);
    if (teamFactoryMatch) {
      const teamId = decodeURIComponent(teamFactoryMatch[1]!);
      const team = await deps.stateStore.tenancy?.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      const member = principalUserId ? await getTeamRole(teamId) : null;
      const orgMember = principalUserId ? await getOrgRole(team.organizationId) : null;
      if (isAuthEnforced && !isInstanceAdmin && !member && !orgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this team." }, 403);
      }
      const canManage = await canManageTeam(teamId, team.organizationId);
      if (req.method === "GET") {
        const payload = await teamFactoryPayload(team);
        return jsonResponse({
          ...payload,
          canManage: canManage && payload.allowTeamFactoryOverride,
          canClear: canManage && Boolean(payload.factoryOverride),
        });
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        if (!canManage) {
          return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
        }
        const orgSettings = await deps.stateStore.tenancy!.getOrganizationFactorySettings(
          team.organizationId,
        );
        if (!orgSettings.allowTeamFactoryOverride) {
          return jsonResponse(
            {
              error:
                "Team factory overrides are disabled by the organization. Ask an organization admin to allow team overrides.",
              code: "TEAM_OVERRIDE_DISABLED",
            },
            403,
          );
        }
        let body: { files?: unknown; factory?: unknown; validateOnly?: unknown } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const hasFactory =
          Object.hasOwn(body, "files") || Object.hasOwn(body, "factory");
        if (!hasFactory) {
          return jsonResponse({ error: "Field 'files' is required." }, 400);
        }
        const raw = Object.hasOwn(body, "files") ? body.files : body.factory;
        let factoryPatch: FactoryConfigRecord | null;
        let diagnostics: Diagnostic[] = [];
        let summary: FactorySummary | undefined;
        if (raw === null) {
          factoryPatch = null;
        } else if (body.validateOnly === true) {
          const checked = validateFactoryConfigFiles(raw);
          if (!checked.ok || !checked.compiled) {
            return jsonResponse(
              {
                error: "Factory configuration failed Open Factory Spec v0.2.0 validation.",
                code: "INVALID_FACTORY",
                diagnostics: checked.diagnostics,
              },
              400,
            );
          }
          const currentPayload = await teamFactoryPayload(team);
          return jsonResponse({
            ok: true,
            saved: false,
            ...currentPayload,
            canManage: true,
            canClear: Boolean(currentPayload.factoryOverride),
            diagnostics: checked.diagnostics,
            summary: summarizeCompiledFactory(checked.compiled),
          });
        } else {
          const built = await buildFactoryConfigRecord(deps.stateStore, raw, {
            ...(principalUserId ? { updatedByUserId: principalUserId } : {}),
          });
          if (!built.ok) {
            return jsonResponse(
              {
                error: built.error,
                code: built.code,
                diagnostics: built.diagnostics,
              },
              built.status ?? 400,
            );
          }
          diagnostics = built.diagnostics;
          summary = built.summary;
          factoryPatch = built.record;
        }
        await deps.stateStore.tenancy!.saveTeamFactoryOverride(team.id, team.organizationId, {
          factory: factoryPatch,
        });
        const payload = await teamFactoryPayload(team);
        return jsonResponse({
          ok: true,
          saved: true,
          ...payload,
          canManage: true,
          canClear: Boolean(payload.factoryOverride),
          diagnostics,
          ...(summary ? { summary } : {}),
        });
      }
      if (req.method === "DELETE") {
        if (!canManage) {
          return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
        }
        await deps.stateStore.tenancy!.saveTeamFactoryOverride(team.id, team.organizationId, {
          factory: null,
        });
        const payload = await teamFactoryPayload(team);
        return jsonResponse({ ok: true, saved: true, ...payload, canManage: true, canClear: false });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamEffectiveFactoryMatch = pathname.match(
      /^\/api\/v1\/teams\/([^/]+)\/effective-factory$/,
    );
    if (teamEffectiveFactoryMatch && req.method === "GET") {
      const teamId = decodeURIComponent(teamEffectiveFactoryMatch[1]!);
      const team = await deps.stateStore.tenancy?.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      const member = principalUserId ? await getTeamRole(teamId) : null;
      const orgMember = principalUserId ? await getOrgRole(team.organizationId) : null;
      if (isAuthEnforced && !isInstanceAdmin && !member && !orgMember) {
        return jsonResponse({ error: "Forbidden: you are not a member of this team." }, 403);
      }
      const payload = await teamFactoryPayload(team);
      return jsonResponse({
        teamId: payload.teamId,
        organizationId: payload.organizationId,
        allowTeamFactoryOverride: payload.allowTeamFactoryOverride,
        factoryOverride: payload.factoryOverride,
        overrideIgnored: payload.overrideIgnored,
        effectiveFactory: payload.effectiveFactory,
      });
    }

    const teamMembersMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (teamMembersMatch) {
      const teamId = decodeURIComponent(teamMembersMatch[1]!);
      const targetUserId = teamMembersMatch[2] ? decodeURIComponent(teamMembersMatch[2]) : undefined;
      const team = await deps.stateStore.tenancy?.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      if (req.method === "GET" && !targetUserId) {
        const orgMember = principalUserId ? await getOrgRole(team.organizationId) : null;
        const member = principalUserId ? await getTeamRole(teamId) : null;
        if (isAuthEnforced && !isInstanceAdmin && !member && !orgMember) {
          return jsonResponse({ error: "Forbidden: you are not a member of this team." }, 403);
        }
        return jsonResponse({
          members: await enrichMembers(await deps.stateStore.tenancy!.listTeamMembers(teamId)),
        });
      }
      const selfTeamLeave =
        req.method === "DELETE" &&
        Boolean(targetUserId && principalUserId && targetUserId === principalUserId);
      if (!(await canManageTeam(teamId, team.organizationId)) && !selfTeamLeave) {
        return jsonResponse({ error: "Forbidden: team admin access required." }, 403);
      }
      if (!targetUserId && req.method === "POST") {
        let body: { userId?: unknown; email?: unknown; role?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const user = await lookupUserForMembership(body);
        if (!user) return jsonResponse({ error: "User not found." }, 404);
        const role = body.role === undefined ? "member" : body.role;
        if (!isTeamRole(role)) return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
        const member = await deps.stateStore.tenancy!.addTeamMember(teamId, user.id, role);
        const orgMember = await deps.stateStore.tenancy!.getOrganizationMember(team.organizationId, user.id);
        if (!orgMember) await deps.stateStore.tenancy!.addOrganizationMember(team.organizationId, user.id, "member");
        return jsonResponse({ member }, 201);
      }
      if (targetUserId && (req.method === "PATCH" || req.method === "PUT")) {
        let body: { role?: unknown } = {};
        try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (!isTeamRole(body.role)) return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
        const existing = await deps.stateStore.tenancy!.getTeamMember(teamId, targetUserId);
        if (!existing) return jsonResponse({ error: "Team member not found." }, 404);
        if (existing.role === "admin" && body.role !== "admin") {
          const admins = (await deps.stateStore.tenancy!.listTeamMembers(teamId)).filter((m) => m.role === "admin");
          if (admins.length <= 1) {
            const orgAdmins = (await deps.stateStore.tenancy!.listOrganizationMembers(team.organizationId)).filter((m) => m.role === "owner" || m.role === "admin");
            if (orgAdmins.length === 0) return jsonResponse({ error: "At least one team admin is required." }, 400);
          }
        }
        const member = await deps.stateStore.tenancy!.updateTeamMember(teamId, targetUserId, body.role);
        return jsonResponse({ member });
      }
      if (targetUserId && req.method === "DELETE") {
        const existing = await deps.stateStore.tenancy!.getTeamMember(teamId, targetUserId);
        if (!existing) return jsonResponse({ error: "Team member not found." }, 404);
        await deps.stateStore.tenancy!.removeTeamMember(teamId, targetUserId);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const repoParam = url.searchParams.get("repo")?.trim();
    if (pathname === "/api/version" && req.method === "GET") {
      return jsonResponse({ version: packageJson.version, features: apiFeatures });
    }

    // A POST, because an address can hold more than a log should, and viewers don't start anything.
    if (pathname === "/api/v1/repos/check" && req.method === "POST") {
      let body: { address?: unknown; branch?: unknown };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      const { address, branch } = body;
      if (typeof address !== "string" || typeof branch !== "string" || !address.trim() || !branch.trim()) {
        return jsonResponse({ error: "Fields 'address' and 'branch' are required." }, 400);
      }
      const asked = findRepo(address, codeForges);
      if (!asked) return jsonResponse({ kind: "unknown-host" });
      const repo = (await repoFactories?.findCurrentName(asked)) ?? asked;
      const forge = codeForges.find((candidate) => candidate.forge === repo.codeForge)!;
      try {
        const { owner, name } = repo;
        const hasBranch = await repoReader.hasBranch({ forge, owner, name, branch: branch.trim() });
        if (!hasBranch) return jsonResponse({ kind: "no-branch", repo });
        const headers = await forge.resolveGitAuthHeaders({ factoryName: currentFactory.name, purpose: "worker" });
        return jsonResponse({ kind: "ok", repo, hasToken: Object.keys(headers).length > 0 });
      } catch (err) {
        if (err instanceof RepoFactoryReadError) {
          return jsonResponse({ kind: "unreadable", repo, reason: err.message });
        }
        throw err;
      }
    }

    if (pathname === "/api/factory" && req.method === "GET") {
      return jsonResponse({
        factory: currentFactory,
        blueprintGraph,
      });
    }

    if (pathname === "/api/events/stream" && req.method === "GET") {
      const taskFilter = url.searchParams.get("taskId");
      const runFilter = url.searchParams.get("runId");
      const workspaceFilter = url.searchParams.get("workspaceId");
      if (isAuthEnforced) {
        if (workspaceFilter) {
          const authz = await authorizeWorkspace(workspaceFilter, "read");
          if (!authz.ok) return authz.response;
        }
        if (runFilter) {
          const authz = await authorizeRun(runFilter, false);
          if (!authz.ok) return authz.response;
        }
        if (taskFilter) {
          const authz = await authorizeTask(taskFilter, false);
          if (!authz.ok) return authz.response;
        }
      }
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enqueueMessage = (msg: LiveStreamMessage) => {
            try {
              const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
              const payload = `${idLine}event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            } catch {
              // Stream closed by the client.
            }
          };
          const send = (msg: LiveStreamMessage) => {
            if (taskFilter && msg.taskId && msg.taskId !== taskFilter) return;
            if (runFilter && msg.runId && msg.runId !== runFilter) return;
            if (workspaceFilter && msg.type !== "connected" && msg.workspaceId !== workspaceFilter) {
              return;
            }
            if (isAuthEnforced && msg.type === "workspace_message_updated") {
              const payload = msg.payload as { userId?: string } | null;
              if (!principalUserId || payload?.userId !== principalUserId) return;
            }
            if (isAuthEnforced && (msg.type === "question_opened" || msg.type === "question_answered")) {
              const payload = msg.payload as { userId?: string } | null;
              if (payload?.userId && payload.userId !== principalUserId) return;
            }
            if (!isAuthEnforced || msg.type === "connected" || (!msg.workspaceId && !msg.runId && !msg.taskId)) {
              enqueueMessage(msg);
              return;
            }
            void (async () => {
              try {
                if (msg.workspaceId) {
                  const workspace = await deps.stateStore.getWorkspace(msg.workspaceId);
                  if (!workspace || !principalUserId || !(await tenancyService.canReadWorkspace(principalUserId, workspace))) return;
                } else if (msg.runId) {
                  const run = await deps.stateStore.getRun(msg.runId);
                  if (!run || !principalUserId || !(await tenancyService.canReadRun(principalUserId, run))) return;
                } else if (msg.taskId) {
                  const task = await deps.stateStore.getTask(msg.taskId);
                  if (!task || !principalUserId || !(await tenancyService.canReadTask(principalUserId, task))) return;
                }
              } catch {
                return;
              }
              enqueueMessage(msg);
            })();
          };

          send({
            type: "connected",
            payload: { factoryName: currentFactory.name },
            ts: new Date().toISOString(),
          });

          unsubscribe = eventBus.subscribe(send);
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keep-alive\n\n"));
            } catch {
              if (heartbeat) clearInterval(heartbeat);
            }
          }, 15_000);
        },
        cancel() {
          unsubscribe?.();
          if (heartbeat) clearInterval(heartbeat);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }

    // A POST, because an address can hold more than a log should, and viewers don't start anything.
    if (pathname === "/api/v1/repo-factory/check" && req.method === "POST") {
      let repo: RunRepoSpec | undefined;
      try {
        repo = ((await req.json()) as { repo?: RunRepoSpec }).repo;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (!repo || typeof repo !== "object") {
        return jsonResponse({ error: "Field 'repo' is required." }, 400);
      }
      if (!repoFactories) {
        return jsonResponse({ kind: "off", reason: "This server can't run factories from repos." });
      }
      try {
        const found = await repoFactories.check(repo, currentFactory);
        if (found.kind !== "ok") return jsonResponse(found);
        const { files: _files, ...rest } = found;
        return jsonResponse({ ...rest, blueprintGraph: buildBlueprintGraph(found.factory) });
      } catch (err) {
        return refusalResponse(err);
      }
    }

    if (pathname === "/api/tasks" && req.method === "GET") {
      const limitParam = Number(url.searchParams.get("limit") ?? 50);
      const limit = Number.isFinite(limitParam) ? limitParam : 50;
      const getRepo = (task: TaskRecord) => task.triggerPayload?._repo as RunRepoSpec | undefined;
      let listedTasks = repoParam
        ? await keepWithRepo(repoParam, await deps.stateStore.listTasks(REPO_FILTER_DEPTH), getRepo)
        : await deps.stateStore.listTasks(Math.max(limit, 100));
      if (isAuthEnforced) {
        const filteredTasks: TaskRecord[] = [];
        for (const task of listedTasks) {
          if (await canReadTaskRecord(task)) filteredTasks.push(task);
        }
        listedTasks = filteredTasks;
      }
      const tasks = listedTasks.slice(0, limit);
      const items: TaskListItem[] = await Promise.all(
        tasks.map(async (task) => {
          const [runs, gates, scores, missingScores] = await Promise.all([
            deps.stateStore.listRunsForTask(task.id),
            deps.stateStore.listGatesForTask(task.id),
            deps.stateStore.listScoresForTask(task.id),
            deps.stateStore.listMissingScores({ taskId: task.id }),
          ]);
          const topFrame = task.scopeStack[task.scopeStack.length - 1];
          const openGates = gates.filter((g) => g.status === "open");
          return {
            task,
            runsCount: runs.length,
            ...(topFrame ? { activeStage: topFrame.currentStage } : {}),
            stages: summarizeTaskStages(runs, task.scopeStack),
            agents: listTaskAgents(runs),
            ...(openGates[0] ? { openGate: openGates[0] } : {}),
            openGates,
            scores,
            missingScores,
          };
        }),
      );
      // Tasks that use the server's own factory are drawn with the Blueprint from /api/factory.
      const blueprints: Record<string, BlueprintGraphPayload> = {};
      for (const { factorySource, snapshotId } of tasks) {
        if (!factorySource || Object.hasOwn(blueprints, snapshotId)) continue;
        const graph = await getSavedGraph(snapshotId);
        if (graph) blueprints[snapshotId] = graph;
      }
      return jsonResponse({ tasks: items, blueprints });
    }

    if (pathname === "/api/tasks" && req.method === "POST") {
      let body: {
        prompt?: string;
        startStage?: string;
        triggerSource?: string;
        repo?: RunRepoSpec;
        factory?: FactoryChoice;
        budget?: unknown;
        workspaceId?: string;
        ownerUserId?: string;
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const prompt = body.prompt?.trim();
      if (!prompt) {
        return jsonResponse({ error: "Field 'prompt' is required." }, 400);
      }

      let workspace: WorkspaceRecord | undefined;
      if (body.workspaceId) {
        if (isAuthEnforced) {
          const authz = await authorizeWorkspace(body.workspaceId, "write");
          if (!authz.ok) return authz.response;
          workspace = authz.workspace;
        } else {
          workspace = (await deps.stateStore.getWorkspace(body.workspaceId)) ?? undefined;
        }
      }
      try {
        const budget = parseTaskBudget(body.budget);
        const { chosen, resolution } = await resolveExecutionFactory(
          body.repo,
          body.factory,
          workspace,
        );
        const task = await deps.orchestrator.startTask(chosen.factory ?? currentFactory, {
          prompt,
          triggerSource: body.triggerSource ?? "web",
          ...(body.workspaceId ? { workspaceId: body.workspaceId } : {}),
          ...(isAuthEnforced && principalUserId ? { ownerUserId: principalUserId } : {}),
          ...(body.startStage ? { startStage: body.startStage } : {}),
          ...(chosen.repo ? { repo: chosen.repo } : {}),
          ...(chosen.factorySource ? { factorySource: chosen.factorySource } : {}),
          ...(chosen.factoryFiles ? { factoryFiles: chosen.factoryFiles } : {}),
          factoryResolution: resolution,
          ...(budget ? { budget } : {}),
        });
        if (isAuthEnforced && principalUserId && !task.ownerUserId) {
          task.ownerUserId = principalUserId;
          await deps.stateStore.tenancy?.setTaskOwner(task.id, principalUserId);
        }
        eventBus.publish({ type: "task_updated", taskId: task.id, payload: task });

        const sync = url.searchParams.get("sync") !== "false";
        if (sync) {
          const outcome = await executeTaskAndBroadcast(task.id);
          return jsonResponse(outcome, 201);
        }

        executeTaskInBackground(task.id);
        return jsonResponse({ task }, 201);
      } catch (err) {
        return refusalResponse(err);
      }
    }

    const taskPathMatch = pathname.match(/^\/api(?:\/v1)?\/tasks\/([^/]+)(?:\/.*)?$/);
    if (taskPathMatch) {
      const taskId = decodeURIComponent(taskPathMatch[1]!);
      const authz = await authorizeTask(taskId, req.method !== "GET");
      if (!authz.ok) return authz.response;
    }

    const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskDetailMatch && req.method === "GET") {
      const taskId = decodeURIComponent(taskDetailMatch[1]!);
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);

      const [runs, gates, events, scores, missingScores, usage, questions] = await Promise.all([
        deps.stateStore.listRunsForTask(taskId),
        deps.stateStore.listGatesForTask(taskId),
        deps.stateStore.listEvents({ taskId }),
        deps.stateStore.listScoresForTask(taskId),
        deps.stateStore.listMissingScores({ taskId }),
        deps.orchestrator.getTaskUsage(task),
        deps.stateStore.listUserQuestions({ taskId }),
      ]);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      const sessionInfo = await buildTaskSessions(deps.stateStore, task, snapshot, runs, gates);
      // Tasks saved before sessions existed: tell the UI which session each run belongs to.
      const runsWithSessions = runs.map((run) =>
        run.sessionId ? run : sessionInfo.sessionByRunId[run.id] ? { ...run, sessionId: sessionInfo.sessionByRunId[run.id] } : run,
      );
      return jsonResponse({
        task,
        factoryResolution: task.factoryResolution ?? null,
        runs: runsWithSessions,
        stages: summarizeTaskStages(runs, task.scopeStack),
        sessions: sessionInfo.sessions,
        ...(sessionInfo.foremanRunId ? { foremanRunId: sessionInfo.foremanRunId } : {}),
        gates,
        questions,
        events,
        scores,
        missingScores,
        ...usage,
        ...(snapshot ? { blueprintGraph: buildBlueprintGraph(snapshot.compiledIr) } : {}),
      });
    }

    const taskSessionsMatch = pathname.match(/^\/api(?:\/v1)?\/tasks\/([^/]+)\/sessions$/);
    if (taskSessionsMatch && req.method === "GET") {
      const taskId = decodeURIComponent(taskSessionsMatch[1]!);
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);
      const [runs, gates] = await Promise.all([
        deps.stateStore.listRunsForTask(taskId),
        deps.stateStore.listGatesForTask(taskId),
      ]);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      const sessionInfo = await buildTaskSessions(deps.stateStore, task, snapshot, runs, gates);
      return jsonResponse({
        sessions: sessionInfo.sessions,
        ...(sessionInfo.foremanRunId ? { foremanRunId: sessionInfo.foremanRunId } : {}),
      });
    }

    const sessionMatch = pathname.match(/^\/api(?:\/v1)?\/sessions\/([^/]+)$/);
    if (sessionMatch && req.method === "GET") {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      const stored = await deps.stateStore.getSession(sessionId);
      let session = stored;
      let runs: RunRecord[] = [];
      if (session) {
        runs = (await deps.stateStore.listRunsForTask(session.taskId)).filter(
          (run) => run.sessionId === session!.id,
        );
      } else if (sessionId.startsWith("sess-derived-")) {
        // A session rebuilt for a task saved before sessions existed.
        const tasks = await deps.stateStore.listTasks(500);
        for (const task of tasks) {
          const taskRuns = await deps.stateStore.listRunsForTask(task.id);
          const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
          const derived = deriveTaskSessions(taskRuns, {
            taskId: task.id,
            ...(snapshot ? { rootWorker: snapshot.compiledIr.foreman } : {}),
          });
          const found = derived.sessions.find((candidate) => candidate.id === sessionId);
          if (found) {
            session = found;
            runs = taskRuns.filter((run) => derived.sessionByRunId[run.id] === sessionId);
            break;
          }
        }
      }
      if (!session) return jsonResponse({ error: `Session '${sessionId}' not found.` }, 404);
      {
        const authz = await authorizeTask(session.taskId, false);
        if (!authz.ok) return authz.response;
      }
      const gates = (await deps.stateStore.listGatesForTask(session.taskId)).filter((gate) =>
        runs.some((run) => run.id === gate.runId),
      );
      const questions = (await deps.stateStore.listUserQuestions({ taskId: session.taskId })).filter(
        (question) => question.runId !== undefined && runs.some((run) => run.id === question.runId),
      );
      const events = (await deps.stateStore.listEvents({ taskId: session.taskId })).filter((event) =>
        event.runId ? runs.some((run) => run.id === event.runId) : false,
      );
      return jsonResponse({ session, runs, gates, questions, events });
    }

    const taskFactoryMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/factory$/);
    if (taskFactoryMatch && req.method === "GET") {
      const taskId = decodeURIComponent(taskFactoryMatch[1]!);
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      if (!snapshot) {
        return jsonResponse({ error: `Factory snapshot '${task.snapshotId}' not found.` }, 404);
      }
      const filesAvailable = Array.isArray(snapshot.files) && snapshot.files.length > 0;
      const edit = buildEditMeta(task.factorySource, filesAvailable, principal);
      return jsonResponse(
        buildRunFactoryPayload(
          snapshot,
          task.factorySource,
          currentFactory,
          edit,
          task.factoryResolution,
        ),
      );
    }

    const taskFactoryActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/factory\/(validate|pr)$/);
    if (taskFactoryActionMatch && req.method === "POST") {
      const taskId = decodeURIComponent(taskFactoryActionMatch[1]!);
      const action = taskFactoryActionMatch[2] as "validate" | "pr";
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      if (!snapshot) {
        return jsonResponse({ error: `Factory snapshot '${task.snapshotId}' not found.` }, 404);
      }
      return handleRunFactoryAction(
        { snapshot, factorySource: task.factorySource },
        action,
        req,
        principal,
      );
    }

    const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(cancel|retry)$/);
    if (taskActionMatch && req.method === "POST") {
      const taskId = decodeURIComponent(taskActionMatch[1]!);
      if (!(await deps.stateStore.getTask(taskId))) {
        return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);
      }
      let budget: TaskBudget | undefined;
      try {
        const text = await req.text();
        budget = text.trim() ? parseTaskBudget((JSON.parse(text) as { budget?: unknown }).budget) : undefined;
      } catch (err) {
        const error = err instanceof SyntaxError ? "Invalid JSON body." : (err as Error).message;
        return jsonResponse({ error }, 400);
      }

      try {
        if (taskActionMatch[2] === "cancel") {
          const task = await deps.orchestrator.stopTask(taskId);
          eventBus.publish({ type: "task_updated", taskId, payload: task });
          return jsonResponse({ task }, 202);
        }
        const task = await deps.orchestrator.retryTask(taskId, { budget });
        eventBus.publish({ type: "task_updated", taskId, payload: task });
        if (url.searchParams.get("sync") === "true") {
          return jsonResponse(await executeTaskAndBroadcast(taskId));
        }
        executeTaskInBackground(taskId);
        return jsonResponse({ task }, 202);
      } catch (err) {
        if (!(err instanceof TaskConflictError)) throw err;
        return jsonResponse({ error: err.message, code: err.code }, 409);
      }
    }

    if (pathname === "/api/gates" && req.method === "GET") {
      const includeAll = url.searchParams.get("all") === "true";
      let tasks = await deps.stateStore.listTasks(100);
      if (isAuthEnforced) {
        const allowedTasks: TaskRecord[] = [];
        for (const task of tasks) {
          if (await canReadTaskRecord(task)) allowedTasks.push(task);
        }
        tasks = allowedTasks;
      }
      const taskMap = new Map(tasks.map((t) => [t.id, t]));

      let gates: GateRecord[];
      if (includeAll || isAuthEnforced) {
        const nested = await Promise.all(
          tasks.map((t) => deps.stateStore.listGatesForTask(t.id)),
        );
        gates = nested.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      } else {
        gates = await deps.stateStore.listOpenGates();
      }
      if (isAuthEnforced && !includeAll) gates = gates.filter((gate) => gate.status === "open");

      const enriched = await Promise.all(
        gates.map(async (gate) => {
          const task = taskMap.get(gate.taskId) ?? (await deps.stateStore.getTask(gate.taskId));
          const runs = await deps.stateStore.listRunsForTask(gate.taskId);
          const run: RunRecord | undefined = runs.find((r) => r.id === gate.runId);
          return {
            gate,
            taskPrompt: task?.prompt ?? "",
            taskStatus: task?.status ?? "unknown",
            stageOutput:
              run?.outputs && typeof run.outputs.summary === "string"
                ? run.outputs.summary
                : undefined,
          };
        }),
      );

      return jsonResponse({ gates: enriched });
    }

    const gateRespondMatch = pathname.match(/^\/api\/gates\/([^/]+)\/respond$/);
    if (gateRespondMatch && req.method === "POST") {
      const gateId = decodeURIComponent(gateRespondMatch[1]!);
      const gateRecord = await deps.stateStore.getGate(gateId);
      if (!gateRecord) return jsonResponse({ error: `Gate '${gateId}' not found.` }, 404);
      {
        const authz = await authorizeTask(gateRecord.taskId, true);
        if (!authz.ok) return authz.response;
      }
      let body: { answer?: string; note?: string; answeredBy?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const answer = body.answer?.trim();
      if (!answer) {
        return jsonResponse({ error: "Field 'answer' is required." }, 400);
      }

      try {
        const answeredGate = await deps.orchestrator.respondToGate(gateId, {
          answer,
          ...(body.note?.trim() ? { note: body.note.trim() } : {}),
          answeredBy: getAuthor(body.answeredBy) ?? "web-reviewer",
        });

        const parentTask = await deps.stateStore.getTask(answeredGate.taskId);
        eventBus.publish({
          type: "gate_answered",
          taskId: answeredGate.taskId,
          ...(parentTask?.workspaceId ? { workspaceId: parentTask.workspaceId } : {}),
          payload: answeredGate,
        });

        if (url.searchParams.get("sync") === "false") {
          executeTaskInBackground(answeredGate.taskId);
          return jsonResponse({ gate: answeredGate }, 202);
        }
        const outcome = await executeTaskAndBroadcast(answeredGate.taskId);
        return jsonResponse({
          gate: answeredGate,
          ...outcome,
        });
      } catch (err) {
        if (err instanceof TaskConflictError) {
          const gate = await deps.stateStore.getGate(gateId);
          return jsonResponse({ error: err.message, code: err.code, gate }, 409);
        }
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("not found") ? 404 : 400;
        return jsonResponse({ error: msg }, status);
      }
    }

    if (pathname === "/api/questions" && req.method === "GET") {
      const statusParam = url.searchParams.get("status");
      const status = statusParam === "answered" || statusParam === "open" ? statusParam : "open";
      const runId = url.searchParams.get("runId") ?? undefined;
      const taskId = url.searchParams.get("taskId") ?? undefined;
      const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
      let questions = await deps.stateStore.listUserQuestions({
        ...(runId ? { runId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(statusParam === "all" ? {} : { status }),
      });
      if (isAuthEnforced) {
        const allowedQuestions: UserQuestionRecord[] = [];
        for (const question of questions) {
          if (question.workspaceId) {
            if (question.userId && question.userId !== principalUserId) continue;
            const workspace = await deps.stateStore.getWorkspace(question.workspaceId);
            if (workspace && await tenancyService.canReadWorkspace(principalUserId ?? "", workspace)) allowedQuestions.push(question);
          } else if (question.taskId) {
            const task = await deps.stateStore.getTask(question.taskId);
            if (task && await canReadTaskRecord(task)) allowedQuestions.push(question);
          } else if (question.runId) {
            const run = await deps.stateStore.getRun(question.runId);
            if (run && await canReadRunRecord(run)) allowedQuestions.push(question);
          }
        }
        questions = allowedQuestions;
      }
      return jsonResponse({ questions });
    }

    const questionAnswerMatch = pathname.match(/^\/api\/questions\/([^/]+)\/answer$/);
    if (questionAnswerMatch && req.method === "POST") {
      const questionId = decodeURIComponent(questionAnswerMatch[1]!);
      const existing = await deps.stateStore.getUserQuestion(questionId);
      if (!existing) {
        return jsonResponse({ error: `Question '${questionId}' not found.` }, 404);
      }
      if (isAuthEnforced) {
        if (existing.userId && existing.userId !== principalUserId) {
          return jsonResponse({ error: "This question belongs to another user's private Factory Manager context." }, 403);
        }
        if (existing.workspaceId) {
          const authz = await authorizeWorkspace(existing.workspaceId, "write");
          if (!authz.ok) return authz.response;
        } else if (existing.taskId) {
          const authz = await authorizeTask(existing.taskId, true);
          if (!authz.ok) return authz.response;
        } else if (existing.runId) {
          const authz = await authorizeRun(existing.runId, true);
          if (!authz.ok) return authz.response;
        }
      }
      if (existing.status !== "open") {
        return jsonResponse(
          { error: `Question '${questionId}' has already been answered.`, question: existing },
          409,
        );
      }
      let body: { answers?: unknown; answeredBy?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      let answers: UserQuestionAnswer[];
      try {
        answers = parseUserQuestionAnswers(existing.questions, body.answers);
      } catch (err) {
        if (err instanceof UserQuestionValidationError) {
          return jsonResponse({ error: err.message }, 400);
        }
        throw err;
      }

      const answeredAt = new Date().toISOString();
      const saved = await deps.stateStore.answerUserQuestion(questionId, {
        answers,
        answeredBy: getAuthor(body.answeredBy) ?? "web-reviewer",
        answeredAt,
      });
      if (!saved) {
        const latest = await deps.stateStore.getUserQuestion(questionId);
        return jsonResponse(
          { error: `Question '${questionId}' has already been answered.`, question: latest },
          409,
        );
      }
      const updated: UserQuestionRecord = (await deps.stateStore.getUserQuestion(questionId))!;
      eventBus.publish({
        type: "question_answered",
        ...(updated.taskId ? { taskId: updated.taskId } : {}),
        ...(updated.runId ? { runId: updated.runId } : {}),
        ...(updated.workspaceId ? { workspaceId: updated.workspaceId } : {}),
        payload: updated,
      });
      return jsonResponse({ question: updated });
    }

    if (pathname === "/api/automations" && req.method === "GET") {
      return jsonResponse({
        automations: Object.values(currentFactory.automations),
        webhooks: Object.values(currentFactory.webhooks),
      });
    }

    const triggerMatch = pathname.match(/^\/api\/automations\/([^/]+)\/trigger$/);
    if (triggerMatch && req.method === "POST") {
      const name = decodeURIComponent(triggerMatch[1]!);
      let payload: Record<string, unknown> = {};
      try {
        const text = await req.text();
        if (text.trim()) payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }
      try {
        const result = await dispatcher.triggerByName(name, payload);
        return jsonResponse(result, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("Unknown automation") ? 404 : 400);
      }
    }

    if (pathname === "/api/scores" && req.method === "GET") {
      const taskIdParam = url.searchParams.get("taskId");
      let tasks = taskIdParam
        ? ([await deps.stateStore.getTask(taskIdParam)].filter(Boolean) as TaskRecord[])
        : await deps.stateStore.listTasks(100);
      if (isAuthEnforced) {
        const allowedTasks: TaskRecord[] = [];
        for (const task of tasks) {
          if (await canReadTaskRecord(task)) allowedTasks.push(task);
        }
        tasks = allowedTasks;
      }

      const rows: Array<{ score: ScoreRecord; taskPrompt: string }> = [];
      const missingRows: Array<{ missing: MissingScoreRecord; taskPrompt: string }> = [];
      for (const task of tasks) {
        const scores = await deps.stateStore.listScoresForTask(task.id);
        for (const score of scores) {
          rows.push({ score, taskPrompt: task.prompt });
        }
        for (const missing of await deps.stateStore.listMissingScores({ taskId: task.id })) {
          missingRows.push({ missing, taskPrompt: task.prompt });
        }
      }

      const total = rows.length;
      const passed = rows.filter((r) => r.score.passed).length;
      const avgScore =
        total > 0 ? rows.reduce((sum, r) => sum + r.score.score, 0) / total : null;

      return jsonResponse({
        scores: rows,
        missingScores: missingRows,
        summary: {
          total,
          passed,
          failed: total - passed,
          passRate: total > 0 ? passed / total : null,
          avgScore,
          unscored: missingRows.length,
        },
      });
    }

    // === Factory Manager Workspaces API (/api/v1/workspaces) ===
    if (pathname === "/api/v1/workspaces" || pathname.startsWith("/api/v1/workspaces/")) {
      if (!coordinatorEnabled) {
        return jsonResponse({ error: "Factory Manager is disabled on this server." }, 404);
      }

      // Team/org members are the invite pool for a workspace; explicit membership remains the access boundary.
      const inviteCandidatesMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/invite-candidates$/);
      if (inviteCandidatesMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(inviteCandidatesMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        if (workspace.kind === "personal") {
          return jsonResponse({ error: "Personal spaces have no invite candidates." }, 400);
        }
        const authz = await authorizeWorkspace(workspaceId, "read");
        if (!authz.ok) return authz.response;
        const members = await deps.stateStore.tenancy!.listWorkspaceMembers(workspaceId);
        const memberIds = new Set(members.map((m) => m.userId));
        let poolUserIds: Array<{ userId: string; role?: string }> = [];
        if (workspace.teamId) {
          const teamMembers = await deps.stateStore.tenancy!.listTeamMembers(workspace.teamId);
          poolUserIds = teamMembers.map((m) => ({ userId: m.userId, role: m.role }));
        } else if (workspace.organizationId) {
          const orgMembers = await deps.stateStore.tenancy!.listOrganizationMembers(workspace.organizationId);
          poolUserIds = orgMembers.map((m) => ({ userId: m.userId, role: m.role }));
        }
        const allUsers = await deps.stateStore.auth?.listUsers() ?? [];
        const userById = new Map(allUsers.map((u) => [u.id, u]));
        const candidates = poolUserIds
          .filter((entry) => !memberIds.has(entry.userId))
          .map((entry) => {
            const user = userById.get(entry.userId);
            return {
              userId: entry.userId,
              name: user?.name ?? entry.userId,
              email: user?.email ?? "",
              ...(entry.role ? { sourceRole: entry.role } : {}),
            };
          });
        return jsonResponse({ candidates, source: workspace.teamId ? "team" : workspace.organizationId ? "organization" : "none" });
      }

      // Workspace membership management (metadata only; content access still requires explicit membership).
      const workspaceMembersMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/members(?:\/([^/]+))?$/);
      if (workspaceMembersMatch) {
        const workspaceId = decodeURIComponent(workspaceMembersMatch[1]!);
        const targetUserId = workspaceMembersMatch[2] ? decodeURIComponent(workspaceMembersMatch[2]) : undefined;
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        const requesterRole = isAuthEnforced && principalUserId
          ? await tenancyService.workspaceRole(principalUserId, workspace)
          : "owner";
        const isWorkspaceOwner = workspace.kind === "personal"
          ? (principalUserId ? workspace.ownerUserId === principalUserId : true)
          : requesterRole === "owner";
        const canManageMembers = !isAuthEnforced || isInstanceAdmin || (workspace.kind !== "personal" && isWorkspaceOwner);
        if (req.method === "GET" && !targetUserId) {
          if (isAuthEnforced) {
            if (workspace.kind === "personal") {
              if (!isWorkspaceOwner) return jsonResponse({ error: "Personal spaces are visible only to their owner." }, 403);
            } else if (!requesterRole && !isInstanceAdmin) {
              return jsonResponse({ error: "Forbidden: workspace membership required." }, 403);
            }
          }
          return jsonResponse({
            members: await enrichMembers(await deps.stateStore.tenancy!.listWorkspaceMembers(workspaceId)),
          });
        }
        const selfWorkspaceLeave =
          req.method === "DELETE" &&
          workspace.kind !== "personal" &&
          Boolean(targetUserId && principalUserId && targetUserId === principalUserId);
        if (!canManageMembers && !selfWorkspaceLeave) {
          return jsonResponse({ error: "Forbidden: only the workspace owner can manage members." }, 403);
        }
        if (workspace.kind === "personal") {
          return jsonResponse({ error: "Personal spaces have no member management." }, 400);
        }
        if (!targetUserId && req.method === "POST") {
          let body: { userId?: unknown; email?: unknown; role?: unknown } = {};
          try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
          const user = await lookupUserForMembership(body);
          if (!user) return jsonResponse({ error: "User not found." }, 404);
          const role = body.role === undefined ? "viewer" : body.role;
          if (!isWorkspaceRole(role)) return jsonResponse({ error: "Role must be 'owner', 'editor' or 'viewer'." }, 400);
          const member = await deps.stateStore.tenancy!.addWorkspaceMember(workspaceId, user.id, role);
          return jsonResponse({ member }, 201);
        }
        if (targetUserId && (req.method === "PATCH" || req.method === "PUT")) {
          let body: { role?: unknown } = {};
          try { body = (await req.json()) as typeof body; } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
          if (!isWorkspaceRole(body.role)) return jsonResponse({ error: "Role must be 'owner', 'editor' or 'viewer'." }, 400);
          const existing = await deps.stateStore.tenancy!.getWorkspaceMember(workspaceId, targetUserId);
          if (!existing) return jsonResponse({ error: "Workspace member not found." }, 404);
          if (existing.role === "owner" && body.role !== "owner") {
            const owners = (await deps.stateStore.tenancy!.listWorkspaceMembers(workspaceId)).filter((m) => m.role === "owner");
            if (owners.length <= 1) return jsonResponse({ error: "At least one workspace owner is required." }, 400);
          }
          const member = await deps.stateStore.tenancy!.updateWorkspaceMember(workspaceId, targetUserId, body.role);
          return jsonResponse({ member });
        }
        if (targetUserId && req.method === "DELETE") {
          const existing = await deps.stateStore.tenancy!.getWorkspaceMember(workspaceId, targetUserId);
          if (!existing) return jsonResponse({ error: "Workspace member not found." }, 404);
          if (existing.role === "owner" || targetUserId === workspace.ownerUserId) {
            const owners = (await deps.stateStore.tenancy!.listWorkspaceMembers(workspaceId)).filter((m) => m.role === "owner");
            if (owners.length <= 1 || targetUserId === workspace.ownerUserId) {
              return jsonResponse({ error: "The workspace owner cannot be removed." }, 400);
            }
          }
          await deps.stateStore.tenancy!.removeWorkspaceMember(workspaceId, targetUserId);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }

      // Enforce explicit workspace membership/role on every /api/v1/workspaces/:id sub-route.
      const workspacePathMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)(?:\/.*)?$/);
      if (workspacePathMatch && !/\/context$/.test(pathname)) {
        const workspaceId = decodeURIComponent(workspacePathMatch[1]!);
        const authz = await authorizeWorkspace(
          workspaceId,
          req.method === "GET" ? "read" : "write",
        );
        if (!authz.ok) return authz.response;
      }

      // Per-(user, workspace) private Factory Manager context: preferences and rolling summary.
      const workspaceContextMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/context$/);
      if (workspaceContextMatch) {
        const workspaceId = decodeURIComponent(workspaceContextMatch[1]!);
        const contextAuthz = await authorizeWorkspace(workspaceId, "read");
        if (!contextAuthz.ok) return contextAuthz.response;
        const workspace = contextAuthz.workspace;
        if (workspace.status === "archived" && req.method !== "GET") {
          return jsonResponse({ error: "Cannot change context of an archived workspace." }, 409);
        }
        const contextUserId = privateContextUserId();
        if (req.method === "GET") {
          const existing = await deps.stateStore.getWorkspaceUserContext?.(workspaceId, contextUserId);
          const context = existing ?? {
            workspaceId,
            userId: contextUserId,
            preferences: {},
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          };
          return jsonResponse({ context });
        }
        if (req.method === "PATCH" || req.method === "PUT") {
          let body: { preferences?: unknown } = {};
          try {
            body = (await req.json()) as typeof body;
          } catch {
            return jsonResponse({ error: "Invalid JSON body." }, 400);
          }
          if (body.preferences === undefined || typeof body.preferences !== "object" || body.preferences === null || Array.isArray(body.preferences)) {
            return jsonResponse({ error: "Field 'preferences' must be an object." }, 400);
          }
          const sanitized: Record<string, unknown> = {};
          const entries = Object.entries(body.preferences as Record<string, unknown>);
          if (entries.length > 40) {
            return jsonResponse({ error: "Too many preference keys." }, 400);
          }
          for (const [key, value] of entries) {
            if (!key.trim() || key.length > 64) {
              return jsonResponse({ error: "Preference keys must be 1-64 characters." }, 400);
            }
            if (typeof value === "string") {
              sanitized[key] = await redactWorkspaceText(value.slice(0, 4_000));
            } else if (
              typeof value === "boolean" ||
              value === null ||
              (typeof value === "number" && Number.isFinite(value))
            ) {
              sanitized[key] = value;
            } else {
              return jsonResponse({ error: `Preference '${key}' must be a string, number, boolean or null.` }, 400);
            }
          }
          if (!deps.stateStore.saveWorkspaceUserContext) {
            return jsonResponse({ error: "Workspace context storage is unavailable." }, 501);
          }
          const context = await deps.stateStore.saveWorkspaceUserContext(workspaceId, contextUserId, {
            preferences: sanitized,
          });
          return jsonResponse({ context });
        }
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }

      const workspaceEffectiveFactoryMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/effective-factory$/,
      );
      if (workspaceEffectiveFactoryMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceEffectiveFactoryMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        const effectiveFactory = await resolveWorkspaceEffectiveFactory({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
          workspace,
        });
        return jsonResponse({ workspaceId, effectiveFactory });
      }

      if (pathname === "/api/v1/workspaces" && req.method === "GET") {
        const statusRaw = url.searchParams.get("status");
        let statuses: WorkspaceStatus[] | undefined;
        if (statusRaw !== null && statusRaw.trim() !== "") {
          const parsed = statusRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const s of parsed) {
            if (!WORKSPACE_STATUSES.has(s as WorkspaceStatus)) {
              return jsonResponse(
                { error: `Invalid workspace status '${s}'. Expected one of: active, paused, archived.` },
                400,
              );
            }
          }
          statuses = parsed as WorkspaceStatus[];
        }
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
        const kindRaw = url.searchParams.get("kind");
        const kind: WorkspaceKind | undefined = kindRaw === "personal" || kindRaw === "shared" ? kindRaw : undefined;
        if (kindRaw && !kind) {
          return jsonResponse({ error: "Field 'kind' must be 'personal' or 'shared'." }, 400);
        }
        const listFilter = {
          ...(statuses ? { status: statuses } : {}),
          ...(kind ? { kind } : {}),
          ...(url.searchParams.get("organizationId") ? { organizationId: url.searchParams.get("organizationId")! } : {}),
          ...(url.searchParams.get("teamId") ? { teamId: url.searchParams.get("teamId")! } : {}),
          limit,
        };
        let listedWorkspaces = await deps.stateStore.listWorkspaces(listFilter);
        if (isAuthEnforced) {
          const memberships = principalUserId ? await tenancyService.getMemberships(principalUserId) : { organizations: [], teams: [], workspaces: [] };
          listedWorkspaces = listedWorkspaces.filter((workspace) => {
            if (workspace.kind === "personal") return workspace.ownerUserId === principalUserId;
            return tenancyService.workspaceRoleFromMemberships(principalUserId ?? "", workspace, memberships) !== null;
          });
        }
        const [workspaces, allOpenGates] = await Promise.all([
          Promise.resolve(listedWorkspaces),
          deps.stateStore.listOpenGates(),
        ]);

        const items: WorkspaceSummaryItem[] = await Promise.all(
          workspaces.map(async (workspace) => {
            const [runs, tasks] = await Promise.all([
              deps.stateStore.listRuns({ workspaceId: workspace.id, limit: 200 }),
              deps.stateStore.listTasksForWorkspace(workspace.id, 200),
            ]);
            const taskIds = new Set(tasks.map((t) => t.id));
            const runIds = new Set(runs.map((r) => r.id));
            const activeRunsCount = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status)).length;
            const activeTasksCount = tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
            const openGatesCount = allOpenGates.filter(
              (g) => taskIds.has(g.taskId) || runIds.has(g.runId),
            ).length;
            const effectiveFactory = await resolveWorkspaceEffectiveFactory({
              stateStore: deps.stateStore,
              instanceFactory: currentFactory,
              workspace,
            });
            return {
              workspace: publicWorkspace(workspace),
              activeRunsCount,
              activeTasksCount,
              openGatesCount,
              effectiveFactory,
            };
          }),
        );
        return jsonResponse({ workspaces: items });
      }

      if (pathname === "/api/v1/workspaces" && req.method === "POST") {
        let body: {
          name?: unknown;
          goal?: unknown;
          instructions?: unknown;
          repos?: unknown;
          factoryChoice?: unknown;
          factoryName?: unknown;
          organizationId?: unknown;
          teamId?: unknown;
          kind?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.name !== "string" || !body.name.trim()) {
          return jsonResponse({ error: "Field 'name' is required." }, 400);
        }
        if (body.goal !== undefined && typeof body.goal !== "string") {
          return jsonResponse({ error: "Field 'goal' must be a string." }, 400);
        }
        if (body.instructions !== undefined && typeof body.instructions !== "string") {
          return jsonResponse({ error: "Field 'instructions' must be a string." }, 400);
        }
        if (body.factoryName !== undefined && typeof body.factoryName !== "string") {
          return jsonResponse({ error: "Field 'factoryName' must be a string." }, 400);
        }
        const factoryChoice = (body.factoryChoice ?? "auto") as WorkspaceFactoryChoice;
        if (
          typeof factoryChoice !== "string" ||
          !WORKSPACE_FACTORY_CHOICES.has(factoryChoice as WorkspaceFactoryChoice)
        ) {
          return jsonResponse(
            { error: "Field 'factoryChoice' must be one of: auto, repo, server." },
            400,
          );
        }

        let repos: RunRepoSpec[] = [];
        if (body.repos !== undefined) {
          const validated = validateWorkspaceRepos(body.repos);
          if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
          repos = validated.repos;
        }

        const now = new Date().toISOString();
        const goal =
          typeof body.goal === "string" && body.goal.trim()
            ? await redactWorkspaceText(body.goal.trim())
            : undefined;
        const instructions =
          typeof body.instructions === "string" && body.instructions.trim()
            ? await redactWorkspaceText(body.instructions.trim())
            : undefined;

        if (body.kind !== undefined && body.kind !== "shared") {
          return jsonResponse(
            { error: "Personal spaces are created automatically and cannot be created through this endpoint." },
            400,
          );
        }
        let organizationId = typeof body.organizationId === "string" && body.organizationId.trim()
          ? body.organizationId.trim()
          : undefined;
        let teamId = typeof body.teamId === "string" && body.teamId.trim()
          ? body.teamId.trim()
          : undefined;
        let ownerUserId: string | undefined;
        if (isAuthEnforced) {
          if (!principalUserId) return jsonResponse({ error: "Authentication required." }, 401);
          ownerUserId = principalUserId;
          const userOrgs = await deps.stateStore.tenancy?.listOrganizationMembershipsForUser(principalUserId) ?? [];
          if (organizationId) {
            const org = await deps.stateStore.tenancy?.getOrganization(organizationId);
            if (!org) return jsonResponse({ error: "Organization not found." }, 404);
            const orgRole = await getOrgRole(organizationId);
            if (!orgRole && !isInstanceAdmin) {
              return jsonResponse({ error: "Forbidden: you are not a member of this organization." }, 403);
            }
          } else if (userOrgs.length > 0) {
            const preferred = userOrgs.find((m) => m.organizationId === DEFAULT_ORGANIZATION_ID) ?? userOrgs[0]!;
            organizationId = preferred.organizationId;
          } else {
            const orgName = `${principal?.name || principal?.email || "User"}'s Organization`;
            const baseSlug = slugifyOrganizationName(orgName);
            let slug = baseSlug;
            for (let attempt = 1; attempt < 100; attempt++) {
              if (!(await deps.stateStore.tenancy?.getOrganizationBySlug(slug))) break;
              slug = `${baseSlug}-${attempt + 1}`;
            }
            const createdOrg = await deps.stateStore.tenancy!.createOrganization({ name: orgName, slug });
            await deps.stateStore.tenancy!.addOrganizationMember(createdOrg.id, principalUserId, "owner");
            const team = await deps.stateStore.tenancy!.createTeam({ name: "General", organizationId: createdOrg.id });
            await deps.stateStore.tenancy!.addTeamMember(team.id, principalUserId, "admin");
            organizationId = createdOrg.id;
          }
          if (teamId) {
            const team = await deps.stateStore.tenancy?.getTeam(teamId);
            if (!team) return jsonResponse({ error: "Team not found." }, 404);
            if (team.organizationId !== organizationId) {
              return jsonResponse({ error: "Team does not belong to the selected organization." }, 400);
            }
            const teamMember = await deps.stateStore.tenancy!.getTeamMember(team.id, principalUserId);
            const orgAdmin = organizationRoleCanManage(await getOrgRole(team.organizationId));
            if (!teamMember && !orgAdmin && !isInstanceAdmin) {
              return jsonResponse({ error: "Forbidden: you are not a member of this team." }, 403);
            }
          }
        } else if (organizationId) {
          const org = await deps.stateStore.tenancy?.getOrganization(organizationId);
          if (!org) return jsonResponse({ error: "Organization not found." }, 404);
        }

        const workspace = await deps.stateStore.createWorkspace({
          id: `ws-${randomUUID().slice(0, 8)}`,
          name: body.name.trim(),
          ...(organizationId ? { organizationId } : {}),
          ...(teamId ? { teamId } : {}),
          ...(ownerUserId ? { ownerUserId } : {}),
          kind: "shared",
          ...(goal !== undefined ? { goal } : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          factoryChoice,
          factoryName:
            typeof body.factoryName === "string" && body.factoryName.trim()
              ? body.factoryName.trim()
              : currentFactory.name,
          repos,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        if (isAuthEnforced && ownerUserId) {
          await deps.stateStore.tenancy!.addWorkspaceMember(workspace.id, ownerUserId, "owner");
        }

        const publicCreated = publicWorkspace(workspace);
        eventBus.publish({
          type: "workspace_updated",
          workspaceId: workspace.id,
          payload: publicCreated,
        });
        return jsonResponse({ workspace: publicCreated }, 201);
      }

      const workspaceMessagesMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/messages$/);
      if (workspaceMessagesMatch && req.method === "POST") {
        const workspaceId = decodeURIComponent(workspaceMessagesMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        if (workspace.status === "archived") {
          return jsonResponse(
            { error: "Cannot post messages to an archived workspace." },
            409,
          );
        }

        let body: { content?: unknown; author?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (typeof body.content !== "string" || !body.content.trim()) {
          return jsonResponse({ error: "Field 'content' is required." }, 400);
        }
        if (body.author !== undefined && typeof body.author !== "string") {
          return jsonResponse({ error: "Field 'author' must be a string." }, 400);
        }

        const now = new Date().toISOString();
        const redactedContent = await redactWorkspaceText(body.content.trim());
        const author = getAuthor(typeof body.author === "string" ? body.author : undefined);

        const privateUserId = isAuthEnforced ? principalUserId : undefined;
        const message = await deps.stateStore.appendWorkspaceMessage({
          workspaceId,
          role: "user",
          content: redactedContent,
          ...(privateUserId ? { userId: privateUserId } : {}),
          createdAt: now,
        });

        const event = await deps.stateStore.enqueueCoordinatorEvent({
          workspaceId,
          kind: "user_message",
          dedupeKey: `user_message:${message.id}`,
          ...(privateUserId ? { userId: privateUserId } : {}),
          payload: {
            messageId: message.id,
            seq: message.seq,
            ...(author ? { author } : {}),
            content: redactedContent,
          },
          availableAt: now,
          createdAt: now,
        });

        eventBus.publish({
          type: "workspace_message_updated",
          workspaceId,
          seq: message.seq,
          payload: message,
        });

        // User messages wake the coordinator immediately (0ms debounce delay).
        deps.coordinatorLoop?.wake(0);

        return jsonResponse({ message, event }, 202);
      }

      const workspaceAttachMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/attach$/);
      if (workspaceAttachMatch && req.method === "POST") {
        const workspaceId = decodeURIComponent(workspaceAttachMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        let body: { runId?: unknown; taskId?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        const runId = typeof body.runId === "string" ? body.runId.trim() : "";
        const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
        if (!runId && !taskId) {
          return jsonResponse({ error: "At least one of 'runId' or 'taskId' is required." }, 400);
        }

        let attachedRun: RunRecord | undefined;
        let attachedTask: TaskRecord | undefined;

        if (runId) {
          const updatedRun = await deps.stateStore.attachRunToWorkspace(runId, workspaceId);
          if (!updatedRun) {
            return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
          }
          attachedRun = updatedRun;
          eventBus.publish({
            type: "run_updated",
            runId: updatedRun.id,
            workspaceId,
            payload: updatedRun,
          });
        }

        if (taskId) {
          const updatedTask = await deps.stateStore.attachTaskToWorkspace(taskId, workspaceId);
          if (!updatedTask) {
            return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);
          }
          attachedTask = updatedTask;
          eventBus.publish({
            type: "task_updated",
            taskId: updatedTask.id,
            workspaceId,
            payload: updatedTask,
          });
        }

        const publicAttached = publicWorkspace(workspace);
        eventBus.publish({
          type: "workspace_updated",
          workspaceId,
          payload: publicAttached,
        });

        return jsonResponse({
          workspace: publicAttached,
          ...(attachedRun ? { run: attachedRun } : {}),
          ...(attachedTask ? { task: attachedTask } : {}),
        });
      }

      const workspaceStreamMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/stream$/);
      if (workspaceStreamMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceStreamMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        const headerLastId = req.headers.get("last-event-id");
        const afterSeqRaw = url.searchParams.get("afterSeq") ?? headerLastId;
        const afterSeqParsed = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
        const afterSeq =
          afterSeqParsed !== undefined && Number.isFinite(afterSeqParsed)
            ? afterSeqParsed
            : undefined;
        const streamUserId = isAuthEnforced ? principalUserId : undefined;
        const backlog = await deps.stateStore.listWorkspaceMessages(workspaceId, {
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(streamUserId ? { userId: streamUserId } : {}),
          limit: 200,
        });

        const encoder = new TextEncoder();
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (msg: LiveStreamMessage) => {
              if (msg.workspaceId && msg.workspaceId !== workspaceId) return;
              if (isAuthEnforced && msg.type === "workspace_message_updated") {
                const payload = msg.payload as { userId?: string } | null;
                if (!principalUserId || payload?.userId !== principalUserId) return;
              }
              if (isAuthEnforced && (msg.type === "question_opened" || msg.type === "question_answered")) {
                const payload = msg.payload as { userId?: string } | null;
                if (payload?.userId && payload.userId !== principalUserId) return;
              }
              const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
              const payload = `${idLine}event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            };

            send({
              type: "connected",
              workspaceId,
              payload: { workspaceId, status: workspace.status },
              ts: new Date().toISOString(),
            });

            for (const msg of backlog) {
              send({
                type: "workspace_message_updated",
                workspaceId,
                seq: msg.seq,
                payload: msg,
                ts: msg.createdAt,
              });
            }

            unsubscribe = eventBus.subscribe((msg) => {
              if (msg.workspaceId !== workspaceId) return;
              send(msg);
            });
            heartbeat = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(": keep-alive\n\n"));
              } catch {
                if (heartbeat) clearInterval(heartbeat);
              }
            }, 15_000);
          },
          cancel() {
            unsubscribe?.();
            if (heartbeat) clearInterval(heartbeat);
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          },
        });
      }

      const workspaceSingleMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)$/);
      if (workspaceSingleMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceSingleMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        const messagesLimit = clampQueryLimit(
          url.searchParams.get("messagesLimit") ?? url.searchParams.get("limit"),
          100,
          200,
        );
        const afterSeqRaw = url.searchParams.get("afterSeq");
        const afterSeqParsed = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
        const afterSeq =
          afterSeqParsed !== undefined && Number.isFinite(afterSeqParsed)
            ? afterSeqParsed
            : undefined;

        const contextUserId = privateContextUserId();
        const [messages, runs, tasks, allOpenGates, allOpenQuestions, rawMembers, managerContext] = await Promise.all([
          deps.stateStore.listWorkspaceMessages(workspaceId, {
            limit: messagesLimit,
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(isAuthEnforced && principalUserId ? { userId: principalUserId } : {}),
          }),
          deps.stateStore.listRuns({ workspaceId, limit: 100 }),
          deps.stateStore.listTasksForWorkspace(workspaceId, 100),
          deps.stateStore.listOpenGates(),
          deps.stateStore.listUserQuestions({ status: "open" }),
          deps.stateStore.tenancy?.listWorkspaceMembers(workspaceId) ?? Promise.resolve([]),
          deps.stateStore.getWorkspaceUserContext?.(workspaceId, contextUserId) ?? Promise.resolve(null),
        ]);
        const members = await enrichMembers(rawMembers);
        const role = !isAuthEnforced
          ? "owner"
          : principalUserId
            ? await tenancyService.workspaceRole(principalUserId, workspace)
            : null;

        const taskIds = new Set(tasks.map((t) => t.id));
        const runIds = new Set(runs.map((r) => r.id));
        const gates = allOpenGates.filter((g) => taskIds.has(g.taskId) || runIds.has(g.runId));
        const questions = allOpenQuestions.filter(
          (q) =>
            (!isAuthEnforced || !q.userId || q.userId === principalUserId) &&
            ((q.workspaceId !== undefined && q.workspaceId === workspaceId) ||
              (q.taskId !== undefined && taskIds.has(q.taskId)) ||
              (q.runId !== undefined && runIds.has(q.runId))),
        );

        const effectiveFactory = await resolveWorkspaceEffectiveFactory({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
          workspace,
        });
        return jsonResponse({
          workspace: publicWorkspace(workspace),
          effectiveFactory,
          role,
          members,
          managerContext: managerContext ?? {
            workspaceId,
            userId: contextUserId,
            preferences: {},
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          },
          messages,
          runs,
          tasks,
          gates,
          questions,
        });
      }

      if (workspaceSingleMatch && req.method === "PATCH") {
        const workspaceId = decodeURIComponent(workspaceSingleMatch[1]!);
        const existing = await deps.stateStore.getWorkspace(workspaceId);
        if (!existing) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        let body: {
          name?: unknown;
          goal?: unknown;
          instructions?: unknown;
          repos?: unknown;
          factoryChoice?: unknown;
          status?: unknown;
          expectedVersion?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        const patch: WorkspaceUpdatePatch = {};
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !body.name.trim()) {
            return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
          }
          patch.name = body.name.trim();
        }
        if (body.goal !== undefined) {
          if (body.goal !== null && typeof body.goal !== "string") {
            return jsonResponse({ error: "Field 'goal' must be a string or null." }, 400);
          }
          patch.goal =
            typeof body.goal === "string" ? await redactWorkspaceText(body.goal) : null;
        }
        if (body.instructions !== undefined) {
          if (body.instructions !== null && typeof body.instructions !== "string") {
            return jsonResponse({ error: "Field 'instructions' must be a string or null." }, 400);
          }
          patch.instructions =
            typeof body.instructions === "string"
              ? await redactWorkspaceText(body.instructions)
              : null;
        }
        if (body.repos !== undefined) {
          const validated = validateWorkspaceRepos(body.repos);
          if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
          patch.repos = validated.repos;
        }
        if (body.factoryChoice !== undefined) {
          if (existing.kind === "personal") {
            return jsonResponse(
              { error: "Personal spaces use the instance default factory and cannot define their own." },
              400,
            );
          }
          if (
            typeof body.factoryChoice !== "string" ||
            !WORKSPACE_FACTORY_CHOICES.has(body.factoryChoice as WorkspaceFactoryChoice)
          ) {
            return jsonResponse(
              { error: "Field 'factoryChoice' must be one of: auto, repo, server." },
              400,
            );
          }
          patch.factoryChoice = body.factoryChoice as WorkspaceFactoryChoice;
        }
        if (body.status !== undefined) {
          if (
            typeof body.status !== "string" ||
            !WORKSPACE_STATUSES.has(body.status as WorkspaceStatus)
          ) {
            return jsonResponse(
              { error: "Field 'status' must be one of: active, paused, archived." },
              400,
            );
          }
          patch.status = body.status as WorkspaceStatus;
        }

        let expectedVersion: number | undefined;
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== "number" ||
            !Number.isInteger(body.expectedVersion) ||
            body.expectedVersion < 0
          ) {
            return jsonResponse(
              { error: "Field 'expectedVersion' must be a non-negative integer." },
              400,
            );
          }
          expectedVersion = body.expectedVersion;
        }

        const updated = await deps.stateStore.updateWorkspace(workspaceId, patch, expectedVersion);
        if (!updated) {
          const current = await deps.stateStore.getWorkspace(workspaceId);
          if (!current) {
            return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
          }
          return jsonResponse(
            {
              error: `Workspace '${workspaceId}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
              code: "WORKSPACE_VERSION_CONFLICT",
              currentVersion: current.version,
              workspace: publicWorkspace(current),
            },
            409,
          );
        }

        const publicUpdated = publicWorkspace(updated);
        eventBus.publish({
          type: "workspace_updated",
          workspaceId: updated.id,
          payload: publicUpdated,
        });
        return jsonResponse({ workspace: publicUpdated });
      }

      if (workspaceSingleMatch && req.method === "DELETE") {
        const workspaceId = decodeURIComponent(workspaceSingleMatch[1]!);
        const authz = await authorizeWorkspace(workspaceId, "manage");
        if (!authz.ok) return authz.response;
        if (authz.workspace.kind === "personal") {
          return jsonResponse({ error: "Personal spaces cannot be deleted." }, 400);
        }
        if (!deps.stateStore.deleteWorkspace) {
          return jsonResponse({ error: "Workspace deletion is not supported by this StateStore." }, 501);
        }
        await deps.stateStore.deleteWorkspace(workspaceId);
        return jsonResponse({ ok: true });
      }

      // === Promote Workspace to factory/ PR (/api/v1/workspaces/:id/promote-factory-pr) ===
      const workspacePromoteMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/promote-factory-pr$/,
      );
      if (workspacePromoteMatch && req.method === "POST") {
        const workspaceId = decodeURIComponent(workspacePromoteMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        let body: {
          repo?: unknown;
          dryRun?: unknown;
          title?: unknown;
          body?: unknown;
          allowConcurrentPr?: unknown;
        } = {};
        const rawBody = await req.text();
        if (rawBody.trim()) {
          try {
            body = JSON.parse(rawBody) as typeof body;
          } catch {
            return jsonResponse({ error: "Invalid JSON body." }, 400);
          }
        }

        if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
          return jsonResponse({ error: "Field 'dryRun' must be a boolean." }, 400);
        }
        if (body.title !== undefined && typeof body.title !== "string") {
          return jsonResponse({ error: "Field 'title' must be a string." }, 400);
        }
        if (body.body !== undefined && typeof body.body !== "string") {
          return jsonResponse({ error: "Field 'body' must be a string." }, 400);
        }
        if (body.allowConcurrentPr !== undefined && typeof body.allowConcurrentPr !== "boolean") {
          return jsonResponse({ error: "Field 'allowConcurrentPr' must be a boolean." }, 400);
        }

        let requestedRepo: RunRepoSpec | undefined;
        if (body.repo !== undefined) {
          const validated = validateWorkspaceRepos([body.repo]);
          if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
          requestedRepo = validated.repos[0];
        }

        const resolvedTarget = resolvePromoteTargetRepo(workspace, requestedRepo);
        if (!resolvedTarget.ok) {
          return jsonResponse(
            { ok: false, code: "missing_repo", error: resolvedTarget.error },
            400,
          );
        }

        const dryRun = body.dryRun === true;
        const redactors = await getWorkspaceRedactors();

        let memoryMd: string | undefined;
        let preferencesMd: string | undefined;
        if (workspaceLibrary) {
          const [memDoc, prefDoc] = await Promise.all([
            workspaceLibrary.readDocument(workspaceId, { path: "MEMORY.md" }).catch(() => null),
            workspaceLibrary.readDocument(workspaceId, { path: "preferences.md" }).catch(() => null),
          ]);
          memoryMd = memDoc?.text;
          preferencesMd = prefDoc?.text;
        }

        const targetRepo = resolvedTarget.repo;
        const forge = repoFactories?.getForge(targetRepo.codeForge);
        const availableAgents =
          deps.runtimeInfo?.harnesses && deps.runtimeInfo.harnesses.length > 0
            ? deps.runtimeInfo.harnesses
            : ["claude-code", "codex", "opencode", "gemini-cli", "pi", "mock"];

        const buildFallbackLimits = (): RepoFactoryLimits =>
          buildRepoFactoryLimits({
            agents: availableAgents,
            cloneUrl: `https://github.com/${targetRepo.owner}/${targetRepo.name}.git`,
            serverFactory: currentFactory,
            secrets: [],
          });

        const getLimitsForRepo = (repo: typeof targetRepo): RepoFactoryLimits => {
          if (repoFactories && repoFactories.getForge(repo.codeForge)) {
            return repoFactories.getLimits(repo, currentFactory);
          }
          return buildFallbackLimits();
        };

        const customTitle =
          typeof body.title === "string" && body.title.trim()
            ? await redactWorkspaceText(body.title.trim())
            : undefined;
        const customBody =
          typeof body.body === "string" && body.body.trim()
            ? await redactWorkspaceText(body.body.trim())
            : undefined;

        if (dryRun) {
          const limits = getLimitsForRepo(targetRepo);
          const generated = buildWorkspaceFactoryFiles({
            workspace,
            repo: targetRepo,
            serverFactory: currentFactory,
            allowedAgents: limits.agents,
            memoryMd,
            preferencesMd,
            redactors,
          });
          const validation = await repoFactoryEditor.validate({
            repo: targetRepo,
            limits,
            baseFiles: [],
            edits: generated.edits,
          });
          const canOpenPr = Boolean(repoFactories && !repoFactories.offReason && forge);
          const reason = !repoFactories
            ? "Repo-factory PR promotion is not configured on this server."
            : repoFactories.offReason
              ? repoFactories.offReason
              : !forge
                ? `Code host "${targetRepo.codeForge}" isn't configured on this server.`
                : undefined;

          return jsonResponse({
            ok: true,
            dryRun: true,
            mode: generated.mode,
            repo: targetRepo,
            files: generated.files,
            validation,
            prTitle: customTitle ?? generated.prTitle,
            prBody: customBody ?? generated.prBody,
            forgeConfigured: Boolean(forge),
            canOpenPr,
            ...(reason ? { reason } : {}),
          });
        }

        const fallbackLimits = getLimitsForRepo(targetRepo);
        const fallbackGenerated = buildWorkspaceFactoryFiles({
          workspace,
          repo: targetRepo,
          serverFactory: currentFactory,
          allowedAgents: fallbackLimits.agents,
          memoryMd,
          preferencesMd,
          redactors,
        });
        const fallbackValidation = await repoFactoryEditor.validate({
          repo: targetRepo,
          limits: fallbackLimits,
          baseFiles: [],
          edits: fallbackGenerated.edits,
        });

        if (!repoFactories || repoFactories.offReason) {
          return jsonResponse(
            {
              ok: false,
              code: "not_repo_factory",
              error:
                repoFactories?.offReason ??
                "Repo-factory PR promotion isn't enabled on this server. Preview or copy the generated factory/ files instead.",
              repo: targetRepo,
              files: fallbackGenerated.files,
              validation: fallbackValidation,
              prTitle: customTitle ?? fallbackGenerated.prTitle,
              prBody: customBody ?? fallbackGenerated.prBody,
            },
            400,
          );
        }

        const currentRepo = await repoFactories.findCurrentName(targetRepo);
        const activeForge = repoFactories.getForge(currentRepo.codeForge);
        if (!activeForge) {
          return jsonResponse(
            {
              ok: false,
              code: "forge_not_configured",
              error: `Code host "${currentRepo.codeForge}" isn't configured on this server. Configure a forge token or copy the generated factory/ files manually.`,
              repo: currentRepo,
              files: fallbackGenerated.files,
              validation: fallbackValidation,
              prTitle: customTitle ?? fallbackGenerated.prTitle,
              prBody: customBody ?? fallbackGenerated.prBody,
            },
            400,
          );
        }

        const reading = await repoFactories.read(currentRepo, currentFactory, {
          ...(resolvedTarget.baseBranch ? { codeBranch: resolvedTarget.baseBranch } : {}),
        });
        if (reading.kind === "unreadable") {
          const message =
            reading.problems.join(" ") || `Couldn't read ${currentRepo.owner}/${currentRepo.name}.`;
          const isAuth = /token|auth|permission|401|403/i.test(message);
          return jsonResponse(
            {
              ok: false,
              code: isAuth ? "permission_denied" : "remote_error",
              error: message,
              repo: reading.repo,
              files: fallbackGenerated.files,
              validation: fallbackValidation,
              prTitle: customTitle ?? fallbackGenerated.prTitle,
              prBody: customBody ?? fallbackGenerated.prBody,
            },
            isAuth ? 403 : 502,
          );
        }
        if (reading.kind === "no-branch") {
          return jsonResponse(
            {
              ok: false,
              code: "remote_error",
              error: reading.branch
                ? `Branch "${reading.branch}" wasn't found on ${reading.repo.owner}/${reading.repo.name}.`
                : `${reading.repo.owner}/${reading.repo.name} doesn't have a default branch yet.`,
              repo: reading.repo,
              files: fallbackGenerated.files,
              validation: fallbackValidation,
              prTitle: customTitle ?? fallbackGenerated.prTitle,
              prBody: customBody ?? fallbackGenerated.prBody,
            },
            400,
          );
        }

        const baseFiles = reading.kind === "ok" ? reading.files : [];
        const limits = repoFactories.getLimits(reading.repo, currentFactory);
        const generated = buildWorkspaceFactoryFiles({
          workspace,
          repo: reading.repo,
          serverFactory: currentFactory,
          allowedAgents: limits.agents,
          existingFiles: baseFiles,
          memoryMd,
          preferencesMd,
          redactors,
        });

        const prResult = await repoFactoryEditor.proposePullRequest({
          forge: activeForge,
          repo: reading.repo,
          limits,
          defaultBranchHint: reading.branch,
          pinnedCommit: reading.commit,
          baseCommit: reading.commit,
          baseFiles,
          edits: generated.edits,
          title: customTitle ?? generated.prTitle,
          body: customBody ?? generated.prBody,
          ...(principal?.user ? { author: principal.user } : {}),
          ...(body.allowConcurrentPr === true ? { allowConcurrentPr: true } : {}),
        });

        if (!prResult.ok) {
          return jsonResponse(
            {
              ...prResult,
              repo: reading.repo,
              files: generated.files,
            },
            prResult.status,
          );
        }

        return jsonResponse(
          {
            ...prResult,
            dryRun: false,
            mode: generated.mode,
            repo: reading.repo,
            files: generated.files,
          },
          prResult.status,
        );
      }

      // === Project Task Board (/api/v1/workspaces/:id/tasks) ===
      const workspaceTasksMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/tasks$/);
      if (workspaceTasksMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceTasksMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        const statusRaw = url.searchParams.get("status");
        let statuses: ProjectTaskStatus[] | undefined;
        if (statusRaw !== null && statusRaw.trim() !== "") {
          const parsed = statusRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const s of parsed) {
            if (!PROJECT_TASK_STATUSES.has(s as ProjectTaskStatus)) {
              return jsonResponse(
                {
                  error: `Invalid task status '${s}'. Expected one of: queued, in_progress, needs_you, in_review, done, cancelled.`,
                },
                400,
              );
            }
          }
          statuses = parsed as ProjectTaskStatus[];
        }

        const parentRaw = url.searchParams.get("parentTaskId");
        const parentTaskId =
          parentRaw === null ? undefined : parentRaw === "" || parentRaw === "null" ? null : parentRaw;
        const tag = url.searchParams.get("tag")?.trim() || undefined;
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);

        const tasks = await deps.stateStore.listProjectTasks(workspaceId, {
          ...(statuses ? { status: statuses } : {}),
          ...(parentTaskId !== undefined ? { parentTaskId } : {}),
          ...(tag ? { tag } : {}),
          limit,
        });
        return jsonResponse({ tasks });
      }

      if (workspaceTasksMatch && req.method === "POST") {
        const workspaceId = decodeURIComponent(workspaceTasksMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        let body: {
          title?: unknown;
          description?: unknown;
          status?: unknown;
          priority?: unknown;
          parentTaskId?: unknown;
          tags?: unknown;
          notes?: unknown;
          linkedRunIds?: unknown;
          linkedTaskIds?: unknown;
          prRefs?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.title !== "string" || !body.title.trim()) {
          return jsonResponse({ error: "Field 'title' is required." }, 400);
        }
        if (body.description !== undefined && typeof body.description !== "string") {
          return jsonResponse({ error: "Field 'description' must be a string." }, 400);
        }
        if (body.notes !== undefined && typeof body.notes !== "string") {
          return jsonResponse({ error: "Field 'notes' must be a string." }, 400);
        }

        const status = (body.status ?? "queued") as ProjectTaskStatus;
        if (typeof status !== "string" || !PROJECT_TASK_STATUSES.has(status)) {
          return jsonResponse(
            {
              error:
                "Field 'status' must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
            },
            400,
          );
        }

        const priority = (body.priority ?? "medium") as ProjectTaskPriority;
        if (typeof priority !== "string" || !PROJECT_TASK_PRIORITIES.has(priority)) {
          return jsonResponse(
            { error: "Field 'priority' must be one of: low, medium, high, urgent." },
            400,
          );
        }

        let parentTaskId: string | undefined;
        if (body.parentTaskId !== undefined && body.parentTaskId !== null) {
          if (typeof body.parentTaskId !== "string" || !body.parentTaskId.trim()) {
            return jsonResponse({ error: "Field 'parentTaskId' must be a non-empty string." }, 400);
          }
          const parent = await deps.stateStore.getProjectTask(
            workspaceId,
            body.parentTaskId.trim(),
          );
          if (!parent) {
            return jsonResponse(
              { error: `Parent task '${body.parentTaskId}' not found in workspace '${workspaceId}'.` },
              400,
            );
          }
          parentTaskId = parent.id;
        }

        let tags: string[] = [];
        if (body.tags !== undefined) {
          const v = validateStringArrayField(body.tags, "tags");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          tags = v.values;
        }
        let linkedRunIds: string[] = [];
        if (body.linkedRunIds !== undefined) {
          const v = validateStringArrayField(body.linkedRunIds, "linkedRunIds");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          linkedRunIds = v.values;
        }
        let linkedTaskIds: string[] = [];
        if (body.linkedTaskIds !== undefined) {
          const v = validateStringArrayField(body.linkedTaskIds, "linkedTaskIds");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          linkedTaskIds = v.values;
        }
        let prRefs: ProjectTaskPrRef[] = [];
        if (body.prRefs !== undefined) {
          const v = validateProjectTaskPrRefs(body.prRefs);
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          prRefs = v.prRefs;
        }

        const now = new Date().toISOString();
        const title = await redactWorkspaceText(body.title.trim());
        const description =
          typeof body.description === "string"
            ? await redactWorkspaceText(body.description)
            : undefined;
        const notes =
          typeof body.notes === "string" ? await redactWorkspaceText(body.notes) : undefined;

        const task = await deps.stateStore.createProjectTask({
          workspaceId,
          ...(parentTaskId ? { parentTaskId } : {}),
          title,
          ...(description !== undefined ? { description } : {}),
          status,
          priority,
          tags,
          ...(notes !== undefined ? { notes } : {}),
          linkedRunIds,
          linkedTaskIds,
          prRefs,
          createdAt: now,
          updatedAt: now,
        });

        eventBus.publish({
          type: "project_task_updated",
          workspaceId,
          payload: {
            action: "created",
            id: task.id,
            taskKey: task.taskKey,
            title: task.title,
            status: task.status,
            priority: task.priority,
            version: task.version,
            updatedAt: task.updatedAt,
          },
        });
        return jsonResponse({ task }, 201);
      }

      const workspaceTaskSingleMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/tasks\/([^/]+)$/,
      );
      if (workspaceTaskSingleMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const taskId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        const task = await deps.stateStore.getProjectTask(workspaceId, taskId);
        if (!task) {
          return jsonResponse({ error: `Project task '${taskId}' not found.` }, 404);
        }
        return jsonResponse({ task });
      }

      if (workspaceTaskSingleMatch && req.method === "PATCH") {
        const workspaceId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const taskId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getProjectTask(workspaceId, taskId);
        if (!existing) {
          return jsonResponse({ error: `Project task '${taskId}' not found.` }, 404);
        }

        let body: {
          title?: unknown;
          description?: unknown;
          status?: unknown;
          priority?: unknown;
          parentTaskId?: unknown;
          tags?: unknown;
          notes?: unknown;
          linkedRunIds?: unknown;
          linkedTaskIds?: unknown;
          prRefs?: unknown;
          expectedVersion?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        const patch: ProjectTaskUpdatePatch = {};
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || !body.title.trim()) {
            return jsonResponse({ error: "Field 'title' must be a non-empty string." }, 400);
          }
          patch.title = await redactWorkspaceText(body.title.trim());
        }
        if (body.description !== undefined) {
          if (body.description !== null && typeof body.description !== "string") {
            return jsonResponse({ error: "Field 'description' must be a string or null." }, 400);
          }
          patch.description =
            typeof body.description === "string"
              ? await redactWorkspaceText(body.description)
              : null;
        }
        if (body.notes !== undefined) {
          if (body.notes !== null && typeof body.notes !== "string") {
            return jsonResponse({ error: "Field 'notes' must be a string or null." }, 400);
          }
          patch.notes =
            typeof body.notes === "string" ? await redactWorkspaceText(body.notes) : null;
        }
        if (body.status !== undefined) {
          if (typeof body.status !== "string" || !PROJECT_TASK_STATUSES.has(body.status as ProjectTaskStatus)) {
            return jsonResponse(
              {
                error:
                  "Field 'status' must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
              },
              400,
            );
          }
          patch.status = body.status as ProjectTaskStatus;
        }
        if (body.priority !== undefined) {
          if (
            typeof body.priority !== "string" ||
            !PROJECT_TASK_PRIORITIES.has(body.priority as ProjectTaskPriority)
          ) {
            return jsonResponse(
              { error: "Field 'priority' must be one of: low, medium, high, urgent." },
              400,
            );
          }
          patch.priority = body.priority as ProjectTaskPriority;
        }
        if (body.parentTaskId !== undefined) {
          if (body.parentTaskId === null) {
            patch.parentTaskId = null;
          } else {
            if (typeof body.parentTaskId !== "string" || !body.parentTaskId.trim()) {
              return jsonResponse(
                { error: "Field 'parentTaskId' must be a non-empty string or null." },
                400,
              );
            }
            const parent = await deps.stateStore.getProjectTask(
              workspaceId,
              body.parentTaskId.trim(),
            );
            if (!parent) {
              return jsonResponse(
                {
                  error: `Parent task '${body.parentTaskId}' not found in workspace '${workspaceId}'.`,
                },
                400,
              );
            }
            if (parent.id === existing.id) {
              return jsonResponse({ error: "A project task cannot be its own parent." }, 400);
            }
            patch.parentTaskId = parent.id;
          }
        }
        if (body.tags !== undefined) {
          const v = validateStringArrayField(body.tags, "tags");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          patch.tags = v.values;
        }
        if (body.linkedRunIds !== undefined) {
          const v = validateStringArrayField(body.linkedRunIds, "linkedRunIds");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          patch.linkedRunIds = v.values;
        }
        if (body.linkedTaskIds !== undefined) {
          const v = validateStringArrayField(body.linkedTaskIds, "linkedTaskIds");
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          patch.linkedTaskIds = v.values;
        }
        if (body.prRefs !== undefined) {
          const v = validateProjectTaskPrRefs(body.prRefs);
          if (!v.ok) return jsonResponse({ error: v.error }, 400);
          patch.prRefs = v.prRefs;
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return jsonResponse({ error: expectedVersionCheck.error }, 400);
        }

        try {
          const updated = await deps.stateStore.updateProjectTask(
            workspaceId,
            existing.id,
            patch,
            expectedVersionCheck.value,
          );
          if (!updated) {
            return jsonResponse({ error: `Project task '${taskId}' not found.` }, 404);
          }
          eventBus.publish({
            type: "project_task_updated",
            workspaceId,
            payload: {
              action: "updated",
              id: updated.id,
              taskKey: updated.taskKey,
              title: updated.title,
              status: updated.status,
              priority: updated.priority,
              version: updated.version,
              updatedAt: updated.updatedAt,
            },
          });
          return jsonResponse({ task: updated });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getProjectTask(workspaceId, existing.id);
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                currentVersion: err.currentVersion,
                ...(current ? { task: current } : {}),
              },
              409,
            );
          }
          throw err;
        }
      }

      if (workspaceTaskSingleMatch && req.method === "DELETE") {
        const workspaceId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const taskId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getProjectTask(workspaceId, taskId);
        if (!existing) {
          return jsonResponse({ error: `Project task '${taskId}' not found.` }, 404);
        }

        let expectedVersion: number | undefined;
        const queryCheck = parseExpectedVersionQuery(url.searchParams.get("expectedVersion"));
        if (!queryCheck.ok) return jsonResponse({ error: queryCheck.error }, 400);
        expectedVersion = queryCheck.value;

        if (expectedVersion === undefined && req.headers.get("content-type")?.includes("application/json")) {
          const text = await req.text();
          if (text.trim()) {
            let body: { expectedVersion?: unknown };
            try {
              body = JSON.parse(text) as typeof body;
            } catch {
              return jsonResponse({ error: "Invalid JSON body." }, 400);
            }
            const bodyCheck = parseExpectedVersionField(body.expectedVersion);
            if (!bodyCheck.ok) return jsonResponse({ error: bodyCheck.error }, 400);
            expectedVersion = bodyCheck.value;
          }
        }

        try {
          const deleted = await deps.stateStore.deleteProjectTask(
            workspaceId,
            existing.id,
            expectedVersion,
          );
          if (!deleted) {
            return jsonResponse({ error: `Project task '${taskId}' not found.` }, 404);
          }
          eventBus.publish({
            type: "project_task_updated",
            workspaceId,
            payload: {
              action: "deleted",
              id: existing.id,
              taskKey: existing.taskKey,
              version: existing.version,
            },
          });
          return jsonResponse({ deleted: true, id: existing.id, taskKey: existing.taskKey });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getProjectTask(workspaceId, existing.id);
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                currentVersion: err.currentVersion,
                ...(current ? { task: current } : {}),
              },
              409,
            );
          }
          throw err;
        }
      }

      // === Workspace Library Documents (/api/v1/workspaces/:id/documents) ===
      const workspaceDocContentMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/documents\/content$/,
      );
      if (workspaceDocContentMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceDocContentMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        if (!workspaceLibrary) {
          return jsonResponse({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        const pathParam = url.searchParams.get("path");
        const idParam = url.searchParams.get("id");
        const versionRaw = url.searchParams.get("version");
        let version: number | undefined;
        if (versionRaw !== null && versionRaw.trim() !== "") {
          const parsed = Number(versionRaw);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            return jsonResponse(
              { error: "Query parameter 'version' must be a positive integer." },
              400,
            );
          }
          version = parsed;
        }

        try {
          const result = await workspaceLibrary.readDocument(workspaceId, {
            ...(pathParam !== null ? { path: pathParam } : {}),
            ...(idParam !== null ? { id: idParam } : {}),
            ...(version !== undefined ? { version } : {}),
          });
          if (!result) {
            return jsonResponse({ error: "Library document not found." }, 404);
          }

          const effectiveEtag =
            result.revision?.blobKey.split("/").pop() ?? result.document.etag;
          const etagHeader = `"${effectiveEtag}"`;
          if (url.searchParams.get("raw") === "true") {
            return new Response(new Uint8Array(result.content), {
              status: 200,
              headers: {
                "content-type": result.document.contentType,
                etag: etagHeader,
                "x-document-version": String(result.revision?.version ?? result.document.version),
                "x-content-type-options": "nosniff",
                "cache-control": "no-store",
              },
            });
          }

          return jsonResponse(
            {
              document: result.document,
              ...(result.revision ? { revision: result.revision } : {}),
              content: result.isText
                ? result.text!
                : Buffer.from(result.content).toString("base64"),
              encoding: result.isText ? "utf-8" : "base64",
            },
            200,
            { etag: etagHeader },
          );
        } catch (err) {
          if (err instanceof WorkspaceLibraryError) {
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      const workspaceDocRevisionsMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/documents\/([^/]+)\/revisions$/,
      );
      if (workspaceDocRevisionsMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceDocRevisionsMatch[1]!);
        const docId = decodeURIComponent(workspaceDocRevisionsMatch[2]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        const document = await deps.stateStore.getProjectDocument(workspaceId, docId);
        if (!document) {
          return jsonResponse({ error: `Library document '${docId}' not found.` }, 404);
        }
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
        const revisions = await deps.stateStore.listProjectDocumentRevisions(workspaceId, docId, {
          limit,
        });
        return jsonResponse({ document, revisions });
      }

      const workspaceDocRollbackMatch = pathname.match(
        /^\/api\/v1\/workspaces\/([^/]+)\/documents\/([^/]+)\/rollback$/,
      );
      if (workspaceDocRollbackMatch && req.method === "POST") {
        const workspaceId = decodeURIComponent(workspaceDocRollbackMatch[1]!);
        const docId = decodeURIComponent(workspaceDocRollbackMatch[2]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        if (!workspaceLibrary) {
          return jsonResponse({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        let body: {
          targetVersion?: unknown;
          summary?: unknown;
          authorKind?: unknown;
          authorRunId?: unknown;
          expectedVersion?: unknown;
          expectedEtag?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        if (
          typeof body.targetVersion !== "number" ||
          !Number.isInteger(body.targetVersion) ||
          body.targetVersion <= 0
        ) {
          return jsonResponse(
            { error: "Field 'targetVersion' must be a positive integer." },
            400,
          );
        }
        if (body.summary !== undefined && typeof body.summary !== "string") {
          return jsonResponse({ error: "Field 'summary' must be a string." }, 400);
        }
        if (body.authorRunId !== undefined && typeof body.authorRunId !== "string") {
          return jsonResponse({ error: "Field 'authorRunId' must be a string." }, 400);
        }

        const authorKind = (body.authorKind ?? "human") as ProjectDocumentAuthorKind;
        if (typeof authorKind !== "string" || !PROJECT_DOCUMENT_AUTHOR_KINDS.has(authorKind)) {
          return jsonResponse(
            { error: "Field 'authorKind' must be one of: human, manager, foreman (legacy), worker." },
            400,
          );
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return jsonResponse({ error: expectedVersionCheck.error }, 400);
        }

        if (body.expectedEtag !== undefined && typeof body.expectedEtag !== "string") {
          return jsonResponse({ error: "Field 'expectedEtag' must be a string." }, 400);
        }
        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        const bodyEtag =
          typeof body.expectedEtag === "string"
            ? parseIfMatchHeader(body.expectedEtag)
            : undefined;
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return jsonResponse(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        try {
          const redactors = await getWorkspaceRedactors();
          const result = await workspaceLibrary.rollbackDocument({
            workspaceId,
            documentId: docId,
            targetVersion: body.targetVersion,
            authorKind,
            ...(typeof body.authorRunId === "string" && body.authorRunId.trim()
              ? { authorRunId: body.authorRunId.trim() }
              : {}),
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
            ...(expectedVersionCheck.value !== undefined
              ? { expectedVersion: expectedVersionCheck.value }
              : {}),
            ...(expectedEtag !== undefined ? { expectedEtag } : {}),
            redactor: redactors,
          });
          if (!result) {
            return jsonResponse(
              {
                error: `Library document '${docId}' or revision ${body.targetVersion} not found.`,
              },
              404,
            );
          }

          eventBus.publish({
            type: "project_document_updated",
            workspaceId,
            payload: {
              action: "rolled_back",
              id: result.document.id,
              path: result.document.path,
              version: result.document.version,
              targetVersion: body.targetVersion,
              etag: result.document.etag,
              sizeBytes: result.document.sizeBytes,
              contentType: result.document.contentType,
              authorKind: result.document.authorKind,
              updatedAt: result.document.updatedAt,
            },
          });

          return jsonResponse(
            { document: result.document, revision: result.revision },
            200,
            { etag: `"${result.document.etag}"` },
          );
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getProjectDocument(workspaceId, docId);
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof WorkspaceLibraryError) {
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      const workspaceDocsMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)\/documents$/);
      if (workspaceDocsMatch && req.method === "GET") {
        const workspaceId = decodeURIComponent(workspaceDocsMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }

        const prefixRaw = url.searchParams.get("prefix") ?? undefined;
        const limit = clampQueryLimit(url.searchParams.get("limit"), 100, 200);
        try {
          const prefix = normalizeWorkspaceLibraryPrefix(prefixRaw);
          const documents = await deps.stateStore.listProjectDocuments(workspaceId, {
            ...(prefix !== undefined ? { prefix } : {}),
            limit,
          });
          return jsonResponse({ documents });
        } catch (err) {
          if (err instanceof WorkspaceLibraryError) {
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      if (workspaceDocsMatch && req.method === "PUT") {
        const workspaceId = decodeURIComponent(workspaceDocsMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        if (!workspaceLibrary) {
          return jsonResponse({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        let body: {
          path?: unknown;
          content?: unknown;
          encoding?: unknown;
          contentType?: unknown;
          authorKind?: unknown;
          authorRunId?: unknown;
          summary?: unknown;
          expectedVersion?: unknown;
          expectedEtag?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.path !== "string" || !body.path) {
          return jsonResponse({ error: "Field 'path' is required." }, 400);
        }
        if (typeof body.content !== "string") {
          return jsonResponse({ error: "Field 'content' must be a string." }, 400);
        }
        const encoding = body.encoding ?? "utf-8";
        if (encoding !== "utf-8" && encoding !== "base64") {
          return jsonResponse(
            { error: "Field 'encoding' must be either 'utf-8' or 'base64'." },
            400,
          );
        }
        if (body.contentType !== undefined && typeof body.contentType !== "string") {
          return jsonResponse({ error: "Field 'contentType' must be a string." }, 400);
        }
        if (body.summary !== undefined && typeof body.summary !== "string") {
          return jsonResponse({ error: "Field 'summary' must be a string." }, 400);
        }
        if (body.authorRunId !== undefined && typeof body.authorRunId !== "string") {
          return jsonResponse({ error: "Field 'authorRunId' must be a string." }, 400);
        }

        const authorKind = (body.authorKind ?? "human") as ProjectDocumentAuthorKind;
        if (typeof authorKind !== "string" || !PROJECT_DOCUMENT_AUTHOR_KINDS.has(authorKind)) {
          return jsonResponse(
            { error: "Field 'authorKind' must be one of: human, manager, foreman (legacy), worker." },
            400,
          );
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return jsonResponse({ error: expectedVersionCheck.error }, 400);
        }

        if (body.expectedEtag !== undefined && typeof body.expectedEtag !== "string") {
          return jsonResponse({ error: "Field 'expectedEtag' must be a string." }, 400);
        }
        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        const bodyEtag =
          typeof body.expectedEtag === "string"
            ? parseIfMatchHeader(body.expectedEtag)
            : undefined;
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return jsonResponse(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        const payloadContent: string | Uint8Array =
          encoding === "base64" ? new Uint8Array(Buffer.from(body.content, "base64")) : body.content;

        try {
          const redactors = await getWorkspaceRedactors();
          const result = await workspaceLibrary.writeDocument({
            workspaceId,
            path: body.path,
            content: payloadContent,
            ...(typeof body.contentType === "string" ? { contentType: body.contentType } : {}),
            authorKind,
            ...(typeof body.authorRunId === "string" && body.authorRunId.trim()
              ? { authorRunId: body.authorRunId.trim() }
              : {}),
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
            ...(expectedVersionCheck.value !== undefined
              ? { expectedVersion: expectedVersionCheck.value }
              : {}),
            ...(expectedEtag !== undefined ? { expectedEtag } : {}),
            redactor: redactors,
          });

          eventBus.publish({
            type: "project_document_updated",
            workspaceId,
            payload: {
              action: result.created ? "created" : "updated",
              id: result.document.id,
              path: result.document.path,
              version: result.document.version,
              etag: result.document.etag,
              sizeBytes: result.document.sizeBytes,
              contentType: result.document.contentType,
              authorKind: result.document.authorKind,
              updatedAt: result.document.updatedAt,
            },
          });

          return jsonResponse(
            {
              document: result.document,
              revision: result.revision,
              created: result.created,
            },
            result.created ? 201 : 200,
            { etag: `"${result.document.etag}"` },
          );
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getProjectDocumentByPath(workspaceId, body.path);
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof WorkspaceLibraryError) {
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      if (workspaceDocsMatch && req.method === "DELETE") {
        const workspaceId = decodeURIComponent(workspaceDocsMatch[1]!);
        const workspace = await deps.stateStore.getWorkspace(workspaceId);
        if (!workspace) {
          return jsonResponse({ error: `Workspace '${workspaceId}' not found.` }, 404);
        }
        if (!workspaceLibrary) {
          return jsonResponse({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        let targetPath = url.searchParams.get("path") ?? undefined;
        let targetId = url.searchParams.get("id") ?? undefined;
        const queryVersionCheck = parseExpectedVersionQuery(url.searchParams.get("expectedVersion"));
        if (!queryVersionCheck.ok) return jsonResponse({ error: queryVersionCheck.error }, 400);
        let expectedVersion = queryVersionCheck.value;
        let bodyEtag: string | undefined;

        if (req.headers.get("content-type")?.includes("application/json")) {
          const text = await req.text();
          if (text.trim()) {
            let body: {
              path?: unknown;
              id?: unknown;
              expectedVersion?: unknown;
              expectedEtag?: unknown;
            };
            try {
              body = JSON.parse(text) as typeof body;
            } catch {
              return jsonResponse({ error: "Invalid JSON body." }, 400);
            }
            if (body.path !== undefined) {
              if (typeof body.path !== "string") {
                return jsonResponse({ error: "Field 'path' must be a string." }, 400);
              }
              targetPath ??= body.path;
            }
            if (body.id !== undefined) {
              if (typeof body.id !== "string") {
                return jsonResponse({ error: "Field 'id' must be a string." }, 400);
              }
              targetId ??= body.id;
            }
            if (expectedVersion === undefined) {
              const bodyVersionCheck = parseExpectedVersionField(body.expectedVersion);
              if (!bodyVersionCheck.ok) return jsonResponse({ error: bodyVersionCheck.error }, 400);
              expectedVersion = bodyVersionCheck.value;
            }
            if (body.expectedEtag !== undefined) {
              if (typeof body.expectedEtag !== "string") {
                return jsonResponse({ error: "Field 'expectedEtag' must be a string." }, 400);
              }
              bodyEtag = parseIfMatchHeader(body.expectedEtag);
            }
          }
        }

        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return jsonResponse(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        try {
          const deleted = await workspaceLibrary.deleteDocument(
            workspaceId,
            {
              ...(targetId !== undefined ? { id: targetId } : {}),
              ...(targetPath !== undefined ? { path: targetPath } : {}),
            },
            {
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
              ...(expectedEtag !== undefined ? { expectedEtag } : {}),
            },
          );
          if (!deleted) {
            return jsonResponse({ error: "Library document not found." }, 404);
          }

          eventBus.publish({
            type: "project_document_updated",
            workspaceId,
            payload: {
              action: "deleted",
              id: deleted.id,
              path: deleted.path,
              version: deleted.version,
              etag: deleted.etag,
            },
          });
          return jsonResponse({ deleted: true, document: deleted });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = targetId
              ? await deps.stateStore.getProjectDocument(workspaceId, targetId)
              : targetPath
                ? await deps.stateStore.getProjectDocumentByPath(workspaceId, targetPath)
                : null;
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof WorkspaceLibraryError) {
            return jsonResponse(
              {
                error: err.message,
                code: err.code,
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }
    }

    // === Cloud Agent Runs API (/api/v1/runs) ===
    if (pathname === "/api/v1/runs" && req.method === "GET") {
      const statusParam = url.searchParams.get("status");
      const harnessParam = url.searchParams.get("harness");
      const parentRunIdParam = url.searchParams.get("parentRunId");
      const standaloneParam = url.searchParams.get("standalone");
      const limitParam = Number(url.searchParams.get("limit") ?? 50);
      const limit = Number.isFinite(limitParam) ? limitParam : 50;

      const workspaceIdParam = url.searchParams.get("workspaceId") ?? undefined;
      if (isAuthEnforced && workspaceIdParam) {
        const authz = await authorizeWorkspace(workspaceIdParam, "read");
        if (!authz.ok) return authz.response;
      }
      let runs = await deps.stateStore.listRuns({
        ...(statusParam
          ? { status: statusParam.split(",").map((s) => s.trim()).filter(Boolean) as RunStatus[] }
          : {}),
        ...(harnessParam ? { harnessType: harnessParam } : {}),
        ...(parentRunIdParam ? { parentRunId: parentRunIdParam } : {}),
        ...(standaloneParam === "true" ? { standaloneOnly: true } : {}),
        ...(workspaceIdParam ? { workspaceId: workspaceIdParam } : {}),
        limit: repoParam ? REPO_FILTER_DEPTH : Math.max(limit, 100),
      });
      if (isAuthEnforced) {
        const allowedRuns: RunRecord[] = [];
        for (const run of runs) {
          if (await canReadRunRecord(run)) allowedRuns.push(run);
        }
        runs = allowedRuns;
      }
      const matchingRuns = repoParam
        ? await keepWithRepo(repoParam, runs, (run) => run.repoSpec)
        : runs;
      return jsonResponse({ runs: matchingRuns.slice(0, limit) });
    }

    if (pathname === "/api/v1/runs" && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      let body: {
        prompt?: string;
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
        author?: string;
        factory?: FactoryChoice;
        budget?: RunBudgetConfig;
        workspaceId?: string;
        ownerUserId?: string;
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      if (!body.prompt?.trim()) {
        return jsonResponse({ error: "Field 'prompt' is required." }, 400);
      }

      if (isAuthEnforced && body.parentRunId) {
        const parentAuthz = await authorizeRun(body.parentRunId, true);
        if (!parentAuthz.ok) return parentAuthz.response;
      }
      let workspace: WorkspaceRecord | undefined;
      if (body.workspaceId) {
        if (isAuthEnforced) {
          const authz = await authorizeWorkspace(body.workspaceId, "write");
          if (!authz.ok) return authz.response;
          workspace = authz.workspace;
        } else {
          workspace = (await deps.stateStore.getWorkspace(body.workspaceId)) ?? undefined;
        }
      }
      const sync = url.searchParams.get("sync") === "true";
      try {
        // A child run has its parent's factory.
        const { chosen, resolution }: { chosen: ChosenFactory; resolution?: FactoryResolution } =
          body.parentRunId
            ? { chosen: { repo: body.repo } }
            : await resolveExecutionFactory(body.repo, body.factory, workspace);
        const parentRun = body.parentRunId ? await deps.stateStore.getRun(body.parentRunId) : null;
        const effectiveWorkspaceId = body.workspaceId ?? parentRun?.workspaceId;
        const created = await deps.runEngine.enqueueRun(
          {
            prompt: body.prompt,
            title: body.title,
            worker: body.worker,
            harness: body.harness,
            model: body.model,
            reasoningLevel: body.reasoningLevel,
            runner: body.runner,
            repo: chosen.repo,
            factory: chosen.factory,
            factoryFiles: chosen.factoryFiles,
            factorySource: chosen.factorySource,
            ...(resolution ? { factoryResolution: resolution } : {}),
            triggerSource: body.triggerSource ?? "api",
            externalRef: body.externalRef,
            parentRunId: body.parentRunId,
            ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
            ...(isAuthEnforced && principalUserId ? { ownerUserId: principalUserId } : {}),
            author: getAuthor(body.author),
            ...(body.budget ? { budget: body.budget } : {}),
          },
          { deferWake: sync },
        );
        if (isAuthEnforced && principalUserId) {
          created.run.ownerUserId = principalUserId;
          await deps.stateStore.tenancy?.setRunOwner(created.run.id, principalUserId);
        }

        if (sync) {
          const finalRun = await deps.runEngine.executeRun(created.run.id);
          const messages = await deps.stateStore.listRunMessages(created.run.id);
          return jsonResponse({ run: finalRun, messages }, 201);
        }

        return jsonResponse(created, 202);
      } catch (err) {
        return refusalResponse(err);
      }
    }

    const runPathMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)(?:\/.*)?$/);
    if (runPathMatch) {
      const runId = decodeURIComponent(runPathMatch[1]!);
      const authz = await authorizeRun(runId, req.method !== "GET");
      if (!authz.ok) return authz.response;
    }

    const runDetailMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (runDetailMatch && req.method === "GET") {
      const runId = decodeURIComponent(runDetailMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);

      const [messages, events, scores, missingScores, children, mailbox, questions, subagents] =
        await Promise.all([
          deps.stateStore.listRunMessages(runId),
          deps.stateStore.listEvents({ runId }),
          deps.stateStore.listScoresForRun(runId),
          deps.stateStore.listMissingScores({ runId }),
          deps.stateStore.listRuns({ parentRunId: runId, limit: 50 }),
          deps.stateStore.listMailboxMessages(runId),
          deps.stateStore.listUserQuestions({ runId }),
          deps.runEngine
            ? deps.runEngine.listInlineSubagents(runId)
            : Promise.resolve(readInlineSubagentRecords(run.outputs)),
        ]);
      const runPayload =
        subagents.length > 0
          ? { ...run, outputs: { ...(run.outputs ?? {}), inlineSubagents: subagents } }
          : run;
      return jsonResponse({
        run: runPayload,
        factoryResolution: run.factoryResolution ?? null,
        messages,
        eventsCount: events.length,
        scores,
        missingScores,
        children,
        subagents,
        mailbox,
        questions,
      });
    }

    const runFactoryMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/factory$/);
    if (runFactoryMatch && req.method === "GET") {
      const runId = decodeURIComponent(runFactoryMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const task = run.taskId ? await deps.stateStore.getTask(run.taskId) : null;
      const snapshotId = run.factorySnapshotId ?? task?.snapshotId;
      const factorySource = run.factorySource ?? task?.factorySource;
      const resolution = run.factoryResolution ?? task?.factoryResolution;
      const snapshot = snapshotId ? await deps.stateStore.getSnapshot(snapshotId) : null;
      if (snapshot) {
        const filesAvailable = Array.isArray(snapshot.files) && snapshot.files.length > 0;
        const edit = buildEditMeta(factorySource, filesAvailable, principal);
        return jsonResponse(
          buildRunFactoryPayload(
            snapshot,
            factorySource,
            currentFactory,
            edit,
            resolution,
          ),
        );
      }
      if (!factorySource && !snapshotId) {
        const files = currentFactory.rootDir
          ? collectFactorySourceFiles(currentFactory.rootDir, currentFactory)
          : [];
        return jsonResponse({
          snapshotId: "current",
          sourceKind: "server",
          ...(resolution ? { resolution } : {}),
          factory: summarizeFactoryInfo(currentFactory),
          blueprintGraph: buildBlueprintGraph(currentFactory),
          files,
          filesAvailable: files.length > 0,
          edit: buildEditMeta(undefined, files.length > 0, principal),
        } satisfies RunFactoryPayload);
      }
      return jsonResponse({ error: `Factory snapshot '${snapshotId}' not found.` }, 404);
    }

    const runFactoryActionMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/factory\/(validate|pr)$/);
    if (runFactoryActionMatch && req.method === "POST") {
      const runId = decodeURIComponent(runFactoryActionMatch[1]!);
      const action = runFactoryActionMatch[2] as "validate" | "pr";
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const task = run.taskId ? await deps.stateStore.getTask(run.taskId) : null;
      const snapshotId = run.factorySnapshotId ?? task?.snapshotId;
      const factorySource = run.factorySource ?? task?.factorySource;
      const snapshot = snapshotId ? await deps.stateStore.getSnapshot(snapshotId) : null;
      if (!snapshot) {
        if (!factorySource) {
          return jsonResponse(
            {
              ok: false,
              code: "not_repo_factory",
              error: "Only runs using a repository's factory can be edited as a pull request.",
            },
            400,
          );
        }
        return jsonResponse({ error: `Factory snapshot '${snapshotId}' not found.` }, 404);
      }
      return handleRunFactoryAction(
        { snapshot, factorySource },
        action,
        req,
        principal,
      );
    }

    const runEventsMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/events$/);
    if (runEventsMatch && req.method === "GET") {
      const runId = decodeURIComponent(runEventsMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);

      const afterSeqParam = url.searchParams.get("afterSeq");
      const afterSeq = afterSeqParam !== null ? Number(afterSeqParam) : undefined;
      const events = await deps.stateStore.listEvents({
        runId,
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
      });
      return jsonResponse({ events });
    }

    const runStreamMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/stream$/);
    if (runStreamMatch && req.method === "GET") {
      const runId = decodeURIComponent(runStreamMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);

      const headerLastId = req.headers.get("last-event-id");
      const afterSeqRaw = url.searchParams.get("afterSeq") ?? headerLastId;
      const afterSeq = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
      const backlog = await deps.stateStore.listEvents({
        runId,
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
      });

      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (msg: LiveStreamMessage) => {
            if (msg.runId && msg.runId !== runId) return;
            const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
            const payload = `${idLine}event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
            controller.enqueue(encoder.encode(payload));
          };

          send({
            type: "connected",
            runId,
            payload: { runId, status: run.status },
            ts: new Date().toISOString(),
          });

          // Replay persisted events so clients never miss tokens/tool calls
          for (const ev of backlog) {
            send({
              type: "event",
              runId,
              seq: ev.seq,
              payload: ev.event,
              ts: ev.ts,
            });
          }

          unsubscribe = eventBus.subscribe((msg) => {
            if (msg.runId !== runId) return;
            send(msg);
          });
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keep-alive\n\n"));
            } catch {
              if (heartbeat) clearInterval(heartbeat);
            }
          }, 15_000);
        },
        cancel() {
          unsubscribe?.();
          if (heartbeat) clearInterval(heartbeat);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }

    const runDiffMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/diff$/);
    if (runDiffMatch && req.method === "GET") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const runId = decodeURIComponent(runDiffMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);

      const diff = await deps.runEngine.getRunDiff(runId);
      if (!diff) {
        return jsonResponse({
          runId,
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        });
      }
      return jsonResponse(diff);
    }

    const runFollowUpMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/followups$/);
    if (runFollowUpMatch && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const runId = decodeURIComponent(runFollowUpMatch[1]!);
      let body: { content?: string; author?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      if (!body.content?.trim()) {
        return jsonResponse({ error: "Field 'content' is required." }, 400);
      }

      const sync = url.searchParams.get("sync") === "true";
      try {
        const result = await deps.runEngine.submitFollowUp(
          runId,
          { content: body.content, author: getAuthor(body.author) },
          { deferWake: sync },
        );
        if (sync) {
          const finalRun = await deps.runEngine.executeRun(runId);
          const messages = await deps.stateStore.listRunMessages(runId);
          return jsonResponse({ run: finalRun, message: result.message, messages }, 200);
        }
        return jsonResponse(result, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("not found")
          ? 404
          : msg.includes("waiting on a human gate")
            ? 409
            : 400;
        return jsonResponse({ error: msg }, status);
      }
    }

    const runCancelMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/cancel$/);
    if (runCancelMatch && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const runId = decodeURIComponent(runCancelMatch[1]!);
      try {
        const run = await deps.runEngine.cancelRun(runId);
        return jsonResponse({ run }, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    }

    const runInterruptMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/interrupt$/);
    if (runInterruptMatch && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const runId = decodeURIComponent(runInterruptMatch[1]!);
      try {
        const run = await deps.runEngine.interruptRun(runId);
        return jsonResponse({ run }, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("not found") ? 404 : 409;
        return jsonResponse({ error: msg }, status);
      }
    }

    // === Slice 9: On-demand Run Scoring (/api/v1/runs/:id/score & /scores) ===
    const runScoresMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/scores$/);
    if (runScoresMatch && req.method === "GET") {
      const runId = decodeURIComponent(runScoresMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const scores = await deps.stateStore.listScoresForRun(runId);
      return jsonResponse({ scores, missingScores: await deps.stateStore.listMissingScores({ runId }) });
    }

    const runScorePostMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/score$/);
    if (runScorePostMatch && req.method === "POST") {
      const runId = decodeURIComponent(runScorePostMatch[1]!);
      let body: { scorerSlug?: string } = {};
      try {
        const text = await req.text();
        if (text.trim()) body = JSON.parse(text) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const scorerEngine = deps.scorerEngine ?? new ScorerEngine({ stateStore: deps.stateStore });
      try {
        const result = await scorerEngine.scoreRun(currentFactory, runId, {
          ...(body.scorerSlug ? { scorerSlug: body.scorerSlug } : {}),
        });
        if (result.scores.length + result.missingScores.length > 0) {
          eventBus.publish({ type: "scores_updated", runId, payload: result.scores });
        }
        return jsonResponse(result, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    }

    // === Slice 10: Multi-Agent Child Runs & Durable Mailbox ===
    const runSubagentsMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/subagents$/);
    if (runSubagentsMatch && req.method === "GET") {
      const runId = decodeURIComponent(runSubagentsMatch[1]!);
      const parent = await deps.stateStore.getRun(runId);
      if (!parent) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const subagents = deps.runEngine
        ? await deps.runEngine.listInlineSubagents(runId)
        : readInlineSubagentRecords(parent.outputs);
      return jsonResponse({ parentRunId: runId, subagents });
    }

    const runChildrenMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/children$/);
    if (runChildrenMatch && req.method === "GET") {
      const runId = decodeURIComponent(runChildrenMatch[1]!);
      const parent = await deps.stateStore.getRun(runId);
      if (!parent) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const [children, subagents] = await Promise.all([
        deps.stateStore.listRuns({ parentRunId: runId, limit: 100 }),
        deps.runEngine
          ? deps.runEngine.listInlineSubagents(runId)
          : Promise.resolve(readInlineSubagentRecords(parent.outputs)),
      ]);
      return jsonResponse({ children, subagents });
    }

    if (runChildrenMatch && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const parentRunId = decodeURIComponent(runChildrenMatch[1]!);
      let body: {
        prompt?: string;
        title?: string;
        worker?: string;
        harness?: string;
        model?: string;
        runner?: string;
        repo?: RunRepoSpec;
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (!body.prompt?.trim()) {
        return jsonResponse({ error: "Field 'prompt' is required." }, 400);
      }
      const sync = url.searchParams.get("sync") === "true";
      try {
        const spawned = await deps.runEngine.spawnChildRun(
          parentRunId,
          {
            prompt: body.prompt,
            title: body.title,
            worker: body.worker,
            harness: body.harness,
            model: body.model,
            runner: body.runner,
            repo: body.repo,
          },
          { deferWake: sync },
        );
        if (sync) {
          const finalRun = await deps.runEngine.executeRun(spawned.run.id);
          return jsonResponse({ run: finalRun, mailbox: spawned.mailbox }, 201);
        }
        return jsonResponse(spawned, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("not found") ? 404 : msg.includes("not permitted") ? 403 : 400;
        return jsonResponse({ error: msg }, status);
      }
    }

    const runMailboxMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/mailbox$/);
    if (runMailboxMatch && req.method === "GET") {
      const runId = decodeURIComponent(runMailboxMatch[1]!);
      const run = await deps.stateStore.getRun(runId);
      if (!run) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const messages = await deps.stateStore.listMailboxMessages(runId);
      return jsonResponse({ messages });
    }

    if (runMailboxMatch && req.method === "POST") {
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const fromRunId = decodeURIComponent(runMailboxMatch[1]!);
      let body: { toRunId?: string; body?: string; kind?: RunMailboxKind };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (!body.toRunId?.trim() || !body.body?.trim()) {
        return jsonResponse({ error: "Fields 'toRunId' and 'body' are required." }, 400);
      }
      try {
        const message = await deps.runEngine.postMailboxMessage({
          fromRunId,
          toRunId: body.toRunId.trim(),
          body: body.body,
          kind: body.kind,
        });
        return jsonResponse({ message }, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    }

    // === Slice 10: Benchmark Suites API (/api/v1/benchmarks) ===
    if (pathname === "/api/v1/benchmarks" && req.method === "GET") {
      const suites = Object.values(currentFactory.benchmarks);
      const benchRuns = await deps.stateStore.listBenchmarkRuns(25);
      const enrichedRuns = await Promise.all(
        benchRuns.map(async (run) => {
          const trials = await deps.stateStore.listBenchmarkTrials(run.id);
          return {
            benchmarkRun: run,
            trials,
            summaryByConfig: summarizeBenchmarkTrials(trials),
          };
        }),
      );
      return jsonResponse({ suites, runs: enrichedRuns });
    }

    const benchRunGetMatch = pathname.match(/^\/api\/v1\/benchmarks\/runs\/([^/]+)$/);
    if (benchRunGetMatch && req.method === "GET") {
      const id = decodeURIComponent(benchRunGetMatch[1]!);
      const benchmarkRun = await deps.stateStore.getBenchmarkRun(id);
      if (!benchmarkRun) return jsonResponse({ error: `Benchmark run '${id}' not found.` }, 404);
      const trials = await deps.stateStore.listBenchmarkTrials(id);
      return jsonResponse({
        benchmarkRun,
        trials,
        summaryByConfig: summarizeBenchmarkTrials(trials),
      });
    }

    const benchTriggerMatch = pathname.match(/^\/api\/v1\/benchmarks\/([^/]+)\/run$/);
    if (benchTriggerMatch && req.method === "POST") {
      if (!deps.benchmarkEngine) {
        return jsonResponse(
          { error: "BenchmarkEngine is not configured on this server." },
          501,
        );
      }
      const suiteSlug = decodeURIComponent(benchTriggerMatch[1]!);
      let body: { configFilter?: string[]; taskFilter?: string[] } = {};
      try {
        const text = await req.text();
        if (text.trim()) body = JSON.parse(text) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      try {
        const result = await deps.benchmarkEngine.runSuite(currentFactory, suiteSlug, body);
        return jsonResponse(result, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("Unknown benchmark") ? 404 : 400);
      }
    }

    // === Per-repository secrets API (/api/v1/repo-secrets, admin-only) ===
    if (pathname === "/api/v1/repo-secrets") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) {
        return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      }
      if (!repoFactories) {
        return jsonResponse(
          { error: "Repository secrets are not configured on this server." },
          501,
        );
      }

      const parseRepoTarget = (
        rawRepo: string | undefined,
        rawForge: string | undefined,
      ): { ok: true; repo: RepoIdentity } | { ok: false; error: string } => {
        const forgeName = (rawForge?.trim() || "github").toLowerCase();
        if (!repoFactories.getForge(forgeName)) {
          return {
            ok: false,
            error: `Code host '${forgeName}' isn't configured. Choose one of: ${repoFactories.forgeNames.join(", ")}.`,
          };
        }
        const trimmed = rawRepo?.trim() ?? "";
        const slash = trimmed.lastIndexOf("/");
        if (slash < 1 || slash === trimmed.length - 1 || trimmed.includes(":")) {
          return { ok: false, error: "The repo must be given as owner/name." };
        }
        const owner = trimmed.slice(0, slash).trim();
        const name = trimmed.slice(slash + 1).trim();
        if (![...owner.split("/"), name].every(isSafePathPart)) {
          return { ok: false, error: "The repo name contains an unsupported path segment." };
        }
        const identified = repoFactories.identify({
          codeForge: forgeName as RunRepoSpec["codeForge"],
          owner,
          name,
        });
        if (!identified) {
          return { ok: false, error: "The repo must be given as owner/name." };
        }
        return { ok: true, repo: identified };
      };

      if (req.method === "GET") {
        return jsonResponse({
          repos: repoFactories.secrets.listAll(),
          forges: repoFactories.forgeNames,
          repoFactoriesEnabled: !repoFactories.offReason,
          ...(repoFactories.offReason ? { repoFactoriesOffReason: repoFactories.offReason } : {}),
        });
      }

      if (req.method === "PUT") {
        let body: { codeForge?: string; repo?: string; secretName?: string; value?: string };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const target = parseRepoTarget(body.repo, body.codeForge);
        if (!target.ok) return jsonResponse({ error: target.error }, 400);
        const secretName = typeof body.secretName === "string" ? body.secretName.trim() : "";
        const value = typeof body.value === "string" ? body.value : "";
        if (!secretName) return jsonResponse({ error: "Field 'secretName' is required." }, 400);
        try {
          const canonical = await repoFactories.findCurrentName(target.repo);
          repoFactories.secrets.set(canonical, secretName, value);
          return jsonResponse({
            ok: true,
            repo: canonical,
            secrets: repoFactories.secrets.list(canonical),
          });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "DELETE") {
        let body: { codeForge?: string; repo?: string; secretName?: string } = {};
        try {
          const text = await req.text();
          if (text.trim()) body = JSON.parse(text) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const rawRepo = body.repo ?? url.searchParams.get("repo") ?? undefined;
        const rawForge = body.codeForge ?? url.searchParams.get("codeForge") ?? undefined;
        const secretName = (body.secretName ?? url.searchParams.get("secretName") ?? "").trim();
        const target = parseRepoTarget(rawRepo, rawForge);
        if (!target.ok) return jsonResponse({ error: target.error }, 400);
        if (!secretName) return jsonResponse({ error: "Field 'secretName' is required." }, 400);

        let removedRepo = target.repo;
        let removed = repoFactories.secrets.remove(target.repo, secretName);
        if (!removed) {
          const canonical = await repoFactories.findCurrentName(target.repo);
          if (getRepoKey(canonical) !== getRepoKey(target.repo)) {
            removed = repoFactories.secrets.remove(canonical, secretName);
            if (removed) removedRepo = canonical;
          }
        }
        if (!removed) {
          return jsonResponse(
            {
              error: `${target.repo.owner}/${target.repo.name} doesn't have a secret called ${secretName}.`,
            },
            404,
          );
        }
        return jsonResponse({
          ok: true,
          repo: removedRepo,
          secrets: repoFactories.secrets.list(removedRepo),
        });
      }

      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    // === Provider credentials API (/api/v1/providers, /api/v1/onboarding) ===
    if (pathname === "/api/v1/providers" || pathname.startsWith("/api/v1/providers/")) {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      const providerCredentials = deps.providerCredentials;
      if (!providerCredentials) {
        return jsonResponse({ error: "Provider credentials are not configured on this server." }, 501);
      }
      return handleProviderCredentialsApi(req, url, pathname, {
        store: providerCredentials,
        principal,
        ...(deps.providerFetch ? { fetchImpl: deps.providerFetch } : {}),
        harnessIds: providerHarnessIds,
      });
    }

    if (pathname === "/api/v1/onboarding") {
      const providerCredentials = deps.providerCredentials;
      if (!providerCredentials) {
        return jsonResponse({ error: "Provider credentials are not configured on this server." }, 501);
      }
      return handleOnboardingApi(req, {
        store: providerCredentials,
        principal,
        authEnabled: authConfig.enabled,
        ...(deps.providerFetch ? { fetchImpl: deps.providerFetch } : {}),
        harnessIds: providerHarnessIds,
      });
    }

    // === Tier 3 Platform APIs (Spend Analytics, Run Files, Server Factory Files, Webhook Deliveries) ===
    if (pathname === "/api/v1/factory/files" && req.method === "PUT") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) {
        return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      }
    }
    const platformResponse = await handlePlatformApiRequest(req, url, {
      getFactory: () => currentFactory,
      onFactoryReloaded: (updated) => {
        currentFactory = updated;
        blueprintGraph = buildBlueprintGraph(updated);
        deps.runEngine?.setFactory(updated);
        deps.onFactoryReloaded?.(updated);
      },
      stateStore: deps.stateStore,
      artifactStore: deps.artifactStore,
      getSnapshotBundle: deps.runEngine
        ? (runId) => deps.runEngine!.getSnapshotBundle(runId)
        : undefined,
    });
    if (platformResponse) {
      return platformResponse;
    }

    if (pathname.startsWith("/api/")) {
      return jsonResponse({ error: `Not found: ${req.method} ${pathname}` }, 404);
    }

    if (deps.staticDir) {
      const staticRes = serveStaticFile(deps.staticDir, pathname);
      if (staticRes) return staticRes;
    }

    return new Response(
      "DeepFactory Control Plane API is running. Visit /api/health or start the web UI.",
      { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  };
}

export interface StartServerOptions extends ControlPlaneDeps {
  host?: string;
  port?: number;
}

export function startControlPlaneServer(options: StartServerOptions) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const eventBus = options.eventBus ?? new ControlPlaneEventBus();
  const mcpTokenSecret =
    options.mcpTokenSecret ??
    options.runEngine?.getMultiAgentMcpConfig()?.tokenSecret ??
    process.env.DEEPFACTORY_MCP_SECRET ??
    randomBytes(32).toString("hex");
  let currentFactory = options.factory;
  const handler = createControlPlaneHandler({
    ...options,
    eventBus,
    mcpTokenSecret,
    onFactoryReloaded: (factory) => {
      currentFactory = factory;
      options.onFactoryReloaded?.(factory);
    },
  });

  let cronScheduler: CronScheduler | null = null;
  if (options.enableCron !== false) {
    const dispatcher = new AutomationDispatcher({
      getFactory: () => currentFactory,
      orchestrator: options.orchestrator,
      runEngine: options.runEngine,
      runSync: true,
      onTaskUpdated: (outcome) => publishOutcome(eventBus, outcome),
      onRunUpdated: (run) => {
        eventBus.publish({ type: "run_updated", runId: run.id, payload: run });
      },
    });
    cronScheduler = new CronScheduler({
      getFactory: () => currentFactory,
      stateStore: options.stateStore,
      onTrigger: async (event) => {
        await dispatcher.dispatch(event);
      },
    });
    cronScheduler.start();
  }

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    fetch: handler,
  });

  // Automatically wire the bound Control Plane URL + HMAC secret into CloudAgentRunEngine
  // so every sandboxed run receives the deepfactory-agents MCP bridge out of the box
  if (options.runEngine && !options.runEngine.getMultiAgentMcpConfig()) {
    const loopbackHost = server.hostname === "0.0.0.0" ? "127.0.0.1" : server.hostname;
    const controlPlaneUrl =
      options.mcpControlPlaneUrl ??
      process.env.DEEPFACTORY_INTERNAL_URL ??
      `http://${loopbackHost}:${server.port}`;
    options.runEngine.setMultiAgentMcpConfig({
      controlPlaneUrl,
      tokenSecret: mcpTokenSecret,
      enabled: true,
    });
  }

  void removeLeftoverPushes().catch(() => {});

  const workerPool = options.workerPool;
  if (workerPool && options.enableWorker !== false) {
    workerPool.start();
  }

  const taskRecovery = new TaskRecoveryLoop({
    orchestrator: options.orchestrator,
    onOutcome: (outcome) => publishOutcome(eventBus, outcome),
  });
  if (options.enableWorker !== false) taskRecovery.start();

  const publishProjectTaskUpdated = (
    task: Parameters<typeof buildProjectTaskUpdatedPayload>[0],
    action: Parameters<typeof buildProjectTaskUpdatedPayload>[1],
  ) => {
    eventBus.publish({
      type: "project_task_updated",
      workspaceId: task.workspaceId,
      payload: buildProjectTaskUpdatedPayload(task, action),
    });
  };
  const publishProjectDocumentUpdated = (
    doc: Parameters<typeof buildProjectDocumentUpdatedPayload>[0],
    action: Parameters<typeof buildProjectDocumentUpdatedPayload>[1],
  ) => {
    eventBus.publish({
      type: "project_document_updated",
      workspaceId: doc.workspaceId,
      payload: buildProjectDocumentUpdatedPayload(doc, action),
    });
  };
  options.runEngine?.setProjectTaskUpdatedCallback(publishProjectTaskUpdated);
  options.runEngine?.setProjectDocumentUpdatedCallback(publishProjectDocumentUpdated);
  options.orchestrator.setProjectTaskUpdatedCallback(publishProjectTaskUpdated);

  const coordinatorLoop = options.coordinatorLoop;
  if (coordinatorLoop && options.enableWorker !== false && options.enableCoordinator !== false) {
    options.runEngine?.setCoordinatorWakeCallback((_workspaceId, delayMs) =>
      coordinatorLoop.wake(delayMs),
    );
    options.orchestrator.setCoordinatorWakeCallback((_workspaceId, delayMs) =>
      coordinatorLoop.wake(delayMs),
    );
    coordinatorLoop.start();
  }

  const origStop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    cronScheduler?.stop();
    workerPool?.stop();
    taskRecovery.stop();
    options.runEngine?.setProjectTaskUpdatedCallback(undefined);
    options.runEngine?.setProjectDocumentUpdatedCallback(undefined);
    options.orchestrator.setProjectTaskUpdatedCallback(undefined);
    if (coordinatorLoop) {
      options.runEngine?.setCoordinatorWakeCallback(undefined);
      options.orchestrator.setCoordinatorWakeCallback(undefined);
      void coordinatorLoop.stop();
    }
    return origStop(closeActiveConnections);
  };

  return server;
}
