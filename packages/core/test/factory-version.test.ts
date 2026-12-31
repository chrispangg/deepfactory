import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  CustomCliHarnessAdapter,
  DeterministicBlueprintEvaluator,
  type RunFactoryPayload,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const SECRET = "dummy-value-that-must-stay-out";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** The sample factory in a folder of its own, with an agent that is a shell script. */
function createEngine(script = "true", harnessType = "scripted") {
  return createEngineWithSandbox(script, harnessType);
}

function createEngineWithSandbox(
  script = "true",
  harnessType = "scripted",
  runnerSeedFiles?: Record<string, string>,
) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-version-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const factory = { ...compiled.factory, rootDir: join(dir, "factory") };
  mkdirSync(factory.rootDir);

  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  const baseSandbox = new LocalSandboxProvider();
  const sandboxProvider: LocalSandboxProvider = baseSandbox;
  if (runnerSeedFiles) {
    const origAllocate = baseSandbox.allocate.bind(baseSandbox);
    baseSandbox.allocate = async (req) => {
      const handle = await origAllocate(req);
      await baseSandbox.putFiles(handle, runnerSeedFiles);
      return handle;
    };
  }
  const options = {
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider,
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } }),
    harnesses: {
      [harnessType]: new CustomCliHarnessAdapter({
        type: harnessType,
        binary: "sh",
        argsTemplate: ["-c", script],
        outputFormat: "plain",
      }),
    },
    forceHarnessType: harnessType,
  };
  const engine = new CloudAgentRunEngine({ ...options, factory });
  const orchestrator = new BlueprintOrchestrator({ ...options, runEngine: engine });
  return { factory, store, engine, orchestrator, sandboxProvider };
}

test("saves the names of secrets and never their values, once for each version", async () => {
  const { factory, store, engine, orchestrator } = createEngine(
    'echo "token has ${#NPM_READ_TOKEN} characters"',
  );
  const { run } = await engine.enqueueRun({ prompt: "Hi", worker: "implementer" });
  const finished = await engine.executeRun(run.id);
  expect(finished.outputs?.summary).toContain(`token has ${SECRET.length} characters`);

  const saved = await store.getSnapshot(finished.factorySnapshotId!);
  expect(saved?.compiledIr.workers.implementer?.secrets).toContain("NPM_READ_TOKEN");
  expect(JSON.stringify(saved)).not.toContain(SECRET);

  const again = await engine.enqueueRun({ prompt: "Hi", worker: "implementer" });
  expect(again.run.factorySnapshotId).toBe(run.factorySnapshotId!);
  const task = await orchestrator.startTask(factory, { prompt: "Hi" });
  expect(task.snapshotId).toBe(run.factorySnapshotId!);
  const pinned = await orchestrator.startTask(factory, { prompt: "Hi", gitSha: "abc123" });
  expect(pinned.snapshotId).not.toBe(task.snapshotId);
  expect(await store.getSnapshot(pinned.snapshotId)).toMatchObject({ gitSha: "abc123" });
});

test("a child run follows the spawnableBy rules its parent started with", async () => {
  const { factory, engine } = createEngine();
  const { run: parent } = await engine.enqueueRun({ prompt: "Hi", worker: "foreman" });
  const closed = structuredClone(factory);
  closed.workers.implementer!.spawnableBy = ["task-worker"];
  engine.setFactory(closed);

  const { run: child } = await engine.spawnChildRun(parent.id, { prompt: "Help", worker: "implementer" });
  expect(child.factorySnapshotId).toBe(parent.factorySnapshotId!);
  const { run: late } = await engine.enqueueRun({ prompt: "Hi", worker: "foreman" });
  await expect(engine.spawnChildRun(late.id, { prompt: "Help", worker: "implementer" })).rejects.toThrow(
    "not permitted",
  );
});

test("a run reads its hooks from the runner even after the factory's folder has moved", async () => {
  const { factory, engine, sandboxProvider } = createEngineWithSandbox("true", "claude-code", {
    "/opt/hooks/guard.json": JSON.stringify({ hooks: { Stop: [] } }),
  });
  factory.workers.foreman!.hooks = [
    { format: "claude-code", path: "/opt/hooks/guard.json", strict: true, onAsk: "deny", allowDeferred: false },
  ];
  const { run } = await engine.enqueueRun({ prompt: "Hi", worker: "foreman" });
  const rootDir = `${factory.rootDir}-moved`;
  renameSync(factory.rootDir, rootDir);
  engine.setFactory({ ...factory, rootDir });
  expect(await engine.executeRun(run.id)).toMatchObject({ status: "succeeded" });
  expect(sandboxProvider).toBeDefined();
});

test("serves pinned Blueprint and factory files for tasks, runs, and children even after disk edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-run-factory-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const factoryDir = join(dir, "factory");
  cpSync(SAMPLE_FACTORY, factoryDir, { recursive: true });

  const compiledV1 = compileFactory(factoryDir);
  if (!compiledV1.ok) throw new Error(JSON.stringify(compiledV1.diagnostics));

  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  const eventBus = new ControlPlaneEventBus();
  const options = {
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } }),
    harnesses: {
      scripted: new CustomCliHarnessAdapter({
        type: "scripted",
        binary: "sh",
        argsTemplate: ["-c", "echo ok"],
        outputFormat: "plain",
      }),
    },
    forceHarnessType: "scripted",
    eventBus,
  };
  const runEngine = new CloudAgentRunEngine({ ...options, factory: compiledV1.factory });
  const orchestrator = new BlueprintOrchestrator({
    ...options,
    evaluator: new DeterministicBlueprintEvaluator(),
    runEngine,
  });

  const handler = createControlPlaneHandler({
    factory: compiledV1.factory,
    orchestrator,
    runEngine,
    stateStore: store,
    artifactStore: options.artifactStore,
    eventBus,
  });

  // Start a task and a standalone run (+ child) on v1
  const taskV1 = await orchestrator.startTask(compiledV1.factory, { prompt: "Build v1" });
  const { run: runV1 } = await runEngine.enqueueRun({ prompt: "Standalone v1", worker: "foreman" });
  const { run: childV1 } = await runEngine.spawnChildRun(runV1.id, {
    prompt: "Child v1",
    worker: "implementer",
  });

  // Edit factory.yaml on disk (v2) and reload factory
  const originalYaml = readFileSync(join(factoryDir, "factory.yaml"), "utf8");
  const editedYaml = originalYaml.replace(
    /^description:.*$/m,
    "description: Edited v2 description.",
  );
  expect(editedYaml).not.toBe(originalYaml);
  writeFileSync(join(factoryDir, "factory.yaml"), editedYaml, "utf8");
  const compiledV2 = compileFactory(factoryDir);
  if (!compiledV2.ok) throw new Error(JSON.stringify(compiledV2.diagnostics));
  runEngine.setFactory(compiledV2.factory);
  const taskV2 = await orchestrator.startTask(compiledV2.factory, { prompt: "Build v2" });

  // Serve with v2 as the server's live factory
  const handlerV2 = createControlPlaneHandler({
    factory: compiledV2.factory,
    orchestrator,
    runEngine,
    stateStore: store,
    artifactStore: options.artifactStore,
    eventBus,
  });

  // Task v1 still sees v1's pinned files and Blueprint
  const taskV1Res = await handlerV2(new Request(`http://localhost/api/tasks/${taskV1.id}/factory`));
  expect(taskV1Res.status).toBe(200);
  const taskV1Payload = (await taskV1Res.json()) as RunFactoryPayload;
  expect(taskV1Payload.sourceKind).toBe("server");
  expect(taskV1Payload.filesAvailable).toBe(true);
  const v1Manifest = taskV1Payload.files.find((f) => f.path === "factory.yaml");
  expect(v1Manifest?.content).toBe(originalYaml);
  expect(taskV1Payload.blueprintGraph.nodes.some((n) => n.id === "spec" && n.promptFile)).toBe(true);

  // Task detail also returns pinned blueprintGraph for server-factory tasks
  const detailV1Res = await handlerV2(new Request(`http://localhost/api/tasks/${taskV1.id}`));
  expect(detailV1Res.status).toBe(200);
  const detailV1 = (await detailV1Res.json()) as { blueprintGraph?: { nodes: Array<{ id: string }> } };
  expect(detailV1.blueprintGraph?.nodes.some((n) => n.id === "triage")).toBe(true);

  // Task v2 sees v2's edited factory.yaml
  const taskV2Res = await handlerV2(new Request(`http://localhost/api/tasks/${taskV2.id}/factory`));
  const taskV2Payload = (await taskV2Res.json()) as RunFactoryPayload;
  expect(taskV2Payload.files.find((f) => f.path === "factory.yaml")?.content).toBe(editedYaml);
  expect(taskV2Payload.snapshotId).not.toBe(taskV1Payload.snapshotId);

  // Standalone run v1 and its child both see v1's pinned files
  for (const id of [runV1.id, childV1.id]) {
    const res = await handlerV2(new Request(`http://localhost/api/v1/runs/${id}/factory`));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as RunFactoryPayload;
    expect(payload.snapshotId).toBe(runV1.factorySnapshotId!);
    expect(payload.files.find((f) => f.path === "factory.yaml")?.content).toBe(originalYaml);
  }

  // Legacy snapshot saved without files does NOT leak newer v2 files from disk when factory changed
  await store.saveSnapshot({
    id: "snap-legacy-no-files",
    factoryName: compiledV1.factory.name,
    compiledIr: compiledV1.factory,
    createdAt: new Date().toISOString(),
  });
  await store.createBlueprintRun({
    id: "task-legacy",
    snapshotId: "snap-legacy-no-files",
    triggerSource: "test",
    prompt: "Legacy task",
    status: "completed",
    scopeStack: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const legacyRes = await handlerV2(new Request("http://localhost/api/tasks/task-legacy/factory"));
  expect(legacyRes.status).toBe(200);
  const legacyPayload = (await legacyRes.json()) as RunFactoryPayload;
  expect(legacyPayload.filesAvailable).toBe(false);
  expect(legacyPayload.files).toEqual([]);
  expect(legacyPayload.blueprintGraph.nodes.length).toBeGreaterThan(0);

  // Same legacy snapshot on a handler whose live factory still matches compiledV1 reads from disk
  const legacySameRes = await handler(new Request("http://localhost/api/tasks/task-legacy/factory"));
  expect(legacySameRes.status).toBe(200);
  const legacySamePayload = (await legacySameRes.json()) as RunFactoryPayload;
  expect(legacySamePayload.filesAvailable).toBe(true);
  expect(legacySamePayload.files.length).toBeGreaterThan(0);
});
