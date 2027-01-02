import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  FactoryDefinitionConfig,
  FactoryResolution,
  FactorySnapshotRecord,
  FactorySource,
  FactorySourceFile,
  GateRecord,
  IncomingHttpRequest,
  NormalizedEvent,
  LibraryDocumentAuthorKind,
  TaskPriority,
  TaskPrRef,
  TaskRecord,
  TaskStatus,
  AttachmentRef,
  TaskUpdatePatch,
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
  BlueprintRunRecord,
  UserQuestionAnswer,
  UserQuestionRecord,
  FactoryDefinitionMode,
  FactoryRecord,
  FactoryStatus,
  FactoryUpdatePatch,
  RunKind,
  PageCursor,
  NotificationDeliveryRecord,
  NotificationFormat,
  NotificationKind,
  NotificationSubscriptionRecord,
  CanonicalOutboundEvent,
  AuditEventListFilter,
  FactoryScheduleKind,
  FactoryScheduleLaunch,
  FactorySchedulePatch,
  FactoryScheduleRecord,
} from "@deepagentsdk/factory-protocol";
import {
  decodePageCursor,
  encodePageCursor,
  getRepoKey,
  VersionConflictError,
} from "@deepagentsdk/factory-protocol";
import type { BlueprintEdge, CompiledFactory, Diagnostic, ResolvedBlueprint } from "@deepagentsdk/factory-spec";
import {
  authenticateCredentials,
  authenticateRequest,
  authorizeFactory,
  authorizeFactoryCapability,
  buildClearSessionCookieHeader,
  buildSetCookieHeader,
  buildSetSessionCookieHeader,
  checkAuthenticatedRequest,
  createSessionCookieValue,
  isFactoryInScope,
  isFactoryScopedPrincipal,
  verifyApiKey,
  requireAdminRole,
  sha256Hex,
  SecretRedactor,
  type AuthenticatedPrincipal,
  type AuthorizationDenied,
  type ControlPlaneAuthConfig,
  type FactoryCapability,
  type RunBudgetConfig,
} from "./auth-guardrails.ts";
import { createAccountsService, INVITE_COOKIE_NAME } from "./accounts.ts";
import { recordAuditEvent, sanitizeAuditEvent } from "./audit-log.ts";
import {
  BudgetPolicy,
  buildBudgetSettingsPayload,
  parseBudgetSettingsInput,
  resolveEffectiveBudgetPolicy,
  type DeploymentBudgets,
} from "./budget-policy.ts";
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
import {
  type CloudAgentRunEngine,
  type RunWorkerPool,
  RunFollowUpConflictError,
  UnknownWorkerError,
} from "./cloud-agent-runner.ts";
import { MODEL_GATEWAY_PATH } from "./model-gateway.ts";
import type { CoordinatorLoop } from "./coordinator-loop.ts";
import { CronScheduler, formatUtcMinuteKey, matchesCron, nextCronOccurrence, parseCronExpression } from "./cron.ts";
import {
  explainIgnoredComment,
  handleGitHubPrCommentTrigger,
  parseAgentMentionCommand,
  parseGitHubCommentRoles,
  verifyAndHandleSlackWebhook,
  verifyAndHandleTeamsWebhook,
} from "./interactive-triggers.ts";
import { MULTI_AGENT_MCP_PATH, MultiAgentMcpServer } from "./multi-agent-mcp.ts";
import type { WorkflowExecutor } from "./workflow-executor.ts";
import type { ResolvedWorkflowConfig, RuntimeWorkflowConfig } from "./workflow-types.ts";
import { parseUserQuestionAnswers, UserQuestionValidationError } from "./user-questions.ts";
import { TaskConflictError, type BlueprintOrchestrator, type RunTaskOutcome } from "./orchestrator.ts";
import { getMergeName } from "./parallel-stages.ts";
import {
  buildLibraryDocumentUpdatedPayload,
  buildTaskUpdatedPayload,
  collectBlueprintRunPrRefs,
  enrichBlueprintRunWithPrs,
  extractPrRefFromRun,
  linkRunToTask,
  readBlueprintRunTaskLink,
  readRunTaskLink,
  type TaskUpdateAction,
} from "./task-run-sync.ts";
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
import { saveFactoryVersion } from "./factory-version.ts";
import { collectFactorySourceFiles, handlePlatformApiRequest } from "./platform-api.ts";
import {
  buildFactoryConfigRecord,
  buildFactoryResolution,
  pinFactoryResolution,
  resolveFactoryDefinitionChain,
  resolveFactoryEffectiveDefinition,
  summarizeCompiledFactory,
  validateFactoryConfigFiles,
  type FactorySummary,
  type ServerFactoryResolution,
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
  type BlueprintRunSessionSummary,
} from "./task-sessions.ts";
import { verifyAndNormalizeGitHubWebhook, verifyCustomWebhook } from "./webhook-ingress.ts";
import {
  buildOutboundEventData,
  defaultEventsForKind,
  defaultFormatForKind,
  isKnownNotificationFormat,
  isRunUpdatedTransition,
  isSubscribableEventType,
  NOTIFICATION_EVENT_TYPES,
  NotificationUrlError,
  NotificationValidationError,
  redactWebhookUrl,
  validateNotificationUrl,
  WebhookEventDispatcher,
  type HostResolver,
  type OutboundEventContext,
  type WebhookFetchLike,
} from "./webhook-dispatcher.ts";
import {
  generateNotificationSecret,
  NotificationSecretError,
  NotificationSecretStore,
  notificationSecretLast4,
  validateNotificationSecret,
} from "./notification-secrets.ts";
import type { RuntimeNotificationsConfig } from "./runtime-config.ts";
import {
  normalizeFactoryLibraryPath,
  normalizeFactoryLibraryPrefix,
  parseIfMatchHeader,
  FactoryLibrary,
  FactoryLibraryError,
  type FactoryStoreQuotas,
} from "./workspace-library.ts";
import {
  attachmentExtensionForContentType,
  formatAttachmentsManifest,
  isAllowedAttachmentContentType,
  MAX_ATTACHMENT_BYTES,
  validateAttachmentRefs,
} from "./workspace-store-sandbox.ts";
import {
  buildFactoryFiles,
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
  "cursor-pagination",
  "idempotency-keys",
  "audit-log",
] as const;

const CODE_HOSTS = ["github", "gitlab", "azure-devops", "origin", "bitbucket"] as const;
const WORKSPACE_STATUSES = new Set<FactoryStatus>(["active", "paused", "archived"]);
const WORKSPACE_FACTORY_CHOICES = new Set<FactoryDefinitionMode>(["auto", "repo", "server"]);
const PROJECT_TASK_STATUSES = new Set<TaskStatus>([
  "queued",
  "in_progress",
  "needs_you",
  "in_review",
  "done",
  "cancelled",
]);
const PROJECT_TASK_PRIORITIES = new Set<TaskPriority>(["low", "medium", "high", "urgent"]);
const PROJECT_TASK_PR_STATES = new Set(["open", "draft", "merged", "closed"]);
const PROJECT_DOCUMENT_AUTHOR_KINDS = new Set<LibraryDocumentAuthorKind>([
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

export type LiveStreamEventType =
  | "connected"
  | "blueprint_run_created"
  | "blueprint_run_updated"
  | "task_updated"
  | "run_updated"
  | "message_updated"
  | "event"
  | "gate_opened"
  | "gate_answered"
  | "question_opened"
  | "question_answered"
  | "scores_updated"
  | "factory_updated"
  | "factory_message_updated"
  | "library_document_updated"
  | "schedule_updated";

export interface LiveStreamMessage {
  type: LiveStreamEventType;
  blueprintRunId?: string;
  runId?: string;
  factoryId?: string;
  seq?: number;
  payload: unknown;
  ts: string;
}

export type LiveStreamSchema = 1 | 2;

const LEGACY_STREAM_EVENT_TYPES: Partial<Record<LiveStreamEventType, string>> = {
  blueprint_run_created: "task_updated",
  blueprint_run_updated: "task_updated",
  task_updated: "project_task_updated",
  factory_updated: "workspace_updated",
  factory_message_updated: "workspace_message_updated",
  library_document_updated: "project_document_updated",
};

const LEGACY_RECORD_KEYS: Record<string, string> = {
  blueprintRunId: "taskId",
  factoryId: "workspaceId",
  definitionSource: "factorySource",
  definitionName: "factoryName",
  definitionMode: "factoryChoice",
  blueprintRun: "task",
  blueprintRuns: "tasks",
  factories: "workspaces",
  factory: "workspace",
};

/** Schema 1 SSE payloads keep the legacy record field names (taskId/workspaceId/factorySource). */
function toLegacyStreamValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toLegacyStreamValue);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const renamed = LEGACY_RECORD_KEYS[key] ?? key;
    out[renamed] = toLegacyStreamValue(entry);
  }
  if (Array.isArray(out.linkedRunIds) && out.linkedTaskIds === undefined) {
    out.linkedTaskIds = out.linkedRunIds.filter(
      (id): id is string => typeof id === "string" && !id.startsWith("run-"),
    );
  }
  return out;
}

function serializeStreamMessage(
  msg: LiveStreamMessage,
  schema: LiveStreamSchema,
): Record<string, unknown> {
  if (schema === 2) return msg as unknown as Record<string, unknown>;
  const { factoryId, blueprintRunId, ...rest } = msg;
  const legacyType = LEGACY_STREAM_EVENT_TYPES[msg.type] ?? msg.type;
  return {
    ...rest,
    type: legacyType,
    ...(blueprintRunId !== undefined ? { taskId: blueprintRunId } : {}),
    ...(factoryId !== undefined ? { workspaceId: factoryId } : {}),
    payload: toLegacyStreamValue(rest.payload),
  };
}

function parseStreamSchema(raw: string | null): LiveStreamSchema {
  return raw === "2" ? 2 : 1;
}

/** Adds legacy aliases next to canonical fields on legacy 'api/tasks' responses. */
function withLegacyAliases(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withLegacyAliases);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = withLegacyAliases(entry);
  }
  if (typeof out.blueprintRunId === "string" && out.taskId === undefined) out.taskId = out.blueprintRunId;
  if (typeof out.factoryId === "string" && out.workspaceId === undefined) out.workspaceId = out.factoryId;
  if (out.definitionSource !== undefined && out.factorySource === undefined) out.factorySource = out.definitionSource;
  if (out.definitionName !== undefined && out.factoryName === undefined) out.factoryName = out.definitionName;
  if (out.definitionMode !== undefined && out.factoryChoice === undefined) out.factoryChoice = out.definitionMode;
  if (Array.isArray(out.linkedRunIds) && out.linkedTaskIds === undefined) {
    out.linkedTaskIds = out.linkedRunIds.filter(
      (id): id is string => typeof id === "string" && !id.startsWith("run-"),
    );
  }
  return out;
}

/** Maps canonical factory API payloads into the legacy 'api/v1/workspaces' envelope. */
function toLegacyWorkspaceBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toLegacyWorkspaceBody);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const renamed =
      key === "activeBlueprintRunsCount" ? "activeTasksCount" : (LEGACY_RECORD_KEYS[key] ?? key);
    out[renamed] = toLegacyWorkspaceBody(entry);
  }
  if (Array.isArray(out.linkedRunIds) && out.linkedTaskIds === undefined) {
    out.linkedTaskIds = out.linkedRunIds.filter(
      (id): id is string => typeof id === "string" && !id.startsWith("run-"),
    );
  }
  return out;
}

const SCHEDULE_LAUNCH_KEYS = [
  "prompt",
  "title",
  "repo",
  "worker",
  "harness",
  "model",
  "reasoningLevel",
  "runner",
  "startStage",
  "budget",
] as const;

function mergeScheduleLaunchInput(
  base: FactoryScheduleLaunch | undefined,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const raw: Record<string, unknown> = base ? { ...(base as unknown as Record<string, unknown>) } : {};
  const apply = (source: Record<string, unknown>) => {
    for (const key of SCHEDULE_LAUNCH_KEYS) {
      if (!(key in source)) continue;
      const value = source[key];
      if (value === null) delete raw[key];
      else raw[key] = value;
    }
  };
  if (body.launch && typeof body.launch === "object" && !Array.isArray(body.launch)) {
    apply(body.launch as Record<string, unknown>);
  }
  apply(body);
  return raw;
}

function validateScheduleCron(
  raw: unknown,
  now: Date = new Date(),
): { ok: true; cron: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "Field \"cron\" is required: a 5-field UTC cron expression." };
  }
  const cron = raw.trim().replace(/\s+/g, " ");
  try {
    parseCronExpression(cron);
    if (!nextCronOccurrence(cron, now)) {
      return { ok: false, error: `Cron expression \"${cron}\" never fires.` };
    }
    return { ok: true, cron };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function serializeFactorySchedule(
  schedule: FactoryScheduleRecord,
  now: Date = new Date(),
): FactoryScheduleRecord {
  let nextRunAt: string | null = null;
  try {
    nextRunAt = nextCronOccurrence(schedule.cron, now)?.toISOString() ?? null;
  } catch {
    nextRunAt = null;
  }
  return { ...schedule, nextRunAt };
}

export interface FactorySummaryItem {
  factory: FactoryRecord;
  activeRunsCount: number;
  activeBlueprintRunsCount: number;
  openGatesCount: number;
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
  definitionSource?: FactorySource;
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
  definitionSource: FactorySource | undefined,
  currentFactory: CompiledFactory,
  edit?: RunFactoryPayload["edit"],
  resolution?: FactoryResolution,
): RunFactoryPayload {
  const gitSha = definitionSource?.commit ?? snapshot.gitSha;
  let files = snapshot.files;
  let filesAvailable = Array.isArray(files) && files.length > 0;
  // Legacy server-factory snapshots saved before source-file capture can still read disk when
  // the server's live compiled factory is unchanged. Never guess if it changed or came from a repo.
  if (!filesAvailable && !definitionSource && currentFactory.rootDir) {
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
    sourceKind: definitionSource ? "repo" : "server",
    ...(definitionSource ? { definitionSource } : {}),
    ...(resolution ? { resolution } : {}),
    ...(gitSha ? { gitSha } : {}),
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
  task: BlueprintRunRecord,
  snapshot: FactorySnapshotRecord | null,
  runs: RunRecord[],
  gates: GateRecord[],
): Promise<{
  sessions: BlueprintRunSessionSummary[];
  foremanRunId?: string;
  sessionByRunId: Record<string, string>;
}> {
  const stored = await stateStore.listSessionsForBlueprintRun(task.id);
  const options = {
    blueprintRunId: task.id,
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
  /** Optional background WorkflowExecutor managed by startControlPlaneServer. */
  workflowExecutor?: WorkflowExecutor;
  /** Dynamic workflow server limits (defaults from spec §4.6). */
  workflowConfig?: RuntimeWorkflowConfig | ResolvedWorkflowConfig;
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
  workspaceStoreQuotas?: FactoryStoreQuotas;
  /** Optional shared FactoryLibrary instance (defaults to runEngine.getFactoryLibrary() or stateStore + artifactStore). */
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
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
  /** Global outbound notification flags (runtime.yaml `notifications`). */
  notifications?: RuntimeNotificationsConfig;
  /** Override the notification secret store (defaults to `notifications.secretsDir`). */
  notificationSecretStore?: NotificationSecretStore;
  /** Override the outbound dispatcher (used by `startControlPlaneServer` and tests). */
  eventWebhookDispatcher?: WebhookEventDispatcher;
  /** For tests: injects fetch and DNS resolution for outbound webhook deliveries. */
  notificationFetch?: WebhookFetchLike;
  notificationResolveHost?: HostResolver;
  /** Worker delivery poll interval (default 5000ms). */
  notificationDeliveryIntervalMs?: number;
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

function notificationsAllowed(deps: ControlPlaneDeps): boolean {
  return deps.notifications?.enabled !== false;
}

function notificationSecretStoreFor(deps: ControlPlaneDeps): NotificationSecretStore {
  if (deps.notificationSecretStore) return deps.notificationSecretStore;
  return new NotificationSecretStore({
    dir: deps.notifications?.secretsDir ?? ".factory/notification-secrets",
  });
}

function notificationDispatcherFor(
  deps: ControlPlaneDeps,
  stateStore: StateStore,
  secretStore: NotificationSecretStore,
): WebhookEventDispatcher {
  if (deps.eventWebhookDispatcher) return deps.eventWebhookDispatcher;
  const fallbackRedactors = [new SecretRedactor(), ...(deps.secretRedactor ? [deps.secretRedactor] : [])];
  return new WebhookEventDispatcher({
    stateStore,
    secretStore,
    allowPrivateTargets: deps.notifications?.allowPrivateTargets === true,
    ...(deps.notificationFetch ? { fetchImpl: deps.notificationFetch } : {}),
    ...(deps.notificationResolveHost ? { resolveHost: deps.notificationResolveHost } : {}),
    ...(deps.publicUrl ? { controlPlaneUrl: deps.publicUrl } : {}),
    redactText: (text) => fallbackRedactors.reduce((acc, r) => r.redactString(acc), text),
  });
}

function publicNotificationSubscription(
  subscription: NotificationSubscriptionRecord,
  summary?: { total: number; pending: number; delivered: number; failed: number; dead: number },
  lastDelivery?: NotificationDeliveryRecord | null,
): Record<string, unknown> {
  const teams = subscription.kind === "teams" || subscription.format === "teams";
  return {
    id: subscription.id,
    factoryId: subscription.factoryId,
    kind: subscription.kind,
    name: subscription.name,
    url: teams ? redactWebhookUrl(subscription.url) : subscription.url,
    format: subscription.format,
    events: subscription.events,
    enabled: subscription.enabled,
    hasSecret: Boolean(subscription.secretCiphertext),
    secretLast4: subscription.secretLast4 ?? null,
    ...(subscription.createdBy ? { createdBy: subscription.createdBy } : {}),
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
    ...(summary ? { deliverySummary: summary } : {}),
    ...(lastDelivery
      ? {
          lastDelivery: {
            id: lastDelivery.id,
            eventType: lastDelivery.eventType,
            status: lastDelivery.status,
            httpStatus: lastDelivery.httpStatus ?? null,
            attempt: lastDelivery.attempt,
            error: lastDelivery.error ?? null,
            responseMs: lastDelivery.responseMs ?? null,
            createdAt: lastDelivery.createdAt,
            deliveredAt: lastDelivery.deliveredAt ?? null,
          },
        }
      : {}),
  };
}

function publicNotificationDelivery(delivery: NotificationDeliveryRecord): Record<string, unknown> {
  return {
    id: delivery.id,
    subscriptionId: delivery.subscriptionId,
    factoryId: delivery.factoryId,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    payloadJson: delivery.payloadJson,
    status: delivery.status,
    attempt: delivery.attempt,
    httpStatus: delivery.httpStatus ?? null,
    error: delivery.error ?? null,
    responseMs: delivery.responseMs ?? null,
    nextAttemptAt: delivery.nextAttemptAt ?? null,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt ?? null,
  };
}

function logNotificationAudit(
  action: string,
  details: {
    factoryId: string;
    subscriptionId: string;
    actor?: string;
    kind?: string;
    url?: string;
  },
): void {
  // Structured, redacted audit line: never includes secrets or URL query strings.
  const line = {
    audit: "notification_subscription",
    action,
    factoryId: details.factoryId,
    subscriptionId: details.subscriptionId,
    ...(details.actor ? { actor: details.actor } : {}),
    ...(details.kind ? { kind: details.kind } : {}),
    ...(details.url ? { destination: redactWebhookUrl(details.url) } : {}),
    at: new Date().toISOString(),
  };
  console.info(JSON.stringify(line));
}

function parseNotificationKind(raw: unknown): NotificationKind | null {
  if (raw === undefined || raw === null || raw === "") return "t3code";
  return raw === "t3code" || raw === "teams" || raw === "generic" ? raw : null;
}

function parseNotificationEvents(
  raw: unknown,
  kind: NotificationKind,
): { ok: true; events: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, events: defaultEventsForKind(kind) };
  }
  if (!Array.isArray(raw)) return { ok: false, error: "Field 'events' must be an array of event names or ['*']." };
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "Each entry in 'events' must be a non-empty string." };
    }
    const name = item.trim();
    if (name !== "*" && !(NOTIFICATION_EVENT_TYPES as readonly string[]).includes(name)) {
      return { ok: false, error: `Unknown notification event '${name}'.` };
    }
    seen.add(name);
  }
  if (seen.size === 0) return { ok: false, error: "Field 'events' must select at least one event (or ['*'])." };
  if (seen.has("*")) return { ok: true, events: ["*"] };
  return { ok: true, events: [...seen] };
}

function notificationErrorResponse(error: unknown): Response {
  if (error instanceof NotificationUrlError) {
    return jsonResponse({ error: error.message, code: error.code }, 400);
  }
  if (error instanceof NotificationValidationError) {
    return jsonResponse({ error: error.message, code: error.code }, 400);
  }
  if (error instanceof NotificationSecretError) {
    return jsonResponse({ error: error.message, code: "INVALID_NOTIFICATION_SECRET" }, 400);
  }
  return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
}

async function readNotificationJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NotificationValidationError("Request body must be a JSON object.", "INVALID_BODY");
  }
  return parsed as Record<string, unknown>;
}

function notificationFactoryNotConfigured(): Response {
  return jsonResponse(
    { error: "Outbound notifications are disabled on this server.", code: "NOTIFICATIONS_DISABLED" },
    404,
  );
}

/** A request that couldn't start something. Says which problems a repo's factory has, if it was that. */
const BLUEPRINT_RUN_API_DEPRECATION = {
  Deprecation: "true",
  Link: '</api/v1/runs>; rel="successor-version"',
};

/** Legacy /api/tasks Blueprint-run responses: keep the old shape and add canonical aliases. */
function legacyBlueprintRunResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(withLegacyAliases(data), status, {
    ...BLUEPRINT_RUN_API_DEPRECATION,
    ...extraHeaders,
  });
}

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

export interface BlueprintRunListItem {
  task: BlueprintRunRecord;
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
  const blueprintRunId = outcome.task.id;
  const workspaceMeta = outcome.task.factoryId ? { factoryId: outcome.task.factoryId } : {};
  eventBus.publish({ type: "blueprint_run_updated", blueprintRunId, ...workspaceMeta, payload: outcome.task });
  for (const gate of outcome.openGates) {
    eventBus.publish({ type: "gate_opened", blueprintRunId, ...workspaceMeta, payload: gate });
  }
  if (outcome.scores.length + outcome.missingScores.length > 0) {
    eventBus.publish({ type: "scores_updated", blueprintRunId, ...workspaceMeta, payload: outcome.scores });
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

function parseListCursor(raw: string | null):
  | { ok: true; cursor?: PageCursor }
  | { ok: false; error: string } {
  if (raw === null || raw.trim() === "") return { ok: true };
  const cursor = decodePageCursor(raw.trim());
  if (!cursor) {
    return { ok: false, error: "Query parameter 'cursor' is not a valid pagination cursor." };
  }
  return { ok: true, cursor };
}

function cursorOfUpdated(item: { id: string; updatedAt?: string; createdAt?: string }): PageCursor {
  return { id: item.id, updatedAt: item.updatedAt ?? item.createdAt ?? "" };
}

function cursorOfPath(item: { id: string; path: string }): PageCursor {
  return { id: item.id, path: item.path };
}

function splitPage<T>(
  rows: T[],
  limit: number,
  cursorFor: (item: T) => PageCursor,
): { page: T[]; nextCursor?: string } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    page,
    ...(rows.length > limit && last ? { nextCursor: encodePageCursor(cursorFor(last)) } : {}),
  };
}

function parseIfNotExistsFlag(rawBody: unknown, url: URL):
  | { ok: true; value: boolean }
  | { ok: false; error: string } {
  if (rawBody !== undefined && typeof rawBody !== "boolean") {
    return { ok: false, error: "Field 'ifNotExists' must be a boolean." };
  }
  const queryRaw = url.searchParams.get("ifNotExists");
  let queryValue: boolean | undefined;
  if (queryRaw !== null) {
    if (queryRaw === "true" || queryRaw === "1") queryValue = true;
    else if (queryRaw === "false" || queryRaw === "0") queryValue = false;
    else return { ok: false, error: "Query parameter 'ifNotExists' must be true or false." };
  }
  return { ok: true, value: Boolean(rawBody ?? queryValue ?? false) };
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
): { ok: true; prRefs: TaskPrRef[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Field 'prRefs' must be an array of pull request references." };
  }
  const prRefs: TaskPrRef[] = [];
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
        ? { state: obj.state as TaskPrRef["state"] }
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
  /** Appends a redacted audit event without credential values. */
  onAudit?: (action: string, provider: string, metadata?: Record<string, unknown>) => Promise<unknown>;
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
      await ctx.onAudit?.("provider.key_rotated", "-", { rotated: result.rotated });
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
    await ctx.onAudit?.("provider.defaults_updated", "-", { cleared: harnessRaw === null });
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
      await ctx.onAudit?.("provider.credential_set", id, { masked: providerRow(store, id).masked });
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
      await ctx.onAudit?.("provider.default_model_updated", id, { defaultModel: rawModel ?? null });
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
      await ctx.onAudit?.("provider.credential_removed", id);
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
    await ctx.onAudit?.("provider.test_run", id, {
      ok: result.ok,
      persisted,
      ...(result.status !== undefined ? { status: result.status } : {}),
    });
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
  if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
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

/** `/api/v1/settings/budgets` — admin-only live budget defaults and repo ceilings. */
async function handleBudgetSettingsApi(
  req: Request,
  url: URL,
  ctx: {
    stateStore: StateStore;
    deploymentBudgets: DeploymentBudgets;
    principal: AuthenticatedPrincipal | null;
    onAudit: (action: string, metadata?: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<Response> {
  const policy = new BudgetPolicy({
    stateStore: ctx.stateStore,
    deploymentBudgets: ctx.deploymentBudgets,
  });
  const actor = ctx.principal?.user ?? "local";
  const methodNotAllowed = () => jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
  const responseFor = async (status = 200) => {
    const { policy: effective, saved } = await policy.getEffective();
    return jsonResponse(buildBudgetSettingsPayload(effective, saved), status);
  };
  const conflict = async (message: string) => {
    const { policy: effective, saved } = await policy.getEffective();
    return jsonResponse(
      {
        error: message,
        code: "BUDGET_SETTINGS_CONFLICT",
        current: buildBudgetSettingsPayload(effective, saved),
      },
      409,
    );
  };

  if (req.method === "GET") return responseFor();

  if (req.method === "PUT") {
    const parsedBody = await readProviderJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const saved = await policy.getSaved();
    const parsed = parseBudgetSettingsInput(parsedBody.body, saved, ctx.deploymentBudgets);
    if (!parsed.ok) {
      return jsonResponse({ error: parsed.error, code: parsed.code }, parsed.status);
    }
    const record = await policy.save({
      expectedVersion: parsed.expectedVersion,
      overrides: parsed.overrides,
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    });
    if (!record) {
      return conflict("Budget settings changed elsewhere. Reload before saving.");
    }
    await ctx.onAudit("budget.settings_updated", {
      version: record.version,
      overrides: record,
    });
    return jsonResponse(buildBudgetSettingsPayload(resolveEffectiveBudgetPolicy(ctx.deploymentBudgets, record), record));
  }

  if (req.method === "DELETE") {
    const rawExpected = url.searchParams.get("expectedVersion");
    if (
      rawExpected === null ||
      url.searchParams.size !== 1 ||
      !/^\d+$/.test(rawExpected) ||
      !Number.isSafeInteger(Number(rawExpected)) ||
      req.body !== null
    ) {
      return jsonResponse(
        {
          error: "Reset takes only the query parameter 'expectedVersion' (a non-negative integer).",
          code: "INVALID_BUDGET_SETTINGS",
        },
        400,
      );
    }
    const expectedVersion = Number(rawExpected);
    const saved = await policy.getSaved();
    const currentVersion = saved?.version ?? 0;
    if (expectedVersion !== currentVersion) {
      return conflict(
        `Budget settings changed elsewhere (expected version ${expectedVersion}, current version ${currentVersion}). Reload before resetting.`,
      );
    }
    if (!saved) return responseFor();
    const record = await policy.save({
      expectedVersion: currentVersion,
      overrides: {},
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    });
    if (!record) return conflict("Budget settings changed elsewhere. Reload before resetting.");
    await ctx.onAudit("budget.settings_reset", { version: record.version });
    return jsonResponse(buildBudgetSettingsPayload(resolveEffectiveBudgetPolicy(ctx.deploymentBudgets, record), record));
  }

  return methodNotAllowed();
}

export interface ControlPlaneHandler {
  (req: Request): Promise<Response>;
  /** Fires every enabled Factory Schedule matching the given UTC minute (deduplicated per minute). */
  tickFactorySchedules(now?: Date): Promise<number>;
  /** Starts one schedule immediately (manual run) and records its last-run fields. */
  executeFactorySchedule(
    schedule: FactoryScheduleRecord,
    opts?: { manual?: boolean; now?: Date },
  ): Promise<{ kind: RunKind; run: RunRecord | BlueprintRunRecord }>;
}

const WORKFLOW_DETAIL_MAX_STEPS = 200;

function clampWorkflowDetailText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

/** Builds the bounded `workflowJobs` field on Agent Run detail (redacted when a redactor is set). */
async function buildWorkflowJobsForRun(
  stateStore: StateStore,
  runId: string,
  redactor?: SecretRedactor,
): Promise<Record<string, unknown>[]> {
  const jobs = await stateStore.listWorkflowJobsForRun(runId);
  if (jobs.length === 0) return [];
  const redact = (value: unknown): unknown =>
    redactor ? redactor.redactUnknown(value) : value;
  const out: Record<string, unknown>[] = [];
  for (const job of jobs.slice(0, 50)) {
    const [workers, steps] = await Promise.all([
      stateStore.listWorkflowWorkers(job.id),
      stateStore.listWorkflowSteps(job.id),
    ]);
    const safeSteps = steps.slice(0, WORKFLOW_DETAIL_MAX_STEPS).map((step) => ({
      id: step.id,
      ordinal: step.ordinal,
      callHash: step.callHash,
      workerName: step.workerName,
      ...(step.title ? { title: step.title } : {}),
      ...(step.nodeId ? { nodeId: step.nodeId } : {}),
      prompt: step.prompt,
      ...(step.schema !== undefined ? { schema: step.schema } : {}),
      changes: step.changes,
      ...(step.childRunId ? { childRunId: step.childRunId } : {}),
      status: step.status,
      ...(step.result !== undefined
        ? {
            result:
              typeof step.result === "string"
                ? clampWorkflowDetailText(step.result, 4000)
                : step.result,
          }
        : {}),
      ...(step.error
        ? { error: clampWorkflowDetailText(step.error, 4000) }
        : {}),
      ...(step.usage ? { usage: step.usage } : {}),
      createdAt: step.createdAt,
      ...(step.startedAt ? { startedAt: step.startedAt } : {}),
      ...(step.finishedAt ? { finishedAt: step.finishedAt } : {}),
    }));
    let usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; costUsd?: number } | undefined;
    for (const step of steps) {
      if (!step.usage) continue;
      usage ??= { inputTokens: 0, outputTokens: 0 };
      usage.inputTokens += step.usage.inputTokens;
      usage.outputTokens += step.usage.outputTokens;
      if (step.usage.cachedInputTokens) {
        usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + step.usage.cachedInputTokens;
      }
      if (step.usage.costUsd !== undefined) {
        usage.costUsd = (usage.costUsd ?? 0) + step.usage.costUsd;
      }
    }
    out.push(
      redact({
        id: job.id,
        planRevision: job.planRevision,
        status: job.status,
        script: job.script,
        args: job.args,
        limits: job.limits,
        ...(job.graph ? { graph: job.graph } : {}),
        workers: workers.map((worker) => worker.spec),
        steps: safeSteps,
        ...(job.result !== undefined ? { result: job.result } : {}),
        ...(job.error ? { error: clampWorkflowDetailText(job.error, 4000) } : {}),
        createdAt: job.createdAt,
        ...(job.startedAt ? { startedAt: job.startedAt } : {}),
        ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
        updatedAt: job.updatedAt,
        ...(usage ? { usage } : {}),
      }) as Record<string, unknown>,
    );
  }
  return out;
}

export function createControlPlaneHandler(deps: ControlPlaneDeps): ControlPlaneHandler {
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
  const notificationsEnabled = notificationsAllowed(deps);
  const apiFeatures: string[] = [
    ...(coordinatorEnabled ? [...BASE_API_FEATURES, "manager", "foreman"] : [...BASE_API_FEATURES]),
    ...(notificationsEnabled ? ["notifications"] : []),
  ];
  const notificationSecretStore = notificationSecretStoreFor(deps);
  const notificationDispatcher = notificationDispatcherFor(
    deps,
    deps.stateStore,
    notificationSecretStore,
  );
  const providerHarnessIds = [
    ...new Set([...HARNESS_OPTIONS.map((harness) => harness.id), ...(deps.runtimeInfo?.harnesses ?? [])]),
  ];
  const factoryLibrary =
    deps.factoryLibrary ??
    deps.workspaceLibrary ??
    deps.runEngine?.getFactoryLibrary() ??
    (deps.artifactStore
      ? new FactoryLibrary({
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

  // Outbound webhook capture: cheap, non-blocking event-to-outbox enqueue. No HTTP here.
  const seenRunStatuses = new Map<string, string>();
  const seenTaskStatuses = new Map<string, string>();
  const resolveMessageFactoryId = async (
    msg: LiveStreamMessage,
    payload: Record<string, unknown>,
  ): Promise<string | undefined> => {
    if (msg.factoryId) return msg.factoryId;
    if (typeof payload.factoryId === "string" && payload.factoryId) return payload.factoryId;
    if (msg.runId) {
      const run = await deps.stateStore.getRun(msg.runId);
      if (run?.factoryId) return run.factoryId;
    }
    if (msg.blueprintRunId) {
      const task = await deps.stateStore.getBlueprintRun(msg.blueprintRunId);
      if (task?.factoryId) return task.factoryId;
    }
    return undefined;
  };
  const mergeMissingFields = (
    base: Record<string, unknown>,
    extra: Record<string, unknown> | undefined,
  ): Record<string, unknown> => {
    if (!extra) return base;
    const merged = { ...base };
    for (const [key, value] of Object.entries(extra)) {
      if (merged[key] === undefined && value !== undefined) merged[key] = value;
    }
    return merged;
  };
  const resolveNotificationTaskContext = async (
    factoryId: string,
    input: {
      taskId?: string;
      taskKey?: string;
      blueprintRunId?: string;
      runId?: string;
    },
  ): Promise<{ taskId?: string; taskKey?: string }> => {
    try {
      let taskId = input.taskId;
      const taskKey = input.taskKey;
      if (!taskId && !taskKey && input.blueprintRunId) {
        const blueprintRun = await deps.stateStore.getBlueprintRun(input.blueprintRunId);
        taskId = readBlueprintRunTaskLink(blueprintRun?.triggerPayload);
      }
      if (!taskId && !taskKey && input.runId) {
        const run = await deps.stateStore.getRun(input.runId);
        taskId = readRunTaskLink(run?.inputs);
      }
      if (!taskId && taskKey) {
        const task = await deps.stateStore.getTask(factoryId, taskKey);
        if (task) return { taskId: task.id, taskKey: task.taskKey };
      }
      if (taskId) {
        const task = await deps.stateStore.getTask(factoryId, taskId);
        if (task) return { taskId: task.id, taskKey: task.taskKey };
        return { taskId, ...(taskKey ? { taskKey } : {}) };
      }
    } catch {
      // Context lookup is best-effort; capture must stay non-blocking.
    }
    return {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.taskKey ? { taskKey: input.taskKey } : {}),
    };
  };
  const captureNotificationEvent = async (msg: LiveStreamMessage): Promise<void> => {
    if (!notificationsEnabled) return;
    if (!isSubscribableEventType(msg.type)) return;
    const payloadRecord =
      msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)
        ? (msg.payload as Record<string, unknown>)
        : {};
    let previousRunStatus: string | undefined;
    let previousTaskStatus: string | undefined;
    if (msg.type === "run_updated") {
      const runId = msg.runId ?? (typeof payloadRecord.id === "string" ? payloadRecord.id : undefined);
      const status = typeof payloadRecord.status === "string" ? payloadRecord.status : undefined;
      previousRunStatus = runId ? seenRunStatuses.get(runId) : undefined;
      if (runId && status) seenRunStatuses.set(runId, status);
      if (!runId || !isRunUpdatedTransition(previousRunStatus, status)) return;
    }
    if (msg.type === "task_updated") {
      const taskId =
        typeof payloadRecord.id === "string"
          ? payloadRecord.id
          : typeof payloadRecord.taskId === "string"
            ? payloadRecord.taskId
            : undefined;
      const taskKey = typeof payloadRecord.taskKey === "string" ? payloadRecord.taskKey : undefined;
      const status = typeof payloadRecord.status === "string" ? payloadRecord.status : undefined;
      const mapKey = taskId ?? taskKey;
      if (mapKey) {
        previousTaskStatus = seenTaskStatuses.get(mapKey);
        if (status && payloadRecord.action !== "deleted") seenTaskStatuses.set(mapKey, status);
      }
    }
    const factoryId = await resolveMessageFactoryId(msg, payloadRecord);
    if (!factoryId) return;
    const redactors = await getWorkspaceRedactors();
    const redact = (text: string) => redactors.reduce((acc, r) => r.redactString(acc), text);
    const context: OutboundEventContext = { factoryId };
    if (msg.runId) context.runId = msg.runId;
    if (msg.blueprintRunId) context.blueprintRunId = msg.blueprintRunId;
    let effectivePayload: unknown = msg.payload;
    try {
      if (msg.type === "run_updated") {
        const runId =
          typeof payloadRecord.id === "string"
            ? payloadRecord.id
            : typeof payloadRecord.runId === "string"
              ? payloadRecord.runId
              : msg.runId;
        if (runId) context.runId = runId;
        if (previousRunStatus !== undefined) context.previousStatus = previousRunStatus;
        const blueprintRunId =
          typeof payloadRecord.blueprintRunId === "string"
            ? payloadRecord.blueprintRunId
            : msg.blueprintRunId;
        if (blueprintRunId) context.blueprintRunId = blueprintRunId;
        let merged = payloadRecord;
        if (
          runId &&
          (payloadRecord.workerName === undefined ||
            payloadRecord.gitOutcome === undefined ||
            payloadRecord.startedAt === undefined)
        ) {
          const stored = await deps.stateStore.getRun(runId).catch(() => undefined);
          if (stored) {
            merged = mergeMissingFields(
              payloadRecord,
              stored as unknown as Record<string, unknown>,
            );
          }
        }
        const linked = await resolveNotificationTaskContext(factoryId, {
          taskId: typeof payloadRecord.taskId === "string" ? payloadRecord.taskId : undefined,
          taskKey: typeof merged.taskKey === "string" ? merged.taskKey : undefined,
          blueprintRunId:
            typeof merged.blueprintRunId === "string" ? merged.blueprintRunId : blueprintRunId,
          runId,
        });
        if (linked.taskKey) context.taskKey = linked.taskKey;
        if (linked.taskId) context.taskId = linked.taskId;
        effectivePayload = merged;
      } else if (msg.type === "task_updated") {
        const taskId =
          typeof payloadRecord.id === "string"
            ? payloadRecord.id
            : typeof payloadRecord.taskId === "string"
              ? payloadRecord.taskId
              : undefined;
        const taskKey =
          typeof payloadRecord.taskKey === "string" ? payloadRecord.taskKey : undefined;
        if (taskId) context.taskId = taskId;
        if (taskKey) context.taskKey = taskKey;
        if (previousTaskStatus !== undefined) context.previousStatus = previousTaskStatus;
        let merged = payloadRecord;
        if (taskId && payloadRecord.action !== "deleted") {
          const stored = await deps.stateStore.getTask(factoryId, taskId).catch(() => null);
          if (stored) {
            merged = mergeMissingFields(payloadRecord, {
              taskKey: stored.taskKey,
              title: stored.title,
              status: stored.status,
              priority: stored.priority,
              tags: stored.tags,
              linkedRunIds: stored.linkedRunIds,
              prRefs: stored.prRefs,
              version: stored.version,
            });
          }
        }
        effectivePayload = merged;
      } else if (msg.type === "gate_opened" || msg.type === "gate_answered") {
        const blueprintRunId =
          typeof payloadRecord.blueprintRunId === "string"
            ? payloadRecord.blueprintRunId
            : msg.blueprintRunId;
        if (blueprintRunId) context.blueprintRunId = blueprintRunId;
        const runId =
          typeof payloadRecord.runId === "string" ? payloadRecord.runId : msg.runId;
        if (runId) context.runId = runId;
        const linked = await resolveNotificationTaskContext(factoryId, {
          blueprintRunId,
          runId,
        });
        if (linked.taskId) context.taskId = linked.taskId;
        if (linked.taskKey) context.taskKey = linked.taskKey;
      } else if (msg.type === "question_opened" || msg.type === "question_answered") {
        const runId =
          typeof payloadRecord.runId === "string" ? payloadRecord.runId : msg.runId;
        if (runId) context.runId = runId;
        const blueprintRunId =
          typeof payloadRecord.blueprintRunId === "string"
            ? payloadRecord.blueprintRunId
            : msg.blueprintRunId;
        if (blueprintRunId) context.blueprintRunId = blueprintRunId;
        const linked = await resolveNotificationTaskContext(factoryId, {
          blueprintRunId,
          runId,
        });
        if (linked.taskId) context.taskId = linked.taskId;
        if (linked.taskKey) context.taskKey = linked.taskKey;
      } else if (
        msg.type === "blueprint_run_created" ||
        msg.type === "blueprint_run_updated"
      ) {
        const blueprintRunId =
          typeof payloadRecord.id === "string" ? payloadRecord.id : msg.blueprintRunId;
        if (blueprintRunId) context.blueprintRunId = blueprintRunId;
        const linked = await resolveNotificationTaskContext(factoryId, {
          blueprintRunId,
          taskKey:
            typeof payloadRecord.taskKey === "string" ? payloadRecord.taskKey : undefined,
        });
        if (linked.taskId) context.taskId = linked.taskId;
        if (linked.taskKey) context.taskKey = linked.taskKey;
      } else if (msg.type === "library_document_updated") {
        const docId = typeof payloadRecord.id === "string" ? payloadRecord.id : undefined;
        if (docId && payloadRecord.authorRunId === undefined) {
          const stored = await deps.stateStore
            .getLibraryDocument(factoryId, docId)
            .catch(() => null);
          if (stored) {
            effectivePayload = mergeMissingFields(payloadRecord, {
              authorKind: stored.authorKind,
              authorRunId: stored.authorRunId,
            });
          }
        }
      } else if (msg.type === "scores_updated") {
        const blueprintRunId =
          msg.blueprintRunId ??
          (typeof payloadRecord.blueprintRunId === "string"
            ? payloadRecord.blueprintRunId
            : undefined);
        if (blueprintRunId) context.blueprintRunId = blueprintRunId;
        const runId =
          msg.runId ?? (typeof payloadRecord.runId === "string" ? payloadRecord.runId : undefined);
        if (runId) context.runId = runId;
        if (blueprintRunId) {
          const linked = await resolveNotificationTaskContext(factoryId, { blueprintRunId });
          if (linked.taskId) context.taskId = linked.taskId;
          if (linked.taskKey) context.taskKey = linked.taskKey;
        }
      }
    } catch {
      // Context enrichment is best-effort; fall back to the original payload.
    }
    const data = buildOutboundEventData(msg.type, effectivePayload, {
      redactText: redact,
      ...(deps.publicUrl ? { controlPlaneUrl: deps.publicUrl } : {}),
      context,
    });
    if (!data.factoryId) data.factoryId = factoryId;
    const sequence = deps.stateStore.nextNotificationSequence
      ? await deps.stateStore.nextNotificationSequence(factoryId)
      : Date.now();
    const event: CanonicalOutboundEvent = {
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: msg.type,
      occurredAt: msg.ts,
      factoryId,
      sequence,
      data,
    };
    await notificationDispatcher.enqueue([event]);
  };
  eventBus.subscribe((msg) => {
    if (!notificationsEnabled) return;
    if (!isSubscribableEventType(msg.type)) return;
    void captureNotificationEvent(msg).catch(() => {
      // Capture must never break the request/stream path.
    });
  });

  const buildEditMeta = (
    definitionSource: FactorySource | undefined,
    filesAvailable: boolean,
    principal: AuthenticatedPrincipal | null,
    factoryId?: string,
  ): NonNullable<RunFactoryPayload["edit"]> => {
    if (!definitionSource) {
      return { canEdit: false, reason: "This run uses the server's factory." };
    }
    if (!filesAvailable) {
      return { canEdit: false, reason: "Factory files aren't available for this run." };
    }
    if (principal?.role === "viewer") {
      return { canEdit: false, reason: "Your account has read-only access." };
    }
    const canManage = authorizeFactory(
      undefined,
      principal,
      authConfig.enabled,
      factoryId,
      "manageFactory",
    );
    if (!canManage.ok) {
      return { canEdit: false, reason: "Your role cannot edit factory files." };
    }
    if (!repoFactories) {
      return { canEdit: false, reason: "This server doesn't have repo-factory support enabled." };
    }
    if (repoFactories.offReason) {
      return { canEdit: false, reason: repoFactories.offReason };
    }
    if (!repoFactories.getForge(definitionSource.codeForge)) {
      return {
        canEdit: false,
        reason: `Code host "${definitionSource.codeForge}" isn't configured on this server.`,
      };
    }
    const state = repoFactoryEditor.getEditState(definitionSource);
    return {
      canEdit: true,
      editRevision: state.editRevision,
      openPrs: state.openPrs,
    };
  };

  const handleRunFactoryAction = async (
    target: { snapshot: FactorySnapshotRecord; definitionSource?: FactorySource },
    action: "validate" | "pr",
    req: Request,
    principal: AuthenticatedPrincipal | null,
  ): Promise<Response> => {
    const { snapshot, definitionSource } = target;
    if (!definitionSource) {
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

    const currentRepo = await repoFactories.findCurrentName(definitionSource);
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
        : definitionSource.commit;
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
      defaultBranchHint: definitionSource.branch,
      pinnedCommit: definitionSource.commit,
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
    factoryRecord: FactoryRecord | null | undefined,
  ): Promise<{ chosen: ChosenFactory; resolution?: FactoryResolution }> => {
    if (requested !== undefined && requested !== "repo" && requested !== "server") {
      throw new Error("'factory' must be 'repo' or 'server'.");
    }
    // Before the choice, which fills in the branch that a commit needs.
    assertRepoStart(repo);
    const factoryMode: FactoryDefinitionMode = factoryRecord?.definitionMode ?? "auto";
    let choice: FactoryChoice | undefined = requested;
    if (choice === undefined && (factoryMode === "repo" || factoryMode === "server")) {
      choice = factoryMode;
    }
    let chosen: ChosenFactory;
    if (repoFactories) {
      chosen = await repoFactories.choose(repo, choice, currentFactory);
    } else {
      if (choice === "repo") {
        throw new RepoFactoryRefusedError("This server can't run factories from repos.");
      }
      chosen = repo ? { repo } : {};
    }
    if (chosen.factory) {
      const source = chosen.definitionSource;
      const label = source ? `${source.owner}/${source.name}` : "the selected repository";
      return {
        chosen,
        resolution: {
          source: "repo",
          reason: source
            ? `Using the repository Factory definition from ${label} on ${source.branch} at ${source.commit.slice(0, 7)}.`
            : `Using the repository Factory definition from ${label}.`,
          factoryName: chosen.factory.name,
          ...(factoryRecord?.id ? { factoryId: factoryRecord.id } : {}),
          ...(factoryRecord ? { definitionMode: factoryRecord.definitionMode } : {}),
          ...(factoryRecord?.definitionName ? { definitionName: factoryRecord.definitionName } : {}),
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
    const effective = factoryRecord
      ? await resolveFactoryEffectiveDefinition({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
          factory: factoryRecord,
        })
      : await resolveFactoryDefinitionChain({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
        });
    if (effective.source === "factory" || effective.source === "repo") {
      return {
        chosen: {
          ...chosen,
          factory: effective.factory,
          ...(effective.factoryFiles ? { factoryFiles: effective.factoryFiles } : {}),
        },
        resolution: buildFactoryResolution(effective, {
          ...(factoryRecord?.id ? { factoryId: factoryRecord.id } : {}),
          ...(factoryRecord ? { definitionMode: factoryRecord.definitionMode } : {}),
          ...(factoryRecord?.definitionName ? { definitionName: factoryRecord.definitionName } : {}),
        }),
      };
    }
    const resolved = await resolveFactoryDefinitionChain({
      stateStore: deps.stateStore,
      instanceFactory: currentFactory,
      ...(factoryRecord?.organizationId ? { organizationId: factoryRecord.organizationId } : {}),
      ...(factoryRecord?.teamId ? { teamId: factoryRecord.teamId } : {}),
      ...(factoryRecord ? { factoryId: factoryRecord.id } : {}),
    });
    const reasonPrefix =
      requested === "server"
        ? "Explicit server Factory definition selection; "
        : factoryRecord && factoryRecord.repos.length > 0
          ? "Factory definition mode is 'auto' (repository Factory definition applies when present); server fallback: "
          : factoryRecord
            ? "Factory definition mode is 'auto' with no attached repositories; "
            : undefined;
    const resolution = buildFactoryResolution(resolved, {
      ...(factoryRecord?.id ? { factoryId: factoryRecord.id } : {}),
      ...(factoryRecord ? { definitionMode: factoryRecord.definitionMode } : {}),
      ...(factoryRecord?.definitionName ? { definitionName: factoryRecord.definitionName } : {}),
      ...(reasonPrefix ? { reasonPrefix } : {}),
    });
    return {
      chosen: {
        ...chosen,
        factory: resolved.factory,
        ...(resolved.factoryFiles ? { factoryFiles: resolved.factoryFiles } : {}),
      },
      resolution,
    };
  };

  const pinPreparedResolution = async (prepared: PreparedStart): Promise<void> => {
    if (!prepared.resolution || prepared.resolution.factorySnapshotId) return;
    const snapshotId = await saveFactoryVersion(
      deps.stateStore,
      prepared.factory,
      prepared.definitionSource?.commit,
      prepared.factoryFiles,
    );
    prepared.resolution = pinFactoryResolution(prepared.resolution, snapshotId);
  };

  const applyTaskPinnedResolution = async (
    prepared: PreparedStart,
    task: TaskRecord | null | undefined,
  ): Promise<void> => {
    const pinned = task?.factoryResolution;
    if (!pinned) return;
    if (pinned.factorySnapshotId) {
      const snapshot = await deps.stateStore.getSnapshot(pinned.factorySnapshotId);
      if (snapshot?.compiledIr) {
        prepared.factory = snapshot.compiledIr;
        if (snapshot.files && snapshot.files.length > 0) prepared.factoryFiles = snapshot.files;
        if (pinned.source !== "repo") prepared.definitionSource = undefined;
      }
    }
    prepared.resolution = pinned;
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

  const executeTaskAndBroadcast = async (blueprintRunId: string) => {
    const outcome = await deps.orchestrator.runUntilBlocked(blueprintRunId);
    broadcastOutcome(outcome);
    return outcome;
  };

  const executeTaskInBackground = (blueprintRunId: string) => {
    void executeTaskAndBroadcast(blueprintRunId).catch((err) => {
      eventBus.publish({
        type: "event",
        blueprintRunId,
        payload: {
          kind: "error",
          code: "ORCHESTRATOR_ERROR",
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        } satisfies NormalizedEvent,
      });
    });
  };

  const publishTaskUpdated = (task: TaskRecord, action: TaskUpdateAction) => {
    eventBus.publish({
      type: "task_updated",
      factoryId: task.factoryId,
      payload: buildTaskUpdatedPayload(task, action),
    });
  };

  const publishBlueprintRunCreated = (task: BlueprintRunRecord) => {
    eventBus.publish({
      type: "blueprint_run_created",
      blueprintRunId: task.id,
      ...(task.factoryId ? { factoryId: task.factoryId } : {}),
      payload: task,
    });
  };

  const mergeTaskLinks = (...lists: Array<string[] | undefined>): string[] => {
    const out: string[] = [];
    for (const list of lists) {
      for (const id of list ?? []) {
        if (!out.includes(id)) out.push(id);
      }
    }
    return out;
  };

  const parseRunBudgetInput = (raw: unknown, label: string): RunBudgetConfig | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`'${label}' must be an object.`);
    }
    const obj = raw as Record<string, unknown>;
    const budget: RunBudgetConfig = {};
    for (const key of ["maxRunTokens", "maxRunCostUsd"] as const) {
      const value = obj[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`'${label}.${key}' must be a number, 0 or higher.`);
      }
      budget[key] = value;
    }
    return Object.keys(budget).length > 0 ? budget : undefined;
  };

  interface PreparedStart {
    kind: RunKind;
    prompt: string;
    title?: string;
    startStage?: string;
    repo?: RunRepoSpec;
    factory: CompiledFactory;
    factoryFiles?: FactorySourceFile[];
    definitionSource?: FactorySource;
    resolution?: FactoryResolution;
    factoryId?: string;
    budget?: TaskBudget | RunBudgetConfig;
    triggerSource: string;
    worker?: string;
    harness?: string;
    model?: string;
    reasoningLevel?: string;
    runner?: string;
    author?: string;
    externalRef?: string;
    parentRunId?: string;
  }

  const prepareStartObject = async (
    rawInput: unknown,
    opts: {
      factoryId?: string;
      fallbackPrompt?: string;
      defaultKind?: RunKind;
      prefix?: string;
      triggerSourceDefault?: string;
    },
  ): Promise<PreparedStart> => {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new Error(`Field '${opts.prefix || "body"}' must be an object.`);
    }
    const raw = rawInput as Record<string, unknown>;
    const field = (name: string) => (opts.prefix ? `${opts.prefix}.${name}` : name);
    for (const internalField of ["dynamicWorker", "responseSchema"] as const) {
      if (raw[internalField] !== undefined && raw[internalField] !== null) {
        throw new Error(
          `Field '${field(internalField)}' is internal and isn't accepted on this API.`,
        );
      }
    }

    const kindRaw = raw.kind === undefined ? (opts.defaultKind ?? "agent") : raw.kind;
    if (kindRaw !== "agent" && kindRaw !== "blueprint") {
      throw new Error(`Field '${field("kind")}' must be 'agent' or 'blueprint'.`);
    }
    const kind: RunKind = kindRaw;

    if (raw.prompt !== undefined && raw.prompt !== null && typeof raw.prompt !== "string") {
      throw new Error(`Field '${field("prompt")}' must be a string.`);
    }
    let prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
    if (!prompt) prompt = opts.fallbackPrompt?.trim() ?? "";
    if (!prompt) {
      throw new Error(`Field '${field("prompt")}' is required.`);
    }

    const optionalString = (key: string): string | undefined => {
      const value = raw[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") {
        throw new Error(`Field '${field(key)}' must be a string.`);
      }
      return value.trim() || undefined;
    };

    let triggerSource = opts.triggerSourceDefault ?? "api";
    if (raw.triggerSource !== undefined && raw.triggerSource !== null) {
      if (typeof raw.triggerSource !== "string" || !raw.triggerSource.trim()) {
        throw new Error(`Field '${field("triggerSource")}' must be a non-empty string.`);
      }
      triggerSource = raw.triggerSource.trim();
    }

    let requestedFactoryId = opts.factoryId;
    if (raw.factoryId !== undefined && raw.factoryId !== null) {
      if (typeof raw.factoryId !== "string" || !raw.factoryId.trim()) {
        throw new Error(`Field '${field("factoryId")}' must be a non-empty string.`);
      }
      const bodyFactoryId = raw.factoryId.trim();
      if (requestedFactoryId && requestedFactoryId !== bodyFactoryId) {
        throw new Error(
          `Field '${field("factoryId")}' does not match factory '${requestedFactoryId}'.`,
        );
      }
      requestedFactoryId = bodyFactoryId;
    }
    const factoryRecord = requestedFactoryId
      ? await deps.stateStore.getFactory(requestedFactoryId)
      : null;
    if (requestedFactoryId && !factoryRecord) {
      throw new Error(`Factory '${requestedFactoryId}' not found.`);
    }

    let repo: RunRepoSpec | undefined;
    if (raw.repo !== undefined && raw.repo !== null) {
      const validated = validateWorkspaceRepos([raw.repo]);
      if (!validated.ok) {
        throw new Error(validated.error.replaceAll("repos[0]", field("repo")));
      }
      repo = validated.repos[0];
    }
    if (!repo && factoryRecord && factoryRecord.repos.length === 1) {
      repo = { ...factoryRecord.repos[0]! };
    }

    let factoryChoice: FactoryChoice | undefined;
    if (raw.factory !== undefined && raw.factory !== null) {
      if (raw.factory !== "repo" && raw.factory !== "server") {
        throw new Error(
          opts.prefix
            ? `Field '${field("factory")}' must be 'repo' or 'server'.`
            : "'factory' must be 'repo' or 'server'.",
        );
      }
      factoryChoice = raw.factory;
    } else if (factoryRecord) {
      if (factoryRecord.definitionMode === "repo" || factoryRecord.definitionMode === "server") {
        factoryChoice = factoryRecord.definitionMode;
      }
    }

    const { chosen, resolution } = await resolveExecutionFactory(
      repo,
      factoryChoice,
      factoryRecord,
    );
    const effectiveRepo = chosen.repo ?? repo;
    const effectiveFactory = chosen.factory ?? currentFactory;
    const definitionSource =
      chosen.definitionSource ??
      (factoryChoice !== "server" && !chosen.factory ? factoryRecord?.definitionSource : undefined);
    const factoryFiles = chosen.factoryFiles;

    if (kind === "blueprint") {
      const startStage = optionalString("startStage");
      if (!effectiveFactory.blueprint) {
        throw new Error(`Factory '${effectiveFactory.name}' does not define a blueprint.`);
      }
      if (startStage && !effectiveFactory.blueprint.stageIndex[startStage]) {
        throw new Error(`Unknown startStage '${startStage}' in factory '${effectiveFactory.name}'.`);
      }
      const budget = parseTaskBudget(raw.budget, field("budget"));
      return {
        kind,
        prompt,
        ...(startStage ? { startStage } : {}),
        ...(effectiveRepo ? { repo: effectiveRepo } : {}),
        factory: effectiveFactory,
        ...(factoryFiles ? { factoryFiles } : {}),
        ...(definitionSource ? { definitionSource } : {}),
        ...(resolution ? { resolution } : {}),
        ...(requestedFactoryId ? { factoryId: requestedFactoryId } : {}),
        ...(budget ? { budget } : {}),
        triggerSource,
        ...(optionalString("title") ? { title: optionalString("title")! } : {}),
      };
    }

    const worker = optionalString("worker");
    const harness = optionalString("harness");
    const model = optionalString("model");
    const reasoningLevel = optionalString("reasoningLevel");
    const runner = optionalString("runner");
    const author = optionalString("author");
    const externalRef = optionalString("externalRef");
    const parentRunId = optionalString("parentRunId");
    const title = optionalString("title");
    const budget = parseRunBudgetInput(raw.budget, field("budget"));
    if (!deps.runEngine) {
      throw new Error("CloudAgentRunEngine is not configured on this server.");
    }
    assertRepoStart(effectiveRepo);
    await deps.runEngine.validateRunRequest({
      prompt,
      ...(title ? { title } : {}),
      ...(worker ? { worker } : {}),
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(runner ? { runner } : {}),
      ...(effectiveRepo ? { repo: effectiveRepo } : {}),
      factory: effectiveFactory,
      ...(factoryFiles ? { factoryFiles } : {}),
      ...(definitionSource ? { definitionSource } : {}),
      ...(parentRunId ? { parentRunId } : {}),
      ...(budget ? { budget } : {}),
    });
    return {
      kind,
      prompt,
      ...(title ? { title } : {}),
      ...(effectiveRepo ? { repo: effectiveRepo } : {}),
      factory: effectiveFactory,
      ...(factoryFiles ? { factoryFiles } : {}),
      ...(definitionSource ? { definitionSource } : {}),
      ...(resolution ? { resolution } : {}),
      ...(requestedFactoryId ? { factoryId: requestedFactoryId } : {}),
      ...(budget ? { budget } : {}),
      triggerSource,
      ...(worker ? { worker } : {}),
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(runner ? { runner } : {}),
      ...(author ? { author } : {}),
      ...(externalRef ? { externalRef } : {}),
      ...(parentRunId ? { parentRunId } : {}),
    };
  };

  const startPreparedRun = async (
    prepared: PreparedStart,
    opts: {
      factoryId?: string;
      sync?: boolean;
      task?: TaskRecord;
      /** Only a new Task needs to announce creation before workers can see the Run. */
      publishTaskCreation?: (runId: string) => Promise<void>;
    },
  ): Promise<{ kind: RunKind; run: RunRecord | BlueprintRunRecord }> => {
    const { task, publishTaskCreation } = opts;
    const linkExistingTask = task && !publishTaskCreation
      ? (runId: string) => linkTaskAndRun(task.factoryId, task.id, runId, publishTaskUpdated)
      : undefined;
    if (prepared.kind === "blueprint") {
      const bp = await deps.orchestrator.startTask(prepared.factory, {
        prompt: prepared.prompt,
        ...(opts.factoryId ? { factoryId: opts.factoryId } : {}),
        ...(task ? { taskId: task.id } : {}),
        ...(task?.attachments?.length ? { attachments: task.attachments } : {}),
        publishTaskCreation: publishTaskCreation
          ? async (run) => {
              publishBlueprintRunCreated(run);
              await publishTaskCreation(run.id);
            }
          : undefined,
        triggerSource: prepared.triggerSource,
        ...(prepared.startStage ? { startStage: prepared.startStage } : {}),
        ...(prepared.repo ? { repo: prepared.repo } : {}),
        ...(prepared.definitionSource ? { definitionSource: prepared.definitionSource } : {}),
        ...(prepared.factoryFiles ? { factoryFiles: prepared.factoryFiles } : {}),
        ...(prepared.resolution ? { factoryResolution: prepared.resolution } : {}),
        ...(prepared.budget ? { budget: prepared.budget as TaskBudget } : {}),
      });
      if (!publishTaskCreation) publishBlueprintRunCreated(bp);
      await linkExistingTask?.(bp.id);
      if (bp.status !== "queued") return { kind: "blueprint", run: bp };
      if (opts.sync) {
        const outcome = await executeTaskAndBroadcast(bp.id);
        return { kind: "blueprint", run: outcome.task };
      }
      executeTaskInBackground(bp.id);
      return { kind: "blueprint", run: bp };
    }
    const runEngine = deps.runEngine;
    if (!runEngine) throw new Error("CloudAgentRunEngine is not configured on this server.");
    const deferWake = opts.sync === true || Boolean(task);
    const created = await runEngine.enqueueRun(
      {
        prompt: prepared.prompt,
        title: prepared.title,
        worker: prepared.worker,
        harness: prepared.harness,
        model: prepared.model,
        reasoningLevel: prepared.reasoningLevel,
        runner: prepared.runner,
        repo: prepared.repo,
        factory: prepared.factory,
        factoryFiles: prepared.factoryFiles,
        definitionSource: prepared.definitionSource,
        factoryResolution: prepared.resolution,
        triggerSource: prepared.triggerSource,
        externalRef: prepared.externalRef,
        parentRunId: prepared.parentRunId,
        author: prepared.author,
        ...(opts.factoryId ? { factoryId: opts.factoryId } : {}),
        ...(task ? { taskId: task.id } : {}),
        ...(prepared.budget ? { budget: prepared.budget as RunBudgetConfig } : {}),
      },
      { deferWake, publishTaskCreation },
    );
    if (created.queueReleased === false) return { kind: "agent", run: created.run };
    if (linkExistingTask) await linkExistingTask(created.run.id);
    if (opts.sync) {
      const finalRun = await runEngine.executeRun(created.run.id);
      return { kind: "agent", run: finalRun };
    }
    if (deferWake) runEngine.wakeRuns();
    return { kind: "agent", run: created.run };
  };

  const withRunKind = (
    target: { kind: RunKind; run: RunRecord | BlueprintRunRecord },
  ): Record<string, unknown> => {
    const run = enrichBlueprintRunIfNeeded(target.kind, target.run);
    return { ...run, kind: target.kind };
  };

  const publishScheduleUpdated = (
    schedule: FactoryScheduleRecord,
    action: "created" | "updated" | "deleted" | "fired" | "error" | "triggered",
  ) => {
    eventBus.publish({
      type: "schedule_updated",
      factoryId: schedule.factoryId,
      payload: {
        ...serializeFactorySchedule(schedule),
        action,
      },
    });
  };

  const scheduleLaunchFromPrepared = (prepared: PreparedStart): FactoryScheduleLaunch => ({
    prompt: prepared.prompt,
    ...(prepared.title ? { title: prepared.title } : {}),
    ...(prepared.repo ? { repo: prepared.repo } : {}),
    ...(prepared.worker ? { worker: prepared.worker } : {}),
    ...(prepared.harness ? { harness: prepared.harness } : {}),
    ...(prepared.model ? { model: prepared.model } : {}),
    ...(prepared.reasoningLevel ? { reasoningLevel: prepared.reasoningLevel } : {}),
    ...(prepared.runner ? { runner: prepared.runner } : {}),
    ...(prepared.startStage ? { startStage: prepared.startStage } : {}),
    ...(prepared.budget ? { budget: prepared.budget } : {}),
  });

  const validateScheduleLaunch = async (
    factoryId: string,
    kind: FactoryScheduleKind,
    rawLaunch: Record<string, unknown>,
  ): Promise<FactoryScheduleLaunch> => {
    const prepared = await prepareStartObject(
      { ...rawLaunch, kind, factoryId },
      { factoryId, defaultKind: kind, triggerSourceDefault: "schedule" },
    );
    prepared.prompt = await redactWorkspaceText(prepared.prompt);
    if (prepared.title) prepared.title = await redactWorkspaceText(prepared.title);
    return scheduleLaunchFromPrepared(prepared);
  };

  const executeFactorySchedule = async (
    schedule: FactoryScheduleRecord,
    opts: { manual?: boolean; now?: Date } = {},
  ): Promise<{ kind: RunKind; run: RunRecord | BlueprintRunRecord }> => {
    const firedAt = opts.now ?? new Date();
    const triggerSource = opts.manual ? `schedule:${schedule.id}:manual` : `schedule:${schedule.id}`;
    try {
      const prepared = await prepareStartObject(
        { ...(schedule.launch as unknown as Record<string, unknown>), kind: schedule.kind, factoryId: schedule.factoryId },
        {
          factoryId: schedule.factoryId,
          defaultKind: schedule.kind,
          triggerSourceDefault: triggerSource,
        },
      );
      prepared.triggerSource = triggerSource;
      prepared.prompt = await redactWorkspaceText(prepared.prompt);
      if (prepared.title) prepared.title = await redactWorkspaceText(prepared.title);
      await pinPreparedResolution(prepared);
      const started = await startPreparedRun(prepared, {
        factoryId: schedule.factoryId,
        sync: false,
      });
      const updated = await deps.stateStore.updateFactorySchedule(schedule.id, {
        lastRunAt: firedAt.toISOString(),
        lastRunId: started.run.id,
        lastError: null,
      });
      if (updated) publishScheduleUpdated(updated, opts.manual ? "triggered" : "fired");
      return started;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const safeMessage = await redactWorkspaceText(message).catch(() => message);
      const updated = await deps.stateStore
        .updateFactorySchedule(schedule.id, {
          lastRunAt: firedAt.toISOString(),
          lastError: safeMessage.slice(0, 500),
        })
        .catch(() => null);
      if (updated) publishScheduleUpdated(updated, "error");
      throw err;
    }
  };

  const tickFactorySchedules = async (now: Date = new Date()): Promise<number> => {
    const minuteKey = formatUtcMinuteKey(now);
    let fired = 0;
    let schedules: FactoryScheduleRecord[] = [];
    try {
      schedules = await deps.stateStore.listEnabledFactorySchedules();
    } catch {
      return 0;
    }
    for (const schedule of schedules) {
      let matches = false;
      try {
        matches = matchesCron(schedule.cron, now);
      } catch {
        matches = false;
      }
      if (!matches) continue;
      const deliveryId = `factory-schedule:${schedule.id}:${minuteKey}`;
      const isFresh = await deps.stateStore
        .recordWebhookDelivery("schedule", deliveryId)
        .catch(() => false);
      if (!isFresh) continue;
      try {
        await executeFactorySchedule(schedule, { now });
        fired += 1;
      } catch {
        // lastError is recorded on the schedule by executeFactorySchedule.
      }
    }
    return fired;
  };

  const enrichBlueprintRunIfNeeded = (
    kind: RunKind,
    run: RunRecord | BlueprintRunRecord,
  ): Record<string, unknown> => {
    if (kind === "agent") {
      const agentRun = run as RunRecord;
      const prRef = extractPrRefFromRun(agentRun);
      const taskId = readRunTaskLink(agentRun.inputs);
      return {
        ...agentRun,
        kind: "agent",
        ...(taskId ? { taskId } : {}),
        ...(prRef ? { prUrl: prRef.url, prRefs: [prRef] } : {}),
      };
    }
    const bp = run as BlueprintRunRecord;
    return { ...bp, kind: "blueprint" };
  };

  const resolveRunTarget = async (
    id: string,
  ): Promise<
    | { kind: "agent"; run: RunRecord }
    | { kind: "blueprint"; run: BlueprintRunRecord }
    | null
  > => {
    const agentRun = await deps.stateStore.getRun(id);
    if (agentRun) return { kind: "agent", run: agentRun };
    const blueprintRun = await deps.stateStore.getBlueprintRun(id);
    if (blueprintRun) return { kind: "blueprint", run: blueprintRun };
    return null;
  };

  const selectBlueprintStageRun = async (
    task: BlueprintRunRecord,
    selectedRunId?: string,
  ): Promise<
    | { run: RunRecord | null }
    | { error: string; runIds?: string[]; status: number }
  > => {
    const runs = await deps.stateStore.listRunsForBlueprintRun(task.id);
    if (selectedRunId) {
      const found = runs.find((run) => run.id === selectedRunId) ?? (await deps.stateStore.getRun(selectedRunId));
      if (!found) return { error: `Run '${selectedRunId}' not found.`, status: 404 };
      if (found.blueprintRunId !== task.id && !runs.some((run) => run.id === found.id)) {
        return {
          error: `Run '${selectedRunId}' does not belong to Blueprint Run '${task.id}'.`,
          status: 400,
        };
      }
      return { run: found };
    }
    if (runs.length === 0) return { run: null };
    const stages = runs.filter(
      (run) => run.stageName !== undefined || Array.isArray(run.inputs?.mergedRunIds) || run.workspaceSnapshotKey,
    );
    const candidates = stages.length > 0 ? stages : runs;
    const latest = candidates.at(-1)!;
    const tied = candidates.filter(
      (run) =>
        run.id !== latest.id &&
        (run.startedAt ?? run.createdAt ?? "") === (latest.startedAt ?? latest.createdAt ?? ""),
    );
    if (tied.length > 0) {
      const runIds = [latest.id, ...tied.map((run) => run.id)];
      return {
        error: `Blueprint Run '${task.id}' has multiple stage runs; pass ?runId=<stage-run-id>. Stage runs: ${runIds.join(", ")}.`,
        runIds,
        status: 400,
      };
    }
    return { run: latest };
  };

  const blueprintRunDetailData = async (
    task: BlueprintRunRecord,
  ): Promise<Record<string, unknown>> => {
    const [runs, gates, events, scores, missingScores, usage, questions] = await Promise.all([
      deps.stateStore.listRunsForBlueprintRun(task.id),
      deps.stateStore.listGatesForBlueprintRun(task.id),
      deps.stateStore.listEvents({ blueprintRunId: task.id }),
      deps.stateStore.listScoresForBlueprintRun(task.id),
      deps.stateStore.listMissingScores({ blueprintRunId: task.id }),
      deps.orchestrator.getTaskUsage(task),
      deps.stateStore.listUserQuestions({ blueprintRunId: task.id }),
    ]);
    const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
    const sessionInfo = await buildTaskSessions(deps.stateStore, task, snapshot, runs, gates);
    const runsWithSessions = runs.map((run) =>
      run.sessionId
        ? run
        : sessionInfo.sessionByRunId[run.id]
          ? { ...run, sessionId: sessionInfo.sessionByRunId[run.id] }
          : run,
    );
    const enriched = enrichBlueprintRunWithPrs(task, runs);
    const { prRefs, prUrl } = collectBlueprintRunPrRefs(task, runs);
    return {
      run: { ...enriched, kind: "blueprint" },
      runs: runsWithSessions.map((run) => ({ ...run, kind: "agent" })),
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
      ...(prUrl ? { prUrl } : {}),
      prRefs,
    };
  };

  const buildBlueprintRunListItem = async (
    task: BlueprintRunRecord,
  ): Promise<
    BlueprintRunListItem & {
      prUrl?: string;
      prRefs: TaskPrRef[];
    }
  > => {
    const [runs, gates, scores, missingScores] = await Promise.all([
      deps.stateStore.listRunsForBlueprintRun(task.id),
      deps.stateStore.listGatesForBlueprintRun(task.id),
      deps.stateStore.listScoresForBlueprintRun(task.id),
      deps.stateStore.listMissingScores({ blueprintRunId: task.id }),
    ]);
    const topFrame = task.scopeStack[task.scopeStack.length - 1];
    const openGates = gates.filter((gate) => gate.status === "open");
    const { prRefs, prUrl } = collectBlueprintRunPrRefs(task, runs);
    return {
      task: enrichBlueprintRunWithPrs(task, runs),
      runsCount: runs.length,
      ...(topFrame ? { activeStage: topFrame.currentStage } : {}),
      stages: summarizeTaskStages(runs, task.scopeStack),
      agents: listTaskAgents(runs),
      ...(openGates[0] ? { openGate: openGates[0] } : {}),
      openGates,
      scores,
      missingScores,
      ...(prUrl ? { prUrl } : {}),
      prRefs,
    };
  };

  const blueprintRunSummaryFromItem = (
    item: BlueprintRunListItem & { prUrl?: string; prRefs: TaskPrRef[] },
  ): Record<string, unknown> => {
    const rawTitle = item.task.prompt.trim().split("\n")[0] ?? item.task.prompt;
    const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 117)}...` : rawTitle;
    const linkedTaskId = readBlueprintRunTaskLink(item.task.triggerPayload);
    const workerName = item.task.scopeStack.at(-1)?.scopeWorker;
    return {
      ...item.task,
      kind: "blueprint",
      title,
      ...(workerName ? { workerName } : {}),
      ...(linkedTaskId ? { taskId: linkedTaskId } : {}),
      runsCount: item.runsCount,
      ...(item.activeStage ? { activeStage: item.activeStage } : {}),
      stages: item.stages,
      agents: item.agents,
      ...(item.openGate ? { openGate: item.openGate } : {}),
      openGates: item.openGates,
      scores: item.scores,
      missingScores: item.missingScores,
      prRefs: item.prRefs,
      ...(item.prUrl ? { prUrl: item.prUrl } : {}),
    };
  };

  const agentRunSummary = (run: RunRecord): Record<string, unknown> => {
    const prRef = extractPrRefFromRun(run);
    const taskId = readRunTaskLink(run.inputs);
    const prompt = typeof run.inputs?.prompt === "string" ? run.inputs.prompt : undefined;
    return {
      ...run,
      kind: "agent",
      ...(prompt ? { prompt } : {}),
      ...(taskId ? { taskId } : {}),
      ...(prRef ? { prUrl: prRef.url, prRefs: [prRef] } : {}),
    };
  };

  const resolveBoardTaskForRun = async (
    taskRef: string,
    factoryId?: string,
  ): Promise<{ task: TaskRecord; factoryId: string } | { error: string }> => {
    if (factoryId) {
      const factory = await deps.stateStore.getFactory(factoryId);
      if (!factory) return { error: `Factory '${factoryId}' not found.` };
      const task = await deps.stateStore.getTask(factoryId, taskRef);
      if (!task) {
        return { error: `Task '${taskRef}' not found in factory '${factoryId}'.` };
      }
      return { task, factoryId };
    }
    const factories = await deps.stateStore.listFactories({ limit: 200 });
    const matches: TaskRecord[] = [];
    for (const factory of factories) {
      const task = await deps.stateStore.getTask(factory.id, taskRef);
      if (task) matches.push(task);
    }
    if (matches.length === 0) return { error: `Task '${taskRef}' not found.` };
    if (matches.length > 1 && !taskRef.startsWith("ptask-")) {
      return {
        error: `Task reference '${taskRef}' matches multiple factories; pass 'factoryId'.`,
      };
    }
    const task = matches[0]!;
    return { task, factoryId: task.factoryId };
  };

  const linkTaskAndRun = async (
    factoryId: string,
    taskId: string,
    runId: string,
    onUpdated?: (task: TaskRecord, action: TaskUpdateAction) => void,
  ): Promise<TaskRecord | null> => {
    const linked = await linkRunToTask(deps.stateStore, factoryId, taskId, runId, onUpdated);
    return linked ?? (await deps.stateStore.getTask(factoryId, taskId));
  };

  const resolveBlueprintRunFactoryId = async (
    task: BlueprintRunRecord,
    cache?: Map<string, string | undefined>,
  ): Promise<string | undefined> => {
    if (task.factoryId) return task.factoryId;
    if (cache?.has(task.id)) return cache.get(task.id);
    let resolved: string | undefined;
    const linkedTaskId = readBlueprintRunTaskLink(task.triggerPayload);
    if (linkedTaskId) {
      const factories = await deps.stateStore.listFactories({ limit: 200 });
      for (const factory of factories) {
        const linked = await deps.stateStore.getTask(factory.id, linkedTaskId);
        if (linked) {
          resolved = linked.factoryId;
          break;
        }
      }
    }
    cache?.set(task.id, resolved);
    return resolved;
  };

  const resolveRunFactoryId = async (
    run: RunRecord,
    cache?: Map<string, string | undefined>,
  ): Promise<string | undefined> => {
    if (run.factoryId) return run.factoryId;
    if (!run.blueprintRunId) return undefined;
    if (cache?.has(run.blueprintRunId)) return cache.get(run.blueprintRunId);
    const task = await deps.stateStore.getBlueprintRun(run.blueprintRunId);
    const resolved = task ? await resolveBlueprintRunFactoryId(task, cache) : undefined;
    cache?.set(run.blueprintRunId, resolved);
    return resolved;
  };

  const resolveRunTargetFactoryId = async (
    target: { kind: "agent"; run: RunRecord } | { kind: "blueprint"; run: BlueprintRunRecord },
    cache?: Map<string, string | undefined>,
  ): Promise<string | undefined> =>
    target.kind === "blueprint"
      ? resolveBlueprintRunFactoryId(target.run, cache)
      : resolveRunFactoryId(target.run, cache);

  const resolveGateFactoryId = async (gate: GateRecord): Promise<string | undefined> => {
    const task = await deps.stateStore.getBlueprintRun(gate.blueprintRunId);
    if (task) {
      const fromTask = await resolveBlueprintRunFactoryId(task);
      if (fromTask) return fromTask;
    }
    if (gate.runId) {
      const run = await deps.stateStore.getRun(gate.runId);
      if (run) return resolveRunFactoryId(run);
    }
    return undefined;
  };

  const resolveQuestionFactoryId = async (question: {
    factoryId?: string;
    blueprintRunId?: string;
    runId?: string;
  }): Promise<string | undefined> => {
    if (question.factoryId) return question.factoryId;
    if (question.blueprintRunId) {
      const task = await deps.stateStore.getBlueprintRun(question.blueprintRunId);
      if (task) {
        const fromTask = await resolveBlueprintRunFactoryId(task);
        if (fromTask) return fromTask;
      }
    }
    if (question.runId) {
      const run = await deps.stateStore.getRun(question.runId);
      if (run) return resolveRunFactoryId(run);
    }
    return undefined;
  };

  const dispatcher = new AutomationDispatcher({
    getFactory: () => currentFactory,
    orchestrator: deps.orchestrator,
    runEngine: deps.runEngine,
    runSync: true,
    onTaskUpdated: broadcastOutcome,
    onRunUpdated: (run) => {
      eventBus.publish({
        type: "run_updated",
        runId: run.id,
        ...(run.factoryId ? { factoryId: run.factoryId } : {}),
        ...(run.blueprintRunId ? { blueprintRunId: run.blueprintRunId } : {}),
        payload: run,
      });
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
        factoryLibrary: factoryLibrary ?? undefined,
        getFactory: () => currentFactory,
        secretRedactor: deps.secretRedactor,
        maxActiveChildrenPerWorkspace: deps.maxActiveChildrenPerWorkspace,
        maxDailySpendUsd: deps.maxDailySpendUsd,
        onTaskStarted: executeTaskInBackground,
        onTaskUpdated: (task, action) => {
          eventBus.publish({
            type: "task_updated",
            factoryId: task.factoryId,
            payload: buildTaskUpdatedPayload(task, action),
          });
        },
        onProjectDocumentUpdated: (doc, action) => {
          eventBus.publish({
            type: "library_document_updated",
            factoryId: doc.factoryId,
            payload: buildLibraryDocumentUpdatedPayload(doc, action),
          });
        },
        onUserQuestionOpened: (question) => {
          eventBus.publish({
            type: "question_opened",
            ...(question.blueprintRunId ? { blueprintRunId: question.blueprintRunId } : {}),
            ...(question.runId ? { runId: question.runId } : {}),
            ...(question.factoryId ? { factoryId: question.factoryId } : {}),
            payload: question,
          });
        },
        workflowConfig: deps.workflowConfig,
        onWorkflowJobQueued: () => deps.workflowExecutor?.wake(),
        tokenSecret: mcpTokenSecret,
      })
    : null;

  const handleRequest = async (req: Request): Promise<Response> => {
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
          ...(d.task ? { blueprintRunId: d.task.id, status: d.task.status } : {}),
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
          ...(d.task ? { blueprintRunId: d.task.id, status: d.task.status } : {}),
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
        await deps.stateStore.listBlueprintRuns(1);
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
        method: current?.method ?? null,
        authEnabled: true,
        ...(current?.factories ? { factories: current.factories } : {}),
        ...(current?.factoryRoles ? { factoryRoles: current.factoryRoles } : {}),
        ...(current?.organizationRoles ? { organizationRoles: current.organizationRoles } : {}),
        ...(current?.teamRoles ? { teamRoles: current.teamRoles } : {}),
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
      let inspection = await accounts.inspectInvitation(token);
      if (!inspection.valid && deps.stateStore.tenancy) {
        const scoped = await deps.stateStore.tenancy.getScopedInvitationByTokenHash(sha256Hex(token));
        if (scoped) {
          if (scoped.acceptedAt) {
            inspection = { valid: false, reason: "invitation_used" };
          } else if (scoped.revokedAt) {
            inspection = { valid: false, reason: "invitation_revoked" };
          } else if (scoped.expiresAt && Date.parse(scoped.expiresAt) <= Date.now()) {
            inspection = { valid: false, reason: "invitation_expired" };
          } else {
            inspection = {
              valid: true,
              email: scoped.email,
              role: "member",
              targetRole: scoped.role,
              ...(scoped.targetType
                ? {
                    scope: scoped.targetType,
                    targetType: scoped.targetType,
                    ...(scoped.targetType === "organization"
                      ? { organizationId: scoped.targetId }
                      : scoped.targetType === "team"
                        ? { teamId: scoped.targetId }
                        : { factoryId: scoped.targetId }),
                  }
                : {}),
              ...(scoped.targetId ? { targetId: scoped.targetId } : {}),
            } as unknown as typeof inspection;
          }
        }
      }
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

    // Static API key login (factory-scoped or legacy keys from runtime.yaml / env). With no
    // static keys configured this route stays absent (404), and Better Auth is the only sign-in.
    if (pathname === "/api/auth/login" && req.method === "POST") {
      if (authConfig.apiKeys.length === 0) {
        return jsonResponse({ error: "Not found." }, 404);
      }
      if (!authConfig.enabled) {
        return jsonResponse({
          authenticated: false,
          user: null,
          role: null,
          authEnabled: false,
        });
      }
      let body: { apiKey?: string; key?: string; token?: string } = {};
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      const candidate = (body.apiKey ?? body["key"] ?? body.token ?? "").trim();
      const matched = verifyApiKey(candidate, authConfig);
      if (!matched) {
        return jsonResponse({ error: "Invalid API key." }, 401);
      }
      const secret = authConfig.sessionSecret;
      if (!secret) {
        return jsonResponse({ error: "Session signing is not configured." }, 500);
      }
      const cookieValue = createSessionCookieValue(
        {
          user: matched.user,
          role: matched.role,
          ...(matched.factories ? { factories: matched.factories } : {}),
        },
        secret,
        authConfig.sessionTtlSec,
      );
      const isHttps =
        url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
      const setCookie = buildSetSessionCookieHeader(cookieValue, {
        maxAgeSec: authConfig.sessionTtlSec,
        secure: authConfig.secureCookie ?? isHttps,
      });
      return new Response(
        JSON.stringify({
          authenticated: true,
          user: matched.user,
          role: matched.role,
          authEnabled: true,
          ...(matched.factories ? { factories: matched.factories } : {}),
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "set-cookie": setCookie,
          },
        },
      );
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      if (authConfig.apiKeys.length === 0) {
        return jsonResponse({ error: "Not found." }, 404);
      }
      const isHttps =
        url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
      const clearCookie = buildClearSessionCookieHeader({
        secure: authConfig.secureCookie ?? isHttps,
      });
      return new Response(JSON.stringify({ ok: true, authenticated: false }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": clearCookie,
        },
      });
    }

    // Better Auth routes (/api/auth/sign-in/*, /api/auth/sign-up/*, /api/auth/callback/*,
    // /api/auth/get-session, /api/auth/sign-out, /api/auth/change-password, ...).
    if (pathname.startsWith("/api/auth/")) {
      const isSignInAttempt =
        req.method === "POST" &&
        (pathname === "/api/auth/sign-in/email" || pathname === "/api/auth/sign-in/social");
      let attemptedEmail: string | undefined;
      if (isSignInAttempt) {
        try {
          const body = (await req.clone().json()) as { email?: unknown };
          if (typeof body.email === "string") attemptedEmail = body.email.trim().toLowerCase();
        } catch {
          // Never log request bodies or passwords.
        }
      }
      const authResponse = await accounts.handleAuthRequest(req);
      if (isSignInAttempt && !authResponse.ok) {
        await recordAuditEvent(deps.stateStore, {
          action: "auth.sign_in_failed",
          targetType: "user",
          ...(attemptedEmail ? { targetId: attemptedEmail, actorEmail: attemptedEmail } : {}),
          ...(req.headers.get("user-agent")
            ? { userAgent: req.headers.get("user-agent")!.slice(0, 200) }
            : {}),
          metadata: {
            method: pathname.endsWith("/social") ? "social" : "password",
            status: authResponse.status,
          },
        });
      }
      return authResponse;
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
        return jsonResponse(
          { error: authResult.error, ...(authResult.code ? { code: authResult.code } : {}) },
          authResult.status,
        );
      }
    }
    const auditActor = () => {
      if (authConfig.enabled && principal) {
        return {
          actorUserId: principal.userId,
          actorName: principal.name ?? principal.user,
          actorEmail: principal.email ?? undefined,
          actorRole: principal.role,
        };
      }
      return { actorUserId: "local-user", actorName: "local-user", actorRole: "local" };
    };
    const requestUserAgent = req.headers.get("user-agent")?.slice(0, 200);
    const audit = (input: Parameters<typeof recordAuditEvent>[1]) =>
      recordAuditEvent(deps.stateStore, {
        ...auditActor(),
        ...input,
        ...(requestUserAgent ? { userAgent: requestUserAgent } : {}),
      });
    /** With sign-in on, the name always comes from the signed-in account, so nobody can write as someone else. */
    const getAuthor = (claimed: string | undefined) => principal?.user ?? (claimed?.trim() || undefined);
    const authFailure = (result: AuthorizationDenied) =>
      jsonResponse({ error: result.error, code: result.code }, result.status);
    const requireFactoryAccess = (
      factoryId: string | null | undefined,
      capability: FactoryCapability,
    ) => authorizeFactory(req, principal, authConfig.enabled, factoryId, capability);
    const denyScopedServerAction = (what: string): Response | null => {
      if (!authConfig.enabled || !isFactoryScopedPrincipal(principal)) return null;
      return jsonResponse(
        {
          error: `Forbidden: factory-scoped keys cannot ${what}.`,
          code: "FORBIDDEN_ROLE",
        },
        403,
      );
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
          await audit({
            action: "api_key.created",
            targetType: "api_key",
            targetId: created.id,
            metadata: { name: created.name, keyPrefix: created.keyPrefix },
          });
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
      await audit({ action: "api_key.revoked", targetType: "api_key", targetId: id });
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

    // === Organizations, teams, factory membership and scoped invitations ===
    const tenancy = deps.stateStore.tenancy;
    const tenancyUnavailable = () =>
      jsonResponse(
        { error: "This state store does not implement organization and team tenancy." },
        501,
      );
    const isScopedKey = authConfig.enabled && isFactoryScopedPrincipal(principal);
    const isInstanceAdmin = Boolean(
      authConfig.enabled && principal && principal.isAdmin && !isScopedKey,
    );
    const actorId = principal?.userId ?? (authConfig.enabled ? undefined : "local-user");
    const actorName = principal?.name ?? principal?.email ?? (authConfig.enabled ? undefined : "local-user");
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
    const publicFactory = (factory: FactoryRecord): FactoryRecord => {
      const { sessionSummary: _privateSummary, ...rest } = factory;
      return rest;
    };
    /** Context key for the current caller: their user id, or "local" when sign-in is off. */
    const privateContextUserId = (): string =>
      authConfig.enabled ? (principal?.userId ?? "anonymous") : "local";
    const factoryMemberRole = (factoryId: string): string | undefined => {
      if (!principal) return undefined;
      if (principal.factories !== undefined) {
        return principal.factories.includes(factoryId) &&
          (principal.role === "owner" ||
            principal.role === "manager" ||
            principal.role === "approver" ||
            principal.role === "viewer")
          ? principal.role
          : undefined;
      }
      return principal.factoryRoles?.[factoryId];
    };
    const orgRoleOf = (organizationId: string) =>
      authConfig.enabled ? principal?.organizationRoles?.[organizationId] : "owner";
    const teamRoleOf = (teamId: string) =>
      authConfig.enabled ? principal?.teamRoles?.[teamId] : "admin";
    const canReadOrganization = (organizationId: string) =>
      !authConfig.enabled || isInstanceAdmin || Boolean(orgRoleOf(organizationId));
    const canManageOrganization = (organizationId: string) => {
      if (!authConfig.enabled) return true;
      const role = orgRoleOf(organizationId);
      return isInstanceAdmin || role === "owner" || role === "admin";
    };
    const canManageOrganizationOwners = (organizationId: string) => {
      if (!authConfig.enabled) return true;
      return isInstanceAdmin || orgRoleOf(organizationId) === "owner";
    };
    const canReadTeam = (team: { id: string; organizationId: string }) =>
      !authConfig.enabled ||
      isInstanceAdmin ||
      Boolean(orgRoleOf(team.organizationId)) ||
      Boolean(teamRoleOf(team.id));
    const canManageTeam = (team: { id: string; organizationId: string }) => {
      if (!authConfig.enabled) return true;
      const orgRole = orgRoleOf(team.organizationId);
      return (
        isInstanceAdmin ||
        orgRole === "owner" ||
        orgRole === "admin" ||
        teamRoleOf(team.id) === "admin"
      );
    };
    const canManageFactoryMembers = async (
      factoryId: string,
    ): Promise<
      | { ok: true; factory: FactoryRecord }
      | { ok: false; status: number; error: string; code: string }
    > => {
      const factory = await deps.stateStore.getFactory(factoryId);
      if (!factory) {
        return { ok: false, status: 404, error: `Factory '${factoryId}' not found.`, code: "NOT_FOUND" };
      }
      if (!authConfig.enabled) return { ok: true, factory };
      if (!principal) {
        return { ok: false, status: 401, error: "Authentication required.", code: "FORBIDDEN_ROLE" };
      }
      if (isInstanceAdmin) return { ok: true, factory };
      if (factoryMemberRole(factoryId) === "owner") return { ok: true, factory };
      const orgRole = factory.organizationId ? orgRoleOf(factory.organizationId) : undefined;
      if (orgRole === "owner" || orgRole === "admin") return { ok: true, factory };
      const teamRole = factory.teamId ? teamRoleOf(factory.teamId) : undefined;
      if (teamRole === "admin") return { ok: true, factory };
      return {
        ok: false,
        status: 403,
        error: "Forbidden: Factory owner, organization admin, team admin, or instance admin access is required.",
        code: "FORBIDDEN_ROLE",
      };
    };
    const requireTenantActor = (): Response | null => {
      if (!authConfig.enabled) return null;
      if (!principal) return jsonResponse({ error: "Authentication required." }, 401);
      if (isScopedKey) {
        return jsonResponse(
          {
            error: "Forbidden: factory-scoped keys cannot manage organizations or teams.",
            code: "FORBIDDEN_ROLE",
          },
          403,
        );
      }
      if (principal.role === "viewer") {
        return jsonResponse(
          { error: "Forbidden: role 'viewer' cannot manage organizations or teams.", code: "FORBIDDEN_ROLE" },
          403,
        );
      }
      return null;
    };
    const scopedInviteToken = () => `df_inv_${randomBytes(24).toString("base64url")}`;
    const publicScopedInvitation = (record: {
      id: string;
      email: string;
      targetType: "organization" | "team" | "factory";
      targetId: string;
      role: string;
      invitedBy?: string;
      expiresAt?: string;
      acceptedAt?: string;
      acceptedBy?: string;
      revokedAt?: string;
      createdAt: string;
    }) => {
      const expired = record.expiresAt ? Date.parse(record.expiresAt) <= Date.now() : false;
      const status = record.acceptedAt
        ? "accepted"
        : record.revokedAt
          ? "revoked"
          : expired
            ? "expired"
            : "pending";
      return {
        id: record.id,
        email: record.email,
        targetType: record.targetType,
        targetId: record.targetId,
        role: record.role,
        ...(record.invitedBy ? { invitedBy: record.invitedBy } : {}),
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        ...(record.acceptedAt ? { acceptedAt: record.acceptedAt } : {}),
        ...(record.acceptedBy ? { acceptedBy: record.acceptedBy } : {}),
        ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
        createdAt: record.createdAt,
        status,
      };
    };
    const createScopedInvitationRoute = async (input: {
      targetType: "organization" | "team" | "factory";
      targetId: string;
      email: unknown;
      role: unknown;
      allowedRoles: string[];
      expiresInHours?: unknown;
      invitedBy?: string;
      alreadyMember?: boolean;
    }) => {
      if (!tenancy) return tenancyUnavailable();
      const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ error: "A valid email address is required." }, 400);
      }
      if (typeof input.role !== "string" || !input.allowedRoles.includes(input.role)) {
        return jsonResponse(
          { error: `Field 'role' must be one of: ${input.allowedRoles.join(", ")}.` },
          400,
        );
      }
      if (input.alreadyMember) {
        return jsonResponse(
          { error: "That user is already a member.", code: "ALREADY_MEMBER" },
          409,
        );
      }
      let expiresAt: string | undefined;
      if (
        typeof input.expiresInHours === "number" &&
        Number.isFinite(input.expiresInHours) &&
        input.expiresInHours > 0
      ) {
        expiresAt = new Date(Date.now() + input.expiresInHours * 60 * 60 * 1000).toISOString();
      }
      const token = scopedInviteToken();
      const record = await tenancy.createScopedInvitation({
        tokenHash: sha256Hex(token),
        email,
        targetType: input.targetType,
        targetId: input.targetId,
        role: input.role,
        ...(input.invitedBy ? { invitedBy: input.invitedBy } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      await audit({
        action: "invitation.created",
        targetType: "invitation",
        targetId: record.id,
        ...(input.targetType === "factory"
          ? { factoryId: input.targetId }
          : input.targetType === "team"
            ? { teamId: input.targetId }
            : { organizationId: input.targetId }),
        metadata: {
          scope: input.targetType,
          targetId: input.targetId,
          role: input.role,
          email: record.email,
          ...(expiresAt ? { expiresAt } : {}),
        },
      });
      return jsonResponse(
        {
          invitation: publicScopedInvitation(record),
          token,
          inviteUrl: `/invite/${encodeURIComponent(token)}`,
        },
        201,
      );
    };
    const applyAcceptedScopedInvitation = async (input: {
      id: string;
      tokenHash: string;
      email: string;
      targetType: "organization" | "team" | "factory";
      targetId: string;
      role: string;
      expiresAt?: string;
      acceptedAt?: string;
      revokedAt?: string;
    }, userId: string) => {
      if (!tenancy) return false;
      const now = new Date().toISOString();
      if (!(await tenancy.acceptScopedInvitation(input.id, userId, now))) return false;
      if (input.targetType === "organization") {
        const role = input.role === "owner" || input.role === "admin" ? input.role : "member";
        const existing = await tenancy.getOrganizationMember(input.targetId, userId);
        if (!existing) await tenancy.upsertOrganizationMember(input.targetId, userId, role, now);
      } else if (input.targetType === "team") {
        const role = input.role === "admin" ? "admin" : "member";
        const existing = await tenancy.getTeamMember(input.targetId, userId);
        if (!existing) await tenancy.upsertTeamMember(input.targetId, userId, role, now);
        const team = await tenancy.getTeam(input.targetId);
        if (team && !(await tenancy.getOrganizationMember(team.organizationId, userId))) {
          await tenancy.upsertOrganizationMember(team.organizationId, userId, "member", now);
        }
      } else {
        const role =
          input.role === "owner" ||
          input.role === "manager" ||
          input.role === "approver" ||
          input.role === "viewer"
            ? input.role
            : "viewer";
        const existing = await tenancy.getFactoryMember(input.targetId, userId);
        if (!existing) await tenancy.upsertFactoryMember(input.targetId, userId, role, now);
      }
      return true;
    };

    const organizationFactoryPayload = async (orgId: string) => {
      const settings = await tenancy!.getOrganizationFactorySettings(orgId);
      const resolved = await resolveFactoryDefinitionChain({
        stateStore: deps.stateStore,
        instanceFactory: currentFactory,
        organizationId: orgId,
      });
      const definition = settings.defaultFactoryDefinition ?? settings.defaultFactory ?? null;
      const allow = settings.allowTeamDefinitionOverride;
      return {
        organizationId: orgId,
        allowTeamDefinitionOverride: allow,
        allowTeamFactoryOverride: allow,
        defaultFactoryDefinition: definition,
        defaultFactory: definition,
        effectiveFactory: buildFactoryResolution(resolved),
      };
    };

    const teamFactoryPayload = async (team: {
      id: string;
      name: string;
      organizationId: string;
    }) => {
      const settings = await tenancy!.getOrganizationFactorySettings(team.organizationId);
      const override = await tenancy!.getTeamFactoryOverride(team.id);
      const definition = override?.factoryDefinition ?? override?.factory ?? null;
      const resolved = await resolveFactoryDefinitionChain({
        stateStore: deps.stateStore,
        instanceFactory: currentFactory,
        organizationId: team.organizationId,
        teamId: team.id,
      });
      const allow = settings.allowTeamDefinitionOverride;
      const overrideIgnored = Boolean(definition && !allow);
      return {
        teamId: team.id,
        teamName: team.name,
        organizationId: team.organizationId,
        allowTeamDefinitionOverride: allow,
        allowTeamFactoryOverride: allow,
        factoryDefinitionOverride: definition,
        factoryOverride: definition,
        overrideIgnored,
        effectiveFactory: buildFactoryResolution(resolved),
      };
    };

    if (pathname === "/api/v1/me/factories" || pathname === "/api/v1/account/factories") {
      if (req.method !== "GET") return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      if (authConfig.enabled && !principal) return jsonResponse({ error: "Authentication required." }, 401);
      const allFactories = await deps.stateStore.listFactories({ limit: 201 });
      const accessible = authConfig.enabled
        ? allFactories.filter((factory) => isFactoryInScope(principal, factory.id))
        : allFactories;
      return jsonResponse({
        factories: accessible.map((factory) => ({
          ...publicFactory(factory),
          role: authConfig.enabled ? factoryMemberRole(factory.id) ?? null : "owner",
        })),
      });
    }

    if (pathname === "/api/v1/organizations" && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      if (authConfig.enabled && !principal) return jsonResponse({ error: "Authentication required." }, 401);
      const organizations = await tenancy.listOrganizations();
      const visible = authConfig.enabled
        ? organizations.filter((org) => isInstanceAdmin || Boolean(orgRoleOf(org.id)))
        : organizations;
      return jsonResponse({
        organizations: visible.map((org) => ({
          ...org,
          role: authConfig.enabled ? orgRoleOf(org.id) ?? null : "owner",
        })),
      });
    }
    if (pathname === "/api/v1/organizations" && req.method === "POST") {
      const deniedActor = requireTenantActor();
      if (deniedActor) return deniedActor;
      if (!tenancy) return tenancyUnavailable();
      let body: { name?: unknown; slug?: unknown };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (typeof body.name !== "string" || !body.name.trim()) {
        return jsonResponse({ error: "Field 'name' is required." }, 400);
      }
      const name = body.name.trim();
      const slug =
        typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : undefined;
      if (slug) {
        const existing = await tenancy.listOrganizations();
        if (existing.some((org) => org.slug === slug)) {
          return jsonResponse({ error: `Organization slug '${slug}' is already in use.`, code: "SLUG_CONFLICT" }, 409);
        }
      }
      const organization = await tenancy.createOrganization({
        name,
        ...(slug ? { slug } : {}),
        ...(actorId ? { createdBy: actorId } : {}),
      });
      if (actorId) await tenancy.upsertOrganizationMember(organization.id, actorId, "owner");
      await audit({
        action: "organization.created",
        targetType: "organization",
        targetId: organization.id,
        organizationId: organization.id,
        metadata: { name: organization.name, ...(organization.slug ? { slug: organization.slug } : {}) },
      });
      return jsonResponse({ organization: { ...organization, role: "owner" } }, 201);
    }

    const orgMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)$/);
    if (orgMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      if (req.method === "GET") {
        if (!canReadOrganization(orgId)) {
          return jsonResponse({ error: "Forbidden: organization membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
        }
        const rawMembers = await tenancy.listOrganizationMembers(orgId);
        const members = await enrichMembers(rawMembers);
        const rawTeams = await tenancy.listTeams(orgId);
        const orgFactories = await deps.stateStore.listFactories({ organizationId: orgId, limit: 200 });
        const factories = await Promise.all(
          orgFactories.map(async (factory) => {
            const factoryMembers = await tenancy.listFactoryMembers(factory.id);
            return {
              id: factory.id,
              name: factory.name,
              organizationId: factory.organizationId,
              teamId: factory.teamId,
              ownerUserId: factory.ownerUserId,
              kind: factory.kind ?? "private",
              status: factory.status,
              version: factory.version,
              memberCount: factoryMembers.length,
              createdAt: factory.createdAt,
              updatedAt: factory.updatedAt,
            };
          }),
        );
        const factoryPayload = await organizationFactoryPayload(orgId);
        return jsonResponse({
          organization: { ...org, role: authConfig.enabled ? orgRoleOf(orgId) ?? null : "owner" },
          members,
          teams: rawTeams,
          factories,
          settings: {},
          role: authConfig.enabled ? orgRoleOf(orgId) ?? null : "owner",
          factorySettings: {
            allowTeamDefinitionOverride: factoryPayload.allowTeamDefinitionOverride,
            allowTeamFactoryOverride: factoryPayload.allowTeamDefinitionOverride,
            defaultFactoryDefinition: factoryPayload.defaultFactoryDefinition,
            defaultFactory: factoryPayload.defaultFactoryDefinition,
          },
          effectiveFactory: factoryPayload.effectiveFactory,
        });
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        if (!canManageOrganization(orgId)) {
          return jsonResponse({ error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        let body: { name?: unknown; slug?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const patch: { name?: string; slug?: string | null } = {};
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !body.name.trim()) {
            return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
          }
          patch.name = body.name.trim();
        }
        if (body.slug !== undefined) {
          if (body.slug !== null && typeof body.slug !== "string") {
            return jsonResponse({ error: "Field 'slug' must be a string or null." }, 400);
          }
          patch.slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : null;
        }
        if (patch.slug) {
          const existing = await tenancy.listOrganizations();
          if (existing.some((other) => other.id !== orgId && other.slug === patch.slug)) {
            return jsonResponse({ error: `Organization slug '${patch.slug}' is already in use.`, code: "SLUG_CONFLICT" }, 409);
          }
        }
        const updated = await tenancy.updateOrganization(orgId, patch);
        await audit({
          action: "organization.updated",
          targetType: "organization",
          targetId: orgId,
          organizationId: orgId,
          metadata: { fields: Object.keys(patch), name: updated?.name, ...(updated?.slug ? { slug: updated.slug } : {}) },
        });
        return jsonResponse({ organization: updated });
      }
      if (req.method === "DELETE") {
        if (!(isInstanceAdmin || orgRoleOf(orgId) === "owner")) {
          return jsonResponse({ error: "Forbidden: organization owner access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        const orgFactories = await deps.stateStore.listFactories({ organizationId: orgId, limit: 1 });
        if (orgFactories.length > 0) {
          return jsonResponse(
            { error: "Organization still has Factories. Move or delete them before deleting the organization.", code: "ORGANIZATION_NOT_EMPTY" },
            409,
          );
        }
        await tenancy.deleteOrganization(orgId);
        await audit({
          action: "organization.deleted",
          targetType: "organization",
          targetId: orgId,
          organizationId: orgId,
          metadata: { name: org.name },
        });
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgFactoryMatch = pathname.match(
      /^\/api\/v1\/organizations\/([^/]+)\/(?:factory|factory-definition)$/,
    );
    if (orgFactoryMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgFactoryMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      if (!canReadOrganization(orgId)) {
        return jsonResponse(
          { error: "Forbidden: organization membership is required.", code: "FORBIDDEN_SCOPE" },
          403,
        );
      }
      const canManage = canManageOrganization(orgId);
      if (req.method === "GET") {
        return jsonResponse({
          ...(await organizationFactoryPayload(orgId)),
          canManage,
        });
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        if (!canManage) {
          return jsonResponse(
            { error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" },
            403,
          );
        }
        let body: {
          files?: unknown;
          defaultFactoryDefinition?: unknown;
          defaultFactory?: unknown;
          allowTeamDefinitionOverride?: unknown;
          allowTeamFactoryOverride?: unknown;
          validateOnly?: unknown;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const toggleRaw =
          body.allowTeamDefinitionOverride !== undefined
            ? body.allowTeamDefinitionOverride
            : body.allowTeamFactoryOverride;
        if (toggleRaw !== undefined && typeof toggleRaw !== "boolean") {
          return jsonResponse(
            { error: "Field 'allowTeamDefinitionOverride' must be a boolean." },
            400,
          );
        }
        const hasDefinition =
          Object.hasOwn(body, "files") ||
          Object.hasOwn(body, "defaultFactoryDefinition") ||
          Object.hasOwn(body, "defaultFactory");
        if (!hasDefinition && toggleRaw === undefined) {
          return jsonResponse(
            {
              error:
                "Provide 'files' (Factory definition), 'defaultFactoryDefinition', or 'allowTeamDefinitionOverride'.",
            },
            400,
          );
        }
        let diagnostics: Diagnostic[] = [];
        let summary: FactorySummary | undefined;
        const validateOnly = body.validateOnly === true;
        let defaultDefinitionPatch: FactoryDefinitionConfig | null | undefined;
        const hasFiles =
          Object.hasOwn(body, "files") ||
          Object.hasOwn(body, "defaultFactoryDefinition") ||
          Object.hasOwn(body, "defaultFactory");
        if (hasFiles) {
          const raw = Object.hasOwn(body, "files")
            ? body.files
            : Object.hasOwn(body, "defaultFactoryDefinition")
              ? body.defaultFactoryDefinition
              : body.defaultFactory;
          if (raw === null) {
            defaultDefinitionPatch = null;
          } else if (validateOnly) {
            const checked = validateFactoryConfigFiles(raw);
            if (!checked.ok || !checked.compiled) {
              return jsonResponse(
                {
                  error: "Factory definition failed Open Factory Spec v0.2.0 validation.",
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
              ...(actorId ? { updatedByUserId: actorId } : {}),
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
            defaultDefinitionPatch = built.record;
          }
        }
        await tenancy.saveOrganizationFactorySettings(orgId, {
          ...(typeof toggleRaw === "boolean"
            ? { allowTeamDefinitionOverride: toggleRaw }
            : {}),
          ...(defaultDefinitionPatch !== undefined
            ? { defaultFactoryDefinition: defaultDefinitionPatch }
            : {}),
        });
        await audit({
          action: "organization.factory_definition_updated",
          targetType: "organization",
          targetId: orgId,
          organizationId: orgId,
          metadata: {
            definitionSaved: defaultDefinitionPatch !== undefined,
            ...(defaultDefinitionPatch ? {
              factoryName: defaultDefinitionPatch.factoryName,
              snapshotId: defaultDefinitionPatch.snapshotId,
            } : defaultDefinitionPatch === null ? { cleared: true } : {}),
            ...(typeof toggleRaw === "boolean"
              ? { allowTeamDefinitionOverride: toggleRaw }
              : {}),
          },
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
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgEffectiveFactoryMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: "Organization not found." }, 404);
      if (!canReadOrganization(orgId)) {
        return jsonResponse(
          { error: "Forbidden: organization membership is required.", code: "FORBIDDEN_SCOPE" },
          403,
        );
      }
      return jsonResponse(await organizationFactoryPayload(orgId));
    }

    const orgMembersMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/members$/);
    if (orgMembersMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgMembersMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      if (req.method === "GET") {
        if (!canReadOrganization(orgId)) {
          return jsonResponse({ error: "Forbidden: organization membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
        }
        return jsonResponse({ members: await enrichMembers(await tenancy.listOrganizationMembers(orgId)) });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const orgMemberMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/members\/([^/]+)$/);
    if (orgMemberMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgMemberMatch[1]!);
      const targetUserId = decodeURIComponent(orgMemberMatch[2]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      const existing = await tenancy.getOrganizationMember(orgId, targetUserId);
      if (!existing) return jsonResponse({ error: "Organization member not found." }, 404);
      const isSelfLeave = authConfig.enabled && principal?.userId === targetUserId && req.method === "DELETE";
      if (!isSelfLeave && !canManageOrganization(orgId)) {
        return jsonResponse({ error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        let body: { role?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (body.role !== "owner" && body.role !== "admin" && body.role !== "member") {
          return jsonResponse({ error: "Role must be 'owner', 'admin', or 'member'." }, 400);
        }
        if ((body.role === "owner" || existing.role === "owner") && !canManageOrganizationOwners(orgId)) {
          return jsonResponse({ error: "Forbidden: organization owner access is required to change owner roles.", code: "FORBIDDEN_ROLE" }, 403);
        }
        if (existing.role === "owner" && body.role !== "owner") {
          const members = await tenancy.listOrganizationMembers(orgId);
          if (members.filter((member) => member.role === "owner").length <= 1) {
            return jsonResponse({ error: "At least one organization owner is required.", code: "LAST_OWNER" }, 409);
          }
        }
        const member = await tenancy.upsertOrganizationMember(orgId, targetUserId, body.role);
        await audit({
          action: existing ? "organization.member_role_changed" : "organization.member_added",
          targetType: "organization_member",
          targetId: targetUserId,
          organizationId: orgId,
          metadata: {
            userId: targetUserId,
            fromRole: existing?.role,
            toRole: body.role,
            ownershipChanged: existing?.role === "owner" || body.role === "owner",
          },
        });
        return jsonResponse({ member });
      }
      if (req.method === "DELETE") {
        if (existing.role === "owner") {
          const members = await tenancy.listOrganizationMembers(orgId);
          if (members.filter((member) => member.role === "owner").length <= 1) {
            return jsonResponse({ error: "At least one organization owner is required.", code: "LAST_OWNER" }, 409);
          }
        }
        await tenancy.removeOrganizationMember(orgId, targetUserId);
        await audit({
          action: "organization.member_removed",
          targetType: "organization_member",
          targetId: targetUserId,
          organizationId: orgId,
          metadata: { userId: targetUserId, role: existing.role, selfLeave: isSelfLeave },
        });
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const orgInvitesMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/invitations$/);
    if (orgInvitesMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgInvitesMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      if (!canManageOrganization(orgId)) {
        return jsonResponse({ error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      if (req.method === "GET") {
        const invites = await tenancy.listScopedInvitations({ targetType: "organization", targetId: orgId });
        return jsonResponse({ invitations: invites.map(publicScopedInvitation) });
      }
      if (req.method === "POST") {
        let body: { email?: unknown; role?: unknown; expiresInHours?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const allowedRoles =
          canManageOrganizationOwners(orgId) ? ["owner", "admin", "member"] : ["admin", "member"];
        if (body.role === "owner" && !allowedRoles.includes("owner")) {
          return jsonResponse({ error: "Forbidden: only an organization owner can invite another owner.", code: "FORBIDDEN_ROLE" }, 403);
        }
        return createScopedInvitationRoute({
          targetType: "organization",
          targetId: orgId,
          email: body.email,
          role: body.role ?? "member",
          allowedRoles,
          expiresInHours: body.expiresInHours,
          ...(actorId ? { invitedBy: actorId } : {}),
        });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const orgInviteRevokeMatch = pathname.match(
      /^\/api\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)(?:\/(revoke|regenerate))?$/,
    );
    if (orgInviteRevokeMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgInviteRevokeMatch[1]!);
      const inviteId = decodeURIComponent(orgInviteRevokeMatch[2]!);
      if (!canManageOrganization(orgId)) {
        return jsonResponse({ error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      const invite = await tenancy.getScopedInvitation(inviteId);
      if (!invite || invite.targetType !== "organization" || invite.targetId !== orgId) {
        return jsonResponse({ error: "Organization invitation not found." }, 404);
      }
      if (req.method !== "POST" && req.method !== "DELETE") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      const revoked = await tenancy.revokeScopedInvitation(inviteId, new Date().toISOString());
      if (!revoked) return jsonResponse({ error: "Pending invitation not found." }, 404);
      await audit({
        action: orgInviteRevokeMatch[3] === "regenerate" ? "invitation.regenerated" : "invitation.revoked",
        targetType: "invitation",
        targetId: inviteId,
        organizationId: orgId,
        metadata: { scope: "organization", targetId: orgId, email: invite.email, role: invite.role },
      });
      return jsonResponse({ ok: true });
    }

    if (pathname === "/api/v1/teams" && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      if (authConfig.enabled && !principal) return jsonResponse({ error: "Authentication required." }, 401);
      const teams = await tenancy.listTeams();
      const visible = teams.filter((team) => canReadTeam(team));
      return jsonResponse({
        teams: visible.map((team) => ({
          ...team,
          role: authConfig.enabled ? teamRoleOf(team.id) ?? orgRoleOf(team.organizationId) ?? null : "admin",
        })),
      });
    }

    const orgTeamsMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/teams$/);
    if (orgTeamsMatch) {
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgTeamsMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      if (req.method === "GET") {
        if (!canReadOrganization(orgId)) {
          return jsonResponse({ error: "Forbidden: organization membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
        }
        const teams = await tenancy.listTeams(orgId);
        return jsonResponse({
          teams: teams.map((team) => ({
            ...team,
            role: authConfig.enabled ? teamRoleOf(team.id) ?? orgRoleOf(orgId) ?? null : "admin",
          })),
        });
      }
      if (req.method === "POST") {
        if (!canManageOrganization(orgId)) {
          return jsonResponse({ error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        let body: { name?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (typeof body.name !== "string" || !body.name.trim()) {
          return jsonResponse({ error: "Field 'name' is required." }, 400);
        }
        const team = await tenancy.createTeam({ organizationId: orgId, name: body.name.trim() });
        if (actorId) await tenancy.upsertTeamMember(team.id, actorId, "admin");
        await audit({
          action: "team.created",
          targetType: "team",
          targetId: team.id,
          organizationId: orgId,
          teamId: team.id,
          metadata: { name: team.name, organizationId: orgId },
        });
        return jsonResponse({ team: { ...team, role: "admin" } }, 201);
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)$/);
    if (teamMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamMatch[1]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: `Team '${teamId}' not found.` }, 404);
      if (req.method === "GET") {
        if (!canReadTeam(team)) {
          return jsonResponse({ error: "Forbidden: team or organization membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
        }
        const factoryPayload = await teamFactoryPayload(team);
        const canManageTeamFactory = canManageTeam(team) && factoryPayload.allowTeamDefinitionOverride;
        return jsonResponse({
          team: { ...team, role: authConfig.enabled ? teamRoleOf(teamId) ?? orgRoleOf(team.organizationId) ?? null : "admin" },
          members: await enrichMembers(await tenancy.listTeamMembers(teamId)),
          ...factoryPayload,
          canManage: canManageTeamFactory,
          canClear: canManageTeamFactory && Boolean(factoryPayload.factoryDefinitionOverride),
        });
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        if (!canManageTeam(team)) {
          return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        let body: { name?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (typeof body.name !== "string" || !body.name.trim()) {
          return jsonResponse({ error: "Field 'name' must be a non-empty string." }, 400);
        }
        const updatedTeam = await tenancy.updateTeam(teamId, { name: body.name.trim() });
        await audit({
          action: "team.updated",
          targetType: "team",
          targetId: teamId,
          organizationId: team.organizationId,
          teamId,
          metadata: { fromName: team.name, toName: updatedTeam?.name },
        });
        return jsonResponse({ team: updatedTeam });
      }
      if (req.method === "DELETE") {
        if (!canManageTeam(team)) {
          return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        const teamFactories = await deps.stateStore.listFactories({ teamId, limit: 1 });
        if (teamFactories.length > 0) {
          return jsonResponse(
            { error: "Team still has Factories. Move or delete them before deleting the team.", code: "TEAM_NOT_EMPTY" },
            409,
          );
        }
        await tenancy.deleteTeam(teamId);
        await audit({
          action: "team.deleted",
          targetType: "team",
          targetId: teamId,
          organizationId: team.organizationId,
          teamId,
          metadata: { name: team.name },
        });
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamFactoryMatch = pathname.match(
      /^\/api\/v1\/teams\/([^/]+)\/(?:factory|factory-definition)$/,
    );
    if (teamFactoryMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamFactoryMatch[1]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      if (!canReadTeam(team)) {
        return jsonResponse(
          { error: "Forbidden: team or organization membership is required.", code: "FORBIDDEN_SCOPE" },
          403,
        );
      }
      const canManageBase = canManageTeam(team);
      const orgSettings = await tenancy.getOrganizationFactorySettings(team.organizationId);
      const allow = orgSettings.allowTeamDefinitionOverride;
      if (req.method === "GET") {
        const payload = await teamFactoryPayload(team);
        return jsonResponse({
          ...payload,
          canManage: canManageBase && allow,
          canClear: canManageBase && allow && Boolean(payload.factoryDefinitionOverride),
        });
      }
      if (req.method === "PUT" || req.method === "PATCH") {
        if (!canManageBase) {
          return jsonResponse(
            { error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" },
            403,
          );
        }
        if (!allow) {
          return jsonResponse(
            {
              error:
                "Team Factory definition overrides are disabled by the organization. Ask an organization admin to enable 'Allow teams to override'.",
              code: "TEAM_OVERRIDE_DISABLED",
            },
            403,
          );
        }
        let body: {
          files?: unknown;
          factoryDefinition?: unknown;
          factoryDefinitionOverride?: unknown;
          factory?: unknown;
          validateOnly?: unknown;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const hasDefinition =
          Object.hasOwn(body, "files") ||
          Object.hasOwn(body, "factoryDefinition") ||
          Object.hasOwn(body, "factoryDefinitionOverride") ||
          Object.hasOwn(body, "factory");
        if (!hasDefinition) return jsonResponse({ error: "Field 'files' is required." }, 400);
        const raw = Object.hasOwn(body, "files")
          ? body.files
          : Object.hasOwn(body, "factoryDefinition")
            ? body.factoryDefinition
            : Object.hasOwn(body, "factoryDefinitionOverride")
              ? body.factoryDefinitionOverride
              : body.factory;
        let definitionPatch: FactoryDefinitionConfig | null;
        let diagnostics: Diagnostic[] = [];
        let summary: FactorySummary | undefined;
        if (raw === null) {
          definitionPatch = null;
        } else if (body.validateOnly === true) {
          const checked = validateFactoryConfigFiles(raw);
          if (!checked.ok || !checked.compiled) {
            return jsonResponse(
              {
                error: "Factory definition failed Open Factory Spec v0.2.0 validation.",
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
            canClear: Boolean(currentPayload.factoryDefinitionOverride),
            diagnostics: checked.diagnostics,
            summary: summarizeCompiledFactory(checked.compiled),
          });
        } else {
          const built = await buildFactoryConfigRecord(deps.stateStore, raw, {
            ...(actorId ? { updatedByUserId: actorId } : {}),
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
          definitionPatch = built.record;
        }
        await tenancy.saveTeamFactoryOverride(team.id, team.organizationId, {
          factoryDefinition: definitionPatch,
        });
        await audit({
          action: "team.factory_definition_updated",
          targetType: "team",
          targetId: team.id,
          organizationId: team.organizationId,
          teamId: team.id,
          metadata: {
            definitionSaved: true,
            ...(definitionPatch ? {
              factoryName: definitionPatch.factoryName,
              snapshotId: definitionPatch.snapshotId,
            } : { cleared: true }),
          },
        });
        const payload = await teamFactoryPayload(team);
        return jsonResponse({
          ok: true,
          saved: true,
          ...payload,
          canManage: true,
          canClear: Boolean(payload.factoryDefinitionOverride),
          diagnostics,
          ...(summary ? { summary } : {}),
        });
      }
      if (req.method === "DELETE") {
        if (!canManageBase) {
          return jsonResponse(
            { error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" },
            403,
          );
        }
        if (!allow) {
          return jsonResponse(
            {
              error:
                "Team Factory definition overrides are disabled by the organization. Ask an organization admin to enable 'Allow teams to override'.",
              code: "TEAM_OVERRIDE_DISABLED",
            },
            403,
          );
        }
        await tenancy.saveTeamFactoryOverride(team.id, team.organizationId, {
          factoryDefinition: null,
        });
        await audit({
          action: "team.factory_definition_updated",
          targetType: "team",
          targetId: team.id,
          organizationId: team.organizationId,
          teamId: team.id,
          metadata: { definitionSaved: true, cleared: true },
        });
        const payload = await teamFactoryPayload(team);
        return jsonResponse({
          ok: true,
          saved: true,
          ...payload,
          canManage: true,
          canClear: false,
        });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamEffectiveFactoryMatch = pathname.match(
      /^\/api\/v1\/teams\/([^/]+)\/effective-factory$/,
    );
    if (teamEffectiveFactoryMatch && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamEffectiveFactoryMatch[1]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: "Team not found." }, 404);
      if (!canReadTeam(team)) {
        return jsonResponse(
          { error: "Forbidden: team or organization membership is required.", code: "FORBIDDEN_SCOPE" },
          403,
        );
      }
      return jsonResponse(await teamFactoryPayload(team));
    }

    const teamMembersMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)\/members$/);
    if (teamMembersMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamMembersMatch[1]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: `Team '${teamId}' not found.` }, 404);
      if (!canReadTeam(team)) {
        return jsonResponse({ error: "Forbidden: team or organization membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
      }
      if (req.method === "GET") {
        return jsonResponse({ members: await enrichMembers(await tenancy.listTeamMembers(teamId)) });
      }
      if (req.method === "POST") {
        if (!canManageTeam(team)) {
          return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
        }
        let body: { userId?: unknown; email?: unknown; role?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        const role = body.role === "admin" ? "admin" : body.role === "member" || body.role === undefined ? "member" : null;
        if (!role) return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
        let userId = typeof body.userId === "string" && body.userId.trim() ? body.userId.trim() : undefined;
        if (!userId && typeof body.email === "string" && body.email.trim()) {
          const user = await deps.stateStore.auth?.getUserByEmail(body.email.trim());
          if (!user) return jsonResponse({ error: "User not found for that email." }, 404);
          userId = user.id;
        }
        if (!userId) return jsonResponse({ error: "Field 'userId' or 'email' is required." }, 400);
        const member = await tenancy.upsertTeamMember(teamId, userId, role);
        await audit({
          action: "team.member_added",
          targetType: "team_member",
          targetId: userId,
          organizationId: team.organizationId,
          teamId,
          metadata: { userId, role },
        });
        return jsonResponse({ member }, 201);
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const teamMemberMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)\/members\/([^/]+)$/);
    if (teamMemberMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamMemberMatch[1]!);
      const targetUserId = decodeURIComponent(teamMemberMatch[2]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: `Team '${teamId}' not found.` }, 404);
      const existing = await tenancy.getTeamMember(teamId, targetUserId);
      if (!existing) return jsonResponse({ error: "Team member not found." }, 404);
      const selfLeave = authConfig.enabled && principal?.userId === targetUserId && req.method === "DELETE";
      if (!selfLeave && !canManageTeam(team)) {
        return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        let body: { role?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (body.role !== "admin" && body.role !== "member") {
          return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
        }
        if (existing.role === "admin" && body.role !== "admin") {
          const members = await tenancy.listTeamMembers(teamId);
          if (members.filter((member) => member.role === "admin").length <= 1) {
            return jsonResponse({ error: "At least one team admin is required.", code: "LAST_ADMIN" }, 409);
          }
        }
        const updatedMember = await tenancy.upsertTeamMember(teamId, targetUserId, body.role);
        await audit({
          action: "team.member_role_changed",
          targetType: "team_member",
          targetId: targetUserId,
          organizationId: team.organizationId,
          teamId,
          metadata: { userId: targetUserId, fromRole: existing.role, toRole: body.role },
        });
        return jsonResponse({ member: updatedMember });
      }
      if (req.method === "DELETE") {
        if (existing.role === "admin") {
          const members = await tenancy.listTeamMembers(teamId);
          if (members.filter((member) => member.role === "admin").length <= 1) {
            return jsonResponse({ error: "At least one team admin is required.", code: "LAST_ADMIN" }, 409);
          }
        }
        await tenancy.removeTeamMember(teamId, targetUserId);
        await audit({
          action: "team.member_removed",
          targetType: "team_member",
          targetId: targetUserId,
          organizationId: team.organizationId,
          teamId,
          metadata: { userId: targetUserId, role: existing.role, selfLeave },
        });
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const teamInvitesMatch = pathname.match(/^\/api\/v1\/teams\/([^/]+)\/invitations$/);
    if (teamInvitesMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamInvitesMatch[1]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: `Team '${teamId}' not found.` }, 404);
      if (!canManageTeam(team)) {
        return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      if (req.method === "GET") {
        const invites = await tenancy.listScopedInvitations({ targetType: "team", targetId: teamId });
        return jsonResponse({ invitations: invites.map(publicScopedInvitation) });
      }
      if (req.method === "POST") {
        let body: { email?: unknown; role?: unknown; expiresInHours?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        return createScopedInvitationRoute({
          targetType: "team",
          targetId: teamId,
          email: body.email,
          role: body.role ?? "member",
          allowedRoles: ["admin", "member"],
          expiresInHours: body.expiresInHours,
          ...(actorId ? { invitedBy: actorId } : {}),
        });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const teamInviteRevokeMatch = pathname.match(
      /^\/api\/v1\/teams\/([^/]+)\/invitations\/([^/]+)(?:\/(revoke|regenerate))?$/,
    );
    if (teamInviteRevokeMatch) {
      if (!tenancy) return tenancyUnavailable();
      const teamId = decodeURIComponent(teamInviteRevokeMatch[1]!);
      const inviteId = decodeURIComponent(teamInviteRevokeMatch[2]!);
      const team = await tenancy.getTeam(teamId);
      if (!team) return jsonResponse({ error: `Team '${teamId}' not found.` }, 404);
      if (!canManageTeam(team)) {
        return jsonResponse({ error: "Forbidden: team admin or organization admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      const invite = await tenancy.getScopedInvitation(inviteId);
      if (!invite || invite.targetType !== "team" || invite.targetId !== teamId) {
        return jsonResponse({ error: "Team invitation not found." }, 404);
      }
      if (req.method !== "POST" && req.method !== "DELETE") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      if (teamInviteRevokeMatch[3] === "regenerate") {
        let expiresInHours: unknown;
        try {
          const text = await req.text();
          if (text.trim()) expiresInHours = (JSON.parse(text) as { expiresInHours?: unknown }).expiresInHours;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (invite.acceptedAt) return jsonResponse({ error: "Invitation has already been used.", code: "INVITATION_USED" }, 409);
        if (!invite.revokedAt && !(invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now())) {
          await tenancy.revokeScopedInvitation(inviteId, new Date().toISOString());
        }
        await audit({
          action: "invitation.regenerated",
          targetType: "invitation",
          targetId: inviteId,
          organizationId: team.organizationId,
          teamId,
          metadata: { scope: "team", targetId: teamId, email: invite.email, role: invite.role },
        });
        return createScopedInvitationRoute({
          targetType: "team",
          targetId: teamId,
          email: invite.email,
          role: invite.role,
          allowedRoles: ["admin", "member"],
          expiresInHours,
          ...(actorId ? { invitedBy: actorId } : {}),
        });
      }
      const revoked = await tenancy.revokeScopedInvitation(inviteId, new Date().toISOString());
      if (!revoked) return jsonResponse({ error: "Pending invitation not found." }, 404);
      await audit({
        action: "invitation.revoked",
        targetType: "invitation",
        targetId: inviteId,
        organizationId: team.organizationId,
        teamId,
        metadata: { scope: "team", targetId: teamId, email: invite.email, role: invite.role },
      });
      return jsonResponse({ ok: true });
    }

    if (pathname === "/api/v1/invitations/pending" && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      if (authConfig.enabled && !principal) return jsonResponse({ error: "Authentication required." }, 401);
      const email = authConfig.enabled
        ? principal?.email?.toLowerCase()
        : url.searchParams.get("email")?.trim().toLowerCase();
      if (!email) return jsonResponse({ error: "An email address is required." }, 400);
      const invites = await tenancy.listScopedInvitations({ email });
      return jsonResponse({ invitations: invites.map(publicScopedInvitation) });
    }
    if (pathname === "/api/v1/invitations/accept") {
      if (req.method !== "POST") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      if (authConfig.enabled && !principal) {
        return jsonResponse({ error: "Authentication required." }, 401);
      }
      if (!tenancy) return tenancyUnavailable();
      let token = url.searchParams.get("token") ?? "";
      let body: { token?: unknown } = {};
      try {
        const text = await req.text();
        if (text.trim()) {
          body = JSON.parse(text) as { token?: unknown };
          if (typeof body.token === "string") token = body.token;
        }
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      token = token.trim();
      if (!token) return jsonResponse({ error: "Field 'token' is required." }, 400);
      const invite = await tenancy.getScopedInvitationByTokenHash(sha256Hex(token));
      if (!invite) return jsonResponse({ error: "Invitation not found.", code: "INVITATION_INVALID" }, 404);
      if (invite.revokedAt) return jsonResponse({ error: "Invitation was revoked.", code: "INVITATION_REVOKED" }, 404);
      if (invite.acceptedAt) return jsonResponse({ error: "Invitation has already been used.", code: "INVITATION_USED" }, 409);
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
        return jsonResponse({ error: "Invitation has expired.", code: "INVITATION_EXPIRED" }, 410);
      }
      const email = authConfig.enabled
        ? principal!.email?.toLowerCase()
        : url.searchParams.get("email")?.trim().toLowerCase();
      if (!email || email !== invite.email.toLowerCase()) {
        return jsonResponse({ error: "This invitation is for a different email address.", code: "INVITATION_EMAIL_MISMATCH" }, 403);
      }
      const userId = authConfig.enabled ? principal!.userId : url.searchParams.get("userId") || "local-user";
      const accepted = await applyAcceptedScopedInvitation(invite, userId);
      if (!accepted) return jsonResponse({ error: "Invitation has already been used.", code: "INVITATION_USED" }, 409);
      await audit({
        action: "invitation.accepted",
        targetType: "invitation",
        targetId: invite.id,
        ...(invite.targetType === "factory"
          ? { factoryId: invite.targetId }
          : invite.targetType === "team"
            ? { teamId: invite.targetId }
            : { organizationId: invite.targetId }),
        metadata: {
          scope: invite.targetType,
          targetId: invite.targetId,
          role: invite.role,
          email: invite.email,
          acceptedBy: userId,
          via: "api",
        },
      });
      return jsonResponse({
        accepted: true,
        invitation: publicScopedInvitation({ ...invite, acceptedAt: new Date().toISOString(), acceptedBy: userId }),
        targetType: invite.targetType,
        targetId: invite.targetId,
        role: invite.role,
      });
    }

    if (pathname === "/api/v1/scoped-invitations" && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      if (authConfig.enabled && !isInstanceAdmin) {
        return jsonResponse({ error: "Forbidden: instance admin access is required.", code: "FORBIDDEN_ROLE" }, 403);
      }
      const invites = await tenancy.listScopedInvitations();
      return jsonResponse({ invitations: invites.map(publicScopedInvitation) });
    }
    const inviteCandidatesMatch = pathname.match(/^\/api\/v1\/factories\/([^/]+)\/invite-candidates$/);
    if (inviteCandidatesMatch && req.method === "GET") {
      if (!tenancy) return tenancyUnavailable();
      const factoryId = decodeURIComponent(inviteCandidatesMatch[1]!);
      const factory = await deps.stateStore.getFactory(factoryId);
      if (!factory) return jsonResponse({ error: `Factory '${factoryId}' not found.` }, 404);
      const read = authorizeFactory(req, principal, authConfig.enabled, factoryId, "read");
      if (!read.ok) return jsonResponse({ error: read.error, code: read.code }, read.status);
      const members = await tenancy.listFactoryMembers(factoryId);
      const memberIds = new Set(members.map((m) => m.userId));
      let pool: Array<{ userId: string; role?: string }> = [];
      if (factory.teamId) {
        pool = (await tenancy.listTeamMembers(factory.teamId)).map((m) => ({ userId: m.userId, role: m.role }));
      } else if (factory.organizationId) {
        pool = (await tenancy.listOrganizationMembers(factory.organizationId)).map((m) => ({ userId: m.userId, role: m.role }));
      }
      const allUsers = (await deps.stateStore.auth?.listUsers()) ?? [];
      const userById = new Map(allUsers.map((u) => [u.id, u]));
      const candidates = pool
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
      return jsonResponse({ candidates, source: factory.teamId ? "team" : factory.organizationId ? "organization" : "none" });
    }

    const factoryMembersMatch = pathname.match(/^\/api\/v1\/factories\/([^/]+)\/members$/);
    if (factoryMembersMatch) {
      if (!tenancy) return tenancyUnavailable();
      const factoryId = decodeURIComponent(factoryMembersMatch[1]!);
      const permission = await canManageFactoryMembers(factoryId);
      if (!permission.ok) {
        return jsonResponse({ error: permission.error, code: permission.code }, permission.status);
      }
      const factory = permission.factory;
      if (req.method === "GET") {
        return jsonResponse({ members: await enrichMembers(await tenancy.listFactoryMembers(factoryId)) });
      }
      if (req.method === "POST") {
        let body: { userId?: unknown; email?: unknown; role?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (
          body.role !== "owner" &&
          body.role !== "manager" &&
          body.role !== "approver" &&
          body.role !== "viewer"
        ) {
          return jsonResponse({ error: "Role must be 'owner', 'manager', 'approver', or 'viewer'." }, 400);
        }
        let userId = typeof body.userId === "string" && body.userId.trim() ? body.userId.trim() : undefined;
        if (!userId && typeof body.email === "string" && body.email.trim()) {
          const user = await deps.stateStore.auth?.getUserByEmail(body.email.trim());
          if (!user) return jsonResponse({ error: "User not found for that email." }, 404);
          userId = user.id;
        }
        if (!userId) return jsonResponse({ error: "Field 'userId' or 'email' is required." }, 400);
        const previous = await tenancy.getFactoryMember(factoryId, userId);
        const member = await tenancy.upsertFactoryMember(factoryId, userId, body.role);
        await audit({
          action: previous ? "factory.member_role_changed" : "factory.member_added",
          targetType: "factory_member",
          targetId: userId,
          factoryId,
          organizationId: factory.organizationId,
          teamId: factory.teamId,
          metadata: {
            userId,
            fromRole: previous?.role,
            toRole: body.role,
            ownershipChanged: previous?.role === "owner" || body.role === "owner",
          },
        });
        return jsonResponse({ member }, 201);
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const factoryMemberMatch = pathname.match(/^\/api\/v1\/factories\/([^/]+)\/members\/([^/]+)$/);
    if (factoryMemberMatch) {
      if (!tenancy) return tenancyUnavailable();
      const factoryId = decodeURIComponent(factoryMemberMatch[1]!);
      const targetUserId = decodeURIComponent(factoryMemberMatch[2]!);
      const permission = await canManageFactoryMembers(factoryId);
      if (!permission.ok) {
        return jsonResponse({ error: permission.error, code: permission.code }, permission.status);
      }
      const factory = permission.factory;
      const existing = await tenancy.getFactoryMember(factoryId, targetUserId);
      if (!existing) return jsonResponse({ error: "Factory member not found." }, 404);
      const selfLeave = authConfig.enabled && principal?.userId === targetUserId && req.method === "DELETE";
      if (selfLeave && factoryMemberRole(factoryId) === undefined) {
        return jsonResponse({ error: "Forbidden: Factory membership is required.", code: "FORBIDDEN_SCOPE" }, 403);
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        let body: { role?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (
          body.role !== "owner" &&
          body.role !== "manager" &&
          body.role !== "approver" &&
          body.role !== "viewer"
        ) {
          return jsonResponse({ error: "Role must be 'owner', 'manager', 'approver', or 'viewer'." }, 400);
        }
        if (existing.role === "owner" && body.role !== "owner") {
          const members = await tenancy.listFactoryMembers(factoryId);
          if (members.filter((member) => member.role === "owner").length <= 1) {
            return jsonResponse({ error: "At least one Factory owner is required.", code: "LAST_OWNER" }, 409);
          }
        }
        const updatedMember = await tenancy.upsertFactoryMember(factoryId, targetUserId, body.role);
        await audit({
          action: "factory.member_role_changed",
          targetType: "factory_member",
          targetId: targetUserId,
          factoryId,
          organizationId: factory.organizationId,
          teamId: factory.teamId,
          metadata: {
            userId: targetUserId,
            fromRole: existing.role,
            toRole: body.role,
            ownershipChanged: existing.role === "owner" || body.role === "owner",
          },
        });
        return jsonResponse({ member: updatedMember });
      }
      if (req.method === "DELETE") {
        if (existing.role === "owner") {
          const members = await tenancy.listFactoryMembers(factoryId);
          if (members.filter((member) => member.role === "owner").length <= 1) {
            return jsonResponse({ error: "At least one Factory owner is required.", code: "LAST_OWNER" }, 409);
          }
        }
        await tenancy.removeFactoryMember(factoryId, targetUserId);
        await audit({
          action: "factory.member_removed",
          targetType: "factory_member",
          targetId: targetUserId,
          factoryId,
          organizationId: factory.organizationId,
          teamId: factory.teamId,
          metadata: { userId: targetUserId, role: existing.role, selfLeave },
        });
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    const factoryInvitesMatch = pathname.match(/^\/api\/v1\/factories\/([^/]+)\/invitations$/);
    if (factoryInvitesMatch) {
      if (!tenancy) return tenancyUnavailable();
      const factoryId = decodeURIComponent(factoryInvitesMatch[1]!);
      const permission = await canManageFactoryMembers(factoryId);
      if (!permission.ok) {
        return jsonResponse({ error: permission.error, code: permission.code }, permission.status);
      }
      if (req.method === "GET") {
        const invites = await tenancy.listScopedInvitations({ targetType: "factory", targetId: factoryId });
        return jsonResponse({ invitations: invites.map(publicScopedInvitation) });
      }
      if (req.method === "POST") {
        let body: { email?: unknown; role?: unknown; expiresInHours?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        return createScopedInvitationRoute({
          targetType: "factory",
          targetId: factoryId,
          email: body.email,
          role: body.role ?? "viewer",
          allowedRoles: ["owner", "manager", "approver", "viewer"],
          expiresInHours: body.expiresInHours,
          ...(actorId ? { invitedBy: actorId } : {}),
        });
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }
    const factoryInviteRevokeMatch = pathname.match(
      /^\/api\/v1\/factories\/([^/]+)\/invitations\/([^/]+)(?:\/(revoke|regenerate))?$/,
    );
    if (factoryInviteRevokeMatch) {
      if (!tenancy) return tenancyUnavailable();
      const factoryId = decodeURIComponent(factoryInviteRevokeMatch[1]!);
      const inviteId = decodeURIComponent(factoryInviteRevokeMatch[2]!);
      const permission = await canManageFactoryMembers(factoryId);
      if (!permission.ok) {
        return jsonResponse({ error: permission.error, code: permission.code }, permission.status);
      }
      const invite = await tenancy.getScopedInvitation(inviteId);
      if (!invite || invite.targetType !== "factory" || invite.targetId !== factoryId) {
        return jsonResponse({ error: "Factory invitation not found." }, 404);
      }
      if (req.method !== "POST" && req.method !== "DELETE") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      if (factoryInviteRevokeMatch[3] === "regenerate") {
        let expiresInHours: unknown;
        try {
          const text = await req.text();
          if (text.trim()) expiresInHours = (JSON.parse(text) as { expiresInHours?: unknown }).expiresInHours;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (invite.acceptedAt) return jsonResponse({ error: "Invitation has already been used.", code: "INVITATION_USED" }, 409);
        if (!invite.revokedAt && !(invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now())) {
          await tenancy.revokeScopedInvitation(inviteId, new Date().toISOString());
        }
        await audit({
          action: "invitation.regenerated",
          targetType: "invitation",
          targetId: inviteId,
          factoryId,
          metadata: { scope: "factory", targetId: factoryId, email: invite.email, role: invite.role },
        });
        return createScopedInvitationRoute({
          targetType: "factory",
          targetId: factoryId,
          email: invite.email,
          role: invite.role,
          allowedRoles: ["owner", "manager", "approver", "viewer"],
          expiresInHours,
          ...(actorId ? { invitedBy: actorId } : {}),
        });
      }
      const revoked = await tenancy.revokeScopedInvitation(inviteId, new Date().toISOString());
      if (!revoked) return jsonResponse({ error: "Pending invitation not found." }, 404);
      await audit({
        action: "invitation.revoked",
        targetType: "invitation",
        targetId: inviteId,
        factoryId,
        metadata: { scope: "factory", targetId: factoryId, email: invite.email, role: invite.role },
      });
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
          const before = await deps.stateStore.auth?.getUser(id);
          const user = await accounts.updateUser(id, patch, principal?.userId);
          if (before && patch.role !== undefined && patch.role !== before.role) {
            await audit({
              action: "user.role_changed",
              targetType: "user",
              targetId: id,
              metadata: { email: before.email, fromRole: before.role, toRole: patch.role },
            });
          }
          if (before && patch.disabled !== undefined && Boolean(before.disabled) !== patch.disabled) {
            await audit({
              action: patch.disabled ? "user.disabled" : "user.enabled",
              targetType: "user",
              targetId: id,
              metadata: { email: before.email, role: before.role },
            });
          }
          if (before && patch.name !== undefined && patch.name !== before.name) {
            await audit({
              action: "user.name_changed",
              targetType: "user",
              targetId: id,
              metadata: { email: before.email },
            });
          }
          return jsonResponse({ user });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: msg }, msg === "User not found." ? 404 : 400);
        }
      }
      if (req.method === "DELETE") {
        try {
          const before = await deps.stateStore.auth?.getUser(id);
          await accounts.deleteUser(id, principal?.userId);
          await audit({
            action: "user.deleted",
            targetType: "user",
            targetId: id,
            ...(before?.email ? { actorEmail: before.email } : {}),
            metadata: {
              email: before?.email,
              role: before?.role,
              disabled: before?.disabled,
            },
          });
          return jsonResponse({ ok: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: msg }, msg === "User not found." ? 404 : 400);
        }
      }
      return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
    }

    if (pathname === "/api/v1/invitations") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      if (req.method === "GET") {
        return jsonResponse({ invitations: await accounts.listInvitations() });
      }
      if (req.method === "POST") {
        let body: { email?: string; role?: string; expiresInHours?: number } = {};
        try {
          const text = await req.text();
          if (text.trim()) body = JSON.parse(text) as typeof body;
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        if (!body.email || typeof body.email !== "string") {
          return jsonResponse({ error: "Field 'email' is required." }, 400);
        }
        if (body.role !== undefined && body.role !== "admin" && body.role !== "member") {
          return jsonResponse({ error: "Role must be 'admin' or 'member'." }, 400);
        }
        try {
          const created = await accounts.createInvitation(
            {
              email: body.email,
              ...(body.role === "admin" || body.role === "member" ? { role: body.role } : {}),
              ...(typeof body.expiresInHours === "number" ? { expiresInHours: body.expiresInHours } : {}),
            },
            principal?.userId,
          );
          await audit({
            action: "invitation.created",
            targetType: "invitation",
            targetId: created.id,
            metadata: {
              scope: "instance",
              email: created.email,
              role: created.role,
              ...(created.expiresAt ? { expiresAt: created.expiresAt } : {}),
            },
          });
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
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error }, adminCheck.status);
      const id = decodeURIComponent(invitationIdMatch[1]!);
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
        await audit({
          action: "invitation.regenerated",
          targetType: "invitation",
          targetId: id,
          metadata: { scope: "instance", email: created.email, role: created.role },
        });
        return jsonResponse({ invitation: created, token: created.token, inviteUrl: created.inviteUrl });
      }
      if (req.method === "DELETE") {
        const existing = await deps.stateStore.auth?.getInvitation(id);
        const revoked = await accounts.revokeInvitation(id);
        if (!revoked) return jsonResponse({ error: "Pending invitation not found." }, 404);
        await audit({
          action: "invitation.revoked",
          targetType: "invitation",
          targetId: id,
          metadata: {
            scope: "instance",
            ...(existing?.email ? { email: existing.email } : {}),
            ...(existing?.role ? { role: existing.role } : {}),
          },
        });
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
      const capability = authorizeFactoryCapability(req, principal, authConfig.enabled, "manageRuns");
      if (!capability.ok) return authFailure(capability);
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
      const streamSchema = parseStreamSchema(url.searchParams.get("schema"));
      const blueprintRunFilter =
        url.searchParams.get("blueprintRunId") ?? url.searchParams.get("taskId");
      const runFilter = url.searchParams.get("runId");
      const factoryFilter =
        url.searchParams.get("factoryId") ?? url.searchParams.get("workspaceId");
      const scoped = authConfig.enabled && principal !== null;
      const allowedFactories = new Set(
        principal?.factories !== undefined
          ? principal.factories
          : Object.keys(principal?.factoryRoles ?? {}),
      );
      if (scoped && factoryFilter) {
        const decision = requireFactoryAccess(factoryFilter, "read");
        if (!decision.ok) return authFailure(decision);
      }
      if (scoped && blueprintRunFilter) {
        const task = await deps.stateStore.getBlueprintRun(blueprintRunFilter);
        if (task) {
          const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }
      if (scoped && runFilter) {
        const target = await resolveRunTarget(runFilter);
        if (target) {
          const decision = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (msg: LiveStreamMessage) => {
            if (scoped && msg.type !== "connected") {
              if (!msg.factoryId || !allowedFactories.has(msg.factoryId)) return;
            }
            if (authConfig.enabled && msg.type === "factory_message_updated") {
              const payload = msg.payload as { userId?: string } | null;
              if (!principal?.userId || payload?.userId !== principal.userId) return;
            }
            if (
              authConfig.enabled &&
              (msg.type === "question_opened" || msg.type === "question_answered")
            ) {
              const payload = msg.payload as { userId?: string } | null;
              if (payload?.userId && payload.userId !== principal?.userId) return;
            }
            if (blueprintRunFilter && msg.blueprintRunId && msg.blueprintRunId !== blueprintRunFilter) return;
            if (runFilter && msg.runId && msg.runId !== runFilter) return;
            if (factoryFilter && msg.type !== "connected" && msg.factoryId !== factoryFilter) {
              return;
            }
            const serialized = serializeStreamMessage(msg, streamSchema);
            const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
            const payload = `${idLine}event: ${String(serialized.type)}\ndata: ${JSON.stringify(serialized)}\n\n`;
            controller.enqueue(encoder.encode(payload));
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
      const capability = authorizeFactoryCapability(req, principal, authConfig.enabled, "manageRuns");
      if (!capability.ok) return authFailure(capability);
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
      const limit = Number.isFinite(limitParam) ? Math.max(1, Math.floor(limitParam)) : 50;
      const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
      if (!cursorCheck.ok) {
        return legacyBlueprintRunResponse({ error: cursorCheck.error }, 400);
      }
      const getRepo = (task: BlueprintRunRecord) => task.triggerPayload?._repo as RunRepoSpec | undefined;
      const taskFactoryFilter =
        url.searchParams.get("factoryId") ?? url.searchParams.get("workspaceId");
      const scoped = authConfig.enabled && principal !== null;
      if (scoped && taskFactoryFilter) {
        const decision = requireFactoryAccess(taskFactoryFilter, "read");
        if (!decision.ok) return authFailure(decision);
      }
      const fetchLimit = repoParam
        ? REPO_FILTER_DEPTH
        : scoped
          ? Math.max(limit + 1, 500)
          : limit + 1;
      let tasks = repoParam
        ? await keepWithRepo(
            repoParam,
            await deps.stateStore.listBlueprintRuns(fetchLimit, cursorCheck.cursor),
            getRepo,
          )
        : await deps.stateStore.listBlueprintRuns(fetchLimit, cursorCheck.cursor);
      if (scoped || taskFactoryFilter) {
        const cache = new Map<string, string | undefined>();
        const filtered: BlueprintRunRecord[] = [];
        for (const task of tasks) {
          const taskFactoryId = await resolveBlueprintRunFactoryId(task, cache);
          if (taskFactoryFilter) {
            if (taskFactoryId === taskFactoryFilter) filtered.push(task);
          } else if (isFactoryInScope(principal, taskFactoryId)) {
            filtered.push(task);
          }
        }
        tasks = filtered;
      }
      const { page, nextCursor } = splitPage(tasks, limit, cursorOfUpdated);
      const items: BlueprintRunListItem[] = await Promise.all(
        page.map((task) => buildBlueprintRunListItem(task)),
      );
      // Tasks that use the server's own factory are drawn with the Blueprint from /api/factory.
      const blueprints: Record<string, BlueprintGraphPayload> = {};
      for (const { definitionSource, snapshotId } of page) {
        if (!definitionSource || Object.hasOwn(blueprints, snapshotId)) continue;
        const graph = await getSavedGraph(snapshotId);
        if (graph) blueprints[snapshotId] = graph;
      }
      return legacyBlueprintRunResponse({
        tasks: items,
        blueprints,
        ...(nextCursor ? { nextCursor } : {}),
      });
    }

    if (pathname === "/api/tasks" && req.method === "POST") {
      let body: {
        prompt?: string;
        startStage?: string;
        triggerSource?: string;
        repo?: RunRepoSpec;
        factory?: FactoryChoice;
        budget?: unknown;
        projectTaskId?: string;
        taskId?: string;
        taskKey?: string;
        factoryId?: string;
        workspaceId?: string;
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

      try {
        const budget = parseTaskBudget(body.budget);
        const taskRef = [body.taskId, body.projectTaskId, body.taskKey].find(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )?.trim();
        let linkedTask: TaskRecord | null = null;
        const legacyFactoryId = body.factoryId ?? body.workspaceId;
        if (taskRef) {
          const found = await resolveBoardTaskForRun(taskRef, legacyFactoryId);
          if ("error" in found) return jsonResponse({ error: found.error }, 400);
          linkedTask = found.task;
        }
        let factoryId = linkedTask?.factoryId ?? legacyFactoryId;
        if (
          !factoryId &&
          authConfig.enabled &&
          principal &&
          !isFactoryScopedPrincipal(principal)
        ) {
          const accessible = Object.keys(principal.factoryRoles ?? {});
          if (accessible.length === 1) factoryId = accessible[0];
        }
        if (authConfig.enabled && principal) {
          if (!factoryId) {
            return jsonResponse(
              {
                error:
                  "Supply 'factoryId' (or link a task in an allowed factory) when starting a run.",
                code: "FORBIDDEN_SCOPE",
              },
              403,
            );
          }
          const decision = requireFactoryAccess(factoryId, "manageRuns");
          if (!decision.ok) return authFailure(decision);
        }
        const factoryRecord = factoryId ? await deps.stateStore.getFactory(factoryId) : null;
        const resolvedStart = await resolveExecutionFactory(body.repo, body.factory, factoryRecord);
        let chosen = resolvedStart.chosen;
        let resolution = resolvedStart.resolution;
        if (linkedTask?.factoryResolution) {
          resolution = linkedTask.factoryResolution;
          if (resolution.factorySnapshotId) {
            const snapshot = await deps.stateStore.getSnapshot(resolution.factorySnapshotId);
            if (snapshot?.compiledIr) {
              chosen = {
                ...chosen,
                factory: snapshot.compiledIr,
                ...(snapshot.files && snapshot.files.length > 0 ? { factoryFiles: snapshot.files } : {}),
                ...(resolution.source !== "repo" ? { definitionSource: undefined } : {}),
              };
            }
          }
        }
        const task = await deps.orchestrator.startTask(chosen.factory ?? currentFactory, {
          prompt,
          triggerSource: body.triggerSource ?? "web",
          ...(factoryId ? { factoryId } : {}),
          ...(linkedTask ? { taskId: linkedTask.id } : {}),
          ...(body.startStage ? { startStage: body.startStage } : {}),
          ...(chosen.repo ? { repo: chosen.repo } : {}),
          ...(chosen.definitionSource ? { definitionSource: chosen.definitionSource } : {}),
          ...(chosen.factoryFiles ? { factoryFiles: chosen.factoryFiles } : {}),
          ...(resolution ? { factoryResolution: resolution } : {}),
          ...(budget ? { budget } : {}),
        });
        if (linkedTask) {
          await linkTaskAndRun(linkedTask.factoryId, linkedTask.id, task.id, publishTaskUpdated);
        }
        publishBlueprintRunCreated(task);

        const sync = url.searchParams.get("sync") !== "false";
        if (sync) {
          const outcome = await executeTaskAndBroadcast(task.id);
          return legacyBlueprintRunResponse(outcome, 201);
        }

        executeTaskInBackground(task.id);
        return legacyBlueprintRunResponse({ task }, 201);
      } catch (err) {
        const response = refusalResponse(err);
        const headers = new Headers(response.headers);
        headers.set("Deprecation", "true");
        headers.set("Link", '</api/v1/runs>; rel="successor-version"');
        return new Response(response.body, { status: response.status, headers });
      }
    }

    const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskDetailMatch && req.method === "GET") {
      const blueprintRunId = decodeURIComponent(taskDetailMatch[1]!);
      const task = await deps.stateStore.getBlueprintRun(blueprintRunId);
      if (!task) return jsonResponse({ error: `Task '${blueprintRunId}' not found.` }, 404);
      const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "read");
      if (!decision.ok) return authFailure(decision);
      const detail = await blueprintRunDetailData(task);
      const { run, ...rest } = detail;
      return legacyBlueprintRunResponse({ task: run, ...rest });
    }

    const taskSessionsMatch = pathname.match(/^\/api(?:\/v1)?\/tasks\/([^/]+)\/sessions$/);
    if (taskSessionsMatch && req.method === "GET") {
      const blueprintRunId = decodeURIComponent(taskSessionsMatch[1]!);
      const task = await deps.stateStore.getBlueprintRun(blueprintRunId);
      if (!task) return jsonResponse({ error: `Task '${blueprintRunId}' not found.` }, 404);
      const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "read");
      if (!decision.ok) return authFailure(decision);
      const [runs, gates] = await Promise.all([
        deps.stateStore.listRunsForBlueprintRun(blueprintRunId),
        deps.stateStore.listGatesForBlueprintRun(blueprintRunId),
      ]);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      const sessionInfo = await buildTaskSessions(deps.stateStore, task, snapshot, runs, gates);
      return legacyBlueprintRunResponse({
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
        runs = (await deps.stateStore.listRunsForBlueprintRun(session.blueprintRunId)).filter(
          (run) => run.sessionId === session!.id,
        );
      } else if (sessionId.startsWith("sess-derived-")) {
        // A session rebuilt for a task saved before sessions existed.
        const tasks = await deps.stateStore.listBlueprintRuns(500);
        for (const task of tasks) {
          const taskRuns = await deps.stateStore.listRunsForBlueprintRun(task.id);
          const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
          const derived = deriveTaskSessions(taskRuns, {
            blueprintRunId: task.id,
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
      const sessionTask = await deps.stateStore.getBlueprintRun(session.blueprintRunId);
      const decision = requireFactoryAccess(
        sessionTask ? await resolveBlueprintRunFactoryId(sessionTask) : undefined,
        "read",
      );
      if (!decision.ok) return authFailure(decision);
      const gates = (await deps.stateStore.listGatesForBlueprintRun(session.blueprintRunId)).filter((gate) =>
        runs.some((run) => run.id === gate.runId),
      );
      const questions = (await deps.stateStore.listUserQuestions({ blueprintRunId: session.blueprintRunId })).filter(
        (question) => question.runId !== undefined && runs.some((run) => run.id === question.runId),
      );
      const events = (await deps.stateStore.listEvents({ blueprintRunId: session.blueprintRunId })).filter((event) =>
        event.runId ? runs.some((run) => run.id === event.runId) : false,
      );
      return legacyBlueprintRunResponse({ session, runs, gates, questions, events });
    }

    const taskFactoryMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/factory$/);
    if (taskFactoryMatch && req.method === "GET") {
      const blueprintRunId = decodeURIComponent(taskFactoryMatch[1]!);
      const task = await deps.stateStore.getBlueprintRun(blueprintRunId);
      if (!task) return jsonResponse({ error: `Task '${blueprintRunId}' not found.` }, 404);
      const taskFactoryId = await resolveBlueprintRunFactoryId(task);
      const decision = requireFactoryAccess(taskFactoryId, "read");
      if (!decision.ok) return authFailure(decision);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      if (!snapshot) {
        return jsonResponse({ error: `Factory snapshot '${task.snapshotId}' not found.` }, 404);
      }
      const filesAvailable = Array.isArray(snapshot.files) && snapshot.files.length > 0;
      const edit = buildEditMeta(task.definitionSource, filesAvailable, principal, taskFactoryId);
      return legacyBlueprintRunResponse(
        buildRunFactoryPayload(
          snapshot,
          task.definitionSource,
          currentFactory,
          edit,
          task.factoryResolution,
        ),
      );
    }

    const taskFactoryActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/factory\/(validate|pr)$/);
    if (taskFactoryActionMatch && req.method === "POST") {
      const blueprintRunId = decodeURIComponent(taskFactoryActionMatch[1]!);
      const action = taskFactoryActionMatch[2] as "validate" | "pr";
      const task = await deps.stateStore.getBlueprintRun(blueprintRunId);
      if (!task) return jsonResponse({ error: `Task '${blueprintRunId}' not found.` }, 404);
      const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "manageFactory");
      if (!decision.ok) return authFailure(decision);
      const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
      if (!snapshot) {
        return jsonResponse({ error: `Factory snapshot '${task.snapshotId}' not found.` }, 404);
      }
      const response = await handleRunFactoryAction(
        { snapshot, definitionSource: task.definitionSource },
        action,
        req,
        principal,
      );
      const headers = new Headers(response.headers);
      headers.set("Deprecation", "true");
      headers.set("Link", '</api/v1/runs>; rel="successor-version"');
      return new Response(response.body, { status: response.status, headers });
    }

    const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(cancel|retry)$/);
    if (taskActionMatch && req.method === "POST") {
      const blueprintRunId = decodeURIComponent(taskActionMatch[1]!);
      const actionTask = await deps.stateStore.getBlueprintRun(blueprintRunId);
      if (!actionTask) {
        return jsonResponse({ error: `Task '${blueprintRunId}' not found.` }, 404);
      }
      const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(actionTask), "manageRuns");
      if (!decision.ok) return authFailure(decision);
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
          const task = await deps.orchestrator.stopBlueprintRun(blueprintRunId);
          eventBus.publish({
            type: "blueprint_run_updated",
            blueprintRunId,
            ...(task.factoryId ? { factoryId: task.factoryId } : {}),
            payload: task,
          });
          return legacyBlueprintRunResponse({ task }, 202);
        }
        const task = await deps.orchestrator.retryBlueprintRun(blueprintRunId, { budget });
        eventBus.publish({
          type: "blueprint_run_updated",
          blueprintRunId,
          ...(task.factoryId ? { factoryId: task.factoryId } : {}),
          payload: task,
        });
        if (url.searchParams.get("sync") === "true") {
          return legacyBlueprintRunResponse(await executeTaskAndBroadcast(blueprintRunId));
        }
        executeTaskInBackground(blueprintRunId);
        return legacyBlueprintRunResponse({ task }, 202);
      } catch (err) {
        if (!(err instanceof TaskConflictError)) throw err;
        return legacyBlueprintRunResponse({ error: err.message, code: err.code }, 409);
      }
    }

    if (pathname === "/api/gates" && req.method === "GET") {
      const includeAll = url.searchParams.get("all") === "true";
      const statusParam = url.searchParams.get("status");
      let statuses: Set<GateRecord["status"]> | undefined;
      if (statusParam !== null && statusParam.trim() !== "") {
        const parsed = statusParam.split(",").map((s) => s.trim()).filter(Boolean);
        if (parsed.length > 0 && !parsed.includes("all")) {
          const set = new Set<GateRecord["status"]>();
          for (const s of parsed) {
            if (s !== "open" && s !== "answered" && s !== "expired") {
              return jsonResponse(
                { error: `Invalid gate status '${s}'. Expected open, answered, expired, or all.` },
                400,
              );
            }
            set.add(s);
          }
          statuses = set;
        }
      } else if (!includeAll) {
        statuses = new Set(["open"]);
      }
      const needAllGates = includeAll || !statuses || [...statuses].some((s) => s !== "open");
      const tasks = await deps.stateStore.listBlueprintRuns(100);
      const taskMap = new Map(tasks.map((t) => [t.id, t]));

      let gates: GateRecord[];
      if (needAllGates) {
        const nested = await Promise.all(
          tasks.map((t) => deps.stateStore.listGatesForBlueprintRun(t.id)),
        );
        gates = nested.flat();
      } else {
        gates = await deps.stateStore.listOpenGates();
      }
      if (statuses) {
        gates = gates.filter((gate) => statuses.has(gate.status));
      }
      gates.sort((a, b) => {
        const byTime = b.createdAt.localeCompare(a.createdAt);
        return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
      });

      const factoryIdParam =
        url.searchParams.get("factoryId") ?? url.searchParams.get("workspaceId") ?? undefined;
      const taskIdParam =
        url.searchParams.get("taskId") ?? url.searchParams.get("blueprintRunId") ?? undefined;
      const runIdParam = url.searchParams.get("runId") ?? undefined;
      const scoped = authConfig.enabled && principal !== null;
      if (scoped && factoryIdParam) {
        const decision = requireFactoryAccess(factoryIdParam, "read");
        if (!decision.ok) return authFailure(decision);
      }

      let boardTask: TaskRecord | null = null;
      if (taskIdParam) {
        if (factoryIdParam) {
          boardTask = await deps.stateStore.getTask(factoryIdParam, taskIdParam);
        } else {
          const factories = await deps.stateStore.listFactories({ limit: 200 });
          for (const factory of factories) {
            const found = await deps.stateStore.getTask(factory.id, taskIdParam);
            if (found) {
              boardTask = found;
              break;
            }
          }
        }
        if (scoped && boardTask) {
          const decision = requireFactoryAccess(boardTask.factoryId, "read");
          if (!decision.ok) return authFailure(decision);
        } else if (scoped && !boardTask) {
          const blueprintRun = await deps.stateStore.getBlueprintRun(taskIdParam);
          if (blueprintRun) {
            const decision = requireFactoryAccess(
              await resolveBlueprintRunFactoryId(blueprintRun),
              "read",
            );
            if (!decision.ok) return authFailure(decision);
          }
        }
      }
      if (scoped && runIdParam) {
        const target = await resolveRunTarget(runIdParam);
        if (target) {
          const decision = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }
      if (taskIdParam) {
        const taskRef = taskIdParam;
        const linked = boardTask;
        gates = gates.filter(
          (gate) =>
            gate.blueprintRunId === taskRef ||
            gate.runId === taskRef ||
            Boolean(linked && (linked.linkedRunIds.includes(gate.blueprintRunId) || linked.linkedRunIds.includes(gate.runId))),
        );
      }
      if (runIdParam) {
        gates = gates.filter((gate) => gate.runId === runIdParam || gate.blueprintRunId === runIdParam);
      }
      if (factoryIdParam || scoped) {
        const filtered: GateRecord[] = [];
        for (const gate of gates) {
          const gateFactoryId = await resolveGateFactoryId(gate);
          if (factoryIdParam) {
            if (gateFactoryId === factoryIdParam) filtered.push(gate);
          } else if (isFactoryInScope(principal, gateFactoryId)) {
            filtered.push(gate);
          }
        }
        gates = filtered;
      }

      const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
      if (!cursorCheck.ok) return jsonResponse({ error: cursorCheck.error }, 400);
      if (cursorCheck.cursor) {
        const cursor = cursorCheck.cursor;
        const cursorTime = cursor.createdAt ?? cursor.updatedAt ?? "";
        gates = gates.filter((gate) => {
          const cmp = gate.createdAt.localeCompare(cursorTime);
          return cmp < 0 || (cmp === 0 && gate.id < cursor.id);
        });
      }
      const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
      const page = gates.slice(0, limit);
      const lastGate = page.at(-1);
      const nextCursor =
        gates.length > limit && lastGate
          ? encodePageCursor({ id: lastGate.id, createdAt: lastGate.createdAt })
          : undefined;

      const enriched = await Promise.all(
        page.map(async (gate) => {
          const task = taskMap.get(gate.blueprintRunId) ?? (await deps.stateStore.getBlueprintRun(gate.blueprintRunId));
          const runs = await deps.stateStore.listRunsForBlueprintRun(gate.blueprintRunId);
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

      return jsonResponse({ gates: enriched, ...(nextCursor ? { nextCursor } : {}) });
    }

    const gateRespondMatch = pathname.match(/^\/api\/gates\/([^/]+)\/respond$/);
    if (gateRespondMatch && req.method === "POST") {
      const gateId = decodeURIComponent(gateRespondMatch[1]!);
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

      const existingGate = await deps.stateStore.getGate(gateId);
      if (!existingGate) {
        return jsonResponse({ error: `Gate '${gateId}' not found.` }, 404);
      }
      const decision = requireFactoryAccess(await resolveGateFactoryId(existingGate), "answerGate");
      if (!decision.ok) return authFailure(decision);

      try {
        const answeredGate = await deps.orchestrator.respondToGate(gateId, {
          answer,
          ...(body.note?.trim() ? { note: body.note.trim() } : {}),
          answeredBy: getAuthor(body.answeredBy) ?? "web-reviewer",
        });

        const parentTask = await deps.stateStore.getBlueprintRun(answeredGate.blueprintRunId);
        await audit({
          action: "gate.answered",
          targetType: "gate",
          targetId: gateId,
          factoryId: await resolveGateFactoryId(answeredGate),
          metadata: {
            blueprintRunId: answeredGate.blueprintRunId,
            runId: answeredGate.runId,
            stageName: answeredGate.stageName,
            gateName: answeredGate.gateName,
            answer: answeredGate.responseAnswer,
            hasNote: Boolean(answeredGate.responseNote),
            answeredBy: answeredGate.answeredBy,
          },
        });
        eventBus.publish({
          type: "gate_answered",
          blueprintRunId: answeredGate.blueprintRunId,
          ...(parentTask?.factoryId ? { factoryId: parentTask.factoryId } : {}),
          payload: answeredGate,
        });

        if (url.searchParams.get("sync") === "false") {
          executeTaskInBackground(answeredGate.blueprintRunId);
          return jsonResponse({ gate: answeredGate }, 202);
        }
        const outcome = await executeTaskAndBroadcast(answeredGate.blueprintRunId);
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
      const blueprintRunId =
        url.searchParams.get("blueprintRunId") ?? url.searchParams.get("taskId") ?? undefined;
      const factoryId =
        url.searchParams.get("factoryId") ?? url.searchParams.get("workspaceId") ?? undefined;
      const scoped = authConfig.enabled && principal !== null;
      if (scoped && factoryId) {
        const decision = requireFactoryAccess(factoryId, "read");
        if (!decision.ok) return authFailure(decision);
      }
      if (scoped && runId) {
        const target = await resolveRunTarget(runId);
        if (target) {
          const decision = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }
      if (scoped && blueprintRunId) {
        const task = await deps.stateStore.getBlueprintRun(blueprintRunId);
        if (task) {
          const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }
      const questions = await deps.stateStore.listUserQuestions({
        ...(runId ? { runId } : {}),
        ...(blueprintRunId ? { blueprintRunId } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(statusParam === "all" ? {} : { status }),
      });
      if (!scoped) return jsonResponse({ questions });
      const visible: UserQuestionRecord[] = [];
      for (const question of questions) {
        if (question.userId && question.userId !== principal?.userId) continue;
        if (isFactoryInScope(principal, await resolveQuestionFactoryId(question))) {
          visible.push(question);
        }
      }
      return jsonResponse({ questions: visible });
    }

    const questionAnswerMatch = pathname.match(/^\/api\/questions\/([^/]+)\/answer$/);
    if (questionAnswerMatch && req.method === "POST") {
      const questionId = decodeURIComponent(questionAnswerMatch[1]!);
      const existing = await deps.stateStore.getUserQuestion(questionId);
      if (!existing) {
        return jsonResponse({ error: `Question '${questionId}' not found.` }, 404);
      }
      if (existing.userId && authConfig.enabled && existing.userId !== principal?.userId) {
        return jsonResponse(
          { error: "This question belongs to another user's private Factory Manager context." },
          403,
        );
      }
      const decision = requireFactoryAccess(await resolveQuestionFactoryId(existing), "manageRuns");
      if (!decision.ok) return authFailure(decision);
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
        ...(updated.blueprintRunId ? { blueprintRunId: updated.blueprintRunId } : {}),
        ...(updated.runId ? { runId: updated.runId } : {}),
        ...(updated.factoryId ? { factoryId: updated.factoryId } : {}),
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
      const deniedScoped = denyScopedServerAction("trigger server-factory automations");
      if (deniedScoped) return deniedScoped;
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
      const taskIdParam =
        url.searchParams.get("blueprintRunId") ?? url.searchParams.get("taskId");
      const scoped = authConfig.enabled && principal !== null;
      let tasks: BlueprintRunRecord[];
      if (taskIdParam) {
        const task = await deps.stateStore.getBlueprintRun(taskIdParam);
        if (!task) {
          tasks = [];
        } else {
          if (scoped) {
            const decision = requireFactoryAccess(await resolveBlueprintRunFactoryId(task), "read");
            if (!decision.ok) return authFailure(decision);
          }
          tasks = [task];
        }
      } else if (scoped) {
        const allTasks = await deps.stateStore.listBlueprintRuns(500);
        const cache = new Map<string, string | undefined>();
        tasks = [];
        for (const task of allTasks) {
          if (isFactoryInScope(principal, await resolveBlueprintRunFactoryId(task, cache))) {
            tasks.push(task);
          }
        }
      } else {
        tasks = await deps.stateStore.listBlueprintRuns(100);
      }

      const rows: Array<{ score: ScoreRecord; taskPrompt: string }> = [];
      const missingRows: Array<{ missing: MissingScoreRecord; taskPrompt: string }> = [];
      for (const task of tasks) {
        const scores = await deps.stateStore.listScoresForBlueprintRun(task.id);
        for (const score of scores) {
          rows.push({ score, taskPrompt: task.prompt });
        }
        for (const missing of await deps.stateStore.listMissingScores({ blueprintRunId: task.id })) {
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

    // === Outbound notification delivery replay (/api/v1/notifications/deliveries/:id/replay) ===
    const notificationReplayMatch = pathname.match(
      /^\/api\/v1\/notifications\/deliveries\/([^/]+)\/replay$/,
    );
    if (notificationReplayMatch) {
      if (!notificationsEnabled) return notificationFactoryNotConfigured();
      if (req.method !== "POST") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      const deliveryId = decodeURIComponent(notificationReplayMatch[1]!);
      const existing = await deps.stateStore.getNotificationDelivery(deliveryId);
      if (!existing) {
        return jsonResponse({ error: `Notification delivery '${deliveryId}' not found.` }, 404);
      }
      const decision = requireFactoryAccess(existing.factoryId, "manageNotifications");
      if (!decision.ok) return authFailure(decision);
      const replayed = await deps.stateStore.replayNotificationDelivery(
        deliveryId,
        new Date().toISOString(),
      );
      if (!replayed) {
        return jsonResponse(
          {
            error: "Only failed or dead deliveries can be replayed.",
            code: "DELIVERY_NOT_REPLAYABLE",
          },
          409,
        );
      }
      await audit({
        action: "notification.delivery_replayed",
        targetType: "notification_delivery",
        targetId: deliveryId,
        factoryId: existing.factoryId,
        metadata: {
          subscriptionId: existing.subscriptionId,
          eventType: existing.eventType,
          status: replayed.status,
        },
      });
      return jsonResponse({
        delivery: publicNotificationDelivery(replayed),
        id: replayed.id,
        status: replayed.status,
      });
    }

    // === Durable security audit log (read-only, role-scoped) ===
    const parseAuditFilters = (
      base: AuditEventListFilter,
    ):
      | { ok: true; filter: AuditEventListFilter; limit: number }
      | { ok: false; response: Response } => {
      const filter: AuditEventListFilter = { ...base };
      const action = url.searchParams.get("action")?.trim();
      if (action) filter.action = action;
      const actor = url.searchParams.get("actor")?.trim();
      if (actor) filter.actor = actor;
      const actorUserId = url.searchParams.get("actorUserId")?.trim();
      if (actorUserId) filter.actorUserId = actorUserId;
      const targetType = url.searchParams.get("targetType")?.trim();
      if (targetType) filter.targetType = targetType;
      const targetId = url.searchParams.get("targetId")?.trim();
      if (targetId) filter.targetId = targetId;
      const factoryId = url.searchParams.get("factoryId")?.trim();
      if (factoryId) {
        if (base.factoryId && factoryId !== base.factoryId) {
          return {
            ok: false,
            response: jsonResponse(
              { error: "Query parameter 'factoryId' must match the Factory in the path.", code: "FORBIDDEN_SCOPE" },
              403,
            ),
          };
        }
        if (base.excludeFactoryScoped) {
          return {
            ok: false,
            response: jsonResponse(
              { error: "Factory-scoped audit events are not available on this endpoint.", code: "FORBIDDEN_SCOPE" },
              403,
            ),
          };
        }
        filter.factoryId = factoryId;
      }
      const organizationId = url.searchParams.get("organizationId")?.trim();
      if (organizationId) {
        if (base.organizationId && organizationId !== base.organizationId) {
          return {
            ok: false,
            response: jsonResponse(
              { error: "Query parameter 'organizationId' must match the organization in the path.", code: "FORBIDDEN_SCOPE" },
              403,
            ),
          };
        }
        filter.organizationId = organizationId;
      }
      const teamId = url.searchParams.get("teamId")?.trim();
      if (teamId) filter.teamId = teamId;
      for (const [name, key] of [["since", "since"], ["until", "until"]] as const) {
        const raw = url.searchParams.get(name)?.trim();
        if (!raw) continue;
        const parsed = Date.parse(raw);
        if (!Number.isFinite(parsed)) {
          return {
            ok: false,
            response: jsonResponse(
              { error: `Query parameter '${name}' must be an ISO-8601 timestamp.` },
              400,
            ),
          };
        }
        filter[key] = new Date(parsed).toISOString();
      }
      const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
      if (!cursorCheck.ok) {
        return { ok: false, response: jsonResponse({ error: cursorCheck.error }, 400) };
      }
      if (cursorCheck.cursor) {
        if (!cursorCheck.cursor.createdAt) {
          return {
            ok: false,
            response: jsonResponse(
              { error: "Query parameter 'cursor' is not a valid audit pagination cursor." },
              400,
            ),
          };
        }
        filter.cursor = { id: cursorCheck.cursor.id, timestamp: cursorCheck.cursor.createdAt };
      }
      return { ok: true, filter, limit: clampQueryLimit(url.searchParams.get("limit"), 50, 200) };
    };
    const auditListResponse = async (base: AuditEventListFilter) => {
      const parsed = parseAuditFilters(base);
      if (!parsed.ok) return parsed.response;
      const rows = await deps.stateStore.listAuditEvents({
        ...parsed.filter,
        limit: parsed.limit + 1,
      });
      const { page, nextCursor } = splitPage(rows, parsed.limit, (event) => ({
        id: event.id,
        createdAt: event.timestamp,
      }));
      return jsonResponse({
        events: page.map(sanitizeAuditEvent),
        ...(nextCursor ? { nextCursor } : {}),
      });
    };

    if (
      (pathname === "/api/v1/admin/audit" || pathname === "/api/v1/audit") &&
      req.method === "GET"
    ) {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) {
        return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
      }
      return auditListResponse({ excludeFactoryScoped: true });
    }

    const orgAuditMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/audit$/);
    if (orgAuditMatch) {
      if (req.method !== "GET") {
        return jsonResponse({ error: `Method ${req.method} not allowed.` }, 405);
      }
      if (!tenancy) return tenancyUnavailable();
      const orgId = decodeURIComponent(orgAuditMatch[1]!);
      const org = await tenancy.getOrganization(orgId);
      if (!org) return jsonResponse({ error: `Organization '${orgId}' not found.` }, 404);
      if (authConfig.enabled) {
        const orgRole = orgRoleOf(orgId);
        if (!isInstanceAdmin && orgRole !== "owner" && orgRole !== "admin") {
          return jsonResponse(
            { error: "Forbidden: organization owner or admin access is required.", code: "FORBIDDEN_ROLE" },
            403,
          );
        }
      }
      return auditListResponse({
        organizationId: orgId,
        excludeFactoryScoped: true,
      });
    }

    // === Factory API (/api/v1/factories; legacy /api/v1/workspaces aliases) ===
    const legacyWorkspaceRoute =
      pathname === "/api/v1/workspaces" || pathname.startsWith("/api/v1/workspaces/");
    const factoryApiPath = legacyWorkspaceRoute
      ? pathname.replace(/^\/api\/v1\/workspaces/, "/api/v1/factories")
      : pathname;
    if (
      pathname === "/api/v1/factories" ||
      pathname.startsWith("/api/v1/factories/") ||
      legacyWorkspaceRoute
    ) {
      const entityLabel = legacyWorkspaceRoute ? "Workspace" : "Factory";
      const taskEntityLabel = legacyWorkspaceRoute ? "Project task" : "Task";
      const factoryConflictCode = legacyWorkspaceRoute
        ? "WORKSPACE_VERSION_CONFLICT"
        : "FACTORY_VERSION_CONFLICT";
      const conflictCodeFor = (code: string): string => {
        if (!legacyWorkspaceRoute) return code;
        if (code === "TASK_VERSION_CONFLICT") return "PROJECT_TASK_VERSION_CONFLICT";
        if (code === "LIBRARY_DOCUMENT_VERSION_CONFLICT") return "PROJECT_DOCUMENT_VERSION_CONFLICT";
        if (code === "FACTORY_VERSION_CONFLICT") return "WORKSPACE_VERSION_CONFLICT";
        return code;
      };
      const sendFactory = (
        body: unknown,
        status = 200,
        headers?: Record<string, string>,
      ) =>
        jsonResponse(
          legacyWorkspaceRoute ? toLegacyWorkspaceBody(body) : body,
          status,
          legacyWorkspaceRoute
            ? {
                Deprecation: "true",
                Link: `<${factoryApiPath}>; rel="successor-version"`,
                ...headers,
              }
            : headers,
        );
      const denyFactoryAccess = (
        factoryId: string | null | undefined,
        capability: FactoryCapability,
      ): Response | null => {
        const decision = authorizeFactory(req, principal, authConfig.enabled, factoryId, capability);
        return decision.ok
          ? null
          : sendFactory({ error: decision.error, code: decision.code }, decision.status);
      };
      if (!coordinatorEnabled) {
        return sendFactory({ error: "Factory Manager is disabled on this server." }, 404);
      }

      // === Factory Schedules (cron jobs that start Agent or Blueprint Runs) ===
      const schedulesCollectionMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/schedules$/,
      );
      if (schedulesCollectionMatch) {
        const factoryId = decodeURIComponent(schedulesCollectionMatch[1]!);
        if (req.method === "GET") {
          const readAccess = denyFactoryAccess(factoryId, "read");
          if (readAccess) return readAccess;
          const factory = await deps.stateStore.getFactory(factoryId);
          if (!factory) {
            return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
          }
          const schedules = await deps.stateStore.listFactorySchedules(factoryId);
          return sendFactory({ schedules: schedules.map((s) => serializeFactorySchedule(s)) });
        }
        if (req.method === "POST") {
          const writeAccess = denyFactoryAccess(factoryId, "manageRuns");
          if (writeAccess) return writeAccess;
          const factory = await deps.stateStore.getFactory(factoryId);
          if (!factory) {
            return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
          }
          let body: Record<string, unknown>;
          try {
            const parsed = await req.json();
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return sendFactory({ error: "Request body must be a JSON object." }, 400);
            }
            body = parsed as Record<string, unknown>;
          } catch {
            return sendFactory({ error: "Invalid JSON body." }, 400);
          }
          if (typeof body.name !== "string" || !body.name.trim()) {
            return sendFactory({ error: "Field 'name' is required." }, 400);
          }
          const rawName = body.name.trim().slice(0, 120);
          if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
            return sendFactory({ error: "Field 'description' must be a string." }, 400);
          }
          const rawDescription =
            typeof body.description === "string" && body.description.trim()
              ? body.description.trim().slice(0, 1000)
              : undefined;
          const cronResult = validateScheduleCron(body.cron);
          if (!cronResult.ok) return sendFactory({ error: cronResult.error }, 400);
          const kindRaw = body.kind === undefined || body.kind === null ? "agent" : body.kind;
          if (kindRaw !== "agent" && kindRaw !== "blueprint") {
            return sendFactory({ error: "Field 'kind' must be 'agent' or 'blueprint'." }, 400);
          }
          const kind = kindRaw as FactoryScheduleKind;
          if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
            return sendFactory({ error: "Field 'enabled' must be a boolean." }, 400);
          }
          if (
            body.launch !== undefined &&
            body.launch !== null &&
            (typeof body.launch !== "object" || Array.isArray(body.launch))
          ) {
            return sendFactory({ error: "Field 'launch' must be an object." }, 400);
          }
          const rawLaunch = mergeScheduleLaunchInput(undefined, body);
          let launch: FactoryScheduleLaunch;
          try {
            launch = await validateScheduleLaunch(factoryId, kind, rawLaunch);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return sendFactory({ error: message }, message.includes("not configured") ? 501 : 400);
          }
          const name = await redactWorkspaceText(rawName);
          const description = rawDescription
            ? await redactWorkspaceText(rawDescription)
            : undefined;
          const id = `sched_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
          const now = new Date().toISOString();
          const created = await deps.stateStore.createFactorySchedule({
            id,
            factoryId,
            name,
            ...(description ? { description } : {}),
            cron: cronResult.cron,
            enabled: body.enabled === undefined ? true : (body.enabled as boolean),
            kind,
            launch,
            ...(getAuthor(undefined) ? { createdBy: getAuthor(undefined) } : {}),
            createdAt: now,
            updatedAt: now,
          });
          publishScheduleUpdated(created, "created");
          await audit({
            action: "schedule.created",
            targetType: "factory_schedule",
            targetId: created.id,
            factoryId,
            metadata: {
              name: created.name,
              cron: created.cron,
              kind: created.kind,
              enabled: created.enabled,
            },
          });
          return sendFactory({ schedule: serializeFactorySchedule(created) }, 201);
        }
        return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
      }

      const scheduleRunMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/schedules\/([^/]+)\/run$/,
      );
      if (scheduleRunMatch) {
        if (req.method !== "POST") {
          return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
        }
        const factoryId = decodeURIComponent(scheduleRunMatch[1]!);
        const scheduleId = decodeURIComponent(scheduleRunMatch[2]!);
        const writeAccess = denyFactoryAccess(factoryId, "manageRuns");
        if (writeAccess) return writeAccess;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getFactorySchedule(scheduleId);
        if (!existing || existing.factoryId !== factoryId) {
          return sendFactory({ error: `Schedule '${scheduleId}' not found.` }, 404);
        }
        try {
          const started = await executeFactorySchedule(existing, { manual: true });
          const latest = (await deps.stateStore.getFactorySchedule(scheduleId)) ?? existing;
          await audit({
            action: "schedule.triggered",
            targetType: "factory_schedule",
            targetId: existing.id,
            factoryId,
            metadata: { name: existing.name, kind: existing.kind, runId: started.run.id },
          });
          return sendFactory(
            {
              run: withRunKind(started),
              kind: started.kind,
              schedule: serializeFactorySchedule(latest),
            },
            202,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return sendFactory({ error: message }, message.includes("not configured") ? 501 : 400);
        }
      }

      const scheduleSingleMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/schedules\/([^/]+)$/,
      );
      if (scheduleSingleMatch) {
        const factoryId = decodeURIComponent(scheduleSingleMatch[1]!);
        const scheduleId = decodeURIComponent(scheduleSingleMatch[2]!);
        const access =
          req.method === "GET"
            ? denyFactoryAccess(factoryId, "read")
            : denyFactoryAccess(factoryId, "manageRuns");
        if (access) return access;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getFactorySchedule(scheduleId);
        if (!existing || existing.factoryId !== factoryId) {
          return sendFactory({ error: `Schedule '${scheduleId}' not found.` }, 404);
        }
        if (req.method === "GET") {
          return sendFactory({ schedule: serializeFactorySchedule(existing) });
        }
        if (req.method === "PATCH") {
          let body: Record<string, unknown>;
          try {
            const parsed = await req.json();
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return sendFactory({ error: "Request body must be a JSON object." }, 400);
            }
            body = parsed as Record<string, unknown>;
          } catch {
            return sendFactory({ error: "Invalid JSON body." }, 400);
          }
          const patch: FactorySchedulePatch = {};
          if (body.name !== undefined) {
            if (typeof body.name !== "string" || !body.name.trim()) {
              return sendFactory({ error: "Field 'name' must be a non-empty string." }, 400);
            }
            patch.name = await redactWorkspaceText(body.name.trim().slice(0, 120));
          }
          if (body.description !== undefined) {
            if (body.description !== null && typeof body.description !== "string") {
              return sendFactory({ error: "Field 'description' must be a string or null." }, 400);
            }
            patch.description =
              typeof body.description === "string" && body.description.trim()
                ? await redactWorkspaceText(body.description.trim().slice(0, 1000))
                : null;
          }
          if (body.cron !== undefined) {
            const cronResult = validateScheduleCron(body.cron);
            if (!cronResult.ok) return sendFactory({ error: cronResult.error }, 400);
            patch.cron = cronResult.cron;
          }
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== "boolean") {
              return sendFactory({ error: "Field 'enabled' must be a boolean." }, 400);
            }
            patch.enabled = body.enabled;
          }
          let nextKind = existing.kind;
          if (body.kind !== undefined) {
            if (body.kind !== "agent" && body.kind !== "blueprint") {
              return sendFactory({ error: "Field 'kind' must be 'agent' or 'blueprint'." }, 400);
            }
            nextKind = body.kind as FactoryScheduleKind;
            patch.kind = nextKind;
          }
          if (
            body.launch !== undefined &&
            body.launch !== null &&
            (typeof body.launch !== "object" || Array.isArray(body.launch))
          ) {
            return sendFactory({ error: "Field 'launch' must be an object." }, 400);
          }
          const launchInputPresent =
            SCHEDULE_LAUNCH_KEYS.some((key) => key in body) ||
            (body.launch !== undefined && body.launch !== null);
          if (launchInputPresent || nextKind !== existing.kind) {
            const mergedLaunch = mergeScheduleLaunchInput(existing.launch, body);
            try {
              patch.launch = await validateScheduleLaunch(factoryId, nextKind, mergedLaunch);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              return sendFactory({ error: message }, message.includes("not configured") ? 501 : 400);
            }
          }
          patch.updatedAt = new Date().toISOString();
          const updated = await deps.stateStore.updateFactorySchedule(scheduleId, patch);
          if (!updated) return sendFactory({ error: `Schedule '${scheduleId}' not found.` }, 404);
          publishScheduleUpdated(updated, "updated");
          await audit({
            action: "schedule.updated",
            targetType: "factory_schedule",
            targetId: updated.id,
            factoryId,
            metadata: {
              name: updated.name,
              cron: updated.cron,
              kind: updated.kind,
              enabled: updated.enabled,
              changedFields: Object.keys(patch).filter((key) => key !== "updatedAt"),
            },
          });
          return sendFactory({ schedule: serializeFactorySchedule(updated) });
        }
        if (req.method === "DELETE") {
          await deps.stateStore.deleteFactorySchedule(scheduleId);
          publishScheduleUpdated(existing, "deleted");
          await audit({
            action: "schedule.deleted",
            targetType: "factory_schedule",
            targetId: scheduleId,
            factoryId,
            metadata: { name: existing.name, cron: existing.cron, kind: existing.kind },
          });
          return sendFactory({ ok: true, deleted: true, id: scheduleId });
        }
        return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
      }

      const factoryAuditMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/audit$/);
      if (factoryAuditMatch) {
        if (req.method !== "GET") {
          return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
        }
        const factoryId = decodeURIComponent(factoryAuditMatch[1]!);
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (authConfig.enabled) {
          const role = factoryMemberRole(factoryId);
          if (!role) {
            return sendFactory(
              { error: "Forbidden: Factory membership is required.", code: "FORBIDDEN_SCOPE" },
              403,
            );
          }
          if (role !== "owner" && role !== "approver") {
            return sendFactory(
              {
                error: "Forbidden: Factory owner or approver access is required to read audit events.",
                code: "FORBIDDEN_ROLE",
              },
              403,
            );
          }
        }
        return auditListResponse({ factoryId });
      }

      // === Outbound webhook notifications (`/api/v1/factories/:id/notifications`) ===
      const notificationsCollectionMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/notifications$/,
      );
      if (notificationsCollectionMatch) {
        if (!notificationsEnabled) return notificationFactoryNotConfigured();
        const factoryId = decodeURIComponent(notificationsCollectionMatch[1]!);
        if (req.method === "GET") {
          const readAccess = denyFactoryAccess(factoryId, "read");
          if (readAccess) return readAccess;
          const factory = await deps.stateStore.getFactory(factoryId);
          if (!factory) {
            return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
          }
          const stored = await deps.stateStore.listNotificationSubscriptions(factoryId);
          const subscriptions = await Promise.all(
            stored.map(async (subscription) => {
              const deliveries = await deps.stateStore.listNotificationDeliveries(subscription.id, 100);
              const summary = { total: deliveries.length, pending: 0, delivered: 0, failed: 0, dead: 0 };
              for (const delivery of deliveries) {
                if (delivery.status === "delivered") summary.delivered += 1;
                else if (delivery.status === "failed") summary.failed += 1;
                else if (delivery.status === "dead") summary.dead += 1;
                else summary.pending += 1;
              }
              return publicNotificationSubscription(subscription, summary, deliveries[0] ?? null);
            }),
          );
          return sendFactory({ subscriptions, notifications: subscriptions });
        }
        if (req.method === "POST") {
          const writeAccess = denyFactoryAccess(factoryId, "manageNotifications");
          if (writeAccess) return writeAccess;
          const factory = await deps.stateStore.getFactory(factoryId);
          if (!factory) {
            return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
          }
          let body: Record<string, unknown>;
          try {
            body = await readNotificationJson(req);
          } catch (err) {
            return notificationErrorResponse(err);
          }
          const kind = parseNotificationKind(body.kind);
          if (!kind) {
            return sendFactory(
              { error: "Field 'kind' must be 't3code', 'teams', or 'generic'.", code: "INVALID_NOTIFICATION_KIND" },
              400,
            );
          }
          let format: NotificationFormat;
          if (body.format === undefined || body.format === null || body.format === "") {
            format = defaultFormatForKind(kind);
          } else if (typeof body.format === "string" && isKnownNotificationFormat(body.format)) {
            format = body.format;
          } else {
            return sendFactory(
              { error: "Field 'format' must be 't3code', 'teams', or 'generic'.", code: "INVALID_NOTIFICATION_FORMAT" },
              400,
            );
          }
          if (typeof body.name !== "string" || !body.name.trim()) {
            return sendFactory({ error: "Field 'name' is required.", code: "INVALID_NOTIFICATION_NAME" }, 400);
          }
          const name = body.name.trim().slice(0, 120);
          if (typeof body.url !== "string" || !body.url.trim()) {
            return sendFactory({ error: "Field 'url' is required.", code: "INVALID_NOTIFICATION_URL" }, 400);
          }
          let url: URL;
          try {
            url = await validateNotificationUrl(body.url, {
              allowPrivateTargets: deps.notifications?.allowPrivateTargets === true,
              ...(deps.notificationResolveHost ? { resolveHost: deps.notificationResolveHost } : {}),
            });
          } catch (err) {
            return notificationErrorResponse(err);
          }
          const eventsResult = parseNotificationEvents(body.events, kind);
          if (!eventsResult.ok) {
            return sendFactory({ error: eventsResult.error, code: "INVALID_NOTIFICATION_EVENTS" }, 400);
          }
          if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
            return sendFactory({ error: "Field 'enabled' must be a boolean." }, 400);
          }
          const enabled = body.enabled === undefined ? true : body.enabled;
          const id = `nsub_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
          let secretPlain: string | undefined;
          let secretCiphertext: string | null = null;
          let secretLast4: string | null = null;
          if (format !== "teams" && kind !== "teams") {
            if (body.secret !== undefined && body.secret !== null && body.secret !== "") {
              if (typeof body.secret !== "string") {
                return sendFactory({ error: "Field 'secret' must be a string." }, 400);
              }
              secretPlain = body.secret;
            } else {
              secretPlain = generateNotificationSecret();
            }
            try {
              validateNotificationSecret(secretPlain);
              secretCiphertext = notificationSecretStore.encryptSecret(id, secretPlain);
            } catch (err) {
              return notificationErrorResponse(err);
            }
            secretLast4 = notificationSecretLast4(secretPlain);
          }
          const now = new Date().toISOString();
          const created = await deps.stateStore.createNotificationSubscription({
            id,
            factoryId,
            kind,
            name,
            url: url.toString(),
            secretCiphertext,
            secretLast4,
            events: eventsResult.events,
            format,
            enabled,
            ...(getAuthor(undefined) ? { createdBy: getAuthor(undefined) } : {}),
            createdAt: now,
            updatedAt: now,
          });
          logNotificationAudit("created", {
            factoryId,
            subscriptionId: created.id,
            ...(getAuthor(undefined) ? { actor: getAuthor(undefined) } : {}),
            kind: created.kind,
            url: created.url,
          });
          await audit({
            action: "notification.subscription_created",
            targetType: "notification_subscription",
            targetId: created.id,
            factoryId,
            metadata: {
              kind: created.kind,
              name: created.name,
              format: created.format,
              events: created.events,
              enabled: created.enabled,
              hasSecret: Boolean(created.secretCiphertext),
            },
          });
          return sendFactory(
            {
              subscription: publicNotificationSubscription(created),
              ...(secretPlain ? { secret: secretPlain } : {}),
            },
            201,
          );
        }
        return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
      }

      const notificationsTestMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/notifications\/([^/]+)\/test$/,
      );
      if (notificationsTestMatch) {
        if (!notificationsEnabled) return notificationFactoryNotConfigured();
        if (req.method !== "POST") {
          return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
        }
        const factoryId = decodeURIComponent(notificationsTestMatch[1]!);
        const subscriptionId = decodeURIComponent(notificationsTestMatch[2]!);
        const writeAccess = denyFactoryAccess(factoryId, "manageNotifications");
        if (writeAccess) return writeAccess;
        const subscription = await deps.stateStore.getNotificationSubscription(subscriptionId);
        if (!subscription || subscription.factoryId !== factoryId) {
          return sendFactory({ error: `Notification subscription '${subscriptionId}' not found.` }, 404);
        }
        try {
          const delivery = await notificationDispatcher.sendTest(subscription.id);
          await audit({
            action: "notification.test_sent",
            targetType: "notification_subscription",
            targetId: subscription.id,
            factoryId,
            metadata: { deliveryId: delivery.id, status: delivery.status },
          });
          return sendFactory({
            delivery: publicNotificationDelivery(delivery),
            id: delivery.id,
            status: delivery.status,
          });
        } catch (err) {
          return notificationErrorResponse(err);
        }
      }

      const notificationsDeliveriesMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/notifications\/([^/]+)\/deliveries$/,
      );
      if (notificationsDeliveriesMatch) {
        if (!notificationsEnabled) return notificationFactoryNotConfigured();
        if (req.method !== "GET") {
          return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
        }
        const factoryId = decodeURIComponent(notificationsDeliveriesMatch[1]!);
        const subscriptionId = decodeURIComponent(notificationsDeliveriesMatch[2]!);
        const readAccess = denyFactoryAccess(factoryId, "read");
        if (readAccess) return readAccess;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const subscription = await deps.stateStore.getNotificationSubscription(subscriptionId);
        if (!subscription || subscription.factoryId !== factoryId) {
          return sendFactory({ error: `Notification subscription '${subscriptionId}' not found.` }, 404);
        }
        const limit = clampQueryLimit(url.searchParams.get("limit"), 20, 100);
        const deliveries = await deps.stateStore.listNotificationDeliveries(subscriptionId, limit);
        return sendFactory({
          subscriptionId,
          deliveries: deliveries.map(publicNotificationDelivery),
        });
      }

      const notificationSingleMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/notifications\/([^/]+)$/,
      );
      if (notificationSingleMatch) {
        if (!notificationsEnabled) return notificationFactoryNotConfigured();
        const factoryId = decodeURIComponent(notificationSingleMatch[1]!);
        const subscriptionId = decodeURIComponent(notificationSingleMatch[2]!);
        const writeAccess = denyFactoryAccess(factoryId, "manageNotifications");
        if (writeAccess) return writeAccess;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getNotificationSubscription(subscriptionId);
        if (!existing || existing.factoryId !== factoryId) {
          return sendFactory({ error: `Notification subscription '${subscriptionId}' not found.` }, 404);
        }
        if (req.method === "PATCH") {
          let body: Record<string, unknown>;
          try {
            body = await readNotificationJson(req);
          } catch (err) {
            return notificationErrorResponse(err);
          }
          const patch: {
            name?: string;
            url?: string;
            events?: string[];
            enabled?: boolean;
            secretCiphertext?: string | null;
            secretLast4?: string | null;
            updatedAt: string;
          } = { updatedAt: new Date().toISOString() };
          let returnedSecret: string | undefined;
          if (body.name !== undefined) {
            if (typeof body.name !== "string" || !body.name.trim()) {
              return sendFactory({ error: "Field 'name' must be a non-empty string." }, 400);
            }
            patch.name = body.name.trim().slice(0, 120);
          }
          if (body.url !== undefined) {
            if (typeof body.url !== "string" || !body.url.trim()) {
              return sendFactory({ error: "Field 'url' must be a non-empty string." }, 400);
            }
            try {
              const validated = await validateNotificationUrl(body.url, {
                allowPrivateTargets: deps.notifications?.allowPrivateTargets === true,
                ...(deps.notificationResolveHost ? { resolveHost: deps.notificationResolveHost } : {}),
              });
              patch.url = validated.toString();
            } catch (err) {
              return notificationErrorResponse(err);
            }
          }
          if (body.events !== undefined) {
            const eventsResult = parseNotificationEvents(body.events, existing.kind);
            if (!eventsResult.ok) {
              return sendFactory({ error: eventsResult.error, code: "INVALID_NOTIFICATION_EVENTS" }, 400);
            }
            patch.events = eventsResult.events;
          }
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== "boolean") {
              return sendFactory({ error: "Field 'enabled' must be a boolean." }, 400);
            }
            patch.enabled = body.enabled;
          }
          const rotateRequested = body.rotateSecret === true || body.secret !== undefined;
          if (rotateRequested && existing.kind !== "teams" && existing.format !== "teams") {
            let plain: string;
            if (body.secret !== undefined) {
              if (typeof body.secret !== "string" || !body.secret) {
                return sendFactory({ error: "Field 'secret' must be a non-empty string." }, 400);
              }
              plain = body.secret;
            } else {
              plain = generateNotificationSecret();
            }
            try {
              validateNotificationSecret(plain);
              patch.secretCiphertext = notificationSecretStore.encryptSecret(existing.id, plain);
              patch.secretLast4 = notificationSecretLast4(plain);
            } catch (err) {
              return notificationErrorResponse(err);
            }
            returnedSecret = plain;
          }
          const updated = await deps.stateStore.updateNotificationSubscription(subscriptionId, patch);
          if (!updated) {
            return sendFactory({ error: `Notification subscription '${subscriptionId}' not found.` }, 404);
          }
          logNotificationAudit("updated", {
            factoryId,
            subscriptionId,
            ...(getAuthor(undefined) ? { actor: getAuthor(undefined) } : {}),
            kind: updated.kind,
            url: updated.url,
          });
          const changedFields = Object.keys(patch).filter((key) => key !== "updatedAt" && key !== "secretCiphertext" && key !== "secretLast4");
          await audit({
            action: "notification.subscription_updated",
            targetType: "notification_subscription",
            targetId: subscriptionId,
            factoryId,
            metadata: {
              name: updated.name,
              kind: updated.kind,
              format: updated.format,
              events: updated.events,
              enabled: updated.enabled,
              changedFields,
            },
          });
          if (rotateRequested) {
            await audit({
              action: "notification.secret_rotated",
              targetType: "notification_subscription",
              targetId: subscriptionId,
              factoryId,
              metadata: { kind: updated.kind, name: updated.name },
            });
          }
          return sendFactory({
            subscription: publicNotificationSubscription(updated),
            ...(returnedSecret ? { secret: returnedSecret } : {}),
          });
        }
        if (req.method === "DELETE") {
          await deps.stateStore.deleteNotificationSubscription(subscriptionId);
          logNotificationAudit("deleted", {
            factoryId,
            subscriptionId,
            ...(getAuthor(undefined) ? { actor: getAuthor(undefined) } : {}),
            kind: existing.kind,
            url: existing.url,
          });
          await audit({
            action: "notification.subscription_deleted",
            targetType: "notification_subscription",
            targetId: subscriptionId,
            factoryId,
            metadata: { kind: existing.kind, name: existing.name },
          });
          return sendFactory({ ok: true, deleted: true, id: subscriptionId });
        }
        return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
      }

      if (factoryApiPath === "/api/v1/factories" && req.method === "GET") {
        const statusRaw = url.searchParams.get("status");
        let statuses: FactoryStatus[] | undefined;
        if (statusRaw !== null && statusRaw.trim() !== "") {
          const parsed = statusRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const s of parsed) {
            if (!WORKSPACE_STATUSES.has(s as FactoryStatus)) {
              return sendFactory(
                { error: `Invalid ${entityLabel.toLowerCase()} status '${s}'. Expected one of: active, paused, archived.` },
                400,
              );
            }
          }
          statuses = parsed as FactoryStatus[];
        }
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
        const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
        if (!cursorCheck.ok) return sendFactory({ error: cursorCheck.error }, 400);
        const scoped = authConfig.enabled && principal !== null;
        const [workspaces, allOpenGates] = await Promise.all([
          deps.stateStore.listFactories({
            ...(statuses ? { status: statuses } : {}),
            ...(cursorCheck.cursor ? { cursor: cursorCheck.cursor } : {}),
            limit: scoped ? Math.min(Math.max(limit + 1, 200), 201) : limit + 1,
          }),
          deps.stateStore.listOpenGates(),
        ]);
        const visible = scoped
          ? workspaces.filter((workspace) => isFactoryInScope(principal, workspace.id))
          : workspaces;
        const { page: visibleWorkspaces, nextCursor } = splitPage(visible, limit, cursorOfUpdated);

        const items: FactorySummaryItem[] = await Promise.all(
          visibleWorkspaces.map(async (workspace) => {
            const [runs, tasks] = await Promise.all([
              deps.stateStore.listRuns({ factoryId: workspace.id, limit: 200 }),
              deps.stateStore.listBlueprintRunsForFactory(workspace.id, 200),
            ]);
            const taskIds = new Set(tasks.map((t) => t.id));
            const runIds = new Set(runs.map((r) => r.id));
            const activeRunsCount = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status)).length;
            const activeTasksCount = tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
            const openGatesCount = allOpenGates.filter(
              (g) => taskIds.has(g.blueprintRunId) || runIds.has(g.runId),
            ).length;
            const effectiveResolved = await resolveFactoryEffectiveDefinition({
              stateStore: deps.stateStore,
              instanceFactory: currentFactory,
              factory: workspace,
            });
            return {
              factory: publicFactory(workspace),
              activeRunsCount,
              activeBlueprintRunsCount: activeTasksCount,
              openGatesCount,
              effectiveFactory: buildFactoryResolution(effectiveResolved, {
                factoryId: workspace.id,
                definitionMode: workspace.definitionMode,
                ...(workspace.definitionName ? { definitionName: workspace.definitionName } : {}),
              }),
            };
          }),
        );
        return sendFactory({ factories: items, ...(nextCursor ? { nextCursor } : {}) });
      }

      if (factoryApiPath === "/api/v1/factories" && req.method === "POST") {
        const createDecision = authorizeFactory(
          req,
          principal,
          authConfig.enabled,
          null,
          "createFactory",
        );
        if (!createDecision.ok) {
          return sendFactory({ error: createDecision.error, code: createDecision.code }, createDecision.status);
        }
        let body: {
          name?: unknown;
          goal?: unknown;
          instructions?: unknown;
          repos?: unknown;
          definitionMode?: unknown;
          definitionName?: unknown;
          factoryChoice?: unknown;
          factoryName?: unknown;
          organizationId?: unknown;
          teamId?: unknown;
          ifNotExists?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.name !== "string" || !body.name.trim()) {
          return sendFactory({ error: "Field 'name' is required." }, 400);
        }
        const requestedName = body.name.trim();
        const ifNotExistsCheck = parseIfNotExistsFlag(body.ifNotExists, url);
        if (!ifNotExistsCheck.ok) return sendFactory({ error: ifNotExistsCheck.error }, 400);
        if (body.goal !== undefined && typeof body.goal !== "string") {
          return sendFactory({ error: "Field 'goal' must be a string." }, 400);
        }
        if (body.instructions !== undefined && typeof body.instructions !== "string") {
          return sendFactory({ error: "Field 'instructions' must be a string." }, 400);
        }
        const rawDefinitionName = body.definitionName ?? body.factoryName;
        if (rawDefinitionName !== undefined && typeof rawDefinitionName !== "string") {
          return sendFactory(
            {
              error: `Field '${legacyWorkspaceRoute ? "factoryName" : "definitionName"}' must be a string.`,
            },
            400,
          );
        }
        const rawDefinitionMode = body.definitionMode ?? body.factoryChoice;
        const definitionMode = (rawDefinitionMode ?? "auto") as FactoryDefinitionMode;
        if (
          typeof definitionMode !== "string" ||
          !WORKSPACE_FACTORY_CHOICES.has(definitionMode as FactoryDefinitionMode)
        ) {
          return sendFactory(
            {
              error: `Field '${legacyWorkspaceRoute ? "factoryChoice" : "definitionMode"}' must be one of: auto, repo, server.`,
            },
            400,
          );
        }

        let repos: RunRepoSpec[] = [];
        if (body.repos !== undefined) {
          const validated = validateWorkspaceRepos(body.repos);
          if (!validated.ok) return sendFactory({ error: validated.error }, 400);
          repos = validated.repos;
        }

        let requestedOrganizationId =
          typeof body.organizationId === "string" && body.organizationId.trim()
            ? body.organizationId.trim()
            : undefined;
        if (body.organizationId !== undefined && body.organizationId !== null && typeof body.organizationId !== "string") {
          return sendFactory({ error: "Field 'organizationId' must be a string." }, 400);
        }
        let requestedTeamId =
          typeof body.teamId === "string" && body.teamId.trim() ? body.teamId.trim() : undefined;
        if (body.teamId !== undefined && body.teamId !== null && typeof body.teamId !== "string") {
          return sendFactory({ error: "Field 'teamId' must be a string." }, 400);
        }
        if (requestedTeamId && !requestedOrganizationId) {
          return sendFactory({ error: "Field 'organizationId' is required when 'teamId' is set." }, 400);
        }
        let resolvedTeamId = requestedTeamId;
        let resolvedOrganizationId = requestedOrganizationId;
        if (resolvedOrganizationId) {
          const tenancy = deps.stateStore.tenancy;
          const org = tenancy ? await tenancy.getOrganization(resolvedOrganizationId) : null;
          if (!org) return sendFactory({ error: `Organization '${resolvedOrganizationId}' not found.` }, 404);
          if (authConfig.enabled && principal) {
            const orgMember = tenancy ? await tenancy.getOrganizationMember(org.id, principal.userId) : null;
            const allowed = principal.isAdmin || Boolean(orgMember);
            if (!allowed) {
              return sendFactory(
                { error: "Forbidden: organization membership is required.", code: "FORBIDDEN_ROLE" },
                403,
              );
            }
          }
          if (resolvedTeamId) {
            const team = tenancy ? await tenancy.getTeam(resolvedTeamId) : null;
            if (!team || team.organizationId !== org.id) {
              return sendFactory({ error: `Team '${resolvedTeamId}' not found in organization '${org.id}'.` }, 400);
            }
          }
        }

        if (ifNotExistsCheck.value) {
          const matching = await deps.stateStore.listFactories({
            name: requestedName,
            limit: 200,
          });
          const existing = matching.filter((factory) => factory.name === requestedName);
          if (existing.length > 1) {
            return sendFactory(
              {
                error: `Multiple ${entityLabel.toLowerCase()}s are named '${requestedName}'. Disambiguate by ID or rename one before creating another.`,
                code: "FACTORY_NAME_CONFLICT",
                factoryIds: existing.map((factory) => factory.id),
              },
              409,
            );
          }
          if (existing.length === 1) {
            return sendFactory({ factory: existing[0], existing: true }, 200);
          }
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

        const workspace = await deps.stateStore.createFactory({
          id: `ws-${randomUUID().slice(0, 8)}`,
          name: requestedName,
          ...(goal !== undefined ? { goal } : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          definitionMode,
          definitionName:
            typeof rawDefinitionName === "string" && rawDefinitionName.trim()
              ? rawDefinitionName.trim()
              : currentFactory.name,
          ...(resolvedOrganizationId ? { organizationId: resolvedOrganizationId } : {}),
          ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
          ...(authConfig.enabled && principal ? { ownerUserId: principal.userId } : {}),
          kind: resolvedOrganizationId || resolvedTeamId ? "shared" : "private",
          repos,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });

        const publicCreated = publicFactory(workspace);
        await audit({
          action: "factory.created",
          targetType: "factory",
          targetId: workspace.id,
          factoryId: workspace.id,
          organizationId: workspace.organizationId,
          teamId: workspace.teamId,
          metadata: {
            name: workspace.name,
            kind: workspace.kind,
            definitionMode: workspace.definitionMode,
            definitionName: workspace.definitionName,
            repoCount: workspace.repos.length,
            ownerUserId: workspace.ownerUserId,
          },
        });
        eventBus.publish({
          type: "factory_updated",
          factoryId: workspace.id,
          payload: publicCreated,
        });
        return sendFactory({ factory: publicCreated, existing: false }, 201);
      }

      const factoryEffectiveMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/effective-factory$/,
      );
      if (factoryEffectiveMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(factoryEffectiveMatch[1]!);
        const readAccess = denyFactoryAccess(factoryId, "read");
        if (readAccess) return readAccess;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const resolved = await resolveFactoryEffectiveDefinition({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
          factory,
        });
        const effectiveFactory = buildFactoryResolution(resolved, {
          factoryId: factory.id,
          definitionMode: factory.definitionMode,
          ...(factory.definitionName ? { definitionName: factory.definitionName } : {}),
        });
        return sendFactory({ factoryId, effectiveFactory });
      }

      const workspaceMessagesMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/messages$/);
      if (workspaceMessagesMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceMessagesMatch[1]!);
        const messageAccess = denyFactoryAccess(factoryId, "messageManager");
        if (messageAccess) return messageAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (workspace.status === "archived") {
          return sendFactory(
            { error: `Cannot post messages to an archived ${entityLabel.toLowerCase()}.` },
            409,
          );
        }

        let body: { content?: unknown; author?: unknown; attachments?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }
        if (typeof body.content !== "string" || !body.content.trim()) {
          return sendFactory({ error: "Field 'content' is required." }, 400);
        }
        if (body.author !== undefined && typeof body.author !== "string") {
          return sendFactory({ error: "Field 'author' must be a string." }, 400);
        }
        const messageAttachmentsCheck = await validateAttachmentRefs(body.attachments, {
          factoryId,
          factoryLibrary: factoryLibrary ?? undefined,
          fieldName: "attachments",
        });
        if (!messageAttachmentsCheck.ok) {
          return sendFactory({ error: messageAttachmentsCheck.error }, 400);
        }
        const messageAttachments = messageAttachmentsCheck.attachments;

        const now = new Date().toISOString();
        const redactedContent = await redactWorkspaceText(body.content.trim());
        const author = getAuthor(typeof body.author === "string" ? body.author : undefined);

        const privateUserId = authConfig.enabled ? principal?.userId : undefined;
        const message = await deps.stateStore.appendFactoryMessage({
          factoryId,
          role: "user",
          content: redactedContent,
          ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
          ...(privateUserId ? { userId: privateUserId } : {}),
          createdAt: now,
        });

        const event = await deps.stateStore.enqueueCoordinatorEvent({
          factoryId,
          kind: "user_message",
          dedupeKey: `user_message:${message.id}`,
          ...(privateUserId ? { userId: privateUserId } : {}),
          payload: {
            messageId: message.id,
            seq: message.seq,
            ...(author ? { author } : {}),
            content: redactedContent,
            ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
          },
          availableAt: now,
          createdAt: now,
        });

        eventBus.publish({
          type: "factory_message_updated",
          factoryId,
          seq: message.seq,
          payload: message,
        });

        // User messages wake the coordinator immediately (0ms debounce delay).
        deps.coordinatorLoop?.wake(0);

        return sendFactory({ message, event }, 202);
      }

      const workspaceAttachMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/attach$/);
      if (workspaceAttachMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceAttachMatch[1]!);
        const attachAccess = denyFactoryAccess(factoryId, "manageFactory");
        if (attachAccess) return attachAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }

        let body: { runId?: unknown; blueprintRunId?: unknown; taskId?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        const runId = typeof body.runId === "string" ? body.runId.trim() : "";
        const blueprintRunId =
          typeof body.blueprintRunId === "string"
            ? body.blueprintRunId.trim()
            : typeof body.taskId === "string"
              ? body.taskId.trim()
              : "";
        if (!runId && !blueprintRunId) {
          return sendFactory(
            {
              error: `At least one of 'runId' or '${legacyWorkspaceRoute ? "taskId" : "blueprintRunId"}' is required.`,
            },
            400,
          );
        }

        let attachedRun: RunRecord | undefined;
        let attachedTask: BlueprintRunRecord | undefined;

        if (runId) {
          const existingRun = await deps.stateStore.getRun(runId);
          if (existingRun) {
            const existingFactoryId = await resolveRunFactoryId(existingRun);
            if (existingFactoryId && existingFactoryId !== factoryId) {
              const sourceAccess = requireFactoryAccess(existingFactoryId, "manageFactory");
              if (!sourceAccess.ok) {
                return sendFactory(
                  { error: sourceAccess.error, code: sourceAccess.code },
                  sourceAccess.status,
                );
              }
            }
          }
          const updatedRun = await deps.stateStore.attachRunToFactory(runId, factoryId);
          if (!updatedRun) {
            return sendFactory({ error: `Run '${runId}' not found.` }, 404);
          }
          attachedRun = updatedRun;
          eventBus.publish({
            type: "run_updated",
            runId: updatedRun.id,
            factoryId,
            ...(updatedRun.blueprintRunId ? { blueprintRunId: updatedRun.blueprintRunId } : {}),
            payload: updatedRun,
          });
        }

        if (blueprintRunId) {
          const existingTask = await deps.stateStore.getBlueprintRun(blueprintRunId);
          if (existingTask) {
            const existingFactoryId = await resolveBlueprintRunFactoryId(existingTask);
            if (existingFactoryId && existingFactoryId !== factoryId) {
              const sourceAccess = requireFactoryAccess(existingFactoryId, "manageFactory");
              if (!sourceAccess.ok) {
                return sendFactory(
                  { error: sourceAccess.error, code: sourceAccess.code },
                  sourceAccess.status,
                );
              }
            }
          }
          const updatedTask = await deps.stateStore.attachBlueprintRunToFactory(blueprintRunId, factoryId);
          if (!updatedTask) {
            return sendFactory(
              { error: `${taskEntityLabel} '${blueprintRunId}' not found.` },
              404,
            );
          }
          attachedTask = updatedTask;
          eventBus.publish({
            type: "blueprint_run_updated",
            blueprintRunId: updatedTask.id,
            factoryId,
            payload: updatedTask,
          });
        }

        const publicAttached = publicFactory(workspace);
        eventBus.publish({
          type: "factory_updated",
          factoryId,
          payload: publicAttached,
        });

        return sendFactory({
          factory: publicAttached,
          ...(attachedRun ? { run: attachedRun } : {}),
          ...(attachedTask ? { blueprintRun: attachedTask } : {}),
        });
      }

      const workspaceStreamMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/stream$/);
      if (workspaceStreamMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceStreamMatch[1]!);
        const streamAccess = denyFactoryAccess(factoryId, "read");
        if (streamAccess) return streamAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }

        const headerLastId = req.headers.get("last-event-id");
        const afterSeqRaw = url.searchParams.get("afterSeq") ?? headerLastId;
        const afterSeqParsed = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
        const afterSeq =
          afterSeqParsed !== undefined && Number.isFinite(afterSeqParsed)
            ? afterSeqParsed
            : undefined;
        const streamUserId = authConfig.enabled ? principal?.userId : undefined;
        const backlog = await deps.stateStore.listFactoryMessages(factoryId, {
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(streamUserId ? { userId: streamUserId } : {}),
          limit: 200,
        });

        const streamSchema = parseStreamSchema(url.searchParams.get("schema"));
        const encoder = new TextEncoder();
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (msg: LiveStreamMessage) => {
              if (msg.factoryId && msg.factoryId !== factoryId) return;
              if (authConfig.enabled && msg.type === "factory_message_updated") {
                const payload = msg.payload as { userId?: string } | null;
                if (!principal?.userId || payload?.userId !== principal.userId) return;
              }
              if (authConfig.enabled && (msg.type === "question_opened" || msg.type === "question_answered")) {
                const payload = msg.payload as { userId?: string } | null;
                if (payload?.userId && payload.userId !== principal?.userId) return;
              }
              const serialized = serializeStreamMessage(msg, streamSchema);
              const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
              const payload = `${idLine}event: ${String(serialized.type)}\ndata: ${JSON.stringify(serialized)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            };

            send({
              type: "connected",
              factoryId,
              payload: { factoryId, status: workspace.status },
              ts: new Date().toISOString(),
            });

            for (const msg of backlog) {
              send({
                type: "factory_message_updated",
                factoryId,
                seq: msg.seq,
                payload: msg,
                ts: msg.createdAt,
              });
            }

            unsubscribe = eventBus.subscribe((msg) => {
              if (msg.factoryId !== factoryId) return;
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
            ...(legacyWorkspaceRoute
              ? {
                  Deprecation: "true",
                  Link: `<${factoryApiPath}>; rel="successor-version"`,
                }
              : {}),
          },
        });
      }

      const factoryContextMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/context$/);
      if (factoryContextMatch) {
        const factoryId = decodeURIComponent(factoryContextMatch[1]!);
        const contextAccess = denyFactoryAccess(factoryId, "read");
        if (contextAccess) return contextAccess;
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (factory.status === "archived" && req.method !== "GET") {
          return sendFactory(
            { error: `Cannot change context of an archived ${entityLabel.toLowerCase()}.` },
            409,
          );
        }
        const contextUserId = privateContextUserId();
        if (req.method === "GET") {
          const existing = await deps.stateStore.getFactoryUserContext?.(factoryId, contextUserId);
          const context = existing ?? {
            factoryId,
            userId: contextUserId,
            preferences: {},
            createdAt: factory.createdAt,
            updatedAt: factory.updatedAt,
          };
          return sendFactory({ context });
        }
        if (req.method === "PATCH" || req.method === "PUT") {
          let body: { preferences?: unknown; sessionSummary?: unknown } = {};
          try {
            body = (await req.json()) as typeof body;
          } catch {
            return sendFactory({ error: "Invalid JSON body." }, 400);
          }
          const hasPreferences = body.preferences !== undefined;
          const hasSummary = body.sessionSummary !== undefined;
          if (!hasPreferences && !hasSummary) {
            return sendFactory(
              { error: "Provide 'preferences' and/or 'sessionSummary'." },
              400,
            );
          }
          const patch: { preferences?: Record<string, unknown>; sessionSummary?: string | null } = {};
          if (hasPreferences) {
            if (
              typeof body.preferences !== "object" ||
              body.preferences === null ||
              Array.isArray(body.preferences)
            ) {
              return sendFactory({ error: "Field 'preferences' must be an object." }, 400);
            }
            const entries = Object.entries(body.preferences as Record<string, unknown>);
            if (entries.length > 40) {
              return sendFactory({ error: "Too many preference keys." }, 400);
            }
            const sanitized: Record<string, unknown> = {};
            for (const [key, value] of entries) {
              if (!key.trim() || key.length > 64) {
                return sendFactory(
                  { error: "Preference keys must be 1-64 characters." },
                  400,
                );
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
                return sendFactory(
                  { error: `Preference '${key}' must be a string, number, boolean or null.` },
                  400,
                );
              }
            }
            patch.preferences = sanitized;
          }
          if (hasSummary) {
            if (body.sessionSummary !== null && typeof body.sessionSummary !== "string") {
              return sendFactory(
                { error: "Field 'sessionSummary' must be a string or null." },
                400,
              );
            }
            patch.sessionSummary =
              typeof body.sessionSummary === "string"
                ? await redactWorkspaceText(body.sessionSummary.slice(0, 16_000))
                : null;
          }
          if (!deps.stateStore.saveFactoryUserContext) {
            return sendFactory(
              { error: "Factory context storage is unavailable." },
              501,
            );
          }
          const context = await deps.stateStore.saveFactoryUserContext(
            factoryId,
            contextUserId,
            patch,
          );
          return sendFactory({ context });
        }
        return sendFactory({ error: `Method ${req.method} not allowed.` }, 405);
      }

      const workspaceSingleMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)$/);
      if (workspaceSingleMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceSingleMatch[1]!);
        const readAccess = denyFactoryAccess(factoryId, "read");
        if (readAccess) return readAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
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
        const [messages, runs, tasks, allOpenGates, allOpenQuestions, rawMembers, managerContext] =
          await Promise.all([
            deps.stateStore.listFactoryMessages(factoryId, {
              limit: messagesLimit,
              ...(afterSeq !== undefined ? { afterSeq } : {}),
              ...(authConfig.enabled && principal?.userId ? { userId: principal.userId } : {}),
            }),
            deps.stateStore.listRuns({ factoryId, limit: 100 }),
            deps.stateStore.listBlueprintRunsForFactory(factoryId, 100),
            deps.stateStore.listOpenGates(),
            deps.stateStore.listUserQuestions({ status: "open" }),
            deps.stateStore.tenancy?.listFactoryMembers(factoryId) ?? Promise.resolve([]),
            deps.stateStore.getFactoryUserContext?.(factoryId, contextUserId) ??
              Promise.resolve(null),
          ]);
        const members = await enrichMembers(rawMembers);
        const role = !authConfig.enabled
          ? "owner"
          : factoryMemberRole(factoryId) ?? null;

        const taskIds = new Set(tasks.map((t) => t.id));
        const runIds = new Set(runs.map((r) => r.id));
        const gates = allOpenGates.filter((g) => taskIds.has(g.blueprintRunId) || runIds.has(g.runId));
        const questions = allOpenQuestions.filter(
          (q) =>
            (!authConfig.enabled || !q.userId || q.userId === principal?.userId) &&
            ((q.factoryId !== undefined && q.factoryId === factoryId) ||
              (q.blueprintRunId !== undefined && taskIds.has(q.blueprintRunId)) ||
              (q.runId !== undefined && runIds.has(q.runId))),
        );
        const effectiveResolved = await resolveFactoryEffectiveDefinition({
          stateStore: deps.stateStore,
          instanceFactory: currentFactory,
          factory: workspace,
        });

        return sendFactory({
          factory: publicFactory(workspace),
          effectiveFactory: buildFactoryResolution(effectiveResolved, {
            factoryId: workspace.id,
            definitionMode: workspace.definitionMode,
            ...(workspace.definitionName ? { definitionName: workspace.definitionName } : {}),
          }),
          role,
          members,
          managerContext: managerContext ?? {
            factoryId,
            userId: contextUserId,
            preferences: {},
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          },
          messages,
          runs,
          blueprintRuns: tasks,
          gates,
          questions,
        });
      }

      if (workspaceSingleMatch && req.method === "PATCH") {
        const factoryId = decodeURIComponent(workspaceSingleMatch[1]!);
        const patchAccess = denyFactoryAccess(factoryId, "manageFactory");
        if (patchAccess) return patchAccess;
        const existing = await deps.stateStore.getFactory(factoryId);
        if (!existing) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }

        let body: {
          name?: unknown;
          goal?: unknown;
          instructions?: unknown;
          repos?: unknown;
          definitionMode?: unknown;
          definitionName?: unknown;
          factoryChoice?: unknown;
          factoryName?: unknown;
          status?: unknown;
          expectedVersion?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        const patch: FactoryUpdatePatch = {};
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !body.name.trim()) {
            return sendFactory({ error: "Field 'name' must be a non-empty string." }, 400);
          }
          patch.name = body.name.trim();
        }
        if (body.goal !== undefined) {
          if (body.goal !== null && typeof body.goal !== "string") {
            return sendFactory({ error: "Field 'goal' must be a string or null." }, 400);
          }
          patch.goal =
            typeof body.goal === "string" ? await redactWorkspaceText(body.goal) : null;
        }
        if (body.instructions !== undefined) {
          if (body.instructions !== null && typeof body.instructions !== "string") {
            return sendFactory({ error: "Field 'instructions' must be a string or null." }, 400);
          }
          patch.instructions =
            typeof body.instructions === "string"
              ? await redactWorkspaceText(body.instructions)
              : null;
        }
        if (body.repos !== undefined) {
          const validated = validateWorkspaceRepos(body.repos);
          if (!validated.ok) return sendFactory({ error: validated.error }, 400);
          patch.repos = validated.repos;
        }
        const rawDefinitionMode = body.definitionMode ?? body.factoryChoice;
        if (rawDefinitionMode !== undefined) {
          if (
            typeof rawDefinitionMode !== "string" ||
            !WORKSPACE_FACTORY_CHOICES.has(rawDefinitionMode as FactoryDefinitionMode)
          ) {
            return sendFactory(
              {
                error: `Field '${legacyWorkspaceRoute ? "factoryChoice" : "definitionMode"}' must be one of: auto, repo, server.`,
              },
              400,
            );
          }
          patch.definitionMode = rawDefinitionMode as FactoryDefinitionMode;
        }
        const rawDefinitionName = body.definitionName ?? body.factoryName;
        if (rawDefinitionName !== undefined) {
          if (rawDefinitionName !== null && typeof rawDefinitionName !== "string") {
            return sendFactory(
              {
                error: `Field '${legacyWorkspaceRoute ? "factoryName" : "definitionName"}' must be a string or null.`,
              },
              400,
            );
          }
          patch.definitionName =
            typeof rawDefinitionName === "string" && rawDefinitionName.trim()
              ? rawDefinitionName.trim()
              : null;
        }
        if (body.status !== undefined) {
          if (
            typeof body.status !== "string" ||
            !WORKSPACE_STATUSES.has(body.status as FactoryStatus)
          ) {
            return sendFactory(
              { error: "Field 'status' must be one of: active, paused, archived." },
              400,
            );
          }
          patch.status = body.status as FactoryStatus;
        }

        let expectedVersion: number | undefined;
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== "number" ||
            !Number.isInteger(body.expectedVersion) ||
            body.expectedVersion < 0
          ) {
            return sendFactory(
              { error: "Field 'expectedVersion' must be a non-negative integer." },
              400,
            );
          }
          expectedVersion = body.expectedVersion;
        }

        const updated = await deps.stateStore.updateFactory(factoryId, patch, expectedVersion);
        if (!updated) {
          const current = await deps.stateStore.getFactory(factoryId);
          if (!current) {
            return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
          }
          return sendFactory(
            {
              error: `${entityLabel} '${factoryId}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
              code: factoryConflictCode,
              currentVersion: current.version,
              factory: publicFactory(current),
            },
            409,
          );
        }

        const publicUpdated = publicFactory(updated);
        const changedFields = Object.keys(patch);
        const definitionChanged = changedFields.some(
          (key) => key === "definitionMode" || key === "definitionName" || key === "definitionSource",
        );
        if (patch.status === "archived" && existing.status !== "archived") {
          await audit({
            action: "factory.archived",
            targetType: "factory",
            targetId: factoryId,
            factoryId,
            organizationId: updated.organizationId,
            teamId: updated.teamId,
            metadata: { name: updated.name, fromStatus: existing.status },
          });
        } else {
          await audit({
            action: "factory.updated",
            targetType: "factory",
            targetId: factoryId,
            factoryId,
            organizationId: updated.organizationId,
            teamId: updated.teamId,
            metadata: {
              name: updated.name,
              changedFields,
              ...(patch.status ? { fromStatus: existing.status, toStatus: patch.status } : {}),
            },
          });
        }
        if (definitionChanged) {
          await audit({
            action: "factory.definition_updated",
            targetType: "factory",
            targetId: factoryId,
            factoryId,
            organizationId: updated.organizationId,
            teamId: updated.teamId,
            metadata: {
              name: updated.name,
              definitionMode: updated.definitionMode,
              definitionName: updated.definitionName ?? null,
              hasInlineDefinition: Boolean(updated.definitionSource),
            },
          });
        }
        eventBus.publish({
          type: "factory_updated",
          factoryId: updated.id,
          payload: publicUpdated,
        });
        return sendFactory({ factory: publicUpdated });
      }

      if (workspaceSingleMatch && req.method === "DELETE") {
        const factoryId = decodeURIComponent(workspaceSingleMatch[1]!);
        const factory = await deps.stateStore.getFactory(factoryId);
        if (!factory) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const deleteAccess = denyFactoryAccess(factoryId, "manageFactory");
        if (deleteAccess) return deleteAccess;
        if (!deps.stateStore.deleteFactory) {
          return sendFactory({ error: `${entityLabel} deletion is not supported.` }, 501);
        }
        await deps.stateStore.deleteFactory(factoryId);
        await audit({
          action: "factory.deleted",
          targetType: "factory",
          targetId: factoryId,
          factoryId,
          organizationId: factory.organizationId,
          teamId: factory.teamId,
          metadata: { name: factory.name, kind: factory.kind },
        });
        return sendFactory({ ok: true });
      }

      // === Promote Workspace to factory/ PR (/api/v1/factories/:id/promote-factory-pr) ===
      const workspacePromoteMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/promote-factory-pr$/,
      );
      if (workspacePromoteMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspacePromoteMatch[1]!);
        const promoteAccess = denyFactoryAccess(factoryId, "manageFactory");
        if (promoteAccess) return promoteAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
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
            return sendFactory({ error: "Invalid JSON body." }, 400);
          }
        }

        if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
          return sendFactory({ error: "Field 'dryRun' must be a boolean." }, 400);
        }
        if (body.title !== undefined && typeof body.title !== "string") {
          return sendFactory({ error: "Field 'title' must be a string." }, 400);
        }
        if (body.body !== undefined && typeof body.body !== "string") {
          return sendFactory({ error: "Field 'body' must be a string." }, 400);
        }
        if (body.allowConcurrentPr !== undefined && typeof body.allowConcurrentPr !== "boolean") {
          return sendFactory({ error: "Field 'allowConcurrentPr' must be a boolean." }, 400);
        }

        let requestedRepo: RunRepoSpec | undefined;
        if (body.repo !== undefined) {
          const validated = validateWorkspaceRepos([body.repo]);
          if (!validated.ok) return sendFactory({ error: validated.error }, 400);
          requestedRepo = validated.repos[0];
        }

        const resolvedTarget = resolvePromoteTargetRepo(workspace, requestedRepo);
        if (!resolvedTarget.ok) {
          return sendFactory(
            { ok: false, code: "missing_repo", error: resolvedTarget.error },
            400,
          );
        }

        const dryRun = body.dryRun === true;
        const redactors = await getWorkspaceRedactors();

        let memoryMd: string | undefined;
        let preferencesMd: string | undefined;
        if (factoryLibrary) {
          const [memDoc, prefDoc] = await Promise.all([
            factoryLibrary.readDocument(factoryId, { path: "MEMORY.md" }).catch(() => null),
            factoryLibrary.readDocument(factoryId, { path: "preferences.md" }).catch(() => null),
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
          const generated = buildFactoryFiles({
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

          return sendFactory({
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
        const fallbackGenerated = buildFactoryFiles({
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
          return sendFactory(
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
          return sendFactory(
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
          return sendFactory(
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
          return sendFactory(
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
        const generated = buildFactoryFiles({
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
          return sendFactory(
            {
              ...prResult,
              repo: reading.repo,
              files: generated.files,
            },
            prResult.status,
          );
        }

        return sendFactory(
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

      // === Project Task Board (/api/v1/factories/:id/tasks) ===
      const workspaceTasksMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/tasks$/);
      if (workspaceTasksMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceTasksMatch[1]!);
        const tasksReadAccess = denyFactoryAccess(factoryId, "read");
        if (tasksReadAccess) return tasksReadAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }

        const statusRaw = url.searchParams.get("status");
        let statuses: TaskStatus[] | undefined;
        if (statusRaw !== null && statusRaw.trim() !== "") {
          const parsed = statusRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const s of parsed) {
            if (!PROJECT_TASK_STATUSES.has(s as TaskStatus)) {
              return sendFactory(
                {
                  error: `Invalid task status '${s}'. Expected one of: queued, in_progress, needs_you, in_review, done, cancelled.`,
                },
                400,
              );
            }
          }
          statuses = parsed as TaskStatus[];
        }

        const priorityRaw = url.searchParams.get("priority");
        let priorities: TaskPriority[] | undefined;
        if (priorityRaw !== null && priorityRaw.trim() !== "") {
          const parsed = priorityRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const p of parsed) {
            if (!PROJECT_TASK_PRIORITIES.has(p as TaskPriority)) {
              return sendFactory(
                {
                  error: `Invalid task priority '${p}'. Expected one of: low, medium, high, urgent.`,
                },
                400,
              );
            }
          }
          priorities = parsed as TaskPriority[];
        }

        const parentRaw = url.searchParams.get("parentTaskId");
        let parentTaskId =
          parentRaw === null ? undefined : parentRaw === "" || parentRaw === "null" ? null : parentRaw;
        if (typeof parentTaskId === "string") {
          const parent = await deps.stateStore.getTask(factoryId, parentTaskId);
          if (parent) parentTaskId = parent.id;
        }
        const tag = url.searchParams.get("tag")?.trim() || undefined;
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
        const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
        if (!cursorCheck.ok) return sendFactory({ error: cursorCheck.error }, 400);

        const tasks = await deps.stateStore.listTasks(factoryId, {
          ...(statuses ? { status: statuses } : {}),
          ...(priorities ? { priority: priorities } : {}),
          ...(parentTaskId !== undefined ? { parentTaskId } : {}),
          ...(tag ? { tag } : {}),
          ...(cursorCheck.cursor ? { cursor: cursorCheck.cursor } : {}),
          limit: limit + 1,
        });
        const { page, nextCursor } = splitPage(tasks, limit, cursorOfUpdated);
        return sendFactory({ tasks: page, ...(nextCursor ? { nextCursor } : {}) });
      }

      if (workspaceTasksMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceTasksMatch[1]!);
        const taskCreateAccess = denyFactoryAccess(factoryId, "manageTasks");
        if (taskCreateAccess) return taskCreateAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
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
          linkedBlueprintRunIds?: unknown;
          linkedTaskIds?: unknown;
          prRefs?: unknown;
          attachments?: unknown;
          start?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.title !== "string" || !body.title.trim()) {
          return sendFactory({ error: "Field 'title' is required." }, 400);
        }
        if (body.description !== undefined && typeof body.description !== "string") {
          return sendFactory({ error: "Field 'description' must be a string." }, 400);
        }
        if (body.notes !== undefined && typeof body.notes !== "string") {
          return sendFactory({ error: "Field 'notes' must be a string." }, 400);
        }
        const taskAttachmentsCheck = await validateAttachmentRefs(body.attachments, {
          factoryId,
          factoryLibrary: factoryLibrary ?? undefined,
          fieldName: "attachments",
        });
        if (!taskAttachmentsCheck.ok) {
          return sendFactory({ error: taskAttachmentsCheck.error }, 400);
        }
        const taskAttachments = taskAttachmentsCheck.attachments;

        const status = (body.status ?? "queued") as TaskStatus;
        if (typeof status !== "string" || !PROJECT_TASK_STATUSES.has(status)) {
          return sendFactory(
            {
              error:
                "Field 'status' must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
            },
            400,
          );
        }

        const priority = (body.priority ?? "medium") as TaskPriority;
        if (typeof priority !== "string" || !PROJECT_TASK_PRIORITIES.has(priority)) {
          return sendFactory(
            { error: "Field 'priority' must be one of: low, medium, high, urgent." },
            400,
          );
        }

        let parentTaskId: string | undefined;
        if (body.parentTaskId !== undefined && body.parentTaskId !== null) {
          if (typeof body.parentTaskId !== "string" || !body.parentTaskId.trim()) {
            return sendFactory({ error: "Field 'parentTaskId' must be a non-empty string." }, 400);
          }
          const parent = await deps.stateStore.getTask(factoryId, body.parentTaskId.trim());
          if (!parent) {
            return sendFactory(
              { error: `Parent task '${body.parentTaskId}' not found in ${legacyWorkspaceRoute ? "workspace" : "factory"} '${factoryId}'.` },
              400,
            );
          }
          parentTaskId = parent.id;
        }

        let tags: string[] = [];
        if (body.tags !== undefined) {
          const v = validateStringArrayField(body.tags, "tags");
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          tags = v.values;
        }
        let linkedRunIds: string[] = [];
        if (body.linkedRunIds !== undefined) {
          const v = validateStringArrayField(body.linkedRunIds, "linkedRunIds");
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          linkedRunIds = mergeTaskLinks(linkedRunIds, v.values);
        }
        const rawLegacyLinks = body.linkedBlueprintRunIds ?? body.linkedTaskIds;
        if (rawLegacyLinks !== undefined) {
          const fieldName = legacyWorkspaceRoute ? "linkedTaskIds" : "linkedBlueprintRunIds";
          const v = validateStringArrayField(rawLegacyLinks, fieldName);
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          linkedRunIds = mergeTaskLinks(linkedRunIds, v.values);
        }
        let prRefs: TaskPrRef[] = [];
        if (body.prRefs !== undefined) {
          const v = validateProjectTaskPrRefs(body.prRefs);
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          prRefs = v.prRefs;
        }

        const title = await redactWorkspaceText(body.title.trim());
        const description =
          typeof body.description === "string"
            ? await redactWorkspaceText(body.description)
            : undefined;
        const notes =
          typeof body.notes === "string" ? await redactWorkspaceText(body.notes) : undefined;

        let preparedStart: PreparedStart | undefined;
        if (body.start !== undefined && body.start !== null) {
          if (typeof body.start === "object" && !Array.isArray(body.start)) {
            const rawParent = (body.start as Record<string, unknown>).parentRunId;
            if (typeof rawParent === "string" && rawParent.trim()) {
              const parentRun = await deps.stateStore.getRun(rawParent.trim());
              if (parentRun && authConfig.enabled && principal) {
                const parentFactoryId = await resolveRunFactoryId(parentRun);
                if (parentFactoryId !== factoryId) {
                  const decision = requireFactoryAccess(parentFactoryId, "manageRuns");
                  if (!decision.ok) {
                    return sendFactory({ error: decision.error, code: decision.code }, decision.status);
                  }
                  return sendFactory(
                    {
                      error: `Parent run '${rawParent.trim()}' belongs to a different factory.`,
                      code: "FORBIDDEN_SCOPE",
                    },
                    403,
                  );
                }
              }
            }
          }
          const baseTaskPrompt = [
            title,
            ...(description?.trim() ? [description.trim()] : []),
          ].join("\n\n");
          const taskAttachmentManifest =
            taskAttachments.length > 0 ? formatAttachmentsManifest(taskAttachments) : "";
          const fallbackPrompt = taskAttachmentManifest
            ? `${baseTaskPrompt}\n\n${taskAttachmentManifest}`
            : baseTaskPrompt;
          try {
            preparedStart = await prepareStartObject(body.start, {
              factoryId,
              fallbackPrompt,
              defaultKind: "agent",
              prefix: "start",
              triggerSourceDefault: "task",
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return sendFactory(
              { error: message },
              message.includes("not configured") ? 501 : 400,
            );
          }
          preparedStart.prompt = await redactWorkspaceText(preparedStart.prompt);
          if (preparedStart.author) preparedStart.author = getAuthor(preparedStart.author);
        }

        let taskResolution: FactoryResolution | undefined;
        if (preparedStart) {
          await pinPreparedResolution(preparedStart);
          taskResolution = preparedStart.resolution;
        } else {
          const resolved = await resolveFactoryEffectiveDefinition({
            stateStore: deps.stateStore,
            instanceFactory: currentFactory,
            factory: workspace,
          });
          taskResolution = buildFactoryResolution(resolved, {
            factoryId: workspace.id,
            definitionMode: workspace.definitionMode,
            ...(workspace.definitionName ? { definitionName: workspace.definitionName } : {}),
          });
        }
        const now = new Date().toISOString();
        const task = await deps.stateStore.createTask({
          factoryId,
          ...(parentTaskId ? { parentTaskId } : {}),
          title,
          ...(description !== undefined ? { description } : {}),
          status,
          priority,
          tags,
          ...(notes !== undefined ? { notes } : {}),
          ...(taskAttachments.length > 0 ? { attachments: taskAttachments } : {}),
          linkedRunIds,
          prRefs,
          ...(taskResolution ? { factoryResolution: taskResolution } : {}),
          createdAt: now,
          updatedAt: now,
        });

        if (preparedStart) {
          const sync = url.searchParams.get("sync") === "true";
          let runStarted = false;
          let linkedTask: TaskRecord | null = null;
          try {
            const started = await startPreparedRun(preparedStart, {
              factoryId,
              task,
              sync,
              publishTaskCreation: async (runId) => {
                // A run exists from here on, so this Task must survive any later failure.
                runStarted = true;
                const linked = await linkTaskAndRun(factoryId, task.id, runId);
                if (!linked || !linked.linkedRunIds.includes(runId)) {
                  throw new Error(`Failed to link Task '${task.id}' to started run '${runId}'.`);
                }
                linkedTask = linked;
                // Announce creation only after the link is durable and before execution or wake.
                publishTaskUpdated(linked, "created");
              },
            });
            if (!linkedTask) {
              throw new Error(`Failed to link Task '${task.id}' to the started run.`);
            }
            // Sync reads the final Task; async returns the linked row without a post-wake read.
            const finalTask = sync
              ? ((await deps.stateStore.getTask(factoryId, task.id)) ?? linkedTask)
              : linkedTask;
            return sendFactory({ task: finalTask, run: withRunKind(started) }, 201);
          } catch (err) {
            if (!runStarted) {
              await deps.stateStore.deleteTask(factoryId, task.id).catch(() => {});
            }
            return refusalResponse(err);
          }
        }

        publishTaskUpdated(task, "created");
        return sendFactory({ task }, 201);
      }

      const workspaceTaskRunsMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/tasks\/([^/]+)\/runs$/,
      );
      if (workspaceTaskRunsMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceTaskRunsMatch[1]!);
        const taskIdOrKey = decodeURIComponent(workspaceTaskRunsMatch[2]!);
        const taskRunsReadAccess = denyFactoryAccess(factoryId, "read");
        if (taskRunsReadAccess) return taskRunsReadAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const task = await deps.stateStore.getTask(factoryId, taskIdOrKey);
        if (!task) {
          return sendFactory({ error: `${taskEntityLabel} '${taskIdOrKey}' not found.` }, 404);
        }
        const summaries: Record<string, unknown>[] = [];
        for (const linkedId of task.linkedRunIds) {
          const target = await resolveRunTarget(linkedId);
          if (!target) continue;
          if (target.kind === "agent") {
            summaries.push({ ...agentRunSummary(target.run), taskId: task.id });
            continue;
          }
          const runs = await deps.stateStore.listRunsForBlueprintRun(target.run.id);
          const { prRefs, prUrl } = collectBlueprintRunPrRefs(target.run, runs);
          const rawTitle = target.run.prompt.trim().split("\n")[0] ?? target.run.prompt;
          const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 117)}...` : rawTitle;
          const workerName = target.run.scopeStack.at(-1)?.scopeWorker;
          summaries.push({
            ...enrichBlueprintRunWithPrs(target.run, runs),
            kind: "blueprint",
            taskId: task.id,
            title,
            ...(workerName ? { workerName } : {}),
            ...(prUrl ? { prUrl } : {}),
            prRefs,
            currentStage: target.run.scopeStack.at(-1)?.currentStage,
          });
        }
        return sendFactory({ runs: summaries });
      }

      if (workspaceTaskRunsMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceTaskRunsMatch[1]!);
        const taskIdOrKey = decodeURIComponent(workspaceTaskRunsMatch[2]!);
        const taskRunStartAccess = denyFactoryAccess(factoryId, "manageRuns");
        if (taskRunStartAccess) return taskRunStartAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const task = await deps.stateStore.getTask(factoryId, taskIdOrKey);
        if (!task) {
          return sendFactory({ error: `${taskEntityLabel} '${taskIdOrKey}' not found.` }, 404);
        }
        if (task.status === "cancelled") {
          return sendFactory(
            {
              error: `${taskEntityLabel} '${task.taskKey}' is cancelled and cannot start a new run.`,
              code: "TASK_CANCELLED",
            },
            409,
          );
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }
        if (body && typeof body === "object" && !Array.isArray(body)) {
          const rawParent = (body as Record<string, unknown>).parentRunId;
          if (typeof rawParent === "string" && rawParent.trim()) {
            const parentRun = await deps.stateStore.getRun(rawParent.trim());
            if (parentRun && authConfig.enabled && principal) {
              const parentFactoryId = await resolveRunFactoryId(parentRun);
              if (parentFactoryId !== factoryId) {
                const decision = requireFactoryAccess(parentFactoryId, "manageRuns");
                if (!decision.ok) {
                  return sendFactory({ error: decision.error, code: decision.code }, decision.status);
                }
                return sendFactory(
                  {
                    error: `Parent run '${rawParent.trim()}' belongs to a different factory.`,
                    code: "FORBIDDEN_SCOPE",
                  },
                  403,
                );
              }
            }
          }
        }
        const baseRunPrompt = [
          task.title,
          ...(task.description?.trim() ? [task.description.trim()] : []),
        ].join("\n\n");
        const runAttachmentManifest =
          task.attachments && task.attachments.length > 0
            ? formatAttachmentsManifest(task.attachments)
            : "";
        const fallbackPrompt = runAttachmentManifest
          ? `${baseRunPrompt}\n\n${runAttachmentManifest}`
          : baseRunPrompt;
        let prepared: PreparedStart;
        try {
          prepared = await prepareStartObject(body, {
            factoryId: task.factoryId,
            fallbackPrompt,
            defaultKind: "agent",
            prefix: "",
            triggerSourceDefault: "task",
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return sendFactory(
            { error: message },
            message.includes("not configured") ? 501 : 400,
          );
        }
        prepared.prompt = await redactWorkspaceText(prepared.prompt);
        if (prepared.author) prepared.author = getAuthor(prepared.author);
        await applyTaskPinnedResolution(prepared, task);
        await pinPreparedResolution(prepared);
        try {
          const started = await startPreparedRun(prepared, {
            factoryId: task.factoryId,
            task,
            sync: url.searchParams.get("sync") === "true",
          });
          return sendFactory({ run: withRunKind(started) }, 202);
        } catch (err) {
          return refusalResponse(err);
        }
      }

      const workspaceTaskSingleMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/tasks\/([^/]+)$/,
      );
      if (workspaceTaskSingleMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const blueprintRunId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const taskReadAccess = denyFactoryAccess(factoryId, "read");
        if (taskReadAccess) return taskReadAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const task = await deps.stateStore.getTask(factoryId, blueprintRunId);
        if (!task) {
          return sendFactory({ error: `${taskEntityLabel} '${blueprintRunId}' not found.` }, 404);
        }
        return sendFactory({ task });
      }

      if (workspaceTaskSingleMatch && req.method === "PATCH") {
        const factoryId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const blueprintRunId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const taskPatchAccess = denyFactoryAccess(factoryId, "manageTasks");
        if (taskPatchAccess) return taskPatchAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getTask(factoryId, blueprintRunId);
        if (!existing) {
          return sendFactory({ error: `${taskEntityLabel} '${blueprintRunId}' not found.` }, 404);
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
          linkedBlueprintRunIds?: unknown;
          linkedTaskIds?: unknown;
          prRefs?: unknown;
          attachments?: unknown;
          expectedVersion?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        const patch: TaskUpdatePatch = {};
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || !body.title.trim()) {
            return sendFactory({ error: "Field 'title' must be a non-empty string." }, 400);
          }
          patch.title = await redactWorkspaceText(body.title.trim());
        }
        if (body.description !== undefined) {
          if (body.description !== null && typeof body.description !== "string") {
            return sendFactory({ error: "Field 'description' must be a string or null." }, 400);
          }
          patch.description =
            typeof body.description === "string"
              ? await redactWorkspaceText(body.description)
              : null;
        }
        if (body.notes !== undefined) {
          if (body.notes !== null && typeof body.notes !== "string") {
            return sendFactory({ error: "Field 'notes' must be a string or null." }, 400);
          }
          patch.notes =
            typeof body.notes === "string" ? await redactWorkspaceText(body.notes) : null;
        }
        if (body.status !== undefined) {
          if (typeof body.status !== "string" || !PROJECT_TASK_STATUSES.has(body.status as TaskStatus)) {
            return sendFactory(
              {
                error:
                  "Field 'status' must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
              },
              400,
            );
          }
          patch.status = body.status as TaskStatus;
        }
        if (body.priority !== undefined) {
          if (
            typeof body.priority !== "string" ||
            !PROJECT_TASK_PRIORITIES.has(body.priority as TaskPriority)
          ) {
            return sendFactory(
              { error: "Field 'priority' must be one of: low, medium, high, urgent." },
              400,
            );
          }
          patch.priority = body.priority as TaskPriority;
        }
        if (body.parentTaskId !== undefined) {
          if (body.parentTaskId === null) {
            patch.parentTaskId = null;
          } else {
            if (typeof body.parentTaskId !== "string" || !body.parentTaskId.trim()) {
              return sendFactory(
                { error: "Field 'parentTaskId' must be a non-empty string or null." },
                400,
              );
            }
            const parent = await deps.stateStore.getTask(
              factoryId,
              body.parentTaskId.trim(),
            );
            if (!parent) {
              return sendFactory(
                {
                  error: `Parent task '${body.parentTaskId}' not found in ${legacyWorkspaceRoute ? "workspace" : "factory"} '${factoryId}'.`,
                },
                400,
              );
            }
            if (parent.id === existing.id) {
              return sendFactory({ error: `A ${legacyWorkspaceRoute ? "project task" : "task"} cannot be its own parent.` }, 400);
            }
            patch.parentTaskId = parent.id;
          }
        }
        if (body.tags !== undefined) {
          const v = validateStringArrayField(body.tags, "tags");
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          patch.tags = v.values;
        }
        let canonicalLinkedRunIds: string[] | undefined;
        if (body.linkedRunIds !== undefined) {
          const v = validateStringArrayField(body.linkedRunIds, "linkedRunIds");
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          canonicalLinkedRunIds = v.values;
        }
        const rawLegacyLinks = body.linkedBlueprintRunIds ?? body.linkedTaskIds;
        let legacyLinkedRunIds: string[] | undefined;
        if (rawLegacyLinks !== undefined) {
          const fieldName = legacyWorkspaceRoute ? "linkedTaskIds" : "linkedBlueprintRunIds";
          const v = validateStringArrayField(rawLegacyLinks, fieldName);
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          legacyLinkedRunIds = v.values;
        }
        if (canonicalLinkedRunIds !== undefined || legacyLinkedRunIds !== undefined) {
          patch.linkedRunIds =
            canonicalLinkedRunIds !== undefined
              ? mergeTaskLinks(canonicalLinkedRunIds, legacyLinkedRunIds)
              : mergeTaskLinks(
                  existing.linkedRunIds.filter((id) => id.startsWith("run-")),
                  legacyLinkedRunIds,
                );
        }
        if (body.prRefs !== undefined) {
          const v = validateProjectTaskPrRefs(body.prRefs);
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          patch.prRefs = v.prRefs;
        }
        if (body.attachments !== undefined) {
          const v = await validateAttachmentRefs(body.attachments, {
            factoryId,
            factoryLibrary: factoryLibrary ?? undefined,
            fieldName: "attachments",
          });
          if (!v.ok) return sendFactory({ error: v.error }, 400);
          patch.attachments = v.attachments;
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return sendFactory({ error: expectedVersionCheck.error }, 400);
        }

        try {
          const updated = await deps.stateStore.updateTask(
            factoryId,
            existing.id,
            patch,
            expectedVersionCheck.value,
          );
          if (!updated) {
            return sendFactory({ error: `${taskEntityLabel} '${blueprintRunId}' not found.` }, 404);
          }
          eventBus.publish({
            type: "task_updated",
            factoryId,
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
          return sendFactory({ task: updated });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getTask(factoryId, existing.id);
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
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
        const factoryId = decodeURIComponent(workspaceTaskSingleMatch[1]!);
        const blueprintRunId = decodeURIComponent(workspaceTaskSingleMatch[2]!);
        const taskDeleteAccess = denyFactoryAccess(factoryId, "manageTasks");
        if (taskDeleteAccess) return taskDeleteAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const existing = await deps.stateStore.getTask(factoryId, blueprintRunId);
        if (!existing) {
          return sendFactory({ error: `${taskEntityLabel} '${blueprintRunId}' not found.` }, 404);
        }

        let expectedVersion: number | undefined;
        const queryCheck = parseExpectedVersionQuery(url.searchParams.get("expectedVersion"));
        if (!queryCheck.ok) return sendFactory({ error: queryCheck.error }, 400);
        expectedVersion = queryCheck.value;

        if (expectedVersion === undefined && req.headers.get("content-type")?.includes("application/json")) {
          const text = await req.text();
          if (text.trim()) {
            let body: { expectedVersion?: unknown };
            try {
              body = JSON.parse(text) as typeof body;
            } catch {
              return sendFactory({ error: "Invalid JSON body." }, 400);
            }
            const bodyCheck = parseExpectedVersionField(body.expectedVersion);
            if (!bodyCheck.ok) return sendFactory({ error: bodyCheck.error }, 400);
            expectedVersion = bodyCheck.value;
          }
        }

        try {
          const deleted = await deps.stateStore.deleteTask(
            factoryId,
            existing.id,
            expectedVersion,
          );
          if (!deleted) {
            return sendFactory({ error: `${taskEntityLabel} '${blueprintRunId}' not found.` }, 404);
          }
          eventBus.publish({
            type: "task_updated",
            factoryId,
            payload: {
              action: "deleted",
              id: existing.id,
              taskKey: existing.taskKey,
              version: existing.version,
            },
          });
          return sendFactory({ deleted: true, id: existing.id, taskKey: existing.taskKey });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getTask(factoryId, existing.id);
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                currentVersion: err.currentVersion,
                ...(current ? { task: current } : {}),
              },
              409,
            );
          }
          throw err;
        }
      }

      // === Workspace Library Documents (/api/v1/factories/:id/documents) ===
      const workspaceDocContentMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/documents\/content$/,
      );
      if (workspaceDocContentMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceDocContentMatch[1]!);
        const docReadAccess = denyFactoryAccess(factoryId, "read");
        if (docReadAccess) return docReadAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (!factoryLibrary) {
          return sendFactory({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        const pathParam = url.searchParams.get("path");
        const idParam = url.searchParams.get("id");
        const versionRaw = url.searchParams.get("version");
        let version: number | undefined;
        if (versionRaw !== null && versionRaw.trim() !== "") {
          const parsed = Number(versionRaw);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            return sendFactory(
              { error: "Query parameter 'version' must be a positive integer." },
              400,
            );
          }
          version = parsed;
        }

        try {
          const result = await factoryLibrary.readDocument(factoryId, {
            ...(pathParam !== null ? { path: pathParam } : {}),
            ...(idParam !== null ? { id: idParam } : {}),
            ...(version !== undefined ? { version } : {}),
          });
          if (!result) {
            return sendFactory({ error: "Library document not found." }, 404);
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
                ...(legacyWorkspaceRoute
                  ? {
                      Deprecation: "true",
                      Link: `<${factoryApiPath}>; rel="successor-version"`,
                    }
                  : {}),
              },
            });
          }

          return sendFactory(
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
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      const workspaceDocRevisionsMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/documents\/([^/]+)\/revisions$/,
      );
      if (workspaceDocRevisionsMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceDocRevisionsMatch[1]!);
        const docId = decodeURIComponent(workspaceDocRevisionsMatch[2]!);
        const revisionsAccess = denyFactoryAccess(factoryId, "read");
        if (revisionsAccess) return revisionsAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        const document = await deps.stateStore.getLibraryDocument(factoryId, docId);
        if (!document) {
          return sendFactory({ error: `Library document '${docId}' not found.` }, 404);
        }
        const limit = clampQueryLimit(url.searchParams.get("limit"), 50, 200);
        const revisions = await deps.stateStore.listLibraryDocumentRevisions(factoryId, docId, {
          limit,
        });
        return sendFactory({ document, revisions });
      }

      const workspaceDocRollbackMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/documents\/([^/]+)\/rollback$/,
      );
      if (workspaceDocRollbackMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceDocRollbackMatch[1]!);
        const docId = decodeURIComponent(workspaceDocRollbackMatch[2]!);
        const rollbackAccess = denyFactoryAccess(factoryId, "manageLibrary");
        if (rollbackAccess) return rollbackAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (!factoryLibrary) {
          return sendFactory({ error: "ArtifactStore is not configured on this server." }, 501);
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
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        if (
          typeof body.targetVersion !== "number" ||
          !Number.isInteger(body.targetVersion) ||
          body.targetVersion <= 0
        ) {
          return sendFactory(
            { error: "Field 'targetVersion' must be a positive integer." },
            400,
          );
        }
        if (body.summary !== undefined && typeof body.summary !== "string") {
          return sendFactory({ error: "Field 'summary' must be a string." }, 400);
        }
        if (body.authorRunId !== undefined && typeof body.authorRunId !== "string") {
          return sendFactory({ error: "Field 'authorRunId' must be a string." }, 400);
        }

        const authorKind = (body.authorKind ?? "human") as LibraryDocumentAuthorKind;
        if (typeof authorKind !== "string" || !PROJECT_DOCUMENT_AUTHOR_KINDS.has(authorKind)) {
          return sendFactory(
            { error: "Field 'authorKind' must be one of: human, manager, foreman (legacy), worker." },
            400,
          );
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return sendFactory({ error: expectedVersionCheck.error }, 400);
        }

        if (body.expectedEtag !== undefined && typeof body.expectedEtag !== "string") {
          return sendFactory({ error: "Field 'expectedEtag' must be a string." }, 400);
        }
        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        const bodyEtag =
          typeof body.expectedEtag === "string"
            ? parseIfMatchHeader(body.expectedEtag)
            : undefined;
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return sendFactory(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        try {
          const redactors = await getWorkspaceRedactors();
          const result = await factoryLibrary.rollbackDocument({
            factoryId,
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
            return sendFactory(
              {
                error: `Library document '${docId}' or revision ${body.targetVersion} not found.`,
              },
              404,
            );
          }

          eventBus.publish({
            type: "library_document_updated",
            factoryId,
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

          return sendFactory(
            { document: result.document, revision: result.revision },
            200,
            { etag: `"${result.document.etag}"` },
          );
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getLibraryDocument(factoryId, docId);
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      const workspaceAttachmentsMatch = factoryApiPath.match(
        /^\/api\/v1\/factories\/([^/]+)\/attachments$/,
      );
      if (workspaceAttachmentsMatch && req.method === "POST") {
        const factoryId = decodeURIComponent(workspaceAttachmentsMatch[1]!);
        const attachmentWriteAccess = denyFactoryAccess(factoryId, "manageLibrary");
        if (attachmentWriteAccess) return attachmentWriteAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (workspace.status === "archived") {
          return sendFactory(
            { error: `Cannot upload attachments to an archived ${entityLabel.toLowerCase()}.` },
            409,
          );
        }
        if (!factoryLibrary) {
          return sendFactory({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        let body: { filename?: unknown; contentType?: unknown; dataBase64?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }
        if (typeof body.filename !== "string" || !body.filename.trim()) {
          return sendFactory({ error: "Field 'filename' is required." }, 400);
        }
        const filename = body.filename.trim();
        if (filename.length > 255 || /[\x00-\x1f\x7f]/.test(filename)) {
          return sendFactory(
            { error: "Field 'filename' must be at most 255 characters without control characters." },
            400,
          );
        }
        if (!isAllowedAttachmentContentType(body.contentType)) {
          return sendFactory(
            {
              error:
                "Field 'contentType' must be one of: image/png, image/jpeg, image/webp, image/gif.",
            },
            400,
          );
        }
        const contentType = body.contentType;
        if (typeof body.dataBase64 !== "string" || !body.dataBase64.trim()) {
          return sendFactory({ error: "Field 'dataBase64' is required." }, 400);
        }
        const compactBase64 = body.dataBase64.replace(/\s+/g, "");
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compactBase64) || compactBase64.length % 4 !== 0) {
          return sendFactory({ error: "Field 'dataBase64' must be valid base64." }, 400);
        }
        const bytes = new Uint8Array(Buffer.from(compactBase64, "base64"));
        if (bytes.byteLength === 0) {
          return sendFactory({ error: "Attachment data is empty." }, 400);
        }
        if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          return sendFactory(
            { error: `Attachment exceeds the ${MAX_ATTACHMENT_BYTES}-byte (2 MiB) limit.` },
            400,
          );
        }

        const extension = attachmentExtensionForContentType(contentType);
        const path = `media/attachments/${randomUUID()}.${extension}`;
        try {
          const redactors = await getWorkspaceRedactors();
          const result = await factoryLibrary.writeDocument({
            factoryId,
            path,
            content: bytes,
            contentType,
            authorKind: "human",
            redactor: redactors,
          });
          eventBus.publish({
            type: "library_document_updated",
            factoryId,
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
          const attachment: AttachmentRef = {
            path: result.document.path,
            contentType,
            sizeBytes: result.document.sizeBytes,
            filename,
          };
          return sendFactory({ attachment }, 201);
        } catch (err) {
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      const workspaceDocsMatch = factoryApiPath.match(/^\/api\/v1\/factories\/([^/]+)\/documents$/);
      if (workspaceDocsMatch && req.method === "GET") {
        const factoryId = decodeURIComponent(workspaceDocsMatch[1]!);
        const docsReadAccess = denyFactoryAccess(factoryId, "read");
        if (docsReadAccess) return docsReadAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }

        const prefixRaw = url.searchParams.get("prefix") ?? undefined;
        const limit = clampQueryLimit(url.searchParams.get("limit"), 100, 200);
        const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
        if (!cursorCheck.ok) return sendFactory({ error: cursorCheck.error }, 400);
        try {
          const prefix = normalizeFactoryLibraryPrefix(prefixRaw);
          const documents = await deps.stateStore.listLibraryDocuments(factoryId, {
            ...(prefix !== undefined ? { prefix } : {}),
            ...(cursorCheck.cursor ? { cursor: cursorCheck.cursor } : {}),
            limit: limit + 1,
          });
          const { page, nextCursor } = splitPage(documents, limit, cursorOfPath);
          return sendFactory({ documents: page, ...(nextCursor ? { nextCursor } : {}) });
        } catch (err) {
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      if (workspaceDocsMatch && req.method === "PUT") {
        const factoryId = decodeURIComponent(workspaceDocsMatch[1]!);
        const docWriteAccess = denyFactoryAccess(factoryId, "manageLibrary");
        if (docWriteAccess) return docWriteAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (!factoryLibrary) {
          return sendFactory({ error: "ArtifactStore is not configured on this server." }, 501);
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
          ifNotExists?: unknown;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return sendFactory({ error: "Invalid JSON body." }, 400);
        }

        if (typeof body.path !== "string" || !body.path) {
          return sendFactory({ error: "Field 'path' is required." }, 400);
        }
        if (typeof body.content !== "string") {
          return sendFactory({ error: "Field 'content' must be a string." }, 400);
        }
        const ifNotExistsCheck = parseIfNotExistsFlag(body.ifNotExists, url);
        if (!ifNotExistsCheck.ok) return sendFactory({ error: ifNotExistsCheck.error }, 400);
        const encoding = body.encoding ?? "utf-8";
        if (encoding !== "utf-8" && encoding !== "base64") {
          return sendFactory(
            { error: "Field 'encoding' must be either 'utf-8' or 'base64'." },
            400,
          );
        }
        if (body.contentType !== undefined && typeof body.contentType !== "string") {
          return sendFactory({ error: "Field 'contentType' must be a string." }, 400);
        }
        if (body.summary !== undefined && typeof body.summary !== "string") {
          return sendFactory({ error: "Field 'summary' must be a string." }, 400);
        }
        if (body.authorRunId !== undefined && typeof body.authorRunId !== "string") {
          return sendFactory({ error: "Field 'authorRunId' must be a string." }, 400);
        }

        const authorKind = (body.authorKind ?? "human") as LibraryDocumentAuthorKind;
        if (typeof authorKind !== "string" || !PROJECT_DOCUMENT_AUTHOR_KINDS.has(authorKind)) {
          return sendFactory(
            { error: "Field 'authorKind' must be one of: human, manager, foreman (legacy), worker." },
            400,
          );
        }

        const expectedVersionCheck = parseExpectedVersionField(body.expectedVersion);
        if (!expectedVersionCheck.ok) {
          return sendFactory({ error: expectedVersionCheck.error }, 400);
        }

        if (body.expectedEtag !== undefined && typeof body.expectedEtag !== "string") {
          return sendFactory({ error: "Field 'expectedEtag' must be a string." }, 400);
        }
        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        const bodyEtag =
          typeof body.expectedEtag === "string"
            ? parseIfMatchHeader(body.expectedEtag)
            : undefined;
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return sendFactory(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        const payloadContent: string | Uint8Array =
          encoding === "base64" ? new Uint8Array(Buffer.from(body.content, "base64")) : body.content;

        if (ifNotExistsCheck.value) {
          try {
            const normalizedPath = normalizeFactoryLibraryPath(body.path);
            const existing = await factoryLibrary.readDocument(factoryId, { path: normalizedPath });
            if (existing) {
              return sendFactory(
                {
                  document: existing.document,
                  ...(existing.revision ? { revision: existing.revision } : {}),
                  content: existing.isText
                    ? existing.text!
                    : Buffer.from(existing.content).toString("base64"),
                  encoding: existing.isText ? "utf-8" : "base64",
                  existing: true,
                },
                200,
                { etag: `"${existing.document.etag}"` },
              );
            }
          } catch (err) {
            if (err instanceof FactoryLibraryError) {
              return sendFactory(
                {
                  error: err.message,
                  code: conflictCodeFor(err.code),
                  ...(err.details ? { details: err.details } : {}),
                },
                err.status,
              );
            }
            throw err;
          }
        }

        try {
          const redactors = await getWorkspaceRedactors();
          const result = await factoryLibrary.writeDocument({
            factoryId,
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
            type: "library_document_updated",
            factoryId,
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

          return sendFactory(
            {
              document: result.document,
              revision: result.revision,
              created: result.created,
              existing: false,
            },
            result.created ? 201 : 200,
            { etag: `"${result.document.etag}"` },
          );
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = await deps.stateStore.getLibraryDocumentByPath(factoryId, body.path);
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                ...(err.details ? { details: err.details } : {}),
              },
              err.status,
            );
          }
          throw err;
        }
      }

      if (workspaceDocsMatch && req.method === "DELETE") {
        const factoryId = decodeURIComponent(workspaceDocsMatch[1]!);
        const docDeleteAccess = denyFactoryAccess(factoryId, "manageLibrary");
        if (docDeleteAccess) return docDeleteAccess;
        const workspace = await deps.stateStore.getFactory(factoryId);
        if (!workspace) {
          return sendFactory({ error: `${entityLabel} '${factoryId}' not found.` }, 404);
        }
        if (!factoryLibrary) {
          return sendFactory({ error: "ArtifactStore is not configured on this server." }, 501);
        }

        let targetPath = url.searchParams.get("path") ?? undefined;
        let targetId = url.searchParams.get("id") ?? undefined;
        const queryVersionCheck = parseExpectedVersionQuery(url.searchParams.get("expectedVersion"));
        if (!queryVersionCheck.ok) return sendFactory({ error: queryVersionCheck.error }, 400);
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
              return sendFactory({ error: "Invalid JSON body." }, 400);
            }
            if (body.path !== undefined) {
              if (typeof body.path !== "string") {
                return sendFactory({ error: "Field 'path' must be a string." }, 400);
              }
              targetPath ??= body.path;
            }
            if (body.id !== undefined) {
              if (typeof body.id !== "string") {
                return sendFactory({ error: "Field 'id' must be a string." }, 400);
              }
              targetId ??= body.id;
            }
            if (expectedVersion === undefined) {
              const bodyVersionCheck = parseExpectedVersionField(body.expectedVersion);
              if (!bodyVersionCheck.ok) return sendFactory({ error: bodyVersionCheck.error }, 400);
              expectedVersion = bodyVersionCheck.value;
            }
            if (body.expectedEtag !== undefined) {
              if (typeof body.expectedEtag !== "string") {
                return sendFactory({ error: "Field 'expectedEtag' must be a string." }, 400);
              }
              bodyEtag = parseIfMatchHeader(body.expectedEtag);
            }
          }
        }

        const ifMatch = parseIfMatchHeader(req.headers.get("if-match"));
        if (ifMatch && bodyEtag && ifMatch !== bodyEtag) {
          return sendFactory(
            { error: "Conflicting 'If-Match' header and 'expectedEtag' body values." },
            400,
          );
        }
        const expectedEtag = ifMatch ?? bodyEtag;

        try {
          const deleted = await factoryLibrary.deleteDocument(
            factoryId,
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
            return sendFactory({ error: "Library document not found." }, 404);
          }

          eventBus.publish({
            type: "library_document_updated",
            factoryId,
            payload: {
              action: "deleted",
              id: deleted.id,
              path: deleted.path,
              version: deleted.version,
              etag: deleted.etag,
            },
          });
          return sendFactory({ deleted: true, document: deleted });
        } catch (err) {
          if (err instanceof VersionConflictError) {
            const current = targetId
              ? await deps.stateStore.getLibraryDocument(factoryId, targetId)
              : targetPath
                ? await deps.stateStore.getLibraryDocumentByPath(factoryId, targetPath)
                : null;
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
                currentVersion: err.currentVersion,
                currentEtag: err.currentEtag,
                ...(current ? { document: current } : {}),
              },
              409,
            );
          }
          if (err instanceof FactoryLibraryError) {
            return sendFactory(
              {
                error: err.message,
                code: conflictCodeFor(err.code),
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
      const kindParam = url.searchParams.get("kind");
      const kindFilter = kindParam === null || kindParam.trim() === "" ? "agent" : kindParam.trim();
      if (kindFilter !== "agent" && kindFilter !== "blueprint" && kindFilter !== "all") {
        return jsonResponse(
          { error: "Query parameter 'kind' must be one of: agent, blueprint, all." },
          400,
        );
      }
      const statusParam = url.searchParams.get("status");
      const statuses = statusParam
        ? statusParam.split(",").map((value) => value.trim()).filter(Boolean)
        : undefined;
      const harnessParam = url.searchParams.get("harness");
      const parentRunIdParam = url.searchParams.get("parentRunId");
      const standaloneParam = url.searchParams.get("standalone");
      const factoryIdParam =
        url.searchParams.get("factoryId") ?? url.searchParams.get("workspaceId") ?? undefined;
      const taskIdParam = url.searchParams.get("taskId") ?? undefined;
      const limitParam = Number(url.searchParams.get("limit") ?? 50);
      const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(Math.floor(limitParam), 500)) : 50;
      const scoped = authConfig.enabled && principal !== null;
      if (scoped && factoryIdParam) {
        const decision = requireFactoryAccess(factoryIdParam, "read");
        if (!decision.ok) return authFailure(decision);
      }
      if (scoped && parentRunIdParam) {
        const parentTarget = await resolveRunTarget(parentRunIdParam);
        if (parentTarget) {
          const decision = requireFactoryAccess(await resolveRunTargetFactoryId(parentTarget), "read");
          if (!decision.ok) return authFailure(decision);
        }
      }

      let filterTask: TaskRecord | null = null;
      if (taskIdParam) {
        const resolvedTask = await resolveBoardTaskForRun(taskIdParam, factoryIdParam);
        if ("error" in resolvedTask) {
          return jsonResponse({ error: resolvedTask.error }, 400);
        }
        if (scoped) {
          const decision = requireFactoryAccess(resolvedTask.task.factoryId, "read");
          if (!decision.ok) return authFailure(decision);
        }
        filterTask = resolvedTask.task;
      }

      const cursorCheck = parseListCursor(url.searchParams.get("cursor"));
      if (!cursorCheck.ok) return jsonResponse({ error: cursorCheck.error }, 400);
      const cursor = cursorCheck.cursor;

      const agentRuns: Record<string, unknown>[] = [];
      let agentNextCursor: string | undefined;
      if (kindFilter === "agent" || kindFilter === "all") {
        if (!(standaloneParam === "true" && kindFilter === "all")) {
          const deepList = Boolean(repoParam || filterTask);
          let runs = await deps.stateStore.listRuns({
            ...(statuses
              ? { status: statuses as RunStatus[] }
              : {}),
            ...(harnessParam ? { harnessType: harnessParam } : {}),
            ...(parentRunIdParam ? { parentRunId: parentRunIdParam } : {}),
            ...(standaloneParam === "true" ? { standaloneOnly: true } : {}),
            ...(!scoped && factoryIdParam ? { factoryId: factoryIdParam } : {}),
            ...(cursor ? { cursor } : {}),
            limit: deepList ? REPO_FILTER_DEPTH : scoped ? Math.max(limit + 1, 500) : limit + 1,
          });
          if (scoped) {
            const cache = new Map<string, string | undefined>();
            const filtered: RunRecord[] = [];
            for (const run of runs) {
              const runFactoryId = await resolveRunFactoryId(run, cache);
              if (factoryIdParam) {
                if (runFactoryId === factoryIdParam) filtered.push(run);
              } else if (isFactoryInScope(principal, runFactoryId)) {
                filtered.push(run);
              }
            }
            runs = filtered;
          }
          if (filterTask) {
            const linkedTask = filterTask;
            runs = runs.filter(
              (run) =>
                linkedTask.linkedRunIds.includes(run.id) ||
                readRunTaskLink(run.inputs) === linkedTask.id ||
                readRunTaskLink(run.inputs) === linkedTask.taskKey,
            );
          }
          if (repoParam) {
            runs = await keepWithRepo(repoParam, runs, (run) => run.repoSpec);
          }
          if (kindFilter === "all") {
            for (const run of runs.slice(0, limit + 1)) agentRuns.push(agentRunSummary(run));
          } else {
            const { page, nextCursor } = splitPage(runs, limit, cursorOfUpdated);
            agentNextCursor = nextCursor;
            for (const run of page) agentRuns.push(agentRunSummary(run));
          }
        }
      }

      const blueprintRuns: Record<string, unknown>[] = [];
      let blueprintNextCursor: string | undefined;
      const blueprintGraphs: Record<string, BlueprintGraphPayload> = {};
      if (kindFilter === "blueprint" || kindFilter === "all") {
        const includeBlueprints = !(standaloneParam === "true");
        if (includeBlueprints) {
          const needDeepList = Boolean(repoParam || filterTask);
          const fetchLimit = needDeepList
            ? REPO_FILTER_DEPTH
            : factoryIdParam
              ? limit + 1
              : scoped
                ? Math.max(limit + 1, 500)
                : limit + 1;
          let tasks = factoryIdParam && !needDeepList
            ? await deps.stateStore.listBlueprintRunsForFactory(factoryIdParam, fetchLimit, cursor)
            : await deps.stateStore.listBlueprintRuns(fetchLimit, cursor);
          if (!scoped && (!factoryIdParam || needDeepList)) {
            if (factoryIdParam) {
              tasks = tasks.filter((task) => task.factoryId === factoryIdParam);
            }
          }
          if (scoped) {
            const cache = new Map<string, string | undefined>();
            const filtered: BlueprintRunRecord[] = [];
            for (const task of tasks) {
              const taskFactoryId = await resolveBlueprintRunFactoryId(task, cache);
              if (factoryIdParam) {
                if (taskFactoryId === factoryIdParam) filtered.push(task);
              } else if (isFactoryInScope(principal, taskFactoryId)) {
                filtered.push(task);
              }
            }
            tasks = filtered;
          }
          if (statuses && statuses.length > 0) {
            const allowed = new Set(statuses);
            tasks = tasks.filter((task) => allowed.has(task.status));
          }
          if (filterTask) {
            const linkedTask = filterTask;
            tasks = tasks.filter(
              (task) =>
                linkedTask.linkedRunIds.includes(task.id) ||
                readBlueprintRunTaskLink(task.triggerPayload) === linkedTask.id ||
                readBlueprintRunTaskLink(task.triggerPayload) === linkedTask.taskKey,
            );
          }
          if (repoParam) {
            const getRepo = (task: BlueprintRunRecord) =>
              task.triggerPayload?._repo as RunRepoSpec | undefined;
            tasks = await keepWithRepo(repoParam, tasks, getRepo);
          }
          if (kindFilter === "all") {
            tasks = tasks.slice(0, limit + 1);
          } else {
            const { page, nextCursor } = splitPage(tasks, limit, cursorOfUpdated);
            tasks = page;
            blueprintNextCursor = nextCursor;
          }
          const items = await Promise.all(tasks.map((task) => buildBlueprintRunListItem(task)));
          for (const item of items) blueprintRuns.push(blueprintRunSummaryFromItem(item));
          for (const task of tasks) {
            if (!task.definitionSource || Object.hasOwn(blueprintGraphs, task.snapshotId)) continue;
            const graph = await getSavedGraph(task.snapshotId);
            if (graph) blueprintGraphs[task.snapshotId] = graph;
          }
        }
      }

      if (kindFilter === "agent") {
        return jsonResponse({
          runs: agentRuns,
          ...(agentNextCursor ? { nextCursor: agentNextCursor } : {}),
        });
      }
      if (kindFilter === "blueprint") {
        return jsonResponse({
          runs: blueprintRuns,
          blueprints: blueprintGraphs,
          ...(blueprintNextCursor ? { nextCursor: blueprintNextCursor } : {}),
        });
      }
      const combined = [...agentRuns, ...blueprintRuns].sort((a, b) => {
        const aTime = String(a.updatedAt ?? a.createdAt ?? "");
        const bTime = String(b.updatedAt ?? b.createdAt ?? "");
        const timeCmp = bTime.localeCompare(aTime);
        if (timeCmp !== 0) return timeCmp;
        return String(b.id ?? "").localeCompare(String(a.id ?? ""));
      });
      const { page: combinedPage, nextCursor: combinedNextCursor } = splitPage(
        combined,
        limit,
        (item) =>
          cursorOfUpdated({
            id: String(item.id ?? ""),
            ...(item.updatedAt !== undefined ? { updatedAt: String(item.updatedAt) } : {}),
            ...(item.createdAt !== undefined ? { createdAt: String(item.createdAt) } : {}),
          }),
      );
      return jsonResponse({
        runs: combinedPage,
        blueprints: blueprintGraphs,
        ...(combinedNextCursor ? { nextCursor: combinedNextCursor } : {}),
      });
    }

    if (pathname === "/api/v1/runs" && req.method === "POST") {
      let body: {
        kind?: unknown;
        prompt?: unknown;
        title?: unknown;
        worker?: unknown;
        harness?: unknown;
        model?: unknown;
        reasoningLevel?: unknown;
        runner?: unknown;
        repo?: unknown;
        triggerSource?: unknown;
        externalRef?: unknown;
        parentRunId?: unknown;
        author?: unknown;
        factory?: unknown;
        factoryId?: unknown;
        taskId?: unknown;
        projectTaskId?: unknown;
        taskKey?: unknown;
        startStage?: unknown;
        budget?: unknown;
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        (body.kind === undefined || body.kind === "agent") &&
        !deps.runEngine
      ) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      const rawTaskRef = body.taskId ?? body.projectTaskId ?? body.taskKey;
      if (rawTaskRef !== undefined && (typeof rawTaskRef !== "string" || !rawTaskRef.trim())) {
        return jsonResponse({ error: "Field 'taskId' must be a non-empty string." }, 400);
      }
      if (body.factoryId !== undefined && (typeof body.factoryId !== "string" || !body.factoryId.trim())) {
        return jsonResponse({ error: "Field 'factoryId' must be a non-empty string." }, 400);
      }
      const requestedFactoryId =
        typeof body.factoryId === "string" && body.factoryId.trim()
          ? body.factoryId.trim()
          : undefined;
      const scoped = authConfig.enabled && principal !== null;
      if (scoped && requestedFactoryId) {
        const decision = requireFactoryAccess(requestedFactoryId, "manageRuns");
        if (!decision.ok) return authFailure(decision);
      }
      let linkedTask: TaskRecord | null = null;
      let effectiveFactoryId = requestedFactoryId;
      if (typeof rawTaskRef === "string" && rawTaskRef.trim()) {
        const found = await resolveBoardTaskForRun(rawTaskRef.trim(), requestedFactoryId);
        if ("error" in found) return jsonResponse({ error: found.error }, 400);
        linkedTask = found.task;
        effectiveFactoryId = found.factoryId;
      }
      if (
        !effectiveFactoryId &&
        authConfig.enabled &&
        principal &&
        !isFactoryScopedPrincipal(principal)
      ) {
        const accessible = Object.keys(principal.factoryRoles ?? {});
        if (accessible.length === 1) effectiveFactoryId = accessible[0];
      }
      if (typeof body.parentRunId === "string" && body.parentRunId.trim()) {
        const parentRun = await deps.stateStore.getRun(body.parentRunId.trim());
        if (parentRun) {
          const parentFactoryId = await resolveRunFactoryId(parentRun);
          if (scoped && parentFactoryId) {
            const parentAccess = requireFactoryAccess(parentFactoryId, "manageRuns");
            if (!parentAccess.ok) return authFailure(parentAccess);
          }
          if (parentFactoryId && effectiveFactoryId && parentFactoryId !== effectiveFactoryId) {
            return jsonResponse(
              {
                error: `Parent run '${body.parentRunId.trim()}' belongs to a different factory than '${effectiveFactoryId}'.`,
                code: "INVALID_PARENT_FACTORY",
              },
              400,
            );
          }
          if (!effectiveFactoryId && parentFactoryId) effectiveFactoryId = parentFactoryId;
        }
      }
      if (scoped) {
        if (!effectiveFactoryId) {
          return jsonResponse(
            {
              error:
                "Factory-scoped keys must supply 'factoryId' (or a task or parent run in an allowed factory) when starting a run.",
              code: "FORBIDDEN_SCOPE",
            },
            403,
          );
        }
        const decision = requireFactoryAccess(effectiveFactoryId, "manageRuns");
        if (!decision.ok) return authFailure(decision);
      }

      let prepared: PreparedStart;
      try {
        prepared = await prepareStartObject(body, {
          ...(effectiveFactoryId ? { factoryId: effectiveFactoryId } : {}),
          defaultKind: "agent",
          prefix: "",
          triggerSourceDefault: "api",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse(
          { error: message, ...(err instanceof RepoFactoryRefusedError ? { code: "REPO_FACTORY_REFUSED", problems: err.problems } : {}) },
          message.includes("not configured") ? 501 : 400,
        );
      }

      prepared.author = getAuthor(prepared.author);
      await applyTaskPinnedResolution(prepared, linkedTask);
      await pinPreparedResolution(prepared);
      const sync = url.searchParams.get("sync") === "true";
      try {
        const started = await startPreparedRun(prepared, {
          ...(effectiveFactoryId ? { factoryId: effectiveFactoryId } : {}),
          ...(linkedTask ? { task: linkedTask } : {}),
          sync,
        });
        if (sync && started.kind === "agent") {
          const messages = await deps.stateStore.listRunMessages(started.run.id);
          return jsonResponse(
            { run: withRunKind(started), kind: started.kind, messages },
            201,
          );
        }
        if (sync) {
          return jsonResponse({ run: withRunKind(started), kind: started.kind }, 201);
        }
        return jsonResponse({ run: withRunKind(started), kind: started.kind }, 202);
      } catch (err) {
        return refusalResponse(err);
      }
    }

    const runDetailMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (runDetailMatch && req.method === "GET") {
      const runId = decodeURIComponent(runDetailMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
      if (!access.ok) return authFailure(access);
      if (target.kind === "blueprint") {
        const detail = await blueprintRunDetailData(target.run);
        return jsonResponse({ kind: "blueprint", ...detail });
      }
      const run = target.run;
      const [messages, events, scores, missingScores, children, mailbox, questions, subagents, workflowJobs] =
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
          buildWorkflowJobsForRun(deps.stateStore, runId, deps.secretRedactor),
        ]);
      const runPayload =
        subagents.length > 0
          ? { ...run, kind: "agent", outputs: { ...(run.outputs ?? {}), inlineSubagents: subagents } }
          : { ...run, kind: "agent" };
      return jsonResponse({
        kind: "agent",
        run: runPayload,
        messages,
        eventsCount: events.length,
        scores,
        missingScores,
        children,
        subagents,
        mailbox,
        questions,
        workflowJobs,
      });
    }

    const runFactoryMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/factory$/);
    if (runFactoryMatch && req.method === "GET") {
      const runId = decodeURIComponent(runFactoryMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const targetFactoryId = await resolveRunTargetFactoryId(target);
      const access = requireFactoryAccess(targetFactoryId, "read");
      if (!access.ok) return authFailure(access);
      if (target.kind === "blueprint") {
        const task = target.run;
        const snapshot = await deps.stateStore.getSnapshot(task.snapshotId);
        if (!snapshot) {
          return jsonResponse({ error: `Factory snapshot '${task.snapshotId}' not found.` }, 404);
        }
        const filesAvailable = Array.isArray(snapshot.files) && snapshot.files.length > 0;
        const edit = buildEditMeta(task.definitionSource, filesAvailable, principal, targetFactoryId);
        return jsonResponse(
          buildRunFactoryPayload(
            snapshot,
            task.definitionSource,
            currentFactory,
            edit,
            task.factoryResolution,
          ),
        );
      }
      const run = target.run;
      const task = run.blueprintRunId ? await deps.stateStore.getBlueprintRun(run.blueprintRunId) : null;
      const snapshotId = run.factorySnapshotId ?? task?.snapshotId;
      const definitionSource = run.definitionSource ?? task?.definitionSource;
      const resolution = run.factoryResolution ?? task?.factoryResolution;
      const snapshot = snapshotId ? await deps.stateStore.getSnapshot(snapshotId) : null;
      if (snapshot) {
        const filesAvailable = Array.isArray(snapshot.files) && snapshot.files.length > 0;
        const edit = buildEditMeta(definitionSource, filesAvailable, principal, targetFactoryId);
        return jsonResponse(
          buildRunFactoryPayload(snapshot, definitionSource, currentFactory, edit, resolution),
        );
      }
      if (!definitionSource && !snapshotId) {
        const files = currentFactory.rootDir
          ? collectFactorySourceFiles(currentFactory.rootDir, currentFactory)
          : [];
        return jsonResponse({
          snapshotId: "current",
          sourceKind: "server",
          ...(run.factoryResolution ? { resolution: run.factoryResolution } : {}),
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
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageFactory");
      if (!access.ok) return authFailure(access);
      if (target.kind === "blueprint") {
        const snapshot = await deps.stateStore.getSnapshot(target.run.snapshotId);
        if (!snapshot) {
          return jsonResponse(
            {
              ok: false,
              code: "not_repo_factory",
              error: "Only runs using a repository's factory can be edited as a pull request.",
            },
            400,
          );
        }
        return handleRunFactoryAction(
          { snapshot, ...(target.run.definitionSource ? { definitionSource: target.run.definitionSource } : {}) },
          action,
          req,
          principal,
        );
      }
      const run = target.run;
      const task = run.blueprintRunId ? await deps.stateStore.getBlueprintRun(run.blueprintRunId) : null;
      const snapshotId = run.factorySnapshotId ?? task?.snapshotId;
      const definitionSource = run.definitionSource ?? task?.definitionSource;
      const snapshot = snapshotId ? await deps.stateStore.getSnapshot(snapshotId) : null;
      if (!snapshot) {
        if (!definitionSource) {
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
        { snapshot, ...(definitionSource ? { definitionSource } : {}) },
        action,
        req,
        principal,
      );
    }

    const runEventsMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/events$/);
    if (runEventsMatch && req.method === "GET") {
      const runId = decodeURIComponent(runEventsMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
      if (!access.ok) return authFailure(access);

      const afterSeqParam = url.searchParams.get("afterSeq");
      const afterSeq = afterSeqParam !== null ? Number(afterSeqParam) : undefined;
      const events =
        target.kind === "agent"
          ? await deps.stateStore.listEvents({
              runId,
              ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
            })
          : await deps.stateStore.listEvents({
              blueprintRunId: runId,
              ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
            });
      return jsonResponse({ events });
    }

    const runStreamMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/stream$/);
    if (runStreamMatch && req.method === "GET") {
      const runId = decodeURIComponent(runStreamMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
      if (!access.ok) return authFailure(access);

      const headerLastId = req.headers.get("last-event-id");
      const afterSeqRaw = url.searchParams.get("afterSeq") ?? headerLastId;
      const afterSeq = afterSeqRaw !== null ? Number(afterSeqRaw) : undefined;
      const backlog =
        target.kind === "agent"
          ? await deps.stateStore.listEvents({
              runId,
              ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
            })
          : await deps.stateStore.listEvents({
              blueprintRunId: runId,
              ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
            });

      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (msg: LiveStreamMessage) => {
            if (target.kind === "agent") {
              if (msg.runId && msg.runId !== runId) return;
            } else if (msg.blueprintRunId !== runId && msg.runId !== runId) {
              return;
            }
            const idLine = msg.seq !== undefined ? `id: ${msg.seq}\n` : "";
            const payload = `${idLine}event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
            controller.enqueue(encoder.encode(payload));
          };

          send({
            type: "connected",
            ...(target.kind === "blueprint" ? { blueprintRunId: runId, runId } : { runId }),
            payload: { runId, kind: target.kind, status: target.run.status },
            ts: new Date().toISOString(),
          });

          // Replay persisted events so clients never miss tokens/tool calls
          for (const ev of backlog) {
            send({
              type: "event",
              runId,
              ...(target.kind === "blueprint" ? { blueprintRunId: runId } : {}),
              seq: ev.seq,
              payload: ev.event,
              ts: ev.ts,
            });
          }

          unsubscribe = eventBus.subscribe((msg) => {
            if (target.kind === "agent") {
              if (msg.runId !== runId) return;
            } else if (msg.blueprintRunId !== runId && msg.runId !== runId) {
              return;
            }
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
      const runId = decodeURIComponent(runDiffMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
      if (!access.ok) return authFailure(access);
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      let stageRunId = runId;
      if (target.kind === "blueprint") {
        const selectedParam = url.searchParams.get("runId") ?? url.searchParams.get("stageRunId") ?? undefined;
        const selected = await selectBlueprintStageRun(target.run, selectedParam);
        if ("error" in selected) {
          return jsonResponse(
            { error: selected.error, ...(selected.runIds ? { runIds: selected.runIds } : {}) },
            selected.status,
          );
        }
        if (!selected.run) {
          return jsonResponse({
            runId,
            snapshotKey: null,
            stats: { filesChanged: 0, insertions: 0, deletions: 0 },
            unifiedDiff: "",
            untrackedFiles: [],
          });
        }
        stageRunId = selected.run.id;
      }

      const diff = await deps.runEngine.getRunDiff(stageRunId);
      if (!diff) {
        return jsonResponse({
          runId: stageRunId,
          ...(target.kind === "blueprint" ? { blueprintRunId: runId } : {}),
          snapshotKey: null,
          stats: { filesChanged: 0, insertions: 0, deletions: 0 },
          unifiedDiff: "",
          untrackedFiles: [],
        });
      }
      return jsonResponse({
        ...diff,
        ...(target.kind === "blueprint" ? { blueprintRunId: runId } : {}),
      });
    }

    const runFollowUpMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/followups$/);
    if (runFollowUpMatch && req.method === "POST") {
      const runId = decodeURIComponent(runFollowUpMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageRuns");
      if (!access.ok) return authFailure(access);
      let body: { content?: string; author?: string; runId?: string; stageRunId?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      if (!body.content?.trim()) {
        return jsonResponse({ error: "Field 'content' is required." }, 400);
      }
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }

      let targetRunId = runId;
      if (target.kind === "blueprint") {
        const requestedRunId = body.runId ?? body.stageRunId;
        if (requestedRunId) {
          const selected = await selectBlueprintStageRun(target.run, requestedRunId);
          if ("error" in selected || !selected.run) {
            return jsonResponse(
              {
                error: "error" in selected ? selected.error : `Run '${requestedRunId}' not found.`,
              },
              "error" in selected ? selected.status : 404,
            );
          }
          targetRunId = selected.run.id;
        } else {
          const runs = await deps.stateStore.listRunsForBlueprintRun(runId);
          const active = runs.filter((run) => run.status === "queued" || run.status === "running");
          if (active.length === 0) {
            return jsonResponse(
              {
                error: `Blueprint Run '${runId}' has no active stage run to follow up on. Retry the Blueprint Run or pass 'runId' to target a stage run.`,
                code: "NO_ACTIVE_STAGE_RUN",
              },
              409,
            );
          }
          if (active.length > 1) {
            return jsonResponse(
              {
                error: `Blueprint Run '${runId}' has multiple active stage runs; pass 'runId' to choose one.`,
                code: "AMBIGUOUS_STAGE_RUN",
                runIds: active.map((run) => run.id),
              },
              400,
            );
          }
          targetRunId = active[0]!.id;
        }
      }

      const sync = url.searchParams.get("sync") === "true";
      try {
        const result = await deps.runEngine.submitFollowUp(
          targetRunId,
          { content: body.content, author: getAuthor(body.author) },
          { deferWake: sync },
        );
        if (sync) {
          const finalRun = await deps.runEngine.executeRun(targetRunId);
          const messages = await deps.stateStore.listRunMessages(targetRunId);
          return jsonResponse(
            {
              run: { ...finalRun, kind: "agent" },
              message: result.message,
              messages,
              ...(target.kind === "blueprint" ? { blueprintRunId: runId } : {}),
            },
            200,
          );
        }
        return jsonResponse(
          {
            ...result,
            ...(target.kind === "blueprint" ? { blueprintRunId: runId } : {}),
          },
          202,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status =
          err instanceof RunFollowUpConflictError
            ? 409
            : msg.includes("not found")
              ? 404
              : 400;
        return jsonResponse({ error: msg }, status);
      }
    }

    const runCancelMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/cancel$/);
    if (runCancelMatch && req.method === "POST") {
      const runId = decodeURIComponent(runCancelMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageRuns");
      if (!access.ok) return authFailure(access);
      if (target.kind === "blueprint") {
        try {
          const task = await deps.orchestrator.stopBlueprintRun(runId);
          eventBus.publish({
            type: "blueprint_run_updated",
            blueprintRunId: runId,
            ...(task.factoryId ? { factoryId: task.factoryId } : {}),
            payload: task,
          });
          return jsonResponse({ run: { ...task, kind: "blueprint" }, kind: "blueprint" }, 202);
        } catch (err) {
          if (!(err instanceof TaskConflictError)) throw err;
          return jsonResponse({ error: err.message, code: err.code }, 409);
        }
      }
      if (!deps.runEngine) {
        return jsonResponse(
          { error: "CloudAgentRunEngine is not configured on this server." },
          501,
        );
      }
      try {
        const run = await deps.runEngine.cancelRun(runId);
        return jsonResponse({ run: { ...run, kind: "agent" }, kind: "agent" }, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("not found") ? 404 : 400);
      }
    }

    const runRetryMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/retry$/);
    if (runRetryMatch && req.method === "POST") {
      const runId = decodeURIComponent(runRetryMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageRuns");
      if (!access.ok) return authFailure(access);
      if (target.kind === "agent") {
        return jsonResponse(
          {
            error: `Agent Run '${runId}' uses POST /api/v1/runs/${runId}/followups to resume. /retry applies to Blueprint Runs.`,
            code: "RETRY_NOT_SUPPORTED",
          },
          400,
        );
      }
      let budget: TaskBudget | undefined;
      try {
        const text = await req.text();
        budget = text.trim()
          ? parseTaskBudget((JSON.parse(text) as { budget?: unknown }).budget)
          : undefined;
      } catch (err) {
        const error = err instanceof SyntaxError ? "Invalid JSON body." : (err as Error).message;
        return jsonResponse({ error }, 400);
      }
      try {
        const task = await deps.orchestrator.retryBlueprintRun(runId, { budget });
        eventBus.publish({
          type: "blueprint_run_updated",
          blueprintRunId: runId,
          ...(task.factoryId ? { factoryId: task.factoryId } : {}),
          payload: task,
        });
        if (url.searchParams.get("sync") === "true") {
          const outcome = await executeTaskAndBroadcast(runId);
          return jsonResponse(
            { run: { ...outcome.task, kind: "blueprint" }, kind: "blueprint" },
            200,
          );
        }
        executeTaskInBackground(runId);
        return jsonResponse({ run: { ...task, kind: "blueprint" }, kind: "blueprint" }, 202);
      } catch (err) {
        if (!(err instanceof TaskConflictError)) throw err;
        return jsonResponse({ error: err.message, code: err.code }, 409);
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
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageRuns");
      if (!access.ok) return authFailure(access);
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
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "read");
      if (!access.ok) return authFailure(access);
      if (target.kind === "blueprint") {
        const scores = await deps.stateStore.listScoresForBlueprintRun(runId);
        return jsonResponse({
          scores,
          missingScores: await deps.stateStore.listMissingScores({ blueprintRunId: runId }),
        });
      }
      const scores = await deps.stateStore.listScoresForRun(runId);
      return jsonResponse({ scores, missingScores: await deps.stateStore.listMissingScores({ runId }) });
    }

    const runScorePostMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/score$/);
    if (runScorePostMatch && req.method === "POST") {
      const runId = decodeURIComponent(runScorePostMatch[1]!);
      const target = await resolveRunTarget(runId);
      if (!target) return jsonResponse({ error: `Run '${runId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunTargetFactoryId(target), "manageRuns");
      if (!access.ok) return authFailure(access);
      let body: { scorerSlug?: string; runId?: string } = {};
      try {
        const text = await req.text();
        if (text.trim()) body = JSON.parse(text) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const scorerEngine = deps.scorerEngine ?? new ScorerEngine({ stateStore: deps.stateStore });
      try {
        if (target.kind === "blueprint") {
          let blueprintRunId = runId;
          if (body.runId) {
            const selected = await selectBlueprintStageRun(target.run, body.runId);
            if ("error" in selected || !selected.run) {
              return jsonResponse(
                {
                  error:
                    "error" in selected
                      ? selected.error
                      : `Run '${body.runId}' not found.`,
                },
                "error" in selected ? selected.status : 404,
              );
            }
            const result = await scorerEngine.scoreRun(currentFactory, selected.run.id, {
              ...(body.scorerSlug ? { scorerSlug: body.scorerSlug } : {}),
            });
            if (result.scores.length + result.missingScores.length > 0) {
              eventBus.publish({
                type: "scores_updated",
                runId: selected.run.id,
                blueprintRunId: runId,
                payload: result.scores,
              });
            }
            return jsonResponse(result, 201);
          }
          const snapshot = await deps.stateStore.getSnapshot(target.run.snapshotId);
          const factory = snapshot?.compiledIr ?? currentFactory;
          let result = await scorerEngine.scoreCompletedTask(factory, blueprintRunId);
          if (body.scorerSlug) {
            const match = (name: string) =>
              name === body.scorerSlug ||
              Object.values(factory.scorers).some(
                (scorer) =>
                  (scorer.slug === body.scorerSlug || scorer.name === body.scorerSlug) &&
                  (scorer.name === name || scorer.slug === name),
              );
            result = {
              scores: result.scores.filter((score) => match(score.scorerName)),
              missingScores: result.missingScores.filter((missing) => match(missing.scorerName)),
            };
          }
          if (result.scores.length + result.missingScores.length > 0) {
            eventBus.publish({
              type: "scores_updated",
              blueprintRunId,
              ...(target.run.factoryId ? { factoryId: target.run.factoryId } : {}),
              payload: result.scores,
            });
          }
          return jsonResponse(result, 201);
        }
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
      const access = requireFactoryAccess(await resolveRunFactoryId(parent), "read");
      if (!access.ok) return authFailure(access);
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
      const access = requireFactoryAccess(await resolveRunFactoryId(parent), "read");
      if (!access.ok) return authFailure(access);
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
      const rawChildrenBody = body as Record<string, unknown>;
      for (const internalField of ["dynamicWorker", "responseSchema"]) {
        if (rawChildrenBody[internalField] !== undefined && rawChildrenBody[internalField] !== null) {
          return jsonResponse(
            { error: `Field '${internalField}' is internal and isn't accepted on this API.` },
            400,
          );
        }
      }
      const parentRun = await deps.stateStore.getRun(parentRunId);
      if (!parentRun) return jsonResponse({ error: `Parent run '${parentRunId}' not found.` }, 404);
      const access = requireFactoryAccess(await resolveRunFactoryId(parentRun), "manageRuns");
      if (!access.ok) return authFailure(access);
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
      const access = requireFactoryAccess(await resolveRunFactoryId(run), "read");
      if (!access.ok) return authFailure(access);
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
      const fromRun = await deps.stateStore.getRun(fromRunId);
      if (!fromRun) return jsonResponse({ error: `Run '${fromRunId}' not found.` }, 404);
      const fromAccess = requireFactoryAccess(await resolveRunFactoryId(fromRun), "manageRuns");
      if (!fromAccess.ok) return authFailure(fromAccess);
      let body: { toRunId?: string; body?: string; kind?: RunMailboxKind };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      if (!body.toRunId?.trim() || !body.body?.trim()) {
        return jsonResponse({ error: "Fields 'toRunId' and 'body' are required." }, 400);
      }
      const toRun = await deps.stateStore.getRun(body.toRunId.trim());
      if (toRun) {
        const toAccess = requireFactoryAccess(await resolveRunFactoryId(toRun), "manageRuns");
        if (!toAccess.ok) return authFailure(toAccess);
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
      const deniedScoped = denyScopedServerAction("use server-factory benchmarks");
      if (deniedScoped) return deniedScoped;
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
      const deniedScoped = denyScopedServerAction("use server-factory benchmarks");
      if (deniedScoped) return deniedScoped;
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
      const deniedScoped = denyScopedServerAction("use server-factory benchmarks");
      if (deniedScoped) return deniedScoped;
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
        return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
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

    // === Server budget settings (/api/v1/settings/budgets, admin-only) ===
    if (pathname === "/api/v1/settings/budgets") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) {
        return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
      }
      const deploymentBudgets =
        deps.runEngine?.usageLimits.getDeploymentBudgets() ?? {};
      const budgetActor = principal?.user ?? "local";
      return handleBudgetSettingsApi(req, url, {
        stateStore: deps.stateStore,
        deploymentBudgets,
        principal,
        onAudit: (action, metadata = {}) =>
          audit({
            action,
            targetType: "server_budget",
            targetId: "default",
            metadata: { actor: budgetActor, ...metadata },
          }),
      });
    }

    // === Provider credentials API (/api/v1/providers, /api/v1/onboarding) ===
    if (pathname === "/api/v1/providers" || pathname.startsWith("/api/v1/providers/")) {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
      const providerCredentials = deps.providerCredentials;
      if (!providerCredentials) {
        return jsonResponse({ error: "Provider credentials are not configured on this server." }, 501);
      }
      return handleProviderCredentialsApi(req, url, pathname, {
        store: providerCredentials,
        principal,
        ...(deps.providerFetch ? { fetchImpl: deps.providerFetch } : {}),
        harnessIds: providerHarnessIds,
        onAudit: (action, provider, metadata = {}) =>
          audit({
            action,
            targetType: "provider",
            targetId: provider,
            metadata,
          }),
      });
    }

    if (pathname === "/api/v1/onboarding") {
      if (req.method !== "GET") {
        const adminCheck = requireAdminRole(authConfig.enabled, principal);
        if (!adminCheck.ok) {
          return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
        }
      }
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
        return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
      }
    }
    if (pathname === "/api/v1/analytics/spend" && req.method === "GET") {
      const adminCheck = requireAdminRole(authConfig.enabled, principal);
      if (!adminCheck.ok) {
        return jsonResponse({ error: adminCheck.error, code: adminCheck.code }, adminCheck.status);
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
      authEnabled: authConfig.enabled,
      principal,
      resolveBlueprintRunFactoryId,
      resolveRunFactoryId,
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

  const IDEMPOTENT_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
  const idempotencyPrincipal = (req: Request, principal: AuthenticatedPrincipal | null): string => {
    if (!principal) return "anonymous";
    const credential =
      req.headers.get("authorization") ??
      req.headers.get("x-api-key") ??
      req.headers.get("cookie") ??
      new URL(req.url).searchParams.get("token") ??
      "";
    const fingerprint = credential
      ? createHash("sha256").update(credential).digest("hex")
      : "none";
    return [
      principal.user,
      principal.role,
      principal.factories ? principal.factories.join("+") : "*",
      fingerprint,
    ].join("\u0000");
  };

  const handleIdempotentRequest = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const rawKey = req.headers.get("idempotency-key");
    if (
      !rawKey ||
      !IDEMPOTENT_HTTP_METHODS.has(req.method.toUpperCase()) ||
      !url.pathname.startsWith("/api/")
    ) {
      return handleRequest(req);
    }
    const key = rawKey.trim();
    if (!key || key.length > 255 || /[\u0000-\u001f\u007f]/.test(key)) {
      return jsonResponse(
        {
          error: "Idempotency-Key must be 1-255 printable characters.",
          code: "INVALID_IDEMPOTENCY_KEY",
        },
        400,
      );
    }
    // Invalid credentials are handled by the route's normal auth middleware.
    const authResult = authenticateRequest(req, authConfig);
    if (!authResult.ok) return handleRequest(req);

    const method = req.method.toUpperCase();
    const pathWithQuery = `${url.pathname}${url.search}`;
    const requestHash = createHash("sha256")
      .update(new Uint8Array(await req.clone().arrayBuffer()))
      .digest("hex");
    const keyHash = createHash("sha256").update(key, "utf8").digest("hex");
    const principal = idempotencyPrincipal(req, authResult.principal);
    const now = new Date();
    const nowIso = now.toISOString();
    await deps.stateStore.purgeExpiredIdempotencyKeys(nowIso).catch(() => {});
    const previous = await deps.stateStore.getIdempotencyKey(principal, keyHash);
    if (previous) {
      if (Date.parse(previous.expiresAt) > now.getTime()) {
        if (
          previous.method === method &&
          previous.path === pathWithQuery &&
          previous.requestHash === requestHash
        ) {
          return new Response(previous.responseBody, {
            status: previous.responseStatus,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "idempotency-replayed": "true",
            },
          });
        }
        return jsonResponse(
          {
            error: "Idempotency-Key was already used with a different request.",
            code: "IDEMPOTENCY_KEY_CONFLICT",
          },
          409,
        );
      }
      await deps.stateStore.purgeExpiredIdempotencyKeys(nowIso).catch(() => {});
    }

    const response = await handleRequest(req);
    const responseBody = await response.text();
    await deps.stateStore.saveIdempotencyKey({
      principal,
      keyHash,
      method,
      path: pathWithQuery,
      requestHash,
      responseStatus: response.status,
      responseBody,
      createdAt: nowIso,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
    });
    return new Response(responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  };

  const controlPlaneHandler = (async (req: Request): Promise<Response> => {
    const res = await handleIdempotentRequest(req);
    if (res.headers.has("Deprecation")) return res;
    const pathname = new URL(req.url).pathname;
    if (pathname === "/api/v1/workspaces" || pathname.startsWith("/api/v1/workspaces/")) {
      const headers = new Headers(res.headers);
      headers.set("Deprecation", "true");
      headers.set(
        "Link",
        `</api/v1/factories${pathname.slice("/api/v1/workspaces".length)}>; rel="successor-version"`,
      );
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    if (
      pathname === "/api/tasks" ||
      pathname.startsWith("/api/tasks/") ||
      pathname === "/api/v1/tasks" ||
      pathname.startsWith("/api/v1/tasks/")
    ) {
      const headers = new Headers(res.headers);
      headers.set("Deprecation", "true");
      headers.set("Link", '</api/v1/runs>; rel="successor-version"');
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  }) as ControlPlaneHandler;
  controlPlaneHandler.tickFactorySchedules = tickFactorySchedules;
  controlPlaneHandler.executeFactorySchedule = executeFactorySchedule;
  return controlPlaneHandler;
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
  const notificationSecretStore =
    options.notificationSecretStore ?? notificationSecretStoreFor(options);
  const notificationDispatcher =
    options.eventWebhookDispatcher ??
    notificationDispatcherFor(options, options.stateStore, notificationSecretStore);
  const handler = createControlPlaneHandler({
    ...options,
    eventBus,
    mcpTokenSecret,
    notificationSecretStore,
    eventWebhookDispatcher: notificationDispatcher,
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
        eventBus.publish({
          type: "run_updated",
          runId: run.id,
          ...(run.factoryId ? { factoryId: run.factoryId } : {}),
          ...(run.blueprintRunId ? { blueprintRunId: run.blueprintRunId } : {}),
          payload: run,
        });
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

  let factoryScheduleTimer: ReturnType<typeof setInterval> | null = null;
  if (options.enableCron !== false) {
    const tick = () => {
      void handler.tickFactorySchedules().catch(() => {
        // Per-schedule errors are recorded on the schedule row; polling must keep running.
      });
    };
    factoryScheduleTimer = setInterval(tick, 15_000);
    tick();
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
  const workflowExecutor = options.workflowExecutor;
  if (workflowExecutor && options.enableWorker !== false) {
    workflowExecutor.start();
  }

  const taskRecovery = new TaskRecoveryLoop({
    orchestrator: options.orchestrator,
    onOutcome: (outcome) => publishOutcome(eventBus, outcome),
  });
  if (options.enableWorker !== false) taskRecovery.start();

  let notificationTimer: ReturnType<typeof setInterval> | null = null;
  if (notificationsAllowed(options) && options.enableWorker !== false) {
    const deliver = () => {
      void notificationDispatcher.deliverDue().catch(() => {
        // Delivery errors are recorded per-row; polling must keep running.
      });
    };
    const intervalMs = Math.max(250, options.notificationDeliveryIntervalMs ?? 5_000);
    notificationTimer = setInterval(deliver, intervalMs);
    deliver();
  }

  const publishProjectTaskUpdated = (
    task: Parameters<typeof buildTaskUpdatedPayload>[0],
    action: Parameters<typeof buildTaskUpdatedPayload>[1],
  ) => {
    eventBus.publish({
      type: "task_updated",
      factoryId: task.factoryId,
      payload: buildTaskUpdatedPayload(task, action),
    });
  };
  const publishProjectDocumentUpdated = (
    doc: Parameters<typeof buildLibraryDocumentUpdatedPayload>[0],
    action: Parameters<typeof buildLibraryDocumentUpdatedPayload>[1],
  ) => {
    eventBus.publish({
      type: "library_document_updated",
      factoryId: doc.factoryId,
      payload: buildLibraryDocumentUpdatedPayload(doc, action),
    });
  };
  options.runEngine?.setTaskUpdatedCallback(publishProjectTaskUpdated);
  options.runEngine?.setProjectDocumentUpdatedCallback(publishProjectDocumentUpdated);
  options.orchestrator.setTaskUpdatedCallback(publishProjectTaskUpdated);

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
    if (factoryScheduleTimer) clearInterval(factoryScheduleTimer);
    factoryScheduleTimer = null;
    if (notificationTimer) clearInterval(notificationTimer);
    notificationTimer = null;
    workerPool?.stop();
    workflowExecutor?.stop();
    taskRecovery.stop();
    options.runEngine?.setTaskUpdatedCallback(undefined);
    options.runEngine?.setProjectDocumentUpdatedCallback(undefined);
    options.orchestrator.setTaskUpdatedCallback(undefined);
    if (coordinatorLoop) {
      options.runEngine?.setCoordinatorWakeCallback(undefined);
      options.orchestrator.setCoordinatorWakeCallback(undefined);
      void coordinatorLoop.stop();
    }
    return origStop(closeActiveConnections);
  };

  return server;
}
