import { afterEach, describe, expect, test } from "bun:test";
import type { RunRecord } from "@deepagentsdk/factory-protocol";
import { createRunScopedToken } from "@deepagentsdk/factory-core";
import {
  cleanUp,
  createHost,
  DATABASES,
  LEASE_SEC,
  MCP_SECRET,
  waitFor,
  type Host,
  type Server,
} from "./blueprint-host.ts";

/** These tests start, stop and kill real `deepfactory serve` processes. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const FACTORY = `
schemaVersion: "0.2.0"
name: cut-off-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: end }
`;

const count = (host: Host, name: string) => host.started().filter((s) => s === name).length;

async function waitForEnd(server: Server, runId: string): Promise<RunRecord> {
  return waitFor("the run to end", async () => {
    const { run } = await server.getRun(runId);
    return ["succeeded", "failed", "cancelled"].includes(run.status) && run;
  });
}

/** Starts a run on a server that crashes at some point, and returns its id once that happened. */
async function startAndCrash(host: Host, crashAt: string): Promise<string> {
  const server = await host.serve({ crashAt });
  // The server may crash before it answers.
  await server.startRun("work").catch(() => {});
  await server.crashed();
  const [run] = await host.withStore((store) => store.listRuns());
  return run!.id;
}

/** Leaves a run whose agent was working when its server crashed. */
async function crashWhileWorking(host: Host, options: { opensPr?: boolean } = {}): Promise<string> {
  host.hold("work");
  const server = await host.serve();
  const runId = await server.startRun("work", options);
  await host.waitForStage("work");
  await server.crash();
  return runId;
}

describe.each(DATABASES)("a run whose server stopped (%s)", (database) => {
  const hostTest = (name: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);

  for (const [moment, crashAt] of [
    ["before its first message was saved", "before appendRunMessage ."],
    ["before its agent started", 'before updateRunMessage "running"'],
    ["after its agent's work was saved", 'after updateRunMessage "completed"'],
    ["just before the push", 'before updateRun "pushStarted":true'],
    ["after its pull request was saved", 'after updateRun "pushed":true'],
    ["just before it ended", 'before updateRun "status":"succeeded"'],
  ] as const) {
    hostTest(`${moment} opens one pull request, and its agent works once`, async (host) => {
      const runId = await startAndCrash(host, crashAt);
      const second = await host.serve();
      const run = await waitForEnd(second, runId);

      expect(run).toMatchObject({ status: "succeeded", outputs: { summary: "work finished" } });
      expect(run.gitOutcome).toMatchObject({ pushed: true, prNumber: 1, filesChanged: 1 });
      expect(host.forge.opened).toHaveLength(1);
      expect(host.pushedWork(runId)).toEqual(["work"]);
      expect(host.started()).toEqual(["work"]);
      expect(host.promptFor("work")).not.toContain("earlier attempt");
      expect(host.sandboxes()).toEqual([]);
    });
  }

  for (const [moment, crashAt, opened] of [
    ["as the push started", 'after updateRun "pushStarted":true', 0],
    ["before its pull request was saved", 'before updateRun "pushed":true', 1],
  ] as const) {
    hostTest(`${moment} fails, and a reply finishes the job`, async (host) => {
      const runId = await startAndCrash(host, crashAt);
      const second = await host.serve();
      const run = await waitForEnd(second, runId);

      expect(run).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED_NOT_RESTARTED" });
      expect(run.errorMessage).toContain("there may already be one");
      expect(host.forge.opened).toHaveLength(opened);
      expect(host.started()).toEqual(["work"]);
      expect(host.sandboxes()).toEqual([]);

      if (opened > 0) host.forge.existing = 1;
      await second.replyLater(runId, "Blueprint Stage: reply");
      expect(await waitForEnd(second, runId)).toMatchObject({ status: "succeeded" });
      expect(host.forge.opened).toHaveLength(1);
      expect(host.forge.updated).toHaveLength(opened);
      expect(host.pushedWork(runId)).toEqual(["work", "reply"]);
    });
  }

  hostTest("while its agent worked starts again from the saved files", async (host) => {
    const runId = await crashWhileWorking(host);
    const [cutOff] = await host.withStore((store) => store.listRunMessages(runId));
    const leaked = createRunScopedToken(runId, MCP_SECRET);
    const second = await host.serve();
    await host.waitForStage("work", 2);
    expect(await second.callMcp(leaked)).toBe(401);
    expect(await second.callMcp(createRunScopedToken(runId, MCP_SECRET))).toBe(200);
    expect(host.promptFor("work")).toContain("earlier attempt");
    expect(host.sandboxes()).toEqual([runId]);
    host.release("work");

    expect((await waitForEnd(second, runId)).status).toBe("succeeded");
    expect(host.pushedWork(runId)).toEqual(["work"]);
    expect(host.forge.opened).toHaveLength(1);
    const { messages } = await second.getRun(runId);
    expect(messages).toMatchObject([
      { status: "completed", content: "Blueprint Stage: work", startedAt: cutOff!.startedAt },
    ]);
  });

  hostTest("starts again once for each message", async (host) => {
    const runId = await crashWhileWorking(host);
    const second = await host.serve();
    await host.waitForStage("work", 2);
    await second.crash();
    const third = await host.serve();
    const failed = await waitForEnd(third, runId);
    expect(failed).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED_NOT_RESTARTED" });
    expect(failed.errorMessage).toContain("stopped twice");
    expect(host.sandboxes()).toEqual([]);
    host.release("work");

    host.hold("reply");
    await third.replyLater(runId, "Blueprint Stage: reply");
    await host.waitForStage("reply");
    await third.crash();
    host.release("reply");
    const fourth = await host.serve();
    expect((await waitForEnd(fourth, runId)).status).toBe("succeeded");
    expect(count(host, "work")).toBe(2);
    expect(count(host, "reply")).toBe(2);
    expect(host.forge.opened).toHaveLength(1);
  });

  hostTest("during a reply starts that reply again, with the earlier work", async (host) => {
    const first = await host.serve();
    const runId = await first.startRun("work");
    expect((await waitForEnd(first, runId)).status).toBe("succeeded");
    host.forge.existing = 1;
    host.hold("reply");
    await first.replyLater(runId, "Blueprint Stage: reply");
    await host.waitForStage("reply");
    await first.crash();
    host.release("reply");

    const second = await host.serve();
    expect((await waitForEnd(second, runId)).status).toBe("succeeded");
    expect(host.started()).toEqual(["work", "reply", "reply"]);
    expect(host.pushedWork(runId)).toEqual(["work", "reply"]);
    expect(host.forge.opened).toHaveLength(1);
    expect(host.forge.updated).toHaveLength(1);
  });

  hostTest("during a reply to a finished Blueprint stage starts that reply again", async (host) => {
    const first = await host.serve();
    const taskId = await first.start({ opensPr: false });
    expect((await first.waitForEnd(taskId)).status).toBe("completed");
    const [stage] = await first.listRuns(taskId);
    host.hold("reply");
    await first.replyLater(stage!.id, "Blueprint Stage: reply");
    await host.waitForStage("reply");
    await first.crash();
    host.release("reply");

    const second = await host.serve();
    expect((await waitForEnd(second, stage!.id)).status).toBe("succeeded");
    expect(host.started()).toEqual(["code", "reply", "reply"]);
    expect(await second.listRuns(taskId)).toHaveLength(1);
  });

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
    const taskId = await first.start();
    await host.waitForStage("code");
    const [stage] = await first.listRuns(taskId);
    const childId = await first.startRun("child", { parentId: stage!.id });
    await host.waitForStage("child");
    await first.crash();
    host.release("code");

    const second = await host.serve();
    expect((await second.waitForEnd(taskId)).status).toBe("completed");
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
