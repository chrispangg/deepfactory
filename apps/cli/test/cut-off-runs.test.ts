import { afterEach, describe, expect } from "bun:test";
import { createRunScopedToken } from "@deepagentsdk/factory-core";
import { cleanUp, DATABASES, MCP_SECRET } from "./blueprint-host.ts";
import {
  count,
  crashWhileWorking,
  makeCutOffRunTest,
  startAndCrash,
  waitForEnd,
} from "./cut-off-runs-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)("a run whose server stopped (%s)", (database) => {
  const hostTest = makeCutOffRunTest(database);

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
    const blueprintRunId = await first.start({ opensPr: false });
    expect((await first.waitForEnd(blueprintRunId)).status).toBe("completed");
    const [stage] = await first.listRuns(blueprintRunId);
    host.hold("reply");
    await first.replyLater(stage!.id, "Blueprint Stage: reply");
    await host.waitForStage("reply");
    await first.crash();
    host.release("reply");

    const second = await host.serve();
    expect((await waitForEnd(second, stage!.id)).status).toBe("succeeded");
    expect(host.started()).toEqual(["code", "reply", "reply"]);
    expect(await second.listRuns(blueprintRunId)).toHaveLength(1);
  });
});
