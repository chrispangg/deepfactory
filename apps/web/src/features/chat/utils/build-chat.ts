import { describeOwnAgent, summarizeAgents } from "../../../lib/agents";
import {
  buildRunRequest,
  buildTaskDetailRequest,
  type RequestItem,
  summarizeSubAgents,
} from "../../../lib/requests";
import { getStageLabel } from "../../../lib/stages";
import type {
  BlueprintGraphPayload,
  EventRecord,
  GateRecord,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
} from "../../../types/api";
import { type ChatSource, eventKey } from "./chat-source";
import type { ToolStep } from "./describe-steps";

export type Activity =
  | { kind: "text"; id: string; text: string; at: string }
  | { kind: "error"; id: string; text: string; at: string }
  /** A problem the agent worked on through, such as a sandbox smaller than its runner asked for. */
  | { kind: "warning"; id: string; text: string; at: string }
  | { kind: "tools"; id: string; steps: ToolStep[]; at: string };

export type TurnLead =
  | { kind: "message"; text: string; author?: string; unsent?: boolean }
  | { kind: "answer"; gateId: string; question: string; answer: string; note?: string; by?: string };

export interface TurnStage {
  runId: string;
  /** Its groups and its own name, such as "Build › Backend › Database migration". */
  label: string;
  visit: number;
  /** What sets its agent or model apart from the other stages'. */
  agent?: string;
}

/** What someone said, and everything the agent did about it. */
export interface Turn {
  id: string;
  lead?: TurnLead;
  /** The Blueprint stage that starts here. */
  stage?: TurnStage;
  activity: Activity[];
  /** A tool call that has no result yet, while the agent is still working. */
  running?: ToolStep;
  startedAt: string;
  endedAt: string;
}

export interface Chat {
  /** Task ID, or run ID for a run on its own. */
  id: string;
  taskId?: string;
  request: RequestItem;
  prompt: string;
  /** Oldest first. A run on its own has one. */
  runs: RunRecord[];
  /** The run to stop, interrupt or message. */
  activeRun?: RunRecord;
  /** Stopping ends the whole task, also while no agent works. */
  canStopTask: boolean;
  /** The approval that has been open the longest. */
  gate?: GateRecord;
  /** Every approval that was ever asked for, oldest first. Several can be open at once. */
  gates: GateRecord[];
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

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function toEntries(records: EventRecord[], gates: GateRecord[]): Entry[] {
  const entries: Entry[] = [];
  const spoke = new Set<string>();

  records.forEach((record) => {
    const { event, runId, ts: at } = record;
    const id = eventKey(record);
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

function toMessageEntry(message: RunMessageRecord): Entry {
  return {
    // The agent reads a message when its turn starts, which can be long after it was sent.
    at: message.startedAt ?? message.createdAt,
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

function toTurns(
  entries: Entry[],
  isWorking: boolean,
  stageByRun: ReadonlyMap<string, TurnStage>,
): Turn[] {
  let stageRunId: string | undefined;
  const turns: Turn[] = [];
  const steps = new Map<string, ToolStep>();
  let shownWarnings = new Set<string>();

  const byTime = entries
    .map((entry, index) => ({ entry, index, ms: Date.parse(entry.at) }))
    // Event numbers can repeat across a task's steps, so only the time orders them.
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map(({ entry }) => entry);

  for (const entry of byTime) {
    if ("lead" in entry) {
      shownWarnings = new Set();
      turns.push({
        id: entry.id,
        lead: entry.lead,
        activity: [],
        startedAt: entry.at,
        endedAt: entry.at,
      });
      continue;
    }
    let turn = turns.at(-1);
    if (!turn) {
      turn = { id: "start", activity: [], startedAt: entry.at, endedAt: entry.at };
      turns.push(turn);
    }
    const stage = entry.runId ? stageByRun.get(entry.runId) : undefined;
    if (stage && entry.runId !== stageRunId) {
      stageRunId = entry.runId;
      if (turn.activity.length > 0) {
        turn = { id: `${entry.runId}:${entry.at}`, activity: [], startedAt: entry.at, endedAt: entry.at };
        turns.push(turn);
      }
      turn.stage = stage;
      turn.startedAt = entry.at;
    }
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

  const current = turns.at(-1);
  const group = current?.activity.at(-1);
  const lastStep = group?.kind === "tools" ? group.steps.at(-1) : undefined;
  if (isWorking && current && group?.kind === "tools" && lastStep?.output === undefined) {
    current.running = group.steps.pop();
    if (group.steps.length === 0) current.activity.pop();
  }
  return turns;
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
export function buildChat(source: ChatSource, serverGraph?: BlueprintGraphPayload): Chat {
  const isTask = source.kind === "task";
  const graph = (isTask ? source.detail.blueprintGraph : undefined) ?? serverGraph;
  const runs = isTask ? source.detail.runs : [source.detail.run];
  const gates = isTask ? source.detail.gates : [];
  const gate = gates.find((g) => g.status === "open");
  const newestFirst = [...runs].reverse();
  const getSubAgents = (run: RunRecord) =>
    summarizeSubAgents((isTask ? source.steps.get(run.id) : source.detail)?.children ?? []);
  const request = isTask
    ? buildTaskDetailRequest(source.detail, { graph, getSubAgents, loadedAt: source.loadedAt })
    : buildRunRequest(source.detail.run, { getSubAgents, loadedAt: source.loadedAt });

  // A task writes the first message of each step itself, so only later ones came from a person.
  const messages = isTask
    ? runs.flatMap((r) => (source.steps.get(r.id)?.messages ?? []).slice(1))
    : source.detail.messages;
  const firstMessage = isTask ? undefined : messages[0];
  const queued = messages.filter((m) => m.status === "queued" && m !== firstMessage);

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
    ...toEntries(isTask ? source.detail.events : source.events, gates).filter(
      // The failure card already says this.
      (e) =>
        !("activity" in e && e.activity.kind === "error" && e.activity.text === request.errorMessage),
    ),
  ];

  const activeRun = newestFirst.find(
    (r) => r.status === "running" || r.status === "queued" || r.status === "cancelling",
  );
  const prRun = request.pr
    ? newestFirst.find((r) => r.gitOutcome?.prUrl === request.pr?.url)
    : undefined;

  return {
    id: request.id,
    taskId: isTask ? source.detail.task.id : undefined,
    request,
    prompt: isTask
      ? source.detail.task.prompt
      : text(source.detail.run.inputs?.prompt) || text(source.detail.messages[0]?.content),
    runs,
    activeRun,
    // The server refuses while the pull request is being opened. In an ended task, a follow-up can
    // still have a run at work, which stops on its own.
    canStopTask:
      isTask &&
      ["queued", "running", "waiting_on_gate"].includes(source.detail.task.status) &&
      !request.isOpeningPr,
    gate,
    gates,
    turns: toTurns(entries, request.state === "working", toTurnStages(runs, graph)),
    queued,
    repoSpec: newestFirst.find((r) => r.repoSpec)?.repoSpec,
    usesRepoFactory: runs.some((r) => r.factorySource),
    changesRun: findChangesRun(runs),
    prRun,
    parentRunId: isTask ? undefined : source.detail.run.parentRunId,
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
