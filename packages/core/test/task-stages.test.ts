import { describe, expect, test } from "bun:test";
import type { RunRecord } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import { buildBlueprintGraph, listTaskAgents, summarizeTaskStages } from "../src/index.ts";

function runs(...visits: Array<string | [stage: string, status: RunRecord["status"]]>): RunRecord[] {
  return visits.map((visit, index) => {
    const [stageName, status] = typeof visit === "string" ? [visit, "succeeded" as const] : visit;
    return {
      id: `r${index}`,
      taskId: "t1",
      scopePath: stageName === "plan" ? [] : ["build"],
      stageName,
      workerName: "implementer",
      harnessType: "mock",
      status,
      startedAt: new Date(Date.UTC(2026, 11, 24, 10, index)).toISOString(),
    };
  });
}
const summarize = (...visits: Parameters<typeof runs>) =>
  summarizeTaskStages(runs(...visits)).map(({ name, visits, sentBackBy }) =>
    [name, visits, sentBackBy].filter((part) => part !== undefined),
  );

describe("summarizeTaskStages", () => {
  test("keeps one entry per stage, with its group and its latest run", () => {
    const stages = summarizeTaskStages(runs("plan", "code", "review", ["code", "running"]));
    expect(stages.map((stage) => stage.name)).toEqual(["plan", "code", "review"]);
    expect(stages[1]).toEqual({
      name: "code",
      scopePath: ["build"],
      runId: "r3",
      status: "running",
      startedAt: "2026-12-24T10:03:00.000Z",
      visits: 2,
      sentBackBy: "review",
    });
  });

  test("a stage repeated after an approval wasn't sent back by another stage", () => {
    expect(summarize("plan", "plan")).toEqual([["plan", 2]]);
  });

  test("going forward again after a send-back isn't a send-back", () => {
    expect(summarize("code", "review", "code", "review")).toEqual([
      ["code", 2, "review"],
      ["review", 2],
    ]);
  });

  test("trying again after a failure isn't another visit", () => {
    expect(summarize("plan", ["code", "failed"], ["code", "cancelled"], "code")).toEqual([
      ["plan", 1],
      ["code", 1],
    ]);
    expect(summarize("code", "review", ["code", "failed"], "code")).toEqual([
      ["code", 2, "review"],
      ["review", 1],
    ]);
  });
});

test("the last stages of a group link to what follows the group", () => {
  const leaf = (
    name: string,
    to: ResolvedBlueprintStage["to"],
    displayName?: string,
  ): ResolvedBlueprintStage => ({
    kind: "leaf",
    name,
    displayName,
    worker: "w",
    prompt: name,
    gates: [],
    to,
  });
  const group = (
    name: string,
    stages: ResolvedBlueprintStage[],
    to: ResolvedBlueprintStage["to"],
  ): ResolvedBlueprintStage => ({
    kind: "scope",
    name,
    worker: "w",
    start: [{ stage: stages[0]!.name }],
    stages: Object.fromEntries(stages.map((stage) => [stage.name, stage])),
    gates: [],
    to,
  });
  const stages = [
    group(
      "outer",
      [
        group(
          "inner",
          [leaf("code", [{ stage: "end", when: "It passed." }], "Write the code")],
          [{ stage: "end" }],
        ),
      ],
      [{ stage: "release", when: "It is approved." }, { stage: "end" }],
    ),
    leaf("release", [{ stage: "end" }]),
  ];
  const { nodes, edges } = buildBlueprintGraph({
    foreman: "w",
    workers: {},
    blueprint: {
      worker: "w",
      start: [{ stage: "outer" }],
      stages: Object.fromEntries(stages.map((stage) => [stage.name, stage])),
    },
  } as unknown as CompiledFactory);

  expect(nodes.find((node) => node.id === "code")?.displayName).toBe("Write the code");
  expect(nodes.find((node) => node.id === "release")).not.toHaveProperty("displayName");
  expect(edges.filter((edge) => edge.source === "code")).toMatchObject([
    { target: "release", when: "It passed. It is approved.", conditional: true },
    { target: "__end__", when: "It passed.", conditional: true },
  ]);
  expect(edges.filter((edge) => edge.source === "outer").map((edge) => edge.target)).toEqual(
    expect.arrayContaining(["release", "__end__"]),
  );
  expect(new Set(edges.map((edge) => edge.id)).size).toBe(edges.length);
});

test("listTaskAgents names each agent and model once, oldest first", () => {
  const [plan, code, review, handoff] = runs("plan", "code", "review", "handoff");
  const codex = { harnessType: "codex", model: "gpt-5-codex" };
  const claude = { harnessType: "claude-code", reportedModel: "claude-opus-4-6" };
  expect(
    listTaskAgents([{ ...plan!, ...claude }, { ...code!, ...codex }, { ...review!, ...claude }, handoff!]),
  ).toEqual([claude, codex, { harnessType: "mock" }]);
  expect(listTaskAgents([{ ...plan!, ...codex }, { ...handoff!, inputs: { hasNoAgent: true } }])).toEqual([codex]);
  expect(listTaskAgents([])).toEqual([]);
});
