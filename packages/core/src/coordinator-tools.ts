import { randomUUID } from "node:crypto";
import type {
  AttachmentRef,
  FactoryResolution,
  GateRecord,
  LibraryDocumentRecord,
  TaskPriority,
  TaskPrRef,
  TaskRecord,
  TaskStatus,
  RunRecord,
  RunRepoSpec,
  StateStore,
  BlueprintRunRecord,
  UserQuestionRecord,
  FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedWorker } from "@deepagentsdk/factory-spec";
import { SecretRedactor } from "./auth-guardrails.ts";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import type { BlueprintOrchestrator } from "./orchestrator.ts";
import {
  linkRunToTask,
  readBlueprintRunTaskLink,
  readRunTaskLink,
  type LibraryDocumentUpdatedCallback,
  type TaskUpdatedCallback,
} from "./task-run-sync.ts";
import { getSpendingDay } from "./repo-budget.ts";
import { normalizeUserQuestions } from "./user-questions.ts";
import { ATTACHMENT_CONTENT_TYPES, validateAttachmentRefs } from "./workspace-store-sandbox.ts";
import {
  assertFactoryLibraryReadAccess,
  assertFactoryLibraryWriteAccess,
  canWorkerReadLibraryPath,
  isUntrustedWorkerDocument,
  normalizeAllowedWritePaths,
  wrapUntrustedWorkerDocument,
  type FactoryLibrary,
  type FactoryLibraryAccessRole,
} from "./workspace-library.ts";

export interface CoordinatorToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CoordinatorToolContext {
  workspace: FactoryRecord;
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  orchestrator: BlueprintOrchestrator;
  factory?: CompiledFactory;
  factoryResolution?: FactoryResolution;
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  secretRedactor?: SecretRedactor;
  /** Optional coordinator run ID (set in sandboxed coordinator mode for revision provenance). */
  authorRunId?: string;
  /** User whose private Factory Manager context initiated this turn; owns manager-asked questions. */
  actorUserId?: string;
  /** Cap on simultaneously active child runs and Blueprint tasks in this factory (default 10). */
  maxActiveChildrenPerWorkspace?: number;
  /** Optional UTC daily spend cap (USD) per workspace across coordinator turns and workspace runs. */
  maxDailySpendUsd?: number;
  /** Optional wall-clock override (ms since epoch) for deterministic daily spend tests. */
  now?: () => number;
  /** Optional hook to drive a newly started Blueprint Run in the background (e.g. with SSE broadcast). */
  onTaskStarted?: (blueprintRunId: string) => void;
  /** Optional hook called whenever a board Task row is created or updated via coordinator tools. */
  onTaskUpdated?: TaskUpdatedCallback;
  /** @deprecated Use `onTaskUpdated`. */
  onProjectTaskUpdated?: TaskUpdatedCallback;
  /** Optional hook called whenever a library document row is created or updated via store_write. */
  onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
  /** Called when the Factory Manager asks the user a question (for live UI refresh). */
  onUserQuestionOpened?: (question: UserQuestionRecord) => void | Promise<void>;
  /** Longest AskUserQuestion waits for an answer before returning pending (default 110s). */
  maxUserQuestionWaitMs?: number;
  /** Polling interval while waiting for an answer (default 200ms). */
  userQuestionPollIntervalMs?: number;
}

export const DEFAULT_COORDINATOR_MAX_ACTIVE_CHILDREN_PER_WORKSPACE = 10;

const MAX_SUMMARY_CHARS = 1_000;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_STORE_READ_CHARS = 100_000;

const VALID_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
  "succeeded",
  "failed",
  "cancelling",
  "cancelled",
]);

const VALID_PROJECT_TASK_STATUSES = new Set<TaskStatus>([
  "queued",
  "in_progress",
  "needs_you",
  "in_review",
  "done",
  "cancelled",
]);

const VALID_PROJECT_TASK_PRIORITIES = new Set<TaskPriority>([
  "low",
  "medium",
  "high",
  "urgent",
]);

const VALID_PR_REF_STATES = new Set<NonNullable<TaskPrRef["state"]>>([
  "open",
  "draft",
  "merged",
  "closed",
]);

/**
 * ACL-gated Workspace Library tools shared by both the Factory Manager (`role: "coordinator"`)
 * and factory-linked worker runs (`role: "worker"`) over HMAC-authenticated MCP.
 */
export const WORKSPACE_LIBRARY_TOOLS: CoordinatorToolDef[] = [
  {
    name: "store_list",
    description:
      "List documents in the Factory Library (MEMORY.md, preferences.md, docs/*, plans/*, internal/*, media/*), optionally filtered by a folder or path prefix.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description: "Optional taxonomy prefix filter (e.g. 'docs/', 'plans/', 'internal/', 'media/').",
        },
        limit: {
          type: "number",
          description: "Maximum number of documents to return (1 to 200, default 50).",
        },
      },
    },
  },
  {
    name: "store_read",
    description:
      "Read a document from the Factory Library by normalized taxonomy path (e.g. 'MEMORY.md', 'docs/architecture.md'). Enforces role path ACLs and wraps worker-authored internal/* documents in untrusted-data framing for the Factory Manager.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Normalized Library document path (e.g. 'MEMORY.md', 'docs/spec.md', 'internal/notes-run-1.md').",
        },
        version: {
          type: "number",
          description: "Optional historical revision number to read instead of the latest version.",
        },
      },
    },
  },
  {
    name: "store_write",
    description:
      "Create or update a document in the Factory Library. Enforces role path ACLs (workers can write internal/<slug>-<runId>.md, media/<runId>/*, and assigned deliverable paths; MEMORY.md and preferences.md are coordinator/human-only), secret redaction, and rejects .env* or private key material.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: {
          type: "string",
          description: "Normalized Library document path (e.g. 'docs/design.md', 'internal/report-run-1.md').",
        },
        content: {
          type: "string",
          description: "Document content (UTF-8 text by default, or base64 when encoding is 'base64').",
        },
        encoding: {
          type: "string",
          enum: ["utf8", "base64"],
          description: "Content encoding ('utf8' default, or 'base64' for binary payloads).",
        },
        contentType: {
          type: "string",
          description: "Optional MIME content type override (inferred from file extension when omitted).",
        },
        summary: {
          type: "string",
          description: "Optional concise revision summary describing this edit.",
        },
        expectedVersion: {
          type: "number",
          description: "Optional optimistic concurrency version check (0 asserts create-only).",
        },
        expectedEtag: {
          type: "string",
          description: "Optional optimistic concurrency ETag check.",
        },
      },
    },
  },
];

export const WORKSPACE_LIBRARY_TOOL_NAMES: ReadonlySet<string> = new Set(
  WORKSPACE_LIBRARY_TOOLS.map((tool) => tool.name),
);

/**
 * Task Board tools — strictly coordinator-only (NEVER exposed to child worker runs).
 */
export const BOARD_TOOLS: CoordinatorToolDef[] = [
  {
    name: "create_task",
    description:
      "Create a new task on this factory's Task Board (allocates a monotonic DF-N key).",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: {
          type: "string",
          description: "Short, clear task title.",
        },
        description: {
          type: "string",
          description: "Optional detailed scope, acceptance criteria, or context.",
        },
        status: {
          type: "string",
          enum: ["queued", "in_progress", "needs_you", "in_review", "done", "cancelled"],
          description: "Initial board status (defaults to 'queued').",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority (defaults to 'medium').",
        },
        parentTaskId: {
          type: "string",
          description: "Optional parent task ID or taskKey (e.g. 'DF-1') within this factory.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of string tags.",
        },
        notes: {
          type: "string",
          description: "Optional working notes.",
        },
        linkedRunIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional top-level Run IDs (Agent `run-*` and Blueprint Run `task-*`) linked to this Task.",
        },
        prRefs: {
          type: "array",
          items: {
            type: "object",
            required: ["url"],
            properties: {
              url: { type: "string" },
              number: { type: "number" },
              repo: { type: "string" },
              title: { type: "string" },
              state: { type: "string", enum: ["open", "draft", "merged", "closed"] },
            },
          },
          description: "Optional manual pull request references for this Task.",
        },
        attachments: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "contentType", "sizeBytes"],
            properties: {
              path: { type: "string" },
              contentType: { type: "string", enum: [...ATTACHMENT_CONTENT_TYPES] },
              sizeBytes: { type: "number" },
              filename: { type: "string" },
            },
          },
          description:
            "Optional attached images already uploaded to the Factory Library under media/attachments/.",
        },

      },
    },
  },
  {
    name: "update_task",
    description:
      "Update an existing task on this factory's Task Board by task ID or taskKey (e.g. 'DF-1').",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Task ID or taskKey (e.g. 'DF-1'). Required unless taskKey is provided.",
        },
        taskKey: {
          type: "string",
          description: "Optional alias for taskId (e.g. 'DF-1').",
        },
        title: { type: "string", description: "Updated title." },
        description: {
          type: ["string", "null"],
          description: "Updated description (or null to clear).",
        },
        status: {
          type: "string",
          enum: ["queued", "in_progress", "needs_you", "in_review", "done", "cancelled"],
          description: "Updated board status.",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Updated priority.",
        },
        parentTaskId: {
          type: ["string", "null"],
          description: "Updated parent task ID or key (or null to detach).",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Replacement list of tags.",
        },
        notes: {
          type: ["string", "null"],
          description: "Updated notes (or null to clear).",
        },
        linkedRunIds: {
          type: "array",
          items: { type: "string" },
          description: "Replacement list of top-level Run IDs (Agent `run-*` and Blueprint Run `task-*`).",
        },
        prRefs: {
          type: "array",
          items: {
            type: "object",
            required: ["url"],
            properties: {
              url: { type: "string" },
              number: { type: "number" },
              repo: { type: "string" },
              title: { type: "string" },
              state: { type: "string", enum: ["open", "draft", "merged", "closed"] },
            },
          },
          description: "Replacement list of pull request references.",
        },
        attachments: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "contentType", "sizeBytes"],
            properties: {
              path: { type: "string" },
              contentType: { type: "string", enum: [...ATTACHMENT_CONTENT_TYPES] },
              sizeBytes: { type: "number" },
              filename: { type: "string" },
            },
          },
          description:
            "Optional attached images already uploaded to the Factory Library under media/attachments/.",
        },
        expectedVersion: {
          type: "number",
          description: "Optional optimistic concurrency version check.",
        },
      },
    },
  },
  {
    name: "list_tasks",
    description:
      "List tasks on this factory's Task Board with optional status, parentTaskId, or tag filters.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          description: "Optional status filter (single status or array of statuses).",
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        parentTaskId: {
          type: ["string", "null"],
          description: "Optional parent task ID/key filter, or null for top-level tasks.",
        },
        tag: {
          type: "string",
          description: "Optional tag filter.",
        },
        limit: {
          type: "number",
          description: "Maximum number of tasks to return (1 to 200, default 50).",
        },
      },
    },
  },
];

export const BOARD_TOOL_NAMES: ReadonlySet<string> = new Set(BOARD_TOOLS.map((tool) => tool.name));

/**
 * Pure, in-process coordinator tool schemas shared between direct server-side LLM turns (PR 1.3)
 * and optional sandboxed MCP turns over MULTI_AGENT_MCP_PATH.
 *
 * Intentionally omits `answer_gate` so Blueprint approval gates remain strictly human-only.
 */
export const COORDINATOR_TOOLS: CoordinatorToolDef[] = [
  {
    name: "spawn_worker_run",
    description:
      "Start an independent background Cloud Agent Run linked to this factory. The worker gets a clean repository checkout and opens its own pull request by default (openPr: true). Returns immediately without blocking.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Clear, self-contained instructions for the worker agent.",
        },
        worker: {
          type: "string",
          description: "Name of a declared worker in the factory. Defaults to the factory's Factory Foreman worker.",
        },
        title: {
          type: "string",
          description: "Optional short title for the worker run.",
        },
        repo: {
          description:
            "Target repository: either an 'owner/name' string matching one of this factory's attached repositories, or a RunRepoSpec object ({ owner, name, codeForge?, baseBranch?, workingBranch?, cloneUrl? }). Defaults to the factory's sole attached repository when exactly one is configured.",
          oneOf: [
            { type: "string" },
            {
              type: "object",
              required: ["owner", "name"],
              properties: {
                codeForge: {
                  type: "string",
                  enum: ["github", "gitlab", "azure-devops", "origin", "bitbucket"],
                },
                owner: { type: "string" },
                name: { type: "string" },
                baseBranch: { type: "string" },
                workingBranch: { type: "string" },
                cloneUrl: { type: "string" },
              },
            },
          ],
        },
        baseBranch: {
          type: "string",
          description: "Optional base branch override for the target repository.",
        },
        openPr: {
          type: "boolean",
          description: "Whether the worker should push its branch and open a pull request on success (defaults to true).",
        },
        prDraft: {
          type: "boolean",
          description: "Whether the opened pull request should be a draft (defaults to true).",
        },
        harness: {
          type: "string",
          description: "Optional harness adapter override (e.g. claude-code, codex, mock).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        taskId: {
          type: "string",
          description: "Optional Task Board ID or taskKey (e.g. 'DF-1') to link this worker run to. Moves 'queued' tasks to 'in_progress' and syncs PR URLs/completion automatically.",
        },
        taskKey: {
          type: "string",
          description: "Optional alias for taskId (e.g. 'DF-1').",
        },
        deliverablePaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of normalized Factory Library paths (e.g. ['docs/report.md']) this worker is explicitly permitted to write via store_write. MEMORY.md and preferences.md cannot be granted.",
        },
      },
    },
  },
  {
    name: "start_blueprint_run",
    description:
      "Start an asynchronous multi-stage Blueprint Run linked to this factory. Requires the active factory to define a blueprint. Human approval gates in the Blueprint can only be answered by a human.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Goal and requirements for the Blueprint Run.",
        },
        repo: {
          description:
            "Optional target repository ('owner/name' string or RunRepoSpec object). Defaults to the factory's sole attached repository when exactly one is configured.",
          oneOf: [
            { type: "string" },
            {
              type: "object",
              required: ["owner", "name"],
              properties: {
                codeForge: {
                  type: "string",
                  enum: ["github", "gitlab", "azure-devops", "origin", "bitbucket"],
                },
                owner: { type: "string" },
                name: { type: "string" },
                baseBranch: { type: "string" },
                workingBranch: { type: "string" },
                cloneUrl: { type: "string" },
              },
            },
          ],
        },
        baseBranch: {
          type: "string",
          description: "Optional base branch override for the target repository.",
        },
        startStage: {
          type: "string",
          description: "Optional Blueprint stage to start at instead of the default entry stage.",
        },
        taskId: {
          type: "string",
          description: "Optional Task Board ID or taskKey (e.g. 'DF-1') to link this Blueprint Run to. Moves 'queued' tasks to 'in_progress' and syncs gates/PR URLs/completion automatically.",
        },
        taskKey: {
          type: "string",
          description: "Optional alias for taskId (e.g. 'DF-1').",
        },
        deliverablePaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of normalized Factory Library paths (e.g. ['docs/report.md']) Blueprint stage runs are explicitly permitted to write via store_write. MEMORY.md and preferences.md cannot be granted.",
        },
      },
    },
  },
  {
    name: "message_worker_run",
    description:
      "Send a follow-up instruction to a worker run belonging to this factory. Set interrupt: true to interrupt a currently running turn before delivering the message.",
    inputSchema: {
      type: "object",
      required: ["runId", "message"],
      properties: {
        runId: {
          type: "string",
          description: "ID of the factory worker run to message.",
        },
        message: {
          type: "string",
          description: "Follow-up message or steering instruction.",
        },
        interrupt: {
          type: "boolean",
          description: "When true and the run is currently executing, interrupt the active turn first.",
        },
      },
    },
  },
  {
    name: "stop_worker_run",
    description: "Cancel a queued or running worker run belonging to this factory.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "ID of the factory worker run to stop.",
        },
      },
    },
  },
  {
    name: "stop_blueprint_run",
    description: "Stop an active Blueprint Run (and its stage runs) belonging to this factory.",
    inputSchema: {
      type: "object",
      required: ["blueprintRunId"],
      properties: {
        blueprintRunId: {
          type: "string",
          description: "ID of the factory Blueprint Run to stop.",
        },
      },
    },
  },
  {
    name: "list_factory_runs",
    description:
      "List recent worker runs, Blueprint Runs, and open human approval gates linked to this factory.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          description: "Optional status filter for worker runs (single status string or array of statuses).",
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        limit: {
          type: "number",
          description: `Maximum number of runs and Blueprint Runs to return (1 to ${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
        },
      },
    },
  },
  {
    name: "get_worker_status",
    description:
      "Inspect detailed compact status, latest summary, git branch/PR outcome, diff stats, and open human gates for a worker run or Blueprint Run belonging to this factory.",
    inputSchema: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description: "ID of a worker run (or stage run of a factory Blueprint Run) to inspect.",
        },
        blueprintRunId: {
          type: "string",
          description: "ID of a Blueprint Run belonging to this factory to inspect.",
        },
      },
    },
  },
  {
    name: "get_factory_health",
    description:
      "Summarize factory health for this factory: active factory definition, workers, Blueprint stages, queue/run/Blueprint Run counts, open human gates, and recent failed runs.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: `Maximum recent runs to inspect (1 to ${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
        },
      },
    },
  },
  {
    name: "AskUserQuestion",
    description:
      "Ask the user one or more multiple-choice questions in this factory when you need a human decision, missing requirement, or preference. The question appears above the factory composer with clickable options, and this call waits for the answer. Each question MUST have 2-4 options and ALWAYS exactly one recommended option: put the recommended option first and end its label with ' (Recommended)', for example 'Option 1 (Recommended)'. The server also marks the first option recommended if you don't. The user may write their own answer instead of choosing an option.",
    inputSchema: {
      type: "object",
      required: ["questions"],
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description: "Questions to ask the user. At most 4 per call.",
          items: {
            type: "object",
            required: ["question", "options"],
            properties: {
              header: { type: "string", description: "Optional short label shown above the question." },
              question: { type: "string", description: "The question to ask, in one clear sentence." },
              multiSelect: {
                type: "boolean",
                description: "When true, the user may choose more than one option (default false).",
              },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: {
                  type: "object",
                  required: ["label"],
                  properties: {
                    label: {
                      type: "string",
                      description:
                        "Option label. The recommended option's label must end with ' (Recommended)', e.g. 'Option 1 (Recommended)'.",
                    },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  ...BOARD_TOOLS,
  ...WORKSPACE_LIBRARY_TOOLS,
];

export const COORDINATOR_TOOL_NAMES: ReadonlySet<string> = new Set(
  COORDINATOR_TOOLS.map((tool) => tool.name),
);

function getAllowedCoordinatorWorkers(factory: CompiledFactory): string[] | undefined {
  if (factory.coordinator?.workers !== undefined) {
    return factory.coordinator.workers;
  }
  const ext = factory.extensions?.["x-deepfactory"];
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return undefined;
  const coordinator = (ext as Record<string, unknown>).coordinator;
  if (!coordinator || typeof coordinator !== "object" || Array.isArray(coordinator)) return undefined;
  const workers = (coordinator as Record<string, unknown>).workers;
  if (!Array.isArray(workers)) return undefined;
  return workers.filter((w): w is string => typeof w === "string" && w.trim().length > 0);
}

/**
 * Decoupled `spawnableBy` rule for Factory Manager dispatch:
 * - Unknown workers are always refused.
 * - If `x-deepfactory.coordinator.workers` is declared, only those workers may be dispatched
 *   (when `requestedWorkerName` is omitted, defaults to `factory.foreman` if listed, otherwise the
 *   first allowed worker).
 * - In a factory WITH a `blueprint:`, any declared worker in `factory.workers` is allowed,
 *   avoiding the OFS v0.2.0 `deriveBlueprintSpawnableBy` cliff where workers outside the
 *   Blueprint graph (or in nested scopes) receive `spawnableBy: []`.
 * - In a blueprint-less factory, any declared worker is allowed EXCEPT workers with explicit
 *   `spawnableBy: []` (workers that omit `spawnableBy` default to `[foreman]` in the compiler).
 */
export function assertCoordinatorCanSpawnWorker(
  factory: CompiledFactory | undefined,
  requestedWorkerName?: string,
): ResolvedWorker | undefined {
  if (!factory) return undefined;
  const explicitName = requestedWorkerName?.trim() || undefined;
  const coordinatorAllowlist = getAllowedCoordinatorWorkers(factory);

  let name: string;
  if (explicitName) {
    name = explicitName;
  } else if (coordinatorAllowlist) {
    if (coordinatorAllowlist.length === 0) {
      throw new Error(
        `Coordinator is not permitted to dispatch any workers (x-deepfactory.coordinator.workers is empty).`,
      );
    }
    name = coordinatorAllowlist.includes(factory.foreman)
      ? factory.foreman
      : coordinatorAllowlist[0]!;
  } else {
    name = factory.foreman;
  }

  if (!Object.hasOwn(factory.workers, name)) {
    const known = Object.keys(factory.workers).join(", ");
    throw new Error(`Worker '${name}' is not declared in factory '${factory.name}'. Available: ${known}.`);
  }
  const target = factory.workers[name]!;

  if (coordinatorAllowlist) {
    if (!coordinatorAllowlist.includes(name)) {
      throw new Error(
        `Coordinator is not permitted to dispatch worker '${name}' (allowed by x-deepfactory.coordinator.workers: [${coordinatorAllowlist.join(", ")}]).`,
      );
    }
    return target;
  }

  if (!factory.blueprint && target.spawnableBy.length === 0) {
    throw new Error(
      `Worker '${name}' declares 'spawnableBy: []' and cannot be dispatched by the coordinator.`,
    );
  }

  return target;
}

function redactAndBound(
  text: string | undefined | null,
  redactor: SecretRedactor,
  maxChars = MAX_SUMMARY_CHARS,
): string | null {
  if (!text) return null;
  const redacted = redactor.redactString(text);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars - 3)}...`;
}

function summarizeRunForCoordinator(run: RunRecord, redactor: SecretRedactor): Record<string, unknown> {
  const rawSummary = typeof run.outputs?.summary === "string" ? run.outputs.summary : null;
  return {
    id: run.id,
    kind: "agent",
    taskId: readRunTaskLink(run.inputs) ?? null,
    factoryId: run.factoryId ?? null,
    blueprintRunId: run.blueprintRunId ?? null,
    stageName: run.stageName ?? null,
    title: redactAndBound(run.title, redactor, 200),
    workerName: run.workerName,
    harnessType: run.harnessType,
    model: run.model ?? null,
    status: run.status,
    summary: redactAndBound(rawSummary, redactor),
    gitOutcome: run.gitOutcome
      ? {
          branchName: run.gitOutcome.branchName ?? null,
          filesChanged: run.gitOutcome.filesChanged,
          insertions: run.gitOutcome.insertions,
          deletions: run.gitOutcome.deletions,
          pushed: run.gitOutcome.pushed ?? false,
          prUrl: run.gitOutcome.prUrl ?? null,
          prNumber: run.gitOutcome.prNumber ?? null,
        }
      : null,
    usage: run.usage ?? null,
    errorCode: run.errorCode ?? null,
    errorMessage: redactAndBound(run.errorMessage, redactor, 500),
    createdAt: run.createdAt ?? run.startedAt,
    updatedAt: run.updatedAt ?? null,
    finishedAt: run.finishedAt ?? null,
  };
}

function summarizeTaskForCoordinator(task: BlueprintRunRecord, redactor: SecretRedactor): Record<string, unknown> {
  return {
    id: task.id,
    kind: "blueprint",
    factoryId: task.factoryId ?? null,
    taskId: readBlueprintRunTaskLink(task.triggerPayload) ?? null,
    status: task.status,
    prompt: redactAndBound(task.prompt, redactor, 400),
    currentStage: task.scopeStack.at(-1)?.currentStage ?? null,
    errorMessage: redactAndBound(task.errorMessage, redactor, 500),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function summarizeGateForCoordinator(gate: GateRecord, redactor: SecretRedactor): Record<string, unknown> {
  return {
    id: gate.id,
    blueprintRunId: gate.blueprintRunId,
    runId: gate.runId,
    stageName: gate.stageName,
    gateName: gate.gateName,
    status: gate.status,
    prompt: redactAndBound(gate.prompt, redactor, 500),
    expectedOutputs: redactAndBound(gate.expectedOutputs, redactor, 300),
    createdAt: gate.createdAt,
  };
}

function formatRepoLabel(repo: RunRepoSpec): string {
  if (repo.owner && repo.name) return `${repo.owner}/${repo.name}`;
  return repo.cloneUrl ?? "unknown";
}

function parseRepoSpecArg(
  rawRepo: unknown,
  workspaceRepos: RunRepoSpec[],
  options: { baseBranch?: string; openPr?: boolean; prDraft?: boolean },
): RunRepoSpec | undefined {
  let base: RunRepoSpec | undefined;

  if (rawRepo === undefined || rawRepo === null) {
    if (workspaceRepos.length === 0) {
      return undefined;
    }
    if (workspaceRepos.length === 1) {
      base = { ...workspaceRepos[0]! };
    } else {
      const names = workspaceRepos.map(formatRepoLabel).join(", ");
      throw new Error(
        `This factory has multiple repositories (${names}). Specify 'repo' (e.g. "${formatRepoLabel(workspaceRepos[0]!)}") to choose which repository to work in.`,
      );
    }
  } else if (typeof rawRepo === "string") {
    const trimmed = rawRepo.trim();
    const match = workspaceRepos.find(
      (r) => formatRepoLabel(r).toLowerCase() === trimmed.toLowerCase(),
    );
    if (match) {
      base = { ...match };
    } else {
      const slash = trimmed.indexOf("/");
      if (slash <= 0 || slash === trimmed.length - 1 || trimmed.indexOf("/", slash + 1) !== -1) {
        throw new Error(
          `Invalid repo string '${trimmed}'. Expected 'owner/name'${workspaceRepos.length > 0 ? ` (factory repos: ${workspaceRepos.map(formatRepoLabel).join(", ")})` : ""}.`,
        );
      }
      base = {
        owner: trimmed.slice(0, slash),
        name: trimmed.slice(slash + 1),
      };
    }
  } else if (typeof rawRepo === "object" && !Array.isArray(rawRepo)) {
    const obj = rawRepo as Record<string, unknown>;
    const owner = typeof obj.owner === "string" ? obj.owner.trim() : "";
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!owner || !name) {
      throw new Error("Repo object requires non-empty string fields 'owner' and 'name'.");
    }
    const existing = workspaceRepos.find(
      (r) =>
        r.owner?.toLowerCase() === owner.toLowerCase() &&
        r.name?.toLowerCase() === name.toLowerCase(),
    );
    base = {
      ...(existing ?? {}),
      owner,
      name,
      ...(typeof obj.codeForge === "string" && obj.codeForge.trim()
        ? { codeForge: obj.codeForge.trim() as RunRepoSpec["codeForge"] }
        : {}),
      ...(typeof obj.baseBranch === "string" && obj.baseBranch.trim()
        ? { baseBranch: obj.baseBranch.trim() }
        : {}),
      ...(typeof obj.workingBranch === "string" && obj.workingBranch.trim()
        ? { workingBranch: obj.workingBranch.trim() }
        : {}),
      ...(typeof obj.cloneUrl === "string" && obj.cloneUrl.trim()
        ? { cloneUrl: obj.cloneUrl.trim() }
        : {}),
    };
  } else {
    throw new Error("Tool argument 'repo' must be an 'owner/name' string or a repository object.");
  }

  if (options.baseBranch) {
    base.baseBranch = options.baseBranch;
  }
  if (options.openPr !== undefined) {
    base.autoCreatePr = options.openPr;
  }
  if (options.prDraft !== undefined) {
    base.prDraft = options.prDraft;
  }
  return base;
}

function parseStatusFilter(raw: unknown): RunRecord["status"] | RunRecord["status"][] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const values = Array.isArray(raw) ? raw : [raw];
  const parsed: RunRecord["status"][] = [];
  for (const val of values) {
    if (typeof val !== "string" || !VALID_RUN_STATUSES.has(val as RunRecord["status"])) {
      throw new Error(
        `Invalid run status '${String(val)}'. Expected one of: ${[...VALID_RUN_STATUSES].join(", ")}.`,
      );
    }
    parsed.push(val as RunRecord["status"]);
  }
  if (parsed.length === 0) return undefined;
  return parsed.length === 1 ? parsed[0]! : parsed;
}

async function assertWorkspaceRun(
  ctx: CoordinatorToolContext,
  runId: string,
  options: { allowTaskStageRun?: boolean } = {},
): Promise<RunRecord> {
  const run = await ctx.stateStore.getRun(runId);
  if (!run) {
    throw new Error(`Run '${runId}' not found.`);
  }
  if (run.factoryId === ctx.workspace.id) {
    return run;
  }
  if (options.allowTaskStageRun && run.blueprintRunId) {
    const task = await ctx.stateStore.getBlueprintRun(run.blueprintRunId);
    if (task && task.factoryId === ctx.workspace.id) {
      return run;
    }
  }
  throw new Error(
    `Access denied: run '${runId}' does not belong to factory '${ctx.workspace.id}'.`,
  );
}

async function assertWorkspaceTask(ctx: CoordinatorToolContext, blueprintRunId: string): Promise<BlueprintRunRecord> {
  const task = await ctx.stateStore.getBlueprintRun(blueprintRunId);
  if (!task) {
    throw new Error(`Blueprint Run '${blueprintRunId}' not found.`);
  }
  if (task.factoryId !== ctx.workspace.id) {
    throw new Error(
      `Access denied: Blueprint Run '${blueprintRunId}' does not belong to factory '${ctx.workspace.id}'.`,
    );
  }
  return task;
}

const ACTIVE_CHILD_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
]);
const ACTIVE_CHILD_TASK_STATUSES = new Set<BlueprintRunRecord["status"]>([
  "queued",
  "running",
  "waiting_on_gate",
]);

/**
 * Computes total USD spend recorded today (UTC midnight-to-midnight) for a factory across
 * coordinator assistant messages, factory worker runs, and factory Blueprint Run stage runs.
 */
export async function computeWorkspaceDailySpendUsd(
  stateStore: StateStore,
  factoryId: string,
  options: { now?: () => number; extraCostUsd?: number } = {},
): Promise<number> {
  const nowDate = new Date(options.now ? options.now() : Date.now());
  const today = getSpendingDay(nowDate);

  const [directRuns, tasks, messages] = await Promise.all([
    stateStore.listRuns({ factoryId, limit: 1000 }),
    stateStore.listBlueprintRunsForFactory(factoryId, 200),
    stateStore.listFactoryMessages(factoryId, { limit: 200 }),
  ]);

  const seenRuns = new Map<string, RunRecord>();
  for (const run of directRuns) {
    seenRuns.set(run.id, run);
  }
  if (tasks.length > 0) {
    const taskRunsLists = await Promise.all(
      tasks.map((task) => stateStore.listRunsForBlueprintRun(task.id).catch(() => [] as RunRecord[])),
    );
    for (const taskRuns of taskRunsLists) {
      for (const run of taskRuns) {
        if (!seenRuns.has(run.id)) {
          seenRuns.set(run.id, run);
        }
      }
    }
  }

  let totalUsd = Math.max(0, options.extraCostUsd ?? 0);
  for (const run of seenRuns.values()) {
    const cost = run.usage?.costUsd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) continue;
    const ts = run.finishedAt ?? run.updatedAt ?? run.startedAt ?? run.createdAt;
    if (ts && ts.slice(0, 10) === today) {
      totalUsd += cost;
    }
  }
  for (const msg of messages) {
    const cost = msg.usage?.costUsd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) continue;
    if (msg.createdAt && msg.createdAt.slice(0, 10) === today) {
      totalUsd += cost;
    }
  }
  return totalUsd;
}

/**
 * Returns a human-readable limit message when a factory has reached its configured UTC daily
 * spend cap (`coordinator.maxDailySpendUsd`), or `undefined` when spending may continue.
 */
export async function findReachedWorkspaceDailySpendLimit(
  stateStore: StateStore,
  factoryId: string,
  maxDailySpendUsd: number | undefined,
  options: { now?: () => number; extraCostUsd?: number } = {},
): Promise<string | undefined> {
  if (maxDailySpendUsd === undefined || !Number.isFinite(maxDailySpendUsd) || maxDailySpendUsd <= 0) {
    return undefined;
  }
  const spentUsd = await computeWorkspaceDailySpendUsd(stateStore, factoryId, options);
  if (spentUsd < maxDailySpendUsd) return undefined;
  return `Factory '${factoryId}' reached its daily spend limit of $${maxDailySpendUsd.toFixed(2)} USD (spent $${spentUsd.toFixed(2)} today UTC; resets at midnight UTC).`;
}

async function assertUnderActiveChildrenCap(ctx: CoordinatorToolContext): Promise<void> {
  const cap =
    ctx.maxActiveChildrenPerWorkspace ?? DEFAULT_COORDINATOR_MAX_ACTIVE_CHILDREN_PER_WORKSPACE;
  if (!Number.isFinite(cap) || cap <= 0) return;

  const [runs, tasks] = await Promise.all([
    ctx.stateStore.listRuns({ factoryId: ctx.workspace.id, limit: 200 }),
    ctx.stateStore.listBlueprintRunsForFactory(ctx.workspace.id, 200),
  ]);
  const activeStandaloneRuns = runs.filter(
    (r) => !r.blueprintRunId && ACTIVE_CHILD_RUN_STATUSES.has(r.status),
  ).length;
  const activeTasks = tasks.filter((t) => ACTIVE_CHILD_TASK_STATUSES.has(t.status)).length;
  const activeTotal = activeStandaloneRuns + activeTasks;
  if (activeTotal >= cap) {
    throw new Error(
      `Factory '${ctx.workspace.id}' already has ${activeTotal} active child run(s)/Blueprint Run(s) (limit: ${cap}). Wait for active work to finish or stop an existing run before starting another.`,
    );
  }
}

async function assertUnderWorkspaceDailySpendCap(ctx: CoordinatorToolContext): Promise<void> {
  const reached = await findReachedWorkspaceDailySpendLimit(
    ctx.stateStore,
    ctx.workspace.id,
    ctx.maxDailySpendUsd,
    { now: ctx.now },
  );
  if (reached) {
    throw new Error(reached);
  }
}

function parseDeliverablePathsArg(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error("Tool argument 'deliverablePaths' must be an array of normalized Library path strings.");
  }
  const strings: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("Every entry in 'deliverablePaths' must be a non-empty string.");
    }
    strings.push(item.trim());
  }
  return normalizeAllowedWritePaths(strings);
}

function parseProjectTaskStatus(raw: unknown): TaskStatus {
  if (typeof raw !== "string" || !VALID_PROJECT_TASK_STATUSES.has(raw as TaskStatus)) {
    throw new Error(
      `Invalid task status '${String(raw)}'. Expected one of: ${[...VALID_PROJECT_TASK_STATUSES].join(", ")}.`,
    );
  }
  return raw as TaskStatus;
}

function parseProjectTaskStatusFilter(
  raw: unknown,
): TaskStatus | TaskStatus[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const values = Array.isArray(raw) ? raw : [raw];
  const parsed = values.map((v) => parseProjectTaskStatus(v));
  if (parsed.length === 0) return undefined;
  return parsed.length === 1 ? parsed[0]! : parsed;
}

function parseProjectTaskPriority(raw: unknown): TaskPriority {
  if (typeof raw !== "string" || !VALID_PROJECT_TASK_PRIORITIES.has(raw as TaskPriority)) {
    throw new Error(
      `Invalid task priority '${String(raw)}'. Expected one of: ${[...VALID_PROJECT_TASK_PRIORITIES].join(", ")}.`,
    );
  }
  return raw as TaskPriority;
}

function parseStringArrayArg(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Tool argument '${fieldName}' must be an array of strings.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error(`Every entry in '${fieldName}' must be a string.`);
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseTaskRefArg(args: Record<string, unknown>): string | undefined {
  for (const key of ["taskId", "taskKey", "projectTaskId"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseLinkedRunIdsArg(
  args: Record<string, unknown>,
  existing: string[] = [],
): string[] | undefined {
  const provided =
    args.linkedRunIds !== undefined ||
    args.linkedBlueprintRunIds !== undefined ||
    args.linkedTaskIds !== undefined;
  if (!provided) return undefined;
  const out: string[] = [];
  const add = (values: string[]) => {
    for (const value of values) if (!out.includes(value)) out.push(value);
  };
  if (args.linkedRunIds !== undefined) {
    add(parseStringArrayArg(args.linkedRunIds, "linkedRunIds"));
  } else {
    add(existing);
  }
  if (args.linkedBlueprintRunIds !== undefined) {
    add(parseStringArrayArg(args.linkedBlueprintRunIds, "linkedBlueprintRunIds"));
  }
  if (args.linkedTaskIds !== undefined) {
    add(parseStringArrayArg(args.linkedTaskIds, "linkedTaskIds"));
  }
  return out;
}

function parsePrRefsArg(raw: unknown): TaskPrRef[] {
  if (!Array.isArray(raw)) {
    throw new Error("Tool argument 'prRefs' must be an array of PR reference objects.");
  }
  const out: TaskPrRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Every entry in 'prRefs' must be an object with a 'url' string.");
    }
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === "string" ? obj.url.trim() : "";
    if (!url) {
      throw new Error("Every entry in 'prRefs' requires a non-empty 'url' string.");
    }
    if (
      obj.state !== undefined &&
      (typeof obj.state !== "string" ||
        !VALID_PR_REF_STATES.has(obj.state as NonNullable<TaskPrRef["state"]>))
    ) {
      throw new Error(
        `Invalid PR state '${String(obj.state)}'. Expected one of: ${[...VALID_PR_REF_STATES].join(", ")}.`,
      );
    }
    out.push({
      url,
      ...(typeof obj.number === "number" && Number.isInteger(obj.number) ? { number: obj.number } : {}),
      ...(typeof obj.repo === "string" && obj.repo.trim() ? { repo: obj.repo.trim() } : {}),
      ...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title.trim() } : {}),
      ...(typeof obj.state === "string" ? { state: obj.state as TaskPrRef["state"] } : {}),
    });
  }
  return out;
}

function summarizeProjectTaskForTool(
  task: TaskRecord,
  redactor: SecretRedactor,
): Record<string, unknown> {
  return {
    id: task.id,
    factoryId: task.factoryId,
    taskKey: task.taskKey,
    parentTaskId: task.parentTaskId ?? null,
    title: redactor.redactString(task.title),
    description: task.description !== undefined ? redactor.redactString(task.description) : null,
    status: task.status,
    priority: task.priority,
    tags: task.tags,
    notes: task.notes !== undefined ? redactor.redactString(task.notes) : null,
    ...(task.attachments && task.attachments.length > 0 ? { attachments: task.attachments } : {}),
    linkedRunIds: task.linkedRunIds,
    prRefs: task.prRefs,
    version: task.version,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function summarizeLibraryDocumentForTool(doc: LibraryDocumentRecord): Record<string, unknown> {
  return {
    id: doc.id,
    factoryId: doc.factoryId,
    path: doc.path,
    contentType: doc.contentType,
    sizeBytes: doc.sizeBytes,
    version: doc.version,
    etag: doc.etag,
    authorKind: doc.authorKind,
    authorRunId: doc.authorRunId ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export interface FactoryLibraryToolContext {
  factoryId: string;
  role: FactoryLibraryAccessRole;
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  runId?: string;
  allowedWritePaths?: readonly string[];
  secretRedactor?: SecretRedactor;
  onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
}

/**
 * Shared ACL-enforcing execution engine for `store_list`, `store_read`, and `store_write`.
 * Used by both `executeCoordinatorTool` (`role: "coordinator"`) and `MultiAgentMcpServer`
 * (`role: "worker"` on factory-linked worker runs).
 */
export async function executeFactoryLibraryTool(
  ctx: FactoryLibraryToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const library = ctx.factoryLibrary ?? ctx.workspaceLibrary;
  if (!library) throw new Error("FactoryLibrary is required.");
  const redactor = ctx.secretRedactor ?? new SecretRedactor();

  if (toolName === "store_list") {
    const prefix = typeof args.prefix === "string" && args.prefix.trim() ? args.prefix.trim() : undefined;
    const rawLimit =
      typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 50;
    const limit = Math.max(1, Math.min(rawLimit, 200));

    const docs = await library.listDocuments(ctx.factoryId, {
      ...(prefix !== undefined ? { prefix } : {}),
      limit,
    });
    const visibleDocs =
      ctx.role === "worker"
        ? docs.filter((doc) =>
            canWorkerReadLibraryPath(doc.path, ctx.runId ?? "", ctx.allowedWritePaths),
          )
        : docs;

    return {
      factoryId: ctx.factoryId,
      documents: visibleDocs.map(summarizeLibraryDocumentForTool),
    };
  }

  if (toolName === "store_read") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) throw new Error("Tool argument 'path' is required.");

    // Enforce ACLs before existence lookup so workers cannot probe inaccessible paths.
    const normalizedPath = assertFactoryLibraryReadAccess(ctx.role, rawPath, {
      runId: ctx.runId,
      allowedWritePaths: ctx.allowedWritePaths,
    });

    let version: number | undefined;
    if (args.version !== undefined && args.version !== null) {
      if (typeof args.version !== "number" || !Number.isInteger(args.version) || args.version < 1) {
        throw new Error("Tool argument 'version' must be a positive integer.");
      }
      version = args.version;
    }

    const found = await library.readDocument(ctx.factoryId, {
      path: normalizedPath,
      ...(version !== undefined ? { version } : {}),
    });
    if (!found) {
      throw new Error(
        version !== undefined
          ? `Library document '${normalizedPath}' version ${version} not found in factory '${ctx.factoryId}'.`
          : `Library document '${normalizedPath}' not found in factory '${ctx.factoryId}'.`,
      );
    }

    if (!found.isText) {
      return {
        factoryId: ctx.factoryId,
        document: summarizeLibraryDocumentForTool(found.document),
        ...(found.revision ? { revision: found.revision } : {}),
        isText: false,
        isBinary: true,
        untrustedData: false,
        note: "Binary document stored in Factory Library; raw binary bytes are omitted from inline text responses.",
      };
    }

    const redactedText = redactor.redactString(
      found.text ?? new TextDecoder("utf-8").decode(found.content),
    );
    const truncated = redactedText.length > MAX_STORE_READ_CHARS;
    const bounded = truncated
      ? `${redactedText.slice(0, MAX_STORE_READ_CHARS - 20)}... [truncated]`
      : redactedText;

    const untrustedData =
      ctx.role === "coordinator" && isUntrustedWorkerDocument(found.document);
    const content = untrustedData
      ? wrapUntrustedWorkerDocument(bounded, {
          path: found.document.path,
          authorRunId: found.document.authorRunId,
        })
      : bounded;

    return {
      factoryId: ctx.factoryId,
      document: summarizeLibraryDocumentForTool(found.document),
      ...(found.revision ? { revision: found.revision } : {}),
      isText: true,
      isBinary: false,
      untrustedData,
      truncated,
      content,
    };
  }

  if (toolName === "store_write") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) throw new Error("Tool argument 'path' is required.");
    if (typeof args.content !== "string") {
      throw new Error("Tool argument 'content' must be a string.");
    }

    const normalizedPath = assertFactoryLibraryWriteAccess(ctx.role, rawPath, {
      runId: ctx.runId,
      allowedWritePaths: ctx.allowedWritePaths,
    });

    const encoding =
      args.encoding === undefined || args.encoding === "utf8"
        ? "utf8"
        : args.encoding === "base64"
          ? "base64"
          : null;
    if (!encoding) {
      throw new Error("Tool argument 'encoding' must be 'utf8' or 'base64'.");
    }

    const payload: string | Uint8Array =
      encoding === "base64" ? new Uint8Array(Buffer.from(args.content, "base64")) : args.content;

    let expectedVersion: number | undefined;
    if (args.expectedVersion !== undefined && args.expectedVersion !== null) {
      if (
        typeof args.expectedVersion !== "number" ||
        !Number.isInteger(args.expectedVersion) ||
        args.expectedVersion < 0
      ) {
        throw new Error("Tool argument 'expectedVersion' must be a non-negative integer.");
      }
      expectedVersion = args.expectedVersion;
    }

    const expectedEtag =
      typeof args.expectedEtag === "string" && args.expectedEtag.trim()
        ? args.expectedEtag.trim()
        : undefined;
    const contentType =
      typeof args.contentType === "string" && args.contentType.trim()
        ? args.contentType.trim()
        : undefined;
    const summary =
      typeof args.summary === "string" && args.summary.trim()
        ? args.summary.trim()
        : undefined;

    const written = await library.writeDocument({
      factoryId: ctx.factoryId,
      path: normalizedPath,
      content: payload,
      ...(contentType ? { contentType } : {}),
      authorKind: ctx.role === "coordinator" ? "manager" : "worker",
      ...(ctx.runId ? { authorRunId: ctx.runId } : {}),
      ...(summary ? { summary } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedEtag ? { expectedEtag } : {}),
      redactor,
    });

    ctx.onProjectDocumentUpdated?.(written.document, written.created ? "created" : "updated");

    return {
      factoryId: ctx.factoryId,
      document: summarizeLibraryDocumentForTool(written.document),
      revision: written.revision,
      created: written.created,
    };
  }

  throw new Error(`Unknown Factory Library tool '${toolName}'.`);
}

export async function executeCoordinatorTool(
  ctx: CoordinatorToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const redactor = ctx.secretRedactor ?? new SecretRedactor();
  const onTaskUpdated = ctx.onTaskUpdated ?? ctx.onProjectTaskUpdated;

  if (toolName === "spawn_worker_run") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("Tool argument 'prompt' is required.");

    const requestedWorker = typeof args.worker === "string" ? args.worker.trim() || undefined : undefined;
    const resolvedWorker = assertCoordinatorCanSpawnWorker(ctx.factory, requestedWorker);
    await assertUnderActiveChildrenCap(ctx);
    await assertUnderWorkspaceDailySpendCap(ctx);

    const taskRef = parseTaskRefArg(args);
    let linkedTask: TaskRecord | null = null;
    if (taskRef) {
      linkedTask = await ctx.stateStore.getTask(ctx.workspace.id, taskRef);
      if (!linkedTask) {
        throw new Error(`Task '${taskRef}' not found in factory '${ctx.workspace.id}'.`);
      }
    }

    const allowedWritePaths = parseDeliverablePathsArg(args.deliverablePaths);

    const baseBranch = typeof args.baseBranch === "string" ? args.baseBranch.trim() || undefined : undefined;
    const openPr = typeof args.openPr === "boolean" ? args.openPr : true;
    const prDraft = typeof args.prDraft === "boolean" ? args.prDraft : true;
    const repo = parseRepoSpecArg(args.repo, ctx.workspace.repos, {
      ...(baseBranch ? { baseBranch } : {}),
      openPr,
      prDraft,
    });

    const created = await ctx.runEngine.enqueueRun({
      prompt,
      ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
      ...(resolvedWorker ? { worker: resolvedWorker.name } : requestedWorker ? { worker: requestedWorker } : {}),
      ...(typeof args.harness === "string" && args.harness.trim() ? { harness: args.harness.trim() } : {}),
      ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
      ...(repo ? { repo } : {}),
      factoryId: ctx.workspace.id,
      ...(linkedTask ? { taskId: linkedTask.id } : {}),
      ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
      parentRunId: undefined,
      triggerSource: "coordinator",
      author: "manager",
      ...(ctx.factory ? { factory: ctx.factory } : {}),
      ...(ctx.factoryResolution ? { factoryResolution: ctx.factoryResolution } : {}),
      ...(ctx.workspace.definitionSource ? { definitionSource: ctx.workspace.definitionSource } : {}),
    });

    if (linkedTask) {
      linkedTask =
        (await linkRunToTask(
          ctx.stateStore,
          ctx.workspace.id,
          linkedTask.id,
          created.run.id,
          onTaskUpdated,
        )) ?? linkedTask;
    }

    const boardTask = linkedTask ? summarizeProjectTaskForTool(linkedTask, redactor) : undefined;
    return {
      run: summarizeRunForCoordinator(created.run, redactor),
      ...(boardTask ? { task: boardTask, projectTask: boardTask } : {}),
      ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
    };
  }

  if (toolName === "start_blueprint_run") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("Tool argument 'prompt' is required.");
    if (!ctx.factory?.blueprint) {
      throw new Error(
        `Factory '${ctx.factory?.name ?? "default"}' does not define a blueprint. Use 'spawn_worker_run' instead.`,
      );
    }
    await assertUnderActiveChildrenCap(ctx);
    await assertUnderWorkspaceDailySpendCap(ctx);

    const taskRef = parseTaskRefArg(args);
    let linkedTask: TaskRecord | null = null;
    if (taskRef) {
      linkedTask = await ctx.stateStore.getTask(ctx.workspace.id, taskRef);
      if (!linkedTask) {
        throw new Error(`Task '${taskRef}' not found in factory '${ctx.workspace.id}'.`);
      }
    }

    const allowedWritePaths = parseDeliverablePathsArg(args.deliverablePaths);

    const baseBranch = typeof args.baseBranch === "string" ? args.baseBranch.trim() || undefined : undefined;
    const repo = parseRepoSpecArg(args.repo, ctx.workspace.repos, {
      ...(baseBranch ? { baseBranch } : {}),
      openPr: true,
      prDraft: true,
    });

    const task = await ctx.orchestrator.startTask(ctx.factory, {
      prompt,
      factoryId: ctx.workspace.id,
      ...(linkedTask ? { taskId: linkedTask.id } : {}),
      ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
      triggerSource: "coordinator",
      ...(typeof args.startStage === "string" && args.startStage.trim()
        ? { startStage: args.startStage.trim() }
        : {}),
      ...(repo ? { repo } : {}),
      ...(ctx.factoryResolution ? { factoryResolution: ctx.factoryResolution } : {}),
      ...(ctx.workspace.definitionSource ? { definitionSource: ctx.workspace.definitionSource } : {}),
    });

    if (linkedTask) {
      linkedTask =
        (await linkRunToTask(
          ctx.stateStore,
          ctx.workspace.id,
          linkedTask.id,
          task.id,
          onTaskUpdated,
        )) ?? linkedTask;
    }

    if (ctx.onTaskStarted) {
      ctx.onTaskStarted(task.id);
    } else {
      void ctx.orchestrator.runUntilBlocked(task.id).catch(() => {});
    }

    const runSummary = summarizeTaskForCoordinator(task, redactor);
    const boardTask = linkedTask ? summarizeProjectTaskForTool(linkedTask, redactor) : undefined;
    return {
      run: runSummary,
      blueprintRun: runSummary,
      ...(boardTask ? { task: boardTask, projectTask: boardTask } : { task: runSummary }),
      ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
    };
  }

  if (toolName === "message_worker_run") {
    const runId = typeof args.runId === "string" ? args.runId.trim() : "";
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!runId || !message) {
      throw new Error("Tool arguments 'runId' and 'message' are required.");
    }

    const run = await assertWorkspaceRun(ctx, runId);
    let interrupted = false;
    if (args.interrupt === true && run.status === "running") {
      await ctx.runEngine.interruptRun(runId);
      interrupted = true;
    }

    const res = await ctx.runEngine.submitFollowUp(runId, {
      content: message,
      author: "manager",
    });

    return {
      run: summarizeRunForCoordinator(res.run, redactor),
      messageId: res.message.id,
      interrupted,
    };
  }

  if (toolName === "stop_worker_run") {
    const runId = typeof args.runId === "string" ? args.runId.trim() : "";
    if (!runId) throw new Error("Tool argument 'runId' is required.");

    await assertWorkspaceRun(ctx, runId);
    const updated = await ctx.runEngine.cancelRun(runId);
    return {
      run: summarizeRunForCoordinator(updated, redactor),
    };
  }

  if (toolName === "stop_blueprint_run") {
    const blueprintRunId =
      typeof args.blueprintRunId === "string" && args.blueprintRunId.trim()
        ? args.blueprintRunId.trim()
        : typeof args.runId === "string" && args.runId.trim()
          ? args.runId.trim()
          : "";
    if (!blueprintRunId) throw new Error("Tool argument 'blueprintRunId' is required.");

    await assertWorkspaceTask(ctx, blueprintRunId);
    const updated = await ctx.orchestrator.stopBlueprintRun(blueprintRunId);
    const runSummary = summarizeTaskForCoordinator(updated, redactor);
    return {
      run: runSummary,
      blueprintRun: runSummary,
      task: runSummary,
    };
  }

  if (toolName === "list_factory_runs") {
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_LIST_LIMIT;
    const limit = Math.max(1, Math.min(rawLimit, MAX_LIST_LIMIT));
    const status = parseStatusFilter(args.status);

    const [runs, blueprintRuns, allOpenGates] = await Promise.all([
      ctx.stateStore.listRuns({
        factoryId: ctx.workspace.id,
        ...(status ? { status } : {}),
        limit,
      }),
      ctx.stateStore.listBlueprintRunsForFactory(ctx.workspace.id, limit),
      ctx.stateStore.listOpenGates(),
    ]);

    const blueprintIds = new Set(blueprintRuns.map((run) => run.id));
    const runIds = new Set(runs.map((run) => run.id));
    const openGates = allOpenGates.filter(
      (gate) => blueprintIds.has(gate.blueprintRunId) || runIds.has(gate.runId),
    );

    return {
      factoryId: ctx.workspace.id,
      runs: runs.map((run) => summarizeRunForCoordinator(run, redactor)),
      blueprintRuns: blueprintRuns.map((run) => summarizeTaskForCoordinator(run, redactor)),
      openGates: openGates.map((gate) => summarizeGateForCoordinator(gate, redactor)),
    };
  }

  if (toolName === "get_worker_status") {
    const runId = typeof args.runId === "string" ? args.runId.trim() : "";
    const blueprintRunId = typeof args.blueprintRunId === "string" ? args.blueprintRunId.trim() : "";
    if (!runId && !blueprintRunId) {
      throw new Error("At least one of tool arguments 'runId' or 'blueprintRunId' is required.");
    }

    const result: Record<string, unknown> = { factoryId: ctx.workspace.id };

    if (runId) {
      const run = await assertWorkspaceRun(ctx, runId, { allowTaskStageRun: true });
      const [diff, allOpenGates] = await Promise.all([
        ctx.runEngine.getRunDiff(run.id).catch(() => null),
        ctx.stateStore.listOpenGates(),
      ]);
      const openGates = allOpenGates.filter(
        (g) => g.runId === run.id || (run.blueprintRunId !== undefined && g.blueprintRunId === run.blueprintRunId),
      );
      result.run = summarizeRunForCoordinator(run, redactor);
      result.diffStats = diff?.stats ?? null;
      result.openGates = openGates.map((g) => summarizeGateForCoordinator(g, redactor));
    }

    if (blueprintRunId) {
      const task = await assertWorkspaceTask(ctx, blueprintRunId);
      const [taskRuns, gates] = await Promise.all([
        ctx.stateStore.listRunsForBlueprintRun(task.id),
        ctx.stateStore.listGatesForBlueprintRun(task.id),
      ]);
      const openGates = gates.filter((g) => g.status === "open");
      const blueprintSummary = summarizeTaskForCoordinator(task, redactor);
      result.task = blueprintSummary;
      result.blueprintRun = blueprintSummary;
      result.taskRuns = taskRuns.map((r) => summarizeRunForCoordinator(r, redactor));
      result.openGates = openGates.map((g) => summarizeGateForCoordinator(g, redactor));
    }

    return result;
  }

  if (toolName === "get_factory_health") {
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_LIST_LIMIT;
    const limit = Math.max(1, Math.min(rawLimit, MAX_LIST_LIMIT));
    const [runs, tasks, allOpenGates] = await Promise.all([
      ctx.stateStore.listRuns({ factoryId: ctx.workspace.id, limit: Math.max(limit, 50) }),
      ctx.stateStore.listBlueprintRunsForFactory(ctx.workspace.id, 200),
      ctx.stateStore.listOpenGates(),
    ]);
    const taskIds = new Set(tasks.map((task) => task.id));
    const runIds = new Set(runs.map((run) => run.id));
    const workspaceOpenGates = allOpenGates.filter(
      (gate) => taskIds.has(gate.blueprintRunId) || runIds.has(gate.runId),
    );
    const countByStatus = (items: Array<{ status: string }>) => {
      const counts: Record<string, number> = {};
      for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
      return counts;
    };
    const activeRunStatuses = new Set(["queued", "running", "paused_on_gate", "cancelling"]);
    const recentFailedRuns = runs
      .filter((run) => run.status === "failed")
      .sort((a, b) => String(b.updatedAt ?? b.finishedAt ?? "").localeCompare(String(a.updatedAt ?? a.finishedAt ?? "")))
      .slice(0, Math.min(limit, 10));
    const factory = ctx.factory;
    return {
      workspace: {
        id: ctx.workspace.id,
        name: redactor.redactString(ctx.workspace.name),
        status: ctx.workspace.status,
        definitionMode: ctx.workspace.definitionMode,
        definitionName: ctx.workspace.definitionName ?? null,
        repos: ctx.workspace.repos.map((repo) => redactor.redactString(`${repo.owner ?? ""}/${repo.name ?? ""}`)),
      },
      factory: factory
        ? {
            name: factory.name,
            foreman: {
              name: factory.foreman,
              worker: factory.workers[factory.foreman]?.name ?? null,
            },
            workers: Object.values(factory.workers).map((worker) => ({
              name: worker.name,
              role: worker.role,
              description: worker.description ? redactor.redactString(worker.description) : undefined,
            })),
            blueprint: factory.blueprint
              ? {
                  stages: Object.keys(factory.blueprint.stages),
                  entryStages: factory.blueprint.start.map((edge) => edge.stage),
                }
              : null,
          }
        : null,
      health: {
        runs: {
          inspected: runs.length,
          active: runs.filter((run) => activeRunStatuses.has(run.status)).length,
          byStatus: countByStatus(runs),
        },
        tasks: {
          total: tasks.length,
          byStatus: countByStatus(tasks),
        },
        openGates: workspaceOpenGates.length,
        recentFailedRuns: recentFailedRuns.map((run) => summarizeRunForCoordinator(run, redactor)),
      },
    };
  }

  if (toolName === "create_task") {
    const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
    if (!rawTitle) throw new Error("Tool argument 'title' is required.");
    const title = redactor.redactString(rawTitle).slice(0, 300);

    const status = args.status !== undefined ? parseProjectTaskStatus(args.status) : "queued";
    const priority = args.priority !== undefined ? parseProjectTaskPriority(args.priority) : "medium";
    const description =
      typeof args.description === "string" && args.description.trim()
        ? redactor.redactString(args.description.trim())
        : undefined;
    const notes =
      typeof args.notes === "string" && args.notes.trim()
        ? redactor.redactString(args.notes.trim())
        : undefined;
    const tags = args.tags !== undefined ? parseStringArrayArg(args.tags, "tags") : undefined;
    const linkedRunIds = parseLinkedRunIdsArg(args);
    const prRefs = args.prRefs !== undefined ? parsePrRefsArg(args.prRefs) : undefined;
    let attachments: AttachmentRef[] | undefined;
    if (args.attachments !== undefined) {
      const checked = await validateAttachmentRefs(args.attachments, {
        factoryId: ctx.workspace.id,
        factoryLibrary: ctx.factoryLibrary ?? ctx.workspaceLibrary,
        fieldName: "attachments",
      });
      if (!checked.ok) throw new Error(checked.error);
      attachments = checked.attachments;
    }

    let parentTaskId: string | undefined;
    if (typeof args.parentTaskId === "string" && args.parentTaskId.trim()) {
      const parent = await ctx.stateStore.getTask(ctx.workspace.id, args.parentTaskId.trim());
      if (!parent) {
        throw new Error(
          `Parent task '${args.parentTaskId.trim()}' not found in factory '${ctx.workspace.id}'.`,
        );
      }
      parentTaskId = parent.id;
    }

    const now = new Date().toISOString();
    const created = await ctx.stateStore.createTask({
      factoryId: ctx.workspace.id,
      ...(parentTaskId ? { parentTaskId } : {}),
      title,
      ...(description !== undefined ? { description } : {}),
      status,
      priority,
      ...(tags ? { tags } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      ...(linkedRunIds ? { linkedRunIds } : {}),
      ...(prRefs ? { prRefs } : {}),
      createdAt: now,
      updatedAt: now,
    });
    onTaskUpdated?.(created, "created");

    return {
      task: summarizeProjectTaskForTool(created, redactor),
    };
  }

  if (toolName === "update_task") {
    const taskIdOrKey =
      [args.taskId, args.taskKey, args.projectTaskId, args.blueprintRunId].find(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )?.trim() ?? "";
    if (!taskIdOrKey) {
      throw new Error("Tool argument 'taskId' (or 'taskKey') is required.");
    }

    const existing = await ctx.stateStore.getTask(ctx.workspace.id, taskIdOrKey);
    if (!existing) {
      throw new Error(`Task '${taskIdOrKey}' not found in factory '${ctx.workspace.id}'.`);
    }

    const patch: Parameters<StateStore["updateTask"]>[2] = {
      updatedAt: new Date().toISOString(),
    };
    if (args.title !== undefined) {
      if (typeof args.title !== "string" || !args.title.trim()) {
        throw new Error("Tool argument 'title' must be a non-empty string.");
      }
      patch.title = redactor.redactString(args.title.trim()).slice(0, 300);
    }
    if (args.description !== undefined) {
      if (args.description === null) {
        patch.description = null;
      } else if (typeof args.description === "string") {
        patch.description = redactor.redactString(args.description);
      } else {
        throw new Error("Tool argument 'description' must be a string or null.");
      }
    }
    if (args.status !== undefined) {
      patch.status = parseProjectTaskStatus(args.status);
    }
    if (args.priority !== undefined) {
      patch.priority = parseProjectTaskPriority(args.priority);
    }
    if (args.parentTaskId !== undefined) {
      if (args.parentTaskId === null || args.parentTaskId === "") {
        patch.parentTaskId = null;
      } else if (typeof args.parentTaskId === "string") {
        const parent = await ctx.stateStore.getTask(ctx.workspace.id, args.parentTaskId.trim());
        if (!parent) {
          throw new Error(
            `Parent task '${args.parentTaskId.trim()}' not found in factory '${ctx.workspace.id}'.`,
          );
        }
        if (parent.id === existing.id) {
          throw new Error("A Task cannot be its own parent.");
        }
        patch.parentTaskId = parent.id;
      } else {
        throw new Error("Tool argument 'parentTaskId' must be a string or null.");
      }
    }
    if (args.tags !== undefined) {
      patch.tags = parseStringArrayArg(args.tags, "tags");
    }
    if (args.notes !== undefined) {
      if (args.notes === null) {
        patch.notes = null;
      } else if (typeof args.notes === "string") {
        patch.notes = redactor.redactString(args.notes);
      } else {
        throw new Error("Tool argument 'notes' must be a string or null.");
      }
    }
    const linkedRunIds = parseLinkedRunIdsArg(args, existing.linkedRunIds);
    if (linkedRunIds !== undefined) {
      patch.linkedRunIds = linkedRunIds;
    }
    if (args.prRefs !== undefined) {
      patch.prRefs = parsePrRefsArg(args.prRefs);
    }
    if (args.attachments !== undefined) {
      const checked = await validateAttachmentRefs(args.attachments, {
        factoryId: ctx.workspace.id,
        factoryLibrary: ctx.factoryLibrary ?? ctx.workspaceLibrary,
        fieldName: "attachments",
      });
      if (!checked.ok) throw new Error(checked.error);
      patch.attachments = checked.attachments;
    }

    let expectedVersion: number | undefined;
    if (args.expectedVersion !== undefined && args.expectedVersion !== null) {
      if (
        typeof args.expectedVersion !== "number" ||
        !Number.isInteger(args.expectedVersion) ||
        args.expectedVersion < 0
      ) {
        throw new Error("Tool argument 'expectedVersion' must be a non-negative integer.");
      }
      expectedVersion = args.expectedVersion;
    }

    const updated = await ctx.stateStore.updateTask(
      ctx.workspace.id,
      existing.id,
      patch,
      expectedVersion,
    );
    if (!updated) {
      throw new Error(`Task '${taskIdOrKey}' not found in factory '${ctx.workspace.id}'.`);
    }
    onTaskUpdated?.(updated, "updated");

    return {
      task: summarizeProjectTaskForTool(updated, redactor),
    };
  }

  if (toolName === "list_tasks") {
    const status = parseProjectTaskStatusFilter(args.status);
    let parentTaskId: string | null | undefined;
    if (args.parentTaskId === null || args.parentTaskId === "root") {
      parentTaskId = null;
    } else if (typeof args.parentTaskId === "string" && args.parentTaskId.trim()) {
      const parent = await ctx.stateStore.getTask(ctx.workspace.id, args.parentTaskId.trim());
      parentTaskId = parent ? parent.id : args.parentTaskId.trim();
    }
    const tag = typeof args.tag === "string" && args.tag.trim() ? args.tag.trim() : undefined;
    const rawLimit =
      typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 50;
    const limit = Math.max(1, Math.min(rawLimit, 200));

    const tasks = await ctx.stateStore.listTasks(ctx.workspace.id, {
      ...(status !== undefined ? { status } : {}),
      ...(parentTaskId !== undefined ? { parentTaskId } : {}),
      ...(tag !== undefined ? { tag } : {}),
      limit,
    });

    return {
      factoryId: ctx.workspace.id,
      tasks: tasks.map((t) => summarizeProjectTaskForTool(t, redactor)),
    };
  }

  if (toolName === "AskUserQuestion") {
    const questions = normalizeUserQuestions(args);
    const record: UserQuestionRecord = {
      id: `uq-${randomUUID()}`,
      factoryId: ctx.workspace.id,
      ...(ctx.actorUserId ? { userId: ctx.actorUserId } : {}),
      questions,
      status: "open",
      createdAt: new Date().toISOString(),
    };
    await ctx.stateStore.createUserQuestion(record);
    try {
      await ctx.onUserQuestionOpened?.(record);
    } catch {
      // A failed notification must never stop the question from being asked.
    }
    return waitForCoordinatorUserQuestion(ctx, record);
  }

  if (WORKSPACE_LIBRARY_TOOL_NAMES.has(toolName)) {
    const factoryLibrary = ctx.factoryLibrary ?? ctx.workspaceLibrary ?? ctx.runEngine.getFactoryLibrary();
    return executeFactoryLibraryTool(
      {
        factoryId: ctx.workspace.id,
        role: "coordinator",
        factoryLibrary,
        runId: ctx.authorRunId,
        secretRedactor: redactor,
        onProjectDocumentUpdated: ctx.onProjectDocumentUpdated,
      },
      toolName,
      args,
    );
  }

  throw new Error(`Unknown coordinator tool '${toolName}'.`);
}

async function waitForCoordinatorUserQuestion(
  ctx: CoordinatorToolContext,
  record: UserQuestionRecord,
): Promise<unknown> {
  const deadline = Date.now() + (ctx.maxUserQuestionWaitMs ?? 110_000);
  const interval = ctx.userQuestionPollIntervalMs ?? 200;
  for (;;) {
    const current = await ctx.stateStore.getUserQuestion(record.id);
    if (!current) throw new Error(`Question '${record.id}' disappeared while waiting.`);
    if (current.status === "answered") {
      return {
        questionId: current.id,
        status: "answered",
        answers: current.answers ?? [],
      };
    }
    if (Date.now() >= deadline) {
      return {
        questionId: current.id,
        status: "pending",
        timedOut: true,
        note: "The user has not answered yet. They can answer from the question card in this factory; mention the open question in your reply.",
      };
    }
    await Bun.sleep(interval);
  }
}
