import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  CustomCliHarnessAdapter,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const SECRET = "dummy-value-that-must-stay-out";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** The sample factory in a folder of its own, with an agent that is a shell script. */
function createEngine(script = "true", harnessType = "scripted") {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-version-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const factory = { ...compiled.factory, rootDir: join(dir, "factory") };
  mkdirSync(factory.rootDir);

  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  const options = {
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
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
  return { factory, store, engine, orchestrator };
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

test("a run finds its hooks after the factory's folder has moved", async () => {
  const { factory, engine } = createEngine("true", "claude-code");
  writeFileSync(join(factory.rootDir, "guard.json"), JSON.stringify({ hooks: { Stop: [] } }));
  factory.workers.foreman!.hooks = [
    { format: "claude-code", path: "guard.json", strict: true, onAsk: "deny", allowDeferred: false },
  ];
  const { run } = await engine.enqueueRun({ prompt: "Hi", worker: "foreman" });
  const rootDir = `${factory.rootDir}-moved`;
  renameSync(factory.rootDir, rootDir);
  engine.setFactory({ ...factory, rootDir });
  expect(await engine.executeRun(run.id)).toMatchObject({ status: "succeeded" });
});
