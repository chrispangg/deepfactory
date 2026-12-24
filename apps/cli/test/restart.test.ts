import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanUp,
  cleanups,
  createHost,
  DATABASES,
  DOCKER_IMAGE,
  LEASE_SEC,
  waitFor,
  type Host,
  type Server,
} from "./blueprint-host.ts";

/** These tests start, stop and kill real `specfoundry serve` processes. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const FACTORY = `
schemaVersion: "0.2.0"
name: restart-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan:
      worker: foreman
      prompt: Plan it.
      to: build
    build:
      worker: builder
      start: { to: code }
      stages:
        code:
          worker: builder
          prompt: Write it.
          to: check
        check:
          worker: builder
          prompt: Check it.
          to:
            - stage: code
              when: redo
            - stage: end
              when: finished
      to: review
    review:
      worker: foreman
      prompt: Review it.
      gates:
        signoff:
          prompt: Is it good to go?
          outputs: "'approved' or 'revise'"
      to:
        - stage: ship
          when: The answer is 'approved'.
        - stage: review
          when: The answer is 'revise'.
    ship:
      worker: foreman
      prompt: Ship it.
      to: end
`;

const ALL_STAGES = ["plan", "code", "check", "review", "ship"];

/** Approves, then checks that the task finished with every stage's work in one pull request. */
async function approveAndExpectOnePr(host: Host, server: Server, taskId: string, work = ALL_STAGES) {
  await server.answer(await server.waitForGate(taskId), "approved");
  await expectOnePr(host, server, taskId, work);
}

async function expectOnePr(host: Host, server: Server, taskId: string, work = ALL_STAGES) {
  expect((await server.waitForEnd(taskId)).status).toBe("completed");
  expect(host.pushedWork(taskId)).toEqual(work);
  expect(host.forge.opened).toHaveLength(1);
}

describe.each(DATABASES)(
  "restarting the server during a Blueprint task (%s)",
  (database) => {
    const restartTest = (name: string, run: (host: Host) => Promise<void>) =>
      test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);

    restartTest("a crash while an agent works starts that stage again from the saved files", async (host) => {
      const first = await host.serve();
      host.hold("code");
      const taskId = await first.start();
      await host.waitForStage("code");
      await first.crash();
      host.release("code");

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);

      expect(host.started()).toEqual(["plan", "code", "code", "check", "review", "ship"]);
      const [, interrupted, retry] = await second.listRuns(taskId);
      expect(interrupted).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
      expect(interrupted!.errorMessage).toContain("starts again");
      expect(interrupted!.finishedAt).toBeDefined();
      expect(retry).toMatchObject({ status: "succeeded", stageName: "code", scopePath: ["build"] });
      expect(host.promptFor("code")).toContain("earlier attempt");
    });

    restartTest("a clean stop hands the task over without waiting for the lease", async (host) => {
      const first = await host.serve({ leaseSec: 600 });
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      expect(await first.stop()).toBe(0);
      host.release("plan");

      const second = await host.serve({ leaseSec: 600 });
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(["plan", ...ALL_STAGES]);
    });

    restartTest("a crash between stages doesn't run the finished one again", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"check"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    for (const when of ["before", "after"]) {
      restartTest(`a crash just ${when} the next stage is saved runs it once`, async (host) => {
        const first = await host.serve({ crashAt: `${when} commitTaskStep "stageName":"code"` });
        const taskId = await first.start();
        await first.crashed();

        const second = await host.serve();
        await approveAndExpectOnePr(host, second, taskId);
        expect(host.started()).toEqual(ALL_STAGES);
        expect(await second.listRuns(taskId)).toHaveLength(ALL_STAGES.length);
        expect(host.promptFor("code")).not.toContain("earlier attempt");
      });
    }

    restartTest("a crash after a group finishes moves on to the next stage", async (host) => {
      const first = await host.serve({ crashAt: 'after appendEvent "fromStage":"check"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a crash while an agent's result is being saved keeps the result", async (host) => {
      const first = await host.serve({ crashAt: 'after updateRunMessage "status":"completed"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
      const [plan] = await second.listRuns(taskId);
      expect(plan).toMatchObject({ status: "succeeded", outputs: { summary: "plan finished" } });
    });

    restartTest("a crash in a send-back loop carries on from the same round", async (host) => {
      host.say("check", 1, "redo");
      const first = await host.serve({ crashAt: 'after commitTaskStep "stageName":"code"' });
      const taskId = await first.start();
      await first.crashed();
      // Entering the group, then coming back from the check: crash at the second as well.
      const second = await host.serve({ crashAt: 'after appendEvent "toStage":"code"' });
      await second.crashed();

      const third = await host.serve();
      await approveAndExpectOnePr(host, third, taskId, [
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
      const taskId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");

      const second = await host.serve({ maxSteps: 5 });
      expect(await second.waitForEnd(taskId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("Stopped before 'code' after 5 stages"),
      });
      // The second attempt at the first check doesn't count.
      const stages = (await second.listRuns(taskId)).map((r) => r.stageName);
      expect(stages).toEqual(["plan", "code", "check", "check", "code", "check"]);
    });

    restartTest("an approval still works after a restart", async (host) => {
      const first = await host.serve();
      const taskId = await first.start();
      const gate = await first.waitForGate(taskId);
      await first.crash();

      const second = await host.serve();
      await Bun.sleep(LEASE_SEC * 1000 + 1500);
      expect(await second.waitForGate(taskId)).toMatchObject({ id: gate.id });
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    for (const [moment, crashAt] of [
      ["before the approval opens", 'before commitTaskStep "gate":'],
      ["as the approval opens", 'after commitTaskStep "gate":'],
    ] as const) {
      restartTest(`a crash ${moment} asks once`, async (host) => {
        const first = await host.serve({ crashAt });
        const taskId = await first.start();
        await first.crashed();

        const second = await host.serve();
        await approveAndExpectOnePr(host, second, taskId);
        expect(host.started()).toEqual(ALL_STAGES);
        expect(await host.withStore((store) => store.listGatesForTask(taskId))).toHaveLength(1);
      });
    }

    for (const [moment, crashAt] of [
      ["as the answer is saved", "after answerGate .*"],
      ["before the answer is acted on", 'before appendEvent "fromStage":"review"'],
      ["after the answer is acted on", 'after commitTaskStep "run":.*Use fewer words'],
    ] as const) {
      restartTest(`a crash ${moment} keeps the answer and its note`, async (host) => {
        const first = await host.serve({ crashAt });
        const taskId = await first.start();
        const gate = await first.waitForGate(taskId);
        await first.answer(gate, "revise", "Use fewer words").catch(() => {});
        await first.crashed();

        const second = await host.serve();
        await host.waitForStage("review", 2);
        expect(host.promptFor("review")).toContain("Use fewer words");
        await approveAndExpectOnePr(host, second, taskId, [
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
      const taskId = await first.start();
      await first.answer(await first.waitForGate(taskId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      await expectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
      expect((await second.listRuns(taskId)).at(-1)!.gitOutcome?.prUrl).toBe("http://forge.test/mr/1");
    });

    restartTest("a crash while the pull request may be opening fails and says so", async (host) => {
      const first = await host.serve({ crashAt: 'before updateRun "prUrl"' });
      const taskId = await first.start();
      await first.answer(await first.waitForGate(taskId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      const task = await second.waitForEnd(taskId);
      expect(task.status).toBe("failed");
      expect(task.errorMessage).toContain(`specfoundry/${taskId}`);
      const run = (await second.listRuns(taskId)).at(-1)!;
      expect(run.status).toBe("succeeded");
      expect(run.workspaceSnapshotKey).toBeDefined();
      expect(await host.readArtifact(run.workspaceSnapshotKey!)).not.toBeNull();
      expect(host.forge.opened).toHaveLength(1);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a stage that is interrupted again fails and says why", async (host) => {
      host.hold("plan");
      let server = await host.serve();
      const taskId = await server.start();
      for (const visit of [1, 2]) {
        await host.waitForStage("plan", visit);
        await server.stop();
        server = await host.serve();
      }
      expect((await server.waitForEnd(taskId)).status).toBe("failed");
      expect((await server.listRuns(taskId)).at(-1)!.errorMessage).toContain("2 times");
      expect(host.started()).toEqual(["plan", "plan"]);
    });

    restartTest("pressing Stop on a task whose server crashed ends its run", async (host) => {
      const first = await host.serve();
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      const [run] = await first.listRuns(taskId);
      await first.crash();
      // In this mode a server doesn't recover tasks, so the run waits for one that does.
      const api = await host.serve({ mode: "api" });
      await api.cancel(run!.id);
      expect((await api.listRuns(taskId)).map((r) => r.status)).toEqual(["cancelling"]);

      const second = await host.serve();
      expect((await second.waitForEnd(taskId)).status).toBe("failed");
      expect((await second.listRuns(taskId)).map((r) => r.status)).toEqual(["cancelled"]);
      expect(host.started()).toEqual(["plan"]);
    });

    restartTest("a task that can't carry on fails and saves the reason", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"build"' });
      const taskId = await first.start();
      await first.crashed();
      await host.withStore(async (store) => {
        const [frame] = (await store.getTask(taskId))!.scopeStack;
        const [run] = await store.listRunsForTask(taskId);
        const moved = { ...frame!, currentStage: "gone", previousRunId: run!.id };
        await store.updateTask(taskId, { scopeStack: [moved] });
      });

      const second = await host.serve();
      expect(await second.waitForEnd(taskId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("'gone' not found"),
      });
    });

    restartTest("an answer an earlier version acted on without starting the stage is kept", async (host) => {
      const first = await host.serve({ crashAt: 'after appendEvent "fromStage":"review"' });
      const taskId = await first.start();
      await first.answer(await first.waitForGate(taskId), "revise", "Use fewer words").catch(() => {});
      await first.crashed();
      await host.withStore(async (store) => {
        const [frame] = (await store.getTask(taskId))!.scopeStack;
        const run = (await store.listRunsForTask(taskId)).at(-1)!;
        await store.updateTask(taskId, { scopeStack: [{ ...frame!, previousRunId: run.id }] });
      });

      const second = await host.serve();
      await host.waitForStage("review", 2);
      expect(host.promptFor("review")).toContain("Use fewer words");
      await approveAndExpectOnePr(host, second, taskId, [
        ...ALL_STAGES.slice(0, 4),
        "review",
        "ship",
      ]);
    });

    restartTest("tasks stuck since before leases existed recover", async (host) => {
      const first = await host.serve();
      host.hold("check");
      const taskId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");
      await host.withStore(async (store) => {
        const task = (await store.getTask(taskId))!;
        const scopeStack = task.scopeStack.map(({ previousRunId: _new, ...frame }) => frame);
        // Any status but "running" clears the lease, which earlier versions never set.
        await store.updateTask(taskId, { status: "queued" });
        await store.updateTask(taskId, { status: "running", scopeStack });
      });

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(["plan", "code", "check", "check", "review", "ship"]);
    });

    restartTest("an API-only server leaves the task for a worker", async (host) => {
      const first = await host.serve({ mode: "api" });
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      await first.stop();
      host.release("plan");

      const api = await host.serve({ mode: "api" });
      await Bun.sleep(1500);
      expect((await api.getTask(taskId)).task.status).toBe("running");
      expect(host.started()).toEqual(["plan"]);
      await host.serve({ mode: "worker" });
      await approveAndExpectOnePr(host, api, taskId);
    });

    if (database === "postgres") {
      restartTest("another server never takes a task that is still being worked on", async (host) => {
        const first = await host.serve();
        await host.serve();
        await host.serve();
        host.hold("code");
        const taskId = await first.start();
        await host.waitForStage("code");
        await Bun.sleep(LEASE_SEC * 1000 * 2.5);
        host.release("code");
        await approveAndExpectOnePr(host, first, taskId);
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
        for (const taskId of taskIds) {
          await second!.answer(await second!.waitForGate(taskId), "approved");
          expect((await second!.waitForEnd(taskId)).status).toBe("completed");
          expect(host.pushedWork(taskId)).toEqual(ALL_STAGES);
        }
        expect(host.forge.opened).toHaveLength(3);
        expect(host.started().filter((stage) => stage === "code")).toHaveLength(6);
      });

      restartTest("a server that froze gives up a task another one took over", async (host) => {
        const first = await host.serve();
        host.hold("code");
        const taskId = await first.start();
        await host.waitForStage("code");
        first.pause();
        const second = await host.serve();
        await host.waitForStage("code", 2);
        host.release("code");
        const gate = await second.waitForGate(taskId);
        first.resume();
        await Bun.sleep(LEASE_SEC * 1000);

        expect(host.started()).toEqual(["plan", "code", "code", "check", "review"]);
        const [, frozen] = await second.listRuns(taskId);
        expect(frozen).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
        await second.answer(gate, "approved");
        await expectOnePr(host, second, taskId);
      });
    }
  },
);

test.skipIf(!DOCKER_IMAGE)(
  "an interrupted agent's container is removed before the stage starts again",
  async () => {
    const listContainers = (runId: string) =>
      Bun.spawnSync(["docker", "ps", "-q", "--filter", `label=specfoundry.run=${runId}`])
        .stdout.toString()
        .trim();
    const host = await createHost({ factory: FACTORY, database: "sqlite", sandbox: "docker" });
    const first = await host.serve();
    const taskId = await first.start();
    const interrupted = await waitFor("the container", async () => {
      const [run] = await first.listRuns(taskId);
      return run && listContainers(run.id) !== "" && run;
    });
    await first.stop();
    expect(listContainers(interrupted.id)).not.toBe("");

    const second = await host.serve();
    const retry = await waitFor("the second attempt", async () => {
      const run = (await second.listRuns(taskId))[1];
      return run && listContainers(run.id) !== "" && run;
    });
    expect(listContainers(interrupted.id)).toBe("");
    cleanups.push(() => Bun.spawnSync(["docker", "rm", "-f", listContainers(retry.id)]));
  },
  TEST_TIMEOUT_MS,
);
