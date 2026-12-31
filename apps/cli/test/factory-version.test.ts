import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DATABASES, type Host, type Server } from "./blueprint-host.ts";

/** These tests change the factory of real `deepfactory serve` processes while work is under way. */
const TEST_TIMEOUT_MS = 40_000;

afterEach(cleanUp);

const FACTORY = `
schemaVersion: "0.2.0"
name: changing-factory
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
      gates: { signoff: { prompt: Is it good?, outputs: "A yes" } }
      to: build
    build: { worker: foreman, prompt: Build it., to: end }
`;

const saveVersion = (server: Server, version: string) =>
  server.saveFactoryFile(
    "workers/foreman/worker.md",
    `---\ndescription: The foreman.\nworkerRole: foreman\n---\nVersion ${version}.\n`,
  );

describe.each(DATABASES)("a factory that changes (%s)", (database) => {
  const hostTest = (name: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);

  hostTest("reaches new runs at once, and no reply or child of an earlier run", async (host) => {
    const server = await host.serve();
    await saveVersion(server, "one");
    const runId = await server.startRun("first", { worker: "foreman", opensPr: false });
    await server.waitForRun(runId, "succeeded");
    expect(host.instructionsFor("first")).toContain("Version one.");

    await saveVersion(server, "two");
    await server.waitForRun(await server.startRun("second", { worker: "foreman", opensPr: false }), "succeeded");
    expect(host.instructionsFor("second")).toContain("Version two.");
    await server.reply(runId, "Blueprint Stage: reply");
    expect(host.instructionsFor("reply")).toContain("Version one.");
    const childId = await server.startRun("child", { worker: "foreman", parentId: runId });
    await server.waitForRun(childId, "succeeded");
    expect(host.instructionsFor("child")).toContain("Version one.");

    await server.stop();
    const restarted = await host.serve();
    await restarted.reply(runId, "Blueprint Stage: later-reply");
    expect(host.instructionsFor("later-reply")).toContain("Version one.");
    await restarted.reply(childId, "Blueprint Stage: child-reply");
    expect(host.instructionsFor("child-reply")).toContain("Version one.");
    const grandchildId = await restarted.startRun("grandchild", { worker: "foreman", parentId: childId });
    await restarted.waitForRun(grandchildId, "succeeded");
    expect(host.instructionsFor("grandchild")).toContain("Version one.");
  });

  hostTest("can get an automation without a restart", async (host) => {
    const server = await host.serve();
    await saveVersion(server, "two");
    await server.saveFactoryFile(
      "automations/tidy/automation.md",
      `---\ntriggers: [{ provider: github, event: issue_labeled }]\nx-mode: run\n---\nBlueprint Stage: tidy\n`,
    );
    const res = await fetch(`${server.url}/api/automations/tidy/trigger`, { method: "POST" });
    expect(res.ok).toBe(true);
    expect(host.instructionsFor("tidy")).toContain("Version two.");
  });

  hostTest("doesn't change a run that starts again after a crash", async (host) => {
    const server = await host.serve();
    await saveVersion(server, "one");
    host.hold("work");
    const runId = await server.startRun("work", { worker: "foreman", opensPr: false });
    await host.waitForStage("work");
    await saveVersion(server, "two");
    await server.crash();

    const restarted = await host.serve();
    await host.waitForStage("work", 2);
    host.release("work");
    await restarted.waitForRun(runId, "succeeded");
    expect(host.instructionsFor("work")).toContain("Version one.");
  });

  hostTest("doesn't change a task, its retry, or the replies and children of its stages", async (host) => {
    const server = await host.serve();
    await saveVersion(server, "one");
    host.fail("build");
    const blueprintRunId = await server.start({ opensPr: false });
    const gate = await server.waitForGate(blueprintRunId);
    await saveVersion(server, "two");
    await server.stop();

    const restarted = await host.serve();
    await restarted.answer(gate, "yes");
    expect((await restarted.waitForEnd(blueprintRunId)).status).toBe("failed");
    expect(host.instructionsFor("build")).toContain("Version one.");
    host.allow("build");
    await restarted.retryBlueprintRun(blueprintRunId);
    await host.waitForStage("build", 2);
    expect((await restarted.waitForEnd(blueprintRunId)).status).toBe("completed");
    expect(host.instructionsFor("build")).toContain("Version one.");

    const { id: stageRunId } = (await restarted.listRuns(blueprintRunId)).at(-1)!;
    await restarted.reply(stageRunId, "Blueprint Stage: reply");
    expect(host.instructionsFor("reply")).toContain("Version one.");
    const childId = await restarted.startRun("child", { worker: "foreman", parentId: stageRunId });
    await restarted.waitForRun(childId, "succeeded");
    expect(host.instructionsFor("child")).toContain("Version one.");

    await restarted.waitForGate(await restarted.start({ opensPr: false }));
    expect(host.instructionsFor("plan")).toContain("Version two.");
  });

  hostTest("stays the same for an earlier version's run from its next reply on", async (host) => {
    const startedAt = new Date().toISOString();
    await host.withStore((store) =>
      store.createRun({
        id: "run-old",
        scopePath: [],
        workerName: "foreman",
        harnessType: "scripted",
        status: "succeeded",
        startedAt,
        finishedAt: startedAt,
      }),
    );
    const server = await host.serve();
    await saveVersion(server, "two");
    await server.reply("run-old", "Blueprint Stage: reply");
    expect(host.instructionsFor("reply")).toContain("Version two.");
    await saveVersion(server, "three");
    await server.reply("run-old", "Blueprint Stage: later-reply");
    expect(host.instructionsFor("later-reply")).toContain("Version two.");
  });
});
