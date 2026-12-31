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

  const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(existing.linkedRunIds, runId);
  const nextStatus: TaskStatus = existing.status === "queued" ? "in_progress" : existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (!linksChanged && !statusChanged) return existing;

  const updated = await stateStore.updateTask(factoryId, existing.id, {
    ...(linksChanged ? { linkedRunIds } : {}),
    ...(statusChanged ? { status: nextStatus } : {}),
    updatedAt: new Date().toISOString(),
  });
  if (updated) {
    onTaskUpdated?.(updated, "updated");
  }
  return updated;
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
  const tasks = await stateStore.listTasks(run.factoryId, { limit: 200 });
  const explicitTaskId = readRunTaskLink(run.inputs);
  const matched = tasks.filter(
    (task) => task.linkedRunIds.includes(run.id) || matchesLinkedTask(task, explicitTaskId),
  );
  if (matched.length === 0) return [];

  const prRef = extractPrRefFromRun(run);
  const updatedList: TaskRecord[] = [];

  for (const task of matched) {
    const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(task.linkedRunIds, run.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(task.prRefs, prRef ? [prRef] : []);

    let nextStatus: TaskStatus = task.status;
    if (!isHumanTerminalTaskStatus(task.status)) {
      if (run.status === "succeeded") {
        if (prRef || prRefs.length > 0) {
          nextStatus = "in_review";
        } else if (!(await hasOtherActiveLinkedWork(stateStore, task, { runId: run.id }))) {
          nextStatus = "done";
        }
      } else if (run.status === "failed") {
        if (!(await hasOtherActiveLinkedWork(stateStore, task, { runId: run.id }))) {
          nextStatus = "needs_you";
        }
      }
    }

    const statusChanged = nextStatus !== task.status;
    if (!linksChanged && !prsChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(run.factoryId, task.id, {
      ...(linksChanged ? { linkedRunIds } : {}),
      ...(prsChanged ? { prRefs } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onTaskUpdated?.(updated, "updated");
    }
  }

  return updatedList;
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
  const tasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId = readBlueprintRunTaskLink(task.triggerPayload);
  const matched = tasks.filter(
    (item) => item.linkedRunIds.includes(task.id) || matchesLinkedTask(item, explicitId),
  );
  if (matched.length === 0) return [];

  const updatedList: TaskRecord[] = [];
  for (const item of matched) {
    const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(item.linkedRunIds, task.id);
    const nextStatus: TaskStatus = isHumanTerminalTaskStatus(item.status)
      ? item.status
      : "needs_you";
    const statusChanged = nextStatus !== item.status;
    if (!linksChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(task.factoryId, item.id, {
      ...(linksChanged ? { linkedRunIds } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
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

  const tasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId = readBlueprintRunTaskLink(task.triggerPayload);
  const matched = tasks.filter(
    (item) =>
      item.status === "needs_you" &&
      (item.linkedRunIds.includes(task.id) || matchesLinkedTask(item, explicitId)),
  );
  if (matched.length === 0) return [];

  const updatedList: TaskRecord[] = [];
  for (const item of matched) {
    const updated = await stateStore.updateTask(task.factoryId, item.id, {
      status: "in_progress",
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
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
  const tasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId = readBlueprintRunTaskLink(task.triggerPayload);
  const matched = tasks.filter(
    (item) => item.linkedRunIds.includes(task.id) || matchesLinkedTask(item, explicitId),
  );
  if (matched.length === 0) return [];

  const freshRuns = await stateStore
    .listRunsForBlueprintRun(task.id)
    .catch(() => [] as RunRecord[]);
  const allRuns = [...runs];
  for (const run of freshRuns) {
    if (!allRuns.some((item) => item.id === run.id)) allRuns.push(run);
    else {
      const idx = allRuns.findIndex((item) => item.id === run.id);
      allRuns[idx] = run;
    }
  }
  const incomingPrRefs: TaskPrRef[] = [];
  for (const run of allRuns) {
    const ref = extractPrRefFromRun(run);
    if (ref) incomingPrRefs.push(ref);
  }
  const derived = collectBlueprintRunPrRefs(task, allRuns);
  for (const ref of derived.prRefs) {
    if (!incomingPrRefs.some((item) => item.url === ref.url)) incomingPrRefs.push(ref);
  }

  const updatedList: TaskRecord[] = [];
  for (const item of matched) {
    const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(item.linkedRunIds, task.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(item.prRefs, incomingPrRefs);

    let nextStatus: TaskStatus = item.status;
    if (!isHumanTerminalTaskStatus(item.status)) {
      if (status === "completed") {
        if (incomingPrRefs.length > 0 || prRefs.length > 0) {
          nextStatus = "in_review";
        } else if (
          !(await hasOtherActiveLinkedWork(stateStore, item, { blueprintRunId: task.id }))
        ) {
          nextStatus = "done";
        }
      } else if (status === "failed") {
        if (!(await hasOtherActiveLinkedWork(stateStore, item, { blueprintRunId: task.id }))) {
          nextStatus = "needs_you";
        }
      }
    }

    const statusChanged = nextStatus !== item.status;
    if (!linksChanged && !prsChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(task.factoryId, item.id, {
      ...(linksChanged ? { linkedRunIds } : {}),
      ...(prsChanged ? { prRefs } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
}
