import type {
  BlueprintGraphEdge,
  BlueprintGraphNode,
  BlueprintGraphPayload,
  RunRecord,
  StageRun,
} from "../types/api";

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
  /** Only for the step that combines the work of stages that ran at the same time: their names. */
  merges?: string[];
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

const MERGE_PREFIX = "merge:";

export function isMergeStage(name: string | undefined): boolean {
  return name?.startsWith(MERGE_PREFIX) ?? false;
}

/** What the server calls the step that merges these stages, so keep it the same as `getMergeName` there. */
export function getMergeName(stages: string[]): string {
  return `${MERGE_PREFIX}${stages.join("+")}`;
}

/** Gives each run that merged other stages' work the name of that step, because the server saves none. */
export function withMergeNames(runs: RunRecord[]): RunRecord[] {
  const runById = new Map(runs.map((run) => [run.id, run]));
  return runs.map((run) => {
    const ids = run.inputs?.mergedRunIds;
    if (run.stageName || !Array.isArray(ids)) return run;
    const stages = ids.flatMap((id) => {
      const merged = runById.get(String(id));
      // A group's last run belongs to a stage inside it.
      return merged?.scopePath[run.scopePath.length] ?? merged?.stageName ?? [];
    });
    return stages.length > 0 ? { ...run, stageName: getMergeName(stages) } : run;
  });
}

export function stageLabel(name: string, displayName?: string): string {
  if (displayName) return displayName;
  if (isMergeStage(name)) return "Merge";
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

/** For each stage that runs at the same time as others, all of them. */
export function getParallelSets(graph: BlueprintGraphPayload): Map<string, string[]> {
  return new Map(
    graph.nodes.flatMap(({ merges = [] }) => merges.map((name) => [name, merges] as const)),
  );
}

/** Whether other stages can run at the same time as this one. */
export function isParallelStage(graph: BlueprintGraphPayload | undefined, name: string): boolean {
  const node = graph?.nodes.find(({ id }) => id === name);
  if (!graph || !node) return false;
  const sets = getParallelSets(graph);
  return [...node.scopePath, name].some((part) => sets.has(part));
}

/**
 * Links that return the work to a stage it must already have been through. Where two stages lead
 * to each other, the one the factory lists first counts as the earlier one.
 */
export function getSendBacks(graph: BlueprintGraphPayload): Set<string> {
  const order = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const links = new Map<string, BlueprintGraphEdge[]>();
  for (const edge of graph.edges) {
    if (order.has(edge.target)) links.set(edge.source, [...(links.get(edge.source) ?? []), edge]);
  }
  const sendBacks = new Set<string>();
  const finished = new Set<string>();
  const open = new Set<string>();
  const parallelSets = getParallelSets(graph);
  const visit = (id: string) => {
    // Work that goes back to one of the parallel stages goes back to all of them.
    const together = parallelSets.get(id) ?? [id];
    for (const name of together) open.add(name);
    const next = (links.get(id) ?? []).sort(
      (a, b) => order.get(a.target)! - order.get(b.target)!,
    );
    for (const edge of next) {
      if (open.has(edge.target)) sendBacks.add(edge.id);
      else if (!finished.has(edge.target)) visit(edge.target);
    }
    for (const name of together) open.delete(name);
    finished.add(id);
  };
  for (const { id } of graph.nodes) if (!finished.has(id)) visit(id);
  return sendBacks;
}

/**
 * Stages the work can still reach from `from` by going forward. A send-back, or a link to
 * somewhere it had been before `from`, may never be followed.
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
  const sendBacks = getSendBacks(graph);
  const ahead = new Set<string>();
  const queue = [from];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const edge of graph.edges) {
      if (edge.source !== id || sendBacks.has(edge.id)) continue;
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
  merges?: string[];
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

/** Whether the Blueprint still has every stage a task has been to, in the same groups. */
export function fitsBlueprint(graph: BlueprintGraphPayload, history: StageRun[]): boolean {
  const scopes = new Map(graph.nodes.map((node) => [node.id, node.scopePath.join("/")]));
  return history.every(({ name, scopePath }) => scopes.get(name) === scopePath.join("/"));
}

/** Whether it's something the work goes through, and not where it starts or ends. */
export function isStageNode({ kind }: BlueprintGraphNode): boolean {
  return kind !== "start" && kind !== "end";
}

/** The Blueprint's stages before any work has started. */
export function getBlueprintSteps(graph: BlueprintGraphPayload): StageStep[] {
  const buildLevel = (parent: string | undefined): StageStep[] =>
    graph.nodes
      .filter((node) => isStageNode(node) && node.scopePath.at(-1) === parent)
      .map(({ id, label, displayName, scopePath, kind, merges }) => ({
        name: id,
        label: stageLabel(label, displayName),
        path: scopePath.map((name) => getStageLabel(graph, name)),
        state: "todo",
        visits: 0,
        children: kind === "scope" ? buildLevel(id) : undefined,
        merges,
      }));
  return buildLevel(undefined);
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

  const known = new Set(graph?.nodes.map((node) => node.id));
  const isKnown =
    graph !== undefined &&
    fitsBlueprint(graph, history) &&
    current.every(({ name }) => known.has(name));
  const nodes: TreeNode[] =
    isKnown
      ? graph.nodes
          .filter(isStageNode)
          .map(({ id, scopePath, kind, merges }) => ({
            name: id,
            scopePath,
            isGroup: kind === "scope",
            merges,
          }))
      : toRanNodes(history, current);

  const runByName = new Map(history.map((run) => [run.name, run]));
  const currentState = new Map(current.map(({ name, state }) => [name, state]));
  const ahead = new Set(
    isKnown && !isFinished
      ? current.flatMap(({ name }) => [...getStagesAhead(graph, history, name)])
      : [],
  );
  const labelOf = (name: string) => getStageLabel(graph, name);

  const buildLevel = (depth: number, parent: string | undefined): StageStep[] =>
    nodes
      .filter(({ scopePath }) => scopePath.length === depth && scopePath.at(-1) === parent)
      .map(({ name, scopePath, isGroup, merges }): StageStep => {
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
          merges,
        };
      });
  return buildLevel(0, undefined);
}

/** Every stage and group in the tree. */
export function getAllSteps(steps: StageStep[]): StageStep[] {
  return steps.flatMap((step) => [step, ...getAllSteps(step.children ?? [])]);
}

/** Every stage the Blueprint declares, without the groups and merges. */
export function getLeafSteps(steps: StageStep[]): StageStep[] {
  return steps.flatMap((step) =>
    step.children ? getLeafSteps(step.children) : isMergeStage(step.name) ? [] : [step],
  );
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

/** How many stages need approval, work and so on, when there are too many to name. */
export function countCurrent(current: StageStep[]): Array<{ state: StageState; count: number; text: string }> {
  return ACTIVE_STATES.flatMap((state) => {
    const count = current.filter((step) => step.state === state).length;
    if (count === 0) return [];
    const note = state === "approval" && count > 1 ? "need approval" : (STATE_NOTES[state] ?? state);
    return [{ state, count, text: `${count} ${count === 1 ? "stage" : "stages"} ${note}` }];
  });
}

/** What to say after a group's name, when the group itself is waiting and not a stage inside it. */
export function describeGroupState(step: StageStep): string {
  return step.children && isActive(step.state) && getCurrentSteps(step.children).length === 0
    ? describeStep(step)
    : "";
}

/** Shows the approvals of these stages as under way from the moment someone answers them. */
export function withAnswerSent(steps: StageStep[], answered: string[]): StageStep[] {
  if (answered.length === 0) return steps;
  return steps.map((step) => {
    if (answered.includes(step.name) && step.state === "approval") return { ...step, state: "working" };
    if (!step.children) return step;
    const children = withAnswerSent(step.children, answered);
    // A group that waits itself doesn't follow its stages.
    return { ...step, children, state: describeGroupState(step) ? step.state : getGroupState(children) };
  });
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

/**
 * Where a stage is inside the top-level group, which the track beside it already names. Stages in
 * different top-level groups need those too, so pass every one that is shown with it.
 */
export function describePlace(step: StageStep, shownWith: StageStep[] = []): string {
  const isInSameGroup = shownWith.every(({ path }) => path[0] === step.path[0]);
  return [...step.path.slice(isInSameGroup ? 1 : 0), step.label].join(" › ");
}

/** The top level on one line. */
export function getTrackMarks(allSteps: StageStep[]): TrackMark[] {
  // A merge only matters while it's where the work is.
  const steps = allSteps.filter((step) => !isMergeStage(step.name) || isActive(step.state));
  const toMark = (step: StageStep): TrackMark => ({
    key: step.name,
    state: step.state,
    label: step.label,
    // Inside a group, the stage says this itself.
    note: getCurrentSteps(step.children ?? []).length > 0 ? "" : describeStep(step),
    isCurrent: isActive(step.state),
  });
  if (steps.length <= MAX_MARKS) return steps.map(toMark);

  const finished = steps.filter((step) => step.state === "done").length;
  const current = steps.filter((step) => isActive(step.state));
  const hasEnded =
    current.length > 0 && current.every(({ state }) => state === "failed" || state === "stopped");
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
