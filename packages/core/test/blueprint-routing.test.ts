import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  compileFactory,
  type BlueprintEdge,
  type ResolvedBlueprintStage,
} from "@deepagentsdk/factory-spec";
import { DeterministicBlueprintEvaluator } from "../src/evaluator.ts";
import { findSendBackEdges, isSendBack } from "../src/gate-answers.ts";
import { BlueprintOrchestrator } from "../src/index.ts";

function makeStage(to: BlueprintEdge[], gates = ["signoff"]): ResolvedBlueprintStage {
  return {
    kind: "leaf",
    name: "review",
    worker: "builder",
    prompt: "Review it.",
    gates: gates.map((name) => ({ name, prompt: name, outputs: "" })),
    to,
  };
}

describe("isSendBack", () => {
  test.each(["revise", "Revise.", "changes requested", "needs-changes", "rejected", "DENIED", "no"])(
    "'%s' asks for the work to be done again",
    (answer) => expect(isSendBack(answer, [{ stage: "ship" }])).toBe(true),
  );

  test.each(["approved", "yes", "option b", "looks fine", ""])("'%s' doesn't", (answer) =>
    expect(isSendBack(answer, [{ stage: "ship" }])).toBe(false),
  );

  test("'no' is an ordinary answer when a condition asks for it", () => {
    expect(isSendBack("no", [{ stage: "ship", when: "The answer is 'no'." }])).toBe(false);
  });
});

describe("findSendBackEdges", () => {
  const find = (to: BlueprintEdge[], gateName = "signoff", gates?: string[]) =>
    findSendBackEdges(makeStage(to, gates), { gateName, responseAnswer: "revise" }).map(
      ({ stage }) => stage,
    );

  test("one plain next stage means the stage runs again", () => {
    expect(find([{ stage: "ship" }])).toEqual(["review"]);
  });

  test("a condition for it wins, wherever it leads", () => {
    const approved = { stage: "ship", when: "The answer is 'approved'." };
    expect(find([approved, { stage: "plan", when: "The answer is 'revise'." }])).toEqual(["plan"]);
    expect(find([approved, { stage: "plan", when: "Changes were requested." }])).toEqual(["plan"]);
    expect(find([approved, { stage: "plan" }])).toEqual(["plan"]);
  });

  test("a condition that is only about something else doesn't let the work through", () => {
    expect(find([{ stage: "ship", when: "The tests pass." }, { stage: "docs" }])).toEqual(["review"]);
    expect(find([{ stage: "ship", when: "No further changes needed." }])).toEqual(["review"]);
  });

  test("a condition about another approval doesn't count", () => {
    const to = [
      { stage: "rewrite", when: "legal said 'revise'." },
      { stage: "harden", when: "security said 'revise'." },
      { stage: "ship" },
    ];
    expect(find(to, "security", ["security", "legal"])).toEqual(["harden"]);
    expect(find(to, "legal", ["security", "legal"])).toEqual(["rewrite"]);
  });
});

describe("DeterministicBlueprintEvaluator", () => {
  const choose = async (
    edges: BlueprintEdge[],
    stageOutputsSummary: string,
    answers: Record<string, string> = {},
  ) => {
    const decision = await new DeterministicBlueprintEvaluator().evaluateTransition({
      taskPrompt: "Do the thing",
      stage: { name: "review" },
      edges,
      stageOutputsSummary,
      gateAnswers: Object.fromEntries(
        Object.entries(answers).map(([name, answer]) => [name, { answer }]),
      ),
    });
    return decision.nextStage;
  };

  test("the condition that fits best wins, and the first one on a tie", async () => {
    const edges = [
      { stage: "ship", when: "Every test passed." },
      { stage: "fix", when: "Some tests broke." },
    ];
    expect(await choose(edges, "Two tests broke.")).toBe("fix");
    expect(await choose(edges, "Every test passed.")).toBe("ship");
    const tie = [
      { stage: "first", when: "Database" },
      { stage: "second", when: "Database" },
    ];
    expect(await choose(tie, "The database changed.")).toBe("first");
  });

  test("an edge without a condition ends the list", async () => {
    const edges = [
      { stage: "fix", when: "Tests broke." },
      { stage: "ship" },
      { stage: "never", when: "Everything finished." },
    ];
    expect(await choose(edges, "Everything finished.")).toBe("ship");
  });

  test("an answer that isn't a plain approval decides before one that is", async () => {
    const edges = [
      { stage: "ship", when: "Someone 'approved' it." },
      { stage: "stage", when: "The rollout is 'gradual'." },
    ];
    expect(await choose(edges, "", { signoff: "approved", rollout: "gradual" })).toBe("stage");
  });
});

describe("nested groups", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  test("finishing several groups at once asks for each one's approval, innermost first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-routing-"));
    dirs.push(dir);
    for (const [worker, role] of [["foreman", "workerRole: foreman\n"], ["lead", ""], ["builder", ""]] as const) {
      mkdirSync(join(dir, "workers", worker), { recursive: true });
      writeFileSync(
        join(dir, "workers", worker, "worker.md"),
        `---\ndescription: A worker.\n${role}---\nWork.\n`,
      );
    }
    writeFileSync(
      join(dir, "factory.yaml"),
      `
schemaVersion: "0.2.0"
name: nested
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: outer }
  stages:
    outer:
      worker: lead
      start: { to: inner }
      stages:
        inner:
          worker: builder
          start: { to: code }
          stages:
            code: { worker: builder, prompt: Write it., to: end }
          gates:
            inner-ok: { prompt: Inner?, outputs: "'approved' or 'revise'" }
          to: end
      gates:
        outer-ok: { prompt: Outer?, outputs: "'approved' or 'revise'" }
      to: ship
    ship: { worker: builder, prompt: Ship it., to: end }
`,
    );
    const compiled = compileFactory(dir);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled));
    const store = new SqliteStateStore(join(dir, "state.db"));
    // A new one for each step, because an answer can come from another process.
    const makeOrchestrator = () =>
      new BlueprintOrchestrator({
        stateStore: store,
        artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
        sandboxProvider: new LocalSandboxProvider(),
        secretProvider: new EnvSecretProvider({}),
        harnesses: { mock: new MockHarnessAdapter() },
        forceHarnessType: "mock",
      });

    const task = await makeOrchestrator().startTask(compiled.factory, { prompt: "Do it" });
    let outcome = await makeOrchestrator().runUntilBlocked(task.id);
    const asked: string[] = [];
    for (const answer of ["approved", "revise", "approved", "approved"]) {
      const gate = outcome.openGate!;
      asked.push(gate.gateName);
      await makeOrchestrator().respondToGate(gate.id, { answer });
      outcome = await makeOrchestrator().runUntilBlocked(task.id);
    }
    expect(asked).toEqual(["inner-ok", "outer-ok", "inner-ok", "outer-ok"]);
    expect(outcome.task.status).toBe("completed");
    const stages = (await store.listRunsForBlueprintRun(task.id)).map((run) => run.stageName);
    expect(stages).toEqual(["code", "code", "ship"]);
    store.close();
  });
});
