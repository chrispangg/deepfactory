import { describe, expect, test } from "bun:test";
import {
  buildStageSteps,
  countCurrent,
  describeGroupState,
  describeMarks,
  describePlace,
  describeStep,
  getCurrentSteps,
  getLeafSteps,
  getStageNames,
  getTrackMarks,
  type StageState,
  withAnswerSent,
  withMergeNames,
} from "../src/lib/stages";
import { SAMPLE_FACTORY } from "../src/lib/sample-data";
import type { BlueprintGraphPayload, RunRecord, StageRun } from "../src/types/api";
import { MERGE, PARALLEL_GRAPH, scopeOf as parallelScopeOf } from "./parallel-fixtures";

/** Triage can go to spec, implement or handoff. Spec can repeat. */
const graph = SAMPLE_FACTORY.blueprintGraph;

function makeGraph(
  nodes: Record<string, string[]>,
  edges: Array<[source: string, target: string]>,
  displayNames: Record<string, string> = {},
): BlueprintGraphPayload {
  const groups = new Set(Object.values(nodes).flat());
  return {
    rootWorker: "foreman",
    nodes: Object.entries(nodes).map(([id, scopePath]) => ({
      id,
      label: id,
      displayName: displayNames[id],
      kind: groups.has(id) ? "scope" : "leaf",
      scopePath,
      gates: [],
    })),
    edges: edges.map(([source, target]) => ({
      id: `${source}-${target}`,
      source,
      target,
      conditional: false,
    })),
  };
}

/** plan, then build (backend: api, tests; then review), then release. Review can send back to api. */
const nested = makeGraph(
  {
    plan: [],
    build: [],
    backend: ["build"],
    api: ["build", "backend"],
    tests: ["build", "backend"],
    review: ["build"],
    release: [],
  },
  [
    ["plan", "build"],
    ["build", "backend"],
    ["backend", "api"],
    ["api", "tests"],
    ["tests", "review"],
    ["backend", "review"],
    ["review", "backend"],
    ["review", "release"],
    ["build", "release"],
    ["release", "__end__"],
  ],
  { api: "Payments API" },
);

const scopeOf = (blueprint: BlueprintGraphPayload, name: string) =>
  blueprint.nodes.find((node) => node.id === name)?.scopePath ?? [];

function track(
  ran: Array<string | Partial<StageRun>>,
  current?: [string, StageState],
  blueprint: BlueprintGraphPayload = graph,
) {
  const history = ran.map((stage, index): StageRun => {
    const patch = typeof stage === "string" ? { name: stage } : stage;
    return {
      name: "",
      scopePath: scopeOf(blueprint, patch.name ?? ""),
      visits: 1,
      runId: `r${index}`,
      status: "succeeded",
      startedAt: new Date(Date.UTC(2026, 11, 22, 10, index)).toISOString(),
      ...patch,
    };
  });
  return buildStageSteps({
    graph: blueprint,
    history,
    current: current ? [{ name: current[0], state: current[1] }] : [],
    isFinished: !current,
  });
}
const states = (...args: Parameters<typeof track>) =>
  Object.fromEntries(getLeafSteps(track(...args)!).map((step) => [step.name, step.state]));

describe("buildStageSteps", () => {
  test("marks what is done, current and still to come", () => {
    expect(states(["triage", "spec"], ["spec", "approval"])).toEqual({
      triage: "done",
      spec: "approval",
      implement: "todo",
      handoff: "todo",
    });
  });

  test("marks stages the work went past as skipped", () => {
    expect(states(["triage", "implement"], ["implement", "working"])).toMatchObject({
      spec: "skipped",
      handoff: "todo",
    });
    expect(states(["triage", "handoff"])).toEqual({
      triage: "done",
      spec: "skipped",
      implement: "skipped",
      handoff: "done",
    });
  });

  test("sent back to an earlier stage, the later ones are still to come", () => {
    const loop = makeGraph({ triage: [], spec: [], code: [], check: [] }, [
      ["triage", "spec"],
      ["triage", "code"],
      ["spec", "code"],
      ["code", "check"],
      ["check", "spec"],
    ]);
    expect(states(["triage", "spec", "code", "check"], ["spec", "working"], loop)).toEqual({
      triage: "done",
      spec: "working",
      code: "todo",
      check: "todo",
    });
    // Only a send-back could reach spec now, and nobody expects one.
    expect(states(["triage", "code"], ["code", "working"], loop)).toMatchObject({
      spec: "skipped",
      check: "todo",
    });
  });

  test("puts stages in their groups, and a group shows its most urgent stage", () => {
    const steps = track(["plan", "api", "tests"], ["tests", "failed"], nested)!;
    expect(steps.map(({ name, state }) => [name, state])).toEqual([
      ["plan", "done"],
      ["build", "failed"],
      ["release", "todo"],
    ]);
    const [current] = getCurrentSteps(steps);
    expect(current).toMatchObject({ name: "tests", path: ["Build", "Backend"] });
    expect(describePlace(current!)).toBe("Backend › Tests");
    expect(states(["plan", "api", "tests"], ["tests", "working"], nested).review).toBe("todo");
  });

  test("a finished group is done, and one the work went round is skipped", () => {
    const done = track(["plan", "api", "tests", "review", "release"], undefined, nested)!;
    expect(done.map((step) => step.state)).toEqual(["done", "done", "done"]);
    const skipped = track(["plan", "release"], undefined, nested)!;
    expect(skipped.map((step) => step.state)).toEqual(["done", "skipped", "done"]);
  });

  test("says how often a stage was reached and who sent it back", () => {
    const api = { name: "api", visits: 3, sentBackBy: "review" };
    const steps = track(["plan", api, "tests", "review"], ["api", "working"], nested)!;
    const current = getCurrentSteps(steps)[0]!;
    expect(current).toMatchObject({ label: "Payments API", sentBackBy: "Review", runId: "r1" });
    expect(describeStep(current)).toBe("3rd time");
    expect(states(["plan", api, "tests", "review"], ["api", "working"], nested)).toMatchObject({
      tests: "todo",
      review: "todo",
    });
  });

  test("lists only the stages it ran, in their groups, when the Blueprint has changed since", () => {
    const old = { name: "lint", scopePath: ["checks"] };
    const steps = track(["triage", old, "handoff"])!;
    expect(steps.map((step) => [step.name, step.children?.map(({ name }) => name)])).toEqual([
      ["triage", undefined],
      ["checks", ["lint"]],
      ["handoff", undefined],
    ]);
    // A stage that moved to another group isn't the one it ran.
    const moved = track([{ name: "review", scopePath: [] }], ["review", "working"], nested)!;
    expect(moved.map((step) => step.name)).toEqual(["review"]);
  });

  test("takes several current stages", () => {
    const steps = buildStageSteps({
      graph: nested,
      history: [],
      current: [
        { name: "api", state: "working" },
        { name: "review", state: "approval" },
      ],
      isFinished: false,
    })!;
    expect(steps[1]!.state).toBe("approval");
    expect(getCurrentSteps(steps).map((step) => step.name)).toEqual(["review", "api"]);
  });

  test("a stage that never got to start says so", () => {
    const steps = track(["triage"], ["spec", "failed"])!;
    expect(describeStep(getCurrentSteps(steps)[0]!)).toBe("didn't start");
  });

  test("has nothing to show before the first stage or without a Blueprint", () => {
    expect(track([])).toBeUndefined();
    const foreman = {
      ...graph,
      nodes: [{ ...graph.nodes[0]!, id: "__foreman__", kind: "leaf" }],
    } as BlueprintGraphPayload;
    expect(getStageNames(foreman)).toEqual([]);
  });
});

describe("the track", () => {
  const names = Array.from({ length: 12 }, (_, index) => `step-${index + 1}`);
  const long = makeGraph(
    Object.fromEntries(names.map((name) => [name, []])),
    names.slice(1).map((name, index) => [names[index]!, name]),
  );
  const labels = (...args: Parameters<typeof track>) =>
    getTrackMarks(track(...args)!).map((mark) => mark.label);

  test("shows every top-level stage while there are few", () => {
    expect(labels(["triage"], ["spec", "queued"])).toEqual([
      "Triage",
      "Spec",
      "Implement",
      "Handoff",
    ]);
    expect(describeMarks(getTrackMarks(track(["triage"], ["spec", "queued"])!))).toBe(
      "Triage done, Spec waiting to start, Implement still to come, Handoff still to come",
    );
  });

  test("counts what is finished when there are many, without guessing how many are left", () => {
    expect(labels(names.slice(0, 9), ["step-9", "working"], long)).toEqual([
      "8 finished",
      "Step 9",
      "More may follow",
    ]);
    expect(labels(names.slice(0, 9), ["step-9", "failed"], long)).toEqual(["8 finished", "Step 9"]);
    expect(labels(names, undefined, long)).toEqual(["12 finished"]);
  });
});

test("a group that waits for its own approval says so, and its stages stay done", () => {
  const steps = track(["plan", "api", "tests", "review"], ["build", "approval"], nested)!;
  expect(getCurrentSteps(steps).map((step) => step.name)).toEqual(["build"]);
  expect(getLeafSteps(steps).map((step) => step.state)).toEqual(["done", "done", "done", "done", "todo"]);
  expect(describeGroupState(steps[1]!)).toBe("needs approval");
  expect(describeMarks(getTrackMarks(steps))).toBe(
    "Plan done, Build needs approval, Release still to come",
  );

  const inside = track(["plan", "api"], ["api", "approval"], nested)!;
  expect(describeGroupState(inside[1]!)).toBe("");
  expect(describeMarks(getTrackMarks(inside))).toBe("Plan done, Build, Release still to come");
});

test("an answered approval shows as working straight away", () => {
  const steps = withAnswerSent(track(["plan", "api"], ["api", "approval"], nested)!, ["api"]);
  expect(steps[1]!.state).toBe("working");
  expect(getCurrentSteps(steps).map((step) => step.state)).toEqual(["working"]);
});

describe("stages that run at the same time", () => {
  const build = (names: string[], current: Array<[name: string, state: StageState]>) =>
    buildStageSteps({
      graph: PARALLEL_GRAPH,
      history: names.map((name) => ({
        name,
        scopePath: parallelScopeOf(name),
        visits: 1,
        runId: `run-${name}`,
        status: "succeeded",
        startedAt: "2026-12-22T10:00:00.000Z",
      })),
      current: current.map(([name, state]) => ({ name, state })),
      isFinished: false,
    })!;
  const states = (steps: ReturnType<typeof build>) =>
    Object.fromEntries(getLeafSteps(steps).map((step) => [step.name, step.state]));
  const split = build(
    ["plan", "migration", "page", "check", "emails"],
    [["migration", "approval"], ["check", "approval"], ["emails", "working"]],
  );

  test("are all current, the ones that need someone first", () => {
    expect(getCurrentSteps(split).map(({ name }) => name)).toEqual(["migration", "check", "emails"]);
    expect(states(split)).toMatchObject({ plan: "done", api: "todo", page: "done", integrate: "todo", ship: "todo" });
    expect(countCurrent(getCurrentSteps(split)).map(({ text }) => text)).toEqual([
      "2 stages need approval",
      "1 stage working",
    ]);
    expect(describeMarks(getTrackMarks(split))).toBe("Plan done, Build, Ship still to come");
  });

  test("keep other approvals open when one is answered", () => {
    const after = withAnswerSent(split, ["migration"]);
    expect(getCurrentSteps(after).map(({ name, state }) => [name, state])).toEqual([
      ["check", "approval"],
      ["migration", "working"],
      ["emails", "working"],
    ]);
    expect(after[1]!.state).toBe("approval");
  });

  test("are merged in a step that isn't counted as a stage", () => {
    const merging = build(["plan", "api", "check", "emails", MERGE], [[MERGE, "working"]]);
    expect(getCurrentSteps(merging)).toMatchObject([{ label: "Merge", path: ["Build"] }]);
    expect(getLeafSteps(merging).map(({ name }) => name)).not.toContain(MERGE);
    expect(getStageNames(PARALLEL_GRAPH)).not.toContain(MERGE);
  });

  test("give the merge run the name of its step, in the order they are merged", () => {
    const run = (id: string, stageName?: string, inputs?: Record<string, unknown>) =>
      ({ id, stageName, scopePath: stageName ? parallelScopeOf(stageName) : ["build"], inputs }) as RunRecord;
    const runs = [
      run("r1", "emails"),
      run("r2", "api"),
      run("r3", "check"),
      run("r4", undefined, { mergedRunIds: ["r2", "r3", "r1"] }),
      run("r5", undefined, { mergedRunIds: ["gone"] }),
    ];
    expect(withMergeNames(runs).map(({ stageName }) => stageName)).toEqual(["emails", "api", "check", MERGE, undefined]);
  });
});
