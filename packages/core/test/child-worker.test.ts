import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { type CompiledFactory, compileFactory, type NetworkPolicy } from "@deepagentsdk/factory-spec";
import { CloudAgentRunEngine } from "../src/index.ts";

const FACTORY_POLICY = { allowedHosts: ["factory.example"] };
const CLOSED = { allowedHosts: [] };

let dir: string;
let stateStore: SqliteStateStore;
let factory: CompiledFactory;
let engine: CloudAgentRunEngine;
/** The network policy of each sandbox, in the order they started. */
let policies: Array<NetworkPolicy | null | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deepfactory-child-worker-"));
  stateStore = new SqliteStateStore(join(dir, "state.db"));
  policies = [];
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const allocate = sandboxProvider.allocate.bind(sandboxProvider);
  sandboxProvider.allocate = (req) => {
    policies.push(req.networkPolicy);
    return allocate(req);
  };
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  const { foreman, implementer } = compiled.factory.workers;
  factory = {
    ...compiled.factory,
    networkPolicy: FACTORY_POLICY,
    workers: {
      foreman: { ...foreman!, networkPolicy: null, spawnableBy: ["foreman"] },
      implementer: { ...implementer!, networkPolicy: CLOSED, spawnableBy: ["foreman"] },
    },
  };
  engine = new CloudAgentRunEngine({
    factory,
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider,
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: "fake", SENTRY_API_TOKEN: "fake" } }),
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
  });
});

afterEach(async () => {
  await stateStore.close();
  rmSync(dir, { recursive: true, force: true });
});

const startRun = async (worker: string) =>
  (await engine.enqueueRun({ prompt: "Go", worker }, { deferWake: true })).run;
const spawn = (parentId: string, worker?: string) =>
  engine.spawnChildRun(parentId, { prompt: "Help", worker }, { deferWake: true });

describe("the worker a child run gets", () => {
  test.each(["nobody", "constructor", "Implementer"])("'%s' isn't in the factory, so nothing starts", async (name) => {
    const parent = await startRun("implementer");
    await expect(spawn(parent.id, name)).rejects.toThrow(
      `Worker '${name}' isn't in this factory. Choose one of: foreman, implementer.`,
    );
    await expect(startRun(name)).rejects.toThrow("isn't in this factory");
    expect(await engine.listChildRuns(parent.id)).toEqual([]);
  });

  test("spaces around a name don't get past spawnableBy", async () => {
    const parent = await startRun("implementer");
    await expect(spawn(parent.id, " foreman ")).rejects.toThrow("not permitted");
    await expect(spawn(parent.id, "foreman")).rejects.toThrow("not permitted");
  });

  test("without a name, it's its parent's worker, with the same network policy", async () => {
    for (const [worker, policy] of [
      ["implementer", CLOSED],
      ["foreman", null],
    ] as const) {
      const parent = await startRun(worker);
      for (const name of [undefined, " "]) {
        const { run } = await spawn(parent.id, name);
        expect(run.workerName).toBe(worker);
        await engine.executeRun(run.id);
        expect(policies.pop()).toEqual(policy);
      }
    }
  });
});

test("a child gets its worker from the factory its parent started with, not from a later one", async () => {
  const parent = await startRun("implementer");
  const { foreman, implementer } = factory.workers;
  engine.setFactory({
    ...factory,
    networkPolicy: null,
    workers: { foreman: foreman!, newcomer: { ...implementer!, name: "newcomer", networkPolicy: null } },
  });

  const refusal = "Worker 'newcomer' isn't in this factory. Choose one of: foreman, implementer.";
  await expect(spawn(parent.id, "newcomer")).rejects.toThrow(refusal);
  await expect(
    engine.enqueueRun({ prompt: "Go", worker: "newcomer", parentRunId: parent.id }, { deferWake: true }),
  ).rejects.toThrow(refusal);

  const { run } = await spawn(parent.id);
  expect(run).toMatchObject({ workerName: "implementer", factorySnapshotId: parent.factorySnapshotId });
  await engine.executeRun(run.id);
  expect(policies).toEqual([CLOSED]);

  await expect(startRun("implementer")).rejects.toThrow("Choose one of: foreman, newcomer.");
  expect((await startRun("newcomer")).workerName).toBe("newcomer");
});

test("a run records its worker's agent and model, and a child records those of the worker it gets", async () => {
  const useAgent = (name: string, type: string, model: string) => ({
    ...factory.workers[name]!,
    execution: { kind: "harness" as const, harness: { type, model } },
  });
  const mock = new MockHarnessAdapter();
  engine = new CloudAgentRunEngine({
    factory: {
      ...factory,
      workers: {
        foreman: useAgent("foreman", "claude-code", "claude-model"),
        implementer: useAgent("implementer", "codex", "codex-model"),
      },
    },
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { "claude-code": mock, codex: mock },
  });
  const claude = { workerName: "foreman", harnessType: "claude-code", model: "claude-model" };
  const codex = { workerName: "implementer", harnessType: "codex", model: "codex-model" };

  const parent = await startRun("implementer");
  expect(parent).toMatchObject(codex);
  expect((await spawn(parent.id)).run).toMatchObject(codex);

  const lead = await startRun("foreman");
  expect(lead).toMatchObject(claude);
  expect((await spawn(lead.id, "implementer")).run).toMatchObject(codex);

  engine.setFactory({
    ...factory,
    workers: { ...factory.workers, implementer: useAgent("implementer", "claude-code", "later-model") },
  });
  expect((await spawn(parent.id)).run).toMatchObject(codex);
});

test("a run whose worker is no longer in the factory gets the factory's network policy", async () => {
  const run = await startRun("implementer");
  await stateStore.createRun({ ...run, id: "run-old", workerName: "renamed" });
  await stateStore.appendRunMessage({
    runId: "run-old",
    role: "user",
    content: "Go",
    status: "queued",
    createdAt: run.startedAt,
  });
  await engine.executeRun("run-old");
  expect(policies).toEqual([FACTORY_POLICY]);
});
