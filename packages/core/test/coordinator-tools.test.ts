import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { FactoryRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  assertCoordinatorCanSpawnWorker,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  COORDINATOR_TOOL_NAMES,
  COORDINATOR_TOOLS,
  createRunScopedToken,
  executeCoordinatorTool,
  MULTI_AGENT_MCP_PATH,
  MultiAgentMcpServer,
  parseRuntimeYaml,
  REDACTED_PLACEHOLDER,
  SecretRedactor,
  verifyRunScopedToken,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildBlueprintlessFactory(rootDir: string): CompiledFactory {
  mkdirSync(join(rootDir, "workers", "foreman"), { recursive: true });
  mkdirSync(join(rootDir, "workers", "builder"), { recursive: true });
  mkdirSync(join(rootDir, "workers", "locked"), { recursive: true });

  writeFileSync(
    join(rootDir, "factory.yaml"),
    [
      'schemaVersion: "0.2.0"',
      "name: blueprintless-test-factory",
      "description: Test factory without a blueprint",
      "repositories: []",
      "workerDefaults:",
      "  harness:",
      "    type: claude-code",
      "    model: claude-sonnet-4-6",
      "    auth:",
      "      source: environment",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(rootDir, "workers", "foreman", "worker.md"),
    [
      "---",
      "description: Lead foreman",
      "workerRole: foreman",
      "---",
      "Coordinate work.",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(rootDir, "workers", "builder", "worker.md"),
    [
      "---",
      "description: Builds features",
      "workerRole: implement",
      "---",
      "Build features cleanly.",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(rootDir, "workers", "locked", "worker.md"),
    [
      "---",
      "description: Explicitly unspawnable worker",
      "workerRole: implement",
      "spawnableBy: []",
      "---",
      "Never spawned automatically.",
    ].join("\n"),
    "utf8",
  );

  const compiled = compileFactory(rootDir);
  if (!compiled.ok) {
    throw new Error(`Expected blueprint-less factory to compile: ${JSON.stringify(compiled.diagnostics)}`);
  }
  return compiled.factory;
}

function setupHarness(opts?: { factory?: CompiledFactory; debounceMs?: number }) {
  const dir = createTempDir("deepfactory-coord-tools-");
  const factory =
    opts?.factory ??
    (() => {
      const compiled = compileFactory(SAMPLE_FACTORY);
      if (!compiled.ok) throw new Error("Expected sample-factory to compile");
      return compiled.factory;
    })();

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider();
  const secretProvider = new EnvSecretProvider({ env: {} });
  const harnesses = { mock: new MockHarnessAdapter() };

  const runEngine = new CloudAgentRunEngine({
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
    coordinatorDebounceMs: opts?.debounceMs ?? 100,
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    coordinatorDebounceMs: opts?.debounceMs ?? 100,
  });

  return { dir, factory, stateStore, artifactStore, runEngine, orchestrator };
}

async function createFactory(
  stateStore: SqliteStateStore,
  overrides: Partial<FactoryRecord> & { id: string; name?: string },
): Promise<FactoryRecord> {
  const now = new Date().toISOString();
  return stateStore.createFactory({
    id: overrides.id,
    name: overrides.name ?? `Workspace ${overrides.id}`,
    definitionMode: overrides.definitionMode ?? "auto",
    repos: overrides.repos ?? [],
    status: overrides.status ?? "active",
    createdAt: now,
    updatedAt: now,
    ...(overrides.goal ? { goal: overrides.goal } : {}),
    ...(overrides.instructions ? { instructions: overrides.instructions } : {}),
  });
}

describe("Coordinator tools (coordinator-tools.ts)", () => {
  test("never exposes answer_gate so human Blueprint approvals stay human-only", async () => {
    expect(COORDINATOR_TOOL_NAMES.has("answer_gate")).toBe(false);
    expect(COORDINATOR_TOOLS.some((t) => t.name.includes("gate"))).toBe(false);

    const { factory, stateStore, runEngine, orchestrator } = setupHarness();
    const ws = await createFactory(stateStore, { id: "ws-no-gate" });

    await expect(
      executeCoordinatorTool(
        { workspace: ws, stateStore, runEngine, orchestrator, factory },
        "answer_gate",
        { gateId: "gate-1", answer: "approve" },
      ),
    ).rejects.toThrow("Unknown coordinator tool 'answer_gate'");
  });

  test("get_factory_health summarizes factory definition, workers, queues, and open gates", async () => {
    const { factory, stateStore, runEngine, orchestrator } = setupHarness();
    const ws = await createFactory(stateStore, { id: "ws-health", name: "Health workspace" });
    const health = (await executeCoordinatorTool(
      { workspace: ws, stateStore, runEngine, orchestrator, factory },
      "get_factory_health",
      {},
    )) as {
      workspace: { id: string; name: string };
      factory: { name: string; foreman: { name: string; worker: string }; workers: Array<{ name: string }> };
      health: { openGates: number; runs: { inspected: number }; tasks: { total: number } };
    };
    expect(health.workspace).toMatchObject({ id: "ws-health", name: "Health workspace" });
    expect(health.factory.name).toBe(factory.name);
    expect(health.factory.foreman.name).toBe(factory.foreman);
    expect(health.factory.workers.map((worker) => worker.name)).toEqual(
      expect.arrayContaining(["foreman", "task-worker", "implementer"]),
    );
    expect(health.health).toMatchObject({ openGates: 0, runs: { inspected: 0 }, tasks: { total: 0 } });
  });

  test("decoupled spawnableBy allows dispatching any worker in a Blueprint factory and blocks explicit spawnableBy: [] without a Blueprint", () => {
    const sampleCompiled = compileFactory(SAMPLE_FACTORY);
    if (!sampleCompiled.ok) throw new Error("Expected sample-factory to compile");
    const blueprintFactory = sampleCompiled.factory;
    expect(blueprintFactory.blueprint).toBeDefined();

    // Even when deriveBlueprintSpawnableBy leaves a worker with spawnableBy: [] (the OFS v0.2.0 cliff),
    // Foreman Coordinator can dispatch any declared worker in a Blueprint factory.
    const modifiedBlueprintFactory: CompiledFactory = {
      ...blueprintFactory,
      workers: {
        ...blueprintFactory.workers,
        implementer: {
          ...blueprintFactory.workers.implementer!,
          spawnableBy: [],
        },
      },
    };
    expect(assertCoordinatorCanSpawnWorker(modifiedBlueprintFactory, "implementer")?.name).toBe(
      "implementer",
    );
    expect(() => assertCoordinatorCanSpawnWorker(modifiedBlueprintFactory, "nonexistent")).toThrow(
      "not declared in factory",
    );

    // Without a Blueprint, workers omitting spawnableBy default to [foreman] and are allowed,
    // while workers with explicit spawnableBy: [] are refused.
    const bpLessDir = createTempDir("deepfactory-bpless-");
    const bpLessFactory = buildBlueprintlessFactory(bpLessDir);
    expect(bpLessFactory.blueprint).toBeUndefined();
    expect(assertCoordinatorCanSpawnWorker(bpLessFactory, "builder")?.name).toBe("builder");
    expect(() => assertCoordinatorCanSpawnWorker(bpLessFactory, "locked")).toThrow(
      "declares 'spawnableBy: []'",
    );
  });

  test("spawn_worker_run dispatches independent runs with autoCreatePr: true and handles 0..N workspace repos", async () => {
    const { factory, stateStore, runEngine, orchestrator } = setupHarness();

    // 1) Zero-repo workspace -> spawns independent run without repoSpec
    const wsZero = await createFactory(stateStore, { id: "ws-zero", repos: [] });
    const resZero = (await executeCoordinatorTool(
      { workspace: wsZero, stateStore, runEngine, orchestrator, factory },
      "spawn_worker_run",
      { prompt: "Write a design summary", worker: "implementer", title: "Design doc" },
    )) as { run: { id: string; factoryId: string; workerName: string; status: string } };
    const storedZero = await stateStore.getRun(resZero.run.id);
    expect(storedZero?.factoryId).toBe("ws-zero");
    expect(storedZero?.parentRunId).toBeUndefined();
    expect(storedZero?.repoSpec).toBeUndefined();
    expect(storedZero?.workerName).toBe("implementer");

    // 2) Single-repo workspace -> defaults repo & autoCreatePr: true, prDraft: true
    const wsOne = await createFactory(stateStore, {
      id: "ws-one",
      repos: [{ codeForge: "github", owner: "acme", name: "app", baseBranch: "main" }],
    });
    const resOne = (await executeCoordinatorTool(
      { workspace: wsOne, stateStore, runEngine, orchestrator, factory },
      "spawn_worker_run",
      { prompt: "Implement caching layer", worker: "implementer", baseBranch: "release/v2" },
    )) as { run: { id: string } };
    const storedOne = await stateStore.getRun(resOne.run.id);
    expect(storedOne?.factoryId).toBe("ws-one");
    expect(storedOne?.parentRunId).toBeUndefined();
    expect(storedOne?.repoSpec?.owner).toBe("acme");
    expect(storedOne?.repoSpec?.name).toBe("app");
    expect(storedOne?.repoSpec?.baseBranch).toBe("release/v2");
    expect(storedOne?.repoSpec?.autoCreatePr).toBe(true);
    expect(storedOne?.repoSpec?.prDraft).toBe(true);

    // Explicit openPr: false override
    const resNoPr = (await executeCoordinatorTool(
      { workspace: wsOne, stateStore, runEngine, orchestrator, factory },
      "spawn_worker_run",
      { prompt: "Experiment locally", openPr: false, prDraft: false },
    )) as { run: { id: string } };
    const storedNoPr = await stateStore.getRun(resNoPr.run.id);
    expect(storedNoPr?.repoSpec?.autoCreatePr).toBe(false);
    expect(storedNoPr?.repoSpec?.prDraft).toBe(false);

    // 3) Multi-repo workspace -> omitting repo fails with helpful message; specifying 'owner/name' selects it
    const wsMulti = await createFactory(stateStore, {
      id: "ws-multi",
      repos: [
        { codeForge: "github", owner: "acme", name: "api", baseBranch: "main" },
        { codeForge: "github", owner: "acme", name: "web", baseBranch: "develop" },
      ],
    });
    await expect(
      executeCoordinatorTool(
        { workspace: wsMulti, stateStore, runEngine, orchestrator, factory },
        "spawn_worker_run",
        { prompt: "Fix bug" },
      ),
    ).rejects.toThrow("multiple repositories");

    const resMulti = (await executeCoordinatorTool(
      { workspace: wsMulti, stateStore, runEngine, orchestrator, factory },
      "spawn_worker_run",
      { prompt: "Fix frontend layout", repo: "acme/web" },
    )) as { run: { id: string } };
    const storedMulti = await stateStore.getRun(resMulti.run.id);
    expect(storedMulti?.repoSpec?.owner).toBe("acme");
    expect(storedMulti?.repoSpec?.name).toBe("web");
    expect(storedMulti?.repoSpec?.baseBranch).toBe("develop");
    expect(storedMulti?.repoSpec?.autoCreatePr).toBe(true);
  });

  test("enforces strict cross-workspace isolation on message, stop, and status tools", async () => {
    const { factory, stateStore, runEngine, orchestrator } = setupHarness();
    const wsA = await createFactory(stateStore, { id: "ws-a" });
    const wsB = await createFactory(stateStore, { id: "ws-b" });

    // Spawn a run and a Blueprint task in ws-a
    const spawned = (await executeCoordinatorTool(
      { workspace: wsA, stateStore, runEngine, orchestrator, factory },
      "spawn_worker_run",
      { prompt: "Run in A", worker: "implementer" },
    )) as { run: { id: string } };

    const startedTasks: string[] = [];
    const taskRes = (await executeCoordinatorTool(
      {
        workspace: wsA,
        stateStore,
        runEngine,
        orchestrator,
        factory,
        onTaskStarted: (id) => startedTasks.push(id),
      },
      "start_blueprint_task",
      { prompt: "Blueprint task in A" },
    )) as { task: { id: string } };
    expect(startedTasks).toEqual([taskRes.task.id]);

    // ws-b MUST NOT be able to message, stop, or inspect ws-a's run or task
    const ctxB = { workspace: wsB, stateStore, runEngine, orchestrator, factory };
    await expect(
      executeCoordinatorTool(ctxB, "message_worker_run", {
        runId: spawned.run.id,
        message: "hijack",
      }),
    ).rejects.toThrow("Access denied");

    await expect(
      executeCoordinatorTool(ctxB, "stop_worker_run", { runId: spawned.run.id }),
    ).rejects.toThrow("Access denied");

    await expect(
      executeCoordinatorTool(ctxB, "stop_blueprint_task", { blueprintRunId: taskRes.task.id }),
    ).rejects.toThrow("Access denied");

    await expect(
      executeCoordinatorTool(ctxB, "get_worker_status", { runId: spawned.run.id }),
    ).rejects.toThrow("Access denied");

    await expect(
      executeCoordinatorTool(ctxB, "get_worker_status", { blueprintRunId: taskRes.task.id }),
    ).rejects.toThrow("Access denied");

    // ws-b's list_workspace_runs must NOT leak ws-a's runs or tasks
    const listB = (await executeCoordinatorTool(ctxB, "list_workspace_runs", {})) as {
      runs: unknown[];
      tasks: unknown[];
    };
    expect(listB.runs).toHaveLength(0);
    expect(listB.tasks).toHaveLength(0);

    // ws-a CAN steer, inspect, and stop its own run and task
    const ctxA = { workspace: wsA, stateStore, runEngine, orchestrator, factory };
    const steered = (await executeCoordinatorTool(ctxA, "message_worker_run", {
      runId: spawned.run.id,
      message: "Also cover edge cases",
    })) as { messageId: string; interrupted: boolean };
    expect(steered.messageId).toBeTruthy();
    expect(steered.interrupted).toBe(false);

    const statusA = (await executeCoordinatorTool(ctxA, "get_worker_status", {
      runId: spawned.run.id,
      blueprintRunId: taskRes.task.id,
    })) as { run: { id: string }; task: { id: string } };
    expect(statusA.run.id).toBe(spawned.run.id);
    expect(statusA.task.id).toBe(taskRes.task.id);

    const stoppedRun = (await executeCoordinatorTool(ctxA, "stop_worker_run", {
      runId: spawned.run.id,
    })) as { run: { status: string } };
    expect(stoppedRun.run.status).toBe("cancelled");

    const stoppedTask = (await executeCoordinatorTool(ctxA, "stop_blueprint_task", {
      blueprintRunId: taskRes.task.id,
    })) as { task: { status: string } };
    expect(stoppedTask.task.status).toBe("cancelled");
  });

  test("start_blueprint_task rejects cleanly when the factory has no blueprint", async () => {
    const bpLessDir = createTempDir("deepfactory-bpless-tool-");
    const bpLessFactory = buildBlueprintlessFactory(bpLessDir);
    const { stateStore, runEngine, orchestrator } = setupHarness({ factory: bpLessFactory });
    const ws = await createFactory(stateStore, { id: "ws-nobp" });

    await expect(
      executeCoordinatorTool(
        { workspace: ws, stateStore, runEngine, orchestrator, factory: bpLessFactory },
        "start_blueprint_task",
        { prompt: "Run blueprint" },
      ),
    ).rejects.toThrow("does not define a blueprint");
  });

  test("redacts secrets from list_workspace_runs and get_worker_status outputs", async () => {
    const { factory, stateStore, runEngine, orchestrator } = setupHarness();
    const ws = await createFactory(stateStore, { id: "ws-redact" });
    const secretVal = "sk-ant-supersecret-token-9876543210";
    const redactor = new SecretRedactor({ API_KEY: secretVal });

    const { run } = await runEngine.enqueueRun({
      prompt: `Investigate using ${secretVal}`,
      title: `Secret run ${secretVal}`,
      factoryId: ws.id,
      worker: "implementer",
    });
    await stateStore.updateRun(run.id, {
      outputs: { summary: `Found credential ${secretVal} in logs` },
      errorMessage: `Failed with key ${secretVal}`,
    });

    const list = (await executeCoordinatorTool(
      { workspace: ws, stateStore, runEngine, orchestrator, factory, secretRedactor: redactor },
      "list_workspace_runs",
      {},
    )) as { runs: Array<{ title: string; summary: string; errorMessage: string }> };

    expect(list.runs).toHaveLength(1);
    expect(list.runs[0]!.title).not.toContain(secretVal);
    expect(list.runs[0]!.title).toContain(REDACTED_PLACEHOLDER);
    expect(list.runs[0]!.summary).not.toContain(secretVal);
    expect(list.runs[0]!.errorMessage).not.toContain(secretVal);
  });

  test("MultiAgentMcpServer enforces HMAC role & factoryId claims between coordinator and worker tokens", async () => {
    const { factory, stateStore, runEngine, orchestrator } = setupHarness();
    const tokenSecret = "test-hmac-secret-coordinator-pr12";
    const wsA = await createFactory(stateStore, { id: "ws-mcp-a" });
    const wsB = await createFactory(stateStore, { id: "ws-mcp-b" });

    // Create a running ordinary worker run
    const { run: workerRun } = await runEngine.enqueueRun(
      { prompt: "Normal worker", worker: "implementer", factoryId: wsA.id },
      { claimImmediately: { leaseOwner: "worker-test" } },
    );

    // Token validation unit checks
    expect(() =>
      createRunScopedToken("coord-1", tokenSecret, 3600, { role: "coordinator" }),
    ).toThrow("factoryId");

    const coordToken = createRunScopedToken("coord-turn-1", tokenSecret, 3600, {
      factoryId: wsA.id,
      role: "coordinator",
    });
    const parsedCoord = verifyRunScopedToken(coordToken, tokenSecret);
    expect(parsedCoord?.factoryId).toBe(wsA.id);
    expect(parsedCoord?.role).toBe("coordinator");

    const workerToken = createRunScopedToken(workerRun.id, tokenSecret, 3600, {
      factoryId: wsA.id,
      role: "worker",
    });
    const parsedWorker = verifyRunScopedToken(workerToken, tokenSecret);
    expect(parsedWorker?.role).toBe("worker");

    // Newly minted token claims use factoryId (not the legacy workspaceId name).
    const rawCoordClaims = JSON.parse(
      Buffer.from(coordToken.slice("sf_run_".length).split(".")[0]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(rawCoordClaims.factoryId).toBe(wsA.id);
    expect(rawCoordClaims.workspaceId).toBeUndefined();

    // Tokens minted before the rename still verify using their legacy workspaceId claim.
    const legacyClaims = {
      runId: "coord-turn-1",
      iat: Date.now(),
      exp: Math.floor(Date.now() / 1000) + 3600,
      workspaceId: wsA.id,
      role: "coordinator",
    };
    const legacyEncoded = Buffer.from(JSON.stringify(legacyClaims), "utf8").toString("base64url");
    const legacySig = createHmac("sha256", tokenSecret).update(legacyEncoded).digest("base64url");
    const legacyToken = `sf_run_${legacyEncoded}.${legacySig}`;
    const parsedLegacy = verifyRunScopedToken(legacyToken, tokenSecret);
    expect(parsedLegacy?.factoryId).toBe(wsA.id);
    expect(parsedLegacy?.role).toBe("coordinator");

    const mcp = new MultiAgentMcpServer({
      stateStore,
      runEngine,
      orchestrator,
      getFactory: () => factory,
      tokenSecret,
    });

    const callMcp = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await mcp.handleHttpRequest(
        new Request(`http://127.0.0.1${MULTI_AGENT_MCP_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };

    // 1) Worker token only sees worker multi-agent tools, NOT coordinator tools
    const workerTools = await callMcp(workerToken, "tools/list");
    expect(workerTools.status).toBe(200);
    const workerToolNames = (workerTools.body.result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(workerToolNames).toContain("spawn_child_run");
    expect(workerToolNames).not.toContain("spawn_worker_run");
    expect(workerToolNames).not.toContain("start_blueprint_task");

    // Worker token attempting to invoke a coordinator tool is rejected
    const workerDenied = await callMcp(workerToken, "tools/call", {
      name: "spawn_worker_run",
      arguments: { prompt: "escalate" },
    });
    expect(workerDenied.body.result.isError).toBe(true);
    expect(workerDenied.body.result.content[0].text).toContain("Unknown MCP tool");

    // 2) Coordinator token sees COORDINATOR_TOOLS (and never answer_gate)
    const legacyCoordTools = await callMcp(legacyToken, "tools/list");
    expect(legacyCoordTools.status).toBe(200);
    expect(
      (legacyCoordTools.body.result.tools as Array<{ name: string }>).some(
        (tool) => tool.name === "spawn_worker_run",
      ),
    ).toBe(true);

    const coordTools = await callMcp(coordToken, "tools/list");
    expect(coordTools.status).toBe(200);
    const coordToolNames = (coordTools.body.result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(coordToolNames).toContain("spawn_worker_run");
    expect(coordToolNames).toContain("start_blueprint_task");
    expect(coordToolNames).not.toContain("answer_gate");

    // Coordinator token spawns a worker run scoped to wsA
    const spawned = await callMcp(coordToken, "tools/call", {
      name: "spawn_worker_run",
      arguments: { prompt: "Implement endpoint", worker: "implementer" },
    });
    expect(spawned.body.result.isError).toBe(false);
    const parsedSpawn = JSON.parse(spawned.body.result.content[0].text) as {
      run: { id: string; factoryId: string };
    };
    expect(parsedSpawn.run.factoryId).toBe(wsA.id);

    // Coordinator token for wsB cannot stop wsA's run
    const coordTokenB = createRunScopedToken("coord-turn-b", tokenSecret, 3600, {
      factoryId: wsB.id,
      role: "coordinator",
    });
    const crossStop = await callMcp(coordTokenB, "tools/call", {
      name: "stop_worker_run",
      arguments: { runId: parsedSpawn.run.id },
    });
    expect(crossStop.body.result.isError).toBe(true);
    expect(crossStop.body.result.content[0].text).toContain("Access denied");

    // 3) Tampered token payload is rejected with 401
    const [prefixAndPayload, sig] = workerToken.split(".");
    const tampered = `${prefixAndPayload}x.${sig}`;
    const tamperedRes = await callMcp(tampered, "tools/list");
    expect(tamperedRes.status).toBe(401);
  });

  test("parseRuntimeYaml parses coordinator concurrency, wake rate limit, and debounce settings", () => {
    const profile = parseRuntimeYaml(
      [
        "state:",
        "  provider: sqlite",
        "artifacts:",
        "  provider: local-fs",
        "secrets:",
        "  provider: env",
        "sandbox:",
        "  provider: local",
        "coordinator:",
        "  enabled: true",
        "  maxConcurrentTurns: 6",
        "  maxWakesPerHour: 45",
        "  debounceMs: 2500",
      ].join("\n"),
    );

    expect(profile.coordinator?.enabled).toBe(true);
    expect(profile.coordinator?.maxConcurrentTurns).toBe(6);
    expect(profile.coordinator?.maxWakesPerHour).toBe(45);
    expect(profile.coordinator?.debounceMs).toBe(2500);
  });
});
