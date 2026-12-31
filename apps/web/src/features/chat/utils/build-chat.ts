import { describeOwnAgent, summarizeAgents } from "../../../lib/agents";
import {
  buildRunRequest,
  buildTaskDetailRequest,
  hasStalled,
  type RequestItem,
  summarizeSubAgents,
  waitsForTaskEnd,
} from "../../../lib/requests";
import { getStageLabel, isParallelStage, withMergeNames } from "../../../lib/stages";
import type {
  BlueprintGraphPayload,
  EventRecord,
  GateRecord,
  InlineSubagentRecord,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  BlueprintRunDetailResponse,
  BlueprintRunSessionSummary,
  UserQuestionRecord,
} from "../../../types/api";
import { type ChatSource, eventKey } from "./chat-source";
import type { ToolStep } from "./describe-steps";

export type Activity =
  | { kind: "text"; id: string; text: string; at: string }
  | { kind: "error"; id: string; text: string; at: string }
  /** A problem the agent worked on through, such as a sandbox smaller than its runner asked for. */
  | { kind: "warning"; id: string; text: string; at: string }
  | { kind: "tools"; id: string; steps: ToolStep[]; at: string }
  /** An in-sandbox subagent shown as a chat card in the parent turn. */
  | {
      kind: "subagent";
      id: string;
      at: string;
      subagent: InlineSubagentRecord;
      activities: Activity[];
    };

export type TurnLead =
  | { kind: "message"; text: string; author?: string; unsent?: boolean }
  | {
      kind: "answer";
      gateId: string;
      /** The stage that asked, when others can run at the same time. */
      stage?: string;
      question: string;
      answer: string;
      note?: string;
      by?: string;
    };

export interface TurnStage {
  runId: string;
  /** Its groups and its own name, such as "Build › Backend › Database migration". */
  label: string;
  visit: number;
  /** What sets its agent or model apart from the other stages'. */
  agent?: string;
  /** Another turn above already starts this run, and someone wrote to it since. */
  isContinued?: boolean;
}

/** What a stage's agent is doing now. */
export interface LiveWork {
  status: "queued" | "running" | "cancelling";
  /** A tool call that has no result yet. */
  step?: ToolStep;
}

/** One of several stages, or groups of them, that run at the same time. */
export interface Branch {
  name: string;
  label: string;
  /** Its latest run. */
  run: RunRecord;
  /** The run that holds its changes, which nobody has merged yet. */
  changesRun: RunRecord;
}

/** What someone said, and everything the agent did about it. */
export interface Turn {
  id: string;
  lead?: TurnLead;
  /** The Blueprint stage that starts here. */
  stage?: TurnStage;
  activity: Activity[];
  /** Set while its agent is at work. Stages that run at the same time each have a turn with this. */
  live?: LiveWork;
  startedAt: string;
  endedAt: string;
}

export interface Chat {
  /** Task ID, or run ID for a run on its own. */
  id: string;
  blueprintRunId?: string;
  request: RequestItem;
  prompt: string;
  /** Oldest first. A run on its own has one. */
  runs: RunRecord[];
  /** The newest run at work, to stop, interrupt or message. */
  activeRun?: RunRecord;
  /** Every run at work, oldest first. Stages can run at the same time. */
  activeRuns: RunRecord[];
  /** The stages that run at the same time now, in the Blueprint's order. */
  branches: Branch[];
  /** Stopping ends the whole task, also while no agent works. */
  canStopTask: boolean;
  /** Every approval that was ever asked for, oldest first. `request.gates` has the open ones. */
  gates: GateRecord[];
  /** Every AskUserQuestion record asked by this run's agents, oldest first. */
  questions: UserQuestionRecord[];
  turns: Turn[];
  /** Messages the agent hasn't picked up yet. */
  queued: RunMessageRecord[];
  repoSpec?: RunRepoSpec;
  /** Whether it uses the repo's own factory, not the server's. */
  usesRepoFactory: boolean;
  /** The run whose workspace holds the latest changes. */
  changesRun?: RunRecord;
  /** The run that opened the PR. */
  prRun?: RunRecord;
  parentRunId?: string;
  /** The task's worker sessions, when it has any. */
  sessions?: BlueprintRunSessionSummary[];
  /** The session whose transcript this chat shows; absent on the task overview. */
  sessionId?: string;
  sessionWorker?: string;
  /** The run a finished session's message box continues. */
  followUpRunId?: string;
  foremanRunId?: string;
}

type Entry = { at: string; runId?: string } & (
  | { lead: TurnLead; id: string }
  | { activity: Activity }
  /** Agents can reuse a call ID, so a result belongs to the latest call that has it. */
  | { tool: ToolStep; callId: string }
  | { result: { output: string; isError: boolean }; callId: string }
);

/** What the server records when sign-in is off, which names nobody. */
export const UNNAMED_REVIEWER = "web-reviewer";

/** A stage's groups and its own name, such as "Build › Backend › Database migration". */
function getStagePath(graph: BlueprintGraphPayload | undefined, name: string): string {
  const groups = graph?.nodes.find(({ id }) => id === name)?.scopePath ?? [];
  return [...groups, name].map((part) => getStageLabel(graph, part)).join(" › ");
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function isSpawnSubagentTool(name: unknown): boolean {
  return /(?:^|[_.:-])spawn_subagent$/i.test(text(name));
}

function toEntries(records: EventRecord[], gates: GateRecord[], graph?: BlueprintGraphPayload): Entry[] {
  const entries: Entry[] = [];
  const spoke = new Set<string>();
  const hiddenCallIds = new Set<string>();

  records.forEach((record) => {
    const { event, runId, ts: at } = record;
    const id = eventKey(record);
    const callKey = `${runId ?? ""}:${text(event.callId)}`;
    if (event.kind === "tool_use" && isSpawnSubagentTool(event.name)) {
      hiddenCallIds.add(callKey);
      return;
    }
    if (event.kind === "tool_result" && hiddenCallIds.has(callKey)) return;
    switch (event.kind) {
      case "assistant_text":
        if (!text(event.text)) return;
        spoke.add(runId ?? "");
        entries.push({ at, runId, activity: { kind: "text", id, text: text(event.text), at } });
        return;
      case "run_completed":
        // Some agents only say what they did in the closing summary.
        if (text(event.summary) && !spoke.has(runId ?? "")) {
          entries.push({
            at,
            runId,
            activity: { kind: "text", id, text: text(event.summary), at },
          });
        }
        spoke.delete(runId ?? "");
        return;
      case "error":
        entries.push({
          at,
          runId,
          activity: {
            kind: event.fatal === false ? "warning" : "error",
            id,
            text: text(event.message) || text(event.code),
            at,
          },
        });
        return;
      case "tool_use":
        entries.push({
          at,
          runId,
          callId: `${runId ?? ""}:${text(event.callId)}`,
          tool: {
            id,
            name: text(event.name) || "tool",
            input: event.input,
            startedAt: at,
          },
        });
        return;
      case "tool_result":
        entries.push({
          at,
          callId: `${runId ?? ""}:${text(event.callId)}`,
          result: {
            output: typeof event.output === "string" ? event.output : "",
            isError: event.isError === true,
          },
        });
        return;
      case "gate_answered": {
        const gate =
          gates.find((g) => g.id === event.gateId) ??
          gates.find((g) => g.gateName === event.gateName);
        entries.push({
          at,
          id,
          lead: {
            kind: "answer",
            gateId: gate?.id ?? text(event.gateId),
            stage:
              gate && isParallelStage(graph, gate.stageName)
                ? getStagePath(graph, gate.stageName)
                : undefined,
            question: gate?.prompt ?? "",
            answer: text(event.answer),
            note: text(event.note) || undefined,
            by: event.answeredBy === UNNAMED_REVIEWER ? undefined : text(event.answeredBy) || undefined,
          },
        });
        return;
      }
      default:
        return;
    }
  });
  return entries;
}

function entriesToActivities(entries: Entry[]): Activity[] {
  const activities: Activity[] = [];
  const steps = new Map<string, ToolStep>();
  const ordered = entries
    .map((entry, index) => ({ entry, index, ms: Date.parse(entry.at) }))
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map(({ entry }) => entry);
  for (const entry of ordered) {
    if ("lead" in entry) continue;
    if ("result" in entry) {
      const step = steps.get(entry.callId);
      if (step) Object.assign(step, entry.result);
      continue;
    }
    if ("activity" in entry) {
      activities.push(entry.activity);
      continue;
    }
    const step = { ...entry.tool };
    steps.set(entry.callId, step);
    const last = activities.at(-1);
    if (last?.kind === "tools") last.steps.push(step);
    else activities.push({ kind: "tools", id: step.id, steps: [step], at: entry.at });
  }
  return activities;
}

/** Transcript activities for one inline subagent, rendered with the same chat grammar as its parent. */
function toSubagentActivities(
  records: EventRecord[],
  subagentId: string,
  graph?: BlueprintGraphPayload,
): Activity[] {
  const events = records
    .filter((record) => record.event.kind === "subagent_event")
    .map((record) => ({
      ...record,
      runId: subagentId,
      event: (record.event.event ?? {}) as EventRecord["event"],
    }));
  return entriesToActivities(toEntries(events, [], graph));
}

function recordFromEvents(
  records: EventRecord[],
  record: InlineSubagentRecord | undefined,
  subagentId: string,
): InlineSubagentRecord {
  let current: InlineSubagentRecord = record ?? {
    id: subagentId,
    parentRunId: "",
    mode: "inline",
    prompt: "",
    workerName: "",
    harnessType: "",
    status: "running",
    startedAt: records[0]?.ts ?? new Date(0).toISOString(),
  };
  for (const { event, ts, runId } of records) {
    if (text(event.subagentId) !== subagentId) continue;
    if (event.kind === "subagent_started") {
      current = {
        ...current,
        parentRunId: text(event.parentRunId) || runId || current.parentRunId,
        ...(text(event.title) ? { title: text(event.title) } : {}),
        prompt: text(event.prompt) || current.prompt,
        ...(text(event.workerName) ? { workerName: text(event.workerName) } : {}),
        ...(text(event.harnessType) ? { harnessType: text(event.harnessType) } : {}),
        ...(text(event.model) ? { model: text(event.model) } : {}),
        ...(text(event.reasoningLevel) ? { reasoningLevel: text(event.reasoningLevel) } : {}),
        status: "running",
        startedAt: ts || current.startedAt,
      };
    } else if (event.kind === "subagent_completed") {
      const status = text(event.status);
      current = {
        ...current,
        status:
          status === "succeeded" || status === "failed" || status === "cancelled"
            ? status
            : current.status,
        ...(text(event.summary) ? { summary: text(event.summary) } : {}),
        ...(text(event.errorCode) ? { errorCode: text(event.errorCode) } : {}),
        ...(text(event.errorMessage) ? { errorMessage: text(event.errorMessage) } : {}),
        ...(event.usage && typeof event.usage === "object"
          ? { usage: event.usage as InlineSubagentRecord["usage"] }
          : {}),
        ...(text(event.harnessSessionId) ? { harnessSessionId: text(event.harnessSessionId) } : {}),
        finishedAt: ts || current.finishedAt,
        ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      };
    }
  }
  return current;
}

function toSubagentEntries(
  records: EventRecord[],
  known: Map<string, InlineSubagentRecord>,
  graph?: BlueprintGraphPayload,
): Entry[] {
  const byId = new Map<string, EventRecord[]>();
  for (const record of records) {
    const event = record.event;
    if (
      event.kind !== "subagent_started" &&
      event.kind !== "subagent_event" &&
      event.kind !== "subagent_completed"
    ) {
      continue;
    }
    const subagentId = text(event.subagentId);
    if (!subagentId) continue;
    byId.set(subagentId, [...(byId.get(subagentId) ?? []), record]);
  }
  const entries: Entry[] = [];
  for (const [subagentId, subagentRecords] of byId) {
    const subagent = recordFromEvents(subagentRecords, known.get(subagentId), subagentId);
    if (!subagent.title && !subagent.prompt) continue;
    const activities = toSubagentActivities(subagentRecords, subagentId, graph);
    const at = subagent.startedAt || subagentRecords[0]?.ts || new Date(0).toISOString();
    entries.push({
      at,
      runId: subagent.parentRunId || subagentRecords[0]?.runId,
      activity: {
        kind: "subagent",
        id: `subagent:${subagentId}`,
        at,
        subagent,
        activities,
      },
    });
  }
  return entries;
}

function toMessageEntry(message: RunMessageRecord): Entry {
  return {
    // The agent reads a message when its turn starts, which can be long after it was sent.
    at: message.startedAt ?? message.createdAt,
    runId: message.runId,
    id: message.id,
    lead: {
      kind: "message",
      text: message.content,
      author: message.author,
      unsent: message.status === "cancelled" && !message.startedAt,
    },
  };
}

/** Runs are oldest first. Trying a stage again after it failed or stopped isn't another visit. */
function toTurnStages(runs: RunRecord[], graph?: BlueprintGraphPayload): Map<string, TurnStage> {
  const finishedVisits = new Map<string, number>();
  const stages = new Map<string, TurnStage>();
  const agents = summarizeAgents(runs);
  for (const run of runs) {
    const { id, stageName, scopePath, status } = run;
    if (!stageName) continue;
    const earlier = finishedVisits.get(stageName) ?? 0;
    stages.set(id, {
      runId: id,
      label: [...scopePath, stageName].map((name) => getStageLabel(graph, name)).join(" › "),
      visit: earlier + 1,
      agent: describeOwnAgent(run, agents),
    });
    if (status !== "failed" && status !== "cancelled") finishedVisits.set(stageName, earlier + 1);
  }
  return stages;
}

/**
 * Each run of a stage has its own turn, so what stages say while they run at the same time isn't
 * mixed up. A message starts a new turn for the run it was sent to.
 */
function toTurns(
  entries: Entry[],
  workingRuns: RunRecord[],
  stageByRun: ReadonlyMap<string, TurnStage>,
): Turn[] {
  const turns: Turn[] = [];
  const turnByRun = new Map<string, Turn>();
  const startedRuns = new Set<string>();
  /** The stage whose heading the last turn is under. */
  let lastRunId: string | undefined;
  const steps = new Map<string, ToolStep>();
  let shownWarnings = new Set<string>();

  const addTurn = (id: string, at: string): Turn => {
    const turn: Turn = { id, activity: [], startedAt: at, endedAt: at };
    turns.push(turn);
    return turn;
  };
  const getLastTurn = (at: string) => turns.at(-1) ?? addTurn("start", at);
  const openTurn = (runId: string, at: string): Turn => {
    const known = turnByRun.get(runId);
    if (known && startedRuns.has(runId)) return known;
    const last = turns.at(-1);
    // What someone said to one stage isn't what started another.
    const isFree = last && last.activity.length === 0 && !last.stage && ![...turnByRun.values()].includes(last);
    const turn = known ?? (isFree ? last : addTurn(`run:${runId}`, at));
    turnByRun.set(runId, turn);
    startedRuns.add(runId);
    lastRunId = runId;
    turn.stage = stageByRun.get(runId);
    turn.startedAt = at;
    return turn;
  };

  const byTime = entries
    .map((entry, index) => ({ entry, index, ms: Date.parse(entry.at) }))
    // Event numbers can repeat across a task's steps, so only the time orders them.
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map(({ entry }) => entry);

  for (const entry of byTime) {
    if ("lead" in entry) {
      shownWarnings = new Set();
      const turn: Turn = {
        id: entry.id,
        lead: entry.lead,
        activity: [],
        startedAt: entry.at,
        endedAt: entry.at,
      };
      turns.push(turn);
      if (entry.runId && stageByRun.has(entry.runId)) {
        turnByRun.set(entry.runId, turn);
        if (startedRuns.has(entry.runId) && entry.runId !== lastRunId) {
          turn.stage = { ...stageByRun.get(entry.runId)!, isContinued: true };
          lastRunId = entry.runId;
        }
      }
      continue;
    }
    const turn = entry.runId && stageByRun.has(entry.runId) ? openTurn(entry.runId, entry.at) : getLastTurn(entry.at);
    turn.endedAt = entry.at;

    if ("result" in entry) {
      const step = steps.get(entry.callId);
      if (step) Object.assign(step, entry.result);
      continue;
    }
    if ("activity" in entry) {
      const { activity } = entry;
      if (activity.kind === "warning") {
        // Each stage of a task has its own turn and sandbox, and can give the same warning.
        if (shownWarnings.has(activity.text)) continue;
        shownWarnings.add(activity.text);
      }
      turn.activity.push(activity);
      continue;
    }
    const step = { ...entry.tool };
    steps.set(entry.callId, step);
    const last = turn.activity.at(-1);
    if (last?.kind === "tools") last.steps.push(step);
    else turn.activity.push({ kind: "tools", id: step.id, steps: [step], at: entry.at });
  }

  for (const { id, status, startedAt } of workingRuns) {
    // A stage that hasn't said anything yet still needs a place to show that it's at work.
    const turn = stageByRun.has(id) ? openTurn(id, startedAt) : turns.at(-1);
    if (!turn) continue;
    turn.live = { status: status as LiveWork["status"] };
    if (status !== "running") continue;
    const group = turn.activity.at(-1);
    if (group?.kind !== "tools" || group.steps.at(-1)?.output !== undefined) continue;
    turn.live.step = group.steps.pop();
    if (group.steps.length === 0) turn.activity.pop();
  }
  return turns;
}

/** While stages run at the same time, each has changes of its own until they are merged. */
function findBranches(source: ChatSource, runs: RunRecord[], graph?: BlueprintGraphPayload): Branch[] {
  const parallel = source.kind === "task" ? source.detail.task.scopeStack.at(-1)?.parallel : undefined;
  if (!parallel || parallel.mergeRunId) return [];
  return parallel.branches.flatMap(({ stage: name }) => {
    const own = runs.filter(({ stageName, scopePath }) => stageName === name || scopePath.includes(name));
    const run = own.at(-1);
    if (!run) return [];
    return [{ name, label: getStageLabel(graph, name), run, changesRun: findChangesRun(own) ?? run }];
  });
}

/** The run holding the newest snapshot. Later steps start from the one before them. */
function findChangesRun(runs: RunRecord[]): RunRecord | undefined {
  const newestFirst = [...runs].reverse();
  return (
    newestFirst.find((r) => r.workspaceSnapshotKey && r.gitOutcome) ??
    newestFirst.find((r) => r.workspaceSnapshotKey) ??
    newestFirst[0]
  );
}

/**
 * The Blueprint names the stages a task hasn't reached yet. `serverGraph` is the server's own, for
 * tasks that didn't bring theirs.
 */
export function buildChat(
  source: ChatSource,
  serverGraph?: BlueprintGraphPayload,
  sessionId?: string,
): Chat {
  const isTask = source.kind === "task";
  const graph = (isTask ? source.detail.blueprintGraph : undefined) ?? serverGraph;
  const allRuns = isTask ? withMergeNames(source.detail.runs) : [source.detail.run];
  const sessionRuns = sessionId && isTask ? allRuns.filter((run) => run.sessionId === sessionId) : undefined;
  const runs = sessionRuns ?? allRuns;
  const sessionRunIds = sessionRuns ? new Set(sessionRuns.map((run) => run.id)) : undefined;
  const allGates = isTask ? source.detail.gates : [];
  const session = sessionId && isTask ? source.detail.sessions?.find((s) => s.id === sessionId) : undefined;
  // Questions the Factory Foreman asked the user belong to the Factory Foreman's work-item conversation.
  const foremanQuestionIds = new Set(
    session?.isRoot && isTask
      ? allGates.filter((gate) => gate.kind === "question").map((gate) => gate.id)
      : [],
  );
  const gates = sessionRunIds
    ? allGates.filter((gate) => sessionRunIds.has(gate.runId) || foremanQuestionIds.has(gate.id))
    : allGates;
  const allQuestions = source.detail.questions ?? [];
  // A worker's question stays in its own session; the task overview and the foreman root thread
  // also show every agent's questions so nobody misses one waiting on the user.
  const questions =
    sessionRunIds && !session?.isRoot
      ? allQuestions.filter((question) => question.runId && sessionRunIds.has(question.runId))
      : allQuestions;
  const events = isTask
    ? sessionRunIds
      ? source.detail.events.filter(
          (event) =>
            (event.runId !== undefined && sessionRunIds.has(event.runId)) ||
            ("gateId" in event.event &&
              typeof event.event.gateId === "string" &&
              foremanQuestionIds.has(event.event.gateId)),
        )
      : source.detail.events
    : source.events;
  const newestFirst = [...runs].reverse();
  const getSubAgents = (run: RunRecord) =>
    summarizeSubAgents((isTask ? source.steps.get(run.id) : source.detail)?.children ?? []);
  const requestDetail =
    isTask && sessionRunIds
      ? {
          ...source.detail,
          runs,
          gates,
          ...(source.detail.stages
            ? { stages: source.detail.stages.filter((stage) => sessionRunIds.has(stage.runId)) }
            : {}),
        }
      : source.detail;
  const request = isTask
    ? buildTaskDetailRequest(requestDetail as BlueprintRunDetailResponse, { graph, getSubAgents, loadedAt: source.loadedAt })
    : buildRunRequest(source.detail.run, { getSubAgents, loadedAt: source.loadedAt });

  // A task writes the first message of each step itself, so only later ones came from a person.
  // The orchestrator's own Factory Foreman decision prompts are internal turns, not people speaking.
  const messages = isTask
    ? runs
        .flatMap((r) => (source.steps.get(r.id)?.messages ?? []).slice(1))
        .filter((message) => message.author !== "orchestrator")
    : source.detail.messages;
  const firstMessage = isTask ? undefined : messages[0];
  const queued = messages.filter((m) => m.status === "queued" && m !== firstMessage);

  const subagentRecords = new Map<string, InlineSubagentRecord>();
  for (const run of runs) {
    const detail = isTask ? source.steps.get(run.id) : source.detail;
    const records =
      detail?.subagents ??
      (Array.isArray(run.outputs?.inlineSubagents)
        ? (run.outputs.inlineSubagents as InlineSubagentRecord[])
        : []);
    for (const record of records) subagentRecords.set(record.id, record);
  }
  const subagentEntries = toSubagentEntries(events, subagentRecords, graph);
  const entries: Entry[] = [
    ...(isTask
      ? [
          {
            at: source.detail.task.createdAt,
            id: source.detail.task.id,
            lead: { kind: "message" as const, text: source.detail.task.prompt },
          },
        ]
      : []),
    ...messages.filter((m) => !queued.includes(m)).map(toMessageEntry),
    ...toEntries(events, gates, graph).filter(
      // The failure card already says this.
      (e) =>
        !("activity" in e && e.activity.kind === "error" && e.activity.text === request.errorMessage),
    ),
    ...subagentEntries,
  ];

  const task = isTask ? source.detail.task : undefined;
  const activeRuns = runs.filter(
    (r) =>
      r.status === "running" ||
      r.status === "cancelling" ||
      (r.status === "queued" && !waitsForTaskEnd(task, r, runs.at(-1)?.id)),
  );
  const prRun = request.pr
    ? newestFirst.find((r) => r.gitOutcome?.prUrl === request.pr?.url)
    : undefined;

  return {
    id: request.id,
    blueprintRunId: isTask ? source.detail.task.id : undefined,
    request,
    prompt: isTask
      ? source.detail.task.prompt
      : text(source.detail.run.inputs?.prompt) || text(source.detail.messages[0]?.content),
    runs,
    activeRun: activeRuns.at(-1),
    activeRuns,
    branches: findBranches(source, runs, graph),
    // The server refuses while the pull request is being opened. In an ended task, a follow-up can
    // still have a run at work, which stops on its own.
    canStopTask:
      isTask &&
      ["queued", "running", "waiting_on_gate"].includes(source.detail.task.status) &&
      !request.isOpeningPr,
    gates,
    questions,
    turns: toTurns(
      entries,
      activeRuns.filter((run) => !hasStalled(run, source.loadedAt)),
      toTurnStages(runs, graph),
    ),
    queued,
    repoSpec: newestFirst.find((r) => r.repoSpec)?.repoSpec,
    usesRepoFactory: runs.some((r) => r.definitionSource),
    changesRun: findChangesRun(runs),
    prRun,
    parentRunId: isTask ? undefined : source.detail.run.parentRunId,
    ...(isTask && source.detail.sessions?.length ? { sessions: source.detail.sessions } : {}),
    ...(session ? { sessionId: session.id, sessionWorker: session.workerName } : {}),
    ...(session && (session.latestRunId ?? session.primaryRunId)
      ? { followUpRunId: session.latestRunId ?? session.primaryRunId }
      : {}),
    ...(isTask && source.detail.foremanRunId ? { foremanRunId: source.detail.foremanRunId } : {}),
  };
}

/** Splits a finished turn into the work to fold away, and the warnings and closing words to keep in view. */
export function splitTurn(turn: Turn): { work: Activity[]; closing: Activity[] } {
  const warnings = turn.activity.filter((item) => item.kind === "warning");
  const activity = turn.activity.filter((item) => item.kind !== "warning");
  if (activity.every((item) => item.kind === "text")) {
    return { work: [], closing: turn.activity };
  }
  const end = activity.at(-1)?.kind === "text" ? activity.length - 1 : activity.length;
  return { work: activity.slice(0, end), closing: [...warnings, ...activity.slice(end)] };
}

export function repoName(repo: RunRepoSpec | undefined): string | undefined {
  if (!repo) return undefined;
  return repo.name ?? repo.cloneUrl?.replace(/\.git$/, "").split("/").filter(Boolean).at(-1);
}
