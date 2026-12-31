import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DATABASES, type Host } from "./blueprint-host.ts";

/** These tests check, on real `deepfactory serve` processes, that a Blueprint's text is followed. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const factory = (blueprint: string) => `
schemaVersion: "0.2.0"
name: approvals-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
${blueprint}`;

const TWO_APPROVALS = factory(`
  start: { to: review }
  stages:
    review:
      worker: builder
      prompt: Review it.
      gates:
        security: { prompt: Is it safe?, outputs: "'approved' or 'revise'" }
        legal: { prompt: Is it legal?, outputs: "'approved' or 'revise'" }
      to: ship
    ship: { worker: builder, prompt: Ship it., to: end }
`);

const GROUP_APPROVAL = factory(`
  start: { to: build }
  stages:
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      gates:
        signoff: { prompt: Is the build good?, outputs: "'approved' or 'revise'" }
      to: ship
    ship: { worker: builder, prompt: Ship it., to: end }
`);

const CONDITIONAL_STARTS = factory(`
  start:
    to:
      - { stage: feature, when: The task asks for a new feature. }
      - { stage: repair, when: The task reports a crash. }
  stages:
    feature: { worker: builder, prompt: Build it., to: end }
    repair:
      worker: builder
      start:
        to:
          - { stage: frontend, when: The crash is in the browser. }
          - { stage: backend, when: The crash is in the database. }
      stages:
        frontend: { worker: builder, prompt: Fix the page., to: end }
        backend: { worker: builder, prompt: Fix the query., to: end }
      to: end
`);

const CONDITIONAL_GROUP_EXIT = factory(`
  start: { to: build }
  stages:
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      to:
        - { stage: ship, when: Every test passed. }
        - { stage: build, when: Some tests broke. }
    ship: { worker: builder, prompt: Ship it., to: end }
`);

/** Picks the condition that is true of the text it was given, as a model would. */
const TRUE_CONDITIONS: Array<[condition: string, isTrue: RegExp]> = [
  ["The task reports a crash.", /Task Prompt:.*crash/i],
  ["The crash is in the database.", /Task Prompt:.*database/i],
  ["Some tests broke.", /Summary:\n.*broke/i],
  ["Every test passed.", /Summary:\n.*passed/i],
];

function answerAsModel(prompt: string): object {
  for (const [condition, isTrue] of TRUE_CONDITIONS) {
    const edge = prompt.split("\n").find((line) => line.includes(`when="${condition}"`));
    if (edge && isTrue.test(prompt)) {
      return { nextStage: /stage="([^"]+)"/.exec(edge)![1], reason: "It is true." };
    }
  }
  throw new Error(`No condition is true: ${prompt}`);
}

const EVALUATORS = { keywords: undefined, model: answerAsModel };

describe.each(DATABASES)("approvals and conditions in a Blueprint (%s)", (database) => {
  const hostTest = (name: string, blueprint: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: blueprint, database })), TEST_TIMEOUT_MS);

  hostTest("every approval on a stage is asked for, in order", TWO_APPROVALS, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start();

    const security = await server.waitForGate(blueprintRunId);
    expect(security).toMatchObject({ stageName: "review", gateName: "security" });
    await server.answer(security, "approved");

    const legal = await server.waitForGate(blueprintRunId);
    expect(legal).toMatchObject({ stageName: "review", gateName: "legal", runId: security.runId });
    expect(host.started()).toEqual(["review"]);
    await server.answer(legal, "approved");

    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started()).toEqual(["review", "ship"]);
    expect((await server.listRuns(blueprintRunId)).map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
    expect(host.forge.opened).toHaveLength(1);
  });

  hostTest("'revise' with one plain next stage does the stage again", TWO_APPROVALS, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await server.answer(await server.waitForGate(blueprintRunId), "revise", "Check the login page.");

    const again = await server.waitForGate(blueprintRunId);
    expect(again.gateName).toBe("security");
    expect(host.started()).toEqual(["review", "review"]);
    expect(host.promptFor("review")).toContain("Check the login page.");
    await server.answer(again, "approved");

    const legal = await server.waitForGate(blueprintRunId);
    await server.answer(legal, "revise", "Add the licence.");
    expect((await server.waitForGate(blueprintRunId)).gateName).toBe("security");
    expect(host.promptFor("review")).toContain("Add the licence.");
    expect(host.started()).toEqual(["review", "review", "review"]);
  });

  hostTest("an approval on a group is asked for once its stages finish", GROUP_APPROVAL, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start();

    const first = await server.waitForGate(blueprintRunId);
    expect(first).toMatchObject({ stageName: "build", gateName: "signoff" });
    expect(host.started()).toEqual(["code", "check"]);
    await server.answer(first, "revise", "Use fewer queries.");

    const second = await server.waitForGate(blueprintRunId);
    expect(second.gateName).toBe("signoff");
    expect(host.started()).toEqual(["code", "check", "code", "check"]);
    expect(host.promptFor("code")).toContain("Use fewer queries.");
    await server.answer(second, "approved");

    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started()).toEqual(["code", "check", "code", "check", "ship"]);
    expect(host.promptFor("ship")).not.toContain("Use fewer queries.");
  });

  hostTest("a task started inside a group still needs the group's approval", GROUP_APPROVAL, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start({ startStage: "check" });
    const gate = await server.waitForGate(blueprintRunId);
    expect(gate.stageName).toBe("build");
    await server.answer(gate, "approved");
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started()).toEqual(["check", "ship"]);
  });

  hostTest("the CLI lists and answers every approval", TWO_APPROVALS, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await server.waitForGate(blueprintRunId);
    for (const gateName of ["security", "legal"]) {
      const gates = JSON.parse(await host.cli("gate", "list", "--json")) as Array<{ id: string }>;
      expect(gates).toEqual([expect.objectContaining({ blueprintRunId, stageName: "review", gateName })]);
      const output = await host.cli("gate", "respond", gates[0]!.id, "--answer", "approved");
      if (gateName === "security") expect(output).toContain("(legal): Is it legal?");
    }
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started()).toEqual(["review", "ship"]);
  });

  describe.each(["keywords", "model"] as const)("when conditions are judged by %s", (evaluator) => {
    const conditionTest = (name: string, blueprint: string, run: (host: Host) => Promise<void>) =>
      test(
        name,
        async () =>
          run(await createHost({ factory: blueprint, database, model: EVALUATORS[evaluator] })),
        TEST_TIMEOUT_MS,
      );

    conditionTest("conditions on a start choose the stage", CONDITIONAL_STARTS, async (host) => {
      const server = await host.serve();
      const blueprintRunId = await server.start({ prompt: "Fix the crash in the database" });
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.started()).toEqual(["backend"]);
    });

    conditionTest("conditions on leaving a group see its result", CONDITIONAL_GROUP_EXIT, async (host) => {
      host.say("check", 1, "Two tests broke.");
      host.say("check", 2, "Every test passed.");
      const server = await host.serve();
      const blueprintRunId = await server.start();
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.started()).toEqual(["code", "check", "code", "check", "ship"]);
    });
  });

  for (const [moment, crashAt] of [
    ["before the second approval opens", 'before commitBlueprintRunStep "gateName":"legal"'],
    ["as the second approval opens", 'after commitBlueprintRunStep "gateName":"legal"'],
  ] as const) {
    hostTest(`a crash ${moment} asks for it once`, TWO_APPROVALS, async (host) => {
      const first = await host.serve({ crashAt });
      const blueprintRunId = await first.start();
      await first.answer(await first.waitForGate(blueprintRunId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      const legal = await second.waitForGate(blueprintRunId);
      expect(legal.gateName).toBe("legal");
      await second.answer(legal, "approved");
      expect((await second.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.started()).toEqual(["review", "ship"]);
      const gates = await host.withStore((store) => store.listGatesForBlueprintRun(blueprintRunId));
      expect(gates.map((gate) => gate.gateName)).toEqual(["security", "legal"]);
    });
  }

  for (const [moment, crashAt] of [
    ["before a group's approval opens", 'before commitBlueprintRunStep "gateName":"signoff"'],
    ["as a group's approval opens", 'after commitBlueprintRunStep "gateName":"signoff"'],
    ["as a group's approval is answered", "after answerGate revise"],
    ["as a group is sent back", 'after appendEvent "fromStage":"build"'],
    ["before a sent-back group starts again", 'before commitBlueprintRunStep "previousRunId":"run.*"stageName":"code"'],
    ["as a sent-back group starts again", 'after commitBlueprintRunStep "previousRunId":"run.*"stageName":"code"'],
  ] as const) {
    hostTest(`a crash ${moment} keeps the approval and its note`, GROUP_APPROVAL, async (host) => {
      let server = await host.serve({ crashAt });
      const blueprintRunId = await server.start();
      if (moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      const gate = await server.waitForGate(blueprintRunId);
      await server.answer(gate, "revise", "Use fewer queries.").catch(() => {});
      if (!moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      const again = await server.waitForGate(blueprintRunId);
      expect(host.started()).toEqual(["code", "check", "code", "check"]);
      expect(host.promptFor("code")).toContain("Use fewer queries.");
      await server.answer(again, "approved");
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.started().at(-1)).toBe("ship");
      expect(await host.withStore((store) => store.listGatesForBlueprintRun(blueprintRunId))).toHaveLength(2);
    });
  }

  hostTest("a task from before a group's approval was asked for gets asked", GROUP_APPROVAL, async (host) => {
    const first = await host.serve();
    host.hold("check");
    const blueprintRunId = await first.start();
    await host.waitForStage("check");
    await first.crash();
    host.release("check");
    await host.withStore(async (store) => {
      const task = (await store.getBlueprintRun(blueprintRunId))!;
      // Earlier versions didn't save which run came before the current stage.
      const scopeStack = task.scopeStack.map(({ previousRunId: _new, ...frame }) => frame);
      await store.updateBlueprintRun(blueprintRunId, { status: "queued" });
      await store.updateBlueprintRun(blueprintRunId, { status: "running", scopeStack });
    });

    const second = await host.serve();
    const gate = await second.waitForGate(blueprintRunId);
    expect(gate.stageName).toBe("build");
    await second.answer(gate, "approved");
    expect((await second.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started()).toEqual(["code", "check", "check", "ship"]);
  });
});
