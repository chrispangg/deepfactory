import type {
  GateRecord,
  RunRecord,
  RunRepoSpec,
  StateStore,
  TaskRecord,
  WorkspaceRecord,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedWorker } from "@deepagentsdk/factory-spec";
import { SecretRedactor } from "./auth-guardrails.ts";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import type { BlueprintOrchestrator } from "./orchestrator.ts";

export interface CoordinatorToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CoordinatorToolContext {
  workspace: WorkspaceRecord;
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  orchestrator: BlueprintOrchestrator;
  factory?: CompiledFactory;
  secretRedactor?: SecretRedactor;
  /** Optional cap on simultaneously active child runs and Blueprint tasks in this workspace. */
  maxActiveChildrenPerWorkspace?: number;
  /** Optional hook to drive a newly started Blueprint task in the background (e.g. with SSE broadcast). */
  onTaskStarted?: (taskId: string) => void;
}

const MAX_SUMMARY_CHARS = 1_000;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;

const VALID_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
  "succeeded",
  "failed",
  "cancelling",
  "cancelled",
]);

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
      "Start an independent background Cloud Agent Run linked to this workspace. The worker gets a clean repository checkout and opens its own pull request by default (openPr: true). Returns immediately without blocking.",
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
          description: "Name of a declared worker in the factory. Defaults to the factory foreman.",
        },
        title: {
          type: "string",
          description: "Optional short title for the worker run.",
        },
        repo: {
          description:
            "Target repository: either an 'owner/name' string matching one of this workspace's attached repositories, or a RunRepoSpec object ({ owner, name, codeForge?, baseBranch?, workingBranch?, cloneUrl? }). Defaults to the workspace's sole attached repository when exactly one is configured.",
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
      },
    },
  },
  {
    name: "start_blueprint_task",
    description:
      "Start an asynchronous multi-stage Blueprint task linked to this workspace. Requires the active factory to define a blueprint. Human approval gates in the Blueprint can only be answered by a human.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Goal and requirements for the Blueprint task.",
        },
        repo: {
          description:
            "Optional target repository ('owner/name' string or RunRepoSpec object). Defaults to the workspace's sole attached repository when exactly one is configured.",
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
      },
    },
  },
  {
    name: "message_worker_run",
    description:
      "Send a follow-up instruction to a worker run belonging to this workspace. Set interrupt: true to interrupt a currently running turn before delivering the message.",
    inputSchema: {
      type: "object",
      required: ["runId", "message"],
      properties: {
        runId: {
          type: "string",
          description: "ID of the workspace worker run to message.",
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
    description: "Cancel a queued or running worker run belonging to this workspace.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "ID of the workspace worker run to stop.",
        },
      },
    },
  },
  {
    name: "stop_blueprint_task",
    description: "Stop an active Blueprint task (and its stage runs) belonging to this workspace.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: {
          type: "string",
          description: "ID of the workspace Blueprint task to stop.",
        },
      },
    },
  },
  {
    name: "list_workspace_runs",
    description:
      "List recent worker runs, Blueprint tasks, and open human approval gates linked to this workspace.",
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
          description: `Maximum number of runs and tasks to return (1 to ${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
        },
      },
    },
  },
  {
    name: "get_worker_status",
    description:
      "Inspect detailed compact status, latest summary, git branch/PR outcome, diff stats, and open human gates for a worker run or Blueprint task belonging to this workspace.",
    inputSchema: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description: "ID of a worker run (or stage run of a workspace Blueprint task) to inspect.",
        },
        taskId: {
          type: "string",
          description: "ID of a Blueprint task belonging to this workspace to inspect.",
        },
      },
    },
  },
];

export const COORDINATOR_TOOL_NAMES: ReadonlySet<string> = new Set(
  COORDINATOR_TOOLS.map((tool) => tool.name),
);

function getAllowedCoordinatorWorkers(factory: CompiledFactory): string[] | undefined {
  const ext = factory.extensions?.["x-deepfactory"];
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return undefined;
  const coordinator = (ext as Record<string, unknown>).coordinator;
  if (!coordinator || typeof coordinator !== "object" || Array.isArray(coordinator)) return undefined;
  const workers = (coordinator as Record<string, unknown>).workers;
  if (!Array.isArray(workers)) return undefined;
  return workers.filter((w): w is string => typeof w === "string" && w.trim().length > 0);
}

/**
 * Decoupled `spawnableBy` rule for Foreman Coordinator dispatch:
 * - Unknown workers are always refused.
 * - If `x-deepfactory.coordinator.workers` is declared, only those workers may be dispatched.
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
  const name = requestedWorkerName?.trim() || factory.foreman;
  if (!Object.hasOwn(factory.workers, name)) {
    const known = Object.keys(factory.workers).join(", ");
    throw new Error(`Worker '${name}' is not declared in factory '${factory.name}'. Available: ${known}.`);
  }
  const target = factory.workers[name]!;

  const coordinatorAllowlist = getAllowedCoordinatorWorkers(factory);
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
    workspaceId: run.workspaceId ?? null,
    taskId: run.taskId ?? null,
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

function summarizeTaskForCoordinator(task: TaskRecord, redactor: SecretRedactor): Record<string, unknown> {
  return {
    id: task.id,
    workspaceId: task.workspaceId ?? null,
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
    taskId: gate.taskId,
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
        `This workspace has multiple repositories (${names}). Specify 'repo' (e.g. "${formatRepoLabel(workspaceRepos[0]!)}") to choose which repository to work in.`,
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
          `Invalid repo string '${trimmed}'. Expected 'owner/name'${workspaceRepos.length > 0 ? ` (workspace repos: ${workspaceRepos.map(formatRepoLabel).join(", ")})` : ""}.`,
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
  if (run.workspaceId === ctx.workspace.id) {
    return run;
  }
  if (options.allowTaskStageRun && run.taskId) {
    const task = await ctx.stateStore.getTask(run.taskId);
    if (task && task.workspaceId === ctx.workspace.id) {
      return run;
    }
  }
  throw new Error(
    `Access denied: run '${runId}' does not belong to workspace '${ctx.workspace.id}'.`,
  );
}

async function assertWorkspaceTask(ctx: CoordinatorToolContext, taskId: string): Promise<TaskRecord> {
  const task = await ctx.stateStore.getTask(taskId);
  if (!task) {
    throw new Error(`Task '${taskId}' not found.`);
  }
  if (task.workspaceId !== ctx.workspace.id) {
    throw new Error(
      `Access denied: task '${taskId}' does not belong to workspace '${ctx.workspace.id}'.`,
    );
  }
  return task;
}

const ACTIVE_CHILD_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
]);
const ACTIVE_CHILD_TASK_STATUSES = new Set<TaskRecord["status"]>([
  "queued",
  "running",
  "waiting_on_gate",
]);

async function assertUnderActiveChildrenCap(ctx: CoordinatorToolContext): Promise<void> {
  const cap = ctx.maxActiveChildrenPerWorkspace;
  if (cap === undefined || !Number.isFinite(cap) || cap <= 0) return;

  const [runs, tasks] = await Promise.all([
    ctx.stateStore.listRuns({ workspaceId: ctx.workspace.id, limit: 200 }),
    ctx.stateStore.listTasksForWorkspace(ctx.workspace.id, 200),
  ]);
  const activeStandaloneRuns = runs.filter(
    (r) => !r.taskId && ACTIVE_CHILD_RUN_STATUSES.has(r.status),
  ).length;
  const activeTasks = tasks.filter((t) => ACTIVE_CHILD_TASK_STATUSES.has(t.status)).length;
  const activeTotal = activeStandaloneRuns + activeTasks;
  if (activeTotal >= cap) {
    throw new Error(
      `Workspace '${ctx.workspace.id}' already has ${activeTotal} active child run(s)/task(s) (limit: ${cap}). Wait for active work to finish or stop an existing run before starting another.`,
    );
  }
}

export async function executeCoordinatorTool(
  ctx: CoordinatorToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const redactor = ctx.secretRedactor ?? new SecretRedactor();

  if (toolName === "spawn_worker_run") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("Tool argument 'prompt' is required.");

    const requestedWorker = typeof args.worker === "string" ? args.worker.trim() || undefined : undefined;
    const resolvedWorker = assertCoordinatorCanSpawnWorker(ctx.factory, requestedWorker);
    await assertUnderActiveChildrenCap(ctx);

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
      workspaceId: ctx.workspace.id,
      parentRunId: undefined,
      triggerSource: "coordinator",
      author: "foreman",
      ...(ctx.factory ? { factory: ctx.factory } : {}),
      ...(ctx.workspace.factorySource ? { factorySource: ctx.workspace.factorySource } : {}),
    });

    return {
      run: summarizeRunForCoordinator(created.run, redactor),
    };
  }

  if (toolName === "start_blueprint_task") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("Tool argument 'prompt' is required.");
    if (!ctx.factory?.blueprint) {
      throw new Error(
        `Factory '${ctx.factory?.name ?? "default"}' does not define a blueprint. Use 'spawn_worker_run' instead.`,
      );
    }
    await assertUnderActiveChildrenCap(ctx);

    const baseBranch = typeof args.baseBranch === "string" ? args.baseBranch.trim() || undefined : undefined;
    const repo = parseRepoSpecArg(args.repo, ctx.workspace.repos, {
      ...(baseBranch ? { baseBranch } : {}),
      openPr: true,
      prDraft: true,
    });

    const task = await ctx.orchestrator.startTask(ctx.factory, {
      prompt,
      workspaceId: ctx.workspace.id,
      triggerSource: "coordinator",
      ...(typeof args.startStage === "string" && args.startStage.trim()
        ? { startStage: args.startStage.trim() }
        : {}),
      ...(repo ? { repo } : {}),
      ...(ctx.workspace.factorySource ? { factorySource: ctx.workspace.factorySource } : {}),
    });

    if (ctx.onTaskStarted) {
      ctx.onTaskStarted(task.id);
    } else {
      void ctx.orchestrator.runUntilBlocked(task.id).catch(() => {});
    }

    return {
      task: summarizeTaskForCoordinator(task, redactor),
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
      author: "foreman",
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

  if (toolName === "stop_blueprint_task") {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (!taskId) throw new Error("Tool argument 'taskId' is required.");

    await assertWorkspaceTask(ctx, taskId);
    const updated = await ctx.orchestrator.stopTask(taskId);
    return {
      task: summarizeTaskForCoordinator(updated, redactor),
    };
  }

  if (toolName === "list_workspace_runs") {
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_LIST_LIMIT;
    const limit = Math.max(1, Math.min(rawLimit, MAX_LIST_LIMIT));
    const status = parseStatusFilter(args.status);

    const [runs, tasks, allOpenGates] = await Promise.all([
      ctx.stateStore.listRuns({
        workspaceId: ctx.workspace.id,
        ...(status ? { status } : {}),
        limit,
      }),
      ctx.stateStore.listTasksForWorkspace(ctx.workspace.id, limit),
      ctx.stateStore.listOpenGates(),
    ]);

    const taskIds = new Set(tasks.map((t) => t.id));
    const runIds = new Set(runs.map((r) => r.id));
    const openGates = allOpenGates.filter((g) => taskIds.has(g.taskId) || runIds.has(g.runId));

    return {
      workspaceId: ctx.workspace.id,
      runs: runs.map((r) => summarizeRunForCoordinator(r, redactor)),
      tasks: tasks.map((t) => summarizeTaskForCoordinator(t, redactor)),
      openGates: openGates.map((g) => summarizeGateForCoordinator(g, redactor)),
    };
  }

  if (toolName === "get_worker_status") {
    const runId = typeof args.runId === "string" ? args.runId.trim() : "";
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (!runId && !taskId) {
      throw new Error("At least one of tool arguments 'runId' or 'taskId' is required.");
    }

    const result: Record<string, unknown> = { workspaceId: ctx.workspace.id };

    if (runId) {
      const run = await assertWorkspaceRun(ctx, runId, { allowTaskStageRun: true });
      const [diff, allOpenGates] = await Promise.all([
        ctx.runEngine.getRunDiff(run.id).catch(() => null),
        ctx.stateStore.listOpenGates(),
      ]);
      const openGates = allOpenGates.filter(
        (g) => g.runId === run.id || (run.taskId !== undefined && g.taskId === run.taskId),
      );
      result.run = summarizeRunForCoordinator(run, redactor);
      result.diffStats = diff?.stats ?? null;
      result.openGates = openGates.map((g) => summarizeGateForCoordinator(g, redactor));
    }

    if (taskId) {
      const task = await assertWorkspaceTask(ctx, taskId);
      const [taskRuns, gates] = await Promise.all([
        ctx.stateStore.listRunsForTask(task.id),
        ctx.stateStore.listGatesForTask(task.id),
      ]);
      const openGates = gates.filter((g) => g.status === "open");
      result.task = summarizeTaskForCoordinator(task, redactor);
      result.taskRuns = taskRuns.map((r) => summarizeRunForCoordinator(r, redactor));
      result.openGates = openGates.map((g) => summarizeGateForCoordinator(g, redactor));
    }

    return result;
  }

  throw new Error(`Unknown coordinator tool '${toolName}'.`);
}
