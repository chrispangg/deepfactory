import { isSafeHttpUrl } from "@/lib/utils";
import type { EnrichedGate, GateRecord, RunRecord, TaskListItem } from "@/types/api";

export type RequestState =
  | "approval"
  | "failed"
  | "pr"
  | "working"
  | "stopping"
  | "queued"
  | "stopped"
  | "done";

/** One thing someone asked for: a standalone run, or every step of a Blueprint task. */
export interface RequestItem {
  id: string;
  title: string;
  state: RequestState;
  /** The run its row opens. Missing only when a task's runs are older than the loaded list. */
  runId?: string;
  runIds: string[];
  taskId?: string;
  gate?: GateRecord;
  stageName?: string;
  errorMessage?: string;
  pr?: { url: string; number?: number };
  filesChanged: number;
  /** When it reached this state. */
  since: string;
  searchText: string;
}

export interface RequestGroups {
  needsYou: RequestItem[];
  working: RequestItem[];
  done: RequestItem[];
}

const TITLE_LENGTH = 100;

function toTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/)[0] ?? "";
  return firstLine.length <= TITLE_LENGTH
    ? firstLine
    : `${firstLine.slice(0, TITLE_LENGTH - 3).trimEnd()}...`;
}

function startOf(run: RunRecord): string {
  return run.createdAt ?? run.startedAt;
}

function endOf(run: RunRecord): string {
  return run.finishedAt ?? run.updatedAt ?? run.startedAt;
}

function isActive(run: RunRecord): boolean {
  return run.status === "queued" || run.status === "running" || run.status === "cancelling";
}

function activeState(run: RunRecord | undefined): RequestState {
  if (run?.status === "cancelling") return "stopping";
  if (run?.status === "queued") return "queued";
  return "working";
}

function settledRunState(run: RunRecord): RequestState {
  if (run.status === "failed") return "failed";
  if (run.status === "cancelled") return "stopped";
  return isSafeHttpUrl(run.gitOutcome?.prUrl) ? "pr" : "done";
}

function buildItem(
  input: Pick<RequestItem, "id" | "title" | "state" | "since"> & {
    runs: RunRecord[];
    taskId?: string;
    gate?: GateRecord;
    stageName?: string;
  },
): RequestItem {
  const { runs, gate, state } = input;
  const newest = runs[0];
  const failedRun = runs.find((r) => r.status === "failed");
  const prRun = runs.find((r) => isSafeHttpUrl(r.gitOutcome?.prUrl));
  const changedRun = prRun ?? runs.find((r) => r.gitOutcome);

  const runId =
    (state === "approval" ? gate?.runId : undefined) ??
    (state === "failed" ? failedRun?.id : undefined) ??
    (state === "pr" ? prRun?.id : undefined) ??
    newest?.id;

  return {
    id: input.id,
    title: input.title,
    state,
    runId,
    runIds: runs.map((r) => r.id),
    taskId: input.taskId,
    gate,
    stageName: input.stageName,
    errorMessage: state === "failed" ? failedRun?.errorMessage : undefined,
    pr: prRun?.gitOutcome?.prUrl
      ? { url: prRun.gitOutcome.prUrl, number: prRun.gitOutcome.prNumber }
      : undefined,
    filesChanged: changedRun?.gitOutcome?.filesChanged ?? 0,
    since: input.since,
    searchText: [
      input.title,
      input.id,
      ...runs.flatMap((r) => [
        r.id,
        r.repoSpec?.owner && r.repoSpec.name ? `${r.repoSpec.owner}/${r.repoSpec.name}` : "",
        r.repoSpec?.cloneUrl ?? "",
        r.gitOutcome?.branchName ?? r.repoSpec?.workingBranch ?? "",
        r.gitOutcome?.prNumber ? `#${r.gitOutcome.prNumber}` : "",
      ]),
    ]
      .join(" ")
      .toLowerCase(),
  };
}

function buildTaskRequest(
  taskId: string,
  runs: RunRecord[],
  item: TaskListItem | undefined,
  enrichedGate: EnrichedGate | undefined,
): RequestItem {
  const task = item?.task;
  const newest = runs[0];
  const active = runs.find(isActive);
  const gate = enrichedGate?.gate ?? item?.openGate;
  const base = {
    id: taskId,
    taskId,
    runs,
    title: toTitle(
      task?.prompt ?? enrichedGate?.taskPrompt ?? newest?.title?.replace(/^\[[^\]]+\]\s*/, "") ?? "",
    ) || taskId,
  };

  if (gate || task?.status === "waiting_on_gate") {
    return buildItem({
      ...base,
      gate,
      state: "approval",
      since: gate?.createdAt ?? task?.updatedAt ?? "",
    });
  }

  // A follow-up can set a step running again after its task has finished.
  if (active || task?.status === "queued" || task?.status === "running") {
    return buildItem({
      ...base,
      state: !active && task?.status === "queued" ? "queued" : activeState(active),
      stageName: active?.stageName ?? item?.activeStage,
      since: task?.createdAt ?? startOf(active!),
    });
  }

  if (!task) {
    return buildItem({ ...base, state: settledRunState(newest!), since: endOf(newest!) });
  }

  // The server saves a stopped task as failed; only its last step says it was cancelled.
  const stopped =
    task.status === "cancelled" || (task.status === "failed" && newest?.status === "cancelled");
  const hasPr = runs.some((r) => isSafeHttpUrl(r.gitOutcome?.prUrl));
  return buildItem({
    ...base,
    state: stopped ? "stopped" : task.status === "failed" ? "failed" : hasPr ? "pr" : "done",
    since:
      newest && Date.parse(endOf(newest)) > Date.parse(task.updatedAt)
        ? endOf(newest)
        : task.updatedAt,
  });
}

function buildRunRequest(run: RunRecord): RequestItem {
  const prompt = typeof run.inputs?.prompt === "string" ? run.inputs.prompt : "";
  const base = { id: run.id, runs: [run], title: toTitle(run.title || prompt) || run.id };
  if (run.status === "paused_on_gate") {
    return buildItem({ ...base, state: "approval", since: endOf(run) });
  }
  return isActive(run)
    ? buildItem({ ...base, state: activeState(run), since: run.startedAt })
    : buildItem({ ...base, state: settledRunState(run), since: endOf(run) });
}

/** Hides benchmark runs and sub-agent runs, which nobody asked for directly. */
export function buildRequests(input: {
  runs: RunRecord[];
  tasks: TaskListItem[];
  openGates: EnrichedGate[];
}): RequestItem[] {
  const runs = input.runs
    .filter((r) => !r.parentRunId && !r.triggerSource?.startsWith("benchmark:"))
    .sort((a, b) => Date.parse(startOf(b)) - Date.parse(startOf(a)));
  const runsByTask = new Map<string, RunRecord[]>();
  for (const run of runs) {
    if (!run.taskId) continue;
    runsByTask.set(run.taskId, [...(runsByTask.get(run.taskId) ?? []), run]);
  }
  const taskById = new Map(input.tasks.map((t) => [t.task.id, t]));
  const gateByTask = new Map(input.openGates.map((g) => [g.gate.taskId, g]));
  const taskIds = new Set([...taskById.keys(), ...runsByTask.keys(), ...gateByTask.keys()]);

  return [
    ...[...taskIds].map((id) =>
      buildTaskRequest(id, runsByTask.get(id) ?? [], taskById.get(id), gateByTask.get(id)),
    ),
    ...runs.filter((r) => !r.taskId).map(buildRunRequest),
  ];
}

/** Whether a finished request waits in "Needs you" until someone opens it. */
export function needsOpening(request: RequestItem): boolean {
  return request.state === "failed" || request.state === "pr";
}

export function groupRequests(
  requests: RequestItem[],
  isOpened: (request: RequestItem) => boolean,
): RequestGroups {
  const groups: RequestGroups = { needsYou: [], working: [], done: [] };
  for (const request of requests) {
    if (request.state === "approval" || (needsOpening(request) && !isOpened(request))) {
      groups.needsYou.push(request);
    } else if (
      request.state === "working" ||
      request.state === "stopping" ||
      request.state === "queued"
    ) {
      groups.working.push(request);
    } else {
      groups.done.push(request);
    }
  }

  const newestFirst = (a: RequestItem, b: RequestItem) => Date.parse(b.since) - Date.parse(a.since);
  const rank = (request: RequestItem) =>
    request.state === "approval" ? 0 : request.state === "queued" ? 2 : 1;
  const byRank = (a: RequestItem, b: RequestItem) => rank(a) - rank(b) || newestFirst(a, b);
  groups.needsYou.sort(byRank);
  groups.working.sort(byRank);
  groups.done.sort(newestFirst);
  return groups;
}

export function matchesSearch(request: RequestItem, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => request.searchText.includes(word));
}

export function formatAge(iso: string, nowMs: number): string {
  const ms = nowMs - Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days`;
}
