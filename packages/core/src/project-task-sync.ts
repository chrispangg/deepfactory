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
const ACTIVE_TASK_STATUSES = new Set<BlueprintRunRecord["status"]>([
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

function formatRepoLabel(repo: RunRepoSpec | undefined): string | undefined {
  if (repo?.owner && repo?.name) return `${repo.owner}/${repo.name}`;
  return undefined;
}

function extractPrRefFromRun(run: RunRecord): TaskPrRef | null {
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

function mergePrRefs(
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

function appendUniqueId(existing: string[], id: string): { next: string[]; changed: boolean } {
  if (existing.includes(id)) return { next: existing, changed: false };
  return { next: [...existing, id], changed: true };
}

async function hasOtherActiveLinkedWork(
  stateStore: StateStore,
  projectTask: TaskRecord,
  exclude: { runId?: string; blueprintRunId?: string },
): Promise<boolean> {
  for (const linkedRunId of projectTask.linkedRunIds) {
    if (linkedRunId === exclude.runId) continue;
    const otherRun = await stateStore.getRun(linkedRunId);
    if (otherRun && ACTIVE_RUN_STATUSES.has(otherRun.status)) {
      return true;
    }
  }
  for (const linkedTaskId of projectTask.linkedBlueprintRunIds) {
    if (linkedTaskId === exclude.blueprintRunId) continue;
    const otherTask = await stateStore.getBlueprintRun(linkedTaskId);
    if (otherTask && ACTIVE_TASK_STATUSES.has(otherTask.status)) {
      return true;
    }
  }
  return false;
}

/**
 * Links a newly spawned standalone worker run onto a `tasks` row, appending `runId`
 * to `linkedRunIds` and moving `queued` -> `in_progress` (without clobbering terminal states).
 */
export async function linkRunToTask(
  stateStore: StateStore,
  factoryId: string,
  taskIdOrKey: string,
  runId: string,
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord | null> {
  const existing = await stateStore.getTask(factoryId, taskIdOrKey);
  if (!existing) return null;

  const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(existing.linkedRunIds, runId);
  const nextStatus: TaskStatus =
    existing.status === "queued" ? "in_progress" : existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (!linksChanged && !statusChanged) return existing;

  const updated = await stateStore.updateTask(factoryId, existing.id, {
    ...(linksChanged ? { linkedRunIds } : {}),
    ...(statusChanged ? { status: nextStatus } : {}),
    updatedAt: new Date().toISOString(),
  });
  if (updated) {
    onProjectTaskUpdated?.(updated, "updated");
  }
  return updated;
}

/**
 * Links a newly started Blueprint task onto a `tasks` row, appending `blueprintRunId`
 * to `linkedBlueprintRunIds` and moving `queued` -> `in_progress` (without clobbering terminal states).
 */
export async function linkBlueprintRunToTask(
  stateStore: StateStore,
  factoryId: string,
  projectTaskIdOrKey: string,
  blueprintTaskId: string,
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord | null> {
  const existing = await stateStore.getTask(factoryId, projectTaskIdOrKey);
  if (!existing) return null;

  const { next: linkedBlueprintRunIds, changed: linksChanged } = appendUniqueId(
    existing.linkedBlueprintRunIds,
    blueprintTaskId,
  );
  const nextStatus: TaskStatus =
    existing.status === "queued" ? "in_progress" : existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (!linksChanged && !statusChanged) return existing;

  const updated = await stateStore.updateTask(factoryId, existing.id, {
    ...(linksChanged ? { linkedBlueprintRunIds } : {}),
    ...(statusChanged ? { status: nextStatus } : {}),
    updatedAt: new Date().toISOString(),
  });
  if (updated) {
    onProjectTaskUpdated?.(updated, "updated");
  }
  return updated;
}

/**
 * Syncs a standalone factory worker run's PR URL and completion/failure state onto every linked
 * `tasks` row, never clobbering human-marked `"done"` or `"cancelled"` tasks.
 */
export async function syncRunOutcomeToTasks(
  stateStore: StateStore,
  run: RunRecord,
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!run.factoryId || run.blueprintRunId) return [];
  const tasks = await stateStore.listTasks(run.factoryId, { limit: 200 });
  const explicitProjectTaskId =
    typeof run.inputs?.projectTaskId === "string" ? run.inputs.projectTaskId : undefined;
  const matched = tasks.filter(
    (pt) => pt.linkedRunIds.includes(run.id) || (explicitProjectTaskId !== undefined && pt.id === explicitProjectTaskId),
  );
  if (matched.length === 0) return [];

  const prRef = extractPrRefFromRun(run);
  const updatedList: TaskRecord[] = [];

  for (const pt of matched) {
    const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(pt.linkedRunIds, run.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(pt.prRefs, prRef ? [prRef] : []);

    let nextStatus: TaskStatus = pt.status;
    if (!isHumanTerminalTaskStatus(pt.status)) {
      if (run.status === "succeeded") {
        if (prRef || prRefs.length > 0) {
          nextStatus = "in_review";
        } else if (!(await hasOtherActiveLinkedWork(stateStore, pt, { runId: run.id }))) {
          nextStatus = "done";
        }
      } else if (run.status === "failed") {
        if (!(await hasOtherActiveLinkedWork(stateStore, pt, { runId: run.id }))) {
          nextStatus = "needs_you";
        }
      }
    }

    const statusChanged = nextStatus !== pt.status;
    if (!linksChanged && !prsChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(run.factoryId, pt.id, {
      ...(linksChanged ? { linkedRunIds } : {}),
      ...(prsChanged ? { prRefs } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onProjectTaskUpdated?.(updated, "updated");
    }
  }

  return updatedList;
}

/**
 * Moves linked `tasks` to `"needs_you"` when a factory Blueprint Run opens a human gate,
 * without clobbering `"done"` or `"cancelled"` tasks.
 */
export async function syncBlueprintRunGateOpenedToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  _gate: GateRecord,
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const projectTasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) => pt.linkedBlueprintRunIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId),
  );
  if (matched.length === 0) return [];

  const updatedList: TaskRecord[] = [];
  for (const pt of matched) {
    const { next: linkedBlueprintRunIds, changed: linksChanged } = appendUniqueId(pt.linkedBlueprintRunIds, task.id);
    const nextStatus: TaskStatus = isHumanTerminalTaskStatus(pt.status)
      ? pt.status
      : "needs_you";
    const statusChanged = nextStatus !== pt.status;
    if (!linksChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(task.factoryId, pt.id, {
      ...(linksChanged ? { linkedBlueprintRunIds } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onProjectTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
}

/**
 * Moves linked `tasks` from `"needs_you"` back to `"in_progress"` once all open gates on
 * the Blueprint task have been answered.
 */
export async function syncBlueprintRunGateAnsweredToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const remainingGates = await stateStore.listGatesForBlueprintRun(task.id);
  if (remainingGates.some((g) => g.status === "open")) return [];

  const projectTasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) =>
      pt.status === "needs_you" &&
      (pt.linkedBlueprintRunIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId)),
  );
  if (matched.length === 0) return [];

  const updatedList: TaskRecord[] = [];
  for (const pt of matched) {
    const updated = await stateStore.updateTask(task.factoryId, pt.id, {
      status: "in_progress",
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onProjectTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
}

/**
 * Syncs a factory Blueprint Run's PR URLs and terminal status (`completed` / `failed` / `cancelled`)
 * onto linked `tasks` without clobbering human `"done"` or `"cancelled"` tasks.
 */
export async function syncBlueprintRunFinishedToTasks(
  stateStore: StateStore,
  task: BlueprintRunRecord,
  status: "completed" | "failed" | "cancelled",
  runs: RunRecord[],
  onProjectTaskUpdated?: TaskUpdatedCallback,
): Promise<TaskRecord[]> {
  if (!task.factoryId) return [];
  const projectTasks = await stateStore.listTasks(task.factoryId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) => pt.linkedBlueprintRunIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId),
  );
  if (matched.length === 0) return [];

  const incomingPrRefs: TaskPrRef[] = [];
  for (const run of runs) {
    const ref = extractPrRefFromRun(run);
    if (ref) incomingPrRefs.push(ref);
  }

  const updatedList: TaskRecord[] = [];
  for (const pt of matched) {
    const { next: linkedBlueprintRunIds, changed: linksChanged } = appendUniqueId(pt.linkedBlueprintRunIds, task.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(pt.prRefs, incomingPrRefs);

    let nextStatus: TaskStatus = pt.status;
    if (!isHumanTerminalTaskStatus(pt.status)) {
      if (status === "completed") {
        if (incomingPrRefs.length > 0 || prRefs.length > 0) {
          nextStatus = "in_review";
        } else if (!(await hasOtherActiveLinkedWork(stateStore, pt, { blueprintRunId: task.id }))) {
          nextStatus = "done";
        }
      } else if (status === "failed") {
        if (!(await hasOtherActiveLinkedWork(stateStore, pt, { blueprintRunId: task.id }))) {
          nextStatus = "needs_you";
        }
      }
    }

    const statusChanged = nextStatus !== pt.status;
    if (!linksChanged && !prsChanged && !statusChanged) continue;

    const updated = await stateStore.updateTask(task.factoryId, pt.id, {
      ...(linksChanged ? { linkedBlueprintRunIds } : {}),
      ...(prsChanged ? { prRefs } : {}),
      ...(statusChanged ? { status: nextStatus } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (updated) {
      updatedList.push(updated);
      onProjectTaskUpdated?.(updated, "updated");
    }
  }
  return updatedList;
}
