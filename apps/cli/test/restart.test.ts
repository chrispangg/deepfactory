import { afterEach, describe, expect } from "bun:test";
import { cleanUp, DATABASES } from "./blueprint-host.ts";
import { ALL_STAGES, approveAndExpectOnePr, makeRestartTest } from "./restart-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)(
  "restarting the server during a Blueprint task (%s)",
  (database) => {
    const restartTest = makeRestartTest(database);

    restartTest("a crash while an agent works starts that stage again from the saved files", async (host) => {
      const first = await host.serve();
      host.hold("code");
      const blueprintRunId = await first.start();
      await host.waitForStage("code");
      await first.crash();
      host.release("code");

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, blueprintRunId);

      expect(host.started()).toEqual(["plan", "code", "code", "check", "review", "ship"]);
      const [, interrupted, retry] = await second.listRuns(blueprintRunId);
      expect(interrupted).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
      expect(interrupted!.errorMessage).toContain("starts again");
      expect(interrupted!.finishedAt).toBeDefined();
      expect(retry).toMatchObject({ status: "succeeded", stageName: "code", scopePath: ["build"] });
      expect(host.promptFor("code")).toContain("earlier attempt");
    });

    restartTest("a clean stop hands the task over without waiting for the lease", async (host) => {
      const first = await host.serve({ leaseSec: 600 });
      host.hold("plan");
      const blueprintRunId = await first.start();
      await host.waitForStage("plan");
      expect(await first.stop()).toBe(0);
      host.release("plan");

      const second = await host.serve({ leaseSec: 600 });
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(["plan", ...ALL_STAGES]);
    });

    restartTest("a crash between stages doesn't run the finished one again", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"check"' });
      const blueprintRunId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    for (const when of ["before", "after"]) {
      restartTest(`a crash just ${when} the next stage is saved runs it once`, async (host) => {
        const first = await host.serve({ crashAt: `${when} commitBlueprintRunStep "stageName":"code"` });
        const blueprintRunId = await first.start();
        await first.crashed();

        const second = await host.serve();
        await approveAndExpectOnePr(host, second, blueprintRunId);
        expect(host.started()).toEqual(ALL_STAGES);
        expect(await second.listRuns(blueprintRunId)).toHaveLength(ALL_STAGES.length);
        expect(host.promptFor("code")).not.toContain("earlier attempt");
      });
    }

    restartTest("a crash after a group finishes moves on to the next stage", async (host) => {
      const first = await host.serve({ crashAt: 'after appendEvent "fromStage":"check"' });
      const blueprintRunId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a crash while an agent's result is being saved keeps the result", async (host) => {
      const first = await host.serve({ crashAt: 'after updateRunMessage "status":"completed"' });
      const blueprintRunId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(ALL_STAGES);
      const [plan] = await second.listRuns(blueprintRunId);
      expect(plan).toMatchObject({ status: "succeeded", outputs: { summary: "plan finished" } });
    });

    restartTest("a crash in a send-back loop carries on from the same round", async (host) => {
      host.say("check", 1, "redo");
      const first = await host.serve({ crashAt: 'after commitBlueprintRunStep "stageName":"code"' });
      const blueprintRunId = await first.start();
      await first.crashed();
      // Entering the group, then coming back from the check: crash at the second as well.
      const second = await host.serve({ crashAt: 'after appendEvent "toStage":"code"' });
      await second.crashed();

      const third = await host.serve();
      await approveAndExpectOnePr(host, third, blueprintRunId, [
        "plan",
        "code",
        "check",
        "code",
        "check",
        "review",
        "ship",
      ]);
      expect(host.started()).toEqual(["plan", "code", "check", "code", "check", "review", "ship"]);
    });

    restartTest("stages from before a restart count towards the stage limit", async (host) => {
      for (const visit of [1, 2, 3]) host.say("check", visit, "redo");
      host.hold("check");
      const first = await host.serve({ maxSteps: 5 });
      const blueprintRunId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");

      const second = await host.serve({ maxSteps: 5 });
      expect(await second.waitForEnd(blueprintRunId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("Stopped before 'code' after 5 stages"),
      });
      // The second attempt at the first check doesn't count.
      const stages = (await second.listRuns(blueprintRunId)).map((r) => r.stageName);
      expect(stages).toEqual(["plan", "code", "check", "check", "code", "check"]);
    });

    restartTest("a stage that is interrupted again fails and says why", async (host) => {
      host.hold("plan");
      let server = await host.serve();
      const blueprintRunId = await server.start();
      for (const visit of [1, 2]) {
        await host.waitForStage("plan", visit);
        await server.stop();
        server = await host.serve();
      }
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("failed");
      expect((await server.listRuns(blueprintRunId)).at(-1)!.errorMessage).toContain("2 times");
      expect(host.started()).toEqual(["plan", "plan"]);
    });

    restartTest("pressing Stop on a task whose server crashed ends its run", async (host) => {
      const first = await host.serve();
      host.hold("plan");
      const blueprintRunId = await first.start();
      await host.waitForStage("plan");
      const [run] = await first.listRuns(blueprintRunId);
      await first.crash();
      // In this mode a server doesn't recover tasks, so the run waits for one that does.
      const api = await host.serve({ mode: "api" });
      await api.cancel(run!.id);
      expect((await api.listRuns(blueprintRunId)).map((r) => r.status)).toEqual(["cancelling"]);

      const second = await host.serve();
      expect((await second.waitForEnd(blueprintRunId)).status).toBe("failed");
      expect((await second.listRuns(blueprintRunId)).map((r) => r.status)).toEqual(["cancelled"]);
      expect(host.started()).toEqual(["plan"]);
    });

    restartTest("a task that can't carry on fails and saves the reason", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"build"' });
      const blueprintRunId = await first.start();
      await first.crashed();
      await host.withStore(async (store) => {
        const [frame] = (await store.getBlueprintRun(blueprintRunId))!.scopeStack;
        const [run] = await store.listRunsForBlueprintRun(blueprintRunId);
        const moved = { ...frame!, currentStage: "gone", previousRunId: run!.id };
        await store.updateBlueprintRun(blueprintRunId, { scopeStack: [moved] });
      });

      const second = await host.serve();
      expect(await second.waitForEnd(blueprintRunId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("'gone' not found"),
      });
    });

    restartTest("tasks stuck since before leases existed recover", async (host) => {
      const first = await host.serve();
      host.hold("check");
      const blueprintRunId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");
      await host.withStore(async (store) => {
        const task = (await store.getBlueprintRun(blueprintRunId))!;
        const scopeStack = task.scopeStack.map(({ previousRunId: _new, ...frame }) => frame);
        // Any status but "running" clears the lease, which earlier versions never set.
        await store.updateBlueprintRun(blueprintRunId, { status: "queued" });
        await store.updateBlueprintRun(blueprintRunId, { status: "running", scopeStack });
      });

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(["plan", "code", "check", "check", "review", "ship"]);
    });
  },
);
