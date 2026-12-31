import { afterEach, describe, expect } from "bun:test";
import { cleanUp, DATABASES, waitFor } from "./blueprint-host.ts";
import {
  expectPushed,
  GROUP_AS_BRANCH,
  makeParallelStageTest,
  THREE,
  TWO_APPROVALS,
  useOwnFiles,
} from "./parallel-stages-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)("stages that run at the same time (%s)", (database) => {
  const hostTest = makeParallelStageTest(database);

  for (const concurrency of [1, 2, 3]) {
    hostTest(`give the same result with ${concurrency} at once`, THREE, async (host) => {
      useOwnFiles(host, "backend", "frontend", "guide");
      const stages = ["backend", "frontend", "guide"];
      for (const stage of stages) host.hold(stage);
      const server = await host.serve({ concurrency });
      const blueprintRunId = await server.start();
      const working = () => host.started().filter((stage) => stages.includes(stage));
      await waitFor("the stages to start", () => working().length === concurrency);
      await Bun.sleep(300);
      expect(working()).toHaveLength(concurrency);
      for (const stage of stages) host.release(stage);

      await expectPushed(host, server, blueprintRunId, {
        "work.txt": ["plan", "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "guide.txt": ["guide"],
      });
      expect(host.started().sort()).toEqual(["backend", "frontend", "guide", "plan", "ship"]);
      for (const stage of stages) expect(host.promptFor("ship")).toContain(`${stage} finished`);

      const runs = await server.listRuns(blueprintRunId);
      expect(runs.map((run) => run.status)).toEqual(Array(6).fill("succeeded"));
      expect(runs.at(-2)).toMatchObject({
        outputs: { summary: "Merged the work of 'backend', 'frontend' and 'guide'." },
      });
      expect(runs.at(-2)!.stageName).toBeUndefined();
      expect(runs.at(-2)!.inputs!.hasNoAgent).toBe(true);
    });
  }

  hostTest("work without a repository", THREE, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start({ hasRepo: false });
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.started().sort()).toEqual(["backend", "frontend", "guide", "plan", "ship"]);
    expect(host.promptFor("ship")).toContain("frontend finished");
  });

  hostTest("wait for their approvals on their own, answered in any order", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    // With one slot, the page can only be built if the waiting stage gave its slot back.
    const server = await host.serve({ concurrency: 1 });
    const blueprintRunId = await server.start();
    const [api] = await server.waitForGates(blueprintRunId, ["api"]);
    await host.waitForStage("frontend");
    expect((await server.getBlueprintRun(blueprintRunId)).task.status).toBe("running");
    host.release("frontend");

    const [, page] = await server.waitForGates(blueprintRunId, ["api", "page"]);
    const waiting = await waitFor("the task to wait", async () => {
      const item = await server.getBlueprintRun(blueprintRunId);
      return item.task.status === "waiting_on_gate" && item;
    });
    expect(waiting.openGate!.id).toBe(api!.id);

    await server.answer(page!, "approved");
    await server.waitForGates(blueprintRunId, ["api"]);
    expect(host.started()).toEqual(["backend", "frontend"]);
    await server.answer(api!, "approved");
    await expectPushed(host, server, blueprintRunId, {
      "work.txt": ["ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
    });
  });

  hostTest("repeat on their own when one is sent back", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    const [api] = await server.waitForGates(blueprintRunId, ["api"]);
    await server.answer(api!, "revise", "Use fewer queries.");
    await host.waitForStage("backend", 2);
    expect(host.promptFor("backend")).toContain("Use fewer queries.");
    host.release("frontend");

    for (const answered of await server.waitForGates(blueprintRunId, ["api", "page"])) {
      await server.answer(answered, "approved");
    }
    await expectPushed(host, server, blueprintRunId, {
      "backend.txt": ["backend", "backend"],
      "frontend.txt": ["frontend"],
    });
    expect(host.started().filter((stage) => stage === "frontend")).toHaveLength(1);
    expect(host.promptFor("ship")).not.toContain("Use fewer queries.");
  });

  hostTest("tell the app at once when one needs an approval", TWO_APPROVALS, async (host) => {
    host.hold("frontend");
    const server = await host.serve();
    const stream = await fetch(`${server.url}/api/events/stream`);
    const blueprintRunId = await server.start();
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!/event: gate_opened\ndata: .*"gateName":"api".*\n/.test(seen)) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The stream ended");
      seen += decoder.decode(value);
    }
    await reader.cancel();
    expect((await server.getBlueprintRun(blueprintRunId)).task.status).toBe("running");
  });

  hostTest("can be inspected and answered from the CLI", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    expect(await host.cli("inspect", host.factory)).toContain("At the same time: backend, frontend");
    const run = JSON.parse(await host.cli("run", "Do it", host.factory, "--json"));
    expect(run.openGates.map((gate: { gateName: string }) => gate.gateName).sort()).toEqual(["api", "page"]);
    expect(run.openGate.id).toBe(run.openGates[0].id);

    const [first, second] = run.openGates;
    const dir = ["--dir", host.factory];
    const answered = await host.cli("gate", "respond", first.id, "--answer", "approved", ...dir);
    expect(answered).toContain(`paused on gate ${second.id}`);
    expect(answered).not.toContain(`paused on gate ${first.id}`);
    const done = await host.cli("gate", "respond", second.id, "--answer", "approved", ...dir);
    expect(done).toContain("status=completed");
  });

  for (const [name, blueprint, first] of [
    ["at the start of a task", TWO_APPROVALS, []],
    ["after another stage", THREE, ["plan"]],
  ] as const) {
    hostTest(`merge when the base branch moves on between them, ${name}`, blueprint, async (host) => {
      useOwnFiles(host, "backend", "frontend", "guide");
      host.hold("backend");
      const server = await host.serve({ concurrency: 1 });
      const blueprintRunId = await server.start();
      await host.waitForStage("backend");
      host.commitToMain("README.md", "hello again\n");
      host.commitToMain("new.txt", "new\n");
      host.release("backend");
      if (first.length === 0) {
        for (const answered of await server.waitForGates(blueprintRunId, ["api", "page"])) {
          await server.answer(answered, "approved");
        }
      }
      await expectPushed(host, server, blueprintRunId, {
        "work.txt": [...first, "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "README.md": ["hello again"],
        "new.txt": ["new"],
      });
      expect(host.started()).not.toContain("merge");
      const { gitOutcome } = (await server.listRuns(blueprintRunId)).at(-1)!;
      expect(gitOutcome!.filesChanged).toBe(blueprint === THREE ? 4 : 3);
    });
  }

  hostTest("have an agent resolve what conflicts", THREE, async (host) => {
    useOwnFiles(host, "guide");
    host.say("backend", 1, "Added the API");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await expectPushed(host, server, blueprintRunId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
    const prompt = host.promptFor("merge");
    expect(prompt).toContain("Added the API");
    expect(prompt).toContain("- work.txt: ");
    expect(prompt).toContain("Found while merging 'frontend'.");
    expect(host.promptFor("ship")).toContain("merge finished");
    expect(host.forge.opened[0]!.description).not.toContain("Unresolved conflicts");
    const merge = (await server.listRuns(blueprintRunId)).at(-2)!;
    expect(merge.workerName).toBe("foreman");
  });

  hostTest("say so in the pull request when conflicts are left", THREE, async (host) => {
    useOwnFiles(host, "guide");
    host.leaveConflicts();
    const server = await host.serve();
    const blueprintRunId = await server.start();
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    const { description } = host.forge.opened[0]!;
    expect(description).toContain("### Unresolved conflicts\n\nA merge left conflicts that aren't resolved.");
    expect(description).toContain("Files with conflict markers: work.txt.");
    const merge = (await server.listRuns(blueprintRunId)).at(-2)!;
    const events = await host.withStore((store) => store.listEvents({ runId: merge.id }));
    const warning = events
      .map(({ event }) => event)
      .find((event) => event.kind === "error" && event.code === "CONFLICTS_NOT_RESOLVED");
    expect(warning).toMatchObject({ fatal: false });
    expect(JSON.stringify(warning)).toContain("If you start a new run to resolve them, name these files.");
    expect(JSON.stringify(warning)).not.toContain("Reply to");
  });

  hostTest("finish when one fails, and only that one is retried", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    host.fail("frontend");
    host.hold("guide");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await host.waitForStage("guide");
    await waitFor("the failure", async () =>
      (await server.listRuns(blueprintRunId)).some((run) => run.stageName === "frontend" && run.status === "failed"),
    );
    expect((await server.getBlueprintRun(blueprintRunId)).task.status).toBe("running");
    host.release("guide");
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("failed");
    expect(host.started()).not.toContain("ship");

    host.allow("frontend");
    await server.retryBlueprintRun(blueprintRunId);
    await expectPushed(host, server, blueprintRunId, {
      "work.txt": ["plan", "ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
      "guide.txt": ["guide"],
    });
    expect(host.started().sort()).toEqual(["backend", "frontend", "frontend", "guide", "plan", "ship"]);
  });

  hostTest("can be retried while another waits for an approval", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.fail("backend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    const page = await server.waitForGate(blueprintRunId);
    expect(page.gateName).toBe("page");

    host.allow("backend");
    await server.retryBlueprintRun(blueprintRunId);
    const gates = await server.waitForGates(blueprintRunId, ["api", "page"]);
    expect(gates[1]!.id).toBe(page.id);
    for (const answered of gates) await server.answer(answered, "approved");
    await expectPushed(host, server, blueprintRunId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
  });

  hostTest("fail once the approval is answered if another failed", TWO_APPROVALS, async (host) => {
    host.fail("backend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await server.answer(await server.waitForGate(blueprintRunId), "approved");
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("failed");
    expect(host.started().sort()).toEqual(["backend", "frontend"]);
  });

  hostTest("stop together, and a retry opens every approval again", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    const before = await server.waitForGates(blueprintRunId, ["api", "page"]);
    await server.waitForGate(blueprintRunId);
    await server.stopBlueprintRun(blueprintRunId);
    expect((await server.getBlueprintRun(blueprintRunId)).openGates).toEqual([]);

    await server.retryBlueprintRun(blueprintRunId);
    const after = await server.waitForGates(blueprintRunId, ["api", "page"]);
    expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
    for (const answered of after) await server.answer(answered, "approved");
    await expectPushed(host, server, blueprintRunId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
  });

  hostTest("stop together while they work", THREE, async (host) => {
    for (const stage of ["backend", "frontend", "guide"]) host.hold(stage);
    const server = await host.serve();
    const blueprintRunId = await server.start();
    for (const stage of ["backend", "frontend", "guide"]) await host.waitForStage(stage);
    await server.stopBlueprintRun(blueprintRunId);
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("cancelled");
    await waitFor("every run to end", async () =>
      (await server.listRuns(blueprintRunId)).slice(1).every((run) => run.status === "cancelled"),
    );
    await waitFor("the sandboxes to go", () => host.sandboxes().length === 0);
  });

  hostTest("can be groups, whose later stages build on their own work", GROUP_AS_BRANCH, async (host) => {
    host.writeTo("code", "code.txt");
    host.writeTo("check", "code.txt");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    await expectPushed(host, server, blueprintRunId, { "code.txt": ["code", "check"], "work.txt": ["guide"] });
    const merge = (await server.listRuns(blueprintRunId)).at(-1)!;
    expect(merge.gitOutcome?.prUrl).toBe("http://forge.test/mr/1");
    const { description } = host.forge.opened[0]!;
    for (const text of ["#### build", "check finished", "#### guide", "guide finished"]) {
      expect(description).toContain(text);
    }
  });

  hostTest("retry a later stage of a group from that group's own work", GROUP_AS_BRANCH, async (host) => {
    host.writeTo("code", "code.txt");
    host.writeTo("check", "code.txt");
    host.fail("check");
    const server = await host.serve();
    const blueprintRunId = await server.start();
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("failed");
    host.allow("check");
    await server.retryBlueprintRun(blueprintRunId);
    await expectPushed(host, server, blueprintRunId, { "code.txt": ["code", "check"], "work.txt": ["guide"] });
    const stages = (await server.listRuns(blueprintRunId)).map((run) => run.stageName ?? "merge");
    expect(stages.sort()).toEqual(["check", "check", "code", "guide", "merge"]);
  });
});
