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
  formatAge,
  groupRequests,
  matchesSearch,
} from "../src/features/requests/utils/requests";
import {
  buildStartPayload,
  countChangedOptions,
  DEFAULT_RUN_OPTIONS,
  OTHER_REPO,
  parseRunOptions,
} from "../src/features/requests/utils/run-options";
import { SAMPLE_FACTORY } from "../src/lib/sample-data";
import type { GateRecord, RunRecord, TaskListItem } from "../src/types/api";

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
  status: TaskListItem["task"]["status"],
  patch: Partial<TaskListItem> = {},
): TaskListItem {
  return {
    task: {
      id,
      snapshotId: "s1",
      triggerSource: "web",
      prompt: `Task ${id}\nMore detail`,
      status,
      scopeStack: [],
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
  taskId: "t1",
  runId: "r2",
  stageName: "spec",
  gateName: "schema_signoff",
  prompt: "Is this safe?",
  expectedOutputs: "",
  status: "open",
  createdAt: at(8),
};
const pr = { filesChanged: 2, prUrl: "https://github.com/a/b/pull/7", prNumber: 7 } as RunRecord["gitOutcome"];

const build = (runs: RunRecord[], tasks: TaskListItem[] = []) =>
  buildRequests({ runs, tasks, openGates: [] });
const only = (runs: RunRecord[], tasks: TaskListItem[] = []) => {
  const requests = build(runs, tasks);
  expect(requests).toHaveLength(1);
  return requests[0]!;
};

describe("buildRequests", () => {
  test("folds a task's runs into one row titled by its prompt", () => {
    const request = only(
      [
        run("r1", { taskId: "t1", stageName: "triage", title: "[triage] Task" }),
        run("r2", { taskId: "t1", stageName: "spec", status: "running", createdAt: at(6) }),
      ],
      [task("t1", "running")],
    );
    expect(request).toMatchObject({
      id: "t1",
      title: "Task t1",
      state: "working",
      stageName: "spec",
      runId: "r2",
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
    const runs = [run("r2", { taskId: "t1" }), run("r3", { taskId: "t1", createdAt: at(9) })];
    const request = only(runs, [task("t1", "waiting_on_gate", { openGate: gate })]);
    expect(request).toMatchObject({ state: "approval", runId: "r2", since: at(8) });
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
    expect(only([run("r1", { taskId: "t1", status: "cancelled" })], [task("t1", "failed")]).state).toBe(
      "stopped",
    );
    expect(
      only(
        [run("r1", { taskId: "t1", status: "failed", errorMessage: "Boom" })],
        [task("t1", "failed")],
      ),
    ).toMatchObject({ state: "failed", errorMessage: "Boom", runId: "r1" });
  });

  test("shows a finished task as working while a follow-up runs", () => {
    const runs = [run("r1", { taskId: "t1", status: "running" })];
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
    expect(parseRunOptions(saved, factory)).toEqual({
      ...DEFAULT_RUN_OPTIONS,
      harness: "codex",
      openPr: true,
    });
    expect(parseRunOptions("{", factory)).toEqual(DEFAULT_RUN_OPTIONS);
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
