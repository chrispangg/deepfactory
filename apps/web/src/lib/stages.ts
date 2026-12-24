import type { BlueprintGraphPayload, StageRun } from "@/types/api";

export type StageState =
  | "done"
  | "skipped"
  | "todo"
  | "approval"
  | "failed"
  | "stalled"
  | "working"
  | "stopping"
  | "queued"
  | "stopped";

/** Where one task stands on one Blueprint stage, or on a group of stages. */
export interface StageStep {
  name: string;
  label: string;
  /** Labels of the groups it is in, outermost first. */
  path: string[];
  state: StageState;
  /** The task failed on its way here, such as by reaching the stage limit. */
  neverStarted?: boolean;
  /** How often work reached it. Always 0 for a group. */
  visits: number;
  /** Label of the later stage that returned the work, when that started its latest run. */
  sentBackBy?: string;
  /** Its latest run, and when that started. */
  runId?: string;
  startedAt?: string;
  /** Only groups have these. */
  children?: StageStep[];
}

/** A mark on the one-line track. */
export interface TrackMark {
  key: string;
  state: StageState;
  label: string;
  note: string;
  isCurrent: boolean;
}

export interface CurrentStage {
  name: string;
  state: StageState;
}

/** What the server calls the only step of a factory that has no Blueprint. */
const FOREMAN_ONLY = "__foreman__";

/** Longer tracks show a count, the current stage and whether more may follow. */
const MAX_MARKS = 7;

/** The state that needs someone soonest comes first, and is the one a group shows. */
const ACTIVE_STATES: StageState[] = [
  "failed",
  "stalled",
  "approval",
  "stopping",
  "working",
  "queued",
  "stopped",
];

const STATE_NOTES: Partial<Record<StageState, string>> = {
  skipped: "skipped",
  approval: "needs approval",
  failed: "failed",
  stalled: "stopped responding",
  stopping: "stopping",
  queued: "waiting to start",
  stopped: "stopped",
};

export function stageLabel(name: string, displayName?: string): string {
  if (displayName) return displayName;
  const words = name.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function getStageLabel(graph: BlueprintGraphPayload | undefined, name: string): string {
  return stageLabel(name, graph?.nodes.find((node) => node.id === name)?.displayName);
}

/** The Blueprint's stages in the order the factory lists them. Empty without a Blueprint. */
export function getStageNames(graph: BlueprintGraphPayload | undefined): string[] {
  return (graph?.nodes ?? [])
    .filter((node) => node.kind === "leaf" && node.id !== FOREMAN_ONLY)
    .map((node) => node.id);
}

export function hasApprovals(graph: BlueprintGraphPayload): boolean {
  return graph.nodes.some((node) => node.gates.length > 0);
}

export function toStageName(name: string | undefined): string | undefined {
  return name === FOREMAN_ONLY ? undefined : name;
}

function isActive(state: StageState): boolean {
  return ACTIVE_STATES.includes(state);
}

/**
 * Stages the work can still reach from `from` by going forward. A link to somewhere it had been
 * before `from`, or to a stage the factory lists earlier, is a send-back that may never happen.
 */
function getStagesAhead(
  graph: BlueprintGraphPayload,
  history: StageRun[],
  from: string,
): Set<string> {
  const position = history.findIndex((run) => run.name === from);
  const before = new Set(
    history
      .slice(0, position === -1 ? history.length : position)
      .flatMap((run) => [run.name, ...run.scopePath]),
  );
  const order = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const ahead = new Set<string>();
  const queue = [from];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const edge of graph.edges) {
      if (edge.source !== id || order.get(edge.target)! <= order.get(id)!) continue;
      if (ahead.has(edge.target) || before.has(edge.target)) continue;
      ahead.add(edge.target);
      queue.push(edge.target);
    }
  }
  return ahead;
}

interface TreeNode {
  name: string;
  scopePath: string[];
  isGroup: boolean;
}

/** The stages a task ran, for when the Blueprint no longer describes them. */
function toRanNodes(history: StageRun[], current: CurrentStage[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const { name, scopePath } of history) {
    scopePath.forEach((group, depth) => {
      if (!nodes.has(group)) {
        nodes.set(group, { name: group, scopePath: scopePath.slice(0, depth), isGroup: true });
      }
    });
    nodes.set(name, { name, scopePath, isGroup: false });
  }
  for (const { name } of current) {
    if (!nodes.has(name)) nodes.set(name, { name, scopePath: [], isGroup: false });
  }
  return [...nodes.values()];
}

function getGroupState(children: StageStep[]): StageState {
  const states = new Set(children.map((child) => child.state));
  const active = ACTIVE_STATES.find((state) => states.has(state));
  if (active) return active;
  if (states.has("todo")) return "todo";
  return states.has("done") ? "done" : "skipped";
}

/**
 * Works out every stage's state from the stages a task has run, as a tree that follows the
 * Blueprint's groups. A task keeps the Blueprint it started with, so if it ran a stage that has
 * since been renamed, moved or removed, only the stages it ran are listed.
 */
export function buildStageSteps(input: {
  graph: BlueprintGraphPayload | undefined;
  history: StageRun[];
  /** The stages the task is at. Empty once it has finished. */
  current: CurrentStage[];
  /** The task has reached its end, so stages it never ran won't run. */
  isFinished: boolean;
}): StageStep[] | undefined {
  const { graph, history, current, isFinished } = input;
  if (history.length === 0 && current.length === 0) return undefined;

  const known = new Map(graph?.nodes.map((node) => [node.id, node]));
  const isKnown =
    history.every(
      ({ name, scopePath }) => known.get(name)?.scopePath.join("/") === scopePath.join("/"),
    ) && current.every(({ name }) => known.has(name));
  const nodes: TreeNode[] =
    graph && isKnown
      ? graph.nodes
          .filter((node) => node.kind === "scope" || node.kind === "leaf")
          .map(({ id, scopePath, kind }) => ({ name: id, scopePath, isGroup: kind === "scope" }))
      : toRanNodes(history, current);

  const runByName = new Map(history.map((run) => [run.name, run]));
  const currentState = new Map(current.map(({ name, state }) => [name, state]));
  const ahead = new Set(
    graph && isKnown && !isFinished
      ? current.flatMap(({ name }) => [...getStagesAhead(graph, history, name)])
      : [],
  );
  const labelOf = (name: string) => getStageLabel(graph, name);

  const buildLevel = (depth: number, parent: string | undefined): StageStep[] =>
    nodes
      .filter(({ scopePath }) => scopePath.length === depth && scopePath.at(-1) === parent)
      .map(({ name, scopePath, isGroup }): StageStep => {
        const step = { name, label: labelOf(name), path: scopePath.map(labelOf) };
        if (isGroup) {
          const children = buildLevel(depth + 1, name);
          return {
            ...step,
            state: currentState.get(name) ?? getGroupState(children),
            visits: 0,
            children,
          };
        }
        const run = runByName.get(name);
        const state =
          currentState.get(name) ?? (ahead.has(name) ? "todo" : run ? "done" : "skipped");
        return {
          ...step,
          state,
          neverStarted: state === "failed" && run?.status !== "failed",
          visits: run?.visits ?? 0,
          sentBackBy: run?.sentBackBy && labelOf(run.sentBackBy),
          runId: run?.runId,
          startedAt: run?.startedAt,
        };
      });
  return buildLevel(0, undefined);
}

/** Every stage in the tree, without the groups. */
export function getLeafSteps(steps: StageStep[]): StageStep[] {
  return steps.flatMap((step) => (step.children ? getLeafSteps(step.children) : [step]));
}

/** The stages the task is at, the one that needs someone soonest first. */
export function getCurrentSteps(steps: StageStep[]): StageStep[] {
  return steps
    .flatMap((step) => {
      const inner = getCurrentSteps(step.children ?? []);
      if (inner.length > 0) return inner;
      return isActive(step.state) ? [step] : [];
    })
    .sort((a, b) => ACTIVE_STATES.indexOf(a.state) - ACTIVE_STATES.indexOf(b.state));
}

/** Shows an approval as under way from the moment someone answers it. */
export function withAnswerSent(steps: StageStep[]): StageStep[] {
  return steps.map((step) => ({
    ...step,
    state: step.state === "approval" ? "working" : step.state,
    children: step.children && withAnswerSent(step.children),
  }));
}

export function describeVisit(visits: number): string {
  if (visits < 2) return "";
  const suffix = { one: "st", two: "nd", few: "rd", other: "th" } as Record<string, string>;
  return `${visits}${suffix[new Intl.PluralRules("en", { type: "ordinal" }).select(visits)]} time`;
}

/** What to say after a stage's name, such as "needs approval" or "2nd time". */
export function describeStep(step: StageStep): string {
  if (step.neverStarted) return "didn't start";
  return [isActive(step.state) ? describeVisit(step.visits) : "", STATE_NOTES[step.state] ?? ""]
    .filter(Boolean)
    .join(", ");
}

/** Where a stage is inside the top-level group, which the track beside it already names. */
export function describePlace(step: StageStep): string {
  return [...step.path.slice(1), step.label].join(" › ");
}

/** The top level on one line. */
export function getTrackMarks(steps: StageStep[]): TrackMark[] {
  const toMark = (step: StageStep): TrackMark => ({
    key: step.name,
    state: step.state,
    label: step.label,
    // Inside a group, the stage says this itself.
    note: step.children && isActive(step.state) ? "" : describeStep(step),
    isCurrent: isActive(step.state),
  });
  if (steps.length <= MAX_MARKS) return steps.map(toMark);

  const finished = steps.filter((step) => step.state === "done").length;
  const current = steps.filter((step) => isActive(step.state));
  const hasEnded = current.some(({ state }) => state === "failed" || state === "stopped");
  const hasMore = !hasEnded && steps.some((step) => step.state === "todo");
  const summary = { note: "", isCurrent: false };
  return [
    ...(finished > 0
      ? [{ ...summary, key: "finished", state: "done" as const, label: `${finished} finished` }]
      : []),
    ...current.map(toMark),
    ...(hasMore
      ? [{ ...summary, key: "more", state: "todo" as const, label: "More may follow" }]
      : []),
  ];
}

/** The whole track in words, for screen readers. */
export function describeMarks(marks: TrackMark[]): string {
  const words: Partial<Record<StageState, string>> = {
    done: "done",
    todo: "still to come",
    working: "working",
  };
  return marks
    .map(({ key, state, label, note }) =>
      key === "finished" || key === "more"
        ? label
        : [label, words[state], note].filter(Boolean).join(" "),
    )
    .join(", ");
}
