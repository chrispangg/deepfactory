import { describe, expect, test } from "bun:test";
import {
  baselineFrom,
  isOpened,
  NOTHING_OPENED,
  parseOpenedRequests,
  withOpened,
} from "../src/features/requests/utils/opened-requests";
import {
  buildRequests,
  describeSubAgents,
  formatAge,
  groupRequests,
  matchesSearch,
  RUN_LIST_LIMIT,
} from "../src/lib/requests";
import {
  buildBlueprintPayload,
  buildStartPayload,
  countChangedOptions,
  DEFAULT_RUN_OPTIONS,
  isBlocked,
  OTHER_REPO,
  parseRunOptions,
} from "../src/features/requests/utils/run-options";
import { SAMPLE_FACTORY } from "../src/lib/sample-data";
import { MERGE, PARALLEL_GRAPH, scopeOf } from "./parallel-fixtures";
import type { GateRecord, RepoFactoryCheck, RunRecord, BlueprintRunListItem } from "../src/types/api";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();

function run(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    scopePath: [],
    title: `Run ${id}`,
    workerName: "implementer",
    harnessType: "mock",
    status: "succeeded",
    startedAt: at(0),
    finishedAt: at(5),
    ...patch,
  };
}

function task(
  id: string,
  status: BlueprintRunListItem["task"]["status"],
  patch: Partial<BlueprintRunListItem> = {},
): BlueprintRunListItem {
  return {
    task: {
      id,
      snapshotId: "s1",
      triggerSource: "web",
      prompt: `Task ${id}\nMore detail`,
      status,
      scopeStack: patch.activeStage
        ? [{ scopePath: [], currentStage: patch.activeStage, scopeWorker: "implementer" }]
        : [],
      createdAt: at(0),
      updatedAt: at(10),
    },
    runsCount: 1,
    scores: [],
    ...patch,
  };
}

const gate: GateRecord = {
  id: "g1",
  blueprintRunId: "t1",
  runId: "r2",
  stageName: "spec",
  gateName: "schema_signoff",
  prompt: "Is this safe?",
  expectedOutputs: "",
  status: "open",
  createdAt: at(8),
};
const pr = { filesChanged: 2, prUrl: "https://github.com/a/b/pull/7", prNumber: 7 } as RunRecord["gitOutcome"];

const build = (runs: RunRecord[], tasks: BlueprintRunListItem[] = []) =>
  buildRequests({ runs, tasks, openGates: [] });
const only = (runs: RunRecord[], tasks: BlueprintRunListItem[] = []) => {
  const requests = build(runs, tasks);
  expect(requests).toHaveLength(1);
  return requests[0]!;
};

describe("buildRequests", () => {
  test("folds a task's runs into one row titled by its prompt", () => {
    const request = only(
      [
        run("r1", { blueprintRunId: "t1", stageName: "triage", title: "[triage] Task" }),
        run("r2", { blueprintRunId: "t1", stageName: "spec", status: "running", createdAt: at(6) }),
      ],
      [task("t1", "running")],
    );
    expect(request).toMatchObject({
      id: "t1",
      title: "Task t1",
      state: "working",
      currentStages: [{ name: "spec", state: "working" }],
      runIds: ["r2", "r1"],
    });
  });

  test("hides benchmark and sub-agent runs", () => {
    expect(
      build([
        run("r1", { triggerSource: "benchmark:suite:config" }),
        run("r2", { parentRunId: "r0", triggerSource: "parent:r0" }),
      ]),
    ).toEqual([]);
  });

  test("opens the run that is waiting for approval", () => {
    const runs = [run("r2", { blueprintRunId: "t1" }), run("r3", { blueprintRunId: "t1", createdAt: at(9) })];
    const request = only(runs, [task("t1", "waiting_on_gate", { openGate: gate })]);
    expect(request).toMatchObject({ state: "approval", since: at(8) });
  });

  test("keeps an approval whose task is no longer in the loaded list", () => {
    const [request] = buildRequests({
      runs: [],
      tasks: [],
      openGates: [{ gate, taskPrompt: "Old task" } as never],
    });
    expect(request).toMatchObject({ id: "t1", title: "Old task", state: "approval" });
  });

  test("tells a stopped task from a failed one", () => {
    expect(only([run("r1", { blueprintRunId: "t1", status: "cancelled" })], [task("t1", "failed")]).state).toBe(
      "stopped",
    );
    expect(
      only(
        [run("r1", { blueprintRunId: "t1", status: "failed", errorMessage: "Boom" })],
        [task("t1", "failed")],
      ),
    ).toMatchObject({ state: "failed", errorMessage: "Boom" });
  });

  test("shows a finished task as working while a follow-up runs", () => {
    const runs = [run("r1", { blueprintRunId: "t1", status: "running" })];
    expect(only(runs, [task("t1", "completed")]).state).toBe("working");
  });

  test.each([
    [{ status: "queued" }, "queued"],
    [{ status: "cancelling" }, "stopping"],
    [{ status: "cancelled" }, "stopped"],
    [{ status: "failed" }, "failed"],
    [{ gitOutcome: pr }, "pr"],
    [{}, "done"],
  ] as [Partial<RunRecord>, string][])("standalone run %j is %s", (patch, state) => {
    expect(only([run("r1", patch)]).state as string).toBe(state);
  });

  test("ignores a pull request link that isn't http", () => {
    const gitOutcome = { ...pr, prUrl: "javascript:alert(1)" } as RunRecord["gitOutcome"];
    expect(only([run("r1", { gitOutcome })])).toMatchObject({ state: "done", pr: undefined });
  });
});

describe("Blueprint stages", () => {
  const stage = (name: string, status: RunRecord["status"] = "succeeded") => ({
    name,
    scopePath: [],
    visits: 1,
    runId: `run-${name}`,
    status,
    startedAt: at(1),
  });
  const list = (tasks: BlueprintRunListItem[], runs: RunRecord[] = []) =>
    buildRequests({ runs, tasks, openGates: [], graph: SAMPLE_FACTORY.blueprintGraph })[0]!;
  const states = (request: ReturnType<typeof list>) => request.stages?.map((step) => step.state);

  test("come from the repo's own Blueprint if the task brought one", () => {
    const own = {
      ...SAMPLE_FACTORY.blueprintGraph,
      nodes: SAMPLE_FACTORY.blueprintGraph.nodes
        .filter((node) => node.id === "triage")
        .map((node) => ({ ...node, id: "plan", label: "plan" })),
      edges: [],
    };
    const [fromRepo, fromServer] = ["repo-version", "s1"].map((snapshotId) => {
      const item = task("t1", "running", {
        stages: [],
        activeStage: snapshotId === "s1" ? "triage" : "plan",
      });
      return buildRequests({
        runs: [],
        tasks: [{ ...item, task: { ...item.task, snapshotId } }],
        openGates: [],
        graph: SAMPLE_FACTORY.blueprintGraph,
        blueprints: { "repo-version": own },
      })[0]!.stages?.map((step) => step.name);
    });
    expect(fromRepo).toEqual(["plan"]);
    expect(fromServer).toContain("triage");
  });

  test("come from the task's history, even when its runs are too old to be loaded", () => {
    const stages = [stage("triage"), stage("spec", "failed")];
    const failed = list([task("t1", "failed", { stages, activeStage: "spec" })]);
    expect(failed).toMatchObject({
      state: "failed",
      currentStages: [{ name: "spec" }],
    });
    expect(states(failed)).toEqual(["done", "failed", "todo", "todo"]);

    const stopped = [stage("triage"), stage("spec", "cancelled")];
    expect(list([task("t1", "failed", { stages: stopped, activeStage: "spec" })]).state).toBe(
      "stopped",
    );
  });

  test("don't show a finished task as being anywhere", () => {
    const stages = [stage("triage"), stage("handoff")];
    const done = list([task("t1", "completed", { stages })]);
    expect(done.currentStages).toEqual([]);
    expect(states(done)).toEqual(["done", "skipped", "skipped", "done"]);
  });

  test("are left out when the server didn't send a history", () => {
    const runs = [run("r1", { blueprintRunId: "t1", stageName: "implement", status: "running" })];
    expect(list([task("t1", "running")], runs)).toMatchObject({
      currentStages: [{ label: "Implement", state: "working" }],
      stages: undefined,
    });
  });

  test("keep the reason the task gives for failing, and where it stopped", () => {
    const failed = task("t1", "failed", { stages: [stage("triage")], activeStage: "spec" });
    failed.task.errorMessage = "Stopped before 'spec' after 100 stages.";
    expect(list([failed])).toMatchObject({
      errorMessage: "Stopped before 'spec' after 100 stages.",
      hasTaskError: true,
      currentStages: [{ name: "spec", neverStarted: true }],
    });
  });

  test("are all done while the pull request is being opened, and when that fails", () => {
    const stages = [stage("triage"), stage("handoff")];
    const runs = [run("r1", { blueprintRunId: "t1", stageName: "handoff" })];
    const opening = list([task("t1", "running", { stages })], runs);
    expect(opening).toMatchObject({ state: "working", isOpeningPr: true, currentStages: [] });
    expect(states(opening)).toEqual(["done", "skipped", "skipped", "done"]);

    const failed = task("t1", "failed", { stages });
    failed.task.errorMessage = "The branch couldn't be pushed.";
    const request = list([failed], runs);
    expect(request).toMatchObject({ state: "failed", currentStages: [], isOpeningPr: undefined });
    expect(request.errorMessage).toBe("The branch couldn't be pushed.");
    expect(states(request)).toEqual(["done", "skipped", "skipped", "done"]);
  });
});

describe("the agents of a request", () => {
  const codex = { harnessType: "codex", model: "gpt-5-codex" };

  test("come from the task, because the runs loaded can be only the latest few", () => {
    const agents = [{ harnessType: "claude-code", model: "claude-opus-4-6" }, codex];
    const [request] = buildRequests({
      tasks: [task("t1", "running", { agents })],
      runs: [run("r2", { blueprintRunId: "t1", ...codex, status: "running" })],
      openGates: [],
    });
    expect(request!.agents).toBe("Claude Code and Codex");
  });

  test("are left out for a task the server didn't list them for", () => {
    const [request] = buildRequests({
      tasks: [task("t1", "running")],
      runs: [run("r2", { blueprintRunId: "t1", ...codex })],
      openGates: [],
    });
    expect(request!.agents).toBeUndefined();
  });

  test("are the run's own without a task", () => {
    const [request] = buildRequests({ tasks: [], runs: [run("r1", codex)], openGates: [] });
    expect(request!.agents).toBe("Codex, gpt-5-codex");
  });
});

describe("a run nobody is working on any more", () => {
  const quiet = { status: "running", leaseExpiresAt: at(10) } as const;
  const load = (minute: number, runs: RunRecord[], tasks: BlueprintRunListItem[] = []) =>
    buildRequests({ runs, tasks, openGates: [], loadedAt: Date.parse(at(minute)) })[0]!;

  test("stopped responding once its lease is well past", () => {
    expect(load(10, [run("r1", quiet)]).state).toBe("working");
    expect(load(12, [run("r1", quiet)])).toMatchObject({ state: "stalled", lastSeenAt: at(10) });
    expect(load(12, [run("r1", { ...quiet, status: "succeeded" })]).state).toBe("done");
  });

  test("counts for a task, even when its run is too old to be loaded", () => {
    const step = run("r1", { ...quiet, blueprintRunId: "t1", stageName: "spec" });
    const stages = [{ ...quiet, name: "spec", scopePath: [], visits: 1, runId: "r1", startedAt: at(1) }];
    const item = task("t1", "running", { stages, activeStage: "spec" });
    for (const runs of [[step], []]) {
      const request = load(12, runs, [item]);
      expect(request).toMatchObject({ state: "stalled", currentStages: [{ state: "stalled" }] });
      expect(groupRequests([request], () => true).needsYou).toHaveLength(1);
    }
  });

  test("is never claimed for sample data", () => {
    expect(build([run("r1", quiet)])[0]!.state).toBe("working");
  });
});

describe("sub-agents", () => {
  const parent = run("r1", { status: "running", startedAt: at(1), updatedAt: at(20) });
  const children = [
    run("c1", { parentRunId: "r1", updatedAt: at(5) }),
    run("c2", { parentRunId: "r1", status: "failed", updatedAt: at(6) }),
    run("c3", { parentRunId: "r1", status: "running", title: "Check refunds", updatedAt: at(7) }),
  ];

  test("count towards the run that started them", () => {
    const { subAgents } = only([parent, ...children]);
    expect(subAgents).toEqual({ total: 3, finished: 2, failed: 1, active: ["Check refunds"] });
    expect(describeSubAgents(subAgents!)).toBe("2 of 3 sub-agents finished, 1 failed");
  });

  test("aren't counted when older ones may be missing from the list", () => {
    const newer = Array.from({ length: RUN_LIST_LIMIT - 2 }, (_, i) =>
      run(`n${i}`, { updatedAt: at(9) }),
    );
    const [request] = build([parent, children[2]!, ...newer]).filter(({ id }) => id === "r1");
    expect(request!.subAgents).toBeUndefined();
  });
});

test("groups by what needs doing, approvals first and queued last", () => {
  const requests = build(
    [
      run("failed", { status: "failed", finishedAt: at(50) }),
      run("pr", { gitOutcome: pr, finishedAt: at(40) }),
      run("seen", { gitOutcome: pr, finishedAt: at(3) }),
      run("queued", { status: "queued", startedAt: at(55) }),
      run("running", { status: "running" }),
      run("done"),
    ],
    [task("t1", "waiting_on_gate", { openGate: gate })],
  );
  const groups = groupRequests(requests, (r) => r.id === "seen");
  expect(groups.needsYou.map((r) => r.id)).toEqual(["t1", "failed", "pr"]);
  expect(groups.working.map((r) => r.id)).toEqual(["running", "queued"]);
  expect(groups.done.map((r) => r.id)).toEqual(["done", "seen"]);
});

describe("opened requests", () => {
  const failed = (minute: number) => only([run("r1", { status: "failed", finishedAt: at(minute) })]);

  test("what finished before first use counts as opened, later results don't", () => {
    const state = { ...NOTHING_OPENED, baseline: baselineFrom([failed(5)]) };
    expect(isOpened(state, failed(5))).toBe(true);
    expect(isOpened(state, failed(6))).toBe(false);
    expect(isOpened({ ...NOTHING_OPENED, baseline: baselineFrom([]) }, failed(5))).toBe(false);
  });

  test("a later finish needs opening again", () => {
    const state = withOpened(NOTHING_OPENED, failed(5));
    expect(isOpened(state, failed(5))).toBe(true);
    expect(isOpened(state, failed(6))).toBe(false);
  });

  test("ignores damaged storage", () => {
    for (const raw of [null, "", "{", "3", '{"opened":null}']) {
      expect(parseOpenedRequests(raw)).toEqual(NOTHING_OPENED);
    }
  });
});

describe("prompt box choices", () => {
  const AGENTS = ["claude-code", "codex"];
  const { factory } = SAMPLE_FACTORY;
  const repo = factory.repositories[0]!;

  test("sends only what was chosen", () => {
    expect(buildStartPayload(" Fix it ", DEFAULT_RUN_OPTIONS, factory)).toEqual({
      prompt: "Fix it",
      triggerSource: "web",
    });
  });

  test("sends a factory repository, an owner/name or a clone URL", () => {
    const delivery = { baseBranch: "main", autoCreatePr: true, prDraft: true };
    const send = (patch: object) =>
      buildStartPayload("x", { ...DEFAULT_RUN_OPTIONS, openPr: true, branch: " ", ...patch }, factory)
        .repo;
    expect(send({ repo: `${repo.owner}/${repo.name}` })).toMatchObject({
      owner: repo.owner,
      name: repo.name,
      ...delivery,
    });
    expect(send({ repo: OTHER_REPO, otherRepo: "a/b" })).toEqual({
      codeForge: "github",
      owner: "a",
      name: "b",
      ...delivery,
    });
    expect(send({ repo: OTHER_REPO, otherRepo: "https://git.example.com/a/b.git" })).toEqual({
      codeForge: "github",
      cloneUrl: "https://git.example.com/a/b.git",
      ...delivery,
    });
  });

  test("opens a PR as ready for review only when asked", () => {
    const options = { ...DEFAULT_RUN_OPTIONS, repo: OTHER_REPO, otherRepo: "a/b", openPr: true };
    expect(buildStartPayload("x", options, factory).repo?.prDraft).toBe(true);
    expect(buildStartPayload("x", { ...options, prReady: true }, factory).repo?.prDraft).toBe(false);
  });

  test("forgets remembered choices the factory no longer has", () => {
    const saved = JSON.stringify({ repo: "gone/gone", worker: "gone", harness: "codex", openPr: true });
    expect(parseRunOptions(saved, factory, AGENTS)).toEqual({
      ...DEFAULT_RUN_OPTIONS,
      harness: "codex",
      openPr: true,
    });
    expect(parseRunOptions("{", factory, AGENTS)).toEqual(DEFAULT_RUN_OPTIONS);
    expect(parseRunOptions(saved, factory, ["claude-code"]).harness).toBe("");
  });

  test("a Blueprint gets the repository but none of the agent settings", () => {
    const options = {
      ...DEFAULT_RUN_OPTIONS,
      mode: "blueprint" as const,
      repo: OTHER_REPO,
      otherRepo: "a/b",
      model: "m",
      worker: "implementer",
    };
    expect(buildBlueprintPayload(" Fix it ", options, factory)).toEqual({
      prompt: "Fix it",
      repo: {
        codeForge: "github",
        owner: "a",
        name: "b",
        baseBranch: "main",
        autoCreatePr: false,
        prDraft: true,
      },
      triggerSource: "web",
    });
    expect(countChangedOptions(options)).toBe(0);
  });

  test("starts with one agent and remembers the last pick", () => {
    expect(parseRunOptions(null, factory, AGENTS).mode).toBe("agent");
    expect(parseRunOptions('{"mode":"blueprint"}', factory, AGENTS).mode).toBe("blueprint");
    expect(parseRunOptions('{"mode":"swarm"}', factory, AGENTS).mode).toBe("agent");
  });

  test("where repos bring their own factory, sends the one the page showed", () => {
    const options = {
      ...DEFAULT_RUN_OPTIONS,
      repo: OTHER_REPO,
      otherRepo: "a/b",
      branch: "remembered-from-before",
    };
    const repoId = { codeForge: "github", owner: "a", name: "b" };
    const at = { repo: repoId, branch: "trunk", commit: "c1" };
    const send = (check: RepoFactoryCheck, patch: object = {}) =>
      buildStartPayload("x", { ...options, ...patch }, factory, {
        isChecking: false,
        usesServer: false,
        check,
      });
    const ok = { kind: "ok" as const, ...at, factory, blueprintGraph: SAMPLE_FACTORY.blueprintGraph, notices: [] };
    expect(send(ok)).toMatchObject({ factory: "repo" });
    expect(send({ kind: "none", ...at })).toMatchObject({ factory: "server" });
    expect(send({ kind: "invalid", ...at, problems: ["No"] })).toMatchObject({ factory: "server" });
    expect(send(ok).repo).not.toHaveProperty("baseBranch");
    expect(send(ok, { baseBranch: " dev " }).repo?.baseBranch).toBe("dev");
  });

  test("waits for the repo's factory, and stops on one that can't run until the server's is chosen", () => {
    const at = { repo: { codeForge: "github", owner: "a", name: "b" }, branch: "main", commit: "c1" };
    const blocked = (check?: RepoFactoryCheck, usesServer = false) =>
      isBlocked({ isChecking: !check, check, usesServer });
    expect(blocked()).toBe(true);
    expect(blocked({ kind: "none", ...at })).toBe(false);
    expect(blocked({ kind: "unknown-repo" })).toBe(false);
    expect(blocked({ kind: "invalid", ...at, problems: ["No"] })).toBe(true);
    expect(blocked({ kind: "invalid", ...at, problems: ["No"] }, true)).toBe(false);
    expect(blocked({ kind: "no-branch", repo: at.repo, branch: "dev" }, true)).toBe(true);
  });

  test("counts choices hidden behind Options", () => {
    expect(countChangedOptions(DEFAULT_RUN_OPTIONS)).toBe(0);
    expect(countChangedOptions({ ...DEFAULT_RUN_OPTIONS, model: "m", branch: "dev" })).toBe(1);
    expect(countChangedOptions({ ...DEFAULT_RUN_OPTIONS, repo: "a/b", branch: "dev" })).toBe(1);
    expect(countChangedOptions({ ...DEFAULT_RUN_OPTIONS, repo: "a/b", prReady: true })).toBe(0);
    expect(
      countChangedOptions({ ...DEFAULT_RUN_OPTIONS, repo: "a/b", openPr: true, prReady: true }),
    ).toBe(1);
  });
});

test("the inbox keeps the repository when the latest Blueprint stage has none", () => {
  const request = only([
    run("r1", { blueprintRunId: "t1", repoSpec: { owner: "acme", name: "payments" } }),
    run("r2", { blueprintRunId: "t1", startedAt: at(10) }),
  ]);
  expect(request.repository).toBe("payments");
  expect(matchesSearch(request, "acme/payments")).toBe(true);
  expect(only([run("r3")]).repository).toBeUndefined();
});

test("search matches every word across title, branch and PR number", () => {
  const request = only([run("r1", { title: "Fix OAuth", gitOutcome: pr })]);
  expect(matchesSearch(request, "oauth #7")).toBe(true);
  expect(matchesSearch(request, "oauth #8")).toBe(false);
});

test.each([
  [0, "now"],
  [34, "34 min"],
  [125, "2 h"],
  [60 * 30, "yesterday"],
  [60 * 24 * 3, "3 days"],
])("%i minutes ago reads %s", (minutes, expected) => {
  expect(formatAge(at(0), Date.parse(at(0)) + minutes * 60_000)).toBe(expected);
});

describe("stages that run at the same time", () => {
  const stage = (name: string, status: RunRecord["status"] = "succeeded") => ({
    name,
    scopePath: scopeOf(name),
    visits: 1,
    runId: `run-${name}`,
    status,
    startedAt: at(1),
  });
  const open = (name: string, minute: number): GateRecord => ({
    ...gate,
    id: `gate-${name}`,
    stageName: name,
    runId: `run-${name}`,
    createdAt: at(minute),
  });
  /** `places` is where each branch is, or undefined once it has finished. */
  const build = (
    status: BlueprintRunListItem["task"]["status"],
    stages: ReturnType<typeof stage>[],
    places: Record<string, string | undefined>,
    openGates: GateRecord[] = [],
    runs: RunRecord[] = [],
  ) => {
    const item = task("t1", status, { stages, openGates, openGate: openGates[0] });
    const branches = Object.entries(places).map(([name, place]) => ({
      stage: name,
      scopeStack: place ? [{ scopePath: [], currentStage: place, scopeWorker: "builder" }] : [],
      lastRunId: `run-${place ?? name}`,
    }));
    item.task.scopeStack = [
      { scopePath: ["build"], currentStage: "backend", scopeWorker: "builder", parallel: { branches } },
    ];
    return buildRequests({ tasks: [item], runs, openGates: [], graph: PARALLEL_GRAPH })[0]!;
  };
  const current = (request: ReturnType<typeof build>) =>
    request.currentStages.map(({ name, state }) => `${name} ${state}`);

  test("need you while any of them waits, with every approval listed oldest first", () => {
    const request = build(
      "running",
      [stage("plan"), stage("migration"), stage("page"), stage("check"), stage("emails", "running")],
      { backend: "migration", frontend: "check", emails: "emails" },
      [open("check", 3), open("migration", 4)],
    );
    expect(request.state).toBe("approval");
    expect(request.gates.map(({ id }) => id)).toEqual(["gate-check", "gate-migration"]);
    expect(request.gate?.id).toBe("gate-check");
    expect(current(request)).toEqual(["migration approval", "check approval", "emails working"]);
  });

  test("keep every open approval of a task the server lists them for one by one", () => {
    const enriched = [open("migration", 4), open("check", 3)].map((item) => ({ gate: item, taskPrompt: "Task", taskStatus: "waiting" }));
    const [request] = buildRequests({ tasks: [], runs: [], openGates: enriched });
    expect(request!.gates.map(({ id }) => id)).toEqual(["gate-check", "gate-migration"]);
  });

  test("show the one that failed and the ones that carry on", () => {
    const request = build(
      "running",
      [stage("plan"), stage("migration", "failed"), stage("page", "running"), stage("emails")],
      { backend: "migration", frontend: "page", emails: undefined },
      [],
      [run("run-page", { blueprintRunId: "t1", stageName: "page", scopePath: scopeOf("page"), status: "running" })],
    );
    expect(request.state).toBe("working");
    expect(current(request)).toEqual(["migration failed", "page working"]);
  });

  test("are over once finished, even if someone writes to one of them after that", () => {
    const request = build(
      "waiting_on_gate",
      [stage("plan"), stage("migration"), stage("check"), stage("emails", "queued")],
      { backend: "migration", frontend: undefined, emails: undefined },
      [open("migration", 4)],
      [run("run-emails", { blueprintRunId: "t1", stageName: "emails", scopePath: scopeOf("emails"), status: "queued" })],
    );
    expect(current(request)).toEqual(["migration approval"]);
  });

  test("are at their merge once all of them have finished", () => {
    const stages = [stage("plan"), stage("api"), stage("check"), stage("emails"), stage(MERGE, "running")];
    const request = build("running", stages, { backend: undefined, frontend: undefined, emails: undefined });
    expect(request.currentStages).toMatchObject([{ name: MERGE, label: "Merge", state: "working" }]);
  });
});
