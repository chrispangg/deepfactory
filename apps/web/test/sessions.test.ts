import { describe, expect, test } from "bun:test";
import { buildChat } from "../src/features/chat/utils/build-chat";
import type { ChatSource } from "../src/features/chat/utils/chat-source";
import type {
  EventRecord,
  GateRecord,
  RunRecord,
  BlueprintRunDetailResponse,
  BlueprintRunRecord,
  BlueprintRunSessionSummary,
} from "../src/types/api";

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, second)).toISOString();

const run = (id: string, patch: Partial<RunRecord>): RunRecord => ({
  id,
  blueprintRunId: "t1",
  scopePath: [],
  workerName: "builder",
  harnessType: "mock",
  status: "succeeded",
  startedAt: at(0),
  ...patch,
});

const task: BlueprintRunRecord = {
  id: "t1",
  snapshotId: "snap",
  triggerSource: "web",
  prompt: "Do the thing",
  status: "completed",
  scopeStack: [],
  createdAt: at(0),
  updatedAt: at(30),
};

const runs: RunRecord[] = [
  run("r1", { sessionId: "sess-builder", stageName: "build", workerName: "builder" }),
  run("r2", { sessionId: "sess-reviewer", stageName: "review", workerName: "reviewer" }),
];

const gate: GateRecord = {
  id: "g1",
  blueprintRunId: "t1",
  runId: "r2",
  stageName: "review",
  gateName: "signoff",
  prompt: "Is it good?",
  expectedOutputs: "",
  status: "answered",
  responseAnswer: "approved",
  createdAt: at(12),
  answeredAt: at(15),
};

const events: EventRecord[] = [
  { runId: "r1", seq: 1, ts: at(4), event: { kind: "assistant_text", text: "builder summary" } },
  {
    runId: "r1",
    seq: 2,
    ts: at(5),
    event: { kind: "stage_transition", fromStage: "build", toStage: "review", reason: "Built." },
  },
  { runId: "r2", seq: 1, ts: at(11), event: { kind: "assistant_text", text: "reviewer summary" } },
];

const sessions: BlueprintRunSessionSummary[] = [
  {
    id: "sess-root",
    workerName: "foreman",
    isRoot: true,
    scopePath: [],
    stageNames: [],
    status: "idle",
    tokens: 0,
    costUsd: 0,
    startedAt: at(0),
    updatedAt: at(0),
  },
  {
    id: "sess-builder",
    workerName: "builder",
    parentSessionId: "sess-root",
    scopePath: [],
    stageNames: ["build"],
    latestRunId: "r1",
    status: "idle",
    tokens: 10,
    costUsd: 0.01,
    startedAt: at(0),
    updatedAt: at(6),
  },
  {
    id: "sess-reviewer",
    workerName: "reviewer",
    parentSessionId: "sess-root",
    scopePath: [],
    stageNames: ["review"],
    latestRunId: "r2",
    status: "idle",
    tokens: 5,
    costUsd: 0.005,
    startedAt: at(6),
    updatedAt: at(16),
  },
];

function taskSource(): Extract<ChatSource, { kind: "task" }> {
  const detail: BlueprintRunDetailResponse = {
    task,
    runs,
    gates: [gate],
    events,
    scores: [],
    sessions,
  };
  return {
    kind: "task",
    detail,
    steps: new Map(
      runs.map((record) => [record.id, { run: record, messages: [], eventsCount: 0 }]),
    ),
  };
}

const texts = (source: ChatSource, sessionId?: string) =>
  buildChat(source, undefined, sessionId)
    .turns.flatMap((turn) => turn.activity.filter((item) => item.kind === "text").map((item) => item.text));

describe("task sessions in the chat", () => {
  test("the overview shows every worker's work and lists the sessions", () => {
    const chat = buildChat(taskSource());
    expect(texts(taskSource())).toEqual(["builder summary", "reviewer summary"]);
    expect(chat.sessions?.map((session) => session.id)).toEqual([
      "sess-root",
      "sess-builder",
      "sess-reviewer",
    ]);
    expect(chat.sessionId).toBeUndefined();
    expect(chat.gates).toHaveLength(1);
  });

  test("a session view shows only that worker's conversation and its gates", () => {
    const chat = buildChat(taskSource(), undefined, "sess-builder");
    expect(texts(taskSource(), "sess-builder")).toEqual(["builder summary"]);
    expect(chat.sessionId).toBe("sess-builder");
    expect(chat.sessionWorker).toBe("builder");
    expect(chat.runs.map((record) => record.id)).toEqual(["r1"]);
    expect(chat.gates).toHaveLength(0);
    expect(chat.followUpRunId).toBe("r1");

    const reviewChat = buildChat(taskSource(), undefined, "sess-reviewer");
    expect(texts(taskSource(), "sess-reviewer")).toEqual(["reviewer summary"]);
    expect(reviewChat.gates.map((record) => record.id)).toEqual(["g1"]);
    expect(reviewChat.runs.map((record) => record.id)).toEqual(["r2"]);
  });
});

test("the foreman session shows ad-hoc questions even though the stage run asked them", () => {
  const source = taskSource();
  source.detail.gates = [
    ...source.detail.gates,
    {
      ...gate,
      id: "q1",
      runId: "r1",
      gateName: "question",
      kind: "question",
      stageName: "build",
      prompt: "Which test command should I run?",
      status: "answered",
      responseAnswer: "revise",
      responseNote: "Run bun test",
    },
  ];
  const rootChat = buildChat(source, undefined, "sess-root");
  expect(rootChat.gates.map((record) => record.id)).toContain("q1");
  const builderChat = buildChat(source, undefined, "sess-builder");
  expect(builderChat.gates.map((record) => record.id)).toContain("q1");
});
