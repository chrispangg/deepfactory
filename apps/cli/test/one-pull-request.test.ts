import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DATABASES, type Host, type Server, waitFor } from "./blueprint-host.ts";

/** These tests check, on real `deepfactory serve` processes, when a Blueprint opens its pull request. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const factory = (blueprint: string) => `
schemaVersion: "0.2.0"
name: one-pull-request-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
${blueprint}`;

const group = (gates = "") => `
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      ${gates}`;
const SIGNOFF = `gates: { signoff: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }`;

const GROUP_IN_THE_MIDDLE = factory(`
  start: { to: plan }
  stages:
    plan: { worker: foreman, prompt: Plan it., to: build }
    ${group()}
      to: ship
    ship: { worker: foreman, prompt: Ship it., to: end }
`);
const GROUP_APPROVAL = factory(`
  start: { to: build }
  stages:
    ${group(SIGNOFF)}
      to: end
`);
const APPROVAL_ON_LAST_STAGE = factory(`
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: ship }
    ship:
      worker: foreman
      prompt: Ship it.
      ${SIGNOFF}
      to: end
`);
const LAST_STAGE_LOOPS = factory(`
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: ship }
    ship:
      worker: foreman
      prompt: Ship it.
      to:
        - { stage: code, when: redo }
        - { stage: end, when: finished }
`);
const TWO_STAGES = factory(`
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`);

describe.each(DATABASES)("a Blueprint's pull request (%s)", (database) => {
  const hostTest = (name: string, blueprint: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: blueprint, database })), TEST_TIMEOUT_MS);

  async function expectOnePr(host: Host, server: Server, blueprintRunId: string, work: string[]) {
    expect(await server.waitForEnd(blueprintRunId)).toMatchObject({ status: "completed" });
    expect(host.pushedWork(blueprintRunId)).toEqual(work);
    expect(host.forge.opened).toHaveLength(1);
    const runs = await server.listRuns(blueprintRunId);
    expect(runs.map((run) => run.gitOutcome?.prUrl)).toEqual([
      ...runs.slice(1).map(() => undefined),
      "http://forge.test/mr/1",
    ]);
  }

  hostTest("opens after the last stage, not after a group in the middle", GROUP_IN_THE_MIDDLE, async (host) => {
    const server = await host.serve();
    host.hold("ship");
    host.say("ship", 1, "Shipped with care");
    const blueprintRunId = await server.start();
    await host.waitForStage("ship");
    expect(host.forge.requests).toBe(0);
    expect(host.hasBranch(blueprintRunId)).toBe(false);

    host.release("ship");
    await expectOnePr(host, server, blueprintRunId, ["plan", "code", "check", "ship"]);
    const [pr] = host.forge.opened;
    expect(pr!.title).toEndWith("Do the thing");
    expect(pr!.title).not.toContain("[ship]");
    expect(pr!.description).toContain(blueprintRunId);
    expect(pr!.description).toContain("Shipped with care");
  });

  for (const [name, blueprint, work] of [
    ["a group", GROUP_APPROVAL, ["code", "check"]],
    ["the last stage", APPROVAL_ON_LAST_STAGE, ["code", "ship"]],
  ] as const) {
    hostTest(`waits for an approval on ${name}`, blueprint, async (host) => {
      const server = await host.serve();
      const blueprintRunId = await server.start();
      const gate = await server.waitForGate(blueprintRunId);
      expect(host.hasBranch(blueprintRunId)).toBe(false);

      await server.answer(gate, "revise", "Try again.");
      const again = await server.waitForGate(blueprintRunId);
      expect(again.id).not.toBe(gate.id);
      expect(host.hasBranch(blueprintRunId)).toBe(false);

      await server.answer(again, "approved");
      expect(await server.waitForEnd(blueprintRunId)).toMatchObject({ status: "completed" });
      expect(host.forge.opened).toHaveLength(1);
      expect(host.pushedWork(blueprintRunId)).toEqual(host.started());
      expect(host.started().slice(0, work.length)).toEqual([...work]);
    });
  }

  hostTest("opens once when the last stage sends work back", LAST_STAGE_LOOPS, async (host) => {
    const server = await host.serve();
    host.say("ship", 1, "redo");
    host.say("ship", 2, "finished");
    const blueprintRunId = await server.start();
    await expectOnePr(host, server, blueprintRunId, ["code", "ship", "code", "ship"]);
  });

  hostTest("isn't opened for a task that failed or was stopped", TWO_STAGES, async (host) => {
    const server = await host.serve();
    host.hold("ship");
    const stopped = await server.start();
    await host.waitForStage("ship");
    await server.cancel((await server.listRuns(stopped)).at(-1)!.id);
    expect((await server.waitForEnd(stopped)).status).toBe("failed");

    host.release("ship");
    host.fail("ship");
    const failed = await server.start();
    expect((await server.waitForEnd(failed)).status).toBe("failed");

    expect(host.forge.requests).toBe(0);
    expect([stopped, failed].map(host.hasBranch)).toEqual([false, false]);
  });

  hostTest("isn't opened unless the task asked for one", TWO_STAGES, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start({ opensPr: false });
    expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.hasBranch(blueprintRunId)).toBe(false);
  });

  for (const crashAt of [
    'after commitBlueprintRunStep "scopeStack":\\[\\]',
    "before updateRun pushStarted",
  ]) {
    hostTest(`still opens after a crash ${crashAt}`, TWO_STAGES, async (host) => {
      const first = await host.serve({ crashAt });
      const blueprintRunId = await first.start();
      await first.crashed();
      expect(host.hasBranch(blueprintRunId)).toBe(false);

      await expectOnePr(host, await host.serve(), blueprintRunId, ["code", "ship"]);
      expect(host.started()).toEqual(["code", "ship"]);
    });
  }

  hostTest("isn't tried again after a crash that may have opened it", TWO_STAGES, async (host) => {
    const first = await host.serve({ crashAt: 'before updateRun "pushed":true' });
    const blueprintRunId = await first.start();
    await first.crashed();
    expect(host.forge.opened).toHaveLength(1);

    const second = await host.serve();
    const task = await second.waitForEnd(blueprintRunId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain(`'deepfactory/${blueprintRunId}'`);
    expect(host.forge.opened).toHaveLength(1);
    expect(host.started()).toEqual(["code", "ship"]);
  });

  async function crashDuringPush(host: Host): Promise<{ blueprintRunId: string; runId: string }> {
    const first = await host.serve({ crashAt: 'before updateRun "pushed":true' });
    const blueprintRunId = await first.start();
    await first.crashed();
    const runs = await host.withStore((store) => store.listRunsForBlueprintRun(blueprintRunId));
    const runId = runs.at(-1)!.id;
    expect(host.sandboxes()).toEqual([runId]);
    return { blueprintRunId, runId };
  }

  hostTest("leaves no sandbox behind when a crash cuts off the push", TWO_STAGES, async (host) => {
    const { blueprintRunId } = await crashDuringPush(host);
    const second = await host.serve();
    const task = await second.waitForEnd(blueprintRunId);
    expect(host.sandboxes()).toEqual([]);
    expect(task.errorMessage).toContain(`deepfactory task retry ${blueprintRunId}`);
    expect(task.errorMessage).toContain("--token");
  });

  hostTest("has its sandbox removed even if an earlier restart left it", TWO_STAGES, async (host) => {
    const { blueprintRunId, runId } = await crashDuringPush(host);
    await host.withStore((store) => store.updateBlueprintRun(blueprintRunId, { status: "failed" }));

    const second = await host.serve();
    await waitFor("the sandbox to be removed", () => host.sandboxes().length === 0);

    // A reply works in a sandbox for the same run, which another server must leave alone.
    host.hold("reply");
    const replied = second.reply(runId, "Blueprint Stage: reply");
    await host.waitForStage("reply");
    await host.serve();
    await Bun.sleep(500);
    expect(host.sandboxes()).toEqual([runId]);
    host.release("reply");
    await replied;
  });

  hostTest("isn't disturbed by another server that starts during the push", TWO_STAGES, async (host) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    host.forge.hold = promise;
    const first = await host.serve();
    const blueprintRunId = await first.start();
    await waitFor("the pull request to be opening", () => host.forge.requests === 1);
    await host.serve();
    await Bun.sleep(500);
    expect(host.sandboxes()).toHaveLength(1);
    resolve();
    await expectOnePr(host, first, blueprintRunId, ["code", "ship"]);
  });

  hostTest("is finished before the server stops", TWO_STAGES, async (host) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    host.forge.hold = promise;
    const first = await host.serve();
    const blueprintRunId = await first.start();
    await waitFor("the pull request to be opening", () => host.forge.requests === 1);
    const stopped = first.stop();
    await Bun.sleep(300);
    resolve();
    await stopped;

    await expectOnePr(host, await host.serve(), blueprintRunId, ["code", "ship"]);
  });

  hostTest("that can't be opened fails the task, and a follow-up opens it", TWO_STAGES, async (host) => {
    host.forge.isBroken = true;
    const server = await host.serve();
    const blueprintRunId = await server.start();
    const task = await server.waitForEnd(blueprintRunId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("The forge is down");
    const run = (await server.listRuns(blueprintRunId)).at(-1)!;
    expect(run.status).toBe("succeeded");
    expect(task.errorMessage).toContain(`deepfactory task retry ${blueprintRunId}`);

    host.forge.isBroken = false;
    await server.reply(run.id, "Open the pull request.");
    expect(host.forge.opened).toHaveLength(1);
    expect(host.pushedWork(blueprintRunId).slice(0, 2)).toEqual(["code", "ship"]);
  });

  hostTest("keeps its title when someone replies to its stage", TWO_STAGES, async (host) => {
    const server = await host.serve();
    const blueprintRunId = await server.start({ prompt: "Fix login" });
    await expectOnePr(host, server, blueprintRunId, ["code", "ship"]);
    const [opened] = host.forge.opened;
    expect(opened!.title).toEndWith("Fix login");
    expect(opened!.title).not.toContain("[ship]");

    host.forge.existing = 1;
    const run = (await server.listRuns(blueprintRunId)).at(-1)!;
    await server.replyLater(run.id, "Blueprint Stage: reply");
    await waitFor("the pull request to be updated", () => host.forge.updated.length === 1);
    expect(host.forge.updated[0]!.title).toBe(opened!.title);
  });

  describe("opened early by an earlier version", () => {
    async function startThenPushEarly(host: Host) {
      const server = await host.serve();
      host.hold("check");
      const blueprintRunId = await server.start();
      await host.waitForStage("check");
      host.pushEarly(blueprintRunId, ["plan", "code", "check"]);
      return { server, blueprintRunId };
    }

    hostTest("is updated while it is open", GROUP_IN_THE_MIDDLE, async (host) => {
      const { server, blueprintRunId } = await startThenPushEarly(host);
      host.forge.existing = 7;
      host.release("check");

      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.forge.opened).toHaveLength(0);
      expect(host.forge.updated).toHaveLength(1);
      expect(host.pushedWork(blueprintRunId)).toEqual(["plan", "code", "check", "ship"]);
      expect((await server.listRuns(blueprintRunId)).at(-1)!.gitOutcome?.prNumber).toBe(7);
    });

    hostTest("is followed by a new one once it was merged", GROUP_IN_THE_MIDDLE, async (host) => {
      const { server, blueprintRunId } = await startThenPushEarly(host);
      host.mergeEarly(blueprintRunId);
      host.release("check");
      await expectOnePr(host, server, blueprintRunId, ["plan", "code", "check", "ship"]);
    });

    hostTest("isn't opened again when everything in it was merged", GROUP_APPROVAL, async (host) => {
      const server = await host.serve();
      const blueprintRunId = await server.start();
      const gate = await server.waitForGate(blueprintRunId);
      host.pushEarly(blueprintRunId, ["code", "check"]);
      host.mergeEarly(blueprintRunId);
      await server.answer(gate, "approved");
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.forge.requests).toBe(0);
    });

    hostTest("isn't pushed again after an approval on its group", GROUP_APPROVAL, async (host) => {
      const server = await host.serve();
      const blueprintRunId = await server.start();
      const gate = await server.waitForGate(blueprintRunId);
      await host.withStore(async (store) => {
        const run = (await store.getRun(gate.runId))!;
        await store.updateRun(run.id, {
          repoSpec: { ...run.repoSpec!, autoCreatePr: true },
          gitOutcome: { ...run.gitOutcome!, pushed: true, prUrl: "http://forge.test/mr/7", prNumber: 7 },
        });
      });
      await server.answer(gate, "approved");
      expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
      expect(host.forge.requests).toBe(0);
    });
  });
});
