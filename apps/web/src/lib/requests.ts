import { summarizeAgents } from "./agents";
import {
  buildStageSteps,
  type CurrentStage,
  getCurrentSteps,
  getMergeName,
  type StageState,
  type StageStep,
  toStageName,
} from "./stages";
import type {
  BlueprintGraphPayload,
  EnrichedGate,
  GateRecord,
  RunRecord,
  StageRun,
  BlueprintRunDetailResponse,
  BlueprintRunListItem,
  BlueprintRunRecord,
} from "../types/api";

/** How many runs the pages load. The server sends the most recently updated ones. */
export const RUN_LIST_LIMIT = 100;

/** A working run renews its lease every 20 seconds or so, so this long past it means nobody does. */
const STALLED_AFTER_MS = 60_000;

export type RequestState =
  | "approval"
  | "stalled"
  | "failed"
  | "pr"
  | "working"
  | "stopping"
  | "queued"
  | "stopped"
  | "done";

/** How far along the runs are that another run started. */
export interface SubAgentProgress {
  total: number;
  finished: number;
  failed: number;
  /** Titles of the ones still going. */
  active: string[];
}

/** One thing someone asked for: a standalone run, or every step of a Blueprint task. */
export interface RequestItem {
  id: string;
  title: string;
  state: RequestState;
  runIds: string[];
  /** Repository name for the inbox, when the run has a repository. */
  repository?: string;
  blueprintRunId?: string;
  /** The approval that has been open the longest. */
  gate?: GateRecord;
  /** Every open approval, oldest first. Stages that run at the same time can each have one. */
  gates: GateRecord[];
  /** Every Blueprint stage. Missing for a run on its own and when the history isn't loaded. */
  stages?: StageStep[];
  /** The stages it is at, or was at when it failed or stopped. Empty once it has finished. */
  currentStages: StageStep[];
  /** Every agent that worked on it, and the model if there was only one. */
  agents?: string;
  /** What its current run handed to other agents. */
  subAgents?: SubAgentProgress;
  /** Every stage has finished, and the server is opening the pull request. */
  isOpeningPr?: boolean;
  errorMessage?: string;
  /** The error says where it stopped, so nobody else needs to. */
  hasTaskError?: boolean;
  /** When it was last known to be working. Only for `stalled`. */
  lastSeenAt?: string;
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

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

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

function isActive(run: Pick<RunRecord, "status">): boolean {
  return run.status === "queued" || run.status === "running" || run.status === "cancelling";
}

export function summarizeSubAgents(children: RunRecord[]): SubAgentProgress | undefined {
  if (children.length === 0) return undefined;
  const active = children.filter((run) => isActive(run) || run.status === "paused_on_gate");
  return {
    total: children.length,
    finished: children.length - active.length,
    failed: children.filter((run) => run.status === "failed").length,
    active: active.map((run) => toTitle(run.title ?? "") || run.id),
  };
}

export function describeSubAgents({ total, finished, failed }: SubAgentProgress): string {
  const count =
    total === 1
      ? `1 sub-agent ${finished === 1 ? "finished" : "working"}`
      : `${finished} of ${total} sub-agents finished`;
  return failed > 0 ? `${count}, ${failed} failed` : count;
}

/** When a run went quiet, if whatever was working on it seems to be gone. */
function findStall(
  run: Pick<RunRecord, "status" | "leaseExpiresAt"> | undefined,
  loadedAt: number | undefined,
): string | undefined {
  if (!run?.leaseExpiresAt || loadedAt === undefined) return undefined;
  if (run.status !== "running" && run.status !== "cancelling") return undefined;
  return loadedAt - Date.parse(run.leaseExpiresAt) > STALLED_AFTER_MS
    ? run.leaseExpiresAt
    : undefined;
}

export function hasStalled(run: RunRecord, loadedAt: number | undefined): boolean {
  return findStall(run, loadedAt) !== undefined;
}

/** Whether a run's lease has run out, which only loading it again can confirm. */
export function mayHaveStalled(run: RunRecord): boolean {
  return findStall(run, Date.now() + STALLED_AFTER_MS) !== undefined;
}

/**
 * Whether a run is only queued for a message that someone sent after its stage had finished. The
 * server starts it again once the task has ended, so the task isn't at that stage any more.
 */
export function waitsForTaskEnd(
  task: BlueprintRunRecord | undefined,
  run: { id: string; status: RunRecord["status"] },
  newestRunId: string | undefined,
): boolean {
  if (run.status !== "queued") return false;
  if (!task || !["queued", "running", "waiting_on_gate"].includes(task.status)) return false;
  const parallel = task.scopeStack.at(-1)?.parallel;
  if (!parallel || parallel.mergeRunId) return run.id !== (parallel?.mergeRunId ?? newestRunId);
  return !parallel.branches.some(
    ({ scopeStack, lastRunId }) => scopeStack.length > 0 && lastRunId === run.id,
  );
}

/** The state of what is going on. Several stages can run at the same time. */
function activeState(runs: Array<Pick<RunRecord, "status">>): "stopping" | "queued" | "working" {
  if (runs.some((run) => run.status === "cancelling")) return "stopping";
  return runs.length > 0 && runs.every((run) => run.status === "queued") ? "queued" : "working";
}

/** Adds up the sub-agents of stages that run at the same time. */
function addSubAgents(all: Array<SubAgentProgress | undefined>): SubAgentProgress | undefined {
  return all.reduce(
    (sum, next) =>
      sum && next
        ? {
            total: sum.total + next.total,
            finished: sum.finished + next.finished,
            failed: sum.failed + next.failed,
            active: [...sum.active, ...next.active],
          }
        : (sum ?? next),
    undefined,
  );
}

/** The stages a task is at while several run at the same time, or the step that merges them. */
function getParallelPlaces(task: BlueprintRunRecord | undefined): Array<{ name: string; retriedRunId?: string }> {
  const frame = task?.scopeStack.at(-1);
  if (!frame?.parallel) return [];
  const { branches } = frame.parallel;
  const places = branches.flatMap((branch) => {
    const place = branch.scopeStack.at(-1);
    return place ? [{ name: place.currentStage, retriedRunId: place.retriedRunId }] : [];
  });
  return places.length > 0
    ? places
    : [{ name: getMergeName(branches.map(({ stage }) => stage)), retriedRunId: frame.retriedRunId }];
}

function settledRunState(run: RunRecord): RequestState {
  if (run.status === "failed") return "failed";
  if (run.status === "cancelled") return "stopped";
  return isSafeHttpUrl(run.gitOutcome?.prUrl) ? "pr" : "done";
}

function buildItem(
  input: Pick<RequestItem, "id" | "title" | "state" | "since"> & {
    runs: RunRecord[];
    blueprintRunId?: string;
    gates?: GateRecord[];
    stages?: StageStep[];
    currentStages?: StageStep[];
    agents?: string;
    subAgents?: SubAgentProgress;
    isOpeningPr?: boolean;
    taskError?: string;
    lastSeenAt?: string;
  },
): RequestItem {
  const { runs, gates = [], state } = input;
  const newest = runs[0];
  const failedRun = runs.find((r) => r.status === "failed");
  const prRun = runs.find((r) => isSafeHttpUrl(r.gitOutcome?.prUrl));
  const changedRun = prRun ?? runs.find((r) => r.gitOutcome);

  return {
    id: input.id,
    title: input.title,
    state,
    runIds: runs.map((r) => r.id),
    repository: runs.find((run) => run.repoSpec?.name)?.repoSpec?.name,
    blueprintRunId: input.blueprintRunId,
    gate: gates[0],
    gates,
    stages: input.stages,
    currentStages: input.currentStages ?? [],
    agents: input.agents,
    subAgents: input.subAgents,
    isOpeningPr: input.isOpeningPr,
    errorMessage: state === "failed" ? (input.taskError ?? failedRun?.errorMessage) : undefined,
    hasTaskError: state === "failed" && input.taskError !== undefined,
    lastSeenAt: input.lastSeenAt,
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

interface RequestContext {
  graph?: BlueprintGraphPayload;
  getSubAgents?: (run: RunRecord) => SubAgentProgress | undefined;
  /** When the runs were loaded. Leave out for sample data, whose clock stopped long ago. */
  loadedAt?: number;
}

/** Runs are newest first, and approvals oldest first. */
export function buildTaskRequest(
  blueprintRunId: string,
  runs: RunRecord[],
  item: BlueprintRunListItem | undefined,
  enrichedGates: EnrichedGate[],
  { graph, getSubAgents, loadedAt }: RequestContext = {},
): RequestItem {
  const task = item?.task;
  const newest = runs[0];
  const active = runs.filter((run) => isActive(run) && !waitsForTaskEnd(task, run, newest?.id));
  const gates =
    enrichedGates.length > 0
      ? enrichedGates.map(({ gate }) => gate)
      : (item?.openGates ?? (item?.openGate ? [item.openGate] : []));
  const latest = active[0] ?? newest;
  const stageByRun = new Map(item?.stages?.map((stage) => [stage.runId, stage]));
  const isGoing = !task || task.status === "queued" || task.status === "running" || gates.length > 0;
  /** What agents work on now. The runs loaded here can be only the latest few. */
  const working: Array<Pick<StageRun, "status" | "leaseExpiresAt"> & { name?: string; runId: string }> = [
    ...active.map((run) => ({
      ...run,
      name: toStageName(run.stageName) ?? stageByRun.get(run.id)?.name,
      runId: run.id,
    })),
    ...(isGoing ? (item?.stages ?? []) : []).filter(
      (stage) =>
        isActive(stage) &&
        !runs.some((run) => run.id === stage.runId) &&
        !waitsForTaskEnd(task, { id: stage.runId, status: stage.status }, newest?.id ?? stage.runId),
    ),
  ];
  // After the last stage, the server opens the pull request, which can fail too.
  const isPastStages = working.length === 0 && task?.scopeStack.length === 0;

  /** `state` is the task's own, for stages whose run doesn't say more. */
  const findCurrent = (state?: StageState): CurrentStage[] => {
    if (!state || isPastStages) return [];
    const current = new Map<string, StageState>(gates.map((gate) => [gate.stageName, "approval"]));
    for (const run of working) {
      if (!run.name || current.has(run.name)) continue;
      current.set(run.name, findStall(run, loadedAt) ? "stalled" : activeState([run]));
    }
    const seenRunIds = new Set([...gates, ...working].map(({ runId }) => runId));
    const hasEnded = state === "failed" || state === "stopped";
    for (const { name, retriedRunId } of getParallelPlaces(task)) {
      const run = item?.stages?.find((stage) => stage.name === name);
      if (current.has(name) || (run && seenRunIds.has(run.runId))) continue;
      const isRetried = run !== undefined && run.runId === retriedRunId;
      if (run?.status === "failed" && !isRetried) current.set(name, "failed");
      else if (run?.status === "cancelled" && !isRetried) current.set(name, "stopped");
      else current.set(name, hasEnded ? state : run && !isRetried ? "working" : "queued");
    }
    const only = toStageName(item?.activeStage ?? newest?.stageName);
    if (current.size === 0 && only) current.set(only, state);
    return [...current].map(([name, stageState]) => ({ name, state: stageState }));
  };
  const trackStages = (state?: StageState) => {
    const current = findCurrent(state);
    const isFinished = task?.status === "completed" || isPastStages;
    // Without the history, stages that did run would look skipped, so say only where it is.
    const history =
      item?.stages ??
      (latest && current[0] ? [{ ...latest, name: current[0].name, runId: latest.id, visits: 1 }] : []);
    const stages = buildStageSteps({ graph, history, current, isFinished });
    return { stages: item?.stages && stages, currentStages: stages && getCurrentSteps(stages) };
  };
  const base = {
    id: blueprintRunId,
    blueprintRunId,
    runs,
    title: toTitle(
      task?.prompt ??
        enrichedGates[0]?.taskPrompt ??
        newest?.title?.replace(/^\[[^\]]+\]\s*/, "") ??
        "",
    ) || blueprintRunId,
    // The runs loaded here can be only the latest few, and the server counts them all.
    agents: summarizeAgents(item?.agents ?? [])?.label,
    subAgents: addSubAgents(
      (active.length > 0 ? active : runs.slice(0, 1)).map((run) => getSubAgents?.(run)),
    ),
    taskError: task?.errorMessage,
  };

  if (gates.length > 0 || task?.status === "waiting_on_gate") {
    return buildItem({
      ...base,
      ...trackStages("approval"),
      gates,
      state: "approval",
      since: gates[0]?.createdAt ?? task?.updatedAt ?? "",
    });
  }

  // A follow-up can set a step running again after its task has finished.
  if (active.length > 0 || task?.status === "queued" || task?.status === "running") {
    const lastSeenAt = working.map((run) => findStall(run, loadedAt)).find(Boolean);
    const state = lastSeenAt
      ? "stalled"
      : active.length === 0 && task?.status === "queued"
        ? "queued"
        : activeState(active);
    return buildItem({
      ...base,
      ...trackStages(state),
      isOpeningPr: isPastStages && state === "working",
      lastSeenAt,
      state,
      since: task?.createdAt ?? startOf(active[0]!),
    });
  }

  if (!task) {
    const state = settledRunState(newest!);
    return buildItem({
      ...base,
      ...trackStages(state === "failed" || state === "stopped" ? state : undefined),
      state,
      since: endOf(newest!),
    });
  }

  // Stopping only a task's run fails the task, and its last step says it was cancelled.
  const lastStatus =
    newest?.status ?? item?.stages?.find(({ name }) => name === item.activeStage)?.status;
  const stopped =
    task.status === "cancelled" || (task.status === "failed" && lastStatus === "cancelled");
  const hasPr = runs.some((r) => isSafeHttpUrl(r.gitOutcome?.prUrl));
  const ended = stopped ? "stopped" : task.status === "failed" ? "failed" : undefined;
  return buildItem({
    ...base,
    ...trackStages(ended),
    state: ended ?? (hasPr ? "pr" : "done"),
    since:
      newest && Date.parse(endOf(newest)) > Date.parse(task.updatedAt)
        ? endOf(newest)
        : task.updatedAt,
  });
}

/** The same for a task loaded on its own, with all its runs. */
export function buildTaskDetailRequest(
  { task, runs, stages, gates }: BlueprintRunDetailResponse,
  context?: RequestContext,
): RequestItem {
  const item = {
    task,
    runsCount: runs.length,
    activeStage: task.scopeStack.at(-1)?.currentStage,
    stages,
    agents: runs,
    openGates: gates.filter((gate) => gate.status === "open"),
    scores: [],
  };
  return buildTaskRequest(task.id, [...runs].reverse(), item, [], context);
}

export function buildRunRequest(
  run: RunRecord,
  { getSubAgents, loadedAt }: Omit<RequestContext, "graph"> = {},
): RequestItem {
  const prompt = typeof run.inputs?.prompt === "string" ? run.inputs.prompt : "";
  const base = {
    id: run.id,
    runs: [run],
    title: toTitle(run.title || prompt) || run.id,
    agents: summarizeAgents([run])?.label,
    subAgents: getSubAgents?.(run),
  };
  if (run.status === "paused_on_gate") {
    return buildItem({ ...base, state: "approval", since: endOf(run) });
  }
  const lastSeenAt = findStall(run, loadedAt);
  if (lastSeenAt) {
    return buildItem({ ...base, state: "stalled", since: run.startedAt, lastSeenAt });
  }
  return isActive(run)
    ? buildItem({ ...base, state: activeState([run]), since: run.startedAt })
    : buildItem({ ...base, state: settledRunState(run), since: endOf(run) });
}

/**
 * Reads sub-agents from the loaded runs. When some could be missing from that list, it says nothing
 * instead of counting too few.
 */
function createSubAgentLookup(runs: RunRecord[]): NonNullable<RequestContext["getSubAgents"]> {
  const byParent = new Map<string, RunRecord[]>();
  for (const run of runs) {
    if (!run.parentRunId) continue;
    byParent.set(run.parentRunId, [...(byParent.get(run.parentRunId) ?? []), run]);
  }
  const loadedSince =
    runs.length < RUN_LIST_LIMIT ? 0 : Math.min(...runs.map((run) => Date.parse(run.updatedAt ?? endOf(run))));
  return (run) =>
    Date.parse(startOf(run)) >= loadedSince
      ? summarizeSubAgents(byParent.get(run.id) ?? [])
      : undefined;
}

/** Hides benchmark runs and sub-agent runs, which nobody asked for directly. */
export function buildRequests(input: {
  runs: RunRecord[];
  tasks: BlueprintRunListItem[];
  openGates: EnrichedGate[];
  graph?: BlueprintGraphPayload;
  /** Blueprints that came from a repo, by the version their tasks saved. */
  blueprints?: Record<string, BlueprintGraphPayload>;
  loadedAt?: number;
}): RequestItem[] {
  const context: RequestContext = {
    graph: input.graph,
    getSubAgents: createSubAgentLookup(input.runs),
    loadedAt: input.loadedAt,
  };
  const runs = input.runs
    .filter((r) => !r.parentRunId && !r.triggerSource?.startsWith("benchmark:"))
    .sort((a, b) => Date.parse(startOf(b)) - Date.parse(startOf(a)));
  const runsByTask = new Map<string, RunRecord[]>();
  for (const run of runs) {
    if (!run.blueprintRunId) continue;
    runsByTask.set(run.blueprintRunId, [...(runsByTask.get(run.blueprintRunId) ?? []), run]);
  }
  const taskById = new Map(input.tasks.map((t) => [t.task.id, t]));
  const gatesByTask = new Map<string, EnrichedGate[]>();
  for (const open of [...input.openGates].sort((a, b) => Date.parse(a.gate.createdAt) - Date.parse(b.gate.createdAt))) {
    gatesByTask.set(open.gate.blueprintRunId, [...(gatesByTask.get(open.gate.blueprintRunId) ?? []), open]);
  }
  const taskIds = new Set([...taskById.keys(), ...runsByTask.keys(), ...gatesByTask.keys()]);

  return [
    ...[...taskIds].map((id) => {
      const item = taskById.get(id);
      const own = item && input.blueprints?.[item.task.snapshotId];
      return buildTaskRequest(id, runsByTask.get(id) ?? [], item, gatesByTask.get(id) ?? [], {
        ...context,
        graph: own ?? context.graph,
      });
    }),
    ...runs.filter((r) => !r.blueprintRunId).map((run) => buildRunRequest(run, context)),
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
    if (
      request.state === "approval" ||
      request.state === "stalled" ||
      (needsOpening(request) && !isOpened(request))
    ) {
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
