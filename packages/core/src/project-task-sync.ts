import type {
  GateRecord,
  ProjectDocumentRecord,
  ProjectTaskPrRef,
  ProjectTaskRecord,
  ProjectTaskStatus,
  RunRecord,
  RunRepoSpec,
  StateStore,
  TaskRecord,
} from "@deepagentsdk/factory-protocol";

export type ProjectTaskUpdateAction = "created" | "updated" | "deleted";
export type ProjectDocumentUpdateAction = "created" | "updated" | "rolled_back" | "deleted";

export type ProjectTaskUpdatedCallback = (
  task: ProjectTaskRecord,
  action: ProjectTaskUpdateAction,
) => void;

export type ProjectDocumentUpdatedCallback = (
  document: ProjectDocumentRecord,
  action: ProjectDocumentUpdateAction,
) => void;

const ACTIVE_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused_on_gate",
]);
const ACTIVE_TASK_STATUSES = new Set<TaskRecord["status"]>([
  "queued",
  "running",
  "waiting_on_gate",
]);

/** Compact SSE payload matching PR 2.1 (`MAX_PG_NOTIFY_BYTES = 7_500`). */
export function buildProjectTaskUpdatedPayload(
  task: ProjectTaskRecord,
  action: ProjectTaskUpdateAction,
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
export function buildProjectDocumentUpdatedPayload(
  document: ProjectDocumentRecord,
  action: ProjectDocumentUpdateAction,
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

function isHumanTerminalTaskStatus(status: ProjectTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

function formatRepoLabel(repo: RunRepoSpec | undefined): string | undefined {
  if (repo?.owner && repo?.name) return `${repo.owner}/${repo.name}`;
  return undefined;
}

function extractPrRefFromRun(run: RunRecord): ProjectTaskPrRef | null {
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
  existing: ProjectTaskPrRef[],
  incoming: ProjectTaskPrRef[],
): { merged: ProjectTaskPrRef[]; changed: boolean } {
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
      const updated: ProjectTaskPrRef = {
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
  projectTask: ProjectTaskRecord,
  exclude: { runId?: string; taskId?: string },
): Promise<boolean> {
  for (const linkedRunId of projectTask.linkedRunIds) {
    if (linkedRunId === exclude.runId) continue;
    const otherRun = await stateStore.getRun(linkedRunId);
    if (otherRun && ACTIVE_RUN_STATUSES.has(otherRun.status)) {
      return true;
    }
  }
  for (const linkedTaskId of projectTask.linkedTaskIds) {
    if (linkedTaskId === exclude.taskId) continue;
    const otherTask = await stateStore.getTask(linkedTaskId);
    if (otherTask && ACTIVE_TASK_STATUSES.has(otherTask.status)) {
      return true;
    }
  }
  return false;
}

/**
 * Links a newly spawned standalone worker run onto a `project_tasks` row, appending `runId`
 * to `linkedRunIds` and moving `queued` -> `in_progress` (without clobbering terminal states).
 */
export async function linkRunToProjectTask(
  stateStore: StateStore,
  workspaceId: string,
  taskIdOrKey: string,
  runId: string,
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord | null> {
  const existing = await stateStore.getProjectTask(workspaceId, taskIdOrKey);
  if (!existing) return null;

  const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(existing.linkedRunIds, runId);
  const nextStatus: ProjectTaskStatus =
    existing.status === "queued" ? "in_progress" : existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (!linksChanged && !statusChanged) return existing;

  const updated = await stateStore.updateProjectTask(workspaceId, existing.id, {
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
 * Links a newly started Blueprint task onto a `project_tasks` row, appending `taskId`
 * to `linkedTaskIds` and moving `queued` -> `in_progress` (without clobbering terminal states).
 */
export async function linkBlueprintTaskToProjectTask(
  stateStore: StateStore,
  workspaceId: string,
  projectTaskIdOrKey: string,
  blueprintTaskId: string,
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord | null> {
  const existing = await stateStore.getProjectTask(workspaceId, projectTaskIdOrKey);
  if (!existing) return null;

  const { next: linkedTaskIds, changed: linksChanged } = appendUniqueId(
    existing.linkedTaskIds,
    blueprintTaskId,
  );
  const nextStatus: ProjectTaskStatus =
    existing.status === "queued" ? "in_progress" : existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (!linksChanged && !statusChanged) return existing;

  const updated = await stateStore.updateProjectTask(workspaceId, existing.id, {
    ...(linksChanged ? { linkedTaskIds } : {}),
    ...(statusChanged ? { status: nextStatus } : {}),
    updatedAt: new Date().toISOString(),
  });
  if (updated) {
    onProjectTaskUpdated?.(updated, "updated");
  }
  return updated;
}

/**
 * Syncs a standalone workspace worker run's PR URL and completion/failure state onto every linked
 * `project_tasks` row, never clobbering human-marked `"done"` or `"cancelled"` tasks.
 */
export async function syncRunOutcomeToProjectTasks(
  stateStore: StateStore,
  run: RunRecord,
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord[]> {
  if (!run.workspaceId || run.taskId) return [];
  const tasks = await stateStore.listProjectTasks(run.workspaceId, { limit: 200 });
  const explicitProjectTaskId =
    typeof run.inputs?.projectTaskId === "string" ? run.inputs.projectTaskId : undefined;
  const matched = tasks.filter(
    (pt) => pt.linkedRunIds.includes(run.id) || (explicitProjectTaskId !== undefined && pt.id === explicitProjectTaskId),
  );
  if (matched.length === 0) return [];

  const prRef = extractPrRefFromRun(run);
  const updatedList: ProjectTaskRecord[] = [];

  for (const pt of matched) {
    const { next: linkedRunIds, changed: linksChanged } = appendUniqueId(pt.linkedRunIds, run.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(pt.prRefs, prRef ? [prRef] : []);

    let nextStatus: ProjectTaskStatus = pt.status;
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

    const updated = await stateStore.updateProjectTask(run.workspaceId, pt.id, {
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
 * Moves linked `project_tasks` to `"needs_you"` when a workspace Blueprint task opens a human gate,
 * without clobbering `"done"` or `"cancelled"` tasks.
 */
export async function syncBlueprintGateOpenedToProjectTasks(
  stateStore: StateStore,
  task: TaskRecord,
  _gate: GateRecord,
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord[]> {
  if (!task.workspaceId) return [];
  const projectTasks = await stateStore.listProjectTasks(task.workspaceId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) => pt.linkedTaskIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId),
  );
  if (matched.length === 0) return [];

  const updatedList: ProjectTaskRecord[] = [];
  for (const pt of matched) {
    const { next: linkedTaskIds, changed: linksChanged } = appendUniqueId(pt.linkedTaskIds, task.id);
    const nextStatus: ProjectTaskStatus = isHumanTerminalTaskStatus(pt.status)
      ? pt.status
      : "needs_you";
    const statusChanged = nextStatus !== pt.status;
    if (!linksChanged && !statusChanged) continue;

    const updated = await stateStore.updateProjectTask(task.workspaceId, pt.id, {
      ...(linksChanged ? { linkedTaskIds } : {}),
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
 * Moves linked `project_tasks` from `"needs_you"` back to `"in_progress"` once all open gates on
 * the Blueprint task have been answered.
 */
export async function syncBlueprintGateAnsweredToProjectTasks(
  stateStore: StateStore,
  task: TaskRecord,
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord[]> {
  if (!task.workspaceId) return [];
  const remainingGates = await stateStore.listGatesForTask(task.id);
  if (remainingGates.some((g) => g.status === "open")) return [];

  const projectTasks = await stateStore.listProjectTasks(task.workspaceId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) =>
      pt.status === "needs_you" &&
      (pt.linkedTaskIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId)),
  );
  if (matched.length === 0) return [];

  const updatedList: ProjectTaskRecord[] = [];
  for (const pt of matched) {
    const updated = await stateStore.updateProjectTask(task.workspaceId, pt.id, {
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
 * Syncs a workspace Blueprint task's PR URLs and terminal status (`completed` / `failed` / `cancelled`)
 * onto linked `project_tasks` without clobbering human `"done"` or `"cancelled"` tasks.
 */
export async function syncBlueprintTaskFinishedToProjectTasks(
  stateStore: StateStore,
  task: TaskRecord,
  status: "completed" | "failed" | "cancelled",
  runs: RunRecord[],
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback,
): Promise<ProjectTaskRecord[]> {
  if (!task.workspaceId) return [];
  const projectTasks = await stateStore.listProjectTasks(task.workspaceId, { limit: 200 });
  const explicitId =
    typeof task.triggerPayload?._projectTaskId === "string"
      ? task.triggerPayload._projectTaskId
      : undefined;
  const matched = projectTasks.filter(
    (pt) => pt.linkedTaskIds.includes(task.id) || (explicitId !== undefined && pt.id === explicitId),
  );
  if (matched.length === 0) return [];

  const incomingPrRefs: ProjectTaskPrRef[] = [];
  for (const run of runs) {
    const ref = extractPrRefFromRun(run);
    if (ref) incomingPrRefs.push(ref);
  }

  const updatedList: ProjectTaskRecord[] = [];
  for (const pt of matched) {
    const { next: linkedTaskIds, changed: linksChanged } = appendUniqueId(pt.linkedTaskIds, task.id);
    const { merged: prRefs, changed: prsChanged } = mergePrRefs(pt.prRefs, incomingPrRefs);

    let nextStatus: ProjectTaskStatus = pt.status;
    if (!isHumanTerminalTaskStatus(pt.status)) {
      if (status === "completed") {
        if (incomingPrRefs.length > 0 || prRefs.length > 0) {
          nextStatus = "in_review";
        } else if (!(await hasOtherActiveLinkedWork(stateStore, pt, { taskId: task.id }))) {
          nextStatus = "done";
        }
      } else if (status === "failed") {
        if (!(await hasOtherActiveLinkedWork(stateStore, pt, { taskId: task.id }))) {
          nextStatus = "needs_you";
        }
      }
    }

    const statusChanged = nextStatus !== pt.status;
    if (!linksChanged && !prsChanged && !statusChanged) continue;

    const updated = await stateStore.updateProjectTask(task.workspaceId, pt.id, {
      ...(linksChanged ? { linkedTaskIds } : {}),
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
