import { randomUUID } from "node:crypto";
import type { RunRecord, TaskSessionRecord } from "@deepagentsdk/factory-protocol";

/** Runs in these states hold their session while they work. */
const BUSY_RUN_STATUSES: ReadonlySet<RunRecord["status"]> = new Set([
  "queued",
  "running",
  "cancelling",
]);

export function newSessionId(): string {
  return `sess-${randomUUID().slice(0, 8)}`;
}

/** A new session record for a task's worker. */
export function makeTaskSession(input: {
  taskId: string;
  workerName: string;
  scopePath?: string[];
  isRoot?: boolean;
  parentSessionId?: string;
  now?: string;
}): TaskSessionRecord {
  const now = input.now ?? new Date().toISOString();
  return {
    id: newSessionId(),
    taskId: input.taskId,
    workerName: input.workerName,
    ...(input.isRoot ? { isRoot: true } : {}),
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    scopePath: input.scopePath ?? [],
    createdAt: now,
    updatedAt: now,
  };
}

export function findRootSession(sessions: TaskSessionRecord[]): TaskSessionRecord | undefined {
  return sessions.find((session) => session.isRoot);
}

/** Whether a run of this session is still working, so it can't take another run at the same time. */
export function isSessionBusy(sessionId: string, runs: RunRecord[]): boolean {
  return runs.some((run) => run.sessionId === sessionId && BUSY_RUN_STATUSES.has(run.status));
}

/**
 * Rebuilds the sessions of a task from its runs, for tasks saved before sessions existed. The
 * grouping follows the runtime rules: consecutive runs of one worker share a conversation, a
 * worker's runs join its existing conversation, and the root worker owns the root session.
 */
export function deriveTaskSessions(
  runs: RunRecord[],
  options: { taskId: string; rootWorker?: string },
): TaskSessionRecord[] {
  const ordered = [...runs].sort(
    (a, b) =>
      String(a.createdAt ?? a.startedAt ?? "").localeCompare(String(b.createdAt ?? b.startedAt ?? "")) ||
      a.id.localeCompare(b.id),
  );
  const taskId = options.taskId;
  const rootWorker =
    options.rootWorker ??
    ordered.find((run) => run.scopePath.length === 0)?.workerName ??
    ordered[0]?.workerName ??
    "foreman";
  const firstAt = ordered[0]?.createdAt ?? ordered[0]?.startedAt ?? new Date(0).toISOString();
  const root: TaskSessionRecord = {
    id: `sess-derived-${taskId}-root`,
    taskId,
    workerName: rootWorker,
    isRoot: true,
    scopePath: [],
    createdAt: firstAt,
    updatedAt: firstAt,
  };
  const sessions: TaskSessionRecord[] = [root];
  const byId = new Map<string, TaskSessionRecord>([[root.id, root]]);
  const byWorker = new Map<string, TaskSessionRecord>();

  const touch = (session: TaskSessionRecord, run: RunRecord) => {
    if (run.harnessSessionId) session.harnessSessionId = run.harnessSessionId;
    if (run.workspaceSnapshotKey) session.latestSnapshotKey = run.workspaceSnapshotKey;
    session.latestRunId = run.id;
    session.updatedAt = run.updatedAt ?? run.finishedAt ?? run.createdAt ?? session.updatedAt;
  };

  for (const run of ordered) {
    if (run.sessionId) {
      let session = byId.get(run.sessionId);
      if (!session) {
        session = {
          id: run.sessionId,
          taskId,
          workerName: run.workerName,
          ...(run.workerName === rootWorker ? { isRoot: true } : {}),
          scopePath: run.scopePath,
          createdAt: run.createdAt ?? run.startedAt,
          updatedAt: run.createdAt ?? run.startedAt,
        };
        sessions.push(session);
        byId.set(session.id, session);
      }
      touch(session, run);
      continue;
    }
    if (run.workerName === rootWorker) {
      touch(root, run);
      continue;
    }
    let session = byWorker.get(run.workerName);
    if (!session) {
      session = {
        id: `sess-derived-${taskId}-${run.workerName}`,
        taskId,
        workerName: run.workerName,
        parentSessionId: root.id,
        scopePath: run.scopePath,
        createdAt: run.createdAt ?? run.startedAt,
        updatedAt: run.createdAt ?? run.startedAt,
      };
      sessions.push(session);
      byWorker.set(run.workerName, session);
      byId.set(session.id, session);
    }
    touch(session, run);
  }
  return sessions;
}

/** Where a session's runs sit in time, for ordering a task's sessions. */
export function sortSessions(sessions: TaskSessionRecord[]): TaskSessionRecord[] {
  return [...sessions].sort(
    (a, b) => Number(Boolean(b.isRoot)) - Number(Boolean(a.isRoot)) || a.createdAt.localeCompare(b.createdAt),
  );
}
