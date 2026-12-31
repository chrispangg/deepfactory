import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanUp,
  createHost,
  DATABASES,
  LEASE_SEC,
  waitFor,
  type Host,
  type Server,
} from "./blueprint-host.ts";

/** These tests start and kill real `deepfactory serve` processes with room for only a few agents. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const FACTORY = `
schemaVersion: "0.2.0"
name: waiting-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code:
      worker: builder
      prompt: Write it.
      to: ship
    ship:
      worker: foreman
      prompt: Ship it.
      to: end
`;

const count = (host: Host, stage: string) => host.started().filter((s) => s === stage).length;

const waitInLine = (server: Server, blueprintRunId: string) =>
  waitFor("the stage to stand in line", async () => {
    const [run] = await server.listRuns(blueprintRunId);
    return run?.status === "queued" && run;
  });

describe.each(DATABASES)("Blueprint stages on a busy server (%s)", (database) => {
  const hostTest = (name: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);

  for (const concurrency of [1, 2]) {
    hostTest(`wait for one of ${concurrency} places, and all finish`, async (host) => {
      host.hold("code");
      const server = await host.serve({ concurrency });
      const taskIds = [await server.start(), await server.start(), await server.start()];
      await host.waitForStage("code", concurrency);
      await Bun.sleep(LEASE_SEC * 1000 + 500);
      expect(count(host, "code")).toBe(concurrency);
      const statuses = await Promise.all(
        taskIds.map(async (id) => (await server.listRuns(id)).map((run) => run.status)),
      );
      expect(statuses.flat().filter((status) => status === "queued")).toHaveLength(3 - concurrency);

      host.release("code");
      for (const blueprintRunId of taskIds) {
        expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
        expect(host.pushedWork(blueprintRunId)).toEqual(["code", "ship"]);
      }
      const runs = (await Promise.all(taskIds.map((id) => server.listRuns(id)))).flat();
      // A stage's time counts from when it got its place, not from when it began to wait.
      for (const run of runs) {
        const working = runs.filter((r) => r.startedAt <= run.startedAt && r.finishedAt! > run.startedAt);
        expect(working.length).toBeLessThanOrEqual(concurrency);
      }
    });
  }

  hostTest("keep their place in the Blueprint when the server crashes while they wait", async (host) => {
    host.hold("code");
    const first = await host.serve({ concurrency: 1 });
    const working = await first.start();
    await host.waitForStage("code");
    const waiting = [await first.start(), await first.start()];
    const waitingRuns = await Promise.all(waiting.map((id) => waitInLine(first, id)));
    await first.crash();

    // Picking tasks up after a crash has the same limit as anything else.
    const second = await host.serve({ concurrency: 1 });
    await host.waitForStage("code", 2);
    await Bun.sleep(LEASE_SEC * 1000 + 500);
    expect(count(host, "code")).toBe(2);
    host.release("code");

    for (const id of [working, ...waiting]) {
      expect((await second.waitForEnd(id)).status).toBe("completed");
    }
    for (const [index, id] of waiting.entries()) {
      const runs = await second.listRuns(id);
      expect(runs.map((run) => run.stageName)).toEqual(["code", "ship"]);
      expect(runs[0]!.id).toBe(waitingRuns[index]!.id);
    }
    expect(await second.listRuns(working)).toHaveLength(3);
  });

  hostTest("end at once when someone stops them", async (host) => {
    host.hold("code");
    const server = await host.serve({ concurrency: 1 });
    const working = await server.start();
    await host.waitForStage("code");
    const stopped = await server.start();
    await server.cancel((await waitInLine(server, stopped)).id);

    expect((await server.waitForEnd(stopped)).status).toBe("failed");
    expect(await server.listRuns(stopped)).toMatchObject([{ status: "cancelled" }]);
    host.release("code");
    expect((await server.waitForEnd(working)).status).toBe("completed");
    expect(count(host, "code")).toBe(1);
  });

  for (const ending of ["finished", "failed", "stopped"] as const) {
    hostTest(`can be replied to later, after one ${ending}`, async (host) => {
      if (ending === "failed") host.fail("code");
      if (ending === "stopped") host.hold("code");
      const server = await host.serve({ concurrency: 1 });
      const blueprintRunId = await server.start({ opensPr: false });
      await host.waitForStage("code");
      const [run] = await server.listRuns(blueprintRunId);
      if (ending === "stopped") await server.cancel(run!.id);
      const { status } = await server.waitForEnd(blueprintRunId);
      expect(status).toBe(ending === "finished" ? "completed" : "failed");
      if (ending === "failed") host.allow("code");
      if (ending === "stopped") host.release("code");

      const before = host.started().length;
      await server.replyLater(run!.id, "Blueprint Stage: reply");
      await host.waitForStage("reply");
      await server.waitForRun(run!.id, "succeeded");
      expect(host.started()).toHaveLength(before + 1);
      expect((await server.getBlueprintRun(blueprintRunId)).task.status).toBe(status);
    });
  }

  hostTest("take replies only once their task has ended", async (host) => {
    host.hold("ship");
    const server = await host.serve({ concurrency: 2 });
    const blueprintRunId = await server.start({ opensPr: false });
    await host.waitForStage("ship");
    const [run] = await server.listRuns(blueprintRunId);
    await server.replyLater(run!.id, "Blueprint Stage: reply");
    await Bun.sleep(1500);
    expect(count(host, "reply")).toBe(0);
    host.release("ship");
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    await host.waitForStage("reply");
  });
});
