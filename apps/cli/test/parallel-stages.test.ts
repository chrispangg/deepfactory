import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DATABASES, type Host, type Server, waitFor } from "./blueprint-host.ts";

/** These tests check Blueprint stages that run at the same time, on real `specfoundry serve` processes. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const factory = (blueprint: string) => `
schemaVersion: "0.2.0"
name: parallel-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
${blueprint}`;

const gate = (name: string) =>
  `gates: { ${name}: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }`;

const THREE = factory(`
  x-deepfactory: { parallel: [[backend, frontend, guide]] }
  start: { to: plan }
  stages:
    plan: { worker: foreman, prompt: Plan it., to: backend }
    backend: { worker: builder, prompt: Build the API., to: frontend }
    frontend: { worker: builder, prompt: Build the page., to: guide }
    guide: { worker: builder, prompt: Write the guide., to: ship }
    ship: { worker: foreman, inputs: What was done, prompt: Ship it., to: end }
`);
const TWO_APPROVALS = factory(`
  x-deepfactory: { parallel: [[backend, frontend]] }
  start: { to: backend }
  stages:
    backend: { worker: builder, prompt: Build the API., ${gate("api")}, to: frontend }
    frontend: { worker: builder, prompt: Build the page., ${gate("page")}, to: ship }
    ship: { worker: foreman, inputs: What was done, prompt: Ship it., to: end }
`);
const GROUP_AS_BRANCH = factory(`
  x-deepfactory: { parallel: [[build, guide]] }
  start: { to: build }
  stages:
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      to: guide
    guide: { worker: builder, prompt: Write the guide., to: end }
`);
const INSIDE_GROUP = factory(`
  start: { to: build }
  stages:
    build:
      worker: builder
      x-deepfactory: { parallel: [[backend, frontend]] }
      start: { to: backend }
      stages:
        backend: { worker: builder, prompt: Build the API., to: frontend }
        frontend: { worker: builder, prompt: Build the page., to: end }
      ${gate("signoff")}
      to: ship
    ship: { worker: foreman, prompt: Ship it., to: end }
`);
const SENT_BACK = factory(`
  x-deepfactory: { parallel: [[backend, frontend]] }
  start: { to: backend }
  stages:
    backend: { worker: builder, prompt: Build the API., to: frontend }
    frontend: { worker: builder, prompt: Build the page., to: review }
    review:
      worker: foreman
      prompt: Review it.
      ${gate("review")}
      to:
        - { stage: backend, when: revise }
        - { stage: end, when: approved }
`);

/** Gives each of these stages a file of its own, so that their work never conflicts. */
function useOwnFiles(host: Host, ...stages: string[]): void {
  for (const stage of stages) host.writeTo(stage, `${stage}.txt`);
}

async function expectPushed(host: Host, server: Server, taskId: string, files: Record<string, string[]>) {
  const task = await server.waitForEnd(taskId);
  expect([task.status, task.errorMessage]).toEqual(["completed", undefined]);
  for (const [file, lines] of Object.entries(files)) {
    expect([file, host.pushedWork(taskId, file)]).toEqual([file, lines]);
  }
  expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
  expect(host.sandboxes()).toEqual([]);
}

describe.each(DATABASES)("stages that run at the same time (%s)", (database) => {
  const hostTest = (name: string, blueprint: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: blueprint, database })), TEST_TIMEOUT_MS);

  for (const concurrency of [1, 2, 3]) {
    hostTest(`give the same result with ${concurrency} at once`, THREE, async (host) => {
      useOwnFiles(host, "backend", "frontend", "guide");
      const stages = ["backend", "frontend", "guide"];
      for (const stage of stages) host.hold(stage);
      const server = await host.serve({ concurrency });
      const taskId = await server.start();
      const working = () => host.started().filter((stage) => stages.includes(stage));
      await waitFor("the stages to start", () => working().length === concurrency);
      await Bun.sleep(300);
      expect(working()).toHaveLength(concurrency);
      for (const stage of stages) host.release(stage);

      await expectPushed(host, server, taskId, {
        "work.txt": ["plan", "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "guide.txt": ["guide"],
      });
      expect(host.started().sort()).toEqual(["backend", "frontend", "guide", "plan", "ship"]);
      for (const stage of stages) expect(host.promptFor("ship")).toContain(`${stage} finished`);

      const runs = await server.listRuns(taskId);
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
    const taskId = await server.start({ hasRepo: false });
    expect((await server.waitForEnd(taskId)).status).toBe("completed");
    expect(host.started().sort()).toEqual(["backend", "frontend", "guide", "plan", "ship"]);
    expect(host.promptFor("ship")).toContain("frontend finished");
  });

  hostTest("wait for their approvals on their own, answered in any order", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    // With one slot, the page can only be built if the waiting stage gave its slot back.
    const server = await host.serve({ concurrency: 1 });
    const taskId = await server.start();
    const [api] = await server.waitForGates(taskId, ["api"]);
    await host.waitForStage("frontend");
    expect((await server.getTask(taskId)).task.status).toBe("running");
    host.release("frontend");

    const [, page] = await server.waitForGates(taskId, ["api", "page"]);
    const waiting = await waitFor("the task to wait", async () => {
      const item = await server.getTask(taskId);
      return item.task.status === "waiting_on_gate" && item;
    });
    expect(waiting.openGate!.id).toBe(api!.id);

    await server.answer(page!, "approved");
    await server.waitForGates(taskId, ["api"]);
    expect(host.started()).toEqual(["backend", "frontend"]);
    await server.answer(api!, "approved");
    await expectPushed(host, server, taskId, {
      "work.txt": ["ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
    });
  });

  hostTest("repeat on their own when one is sent back", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    const server = await host.serve();
    const taskId = await server.start();
    const [api] = await server.waitForGates(taskId, ["api"]);
    await server.answer(api!, "revise", "Use fewer queries.");
    await host.waitForStage("backend", 2);
    expect(host.promptFor("backend")).toContain("Use fewer queries.");
    host.release("frontend");

    for (const answered of await server.waitForGates(taskId, ["api", "page"])) {
      await server.answer(answered, "approved");
    }
    await expectPushed(host, server, taskId, {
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
    const taskId = await server.start();
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!/event: gate_opened\ndata: .*"gateName":"api".*\n/.test(seen)) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The stream ended");
      seen += decoder.decode(value);
    }
    await reader.cancel();
    expect((await server.getTask(taskId)).task.status).toBe("running");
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
      const taskId = await server.start();
      await host.waitForStage("backend");
      host.commitToMain("README.md", "hello again\n");
      host.commitToMain("new.txt", "new\n");
      host.release("backend");
      if (first.length === 0) {
        for (const answered of await server.waitForGates(taskId, ["api", "page"])) {
          await server.answer(answered, "approved");
        }
      }
      await expectPushed(host, server, taskId, {
        "work.txt": [...first, "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "README.md": ["hello again"],
        "new.txt": ["new"],
      });
      expect(host.started()).not.toContain("merge");
      const { gitOutcome } = (await server.listRuns(taskId)).at(-1)!;
      expect(gitOutcome!.filesChanged).toBe(blueprint === THREE ? 4 : 3);
    });
  }

  hostTest("have an agent resolve what conflicts", THREE, async (host) => {
    useOwnFiles(host, "guide");
    host.say("backend", 1, "Added the API");
    const server = await host.serve();
    const taskId = await server.start();
    await expectPushed(host, server, taskId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
    const prompt = host.promptFor("merge");
    expect(prompt).toContain("Added the API");
    expect(prompt).toContain("- work.txt: ");
    expect(prompt).toContain("Found while merging 'frontend'.");
    expect(host.promptFor("ship")).toContain("merge finished");
    expect(host.forge.opened[0]!.description).not.toContain("Unresolved conflicts");
    const merge = (await server.listRuns(taskId)).at(-2)!;
    expect(merge.workerName).toBe("foreman");
  });

  hostTest("say so in the pull request when conflicts are left", THREE, async (host) => {
    useOwnFiles(host, "guide");
    host.leaveConflicts();
    const server = await host.serve();
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("completed");
    const { description } = host.forge.opened[0]!;
    expect(description).toContain("### Unresolved conflicts\n\nA merge left conflicts that aren't resolved.");
    expect(description).toContain("Files with conflict markers: work.txt.");
    const merge = (await server.listRuns(taskId)).at(-2)!;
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
    const taskId = await server.start();
    await host.waitForStage("guide");
    await waitFor("the failure", async () =>
      (await server.listRuns(taskId)).some((run) => run.stageName === "frontend" && run.status === "failed"),
    );
    expect((await server.getTask(taskId)).task.status).toBe("running");
    host.release("guide");
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    expect(host.started()).not.toContain("ship");

    host.allow("frontend");
    await server.retryTask(taskId);
    await expectPushed(host, server, taskId, {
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
    const taskId = await server.start();
    const page = await server.waitForGate(taskId);
    expect(page.gateName).toBe("page");

    host.allow("backend");
    await server.retryTask(taskId);
    const gates = await server.waitForGates(taskId, ["api", "page"]);
    expect(gates[1]!.id).toBe(page.id);
    for (const answered of gates) await server.answer(answered, "approved");
    await expectPushed(host, server, taskId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
  });

  hostTest("fail once the approval is answered if another failed", TWO_APPROVALS, async (host) => {
    host.fail("backend");
    const server = await host.serve();
    const taskId = await server.start();
    await server.answer(await server.waitForGate(taskId), "approved");
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    expect(host.started().sort()).toEqual(["backend", "frontend"]);
  });

  hostTest("stop together, and a retry opens every approval again", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const taskId = await server.start();
    const before = await server.waitForGates(taskId, ["api", "page"]);
    await server.waitForGate(taskId);
    await server.stopTask(taskId);
    expect((await server.getTask(taskId)).openGates).toEqual([]);

    await server.retryTask(taskId);
    const after = await server.waitForGates(taskId, ["api", "page"]);
    expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
    for (const answered of after) await server.answer(answered, "approved");
    await expectPushed(host, server, taskId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
  });

  hostTest("stop together while they work", THREE, async (host) => {
    for (const stage of ["backend", "frontend", "guide"]) host.hold(stage);
    const server = await host.serve();
    const taskId = await server.start();
    for (const stage of ["backend", "frontend", "guide"]) await host.waitForStage(stage);
    await server.stopTask(taskId);
    expect((await server.waitForEnd(taskId)).status).toBe("cancelled");
    await waitFor("every run to end", async () =>
      (await server.listRuns(taskId)).slice(1).every((run) => run.status === "cancelled"),
    );
    await waitFor("the sandboxes to go", () => host.sandboxes().length === 0);
  });

  hostTest("can be groups, whose later stages build on their own work", GROUP_AS_BRANCH, async (host) => {
    host.writeTo("code", "code.txt");
    host.writeTo("check", "code.txt");
    const server = await host.serve();
    const taskId = await server.start();
    await expectPushed(host, server, taskId, { "code.txt": ["code", "check"], "work.txt": ["guide"] });
    const merge = (await server.listRuns(taskId)).at(-1)!;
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
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    host.allow("check");
    await server.retryTask(taskId);
    await expectPushed(host, server, taskId, { "code.txt": ["code", "check"], "work.txt": ["guide"] });
    const stages = (await server.listRuns(taskId)).map((run) => run.stageName ?? "merge");
    expect(stages.sort()).toEqual(["check", "check", "code", "guide", "merge"]);
  });

  for (const [moment, crashAt] of [
    ["before the approval opens", 'before commitTaskStep "gateName":"signoff"'],
    ["as the approval opens", 'after commitTaskStep "gateName":"signoff"'],
    ["as the approval is answered", "after answerGate revise"],
    ["as the group is sent back", 'after appendEvent "fromStage":"build"'],
  ] as const) {
    hostTest(`keep a group's approval after a crash ${moment}`, INSIDE_GROUP, async (host) => {
      useOwnFiles(host, "backend", "frontend");
      let server = await host.serve({ crashAt });
      const taskId = await server.start();
      if (moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      await server.answer(await server.waitForGate(taskId), "revise", "Use fewer colours.").catch(() => {});
      if (!moment.endsWith("opens")) {
        await server.crashed();
        server = await host.serve();
      }
      const again = await server.waitForGate(taskId);
      expect(host.started().sort()).toEqual(["backend", "backend", "frontend", "frontend"]);
      for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
      await server.answer(again, "approved");
      await expectPushed(host, server, taskId, {
        "backend.txt": ["backend", "backend"],
        "frontend.txt": ["frontend", "frontend"],
        "work.txt": ["ship"],
      });
    });
  }

  hostTest("count towards the stage limit, but their merge doesn't", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    const first = await host.serve({ maxSteps: 4 });
    const taskId = await first.start();
    const task = await first.waitForEnd(taskId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("Stopped before 'ship' after 4 stages");
    await first.stop();

    const second = await host.serve({ maxSteps: 5 });
    expect((await second.waitForEnd(await second.start())).status).toBe("completed");
  });

  hostTest("can be inside a group, whose approval comes after the merge", INSIDE_GROUP, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const taskId = await server.start();
    await server.answer(await server.waitForGate(taskId), "revise", "Use fewer colours.");
    await host.waitForStage("frontend", 2);
    const again = await server.waitForGate(taskId);
    for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
    await server.answer(again, "approved");
    await expectPushed(host, server, taskId, {
      "backend.txt": ["backend", "backend"],
      "frontend.txt": ["frontend", "frontend"],
      "work.txt": ["ship"],
    });
  });

  hostTest("all run again when a later stage goes back to the first", SENT_BACK, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    const server = await host.serve();
    const taskId = await server.start();
    await server.answer(await server.waitForGate(taskId), "revise", "Use fewer colours.");
    await host.waitForStage("review", 2);
    for (const stage of ["backend", "frontend"]) expect(host.promptFor(stage)).toContain("Use fewer colours.");
    await server.answer(await server.waitForGate(taskId), "approved");
    await expectPushed(host, server, taskId, {
      "backend.txt": ["backend", "backend"],
      "frontend.txt": ["frontend", "frontend"],
      "work.txt": ["review", "review"],
    });
  });

  hostTest("don't start once the task's limit is reached", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    host.useTokens("backend", 900);
    host.useTokens("frontend", 900);
    const server = await host.serve({ concurrency: 3 });
    const taskId = await server.start({ budget: { maxTaskTokens: 1000 } });
    const task = await server.waitForEnd(taskId);
    expect(task.status).toBe("failed");
    expect(task.errorMessage).toContain("retry the task with a higher limit");
    expect(host.started()).not.toContain("ship");

    await server.retryTask(taskId, { maxTaskTokens: 5000 });
    await expectPushed(host, server, taskId, {
      "work.txt": ["plan", "ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
      "guide.txt": ["guide"],
    });
  });

  for (const [moment, crashAt] of [
    ["before the stages are saved", 'before commitTaskStep "stageName":"backend"'],
    ["between saving two of them", 'after commitTaskStep "stageName":"backend"'],
    ["before their merge is saved", "before commitTaskStep Merged the work"],
    ["after their merge was saved", "after commitTaskStep Merged the work"],
    ["before the next stage is saved", 'before commitTaskStep "stageName":"ship"'],
  ] as const) {
    hostTest(`carry on after a crash ${moment}`, THREE, async (host) => {
      useOwnFiles(host, "backend", "frontend", "guide");
      const first = await host.serve({ crashAt });
      const taskId = await first.start();
      await first.crashed();
      const second = await host.serve();
      await expectPushed(host, second, taskId, {
        "work.txt": ["plan", "ship"],
        "backend.txt": ["backend"],
        "frontend.txt": ["frontend"],
        "guide.txt": ["guide"],
      });
      expect(host.started().filter((stage) => stage === "ship")).toHaveLength(1);
      const merges = (await second.listRuns(taskId)).filter((run) => !run.stageName);
      expect(merges).toHaveLength(1);
    });
  }

  hostTest("only start again after a crash if they were interrupted", THREE, async (host) => {
    useOwnFiles(host, "backend", "frontend", "guide");
    host.hold("frontend");
    host.hold("guide");
    const first = await host.serve();
    const taskId = await first.start();
    await host.waitForStage("frontend");
    await host.waitForStage("guide");
    await waitFor("backend to finish", async () =>
      (await first.listRuns(taskId)).some((run) => run.stageName === "backend" && run.status === "succeeded"),
    );
    await first.crash();
    host.release("frontend");
    host.release("guide");

    const second = await host.serve();
    await expectPushed(host, second, taskId, {
      "work.txt": ["plan", "ship"],
      "backend.txt": ["backend"],
      "frontend.txt": ["frontend"],
      "guide.txt": ["guide"],
    });
    expect(host.started().sort()).toEqual([
      ...["backend", "frontend", "frontend", "guide", "guide", "plan", "ship"],
    ]);
  });

  hostTest("keep their approvals over a crash, and ask for each once", TWO_APPROVALS, async (host) => {
    useOwnFiles(host, "backend", "frontend");
    host.hold("frontend");
    const first = await host.serve();
    const taskId = await first.start();
    const [api] = await first.waitForGates(taskId, ["api"]);
    await host.waitForStage("frontend");
    await first.crash();
    host.release("frontend");

    const second = await host.serve();
    const gates = await second.waitForGates(taskId, ["api", "page"]);
    expect(gates[0]!.id).toBe(api!.id);
    for (const answered of gates) await second.answer(answered, "approved");
    await expectPushed(host, second, taskId, { "backend.txt": ["backend"], "frontend.txt": ["frontend"] });
    const events = await host.withStore((store) => store.listEvents({ taskId }));
    expect(events.filter(({ event }) => event.kind === "gate_opened")).toHaveLength(2);
  });

  hostTest("resolve conflicts again if a crash cut that short", THREE, async (host) => {
    host.hold("merge");
    useOwnFiles(host, "guide");
    const first = await host.serve();
    const taskId = await first.start();
    await host.waitForStage("merge");
    await first.crash();
    host.release("merge");
    const second = await host.serve();
    await expectPushed(host, second, taskId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
  });

  hostTest("retry only the merge if resolving conflicts failed", THREE, async (host) => {
    host.fail("merge");
    useOwnFiles(host, "guide");
    const server = await host.serve();
    const taskId = await server.start();
    expect((await server.waitForEnd(taskId)).status).toBe("failed");
    host.allow("merge");
    await server.retryTask(taskId);
    await expectPushed(host, server, taskId, {
      "work.txt": ["plan", "backend", "frontend", "merge", "ship"],
      "guide.txt": ["guide"],
    });
    expect(host.started().filter((stage) => stage === "backend")).toHaveLength(1);
  });
});
