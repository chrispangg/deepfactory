import { randomUUID } from "node:crypto";
import type { RunRecord, BlueprintRunSessionRecord } from "@deepagentsdk/factory-protocol";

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
  blueprintRunId: string;
  workerName: string;
  scopePath?: string[];
  isRoot?: boolean;
  parentSessionId?: string;
  now?: string;
}): BlueprintRunSessionRecord {
  const now = input.now ?? new Date().toISOString();
  return {
    id: newSessionId(),
    blueprintRunId: input.blueprintRunId,
    workerName: input.workerName,
    ...(input.isRoot ? { isRoot: true } : {}),
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    scopePath: input.scopePath ?? [],
    createdAt: now,
    updatedAt: now,
  };
}

export function findRootSession(sessions: BlueprintRunSessionRecord[]): BlueprintRunSessionRecord | undefined {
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
  options: { blueprintRunId: string; rootWorker?: string },
): { sessions: BlueprintRunSessionRecord[]; sessionByRunId: Record<string, string> } {
  const ordered = [...runs].sort(
    (a, b) =>
      String(a.createdAt ?? a.startedAt ?? "").localeCompare(String(b.createdAt ?? b.startedAt ?? "")) ||
      a.id.localeCompare(b.id),
  );
  const blueprintRunId = options.blueprintRunId;
  const rootWorker =
    options.rootWorker ??
    ordered.find((run) => run.scopePath.length === 0)?.workerName ??
    ordered[0]?.workerName ??
    "foreman";
  const firstAt = ordered[0]?.createdAt ?? ordered[0]?.startedAt ?? new Date(0).toISOString();
  const root: BlueprintRunSessionRecord = {
    id: `sess-derived-${blueprintRunId}-root`,
    blueprintRunId,
    workerName: rootWorker,
    isRoot: true,
    scopePath: [],
    createdAt: firstAt,
    updatedAt: firstAt,
  };
  const sessions: BlueprintRunSessionRecord[] = [root];
  const byId = new Map<string, BlueprintRunSessionRecord>([[root.id, root]]);
  const byWorker = new Map<string, BlueprintRunSessionRecord>();
  const sessionByRunId: Record<string, string> = {};

  const touch = (session: BlueprintRunSessionRecord, run: RunRecord) => {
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
          blueprintRunId,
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
        id: `sess-derived-${blueprintRunId}-${run.workerName}`,
        blueprintRunId,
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

/** Result of matching stored sessions with sessions rebuilt from older runs. */
export interface ReconciledSessions {
  sessions: BlueprintRunSessionRecord[];
  /** Session for each run that didn't have one saved yet. */
  sessionByRunId: Record<string, string>;
  /** Sessions rebuilt for older runs that aren't in the store yet. */
  added: BlueprintRunSessionRecord[];
  /** Resumable state found on older runs, for sessions that already exist. */
  updates: Array<{
    id: string;
    patch: Partial<
      Pick<BlueprintRunSessionRecord, "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "updatedAt">
    >;
  }>;
}

/**
 * Combines stored sessions with sessions rebuilt from runs saved before sessions existed. Older
 * runs join an existing worker or root session when there is one, and their harness session and
 * snapshot carry over so the next run resumes the same conversation.
 */
export function reconcileTaskSessions(
  stored: BlueprintRunSessionRecord[],
  runs: RunRecord[],
  options: { blueprintRunId: string; rootWorker?: string },
): ReconciledSessions {
  if (runs.length === 0) {
    return { sessions: sortSessions(stored), sessionByRunId: {}, added: [], updates: [] };
  }
  const derived = deriveTaskSessions(runs, options);
  const sessions = [...stored];
  const byId = new Map(stored.map((session) => [session.id, session]));
  const root = findRootSession(stored);
  const replacement = new Map<string, BlueprintRunSessionRecord>();
  const added: BlueprintRunSessionRecord[] = [];
  const updates: ReconciledSessions["updates"] = [];
  const adopt = (session: BlueprintRunSessionRecord, existing: BlueprintRunSessionRecord) => {
    replacement.set(session.id, existing);
    const patch: ReconciledSessions["updates"][number]["patch"] = {};
    if (session.isRoot) {
      if (!existing.harnessSessionId && session.harnessSessionId) patch.harnessSessionId = session.harnessSessionId;
      if (!existing.latestSnapshotKey && session.latestSnapshotKey) patch.latestSnapshotKey = session.latestSnapshotKey;
      if (!existing.latestRunId && session.latestRunId) patch.latestRunId = session.latestRunId;
      if (Object.keys(patch).length > 0) updates.push({ id: existing.id, patch });
    } else if (!existing.harnessSessionId && session.harnessSessionId) {
      updateSessionPatch(updates, existing.id, {
        harnessSessionId: session.harnessSessionId,
        ...(session.latestSnapshotKey ? { latestSnapshotKey: session.latestSnapshotKey } : {}),
        ...(session.latestRunId ? { latestRunId: session.latestRunId } : {}),
      });
    }
  };
  for (const session of derived.sessions) {
    const sameId = byId.get(session.id);
    if (sameId) {
      replacement.set(session.id, sameId);
      adopt(session, sameId);
      continue;
    }
    if (session.isRoot && root) {
      replacement.set(session.id, root);
      adopt(session, root);
      continue;
    }
    const sameWorker = !session.isRoot
      ? stored.find((candidate) => !candidate.isRoot && candidate.workerName === session.workerName)
      : undefined;
    if (sameWorker) {
      replacement.set(session.id, sameWorker);
      adopt(session, sameWorker);
      continue;
    }
    const adoptedSession = { ...session };
    const parent = session.parentSessionId ? replacement.get(session.parentSessionId) : undefined;
    if (parent) adoptedSession.parentSessionId = parent.id;
    sessions.push(adoptedSession);
    byId.set(adoptedSession.id, adoptedSession);
    added.push(adoptedSession);
  }
  // A rebuilt child session points at the derived root; map that to the stored root when present.
  for (const session of added) {
    if (!session.parentSessionId) continue;
    const parent = replacement.get(session.parentSessionId);
    if (parent) session.parentSessionId = parent.id;
  }
  const sessionByRunId: Record<string, string> = {};
  for (const run of runs) {
    if (run.sessionId) continue;
    const derivedId = derived.sessionByRunId[run.id];
    if (!derivedId) continue;
    const session = replacement.get(derivedId) ?? byId.get(derivedId) ?? root;
    if (session) sessionByRunId[run.id] = session.id;
  }
  return { sessions: sortSessions(sessions), sessionByRunId, added, updates };
}

function updateSessionPatch(
  target: ReconciledSessions["updates"],
  id: string,
  patch: ReconciledSessions["updates"][number]["patch"],
): void {
  const existing = target.find((entry) => entry.id === id);
  if (existing) Object.assign(existing.patch, patch);
  else target.push({ id, patch });
}

/** One row of a task's session list. */
export interface BlueprintRunSessionSummary {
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
  sessions: BlueprintRunSessionRecord[],
  runs: RunRecord[],
  gates: Array<{ runId: string; status: string; kind?: string }> = [],
  sessionByRunId: Record<string, string> = {},
): BlueprintRunSessionSummary[] {
  const sessionOf = (run: RunRecord): string | undefined => run.sessionId ?? sessionByRunId[run.id];
  return sessions.map((session) => {
    const own = runs.filter((run) => sessionOf(run) === session.id);
    const latest =
      (session.latestRunId ? runs.find((run) => run.id === session.latestRunId) : undefined) ?? own.at(-1);
    const stageNames: string[] = [];
    for (const run of own) {
      if (run.stageName && !stageNames.includes(run.stageName)) stageNames.push(run.stageName);
    }
    const waiting =
      own.some(
        (run) =>
          run.status === "paused_on_gate" ||
          gates.some((gate) => gate.runId === run.id && gate.status === "open"),
      ) ||
      (Boolean(session.isRoot) && gates.some((gate) => gate.kind === "question" && gate.status === "open"));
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
export function sortSessions(sessions: BlueprintRunSessionRecord[]): BlueprintRunSessionRecord[] {
  return [...sessions].sort(
    (a, b) => Number(Boolean(b.isRoot)) - Number(Boolean(a.isRoot)) || a.createdAt.localeCompare(b.createdAt),
  );
}
