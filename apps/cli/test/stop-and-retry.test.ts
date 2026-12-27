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

/** These tests stop, limit and retry Blueprint tasks on real `deepfactory serve` processes. */
const TEST_TIMEOUT_MS = 60_000;

afterEach(cleanUp);

const HEADER = `
schemaVersion: "0.2.0"
name: retry-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
`;
const TWO_STAGES = `${HEADER}
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`;
const GATE = `gates: { signoff: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }`;
const APPROVAL = TWO_STAGES.replace("Write it.,", `Write it., ${GATE},`);
const GROUP = `${HEADER}
blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan: { worker: foreman, prompt: Plan it., to: build }
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      to: ship
    ship: { worker: foreman, prompt: Ship it., to: end }
`;

const RETRY_NOTE = "someone asked to try it again";

const listTree = (host: Host, taskId: string) => host.withStore((store) => store.listRunTree(taskId));

async function lastRun(server: Server, taskId: string) {
  return (await server.listRuns(taskId)).at(-1)!;
}

async function expectFinished(host: Host, server: Server, taskId: string, work: string[]) {
  expect(await server.waitForEnd(taskId)).toMatchObject({ status: "completed" });
  expect(host.pushedWork(taskId)).toEqual(work);
  expect(host.forge.opened).toHaveLength(1);
}

describe.each(DATABASES)("retrying a task (%s)", (database) => {
  const hostTest = (name: string, factory: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory, database })), TEST_TIMEOUT_MS);

  hostTest("runs only the failed stage again, from the files it began with", TWO_STAGES, async (host) => {
    const server = await host.serve();
    host.fail("ship");
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    expect(host.promptFor("ship")).not.toContain(RETRY_NOTE);

    await server.retryTask(taskId);
    await host.waitForStage("ship", 2);
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    expect(host.promptFor("ship")).toContain(RETRY_NOTE);

    host.allow("ship");
    await server.retryTask(taskId);
    await host.waitForStage("ship", 3);
    await expectFinished(host, server, taskId, ["code", "ship"]);
    expect(host.started()).toEqual(["code", "ship", "ship", "ship"]);
    expect((await server.getTask(taskId)).task.errorMessage).toBeUndefined();
  });

  for (const [stage, before, after] of [
    ["code", ["plan"], ["check", "ship"]],
    ["check", ["plan", "code"], ["ship"]],
  ] as const) {
    hostTest(`works for '${stage}' in a group`, GROUP, async (host) => {
      const server = await host.serve();
      host.fail(stage);
      const taskId = await server.start();
      expect((await server.waitForEnd(taskId)).status).toBe("failed");
      host.allow(stage);
      await server.retryTask(taskId);
      await expectFinished(host, server, taskId, ["plan", "code", "check", "ship"]);
      expect(host.started().filter((name) => name !== stage)).toEqual([...before, ...after]);
    });
  }

  hostTest("works for the first stage", TWO_STAGES, async (host) => {
    const server = await host.serve();
    host.fail("code");
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    host.allow("code");
    await server.retryTask(taskId);
    await expectFinished(host, server, taskId, ["code", "ship"]);
  });

  hostTest("passes on again what a person asked for", APPROVAL, async (host) => {
    const server = await host.serve();
    const taskId = await server.start();
    const gate = await server.waitForGate(taskId);
    host.fail("code");
    await server.answer(gate, "revise", "Use tabs.");
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    host.allow("code");
    await server.retryTask(taskId);
    await server.waitForGate(taskId);
    expect(host.promptFor("code")).toContain("Use tabs.");
    expect(host.promptFor("code")).toContain(RETRY_NOTE);
  });

  hostTest("goes on without repeating a stage that a reply fixed", TWO_STAGES, async (host) => {
    const server = await host.serve();
    host.fail("code");
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    await server.reply((await lastRun(server, taskId)).id, "Blueprint Stage: fixed");
    await server.retryTask(taskId);
    expect((await server.waitForEnd(taskId)).status).toBe("completed");
    expect(host.started()).toEqual(["code", "fixed", "ship"]);
  });

  hostTest("waits for its turn with a limit of 1", TWO_STAGES, async (host) => {
    const server = await host.serve({ concurrency: 1 });
    host.fail("ship");
    const retried = await server.start();
    expect((await server.waitForEnd(retried)).status).toBe("failed");
    host.allow("ship");

    host.hold("code");
    const other = await server.start();
    await host.waitForStage("code", 2);
    await server.retryTask(retried);
    await waitFor("the retry to stand in line", async () => (await lastRun(server, retried)).status === "queued");
    await Bun.sleep(LEASE_SEC * 1000 + 500);
    expect(host.started()).toEqual(["code", "ship", "code"]);
    host.release("code");
    for (const taskId of [retried, other]) {
      expect((await server.waitForEnd(taskId)).status).toBe("completed");
      expect(host.pushedWork(taskId)).toEqual(["code", "ship"]);
    }
  });

  hostTest("works after two crashes in a row failed the task", TWO_STAGES, async (host) => {
    host.hold("ship");
    const first = await host.serve();
    const taskId = await first.start();
    await host.waitForStage("ship");
    await first.crash();
    const second = await host.serve();
    await host.waitForStage("ship", 2);
    await second.crash();
    const third = await host.serve();
    expect((await third.waitForEnd(taskId)).status).toBe("failed");

    host.release("ship");
    await third.retryTask(taskId);
    await expectFinished(host, third, taskId, ["code", "ship"]);
    expect(host.started()).toEqual(["code", "ship", "ship", "ship"]);
  });

  hostTest("opens a pull request that couldn't be opened, without running a stage", TWO_STAGES, async (host) => {
    host.forge.isBroken = true;
    const server = await host.serve();
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).errorMessage).toContain("The forge is down");
    await server.retryTask(taskId);
    await waitFor("the second try to fail", async () => {
      const { task } = await server.getTask(taskId);
      return host.forge.requests === 2 && task.status === "failed";
    });

    host.forge.isBroken = false;
    await server.retryTask(taskId);
    await expectFinished(host, server, taskId, ["code", "ship"]);
    expect(host.started()).toEqual(["code", "ship"]);
    expect((await lastRun(server, taskId)).gitOutcome).toMatchObject({ pushed: true, prNumber: 1 });
    await expect(server.retryTask(taskId)).rejects.toThrow("has status 'completed'");
  });

  hostTest("updates a pull request that a crash left unsaved", TWO_STAGES, async (host) => {
    const first = await host.serve({ crashAt: 'before updateRun "pushed":true' });
    const taskId = await first.start();
    await first.crashed();
    const second = await host.serve();
    expect((await second.waitForEnd(taskId)).status).toBe("failed");

    host.forge.existing = 1;
    await second.retryTask(taskId);
    await expectFinished(host, second, taskId, ["code", "ship"]);
    expect(host.forge.updated).toHaveLength(1);
    expect((await lastRun(second, taskId)).gitOutcome).toMatchObject({ pushed: true, prNumber: 1 });
  });

  hostTest("goes on after a crash right when it was saved", TWO_STAGES, async (host) => {
    const first = await host.serve({ crashAt: "after retryTask ." });
    host.fail("ship");
    const taskId = await first.start();
    expect((await first.waitForEnd(taskId)).status).toBe("failed");
    host.allow("ship");
    await first.retryTask(taskId).catch(() => {});
    await first.crashed();
    await expectFinished(host, await host.serve(), taskId, ["code", "ship"]);
    expect(host.started()).toEqual(["code", "ship", "ship"]);
  });

  hostTest("happens once when two people ask for it", TWO_STAGES, async (host) => {
    const servers = [await host.serve(), await host.serve()] as const;
    host.fail("ship");
    const taskId = await servers[0].start();
    expect((await servers[0].waitForEnd(taskId)).status).toBe("failed");
    host.allow("ship");
    const results = await Promise.allSettled(servers.map((server) => server.retryTask(taskId)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expectFinished(host, servers[0], taskId, ["code", "ship"]);
    expect(host.started()).toEqual(["code", "ship", "ship"]);
  });

  hostTest("after a restart uses today's agent, and earlier runs keep theirs", TWO_STAGES, async (host) => {
    const first = await host.serve();
    host.fail("ship");
    const taskId = await first.start();
    expect((await first.waitForEnd(taskId)).status).toBe("failed");
    await first.stop();

    const second = await host.serve({ agent: "other" });
    host.allow("ship");
    await second.retryTask(taskId);
    await expectFinished(host, second, taskId, ["code", "ship"]);
    const runs = await second.listRuns(taskId);
    expect(runs.map((run) => [run.stageName, run.harnessType])).toEqual([
      ["code", "scripted"],
      ["ship", "scripted"],
      ["ship", "other"],
    ]);
    expect((await second.getTask(taskId)).agents).toEqual([
      { harnessType: "scripted" },
      { harnessType: "other" },
    ]);
  });

  hostTest("works without a Blueprint", HEADER, async (host) => {
    const server = await host.serve();
    host.fail("solo");
    const taskId = await server.start({ prompt: "Blueprint Stage: solo" });
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    host.allow("solo");
    host.forge.isBroken = true;
    await server.retryTask(taskId);
    await waitFor("the push to fail", async () => {
      const { task } = await server.getTask(taskId);
      return host.forge.requests === 1 && task.status === "failed";
    });
    expect(host.promptFor("solo")).toContain(RETRY_NOTE);

    host.forge.isBroken = false;
    await server.retryTask(taskId);
    await expectFinished(host, server, taskId, ["solo"]);
    expect(host.started()).toEqual(["solo", "solo"]);
  });
});

describe.each(DATABASES)("stopping a task (%s)", (database) => {
  const hostTest = (name: string, factory: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory, database })), TEST_TIMEOUT_MS);

  async function waitForStopped(host: Host, server: Server, taskId: string) {
    expect((await server.waitForEnd(taskId)).status).toBe("cancelled");
    await waitFor("every run to end", async () =>
      (await listTree(host, taskId)).every((run) => ["succeeded", "failed", "cancelled"].includes(run.status)),
    );
    await waitFor("the sandboxes to be removed", () => host.sandboxes().length === 0);
  }

  /** Starts a task whose first stage has a child run, which has one too. */
  async function startWithChildren(host: Host, server: Server) {
    for (const stage of ["code", "child", "grandchild"]) host.hold(stage);
    const taskId = await server.start();
    await host.waitForStage("code");
    const parentId = (await lastRun(server, taskId)).id;
    const childId = await server.startRun("child", { parentId });
    await host.waitForStage("child");
    const grandchildId = await server.startRun("grandchild", { parentId: childId });
    await host.waitForStage("grandchild");
    return { taskId, runIds: [parentId, childId, grandchildId] };
  }

  hostTest("stops its child runs and theirs, and a retry starts the stage again", TWO_STAGES, async (host) => {
    const server = await host.serve();
    const { taskId, runIds } = await startWithChildren(host, server);
    const other = await server.startRun("other");

    await server.stopTask(taskId);
    await waitForStopped(host, server, taskId);
    const tree = await listTree(host, taskId);
    expect(tree.map((run) => run.id).sort()).toEqual([...runIds].sort());
    expect(tree.map((run) => run.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    await server.waitForRun(other, "succeeded");
    await expect(server.startRun("late", { parentId: runIds[0] })).rejects.toThrow("was stopped");
    expect(host.hasBranch(taskId)).toBe(false);
    // Stopping it twice is fine.
    await server.stopTask(taskId);

    host.release("code");
    host.forge.opened = [];
    await server.retryTask(taskId);
    await expectFinished(host, server, taskId, ["code", "ship"]);
    expect(host.started().filter((stage) => stage === "child")).toHaveLength(1);
  });

  hostTest("reaches runs that another server works on", TWO_STAGES, async (host) => {
    const first = await host.serve();
    const { taskId } = await startWithChildren(host, first);
    const second = await host.serve();
    await second.stopTask(taskId);
    await waitForStopped(host, second, taskId);
    expect(host.started()).not.toContain("ship");
  });

  hostTest("with a limit of 1 frees the place, also for a stage that waits", TWO_STAGES, async (host) => {
    host.hold("code");
    const server = await host.serve({ concurrency: 1 });
    const working = await server.start();
    await host.waitForStage("code");
    const waiting = await server.start();
    await waitFor("the stage to stand in line", async () => (await lastRun(server, waiting))?.status === "queued");
    const last = await server.start();

    await server.stopTask(waiting);
    expect((await server.getTask(waiting)).task.status).toBe("cancelled");
    expect((await lastRun(server, waiting)).status).toBe("cancelled");
    await server.stopTask(working);
    await host.waitForStage("code", 2);
    host.release("code");
    expect((await server.waitForEnd(last)).status).toBe("completed");
    expect(host.started()).toEqual(["code", "code", "ship"]);

    await server.retryTask(waiting);
    expect((await server.waitForEnd(waiting)).status).toBe("completed");
    expect(host.pushedWork(waiting)).toEqual(["code", "ship"]);
  });

  hostTest("closes its approval, and a retry opens the same one again", APPROVAL, async (host) => {
    const server = await host.serve();
    const taskId = await server.start();
    const gate = await server.waitForGate(taskId);
    await server.stopTask(taskId);
    expect((await server.waitForEnd(taskId)).status).toBe("cancelled");
    await expect(server.answer(gate, "approved")).rejects.toThrow("task was stopped");
    expect(host.started()).toEqual(["code"]);

    await server.retryTask(taskId);
    expect(await server.waitForGate(taskId)).toMatchObject({ id: gate.id });
    await Bun.sleep(LEASE_SEC * 1000 + 500);
    expect(host.started()).toEqual(["code"]);
    await server.answer(gate, "approved");
    await expectFinished(host, server, taskId, ["code", "ship"]);
  });

  hostTest("and answering it at the same time never do both", APPROVAL, async (host) => {
    const servers = [await host.serve(), await host.serve()] as const;
    for (let round = 0; round < 4; round += 1) {
      const taskId = await servers[0].start({ opensPr: false });
      const gate = await servers[0].waitForGate(taskId);
      host.hold("ship");
      const answered = servers[0].answer(gate, "approved").then(() => true, () => false);
      await servers[1].stopTask(taskId);
      expect((await servers[1].getTask(taskId)).task.status).toBe("cancelled");
      const wasAnswered = await answered;
      await waitForStopped(host, servers[0], taskId);
      const status = await host.withStore(async (store) => (await store.getGate(gate.id))!.status);
      expect(status).toBe(wasAnswered ? "answered" : "expired");
      host.release("ship");
    }
  });

  hostTest("is refused while its pull request is being opened", TWO_STAGES, async (host) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    host.forge.hold = promise;
    const server = await host.serve();
    const taskId = await server.start();
    await waitFor("the pull request to be opening", () => host.forge.requests === 1);
    await expect(server.stopTask(taskId)).rejects.toThrow("is being opened");
    await Bun.sleep(100);
    resolve();
    await expectFinished(host, server, taskId, ["code", "ship"]);
    await expect(server.stopTask(taskId)).rejects.toThrow("already ended");
  });

  for (const crashAt of ["after stopTask .", "before stopTask ."]) {
    hostTest(`holds after a crash ${crashAt}`, TWO_STAGES, async (host) => {
      const first = await host.serve({ crashAt });
      const { taskId } = await startWithChildren(host, first);
      await first.stopTask(taskId).catch(() => {});
      await first.crashed();
      const second = await host.serve();
      if (crashAt.startsWith("before")) {
        await host.waitForStage("code", 2);
        await second.stopTask(taskId);
      }
      await waitForStopped(host, second, taskId);
      expect(host.started()).not.toContain("ship");
    });
  }

  hostTest("works while a server that took it over runs it", TWO_STAGES, async (host) => {
    host.hold("ship");
    const first = await host.serve();
    const taskId = await first.start();
    await host.waitForStage("ship");
    await first.crash();
    const second = await host.serve();
    await host.waitForStage("ship", 2);
    await second.stopTask(taskId);
    await waitForStopped(host, second, taskId);

    host.release("ship");
    await second.retryTask(taskId);
    await expectFinished(host, second, taskId, ["code", "ship"]);
  });

  hostTest("works from the command line, with and without a server", TWO_STAGES, async (host) => {
    const server = await host.serve();
    host.hold("ship");
    const taskId = await server.start();
    await host.waitForStage("ship");
    expect(await host.cli("task", "cancel", taskId)).toContain(`Task ${taskId} status=cancelled`);
    await waitForStopped(host, server, taskId);

    const remote = ["--server", server.url];
    host.release("ship");
    host.fail("ship");
    expect(await host.cli("task", "retry", taskId, ...remote)).toContain(`Task ${taskId} status=running`);
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    await expect(host.cli("task", "cancel", taskId, ...remote)).rejects.toThrow("already ended with status 'failed'");
    await expect(host.cli("task", "retry", "task-none", ...remote)).rejects.toThrow("not found");
    await expect(host.cli("task", "retry", taskId, "--max-task-tokens", "lots")).rejects.toThrow("must be a number");

    host.allow("ship");
    // "Without a server": stop it first, so its worker can't claim the retried task before the CLI's
    // own orchestrator does — if it does, the CLI only prints the task's state (running) and returns.
    await server.stop();
    expect(await host.cli("task", "retry", taskId)).toContain(`Task ${taskId} status=completed`);
    const done = await host.withStore((store) => store.getTask(taskId));
    expect(done?.status).toBe("completed");
    expect(host.pushedWork(taskId)).toEqual(["code", "ship"]);
  });
});

describe.each(DATABASES)("a task's limit (%s)", (database) => {
  const hostTest = (name: string, budgets: object | undefined, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: TWO_STAGES, database, budgets })), TEST_TIMEOUT_MS);

  hostTest("counts child runs, and lets running stages finish", { maxTaskTokens: 100 }, async (host) => {
    host.useTokens("code", 60);
    host.useTokens("child", 20);
    host.useTokens("grandchild", 20);
    host.hold("code");
    const server = await host.serve();
    const taskId = await server.start();
    await host.waitForStage("code");
    const parentId = (await lastRun(server, taskId)).id;
    const childId = await server.startRun("child", { parentId });
    await server.waitForRun(childId, "succeeded");
    await server.waitForRun(await server.startRun("grandchild", { parentId: childId }), "succeeded");
    host.release("code");

    const task = await server.waitForEnd(taskId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("limit of 100 tokens");
    expect(task.errorMessage).toContain("has used 100");
    expect(task.errorMessage).toContain("'ship' didn't start");
    expect(host.started()).not.toContain("ship");
    expect((await server.getRun(parentId)).run.status).toBe("succeeded");
    await expect(server.startRun("late", { parentId })).rejects.toThrow("limit of 100 tokens");

    await expect(server.retryTask(taskId)).rejects.toThrow("TASK_LIMIT_REACHED");
    await expect(server.retryTask(taskId, { maxTaskTokens: 90 })).rejects.toThrow("limit of 90 tokens");
    await expect(server.retryTask(taskId, { maxTaskTokens: -1 })).rejects.toThrow("0 or higher");
    await server.retryTask(taskId, { maxTaskTokens: 200 });
    await expectFinished(host, server, taskId, ["code", "ship"]);
    expect(host.started().filter((stage) => stage === "code")).toHaveLength(1);
  });

  hostTest("counts failed attempts, and can be lifted for one task", { maxTaskTokens: 100 }, async (host) => {
    host.useTokens("code", 60);
    host.fail("code");
    const server = await host.serve();
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    await server.retryTask(taskId);
    await host.waitForStage("code", 2);
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    await expect(server.retryTask(taskId)).rejects.toThrow("has used 120");

    host.allow("code");
    await server.retryTask(taskId, { maxTaskTokens: 0 });
    await expectFinished(host, server, taskId, ["code", "ship"]);
  });

  hostTest("stops a child run that still waits for its turn", undefined, async (host) => {
    const server = await host.serve({ concurrency: 1 });
    host.useTokens("code", 60);
    host.hold("code");
    const taskId = await server.start({ budget: { maxTaskTokens: 50 } });
    await host.waitForStage("code");
    const childId = await server.startRun("child", { parentId: (await lastRun(server, taskId)).id });
    host.release("code");
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    const child = await server.waitForRun(childId, "failed");
    expect(child.errorCode).toBe("TASK_LIMIT_REACHED");
    expect(host.started()).toEqual(["code"]);
  });

  hostTest("doesn't keep finished work from getting its pull request", undefined, async (host) => {
    host.useTokens("ship", 500);
    host.forge.isBroken = true;
    const server = await host.serve();
    const taskId = await server.start({ budget: { maxTaskTokens: 100 } });
    expect((await server.waitForEnd(taskId)).errorMessage).toContain("The forge is down");
    host.forge.isBroken = false;
    await server.retryTask(taskId);
    await expectFinished(host, server, taskId, ["code", "ship"]);
  });
});
