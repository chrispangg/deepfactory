import { afterEach, describe, expect } from "bun:test";
import { cleanUp, DATABASES, waitFor } from "./blueprint-host.ts";
import {
  expectPushed,
  INSIDE_GROUP,
  makeParallelStageTest,
  SENT_BACK,
  THREE,
  TWO_APPROVALS,
  useOwnFiles,
} from "./parallel-stages-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)("parallel stages recovery, limits and nested groups (%s)", (database) => {
  const hostTest = makeParallelStageTest(database);

  for (const [moment, crashAt] of [
    ["before the approval opens", 'before commitBlueprintRunStep "gateName":"signoff"'],
    ["as the approval opens", 'after commitBlueprintRunStep "gateName":"signoff"'],
    ["as the approval is answered", "after answerGate revise"],
    ["as the group is sent back", 'after appendEvent "fromStage":"build"'],
  ] as const) {
    hostTest(`keep a group's approval after a crash ${moment}`, INSIDE_GROUP, async (host) => {
      useOwnFiles(host, "backend", "frontend");
      let server = await host.serve({ crashAt });
      const blueprintRunId = await server.start();
      if (moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      await server.answer(await server.waitForGate(blueprintRunId), "revise", "Use fewer colours.").catch(() => {});
      if (!moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      const again = await server.waitForGate(blueprintRunId);
      expect(host.started().sort()).toEqual(["backend", "backend", "frontend", "frontend"]);
      for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
      await server.answer(again, "approved");
      await expectPushed(host, server, blueprintRunId, {
        "backend.txt": ["backend", "backend"],
        "frontend.txt": ["frontend", "frontend"],
        "work.txt": ["ship"],
      });
    });
  }

  hostTest("count towards the stage limit, but their merge doesn't", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    const first = await host.serve({ maxSteps: 4 });
    const blueprintRunId = await first.start();
    const task = await first.waitForEnd(blueprintRunId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("Stopped before 'ship' after 4 stages");
    await first.stop();

    const second = await host.serve({ maxSteps: 5 });
    expect((await second.waitForEnd(await second.start())).status).toBe("completed");
  });

  hostTest("can be inside a group, whose approval comes after the merge", INSIDE_GROUP, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await server.answer(await server.waitForGate(blueprintRunId), "revise", "Use fewer colours.");
    await host.waitForStage("frontend", 2);
    const again = await server.waitForGate(blueprintRunId);
    for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
    await server.answer(again, "approved");
    await expectPushed(host, server, blueprintRunId, {
      "backend.txt": ["backend", "backend"],
      "frontend.txt": ["frontend", "frontend"],
      "work.txt": ["ship"],
    });
  });

  hostTest("all run again when a later stage goes back to the first", SENT_BACK, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await server.answer(await server.waitForGate(blueprintRunId), "revise", "Use fewer colours.");
    await host.waitForStage("review", 2);
    for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
    await server.answer(await server.waitForGate(blueprintRunId), "approved");
    await expectPushed(host, server, blueprintRunId, {
      "backend.txt": ["backend", "backend"],
      "frontend.txt": ["frontend", "frontend"],
      "work.txt": ["review", "review"],
    });
  });

  hostTest("don't start once the task's limit is reached", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    host.useTokens("backend", 900);
    host.useTokens("frontend", 900);
    const server = await host.serve({ concurrency: 3 });
    const blueprintRunId = await server.start({ budget: { maxTaskTokens: 1000 } });
    const task = await server.waitForEnd(blueprintRunId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("retry the task with a higher limit");
    expect(host.started()).not.toContain("ship");

    await server.retryBlueprintRun(blueprintRunId, { maxTaskTokens: 5000 });
    await expectPushed(host, server, blueprintRunId, {
      "work.txt": ["plan", "ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
      "guide.txt": ["guide"],
    });
  });

  for (const [moment, crashAt] of [
    ["before the stages are saved", 'before commitBlueprintRunStep "stageName":"backend"'],
    ["between saving two of them", 'after commitBlueprintRunStep "stageName":"backend"'],
    ["before their merge is saved", "before commitBlueprintRunStep Merged the work"],
    ["after their merge was saved", "after commitBlueprintRunStep Merged the work"],
    ["before the next stage is saved", 'before commitBlueprintRunStep "stageName":"ship"'],
  ] as const) {
    hostTest(`carry on after a crash ${moment}`, THREE, async (host) => {
      useOwnFiles(host, "backend", "frontend", "guide");
      const first = await host.serve({ crashAt });
      const blueprintRunId = await first.start();
      await first.crashed();
      const second = await host.serve();
      await expectPushed(host, second, blueprintRunId, {
        "work.txt": ["plan", "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "guide.txt": ["guide"],
      });
      expect(host.started().filter((stage) => stage === "ship")).toHaveLength(1);
      const merges = (await second.listRuns(blueprintRunId)).filter((run) => !run.stageName);
      expect(merges).toHaveLength(1);
    });
  }

  hostTest("only start again after a crash if they were interrupted", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    host.hold("frontend");
    host.hold("guide");
    const first = await host.serve();
    const blueprintRunId = await first.start();
    await host.waitForStage("frontend");
    await host.waitForStage("guide");
    await waitFor("backend to finish", async () =>
      (await first.listRuns(blueprintRunId)).some((run) => run.stageName === "backend" && run.status === "succeeded"),
    );
    await first.crash();
    host.release("frontend");
    host.release("guide");

    const second = await host.serve();
    await expectPushed(host, second, blueprintRunId, {
      "work.txt": ["plan", "ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
      "guide.txt": ["guide"],
    });
    expect(host.started().sort()).toEqual([
      ...["backend", "frontend", "frontend", "guide", "guide", "plan", "ship"],
    ]);
  });

  hostTest("keep their approvals over a crash, and ask for each once", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    const first = await host.serve();
    const blueprintRunId = await first.start();
    const [api] = await first.waitForGates(blueprintRunId, ["api"]);
    await host.waitForStage("frontend");
    await first.crash();
    host.release("frontend");

    const second = await host.serve();
    const gates = await second.waitForGates(blueprintRunId, ["api", "page"]);
    expect(gates[0]!.id).toBe(api!.id);
    for (const answered of gates) await second.answer(answered, "approved");
    await expectPushed(host, second, blueprintRunId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
    const events = await host.withStore((store) => store.listEvents({ blueprintRunId }));
    expect(events.filter(({ event }) => event.kind === "gate_opened")).toHaveLength(2);
  });

  hostTest("resolve conflicts again if a crash cut that short", THREE, async (host) => {
    host.hold("merge");
    useOwnFiles(host, "guide");
    const first = await host.serve();
    const blueprintRunId = await first.start();
    await host.waitForStage("merge");
    await first.crash();
    host.release("merge");
    const second = await host.serve();
    await expectPushed(host, second, blueprintRunId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
  });

  hostTest("retry only the merge if resolving conflicts failed", THREE, async (host) => {
    host.fail("merge");
    useOwnFiles(host, "guide");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("failed");
    host.allow("merge");
    await server.retryBlueprintRun(blueprintRunId);
    await expectPushed(host, server, blueprintRunId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
    expect(host.started().filter((stage) => stage === "backend")).toHaveLength(1);
  });
});
