import { describe, expect, test } from "bun:test";
import { formatDuration } from "../src/lib/format-duration";
import { buildChat, splitTurn } from "../src/features/chat/utils/build-chat";
import { type ChatSource, withLiveEvents } from "../src/features/chat/utils/chat-source";
import { loadSampleChat } from "../src/features/chat/utils/sample-chat";
import { buildContinuePayload, describeContinue } from "../src/features/chat/utils/continue-run";
import { getRaisedLimit } from "../src/features/chat/utils/retry-task";
import {
  describeRunningStep,
  describeSteps,
  summarizeInput,
  type ToolStep,
} from "../src/features/chat/utils/describe-steps";
import { SAMPLE_CLOUD_RUNS, SAMPLE_FACTORY, SAMPLE_TASKS } from "../src/lib/sample-data";
import { MERGE, PARALLEL_GRAPH, scopeOf } from "./parallel-fixtures";
import type { EventRecord, GateRecord, RunMessageRecord, RunRecord, TaskBudget, BlueprintRunRecord } from "../src/types/api";

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, second)).toISOString();

function run(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    scopePath: [],
    title: `Run ${id}`,
    workerName: "implementer",
    harnessType: "mock",
    status: "succeeded",
    startedAt: at(0),
    ...patch,
  };
}

function message(runId: string, seq: number, second: number, patch: Partial<RunMessageRecord> = {}) {
  return {
    id: `${runId}-m${seq}`,
    runId,
    seq,
    role: "user",
    content: `${runId} message ${seq}`,
    status: "completed",
    createdAt: at(second),
    startedAt: at(second),
    ...patch,
  } as RunMessageRecord;
}

const event = (
  runId: string,
  seq: number,
  second: number,
  payload: EventRecord["event"],
): EventRecord => ({ runId, seq, ts: at(second), event: payload });
const say = (text: string) => ({ kind: "assistant_text", text });
const use = (callId: string, name = "Read", input: unknown = { path: "a.ts" }) => ({
  kind: "tool_use",
  callId,
  name,
  input,
});
const result = (callId: string, output = "ok") => ({ kind: "tool_result", callId, output });

const standalone = (
  record: RunRecord,
  messages: RunMessageRecord[],
  events: EventRecord[] = [],
): ChatSource => ({
  kind: "run",
  detail: { run: record, messages, eventsCount: events.length },
  events,
});

function blueprint(
  status: BlueprintRunRecord["status"],
  steps: Array<{ run: RunRecord; messages?: RunMessageRecord[] }>,
  events: EventRecord[] = [],
  gates: GateRecord[] = [],
): ChatSource {
  const task: BlueprintRunRecord = {
    id: "t1",
    snapshotId: "s1",
    triggerSource: "web",
    prompt: "Add saved carts",
    status,
    scopeStack: [],
    createdAt: at(0),
    updatedAt: at(50),
  };
  return {
    kind: "task",
    detail: { task, runs: steps.map((s) => s.run), gates, events, scores: [] },
    steps: new Map(
      steps.map((s) => [s.run.id, { run: s.run, messages: s.messages ?? [], eventsCount: 0 }]),
    ),
  };
}

const gate: GateRecord = {
  id: "g1",
  blueprintRunId: "t1",
  runId: "r2",
  stageName: "spec",
  gateName: "signoff",
  prompt: "Is the schema safe?",
  expectedOutputs: "",
  status: "open",
  createdAt: at(20),
};

const leads = (source: ChatSource) =>
  buildChat(source).turns.map(({ lead }) =>
    lead?.kind === "message" ? lead.text : lead ? `${lead.answer}: ${lead.note ?? ""}` : null,
  );

describe("a run on its own", () => {
  test("puts each message above what the agent did about it", () => {
    const chat = buildChat(
      standalone(
        run("r1"),
        [message("r1", 1, 1), message("r1", 2, 5)],
        [event("r1", 1, 2, say("First")), event("r1", 2, 6, say("Second"))],
      ),
    );
    expect(chat.turns.map((t) => [t.lead, t.activity])).toMatchObject([
      [{ text: "r1 message 1" }, [{ text: "First" }]],
      [{ text: "r1 message 2" }, [{ text: "Second" }]],
    ]);
  });

  test("keeps messages the agent hasn't read apart from the first one", () => {
    const waiting = { status: "queued", startedAt: undefined } as const;
    const chat = buildChat(
      standalone(run("r1", { status: "running" }), [
        message("r1", 1, 1, waiting),
        message("r1", 2, 2, waiting),
      ]),
    );
    expect(chat.turns).toHaveLength(1);
    expect(chat.queued.map((m) => m.id)).toEqual(["r1-m2"]);
  });

  test("marks a message cancelled before the agent read it", () => {
    const chat = buildChat(
      standalone(run("r1", { status: "cancelled" }), [
        message("r1", 1, 1, { status: "cancelled" }),
        message("r1", 2, 2, { status: "cancelled", startedAt: undefined }),
      ]),
    );
    expect(chat.turns.map((t) => t.lead)).toMatchObject([{ unsent: false }, { unsent: true }]);
  });

  test("groups tool calls and matches results to the latest call with that ID", () => {
    const { turns } = buildChat(
      standalone(
        run("r1"),
        [message("r1", 1, 1)],
        [
          event("r1", 1, 2, use("same")),
          event("r1", 2, 2, result("same", "one")),
          event("r1", 3, 3, use("same")),
          event("r1", 4, 3, result("same", "two")),
          event("r1", 5, 4, say("Done")),
        ],
      ),
    );
    const [tools] = turns[0]!.activity;
    expect(tools).toMatchObject({ kind: "tools", steps: [{ output: "one" }, { output: "two" }] });
    expect(new Set(tools?.kind === "tools" ? tools.steps.map((s) => s.id) : []).size).toBe(2);
  });

  test("shows an unfinished tool call as running only while the run works", () => {
    const events = [event("r1", 1, 2, use("c1", "Bash", { command: "bun test" }))];
    const working = buildChat(standalone(run("r1", { status: "running" }), [], events));
    expect(working.turns[0]).toMatchObject({ live: { step: { name: "Bash" } }, activity: [] });
    const stopped = buildChat(standalone(run("r1", { status: "cancelled" }), [], events));
    expect(stopped.turns[0]!.live).toBeUndefined();
    expect(stopped.turns[0]!.activity).toHaveLength(1);
  });

  test("uses the closing summary only when the agent said nothing", () => {
    const completed = { kind: "run_completed", status: "succeeded", summary: "All done" };
    const texts = (events: EventRecord[]) =>
      buildChat(standalone(run("r1"), [], events)).turns.flatMap((t) => t.activity);
    expect(texts([event("r1", 1, 2, completed)])).toMatchObject([{ text: "All done" }]);
    expect(texts([event("r1", 1, 2, say("Hi")), event("r1", 2, 3, completed)])).toMatchObject([
      { text: "Hi" },
    ]);
  });

  test("leaves out an error the failure card already shows", () => {
    const record = run("r1", { status: "failed", errorMessage: "Boom" });
    const { turns } = buildChat(
      standalone(record, [], [
        event("r1", 1, 2, { kind: "error", message: "Rate limited" }),
        event("r1", 2, 3, { kind: "error", message: "Boom" }),
      ]),
    );
    expect(turns[0]!.activity).toMatchObject([{ kind: "error", text: "Rate limited" }]);
  });

  test("shows an inline subagent as a chat card with its own transcript, instead of its spawn tool call", () => {
    const { turns } = buildChat(
      standalone(run("r1", { status: "running" }), [message("r1", 1, 1)], [
        event("r1", 1, 2, { kind: "tool_use", callId: "spawn1", name: "spawn_subagent", input: { prompt: "Do it" } }),
        event("r1", 2, 3, {
          kind: "subagent_started",
          subagentId: "sub1",
          parentRunId: "r1",
          mode: "inline",
          title: "Add tests",
          prompt: "Do it",
          workerName: "implementer",
          harnessType: "claude-code",
        }),
        event("r1", 3, 4, {
          kind: "subagent_event",
          subagentId: "sub1",
          parentRunId: "r1",
          event: use("c1", "Edit", { path: "test/x.ts" }),
        }),
        event("r1", 4, 5, {
          kind: "subagent_event",
          subagentId: "sub1",
          parentRunId: "r1",
          event: result("c1", "ok"),
        }),
        event("r1", 5, 6, {
          kind: "subagent_event",
          subagentId: "sub1",
          parentRunId: "r1",
          event: say("Done"),
        }),
        event("r1", 6, 7, {
          kind: "subagent_completed",
          subagentId: "sub1",
          parentRunId: "r1",
          mode: "inline",
          status: "succeeded",
          summary: "Done",
          durationMs: 1000,
        }),
        event("r1", 7, 8, {
          kind: "tool_result",
          callId: "spawn1",
          output: "Done",
        }),
      ]),
    );
    expect(turns[0]!.activity).toMatchObject([
      {
        kind: "subagent",
        subagent: { id: "sub1", title: "Add tests", status: "succeeded", summary: "Done" },
      },
    ]);
    const card = turns[0]!.activity[0]!;
    if (card.kind !== "subagent") throw new Error("Expected a subagent card");
    expect(card.activities).toMatchObject([
      { kind: "tools", steps: [{ name: "Edit", output: "ok" }] },
      { kind: "text", text: "Done" },
    ]);
  });
});

describe("a Blueprint task", () => {
  test("shows the request once, hides step prompts and keeps later messages", () => {
    const source = blueprint(
      "running",
      [
        { run: run("r1", { blueprintRunId: "t1" }), messages: [message("r1", 1, 1)] },
        {
          run: run("r2", { blueprintRunId: "t1", status: "running" }),
          messages: [message("r2", 1, 4), message("r2", 2, 6)],
        },
      ],
      // Both steps number their events from 1.
      [event("r2", 1, 5, say("Building")), event("r1", 1, 2, say("Looking"))],
    );
    expect(leads(source)).toEqual(["Add saved carts", "r2 message 2"]);
    expect(buildChat(source).turns[0]!.activity).toMatchObject([
      { text: "Looking" },
      { text: "Building" },
    ]);
    expect(buildChat(source).activeRun?.id).toBe("r2");
  });

  test("turns an answered approval into a reply", () => {
    const answered = (answer: string, note?: string, answeredBy = "web-reviewer") =>
      event("r2", 1, 30, { kind: "gate_answered", gateId: "g1", answer, note, answeredBy });
    const source = blueprint(
      "waiting_on_gate",
      [{ run: run("r2", { blueprintRunId: "t1", status: "paused_on_gate" }) }],
      [answered("revise", "Smaller"), { ...answered("approved", undefined, "maya"), ts: at(40) }],
      [gate],
    );
    expect(leads(source)).toEqual(["Add saved carts", "revise: Smaller", "approved: "]);
    const chat = buildChat(source);
    expect(chat.request.gate?.id).toBe("g1");
    expect(chat.request.state).toBe("approval");
    expect(chat.turns.map((t) => t.lead)).toMatchObject([
      {},
      { question: "Is the schema safe?", by: undefined },
      { by: "maya" },
    ]);
  });

  test("marks where each stage starts and follows the work through the Blueprint", () => {
    const stage = (id: string, stageName: string, patch: Partial<RunRecord> = {}) => ({
      run: run(id, { blueprintRunId: "t1", stageName, ...patch }),
    });
    const source = blueprint(
      "running",
      [
        stage("r1", "triage"),
        stage("r2", "spec"),
        stage("r3", "spec", { status: "running" }),
      ],
      [
        event("r1", 1, 2, say("Looking")),
        event("r2", 1, 5, say("Writing")),
        event("r2", 2, 30, { kind: "gate_answered", gateId: "g1", answer: "revise" }),
        event("r3", 1, 31, say("Rewriting")),
        event("r3", 2, 32, say("Nearly there")),
      ],
      [{ ...gate, status: "answered" }],
    );
    if (source.kind === "task") {
      const stage = { scopePath: [], startedAt: at(1) };
      source.detail.stages = [
        { ...stage, name: "triage", runId: "r1", status: "succeeded", visits: 1 },
        { ...stage, name: "spec", runId: "r3", status: "running", visits: 2 },
      ];
    }
    const chat = buildChat(source, SAMPLE_FACTORY.blueprintGraph);
    expect(chat.turns.map((t) => [t.stage?.label, t.stage?.visit, t.lead?.kind, t.activity.length])).toEqual([
      ["Triage", 1, "message", 1],
      ["Spec", 1, undefined, 1],
      ["Spec", 2, "answer", 2],
    ]);
    expect(chat.request.stages).toMatchObject([
      { name: "triage", state: "done" },
      { name: "spec", state: "working", visits: 2 },
      { name: "implement", state: "todo" },
      { name: "handoff", state: "todo" },
    ]);
  });

  test("names a stage's groups, and doesn't count a second try as another visit", () => {
    const stage = (id: string, status: RunRecord["status"]) => ({
      run: run(id, { blueprintRunId: "t1", stageName: "unit-tests", scopePath: ["verify"], status }),
    });
    const source = blueprint(
      "running",
      [stage("r1", "failed"), stage("r2", "succeeded"), stage("r3", "running")],
      ["r1", "r2", "r3"].map((id, index) => event(id, 1, index + 1, say("Testing"))),
    );
    expect(buildChat(source).turns.map((turn) => turn.stage)).toEqual([
      { runId: "r1", label: "Verify › Unit tests", visit: 1 },
      { runId: "r2", label: "Verify › Unit tests", visit: 1 },
      { runId: "r3", label: "Verify › Unit tests", visit: 2 },
    ]);
  });

  test("names each stage's agent only when they differ", () => {
    const stages = (...agents: Array<Partial<RunRecord>>) =>
      buildChat(
        blueprint(
          "completed",
          agents.map((agent, index) => ({
            run: run(`r${index}`, { blueprintRunId: "t1", stageName: `s${index}`, startedAt: at(index), ...agent }),
            messages: [message(`r${index}`, 1, index)],
          })),
          agents.map((_, index) => event(`r${index}`, 1, index, say("Done"))),
        ),
      );
    const claude = { harnessType: "claude-code", model: "claude-opus-4-6" };
    const codex = { harnessType: "codex", reportedModel: "gpt-5-codex" };

    const same = stages(claude, claude);
    expect(same.request.agents).toBe("Claude Code, claude-opus-4-6");
    expect(same.turns.map((turn) => turn.stage?.agent)).toEqual([undefined, undefined]);

    const mixed = stages(claude, codex);
    expect(mixed.request.agents).toBe("Claude Code and Codex");
    expect(mixed.turns.map((turn) => turn.stage?.agent)).toEqual([
      "Claude Code, claude-opus-4-6",
      "Codex, gpt-5-codex",
    ]);
  });

  test("a stopped step reads as stopped, though the server saves the task as failed", () => {
    const source = blueprint("failed", [{ run: run("r1", { blueprintRunId: "t1", status: "cancelled" }) }]);
    expect(buildChat(source).request.state).toBe("stopped");
  });

  test("can be stopped as a whole until its pull request is being opened", () => {
    const canStop = (status: BlueprintRunRecord["status"], scopeStack: BlueprintRunRecord["scopeStack"]) => {
      const source = blueprint(status, [{ run: run("r1", { blueprintRunId: "t1" }) }]);
      if (source.kind === "task") source.detail.task.scopeStack = scopeStack;
      return buildChat(source).canStopTask;
    };
    const working = [{ scopePath: [], currentStage: "code", scopeWorker: "builder" }];
    expect(canStop("queued", working)).toBe(true);
    expect(canStop("running", working)).toBe(true);
    expect(canStop("waiting_on_gate", working)).toBe(true);
    expect(canStop("running", [])).toBe(false);
    expect(canStop("failed", working)).toBe(false);
    expect(canStop("cancelled", working)).toBe(false);
    expect(buildChat(standalone(run("r1", { status: "running" }), [])).canStopTask).toBe(false);
  });

  test("reads changes from the newest step that changed the repository", () => {
    const outcome = { filesChanged: 1, insertions: 1, deletions: 0 };
    const source = blueprint("completed", [
      { run: run("r1", { workspaceSnapshotKey: "k1", gitOutcome: outcome }) },
      { run: run("r2", { workspaceSnapshotKey: "k2", gitOutcome: outcome }) },
      { run: run("r3") },
    ]);
    expect(buildChat(source).changesRun?.id).toBe("r2");
  });
});

test("stages that give the same warning show it once per message", () => {
  const warn = { kind: "error", message: "Smaller sandbox", fatal: false };
  const stage = (id: string, stageName: string) => run(id, { blueprintRunId: "t1", stageName });
  const source = blueprint(
    "completed",
    [
      { run: stage("r1", "triage") },
      {
        run: stage("r2", "spec"),
        messages: [message("r2", 1, 2), message("r2", 2, 10)],
      },
    ],
    [
      event("r1", 1, 1, warn),
      event("r2", 1, 3, warn),
      event("r2", 2, 4, say("Done")),
      event("r2", 3, 11, warn),
    ],
  );
  const shown = buildChat(source).turns.map((turn) => [
    turn.stage?.label,
    turn.lead?.kind,
    turn.activity.map((a) => a.kind),
  ]);
  expect(shown).toEqual([
    ["Triage", "message", ["warning"]],
    ["Spec", undefined, ["text"]],
    [undefined, "message", ["warning"]],
  ]);
});

describe("splitTurn", () => {
  const split = (events: EventRecord[]) => {
    const { work, closing } = splitTurn(buildChat(standalone(run("r1"), [], events)).turns[0]!);
    return [work.map((a) => a.kind), closing.map((a) => a.kind)];
  };

  test("folds the work and keeps the agent's last words", () => {
    expect(
      split([
        event("r1", 1, 1, say("Looking")),
        event("r1", 2, 2, use("c1")),
        event("r1", 3, 3, say("Done")),
      ]),
    ).toEqual([["text", "tools"], ["text"]]);
  });

  test("keeps warnings in view", () => {
    const warn = event("r1", 1, 1, { kind: "error", message: "Smaller sandbox", fatal: false });
    expect(split([warn, event("r1", 2, 2, use("c1")), event("r1", 3, 3, say("Done"))])).toEqual([
      ["tools"],
      ["warning", "text"],
    ]);
    expect(split([warn, event("r1", 2, 2, say("Done"))])).toEqual([[], ["warning", "text"]]);
  });

  test("leaves a restart notice between the two attempts when both only talked", () => {
    const { work, closing } = splitTurn(
      buildChat(
        standalone(run("r1"), [], [
          event("r1", 1, 1, say("First attempt")),
          event("r1", 2, 2, { kind: "error", message: "The server stopped", fatal: false }),
          event("r1", 3, 3, say("Second attempt")),
        ]),
      ).turns[0]!,
    );
    expect(work).toEqual([]);
    expect(
      closing.map((a) => (a.kind === "text" || a.kind === "error" || a.kind === "warning" ? a.text : a.kind)),
    ).toEqual(["First attempt", "The server stopped", "Second attempt"]);
  });

  test("never folds a turn that was only talk", () => {
    expect(split([event("r1", 1, 1, say("One")), event("r1", 2, 2, say("Two"))])).toEqual([
      [],
      ["text", "text"],
    ]);
  });
});

test("live events are added once", () => {
  const known = event("r1", 1, 1, say("One"));
  const source = standalone(run("r1"), [], [known]);
  expect(withLiveEvents(source, [known])).toBe(source);
  const next = withLiveEvents(source, [known, event("r1", 2, 2, say("Two"))]);
  expect(next.kind === "run" && next.events).toHaveLength(2);
});

describe("continuing a finished Blueprint", () => {
  const repoSpec = {
    owner: "acme",
    name: "shop",
    baseBranch: "main",
    workingBranch: "sf/t1",
    autoCreatePr: true,
    prDraft: false,
  };

  test("updates the PR's branch and keeps its title, without the step name", () => {
    const chat = buildChat(
      blueprint("completed", [
        {
          run: run("r1", {
            stageName: "implement",
            title: "[implement] Add saved carts",
            repoSpec,
            gitOutcome: {
              filesChanged: 1,
              insertions: 1,
              deletions: 0,
              branchName: "sf/t1",
              prUrl: "https://github.com/acme/shop/pull/7",
              prNumber: 7,
            },
          }),
        },
        { run: run("r2", { repoSpec }) },
      ]),
    );
    expect(buildContinuePayload(chat, "Rename it")).toEqual({
      prompt: "Rename it",
      title: "Add saved carts",
      triggerSource: "web",
      repo: repoSpec,
      factory: "server",
    });
    expect(describeContinue(chat)).toContain("updates PR #7. The agent sees");
    expect(describeContinue(chat, "the practice agent")).toContain("The practice agent sees");
    expect(describeContinue(chat, "Codex")).toContain("Codex sees");
  });

  test("without a PR, starts from the repository's base branch", () => {
    const chat = buildChat(blueprint("completed", [{ run: run("r1", { repoSpec }) }]));
    const { workingBranch: _, ...repo } = repoSpec;
    expect(buildContinuePayload(chat, "Go on")).toEqual({
      prompt: "Go on",
      triggerSource: "web",
      repo,
      factory: "server",
    });
  });

  test("uses the repo's own factory again if the task did", () => {
    const definitionSource = { codeForge: "github", owner: "acme", name: "shop", branch: "main", commit: "c1" };
    const chat = buildChat(
      blueprint("completed", [{ run: run("r1", { repoSpec, definitionSource }) }]),
    );
    expect(buildContinuePayload(chat, "Go on").factory).toBe("repo");
  });
});

describe("raising a task's limit", () => {
  const raise = (
    usage: { tokens: number; costUsd: number },
    limit: TaskBudget,
    scopeStack: BlueprintRunRecord["scopeStack"] = [{ scopePath: [], currentStage: "code", scopeWorker: "builder" }],
  ) => {
    const source = blueprint("failed", []);
    if (source.kind !== "task") throw new Error("Expected a task");
    return getRaisedLimit({ task: { ...source.detail.task, scopeStack }, usage, limit });
  };

  test("allows as much again, on top of what was used", () => {
    expect(raise({ tokens: 1_200, costUsd: 0 }, { maxTaskTokens: 1_000 })).toEqual({
      budget: { maxTaskTokens: 2_200 },
      label: "1,000 more tokens",
    });
    expect(raise({ tokens: 9, costUsd: 5.5 }, { maxTaskTokens: 10, maxTaskCostUsd: 5 })).toEqual({
      budget: { maxTaskCostUsd: 10.5 },
      label: "$5.00 more",
    });
    expect(raise({ tokens: 10, costUsd: 5 }, { maxTaskTokens: 10, maxTaskCostUsd: 5 })?.label).toBe(
      "10 more tokens and $5.00 more",
    );
  });

  test("never offers extra tokens at a deployment or repo ceiling", () => {
    const source = blueprint("failed", []);
    if (source.kind !== "task") throw new Error("Expected a task");
    expect(getRaisedLimit({
      task: { ...source.detail.task, scopeStack: [{ scopePath: [], currentStage: "code", scopeWorker: "builder" }] },
      usage: { tokens: 100, costUsd: 0 },
      limit: { maxTaskTokens: 100 },
      hardLimitReached: true,
    })).toBeUndefined();
  });

  test("leaves the limit alone when it isn't in the way", () => {
    expect(raise({ tokens: 999, costUsd: 0 }, { maxTaskTokens: 1_000 })).toBeUndefined();
    expect(raise({ tokens: 999, costUsd: 9 }, {})).toBeUndefined();
    expect(raise({ tokens: 1_200, costUsd: 0 }, { maxTaskTokens: 1_000 }, [])).toBeUndefined();
  });
});

describe("describing steps", () => {
  const step = (name: string, input: unknown): ToolStep => ({
    id: `${name}${JSON.stringify(input)}`,
    name,
    input,
    startedAt: at(0),
  });

  test("names one thing and counts several", () => {
    expect(describeSteps([step("Read", { path: "src/a.ts" })])).toBe("Read `a.ts`");
    expect(
      describeSteps([
        step("Read", { path: "a.ts" }),
        step("Read", { path: "a.ts" }),
        step("Read", { file_path: "b.ts" }),
        step("Grep", { pattern: "x" }),
        step("command_execution", { command: "bun test\nbun lint" }),
      ]),
    ).toBe("Read 2 files, ran a search, ran `bun test`");
    expect(describeSteps([step("workspace_check", {})])).toBe("Used `workspace_check`");
  });

  test.each([
    [`/bin/bash -lc "bun test"`, "bun test"],
    [`/bin/bash -lc 'echo "$HOME"'`, 'echo "$HOME"'],
    [`/bin/zsh -lc "echo \\"it's \\$5\\" && ls"`, `echo "it's $5" && ls`],
    [`bash -lc 'echo it'"'"'s'`, "echo it's"],
    ["/bin/bash -lc ls", "ls"],
    [["/bin/bash", "-lc", "bun test && ls"], "bun test && ls"],
    [`bash -c "bun test" && rm -r dist`, `bash -c "bun test" && rm -r dist`],
    [`bash -c "echo \\"$1\\"" name`, `bash -c "echo \\"$1\\"" name`],
    [`bash -c "unfinished`, `bash -c "unfinished`],
    ["bash script.sh -lc x", "bash script.sh -lc x"],
  ])("shows the command inside %p", (command, shown) => {
    expect(summarizeInput({ command })).toBe(shown);
  });

  test("says what is running", () => {
    expect(describeRunningStep(step("Bash", { command: "echo `date`" }))).toBe("Running `echo 'date'`");
    expect(describeRunningStep(step("Edit", { path: "src/a.ts" }))).toBe("Editing `a.ts`");
  });

  test.each([
    [400, "0 s"],
    [59_000, "59 s"],
    [52 * 60_000, "52 min"],
    [60 * 60_000, "1 h"],
    [95 * 60_000, "1 h 35 min"],
  ])("formats %d ms", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

test("every sample run and task opens as a chat", () => {
  for (const id of [...SAMPLE_CLOUD_RUNS.map((r) => r.id), ...SAMPLE_TASKS.map((t) => t.task.id)]) {
    const chat = buildChat(loadSampleChat(id)!);
    expect(chat.turns.length, id).toBeGreaterThan(0);
  }
  expect(loadSampleChat("run_missing")).toBeNull();
});

describe("stages that run at the same time", () => {
  const stage = (id: string, stageName: string, second: number, patch: Partial<RunRecord> = {}) => ({
    run: run(id, { blueprintRunId: "t1", stageName, scopePath: scopeOf(stageName), startedAt: at(second), ...patch }),
  });
  /** A branch whose latest run is at work hasn't finished, unless it's in `finished`. */
  const splitAt = (source: ChatSource, mergeRunId?: string, finished: string[] = []) => {
    if (source.kind !== "task") throw new Error("Expected a task");
    const { runs } = source.detail;
    const branches = ["backend", "frontend", "emails"].map((name) => {
      const last = runs.filter((r) => r.stageName === name || r.scopePath.includes(name)).at(-1);
      const isOver = !last?.stageName || last.status === "succeeded" || finished.includes(name);
      const place = { scopePath: ["build"], currentStage: last?.stageName ?? name, scopeWorker: "b" };
      return { stage: name, scopeStack: isOver ? [] : [place], lastRunId: last?.id ?? null };
    });
    source.detail.task.scopeStack = [
      { scopePath: ["build"], currentStage: "backend", scopeWorker: "b", parallel: { branches, mergeRunId } },
    ];
    return buildChat(source, PARALLEL_GRAPH);
  };
  const outline = (chat: ReturnType<typeof buildChat>) =>
    chat.turns.map((turn) => [
      turn.stage?.label ?? turn.lead?.kind,
      turn.activity
        .map((item) =>
          item.kind === "tools"
            ? `${item.steps.length} steps`
            : item.kind === "subagent"
              ? `subagent:${item.subagent.status}`
              : item.text,
        )
        .join(", "),
      turn.live?.step?.name ?? turn.live?.status,
    ]);

  test("each keep what they say together, and say what they do now", () => {
    const working = { status: "running" } as const;
    const chat = splitAt(
      blueprint(
        "running",
        [
          stage("r1", "plan", 1),
          stage("r2", "migration", 5, working),
          stage("r3", "page", 5, working),
          stage("r4", "emails", 5, { status: "queued" }),
        ],
        [
          event("r1", 1, 2, say("Planned")),
          event("r2", 1, 6, say("Adding a table")),
          event("r3", 1, 7, say("Drawing")),
          event("r2", 2, 8, say("Adding a column")),
          event("r3", 2, 9, use("c1", "Bash")),
        ],
      ),
    );
    expect(outline(chat)).toEqual([
      ["Plan", "Planned", undefined],
      ["Build › Backend › Migration", "Adding a table, Adding a column", "running"],
      ["Build › Frontend › Page", "Drawing", "Bash"],
      ["Build › Emails", "", "queued"],
    ]);
    expect(chat.activeRuns.map(({ id }) => id)).toEqual(["r2", "r3", "r4"]);
    expect(chat.branches.map(({ label, run }) => [label, run.id])).toEqual([
      ["Backend", "r2"],
      ["Frontend", "r3"],
      ["Emails", "r4"],
    ]);
  });

  test("put a message under the stage it was sent to, and not under the one that spoke last", () => {
    const chat = splitAt(
      blueprint(
        "running",
        [
          {
            ...stage("r2", "migration", 5, { status: "running" }),
            messages: [message("r2", 1, 5), message("r2", 2, 8)],
          },
          stage("r3", "page", 5, { status: "running" }),
        ],
        [
          event("r2", 1, 6, say("One")),
          event("r3", 1, 7, say("Two")),
          event("r3", 2, 9, say("Three")),
          event("r2", 2, 10, say("Four")),
        ],
      ),
    );
    expect(outline(chat)).toEqual([
      ["Build › Backend › Migration", "One", undefined],
      ["Build › Frontend › Page", "Two, Three", "running"],
      ["Build › Backend › Migration", "Four", "running"],
    ]);
    expect(chat.turns[2]).toMatchObject({ lead: { text: "r2 message 2" }, stage: { isContinued: true } });
  });

  test("aren't at work again because of a message that waits for the task to end", () => {
    const chat = splitAt(
      blueprint(
        "running",
        [
          stage("r2", "migration", 5, { status: "running" }),
          {
            ...stage("r4", "emails", 5, { status: "queued" }),
            messages: [message("r4", 1, 5), { ...message("r4", 2, 9), status: "queued" as const }],
          },
        ],
        [event("r2", 1, 6, say("One")), event("r4", 1, 7, say("Wrote the emails"))],
      ),
      undefined,
      ["emails"],
    );
    expect(chat.activeRuns.map(({ id }) => id)).toEqual(["r2"]);
    expect(chat.queued.map(({ content }) => content)).toEqual(["r4 message 2"]);
    expect(outline(chat)).toEqual([
      ["Build › Backend › Migration", "One", "running"],
      ["Build › Emails", "Wrote the emails", undefined],
    ]);
  });

  test("name the stage of each answer", () => {
    const asked: GateRecord = { ...gate, stageName: "check", runId: "r3", status: "answered" };
    const chat = splitAt(
      blueprint(
        "running",
        [stage("r3", "check", 5)],
        [event("r3", 1, 9, { kind: "gate_answered", gateId: gate.id, answer: "approved" })],
        [asked],
      ),
    );
    expect(chat.turns.at(-1)!.lead).toMatchObject({ stage: "Build › Frontend › Check", answer: "approved" });
  });

  test("are merged under a heading of its own, with one set of changes from then on", () => {
    const merge = {
      run: run("r5", {
        blueprintRunId: "t1",
        scopePath: ["build"],
        startedAt: at(20),
        status: "running",
        inputs: { mergedRunIds: ["r2", "r3", "r4"] },
      }),
    };
    const chat = splitAt(
      blueprint(
        "running",
        [stage("r2", "api", 5), stage("r3", "check", 5), stage("r4", "emails", 5), merge],
        [event("r4", 1, 10, say("Wrote the emails")), event("r5", 1, 21, say("Both changed cart.ts"))],
      ),
      "r5",
    );
    expect(chat.runs.at(-1)!.stageName).toBe(MERGE);
    expect(outline(chat)).toEqual([
      ["Build › Emails", "Wrote the emails", undefined],
      ["Build › Merge", "Both changed cart.ts", "running"],
    ]);
    expect(chat.branches).toEqual([]);
  });
});
