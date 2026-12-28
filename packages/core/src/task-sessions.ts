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
): { sessions: TaskSessionRecord[]; sessionByRunId: Record<string, string> } {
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
  const sessionByRunId: Record<string, string> = {};

  const touch = (session: TaskSessionRecord, run: RunRecord) => {
    if (run.harnessSessionId) session.harnessSessionId = run.harnessSessionId;
    if (run.workspaceSnapshotKey) session.latestSnapshotKey = run.workspaceSnapshotKey;
    session.latestRunId = run.id;
    session.updatedAt = run.updatedAt ?? run.finishedAt ?? run.createdAt ?? session.updatedAt;
  };

  for (const run of ordered) {
    if (run.sessionId) {
      sessionByRunId[run.id] = run.sessionId;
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
      sessionByRunId[run.id] = root.id;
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
    sessionByRunId[run.id] = session.id;
    touch(session, run);
  }
  return { sessions, sessionByRunId };
}

/** One row of a task's session list. */
export interface TaskSessionSummary {
  id: string;
  workerName: string;
  isRoot?: boolean;
  parentSessionId?: string;
  scopePath: string[];
  primaryRunId?: string;
  latestRunId?: string;
  stageNames: string[];
  status: "running" | "waiting_on_gate" | "idle";
  harnessType?: string;
  model?: string;
  tokens: number;
  costUsd: number;
  startedAt: string;
  updatedAt: string;
}

/** Summarizes sessions for the task-detail API, in the order they were first used. */
export function summarizeTaskSessions(
  sessions: TaskSessionRecord[],
  runs: RunRecord[],
  gates: Array<{ runId: string; status: string }> = [],
  sessionByRunId: Record<string, string> = {},
): TaskSessionSummary[] {
  const sessionOf = (run: RunRecord): string | undefined => run.sessionId ?? sessionByRunId[run.id];
  return sessions.map((session) => {
    const own = runs.filter((run) => sessionOf(run) === session.id);
    const latest =
      (session.latestRunId ? runs.find((run) => run.id === session.latestRunId) : undefined) ?? own.at(-1);
    const stageNames: string[] = [];
    for (const run of own) {
      if (run.stageName && !stageNames.includes(run.stageName)) stageNames.push(run.stageName);
    }
    const waiting = own.some(
      (run) =>
        run.status === "paused_on_gate" ||
        gates.some((gate) => gate.runId === run.id && gate.status === "open"),
    );
    const running = own.some((run) => run.status === "queued" || run.status === "running");
    const tokens = own.reduce(
      (sum, run) => sum + (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0),
      0,
    );
    const costUsd = own.reduce((sum, run) => sum + (run.usage?.costUsd ?? 0), 0);
    return {
      id: session.id,
      workerName: session.workerName,
      ...(session.isRoot ? { isRoot: true } : {}),
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      scopePath: session.scopePath,
      ...(session.primaryRunId ? { primaryRunId: session.primaryRunId } : {}),
      ...(session.latestRunId ? { latestRunId: session.latestRunId } : latest ? { latestRunId: latest.id } : {}),
      stageNames,
      status: running ? "running" : waiting ? "waiting_on_gate" : "idle",
      ...(latest ? { harnessType: latest.harnessType } : {}),
      ...(latest?.model ? { model: latest.model } : {}),
      tokens,
      costUsd,
      startedAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  });
}

/** Where a session's runs sit in time, for ordering a task's sessions. */
export function sortSessions(sessions: TaskSessionRecord[]): TaskSessionRecord[] {
  return [...sessions].sort(
    (a, b) => Number(Boolean(b.isRoot)) - Number(Boolean(a.isRoot)) || a.createdAt.localeCompare(b.createdAt),
  );
}
