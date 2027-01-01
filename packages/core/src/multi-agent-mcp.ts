import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  RunMailboxKind,
  RunRecord,
  StateStore,
  UsageMetrics,
  UserQuestionRecord,
  WorkflowJobRecord,
  WorkflowStepRecord,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import type { SecretRedactor } from "./auth-guardrails.ts";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import {
  COORDINATOR_TOOLS,
  executeCoordinatorTool,
  executeFactoryLibraryTool,
  WORKSPACE_LIBRARY_TOOL_NAMES,
  WORKSPACE_LIBRARY_TOOLS,
} from "./coordinator-tools.ts";
import type { BlueprintOrchestrator } from "./orchestrator.ts";
import { findRootSession } from "./task-sessions.ts";
import type {
  LibraryDocumentUpdatedCallback,
  TaskUpdatedCallback,
} from "./task-run-sync.ts";
import { normalizeAllowedWritePaths, type FactoryLibrary } from "./workspace-library.ts";
import { presentInlineSubagent } from "./in-sandbox-subagents.ts";
import { normalizeUserQuestions } from "./user-questions.ts";
import {
  DYNAMIC_WORKER_FORBIDDEN_TOOLS,
  isDynamicWorkerRun,
} from "./dynamic-workers.ts";
import {
  resolveWorkflowConfig,
  validateWorkflowPlan,
  workerSpecForPlan,
  type ResolvedWorkflowConfig,
  type RuntimeWorkflowConfig,
} from "./workflow-types.ts";
import { cancelWorkflowJob } from "./workflow-executor.ts";

export const MULTI_AGENT_MCP_PATH = "/api/v1/mcp/multi-agent";
export const MULTI_AGENT_MCP_SERVER_NAME = "deepfactory-agents";

export type RunScopedTokenRole = "coordinator" | "worker";

export interface RunScopedTokenClaims {
  factoryId?: string;
  /** Legacy alias accepted while minting; new tokens always carry `factoryId`. */
  workspaceId?: string;
  role?: RunScopedTokenRole;
  /** Optional explicit Factory Library paths a factory worker is permitted to write. */
  allowedWritePaths?: string[];
  /** Optional user whose private Factory Manager context owns coordinator questions. */
  actorUserId?: string;
}

export interface RunScopedTokenPayload {
  runId: string;
  /** When the token was issued, in milliseconds. It stops working once the run ends after this. */
  iat: number;
  exp: number;
  /** Optional factory scope for Factory Manager or factory-linked turns. */
  factoryId?: string;
  /** Legacy pre-vocabulary workspace claim accepted during the compatibility window. */
  workspaceId?: string;
  /** Optional role claim ("coordinator" unlocks coordinator tools; defaults to "worker"). */
  role?: RunScopedTokenRole;
  /** Optional explicit normalized Factory Library paths permitted for worker writes. */
  allowedWritePaths?: string[];
  /** Optional user whose private Factory Manager context owns coordinator questions. */
  actorUserId?: string;
}

const TOKEN_PREFIX = "sf_run_";

function toBase64Url(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function signPayload(encodedPayload: string, secret: string): string {
  return toBase64Url(createHmac("sha256", secret).update(encodedPayload).digest());
}

/**
 * Mints a stateless HMAC-SHA256 bearer token scoped strictly to a single Cloud Agent Run
 * (or to a Factory Manager workspace when `claims.role === "coordinator"`).
 * Passed into the sandbox's `deepfactory-agents` MCP headers so an in-sandbox agent
 * can call its allowed tools without being able to spoof another runId or factoryId.
 */
export function createRunScopedToken(
  runId: string,
  secret: string,
  ttlSec = 24 * 60 * 60,
  claims?: RunScopedTokenClaims,
): string {
  const factoryId = claims?.factoryId?.trim() || claims?.workspaceId?.trim() || undefined;
  const role = claims?.role;
  if (role === "coordinator" && !factoryId) {
    throw new Error("Coordinator-scoped MCP token requires a non-empty 'factoryId' claim.");
  }
  let allowedWritePaths: string[] | undefined;
  if (claims?.allowedWritePaths && claims.allowedWritePaths.length > 0) {
    if (!factoryId) {
      throw new Error("MCP token 'allowedWritePaths' claim requires a non-empty 'factoryId' claim.");
    }
    allowedWritePaths = normalizeAllowedWritePaths(claims.allowedWritePaths);
  }
  const payload: RunScopedTokenPayload = {
    runId,
    iat: Date.now(),
    exp: Math.floor(Date.now() / 1000) + ttlSec,
    ...(factoryId ? { factoryId } : {}),
    ...(role ? { role } : {}),
    ...(allowedWritePaths && allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
    ...(claims?.actorUserId?.trim() ? { actorUserId: claims.actorUserId.trim() } : {}),
  };
  const encoded = toBase64Url(JSON.stringify(payload));
  const sig = signPayload(encoded, secret);
  return `${TOKEN_PREFIX}${encoded}.${sig}`;
}

export function verifyRunScopedToken(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): RunScopedTokenPayload | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0) return null;

  const encoded = body.slice(0, dotIdx);
  const providedSig = body.slice(dotIdx + 1);
  const expectedSig = signPayload(encoded, secret);

  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(encoded).toString("utf8")) as Partial<RunScopedTokenPayload>;
    const {
      runId,
      iat,
      exp,
      factoryId: rawFactoryId,
      workspaceId: rawLegacyWorkspaceId,
      role,
      allowedWritePaths,
      actorUserId: rawActorUserId,
    } = parsed;
    // Tokens from versions before `iat` could have been committed to a repository, so none are accepted.
    if (typeof runId !== "string" || typeof iat !== "number" || typeof exp !== "number") return null;
    if (exp < nowSec) return null;
    if (rawFactoryId !== undefined && (typeof rawFactoryId !== "string" || !rawFactoryId.trim())) {
      return null;
    }
    if (
      rawLegacyWorkspaceId !== undefined &&
      (typeof rawLegacyWorkspaceId !== "string" || !rawLegacyWorkspaceId.trim())
    ) {
      return null;
    }
    if (
      typeof rawFactoryId === "string" &&
      typeof rawLegacyWorkspaceId === "string" &&
      rawFactoryId.trim() !== rawLegacyWorkspaceId.trim()
    ) {
      return null;
    }
    const factoryId =
      typeof rawFactoryId === "string" && rawFactoryId.trim()
        ? rawFactoryId.trim()
        : typeof rawLegacyWorkspaceId === "string" && rawLegacyWorkspaceId.trim()
          ? rawLegacyWorkspaceId.trim()
          : undefined;
    if (role !== undefined && role !== "coordinator" && role !== "worker") {
      return null;
    }
    if (role === "coordinator" && !factoryId) {
      return null;
    }
    if (rawActorUserId !== undefined && typeof rawActorUserId !== "string") return null;
    let normalizedAllowedPaths: string[] | undefined;
    if (allowedWritePaths !== undefined) {
      if (!factoryId || !Array.isArray(allowedWritePaths)) return null;
      if (!allowedWritePaths.every((p): p is string => typeof p === "string")) return null;
      normalizedAllowedPaths = normalizeAllowedWritePaths(allowedWritePaths);
    }
    return {
      runId,
      iat,
      exp,
      ...(factoryId ? { factoryId } : {}),
      ...(role ? { role } : {}),
      ...(normalizedAllowedPaths && normalizedAllowedPaths.length > 0
        ? { allowedWritePaths: normalizedAllowedPaths }
        : {}),
      ...(typeof rawActorUserId === "string" && rawActorUserId.trim()
        ? { actorUserId: rawActorUserId.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export interface MultiAgentMcpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Shorter than the server's 120-second idle timeout, which would drop the connection first. */
const MAX_WAIT_SEC = 110;

export const FOREMAN_MCP_TOOLS: MultiAgentMcpToolDef[] = [
  {
    name: "decide",
    description:
      "Choose the next stage of the current Blueprint scope from its declared outgoing edges, or 'end' to finish the scope. This records your decision; the orchestrator acts on it when your turn ends.",
    inputSchema: {
      type: "object",
      required: ["nextStage"],
      properties: {
        nextStage: { type: "string", description: "The stage to run next, or 'end'." },
        reason: { type: "string", description: "Why this stage is next." },
        note: { type: "string", description: "Optional instruction appended to the next stage's prompt." },
      },
    },
  },
  {
    name: "open_gate",
    description:
      "Open a human approval gate declared on the current stage. The Blueprint Run pauses until the user answers in the work-item conversation.",
    inputSchema: {
      type: "object",
      required: ["gateName"],
      properties: {
        gateName: { type: "string", description: "Name of a gate declared on the current stage." },
        reason: { type: "string" },
      },
    },
  },
  {
    name: "ask_user",
    description:
      "Ask the user a question in the work-item conversation. The Blueprint Run pauses and your next turn receives the answer.",
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: { question: { type: "string", description: "The question to ask the user." } },
    },
  },
  {
    name: "message_worker",
    description:
      "Send a follow-up to a worker's existing conversation for this work item. The worker's reply comes back in your next turn.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        worker: { type: "string", description: "Name of the worker whose session gets the message." },
        sessionId: { type: "string", description: "Session id, when known." },
        text: { type: "string", description: "The message to send." },
      },
    },
  },
  {
    name: "finish",
    description: "Finish the current scope with a handoff summary for the user.",
    inputSchema: {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string", description: "Handoff summary for the user." } },
    },
  },
  {
    name: "read_session",
    description: "Read a worker session of this work item: its runs and their summaries.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        tail: { type: "number", description: "Only return this many latest runs." },
      },
    },
  },
  {
    name: "read_run",
    description: "Read one run of this work item: status, worker, outputs summary and errors.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: { runId: { type: "string" } },
    },
  },
];

export const FOREMAN_TOOL_NAMES = new Set(FOREMAN_MCP_TOOLS.map((tool) => tool.name));

/** The one extra tool a Blueprint worker run gets, to reach its task's foreman. */
export const FOREMAN_MESSAGE_TOOLS: MultiAgentMcpToolDef[] = [
  {
    name: "message_foreman",
    description:
      "Send a message or question to the foreman coordinating your Blueprint Run. The foreman reads it on its next turn and can reply to your session.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "What to tell the foreman." },
        question: { type: "boolean", description: "True when you need the foreman to answer." },
      },
    },
  },
];

export const FOREMAN_MESSAGE_TOOL_NAMES = new Set(FOREMAN_MESSAGE_TOOLS.map((tool) => tool.name));

/** Foreman-only tools for dynamic workflows (root standalone Agent Run whose worker is foreman). */
export const WORKFLOW_MCP_TOOLS: MultiAgentMcpToolDef[] = [
  {
    name: "run_workflow",
    description:
      "Start a durable dynamic workflow job: the server runs your JavaScript strategy and dispatches each agent() call as a separate child Cloud Agent Run staffed by a run-scoped dynamic worker. Only a root foreman Agent Run can call this. Returns immediately after validation/enqueue; poll with wait_for_workflow. Plan: { workers, code, args?, limits? }. Each worker spec has name, systemPrompt, optional description/role ('implement'|'review'|'verify'|'research')/harness/model/reasoningLevel/skills/applyChanges (default false; no secrets/networkPolicy/mcpServers/hooks/runner/spawnableBy/requiredRepos; never 'foreman'). Script API (async function body, top-level await/return allowed): globals args (deep-frozen JSON), await agent({ worker, prompt, title?, schema?, changes?: 'apply'|'none', timeoutSec? }), await parallel(tasks), await pipeline(items, fn), phase(title), log(message). Returns parsed JSON when schema (JSON Schema draft 2020-12, <=16 KiB) is given, else the child's final summary. No import/require/process/fetch/fs/network/shell/timers/console/Date/Math.random (replay deterministic). Patterns: fan-out read-only reviewers then synthesize; classify-and-act; adversarial verification; loop-until-check-passes; use changes:'apply' (or applyChanges:true) only for steps that edit the root workspace (applies are serialized by ordinal; conflicts fail the step). Caps: maxWorkersPerPlan/maxStepsPerPlan/maxAgentsPerRun/maxPlansPerRun/maxParallel; dynamic workers cannot spawn children or workflows.",
    inputSchema: {
      type: "object",
      required: ["workers", "code"],
      properties: {
        workers: {
          type: "array",
          description: "1..maxWorkersPerPlan dynamic worker specs; unique names, never 'foreman'.",
          items: { type: "object" },
        },
        code: {
          type: "string",
          description: "JavaScript async-function body executed in the isolated workflow runtime.",
        },
        args: {
          description: "Optional JSON value exposed as the deep-frozen `args` global (default {}).",
        },
        limits: {
          type: "object",
          description: "Optional per-job caps: { maxAgents?, maxParallel? } (clamped to server limits).",
          properties: {
            maxAgents: { type: "number" },
            maxParallel: { type: "number" },
          },
        },
      },
    },
  },
  {
    name: "wait_for_workflow",
    description:
      "Wait up to min(110s, timeoutSec default 60) for a workflow job to reach a terminal status, then return its status/result/error, clamped step summaries (ordinal, worker, title, status, childRunId, result/error, usage) and recent workflow logs. While waiting, your worker concurrency slot is lent to the job's child runs so they can start even at worker.concurrency 1. Does not create or duplicate work.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string", description: "The workflow job id returned by run_workflow." },
        timeoutSec: {
          type: "number",
          description: `Maximum seconds to wait (1 to ${MAX_WAIT_SEC}, default 60).`,
        },
      },
    },
  },
  {
    name: "list_workflow_jobs",
    description:
      "List this root run's workflow jobs with status, planRevision, worker names, step count, clamped result/error summary, timestamps and usage. Excludes scripts and prompts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cancel_workflow",
    description:
      "Cancel one workflow job owned by this root run and its running/queued child runs. The root run keeps going.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string", description: "The workflow job id to cancel." },
      },
    },
  },
];

export const WORKFLOW_TOOL_NAMES = new Set(WORKFLOW_MCP_TOOLS.map((tool) => tool.name));

export const MULTI_AGENT_MCP_TOOLS: MultiAgentMcpToolDef[] = [
  {
    name: "spawn_child_run",
    description:
      "Spawn a child Cloud Agent Run to handle a delegated subtask in parallel or synchronously. The child works on a copy of your files as they are now, including uncommitted and new ones but not files git ignores. Its changes stay out of your workspace and your pull request until you call apply_child_changes. Respects factory spawnableBy permissions and posts results back to your mailbox upon completion.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Detailed instructions for the child agent.",
        },
        title: {
          type: "string",
          description: "Optional short title for the child run.",
        },
        worker: {
          type: "string",
          description: "Name of a worker in the factory. Defaults to your own worker.",
        },
        harness: {
          type: "string",
          description: "Optional harness adapter override (e.g. claude-code, codex).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        wait: {
          type: "boolean",
          description:
            `If true, wait up to ${MAX_WAIT_SEC} seconds for the child run to finish and return its summary. If it takes longer, it keeps going: call wait_for_children. Defaults to false (async background spawn).`,
        },
      },
    },
  },
  {
    name: "spawn_subagent",
    description:
      "Start an in-sandbox subagent inside your own sandbox, working tree and environment. Unlike spawn_child_run, it does NOT get a new sandbox or copy of your files: edits it makes are immediately in your workspace, with no apply_child_changes step. It gets a fresh harness session in an isolated runtime directory and shares your run's events, status, cancellation and budget. By default the call waits up to a bounded timeout for it to finish and returns its compressed summary; pass wait:false to run it in the background (then call wait_for_subagents or list_subagents). Up to 10 inline subagents may run concurrently by default, but they all share ONE working tree: give parallel subagents disjoint files, or make them read-only, so they don't overwrite each other's edits.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Detailed instructions for the in-sandbox subagent.",
        },
        title: {
          type: "string",
          description: "Optional short title for the subagent.",
        },
        worker: {
          type: "string",
          description:
            "Optional worker name from the same factory. Defaults to your own worker and must allow being spawned by your worker through spawnableBy.",
        },
        harness: {
          type: "string",
          description:
            "Optional harness adapter override (defaults to your own harness). Staged into an isolated runtime directory.",
        },
        model: {
          type: "string",
          description: "Optional model override (defaults to the model of your run).",
        },
        reasoningLevel: {
          type: "string",
          description: "Optional reasoning level override.",
        },
        wait: {
          type: "boolean",
          description:
            `Wait up to ${MAX_WAIT_SEC} seconds for the subagent to finish and return its summary. Defaults to true; set false for background execution.`,
        },
        timeoutSec: {
          type: "number",
          description: `Maximum seconds this tool call waits when wait is true (1 to ${MAX_WAIT_SEC}, default ${MAX_WAIT_SEC}).`,
        },
      },
    },
  },
  {
    name: "list_subagents",
    description:
      "List the in-sandbox subagents started by this run (shared sandbox), with status, prompt, transcript summary and usage. Separate-sandbox child runs are listed by list_child_runs.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "wait_for_subagents",
    description:
      "Wait until the specified in-sandbox subagents (or all of this run's in-sandbox subagents) finish, or the timeout expires, then return their statuses and compressed summaries.",
    inputSchema: {
      type: "object",
      properties: {
        subagentIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of inline subagent IDs to wait for.",
        },
        timeoutSec: {
          type: "number",
          description: `Maximum seconds to wait (1 to ${MAX_WAIT_SEC}, default 60).`,
        },
      },
    },
  },
  {
    name: "list_child_runs",
    description:
      "List all child Cloud Agent Runs spawned by the current run, including status, title, branch/PR outcome, and latest summary.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_child_run",
    description:
      "Inspect detailed status, output summary, git outcome, and error diagnostics for a specific child run (or parent run).",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "The ID of the child (or parent) run to inspect.",
        },
      },
    },
  },
  {
    name: "get_child_changes",
    description:
      "Read what a finished child run changed: the files, and the diff against the files it started from. Use it to review a child's work before apply_child_changes.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "The ID of your child run." },
        path: { type: "string", description: "Only show this file." },
        offset: {
          type: "number",
          description: "Where to continue a long diff. Use nextOffset from the previous call.",
        },
      },
    },
  },
  {
    name: "apply_child_changes",
    description:
      "Merge a finished child run's changes into your workspace, as uncommitted changes. If any file conflicts with your changes or another child's, nothing is applied, and each conflict is listed with what's wrong. If one side renamed a file the other edited, the edits go to the renamed file, which is listed under moved.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "The ID of your child run." },
        allowConflicts: {
          type: "boolean",
          description:
            "Apply anyway, and resolve the conflicts yourself. Overlapping edits get conflict markers. Where two versions can't share a file, such as an image, the second one is next to it, at the conflict's otherVersion. Deleted files that the other side changed are kept.",
        },
        allowUnfinished: {
          type: "boolean",
          description: "Apply the changes of a child that failed or was cancelled.",
        },
      },
    },
  },
  {
    name: "send_mailbox_message",
    description:
      "Post a durable message into the inter-agent mailbox addressed to one of your child runs or your parent run.",
    inputSchema: {
      type: "object",
      required: ["toRunId", "body"],
      properties: {
        toRunId: {
          type: "string",
          description: "Target run ID (must be one of your child runs or your parent run).",
        },
        body: {
          type: "string",
          description: "Message content.",
        },
        kind: {
          type: "string",
          enum: ["message", "question", "status", "result"],
          description: "Message category (defaults to 'message').",
        },
      },
    },
  },
  {
    name: "read_mailbox",
    description:
      "Read durable mailbox messages sent to or from the current run (including automatic result reports from completed child runs).",
    inputSchema: {
      type: "object",
      properties: {
        unreadOnly: {
          type: "boolean",
          description: "When true, return only unread incoming messages addressed to this run.",
        },
        markAsRead: {
          type: "boolean",
          description: "When true, mark returned incoming messages as read.",
        },
      },
    },
  },
  {
    name: "wait_for_children",
    description:
      "Wait until the specified child runs (or all child runs of the current run) reach a terminal status (succeeded, failed, or cancelled) and return their summaries.",
    inputSchema: {
      type: "object",
      properties: {
        runIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of child run IDs to wait for. Omit to wait for all children.",
        },
        timeoutSec: {
          type: "number",
          description: `Maximum seconds to wait (1 to ${MAX_WAIT_SEC}, default 60).`,
        },
      },
    },
  },
  {
    name: "AskUserQuestion",
    description:
      "Ask the user one or more multiple-choice questions when you need a human decision, missing requirement, or preference to continue. The question appears in the run's chat with clickable options, and this call waits for the user's answer. Each question MUST have 2-4 options and ALWAYS exactly one recommended option: put the recommended option first and end its label with ' (Recommended)', for example 'Option 1 (Recommended)'. The server also enforces this by marking the first option recommended if you don't. The user may write their own answer instead of choosing an option. If the call times out, the question stays open: call wait_for_user_answer with its questionId to keep waiting.",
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
              header: {
                type: "string",
                description: "Optional short label shown above the question (for example 'Database').",
              },
              question: {
                type: "string",
                description: "The question to ask, in one clear sentence.",
              },
              multiSelect: {
                type: "boolean",
                description: "When true, the user may choose more than one option (default false).",
              },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                description:
                  "2-4 options. Mark the recommended option with ' (Recommended)' at the end of its label and put it first.",
                items: {
                  type: "object",
                  required: ["label"],
                  properties: {
                    label: {
                      type: "string",
                      description:
                        "Option label. The recommended option's label must end with ' (Recommended)', e.g. 'Option 1 (Recommended)'.",
                    },
                    description: {
                      type: "string",
                      description: "Optional short explanation of what this option means.",
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "wait_for_user_answer",
    description:
      "Keep waiting for the user to answer a question from a previous AskUserQuestion call that timed out. Returns the answers once the user responds.",
    inputSchema: {
      type: "object",
      required: ["questionId"],
      properties: {
        questionId: {
          type: "string",
          description: "The questionId returned by AskUserQuestion.",
        },
        timeoutSec: {
          type: "number",
          description: `Maximum seconds to wait (1 to ${MAX_WAIT_SEC}, default ${MAX_WAIT_SEC}).`,
        },
      },
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function jsonRpcOk(id: string | number | null | undefined, result: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      result,
    }),
    {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  httpStatus = 200,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    }),
    {
      status: httpStatus,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function summarizeRunForMcp(run: RunRecord): Record<string, unknown> {
  return {
    id: run.id,
    parentRunId: run.parentRunId ?? null,
    title: run.title ?? null,
    workerName: run.workerName,
    harnessType: run.harnessType,
    status: run.status,
    summary: typeof run.outputs?.summary === "string" ? run.outputs.summary : null,
    structuredOutput:
      run.outputs && Object.hasOwn(run.outputs, "structuredOutput")
        ? run.outputs.structuredOutput
        : null,
    gitOutcome: run.gitOutcome ?? null,
    usage: run.usage ?? null,
    errorCode: run.errorCode ?? null,
    errorMessage: run.errorMessage ?? null,
    createdAt: run.createdAt ?? run.startedAt,
    finishedAt: run.finishedAt ?? null,
  };
}

function isTerminalStatus(status: RunRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function clampWorkflowText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function clampWorkflowValue(value: unknown, maxChars: number): unknown {
  if (typeof value === "string") {
    return value.length <= maxChars ? value : { truncated: true, preview: value.slice(0, maxChars) };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) return null;
  if (serialized.length <= maxChars) return value;
  return { truncated: true, preview: serialized.slice(0, maxChars) };
}

function summarizeWorkflowValue(value: unknown, maxChars: number): string {
  if (typeof value === "string") return clampWorkflowText(value, maxChars);
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : clampWorkflowText(text, maxChars);
  } catch {
    return String(value).slice(0, maxChars);
  }
}

function aggregateStepUsage(steps: WorkflowStepRecord[]): UsageMetrics | undefined {
  let found = false;
  const total: UsageMetrics = { inputTokens: 0, outputTokens: 0 };
  for (const step of steps) {
    if (!step.usage) continue;
    found = true;
    total.inputTokens += step.usage.inputTokens;
    total.outputTokens += step.usage.outputTokens;
    if (step.usage.cachedInputTokens) {
      total.cachedInputTokens = (total.cachedInputTokens ?? 0) + step.usage.cachedInputTokens;
    }
    if (step.usage.costUsd !== undefined) {
      total.costUsd = (total.costUsd ?? 0) + step.usage.costUsd;
    }
  }
  return found ? total : undefined;
}

function presentWorkflowStep(step: WorkflowStepRecord): Record<string, unknown> {
  return {
    ordinal: step.ordinal,
    stepId: step.id,
    worker: step.workerName,
    title: step.title ?? null,
    status: step.status,
    childRunId: step.childRunId ?? null,
    ...(step.result !== undefined ? { result: clampWorkflowValue(step.result, 4000) } : {}),
    ...(step.error ? { error: clampWorkflowText(step.error, 2000) } : {}),
    ...(step.usage ? { usage: step.usage } : {}),
  };
}

export interface MultiAgentMcpServerOptions {
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  tokenSecret: string;
  /** Optional BlueprintOrchestrator enabling coordinator-role MCP calls to manage Blueprint Runs. */
  orchestrator?: BlueprintOrchestrator;
  /** Optional getter for the active server CompiledFactory (used by coordinator-role MCP calls). */
  getFactory?: () => CompiledFactory | undefined;
  /** Optional FactoryLibrary instance (defaults to runEngine.getFactoryLibrary()). */
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  /** Optional SecretRedactor applied to coordinator and Library tool responses. */
  secretRedactor?: SecretRedactor;
  /** Optional cap on simultaneously active child runs and Blueprint Runs per factory. */
  maxActiveChildrenPerWorkspace?: number;
  /** Optional UTC daily spend cap (USD) per workspace across coordinator turns and workspace runs. */
  maxDailySpendUsd?: number;
  /** Optional callback to run newly started Blueprint Runs asynchronously (with SSE broadcasting). */
  onTaskStarted?: (blueprintRunId: string) => void;
  /** Optional callback invoked when coordinator tools create/update board task rows. */
  onTaskUpdated?: TaskUpdatedCallback;
  /** @deprecated Use `onTaskUpdated`. */
  onProjectTaskUpdated?: TaskUpdatedCallback;
  /** Optional callback invoked when coordinator or worker store_write updates library document rows. */
  onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
  /** Polling interval in ms used by wait_for_children (default 200ms). */
  pollIntervalMs?: number;
  /** Longest a spawn_child_run or AskUserQuestion call stays open. */
  maxWaitMs?: number;
  /** Called when an agent asks the user a question, so the UI can refresh. */
  onUserQuestionOpened?: (question: UserQuestionRecord) => void | Promise<void>;
  /** Server dynamic workflow limits (defaults from spec §4.6). */
  workflowConfig?: RuntimeWorkflowConfig | ResolvedWorkflowConfig;
  /** Called after run_workflow persists a queued job, to wake the workflow executor. */
  onWorkflowJobQueued?: () => void;
}

/**
 * Streamable HTTP JSON-RPC 2.0 MCP server enabling live agents inside any sandbox
 * (Claude Code, Codex, custom harnesses) to autonomously spawn child runs,
 * inspect child progress, wait for completion, exchange durable mailbox messages,
 * access ACL-gated Factory Library tools (`store_list`, `store_read`, `store_write`)
 * when running inside a workspace, and enabling coordinator-role tokens
 * (`role: "coordinator"`, `factoryId`) to invoke the workspace Factory Manager
 * toolset (including board tools `create_task`/`update_task`/`list_tasks`) over the same endpoint.
 */
export class MultiAgentMcpServer {
  private readonly stateStore: StateStore;
  private readonly runEngine: CloudAgentRunEngine;
  private readonly tokenSecret: string;
  private readonly orchestrator?: BlueprintOrchestrator;
  private readonly getFactory?: () => CompiledFactory | undefined;
  private readonly factoryLibrary?: FactoryLibrary;
  private readonly secretRedactor?: SecretRedactor;
  private readonly maxActiveChildrenPerWorkspace?: number;
  private readonly maxDailySpendUsd?: number;
  private readonly onTaskStarted?: (blueprintRunId: string) => void;
  private readonly onTaskUpdated?: TaskUpdatedCallback;
  private readonly onProjectDocumentUpdated?: LibraryDocumentUpdatedCallback;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly onUserQuestionOpened?: (question: UserQuestionRecord) => void | Promise<void>;
  private readonly workflowConfig: ResolvedWorkflowConfig;
  private readonly onWorkflowJobQueued?: () => void;

  constructor(options: MultiAgentMcpServerOptions) {
    this.stateStore = options.stateStore;
    this.runEngine = options.runEngine;
    this.tokenSecret = options.tokenSecret;
    this.orchestrator = options.orchestrator;
    this.getFactory = options.getFactory;
    this.factoryLibrary = options.factoryLibrary ?? options.workspaceLibrary;
    this.secretRedactor = options.secretRedactor;
    this.maxActiveChildrenPerWorkspace = options.maxActiveChildrenPerWorkspace;
    this.maxDailySpendUsd = options.maxDailySpendUsd;
    this.onTaskStarted = options.onTaskStarted;
    this.onTaskUpdated = options.onTaskUpdated ?? options.onProjectTaskUpdated;
    this.onProjectDocumentUpdated = options.onProjectDocumentUpdated;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.maxWaitMs = options.maxWaitMs ?? MAX_WAIT_SEC * 1000;
    this.onUserQuestionOpened = options.onUserQuestionOpened;
    this.workflowConfig = resolveWorkflowConfig(options.workflowConfig);
    this.onWorkflowJobQueued = options.onWorkflowJobQueued;
  }

  private async assertRelatedRun(callerRun: RunRecord, targetRunId: string): Promise<RunRecord> {
    if (targetRunId === callerRun.id) return callerRun;
    const target = await this.stateStore.getRun(targetRunId);
    if (!target) {
      throw new Error(`Run '${targetRunId}' not found.`);
    }
    const isChild = target.parentRunId === callerRun.id;
    const isParent = callerRun.parentRunId === target.id;
    if (!isChild && !isParent) {
      throw new Error(
        `Access denied: run '${targetRunId}' is not a direct child or parent of run '${callerRun.id}'.`,
      );
    }
    return target;
  }

  async handleHttpRequest(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed. Use POST with JSON-RPC 2.0." }), {
        status: 405,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const authHeader = req.headers.get("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const verified = verifyRunScopedToken(bearer, this.tokenSecret);
    if (!verified) {
      return jsonRpcError(null, -32001, "Missing or invalid run-scoped MCP Bearer token.", 401);
    }

    const isCoordinator = verified.role === "coordinator";
    let callerRun: RunRecord | null = null;
    let coordinatorWorkspace = null;

    if (isCoordinator) {
      if (!verified.factoryId) {
        return jsonRpcError(null, -32001, "Coordinator token requires a factoryId claim.", 401);
      }
      coordinatorWorkspace = await this.stateStore.getFactory(verified.factoryId);
      if (!coordinatorWorkspace || coordinatorWorkspace.status === "archived") {
        return jsonRpcError(
          null,
          -32001,
          `Coordinator factory '${verified.factoryId}' does not exist or is archived.`,
          401,
        );
      }
      // If the coordinator turn is also backed by a RunRecord, enforce the same liveness & workspace bounds.
      callerRun = await this.stateStore.getRun(verified.runId);
      if (callerRun) {
        if (callerRun.factoryId && callerRun.factoryId !== coordinatorWorkspace.id) {
          return jsonRpcError(null, -32001, "Token runId does not match token factoryId.", 401);
        }
        if (
          isTerminalStatus(callerRun.status) ||
          (callerRun.finishedAt && verified.iat <= Date.parse(callerRun.finishedAt))
        ) {
          return jsonRpcError(null, -32001, "This token stopped working when its run ended.", 401);
        }
      }
    } else {
      callerRun = await this.stateStore.getRun(verified.runId);
      if (!callerRun) {
        return jsonRpcError(null, -32001, `Caller run '${verified.runId}' no longer exists.`, 401);
      }

      // A finished run can start again for a reply, with a new token. `finishedAt` still holds the
      // previous end then, which keeps the old token from working again.
      if (
        isTerminalStatus(callerRun.status) ||
        (callerRun.finishedAt && verified.iat <= Date.parse(callerRun.finishedAt))
      ) {
        return jsonRpcError(null, -32001, "This token stopped working when its run ended.", 401);
      }

      // When a worker token carries a factoryId claim, verify that the run (or its Blueprint task)
      // actually belongs to that non-archived workspace.
      if (verified.factoryId) {
        const callerTask = callerRun.blueprintRunId ? await this.stateStore.getBlueprintRun(callerRun.blueprintRunId) : null;
        const effectiveWorkspaceId = callerRun.factoryId ?? callerTask?.factoryId;
        if (effectiveWorkspaceId !== verified.factoryId) {
          return jsonRpcError(null, -32001, "Token runId does not match token factoryId.", 401);
        }
        const workerWorkspace = await this.stateStore.getFactory(verified.factoryId);
        if (!workerWorkspace || workerWorkspace.status === "archived") {
          return jsonRpcError(
            null,
            -32001,
            `Factory '${verified.factoryId}' does not exist or is archived.`,
            401,
          );
        }
      }
    }

    let rpc: JsonRpcRequest;
    try {
      rpc = (await req.json()) as JsonRpcRequest;
    } catch {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON-RPC payload.", 400);
    }

    const method = rpc.method ?? "";

    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    if (method === "ping") {
      return jsonRpcOk(rpc.id, {});
    }

    if (method === "initialize") {
      return jsonRpcOk(rpc.id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: {
          name: MULTI_AGENT_MCP_SERVER_NAME,
          version: "0.2.0",
        },
      });
    }

    if (method === "tools/list") {
      const workerTools = verified.factoryId
        ? [...MULTI_AGENT_MCP_TOOLS, ...WORKSPACE_LIBRARY_TOOLS]
        : MULTI_AGENT_MCP_TOOLS;
      if (isCoordinator) return jsonRpcOk(rpc.id, { tools: COORDINATOR_TOOLS });
      const isForeman = callerRun ? await this.isForemanCaller(callerRun) : false;
      const isBlueprintWorker = callerRun && !isForeman ? await this.isBlueprintWorkerCaller(callerRun) : false;
      const dynamicWorker = callerRun ? isDynamicWorkerRun(callerRun) : false;
      const workflowForeman = callerRun ? await this.isWorkflowForemanCaller(callerRun) : false;
      const visibleWorkerTools = dynamicWorker
        ? workerTools.filter((tool) => !DYNAMIC_WORKER_FORBIDDEN_TOOLS.has(tool.name))
        : workerTools;
      const withWorkflow = workflowForeman && !dynamicWorker
        ? [...visibleWorkerTools, ...WORKFLOW_MCP_TOOLS]
        : visibleWorkerTools;
      return jsonRpcOk(rpc.id, {
        tools: isForeman
          ? [...withWorkflow, ...FOREMAN_MCP_TOOLS]
          : isBlueprintWorker
            ? [...withWorkflow, ...FOREMAN_MESSAGE_TOOLS]
            : withWorkflow,
      });
    }

    if (method === "tools/call") {
      const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
      const args =
        rpc.params?.arguments && typeof rpc.params.arguments === "object"
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};

      try {
        if (
          !isCoordinator &&
          callerRun &&
          isDynamicWorkerRun(callerRun) &&
          DYNAMIC_WORKER_FORBIDDEN_TOOLS.has(toolName)
        ) {
          throw new Error(
            `Dynamic worker runs can't use '${toolName}'. They can't start child runs, subagents, or workflows.`,
          );
        }
        let result: unknown;
        if (WORKFLOW_TOOL_NAMES.has(toolName)) {
          if (isCoordinator || !callerRun || !(await this.isWorkflowForemanCaller(callerRun))) {
            throw new Error(
              `Tool '${toolName}' is only available to a root standalone foreman Agent Run.`,
            );
          }
          result = await this.invokeWorkflowTool(callerRun, toolName, args);
        } else if (isCoordinator) {
          result = await this.invokeCoordinatorTool(
            coordinatorWorkspace!,
            verified.runId,
            toolName,
            args,
            verified.actorUserId,
          );
        } else if (
          FOREMAN_TOOL_NAMES.has(toolName) &&
          callerRun &&
          (await this.isForemanCaller(callerRun))
        ) {
          result = await this.invokeForemanTool(callerRun, toolName, args);
        } else if (
          FOREMAN_MESSAGE_TOOL_NAMES.has(toolName) &&
          callerRun &&
          (await this.isBlueprintWorkerCaller(callerRun))
        ) {
          result = await this.invokeMessageForeman(callerRun, args);
        } else if (verified.factoryId && WORKSPACE_LIBRARY_TOOL_NAMES.has(toolName)) {
          result = await executeFactoryLibraryTool(
            {
              factoryId: verified.factoryId,
              role: "worker",
              factoryLibrary: this.factoryLibrary ?? this.runEngine.getFactoryLibrary(),
              runId: callerRun!.id,
              allowedWritePaths: verified.allowedWritePaths,
              secretRedactor: this.secretRedactor,
              onProjectDocumentUpdated: this.onProjectDocumentUpdated,
            },
            toolName,
            args,
          );
        } else {
          result = await this.invokeTool(callerRun!, toolName, args);
        }
        return jsonRpcOk(rpc.id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        return jsonRpcOk(rpc.id, {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        });
      }
    }

    return jsonRpcError(rpc.id, -32601, `Method '${method}' not found.`);
  }

  /** Whether this run is the foreman (root session) of a Blueprint Run. */
  private async isForemanCaller(callerRun: RunRecord): Promise<boolean> {
    if (!callerRun.blueprintRunId) return false;
    const root = findRootSession(await this.stateStore.listSessionsForBlueprintRun(callerRun.blueprintRunId));
    return root?.primaryRunId === callerRun.id;
  }

  /** Whether this run is a worker run of a Blueprint Run whose foreman can take messages. */
  private async isBlueprintWorkerCaller(callerRun: RunRecord): Promise<boolean> {
    if (!callerRun.blueprintRunId) return false;
    const root = findRootSession(await this.stateStore.listSessionsForBlueprintRun(callerRun.blueprintRunId));
    return Boolean(root?.primaryRunId && root.primaryRunId !== callerRun.id);
  }

  /** Only a root standalone Agent Run whose resolved worker role is foreman may run workflows. */
  private async isWorkflowForemanCaller(callerRun: RunRecord): Promise<boolean> {
    if (callerRun.parentRunId || callerRun.blueprintRunId) return false;
    if (isDynamicWorkerRun(callerRun)) return false;
    const engine = this.runEngine as unknown as {
      resolveRunFactory?: (run: RunRecord) => Promise<CompiledFactory | undefined>;
    };
    if (typeof engine.resolveRunFactory !== "function") return false;
    const factory = await engine.resolveRunFactory(callerRun);
    if (!factory) return false;
    const worker = factory.workers[callerRun.workerName];
    return worker?.role === "foreman";
  }

  private async invokeWorkflowTool(
    callerRun: RunRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (toolName === "run_workflow") return this.runWorkflowTool(callerRun, args);
    if (toolName === "wait_for_workflow") return this.waitWorkflowTool(callerRun, args);
    if (toolName === "list_workflow_jobs") return this.listWorkflowJobsTool(callerRun);
    if (toolName === "cancel_workflow") return this.cancelWorkflowTool(callerRun, args);
    throw new Error(`Unknown workflow tool '${toolName}'.`);
  }

  private redactWorkflowText(text: string): string {
    return this.secretRedactor ? this.secretRedactor.redactString(text) : text;
  }

  private redactWorkflowValue(value: unknown): unknown {
    return this.secretRedactor ? this.secretRedactor.redactUnknown(value) : value;
  }

  private async runWorkflowTool(
    callerRun: RunRecord,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const engine = this.runEngine as unknown as {
      resolveRunFactory?: (run: RunRecord) => Promise<CompiledFactory | undefined>;
      getHarnesses?: () => Record<string, unknown>;
    };
    const factory =
      typeof engine.resolveRunFactory === "function"
        ? await engine.resolveRunFactory(callerRun)
        : undefined;
    const jobs = await this.stateStore.listWorkflowJobsForRun(callerRun.id);
    let existingAgentCount = 0;
    for (const job of jobs) {
      const steps = await this.stateStore.listWorkflowSteps(job.id);
      existingAgentCount += steps.filter((step) => step.childRunId !== undefined).length;
    }
    const validation = validateWorkflowPlan(args, {
      config: this.workflowConfig,
      ...(factory ? { factory } : {}),
      ...(typeof engine.getHarnesses === "function" ? { harnesses: engine.getHarnesses() } : {}),
      parentRun: callerRun,
      existingJobCount: jobs.length,
      existingAgentCount,
    });
    if (!validation.ok) {
      throw new Error(
        `Workflow plan rejected:\n- ${validation.problems.join("\n- ")}`,
      );
    }
    const plan = validation.plan;
    const planRevision = jobs.reduce((max, job) => Math.max(max, job.planRevision), 0) + 1;
    const jobId = `wfj_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const safeScript = this.redactWorkflowText(plan.code);
    const safeArgs = this.redactWorkflowValue(plan.args ?? {});
    const safeGraph = plan.graph
      ? (this.redactWorkflowValue(plan.graph) as WorkflowJobRecord["graph"])
      : undefined;
    const safeSpecs = plan.workers.map((worker) => {
      const spec = workerSpecForPlan(worker);
      return this.redactWorkflowValue(spec) as Record<string, unknown>;
    });
    const job = await this.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: callerRun.id,
      ...(callerRun.factoryId ? { factoryId: callerRun.factoryId } : {}),
      planRevision,
      status: "queued",
      script: safeScript,
      args: safeArgs,
      limits: plan.limits,
      ...(safeGraph ? { graph: safeGraph } : {}),
      createdAt,
      updatedAt: createdAt,
    });
    await this.stateStore.addWorkflowWorkers(
      plan.workers.map((worker, index) => ({
        id: `wfw_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
        jobId,
        parentRunId: callerRun.id,
        name: worker.name,
        spec: safeSpecs[index]!,
        createdAt,
      })),
    );
    try {
      this.onWorkflowJobQueued?.();
    } catch {
      // Waking the executor is best-effort; the poll loop picks the job up.
    }
    return {
      jobId: job.id,
      status: job.status,
      planRevision: job.planRevision,
      workers: plan.workers.map((worker) => worker.name),
      limits: plan.limits,
    };
  }

  private async waitWorkflowTool(
    callerRun: RunRecord,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) throw new Error("Tool argument 'jobId' is required.");
    const owned = await this.stateStore.getWorkflowJob(jobId);
    if (!owned) throw new Error(`Workflow job '${jobId}' not found.`);
    if (owned.parentRunId !== callerRun.id) {
      throw new Error(`Access denied: workflow job '${jobId}' is not owned by this run.`);
    }
    const requested =
      typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
        ? args.timeoutSec
        : 60;
    const timeoutSec = Math.min(
      MAX_WAIT_SEC,
      Math.max(1, Math.min(requested, Math.floor(this.maxWaitMs / 1000))),
    );
    const deadline = Date.now() + timeoutSec * 1000;
    const finalJob = await this.runEngine.whileWaiting(callerRun.id, async () => {
      let current = owned;
      while (Date.now() < deadline) {
        current = (await this.stateStore.getWorkflowJob(jobId)) ?? current;
        if (current.status !== "queued" && current.status !== "running") return current;
        await Bun.sleep(this.pollIntervalMs);
      }
      return (await this.stateStore.getWorkflowJob(jobId)) ?? current;
    });
    const steps = await this.stateStore.listWorkflowSteps(jobId);
    const events = await this.stateStore.listEvents({ runId: callerRun.id });
    const logs = events
      .filter(
        (record) =>
          record.event.kind === "workflow_log" && record.event.jobId === jobId,
      )
      .slice(-20)
      .map((record) =>
        record.event.kind === "workflow_log"
          ? this.redactWorkflowText(clampWorkflowText(record.event.message, 1000))
          : "",
      );
    const usage = aggregateStepUsage(steps);
    const terminal = finalJob.status !== "queued" && finalJob.status !== "running";
    return {
      jobId: finalJob.id,
      status: finalJob.status,
      planRevision: finalJob.planRevision,
      completed: terminal,
      timedOut: !terminal,
      ...(finalJob.result !== undefined
        ? { result: clampWorkflowValue(finalJob.result, 4000) }
        : {}),
      ...(finalJob.error ? { error: clampWorkflowText(finalJob.error, 2000) } : {}),
      steps: steps.map((step) => presentWorkflowStep(step)),
      ...(logs.length > 0 ? { logs } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private async listWorkflowJobsTool(callerRun: RunRecord): Promise<unknown> {
    const jobs = await this.stateStore.listWorkflowJobsForRun(callerRun.id);
    const presented: Record<string, unknown>[] = [];
    for (const job of jobs) {
      const [workers, steps] = await Promise.all([
        this.stateStore.listWorkflowWorkers(job.id),
        this.stateStore.listWorkflowSteps(job.id),
      ]);
      const usage = aggregateStepUsage(steps);
      presented.push({
        jobId: job.id,
        planRevision: job.planRevision,
        status: job.status,
        workers: workers.map((worker) => worker.name),
        stepCount: steps.length,
        resultSummary:
          job.result !== undefined
            ? summarizeWorkflowValue(job.result, 500)
            : null,
        errorSummary: job.error ? clampWorkflowText(job.error, 500) : null,
        createdAt: job.createdAt,
        startedAt: job.startedAt ?? null,
        finishedAt: job.finishedAt ?? null,
        updatedAt: job.updatedAt,
        ...(usage ? { usage } : {}),
      });
    }
    return { parentRunId: callerRun.id, jobs: presented };
  }

  private async cancelWorkflowTool(
    callerRun: RunRecord,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) throw new Error("Tool argument 'jobId' is required.");
    const job = await this.stateStore.getWorkflowJob(jobId);
    if (!job) throw new Error(`Workflow job '${jobId}' not found.`);
    if (job.parentRunId !== callerRun.id) {
      throw new Error(`Access denied: workflow job '${jobId}' is not owned by this run.`);
    }
    const cancelled = await cancelWorkflowJob({
      stateStore: this.stateStore,
      runEngine: this.runEngine,
      jobId,
      reason: "Cancelled by the foreman.",
    });
    return {
      jobId,
      status: cancelled?.status ?? job.status,
      cancelled: true,
    };
  }

  /** A Blueprint worker sends a message or question to its task's long-lived foreman run. */
  private async invokeMessageForeman(callerRun: RunRecord, args: Record<string, unknown>): Promise<unknown> {
    if (!callerRun.blueprintRunId) throw new Error("Only a Blueprint Run worker can message a foreman.");
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw new Error("Tool argument 'text' is required.");
    const root = findRootSession(await this.stateStore.listSessionsForBlueprintRun(callerRun.blueprintRunId));
    if (!root?.primaryRunId) throw new Error("This task has no foreman conversation yet.");
    const message = await this.runEngine.postMailboxMessage({
      fromRunId: callerRun.id,
      toRunId: root.primaryRunId,
      body: text,
      kind: args.question === true || args.question === "true" ? "question" : "message",
    });
    return {
      ok: true,
      message,
      note: "The foreman will read this on its next turn.",
    };
  }

  /** The foreman's own tools: decide, open_gate, ask_user, message_worker, finish, read_session, read_run. */
  private async invokeForemanTool(
    callerRun: RunRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.orchestrator) {
      throw new Error("BlueprintOrchestrator is not configured for foreman tools.");
    }
    const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    const action =
      toolName === "decide"
        ? {
            kind: "decide",
            nextStage: str("nextStage"),
            ...(str("reason") ? { reason: str("reason") } : {}),
            ...(str("note") ? { note: str("note") } : {}),
          }
        : toolName === "open_gate"
          ? { kind: "gate", gateName: str("gateName"), ...(str("reason") ? { reason: str("reason") } : {}) }
          : toolName === "ask_user"
            ? { kind: "question", question: str("question") }
            : toolName === "message_worker"
              ? {
                  kind: "message",
                  text: str("text"),
                  ...(str("worker") ? { worker: str("worker") } : {}),
                  ...(str("sessionId") ? { sessionId: str("sessionId") } : {}),
                }
              : toolName === "finish"
                ? { kind: "finish", summary: str("summary") }
                : null;
    if (action) {
      const res = await this.orchestrator.recordForemanAction(callerRun.id, action);
      if (!res.ok) throw new Error(res.error);
      return {
        ok: true,
        recorded: action.kind,
        note: "The orchestrator will act on this when your turn ends.",
      };
    }
    if (toolName === "read_session") {
      const sessionId = str("sessionId");
      const session = await this.stateStore.getSession(sessionId);
      if (!session || session.blueprintRunId !== callerRun.blueprintRunId) {
        throw new Error(`Session '${sessionId}' not found for this work item.`);
      }
      const runs = (await this.stateStore.listRunsForBlueprintRun(session.blueprintRunId)).filter(
        (run) => run.sessionId === session.id,
      );
      const tail = typeof args.tail === "number" ? Math.max(1, Math.floor(args.tail)) : runs.length;
      return {
        session: {
          id: session.id,
          workerName: session.workerName,
          isRoot: Boolean(session.isRoot),
          parentSessionId: session.parentSessionId,
          latestRunId: session.latestRunId,
        },
        runs: runs.slice(-tail).map((run) => ({
          id: run.id,
          stageName: run.stageName,
          workerName: run.workerName,
          status: run.status,
          summary: typeof run.outputs?.summary === "string" ? run.outputs.summary : "",
        })),
      };
    }
    if (toolName === "read_run") {
      const runId = str("runId");
      const run = await this.stateStore.getRun(runId);
      if (!run || run.blueprintRunId !== callerRun.blueprintRunId) {
        throw new Error(`Run '${runId}' not found for this work item.`);
      }
      return {
        run: {
          id: run.id,
          stageName: run.stageName,
          workerName: run.workerName,
          status: run.status,
          sessionId: run.sessionId,
          summary: typeof run.outputs?.summary === "string" ? run.outputs.summary : "",
          error: run.errorMessage,
        },
      };
    }
    throw new Error(`Unknown foreman tool '${toolName}'.`);
  }

  private async invokeCoordinatorTool(
    workspace: NonNullable<Awaited<ReturnType<StateStore["getFactory"]>>>,
    authorRunId: string,
    toolName: string,
    args: Record<string, unknown>,
    actorUserId?: string,
  ): Promise<unknown> {
    if (!this.orchestrator) {
      throw new Error("BlueprintOrchestrator is not configured for coordinator MCP tools.");
    }
    return executeCoordinatorTool(
      {
        workspace,
        stateStore: this.stateStore,
        runEngine: this.runEngine,
        orchestrator: this.orchestrator,
        factory: this.getFactory?.(),
        factoryLibrary: this.factoryLibrary ?? this.runEngine.getFactoryLibrary(),
        authorRunId,
        ...(actorUserId ? { actorUserId } : {}),
        secretRedactor: this.secretRedactor,
        maxActiveChildrenPerWorkspace: this.maxActiveChildrenPerWorkspace,
        maxDailySpendUsd: this.maxDailySpendUsd,
        onTaskStarted: this.onTaskStarted,
        onTaskUpdated: this.onTaskUpdated,
        onProjectDocumentUpdated: this.onProjectDocumentUpdated,
        onUserQuestionOpened: this.onUserQuestionOpened,
      },
      toolName,
      args,
    );
  }

  private waitForChild(callerRunId: string, childRunId: string): Promise<RunRecord | null> {
    const deadline = Date.now() + this.maxWaitMs;
    return this.runEngine.whileWaiting(callerRunId, async () => {
      while (Date.now() < deadline) {
        const child = await this.stateStore.getRun(childRunId);
        if (child && isTerminalStatus(child.status)) return child;
        await Bun.sleep(this.pollIntervalMs);
      }
      return null;
    });
  }

  private async invokeTool(
    callerRun: RunRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (isDynamicWorkerRun(callerRun) && DYNAMIC_WORKER_FORBIDDEN_TOOLS.has(toolName)) {
      throw new Error(
        `Dynamic worker runs can't use '${toolName}'. They can't start child runs, subagents, or workflows.`,
      );
    }
    if (toolName === "spawn_subagent") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) throw new Error("Tool argument 'prompt' is required.");
      const subagent = await this.runEngine.spawnInlineSubagent(callerRun.id, {
        prompt,
        ...(typeof args.title === "string" ? { title: args.title } : {}),
        ...(typeof args.worker === "string" ? { worker: args.worker } : {}),
        ...(typeof args.harness === "string" ? { harness: args.harness } : {}),
        ...(typeof args.model === "string" ? { model: args.model } : {}),
        ...(typeof args.reasoningLevel === "string"
          ? { reasoningLevel: args.reasoningLevel }
          : {}),
      });
      const wait = args.wait !== false;
      if (!wait) {
        return {
          ok: true,
          subagentId: subagent.id,
          subagent: presentInlineSubagent(subagent),
          status: subagent.status,
          completed: false,
          note: "The inline subagent is working in your shared workspace. Call wait_for_subagents or list_subagents to collect its result.",
        };
      }
      const timeoutSec =
        typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
          ? Math.min(MAX_WAIT_SEC, Math.max(1, args.timeoutSec))
          : Math.min(MAX_WAIT_SEC, Math.max(1, Math.floor(this.maxWaitMs / 1000)));
      const waited = await this.runEngine.waitForInlineSubagents(callerRun.id, {
        ids: [subagent.id],
        timeoutMs: Math.min(this.maxWaitMs, timeoutSec * 1000),
        pollIntervalMs: this.pollIntervalMs,
      });
      const current = waited.subagents.find((record) => record.id === subagent.id) ?? subagent;
      return {
        ok: true,
        subagentId: current.id,
        subagent: presentInlineSubagent(current),
        status: current.status,
        completed: isTerminalStatus(current.status),
        ...(current.summary ? { result: current.summary, summary: current.summary } : {}),
        ...(waited.timedOut
          ? {
              note: "The subagent is still working. Call wait_for_subagents with its id to wait for it, or list_subagents to inspect it.",
            }
          : {}),
      };
    }

    if (toolName === "list_subagents") {
      const records = await this.runEngine.listInlineSubagents(callerRun.id);
      return {
        parentRunId: callerRun.id,
        subagents: records.map(presentInlineSubagent),
      };
    }

    if (toolName === "wait_for_subagents") {
      const ids = Array.isArray(args.subagentIds)
        ? args.subagentIds.map(String).filter(Boolean)
        : undefined;
      const timeoutSec =
        typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
          ? Math.min(MAX_WAIT_SEC, Math.max(1, args.timeoutSec))
          : 60;
      const waited = await this.runEngine.waitForInlineSubagents(callerRun.id, {
        ...(ids && ids.length > 0 ? { ids } : {}),
        timeoutMs: Math.min(this.maxWaitMs, timeoutSec * 1000),
        pollIntervalMs: this.pollIntervalMs,
      });
      return {
        parentRunId: callerRun.id,
        completed: waited.completed,
        timedOut: waited.timedOut,
        subagents: waited.subagents.map(presentInlineSubagent),
        results: waited.subagents.map((record) => ({
          subagentId: record.id,
          status: record.status,
          summary: record.summary ?? null,
          errorCode: record.errorCode ?? null,
          errorMessage: record.errorMessage ?? null,
        })),
      };
    }

    if (toolName === "spawn_child_run") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) throw new Error("Tool argument 'prompt' is required.");

      const wait = args.wait === true;
      // A run of a repo's factory leaves its child to the workers, which keep to the repo's share.
      const runsHere = wait && !callerRun.definitionSource;
      // Claimed up front then, or a worker could start the same run a second time.
      const leaseOwner = `mcp-parent:${callerRun.id}`;
      const spawned = await this.runEngine.spawnChildRun(
        callerRun.id,
        {
          prompt,
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.worker === "string" ? { worker: args.worker } : {}),
          ...(typeof args.harness === "string" ? { harness: args.harness } : {}),
          ...(typeof args.model === "string" ? { model: args.model } : {}),
        },
        runsHere ? { deferWake: true, claimImmediately: { leaseOwner } } : {},
      );
      const details = {
        mailboxMessageId: spawned.mailbox.id,
        ...(spawned.start ? { start: spawned.start } : {}),
      };

      if (wait) {
        const execution = runsHere
          ? this.runEngine.executeRun(spawned.run.id, leaseOwner)
          : this.waitForChild(callerRun.id, spawned.run.id);
        const timeout = Promise.withResolvers<null>();
        const timer = setTimeout(() => timeout.resolve(null), this.maxWaitMs);
        const finalRun = await Promise.race([execution, timeout.promise]).finally(() =>
          clearTimeout(timer),
        );
        if (finalRun) return { run: summarizeRunForMcp(finalRun), ...details };
        execution.catch(() => {});
        return {
          run: summarizeRunForMcp((await this.stateStore.getRun(spawned.run.id)) ?? spawned.run),
          ...details,
          note: "The child is still working. Call wait_for_children to wait for it.",
        };
      }

      return { run: summarizeRunForMcp(spawned.run), ...details };
    }

    if (toolName === "list_child_runs") {
      const children = await this.runEngine.listChildRuns(callerRun.id);
      return {
        parentRunId: callerRun.id,
        children: children.map(summarizeRunForMcp),
      };
    }

    if (toolName === "get_child_run") {
      const targetId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!targetId) throw new Error("Tool argument 'runId' is required.");
      const target = await this.assertRelatedRun(callerRun, targetId);
      const diff = await this.runEngine.getRunDiff(target.id);
      return {
        run: summarizeRunForMcp(target),
        diffStats: diff?.stats ?? null,
      };
    }

    if (toolName === "get_child_changes") {
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) throw new Error("Tool argument 'runId' is required.");
      return this.runEngine.getChildChanges(callerRun.id, runId, {
        ...(typeof args.path === "string" ? { path: args.path } : {}),
        ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
      });
    }

    if (toolName === "apply_child_changes") {
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) throw new Error("Tool argument 'runId' is required.");
      return this.runEngine.applyChildChanges(callerRun.id, runId, {
        allowConflicts: args.allowConflicts === true,
        allowUnfinished: args.allowUnfinished === true,
      });
    }

    if (toolName === "send_mailbox_message") {
      const toRunId = typeof args.toRunId === "string" ? args.toRunId.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!toRunId || !body) throw new Error("Tool arguments 'toRunId' and 'body' are required.");

      await this.assertRelatedRun(callerRun, toRunId);
      const kind = (
        typeof args.kind === "string" &&
        ["message", "question", "status", "result"].includes(args.kind)
          ? args.kind
          : "message"
      ) as RunMailboxKind;

      const message = await this.runEngine.postMailboxMessage({
        fromRunId: callerRun.id,
        toRunId,
        body,
        kind,
      });
      return { message };
    }

    if (toolName === "read_mailbox") {
      const unreadOnly = args.unreadOnly === true;
      const markAsRead = args.markAsRead === true;
      const all = await this.runEngine.listMailboxMessages(callerRun.id);
      const filtered = unreadOnly
        ? all.filter((m) => m.toRunId === callerRun.id && !m.readAt)
        : all;

      if (markAsRead) {
        const now = new Date().toISOString();
        for (const m of filtered) {
          if (m.toRunId === callerRun.id && !m.readAt) {
            await this.stateStore.markMailboxRead(m.id, now);
            m.readAt = now;
          }
        }
      }
      return { runId: callerRun.id, messages: filtered };
    }

    if (toolName === "wait_for_children") {
      const requestedIds = Array.isArray(args.runIds)
        ? args.runIds.map(String).filter(Boolean)
        : undefined;
      const timeoutSec = Math.min(
        MAX_WAIT_SEC,
        Math.max(1, typeof args.timeoutSec === "number" ? args.timeoutSec : 60),
      );
      const deadline = Date.now() + timeoutSec * 1000;

      // Verify all requested IDs belong to this caller
      if (requestedIds) {
        for (const id of requestedIds) {
          await this.assertRelatedRun(callerRun, id);
        }
      }

      return this.runEngine.whileWaiting(callerRun.id, async () => {
        while (true) {
          const children = await this.runEngine.listChildRuns(callerRun.id);
          const scoped = requestedIds
            ? children.filter((c) => requestedIds.includes(c.id))
            : children;

          const allDone = scoped.every((c) => isTerminalStatus(c.status));
          if (allDone || Date.now() >= deadline) {
            const mailbox = await this.runEngine.listMailboxMessages(callerRun.id);
            const childIds = new Set(scoped.map((c) => c.id));
            return {
              completed: allDone,
              timedOut: !allDone,
              children: scoped.map(summarizeRunForMcp),
              results: mailbox.filter(
                (m) => m.toRunId === callerRun.id && childIds.has(m.fromRunId) && m.kind === "result",
              ),
            };
          }

          await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        }
      });
    }

    if (toolName === "AskUserQuestion") {
      const questions = normalizeUserQuestions(args);
      const task = callerRun.blueprintRunId ? await this.stateStore.getBlueprintRun(callerRun.blueprintRunId) : null;
      const factoryId = callerRun.factoryId ?? task?.factoryId;
      const record: UserQuestionRecord = {
        id: `uq-${randomUUID()}`,
        runId: callerRun.id,
        ...(callerRun.blueprintRunId ? { blueprintRunId: callerRun.blueprintRunId } : {}),
        ...(factoryId ? { factoryId } : {}),
        questions,
        status: "open",
        createdAt: new Date().toISOString(),
      };
      await this.stateStore.createUserQuestion(record);
      try {
        await this.onUserQuestionOpened?.(record);
      } catch {
        // A failed notification must never stop the question from being asked.
      }
      return this.waitForUserQuestionAnswer(record, this.maxWaitMs);
    }

    if (toolName === "wait_for_user_answer") {
      const questionId = typeof args.questionId === "string" ? args.questionId.trim() : "";
      if (!questionId) throw new Error("Tool argument 'questionId' is required.");
      const record = await this.stateStore.getUserQuestion(questionId);
      if (!record || record.runId !== callerRun.id) {
        throw new Error(`Question '${questionId}' was not asked by this run.`);
      }
      if (record.status === "answered") {
        return { questionId: record.id, status: "answered", answers: record.answers ?? [] };
      }
      const timeoutSec =
        typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
          ? Math.min(MAX_WAIT_SEC, Math.max(1, args.timeoutSec))
          : MAX_WAIT_SEC;
      return this.waitForUserQuestionAnswer(
        record,
        Math.min(this.maxWaitMs, timeoutSec * 1000),
      );
    }

    throw new Error(`Unknown MCP tool '${toolName}'.`);
  }

  private async waitForUserQuestionAnswer(
    record: UserQuestionRecord,
    timeoutMs: number,
  ): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = await this.stateStore.getUserQuestion(record.id);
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
          note: "The user has not answered yet. Call wait_for_user_answer with this questionId to keep waiting, or continue and mention the open question.",
        };
      }
      await Bun.sleep(this.pollIntervalMs);
    }
  }
}

export function buildMultiAgentSystemPromptHint(
  runId: string,
  opts: {
    isChild?: boolean;
    /** How many child runs the task may start, if that's limited. */
    maxChildRuns?: number;
    /** Run-scoped dynamic worker (workflow step): a leaf that can't spawn or run workflows. */
    dynamicWorker?: boolean;
  } = {},
): string {
  return [
    "",
    "# Multi-Agent Orchestration (DeepFactory)",
    `You are running as Cloud Agent Run \`${runId}\` with the \`${MULTI_AGENT_MCP_SERVER_NAME}\` MCP server connected.`,
    ...(opts.dynamicWorker
      ? [
          "You are running as a run-scoped dynamic worker (a leaf child run). You can't start child runs, in-sandbox subagents, or workflows: `spawn_child_run`, `spawn_subagent`, and workflow tools are not available. Work only on your assigned task and leave your changes in this workspace for your parent run to review and apply. Don't push or open a pull request.",
        ]
      : opts.maxChildRuns === 0
        ? [
            "You can't start child runs yourself. Use `read_mailbox` / `send_mailbox_message` to exchange durable messages with your parent run.",
          ]
        : [
            "When a task benefits from parallel or specialized delegation, you can call:",
            "- `spawn_subagent` to run an in-sandbox subagent in YOUR OWN sandbox and working tree. It defaults to waiting for its compressed result (`wait: false` runs in the background, then use `wait_for_subagents` / `list_subagents`). Its file edits are immediately in your workspace, so no `apply_child_changes` is needed. Up to 10 may run concurrently by default, but they share ONE working tree: give parallel subagents disjoint files to edit or make them read-only.",
            "- `spawn_child_run` to launch a separate-sandbox child Cloud Agent Run on a copy of your files (set `wait: true` to block for its result, or `wait: false` to run in parallel)",
            "- `wait_for_children` / `list_child_runs` / `get_child_run` to track child progress and outcomes",
            "- `get_child_changes` to review what a finished child changed, then `apply_child_changes` to merge it into your workspace",
            "- `read_mailbox` / `send_mailbox_message` to exchange durable messages with child runs or your parent run",
            "A child run starts with a copy of your files as they are when you spawn it, except files git ignores. Give parallel children different files to change. A child's work is lost from the final result unless you apply it.",
            ...(opts.maxChildRuns ? [`You can start at most ${opts.maxChildRuns} child runs for this task.`] : []),
          ]),
    "- `AskUserQuestion` to ask the user multiple-choice questions when you need a human decision; always provide 2-4 options per question and put your recommended option first with ' (Recommended)' at the end of its label (for example 'Option 1 (Recommended)'). Use `wait_for_user_answer` if a question call times out.",
    ...(opts.isChild && !opts.dynamicWorker
      ? [
          "You are a child run yourself. Your workspace is a copy of your parent's files. Leave your changes in it: your parent reviews and applies them after you finish. Don't push or open a pull request.",
        ]
      : []),
  ].join("\n");
}
