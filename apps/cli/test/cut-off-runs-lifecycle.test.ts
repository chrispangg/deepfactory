import { afterEach, describe, expect } from "bun:test";
import { cleanUp, DATABASES, LEASE_SEC, waitFor } from "./blueprint-host.ts";
import {
  count,
  crashWhileWorking,
  makeCutOffRunTest,
  waitForEnd,
} from "./cut-off-runs-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)("a cut-off run's stops, leases and child runs (%s)", (database) => {
  const hostTest = makeCutOffRunTest(database);

  hostTest("ends when someone stops it, before or after it starts again", async (host) => {
    const runId = await crashWhileWorking(host);
    const second = await host.serve();
    await second.cancel(runId);
    expect((await waitForEnd(second, runId)).status).toBe("cancelled");
    expect(host.sandboxes()).toEqual([]);
    expect(count(host, "work")).toBe(1);

    const otherId = await second.startRun("work");
    await host.waitForStage("work", 2);
    await second.crash();
    const third = await host.serve();
    await host.waitForStage("work", 3);
    await third.cancel(otherId);
    expect((await waitForEnd(third, otherId)).status).toBe("cancelled");
    await waitFor("the sandbox to go", () => host.sandboxes().length === 0);
    expect(host.forge.requests).toBe(0);
  });

  hostTest("ends as stopped if someone had asked for that", async (host) => {
    host.hold("work");
    const first = await host.serve({ crashAt: "after requestRunCancel ." });
    const runId = await first.startRun("work");
    await host.waitForStage("work");
    await first.cancel(runId).catch(() => {});
    await first.crashed();

    const second = await host.serve();
    const run = await waitForEnd(second, runId);
    expect(run.status).toBe("cancelled");
    expect(run.errorMessage).toBeUndefined();
    expect((await second.getRun(runId)).messages).toMatchObject([{ status: "cancelled" }]);
    expect(host.sandboxes()).toEqual([]);
    expect(count(host, "work")).toBe(1);
  });

  hostTest("is left alone while another server still works on it", async (host) => {
    host.hold("work");
    const first = await host.serve();
    const second = await host.serve();
    const runId = await first.startRun("work");
    await host.waitForStage("work");
    await Bun.sleep(LEASE_SEC * 2_000);
    expect(count(host, "work")).toBe(1);
    host.release("work");
    expect((await waitForEnd(second, runId)).status).toBe("succeeded");
    expect(host.forge.opened).toHaveLength(1);
  });

  hostTest("is taken over from a server that froze, which then changes nothing", async (host) => {
    host.hold("work");
    const first = await host.serve();
    const runId = await first.startRun("work");
    await host.waitForStage("work");
    await first.pause();
    const second = await host.serve();
    await host.waitForStage("work", 2);
    first.resume();
    await Bun.sleep(LEASE_SEC * 1_000);
    expect((await second.getRun(runId)).run.status).toBe("running");
    host.release("work");

    const run = await waitForEnd(second, runId);
    await Bun.sleep(500);
    expect((await second.getRun(runId)).run).toEqual(run);
    expect(run.status).toBe("succeeded");
    expect(host.forge.requests).toBe(1);
    expect(host.pushedWork(runId)).toEqual(["work"]);
  });

  hostTest("keeps to the limit of agents when it starts again", async (host) => {
    host.hold("work");
    const first = await host.serve();
    const runIds = [await first.startRun("work"), await first.startRun("work"), await first.startRun("work")];
    await host.waitForStage("work", 3);
    await first.crash();

    const second = await host.serve({ concurrency: 1 });
    await host.waitForStage("work", 4);
    await Bun.sleep(1_000);
    expect(count(host, "work")).toBe(4);
    host.release("work");
    for (const runId of runIds) expect((await waitForEnd(second, runId)).status).toBe("succeeded");
    expect(count(host, "work")).toBe(6);
    expect(host.forge.opened).toHaveLength(3);
  });

  hostTest("starts again at once after a clean stop", async (host) => {
    host.hold("work");
    const first = await host.serve({ leaseSec: 600 });
    const runId = await first.startRun("work");
    await host.waitForStage("work");
    await first.stop();
    host.release("work");

    const second = await host.serve({ leaseSec: 600 });
    expect((await waitForEnd(second, runId)).status).toBe("succeeded");
    expect(count(host, "work")).toBe(2);
    expect(host.forge.opened).toHaveLength(1);
  });

  hostTest("finishes its pull request before a clean stop", async (host) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    host.forge.hold = promise;
    const first = await host.serve();
    const runId = await first.startRun("work");
    await waitFor("the pull request to be opening", () => host.forge.requests === 1);
    const stopped = first.stop();
    await Bun.sleep(300);
    resolve();
    await stopped;

    const second = await host.serve();
    const run = await waitForEnd(second, runId);
    expect(run).toMatchObject({ status: "succeeded", gitOutcome: { prNumber: 1 } });
    expect(host.forge.requests).toBe(1);
    expect(count(host, "work")).toBe(1);
  });

  hostTest("takes the child runs it had started down with it", async (host) => {
    host.hold("child");
    host.hold("grandchild");
    host.hold("work");
    const first = await host.serve({ concurrency: 3 });
    const parentId = await first.startRun("work");
    await host.waitForStage("work");
    const childId = await first.startRun("child", { parentId });
    await host.waitForStage("child");
    const grandchildId = await first.startRun("grandchild", { parentId: childId });
    await host.waitForStage("grandchild");
    const queuedId = await first.startRun("queued", { parentId });
    await first.crash();
    // Right after a crash, its parent still seems to work, so the queued one could start.
    await Bun.sleep(LEASE_SEC * 500);

    const second = await host.serve({ concurrency: 3 });
    await host.waitForStage("work", 2);
    for (const id of [childId, grandchildId, queuedId]) {
      expect((await waitForEnd(second, id)).status).toBe("cancelled");
    }
    expect(host.started().sort()).toEqual(["child", "grandchild", "work", "work"]);
    host.release("work");
    expect((await waitForEnd(second, parentId)).status).toBe("succeeded");
    expect(host.sandboxes()).toEqual([]);
  });

  hostTest("takes them down with a Blueprint stage too", async (host) => {
    host.hold("code");
    host.hold("child");
    const first = await host.serve();
    const blueprintRunId = await first.start();
    await host.waitForStage("code");
    const [stage] = await first.listRuns(blueprintRunId);
    const childId = await first.startRun("child", { parentId: stage!.id });
    await host.waitForStage("child");
    await first.crash();
    host.release("code");

    const second = await host.serve();
    expect((await second.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect((await waitForEnd(second, childId)).status).toBe("cancelled");
    expect(host.started()).toEqual(["code", "child", "code"]);
    expect(host.forge.opened).toHaveLength(1);
  });

  hostTest("starts again as a child of a run that still works, which hears how it ends", async (host) => {
    host.hold("work");
    host.hold("child");
    const first = await host.serve({ concurrency: 1 });
    const parentId = await first.startRun("work");
    await host.waitForStage("work");
    const childId = await first.startRun("child", { parentId });
    const second = await host.serve();
    await host.waitForStage("child");
    await second.crash();
    const third = await host.serve();
    await host.waitForStage("child", 2);
    await third.crash();

    const fourth = await host.serve();
    expect((await waitForEnd(fourth, childId)).status).toBe("failed");
    const results = await waitFor("the parent to hear about it", async () => {
      const { mailbox } = await fourth.getRun(parentId);
      const found = mailbox.filter((m) => m.kind === "result");
      return found.length > 0 && found;
    });
    expect(results).toMatchObject([{ fromRunId: childId, body: expect.stringContaining("stopped twice") }]);
    expect((await fourth.getRun(parentId)).run.status).toBe("running");
    host.release("work");
    expect((await waitForEnd(first, parentId)).status).toBe("succeeded");
    expect(count(host, "work")).toBe(1);
  });
});
