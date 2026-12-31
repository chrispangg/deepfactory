import { afterEach, describe, expect } from "bun:test";
import { cleanUp, DATABASES, LEASE_SEC } from "./blueprint-host.ts";
import { ALL_STAGES, approveAndExpectOnePr, expectOnePr, makeRestartTest } from "./restart-host.ts";

afterEach(cleanUp);

describe.each(DATABASES)(
  "restarting the server around Blueprint approvals, PRs and leases (%s)",
  (database) => {
    const restartTest = makeRestartTest(database);

    restartTest("an approval still works after a restart", async (host) => {
      const first = await host.serve();
      const blueprintRunId = await first.start();
      const gate = await first.waitForGate(blueprintRunId);
      await first.crash();

      const second = await host.serve();
      await Bun.sleep(LEASE_SEC * 1000 + 1500);
      expect(await second.waitForGate(blueprintRunId)).toMatchObject({ id: gate.id });
      await approveAndExpectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    for (const [moment, crashAt] of [
      ["before the approval opens", 'before commitBlueprintRunStep "gate":'],
      ["as the approval opens", 'after commitBlueprintRunStep "gate":'],
    ] as const) {
      restartTest(`a crash ${moment} asks once`, async (host) => {
        const first = await host.serve({ crashAt });
        const blueprintRunId = await first.start();
        await first.crashed();

        const second = await host.serve();
        await approveAndExpectOnePr(host, second, blueprintRunId);
        expect(host.started()).toEqual(ALL_STAGES);
        expect(await host.withStore((store) => store.listGatesForBlueprintRun(blueprintRunId))).toHaveLength(1);
      });
    }

    for (const [moment, crashAt] of [
      ["as the answer is saved", "after answerGate .*"],
      ["before the answer is acted on", 'before appendEvent "fromStage":"review"'],
      ["after the answer is acted on", 'after commitBlueprintRunStep "run":.*Use fewer words'],
    ] as const) {
      restartTest(`a crash ${moment} keeps the answer and its note`, async (host) => {
        const first = await host.serve({ crashAt });
        const blueprintRunId = await first.start();
        const gate = await first.waitForGate(blueprintRunId);
        await first.answer(gate, "revise", "Use fewer words").catch(() => {});
        await first.crashed();

        const second = await host.serve();
        await host.waitForStage("review", 2);
        expect(host.promptFor("review")).toContain("Use fewer words");
        await approveAndExpectOnePr(host, second, blueprintRunId, [
          "plan",
          "code",
          "check",
          "review",
          "review",
          "ship",
        ]);
        expect(host.started()).toEqual(["plan", "code", "check", "review", "review", "ship"]);
      });
    }

    restartTest("a crash after the pull request opened finishes without a second one", async (host) => {
      const first = await host.serve({ crashAt: 'after updateRun "prUrl"' });
      const blueprintRunId = await first.start();
      await first.answer(await first.waitForGate(blueprintRunId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      await expectOnePr(host, second, blueprintRunId);
      expect(host.started()).toEqual(ALL_STAGES);
      expect((await second.listRuns(blueprintRunId)).at(-1)!.gitOutcome?.prUrl).toBe("http://forge.test/mr/1");
    });

    restartTest("a crash while the pull request may be opening fails and says so", async (host) => {
      const first = await host.serve({ crashAt: 'before updateRun "prUrl"' });
      const blueprintRunId = await first.start();
      await first.answer(await first.waitForGate(blueprintRunId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      const task = await second.waitForEnd(blueprintRunId);
      expect(task.status).toBe("failed");
      expect(task.errorMessage).toContain(`deepfactory/${blueprintRunId}`);
      const run = (await second.listRuns(blueprintRunId)).at(-1)!;
      expect(run.status).toBe("succeeded");
      expect(run.workspaceSnapshotKey).toBeDefined();
      expect(await host.readArtifact(run.workspaceSnapshotKey!)).not.toBeNull();
      expect(host.forge.opened).toHaveLength(1);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("an answer an earlier version acted on without starting the stage is kept", async (host) => {
      const first = await host.serve({ crashAt: 'after appendEvent "fromStage":"review"' });
      const blueprintRunId = await first.start();
      await first.answer(await first.waitForGate(blueprintRunId), "revise", "Use fewer words").catch(() => {});
      await first.crashed();
      await host.withStore(async (store) => {
        const [frame] = (await store.getBlueprintRun(blueprintRunId))!.scopeStack;
        const run = (await store.listRunsForBlueprintRun(blueprintRunId)).at(-1)!;
        await store.updateBlueprintRun(blueprintRunId, { scopeStack: [{ ...frame!, previousRunId: run.id }] });
      });

      const second = await host.serve();
      await host.waitForStage("review", 2);
      expect(host.promptFor("review")).toContain("Use fewer words");
      await approveAndExpectOnePr(host, second, blueprintRunId, [
        ...ALL_STAGES.slice(0, 4),
        "review",
        "ship",
      ]);
    });

    restartTest("an API-only server leaves the task for a worker", async (host) => {
      const first = await host.serve({ mode: "api" });
      host.hold("plan");
      const blueprintRunId = await first.start();
      await host.waitForStage("plan");
      await first.stop();
      host.release("plan");

      const api = await host.serve({ mode: "api" });
      await Bun.sleep(1500);
      expect((await api.getBlueprintRun(blueprintRunId)).task.status).toBe("running");
      expect(host.started()).toEqual(["plan"]);
      await host.serve({ mode: "worker" });
      await approveAndExpectOnePr(host, api, blueprintRunId);
    });

    if (database === "postgres") {
      restartTest("another server never takes a task that is still being worked on", async (host) => {
        const first = await host.serve();
        await host.serve();
        await host.serve();
        host.hold("code");
        const blueprintRunId = await first.start();
        await host.waitForStage("code");
        await Bun.sleep(LEASE_SEC * 1000 * 2.5);
        host.release("code");
        await approveAndExpectOnePr(host, first, blueprintRunId);
        expect(host.started()).toEqual(ALL_STAGES);
      });

      restartTest("two servers never both take over a crashed one's task", async (host) => {
        const first = await host.serve();
        host.hold("code");
        const taskIds = await Promise.all([first.start(), first.start(), first.start()]);
        await host.waitForStage("code", 3);
        await first.crash();
        host.release("code");

        const [second] = await Promise.all([host.serve(), host.serve()]);
        for (const blueprintRunId of taskIds) {
          await second!.answer(await second!.waitForGate(blueprintRunId), "approved");
          expect((await second!.waitForEnd(blueprintRunId)).status).toBe("completed");
          expect(host.pushedWork(blueprintRunId)).toEqual(ALL_STAGES);
        }
        expect(host.forge.opened).toHaveLength(3);
        expect(host.started().filter((stage) => stage === "code")).toHaveLength(6);
      });

      restartTest("a server that froze gives up a task another one took over", async (host) => {
        const first = await host.serve();
        host.hold("code");
        const blueprintRunId = await first.start();
        await host.waitForStage("code");
        await first.pause();
        const second = await host.serve();
        await host.waitForStage("code", 2);
        host.release("code");
        const gate = await second.waitForGate(blueprintRunId);
        first.resume();
        await Bun.sleep(LEASE_SEC * 1000);

        expect(host.started()).toEqual(["plan", "code", "code", "check", "review"]);
        const [, frozen] = await second.listRuns(blueprintRunId);
        expect(frozen).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
        await second.answer(gate, "approved");
        await expectOnePr(host, second, blueprintRunId);
      });
    }
  },
);
