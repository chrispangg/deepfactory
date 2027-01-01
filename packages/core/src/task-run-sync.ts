import type {
  GateRecord,
  LibraryDocumentRecord,
  TaskPrRef,
  TaskRecord,
  TaskStatus,
  RunRecord,
  RunRepoSpec,
  StateStore,
  BlueprintRunRecord,
} from "@deepagentsdk/factory-protocol";

export type TaskUpdateAction = "created" | "updated" | "deleted";
export type LibraryDocumentUpdateAction = "created" | "updated" | "rolled_back" | "deleted";

export type TaskUpdatedCallback = (
  task: TaskRecord,
  action: TaskUpdateAction,
) => void;

export type LibraryDocumentUpdatedCallback = (
  document: LibraryDocumentRecord,
  action: LibraryDocumentUpdateAction,
) => void;

const ACTIVE_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
]);
const ACTIVE_BLUEPRINT_RUN_STATUSES = new Set<BlueprintRunRecord["status"]>([
  "queued",
  "running",
  "waiting_on_gate",
]);

/** Compact SSE payload matching PR 2.1 (`MAX_PG_NOTIFY_BYTES = 7_500`). */
export function buildTaskUpdatedPayload(
  task: TaskRecord,
  action: TaskUpdateAction,
): Record<string, unknown> {
  return {
    action,
    id: task.id,
    taskKey: task.taskKey,
    title: task.title,
    status: task.status,
    priority: task.priority,
    version: task.version,
    updatedAt: task.updatedAt,
  };
}

/** Compact SSE payload matching PR 2.1 (`MAX_PG_NOTIFY_BYTES = 7_500`). */
export function buildLibraryDocumentUpdatedPayload(
  document: LibraryDocumentRecord,
  action: LibraryDocumentUpdateAction,
): Record<string, unknown> {
  return {
    action,
    id: document.id,
    path: document.path,
    version: document.version,
    etag: document.etag,
    sizeBytes: document.sizeBytes,
    contentType: document.contentType,
    authorKind: document.authorKind,
    updatedAt: document.updatedAt,
  };
}

function isHumanTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

/** Reads the board Task linked to a Blueprint Run, supporting new `_taskId` and legacy `_projectTaskId`. */
export function readBlueprintRunTaskLink(
  triggerPayload: Record<string, unknown> | undefined,
): string | undefined {
  if (!triggerPayload) return undefined;
  const current = triggerPayload._taskId;
  if (typeof current === "string" && current.trim()) return current.trim();
  const legacy = triggerPayload._projectTaskId;
  if (typeof legacy === "string" && legacy.trim()) return legacy.trim();
  return undefined;
}

/** Reads the board Task linked to an Agent Run, supporting `taskId` and legacy `projectTaskId`. */
export function readRunTaskLink(inputs: Record<string, unknown> | undefined): string | undefined {
  if (!inputs) return undefined;
  const current = inputs.taskId;
  if (typeof current === "string" && current.trim()) return current.trim();
  const legacy = inputs.projectTaskId;
  if (typeof legacy === "string" && legacy.trim()) return legacy.trim();
  return undefined;
}

function formatRepoLabel(repo: RunRepoSpec | undefined): string | undefined {
  if (repo?.owner && repo?.name) return `${repo.owner}/${repo.name}`;
  return undefined;
}

export function extractPrRefFromRun(run: RunRecord): TaskPrRef | null {
  const url = run.gitOutcome?.prUrl?.trim();
  if (!url) return null;
  const repo = formatRepoLabel(run.repoSpec);
  return {
    url,
    ...(typeof run.gitOutcome?.prNumber === "number" ? { number: run.gitOutcome.prNumber } : {}),
    ...(repo ? { repo } : {}),
    ...(run.title?.trim() ? { title: run.title.trim().slice(0, 200) } : {}),
    state: run.repoSpec?.prDraft ? "draft" : "open",
  };
}

export function mergePrRefs(
  existing: TaskPrRef[],
  incoming: TaskPrRef[],
): { merged: TaskPrRef[]; changed: boolean } {
  if (incoming.length === 0) return { merged: existing, changed: false };
  const next = existing.map((ref) => ({ ...ref }));
  let changed = false;

  for (const ref of incoming) {
    const idx = next.findIndex((item) => item.url === ref.url);
    if (idx === -1) {
      next.push(ref);
      changed = true;
    } else {
      const cur = next[idx]!;
      const updated: TaskPrRef = {
        ...cur,
        ...(ref.number !== undefined ? { number: ref.number } : {}),
        ...(ref.repo !== undefined ? { repo: ref.repo } : {}),
        ...(ref.title !== undefined && !cur.title ? { title: ref.title } : {}),
        ...(ref.state !== undefined && !cur.state ? { state: ref.state } : {}),
      };
      if (JSON.stringify(updated) !== JSON.stringify(cur)) {
        next[idx] = updated;
        changed = true;
      }
    }
  }

  return { merged: next, changed };
}

/** Aggregates PR references produced by any of a Blueprint Run's stage/child runs. */
export function collectBlueprintRunPrRefs(
  task: Pick<BlueprintRunRecord, "prUrl" | "prRefs">,
  runs: RunRecord[],
): { prRefs: TaskPrRef[]; prUrl?: string } {
  const incoming: TaskPrRef[] = [];
  let latestPrUrl = task.prUrl;
  for (const run of runs) {
    const ref = extractPrRefFromRun(run);
    if (ref) {
      incoming.push(ref);
      latestPrUrl = ref.url;
    }
  }
  const existing: TaskPrRef[] =
    task.prRefs && task.prRefs.length > 0
      ? task.prRefs
      : task.prUrl
        ? [{ url: task.prUrl }]
        : [];
  const { merged } = mergePrRefs(existing, incoming);
  const prUrl = latestPrUrl ?? merged.at(-1)?.url;
  return { prRefs: merged, ...(prUrl ? { prUrl } : {}) };
}

/** Adds derived Blueprint Run PR fields (`prUrl`, `prRefs`) to an API record. */
export function enrichBlueprintRunWithPrs(
  task: BlueprintRunRecord,
  runs: RunRecord[],
): BlueprintRunRecord {
  const { prRefs, prUrl } = collectBlueprintRunPrRefs(task, runs);
  return {
    ...task,
    ...(prUrl ? { prUrl } : {}),
    ...(prRefs.length > 0 ? { prRefs } : {}),
  };
}

function appendUniqueId(existing: string[], id: string): { next: string[]; changed: boolean } {
  if (existing.includes(id)) return { next: existing, changed: false };
  return { next: [...existing, id], changed: true };
}

function matchesLinkedTask(task: TaskRecord, id: string | undefined): boolean {
  return id !== undefined && (task.id === id || task.taskKey === id);
}

async function findLinkedTasks(
  stateStore: StateStore,
  factoryId: string,
  runId: string,
  explicitTaskId: string | undefined,
  filter?: (task: TaskRecord) => boolean,
): Promise<TaskRecord[]> {
  const tasks = await stateStore.listTasks(factoryId, { limit: 200 });
  return tasks.filter(
    (task) =>
      (!filter || filter(task)) &&
      (task.linkedRunIds.includes(runId) || matchesLinkedTask(task, explicitTaskId)),
  );
}

async function hasOtherActiveLinkedWork(
  stateStore: StateStore,
  task: TaskRecord,
  exclude: { runId?: string; blueprintRunId?: string },
): Promise<boolean> {
  for (const linkedRunId of task.linkedRunIds) {
    if (linkedRunId === exclude.runId || linkedRunId === exclude.blueprintRunId) continue;
    const run = await stateStore.getRun(linkedRunId);
    if (run && ACTIVE_RUN_STATUSES.has(run.status)) return true;
    const blueprintRun = await stateStore.getBlueprintRun(linkedRunId);
    if (blueprintRun && ACTIVE_BLUEPRINT_RUN_STATUSES.has(blueprintRun.status)) return true;
  }
  return false;
}

type LinkedTaskOutcome = "completed" | "failed";

function outcomeFromRunStatus(status: RunRecord["status"]): LinkedTaskOutcome | undefined {
  if (status === "succeeded") return "completed";
  if (status === "failed") return "failed";
  return undefined;
}

async function resolveLinkedTaskStatus(
  stateStore: StateStore,
  task: TaskRecord,
  outcome: LinkedTaskOutcome | undefined,
  hasPr: boolean,
  exclude: { runId?: string; blueprintRunId?: string },
): Promise<TaskStatus> {
  if (!outcome || isHumanTerminalTaskStatus(task.status)) return task.status;
  if (outcome === "failed") {
    return (await hasOtherActiveLinkedWork(stateStore, task, exclude)) ? task.status : "needs_you";
  }
  if (hasPr) return "in_review";
  return (await hasOtherActiveLinkedWork(stateStore, task, exclude)) ? task.status : "done";
}

interface TaskSyncChanges {
  linkRunId?: string;
  incomingPrRefs?: TaskPrRef[];
  resolveStatus?: (state: {
    task: TaskRecord;
    prRefs: TaskPrRef[];
  }) => TaskStatus | Promise<TaskStatus>;
}

async function applyTaskSync(
  stateStore: StateStore,
  factoryId: string,
  task: TaskRecord,
  changes: TaskSyncChanges,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<{ task: TaskRecord | null; changed: boolean }> {
  const links = changes.linkRunId
    ? appendUniqueId(task.linkedRunIds, changes.linkRunId)
    : { next: task.linkedRunIds, changed: false };
  const prs = mergePrRefs(task.prRefs, changes.incomingPrRefs ?? []);
  const nextStatus = changes.resolveStatus
    ? await changes.resolveStatus({ task, prRefs: prs.merged })
    : task.status;
  const statusChanged = nextStatus !== task.status;
  if (!links.changed && !prs.changed && !statusChanged) return { task: null, changed: false };

  const updated = await stateStore.updateTask(factoryId, task.id, {
    ...(links.changed ? { linkedRunIds: links.next } : {}),
    ...(prs.changed ? { prRefs: prs.merged } : {}),
    ...(statusChanged ? { status: nextStatus } : {}),
    updatedAt: new Date().toISOString(),
  });
  if (updated) onTaskUpdated?.(updated, "updated");
  return { task: updated, changed: true };
}

async function applyTaskSyncToAll(
  stateStore: StateStore,
  factoryId: string,
  tasks: TaskRecord[],
  changesFor: (task: TaskRecord) => TaskSyncChanges,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  const updatedList: TaskRecord[] = [];
  for (const task of tasks) {
    const { task: updated } = await applyTaskSync(
      stateStore,
      factoryId,
      task,
      changesFor(task),
      onTaskUpdated,
    );
    if (updated) updatedList.push(updated);
  }
  return updatedList;
}

function mergeRunsById(runs: RunRecord[], freshRuns: RunRecord[]): RunRecord[] {
  const allRuns = [...runs];
  for (const run of freshRuns) {
    const index = allRuns.findIndex((item) => item.id === run.id);
    if (index === -1) allRuns.push(run);
    else allRuns[index] = run;
  }
  return allRuns;
}

function collectIncomingPrRefs(task: BlueprintRunRecord, runs: RunRecord[]): TaskPrRef[] {
  const incoming: TaskPrRef[] = [];
  for (const run of runs) {
    const ref = extractPrRefFromRun(run);
    if (ref) incoming.push(ref);
  }
  for (const ref of collectBlueprintRunPrRefs(task, runs).prRefs) {
    if (!incoming.some((item) => item.url === ref.url)) incoming.push(ref);
  }
  return incoming;
}

/**
 * Links a newly started top-level Agent Run or Blueprint Run onto a Task, appending its ID to
 * `linkedRunIds` and moving `queued` -> `in_progress` (never clobbering human terminal states).
 */
export async function linkRunToTask(
  stateStore: StateStore,
  factoryId: string,
  taskIdOrKey: string,
  runId: string,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord | null> {
  const existing = await stateStore.getTask(factoryId, taskIdOrKey);
  if (!existing) return null;
  const { task: updated, changed } = await applyTaskSync(
    stateStore,
    factoryId,
    existing,
    {
      linkRunId: runId,
      resolveStatus: ({ task }) => (task.status === "queued" ? "in_progress" : task.status),
    },
    onTaskUpdated,
  );
  return changed ? updated : existing;
}

/** Links a Blueprint Run onto a Task via the unified `linkedRunIds` list. */
export async function linkBlueprintRunToTask(
  stateStore: StateStore,
  factoryId: string,
  taskIdOrKey: string,
  blueprintRunId: string,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord | null> {
  return linkRunToTask(stateStore, factoryId, taskIdOrKey, blueprintRunId, onTaskUpdated);
}

/**
 * Syncs a standalone factory worker run's PR URL and completion/failure state onto every linked
 * Task, never clobbering human-marked `"done"` or `"cancelled"` Tasks.
 */
export async function syncRunOutcomeToTasks(
  stateStore: StateStore,
  run: RunRecord,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!run.factoryId || run.blueprintRunId) return [];
  const matched = await findLinkedTasks(
    stateStore,
    run.factoryId,
    run.id,
    readRunTaskLink(run.inputs),
  );
  if (matched.length === 0) return [];

  const prRef = extractPrRefFromRun(run);
  const incomingPrRefs = prRef ? [prRef] : [];
  const outcome = outcomeFromRunStatus(run.status);
  return applyTaskSyncToAll(
    stateStore,
    run.factoryId,
    matched,
    () => ({
      linkRunId: run.id,
      incomingPrRefs,
      resolveStatus: ({ task, prRefs }) =>
        resolveLinkedTaskStatus(stateStore, task, outcome, prRefs.length > 0, {
          runId: run.id,
        }),
    }),
    onTaskUpdated,
  );
}

/**
 * Moves linked Tasks to `"needs_you"` when a Blueprint Run opens a human gate,
 * without clobbering `"done"` or `"cancelled"` Tasks.
 */
export async function syncBlueprintRunGateOpenedToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  _gate: GateRecord,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const matched = await findLinkedTasks(
    stateStore,
    task.factoryId,
    task.id,
    readBlueprintRunTaskLink(task.triggerPayload),
  );
  return applyTaskSyncToAll(
    stateStore,
    task.factoryId,
    matched,
    () => ({
      linkRunId: task.id,
      resolveStatus: ({ task: item }) =>
        isHumanTerminalTaskStatus(item.status) ? item.status : "needs_you",
    }),
    onTaskUpdated,
  );
}

/**
 * Moves linked Tasks from `"needs_you"` back to `"in_progress"` once all open gates on
 * the Blueprint Run have been answered.
 */
export async function syncBlueprintRunGateAnsweredToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const remainingGates = await stateStore.listGatesForBlueprintRun(task.id);
  if (remainingGates.some((g) => g.status === "open")) return [];

  const matched = await findLinkedTasks(
    stateStore,
    task.factoryId,
    task.id,
    readBlueprintRunTaskLink(task.triggerPayload),
    (item) => item.status === "needs_you",
  );
  return applyTaskSyncToAll(
    stateStore,
    task.factoryId,
    matched,
    () => ({ resolveStatus: () => "in_progress" }),
    onTaskUpdated,
  );
}

/**
 * Syncs a factory Blueprint Run's PR URLs and terminal status (`completed` / `failed` / `cancelled`)
 * onto linked Tasks without clobbering human `"done"` or `"cancelled"` Tasks.
 */
export async function syncBlueprintRunFinishedToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  status: "completed" | "failed" | "cancelled",
  runs: RunRecord[],
  onTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const matched = await findLinkedTasks(
    stateStore,
    task.factoryId,
    task.id,
    readBlueprintRunTaskLink(task.triggerPayload),
  );
  if (matched.length === 0) return [];

  const freshRuns = await stateStore
    .listRunsForBlueprintRun(task.id)
    .catch(() => [] as RunRecord[]);
  const incomingPrRefs = collectIncomingPrRefs(task, mergeRunsById(runs, freshRuns));
  const outcome: LinkedTaskOutcome | undefined = status === "cancelled" ? undefined : status;
  return applyTaskSyncToAll(
    stateStore,
    task.factoryId,
    matched,
    () => ({
      linkRunId: task.id,
      incomingPrRefs,
      resolveStatus: ({ task: item, prRefs }) =>
        resolveLinkedTaskStatus(stateStore, item, outcome, prRefs.length > 0, {
          blueprintRunId: task.id,
        }),
    }),
    onTaskUpdated,
  );
}
