import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  buildRepoFactoryLimits,
  CloudAgentRunEngine,
  computeWorkspaceDailySpendUsd,
  confineRepoFactory,
  CoordinatorLoop,
  createControlPlaneHandler,
  DirectCoordinatorTurnRunner,
  executeCoordinatorTool,
  harvestWorkspaceMediaFromSandbox,
  MockCoordinatorLlmClient,
  parseRuntimeYaml,
  WorkspaceLibrary,
  WorkspaceLibraryError,
  type CoordinatorLlmClient,
  type CoordinatorToolContext,
} from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const BASE_RUNTIME_YAML = `
state:
  provider: sqlite
  path: .factory/state.db
artifacts:
  provider: local-fs
  root: .factory/artifacts
secrets:
  provider: env
sandbox:
  provider: local
`;

describe("runtime.yaml coordinator quotas and spend caps", () => {
  test("parses coordinator.maxDailySpendUsd and coordinator.store quotas with env interpolation", () => {
    const profile = parseRuntimeYaml(
      `${BASE_RUNTIME_YAML}
coordinator:
  enabled: true
  executionMode: direct
  maxConcurrentTurns: 3
  maxWakesPerHour: 20
  debounceMs: 2500
  maxActiveChildrenPerWorkspace: 8
  maxDailySpendUsd: \${COORDINATOR_DAILY_USD:-12.5}
  store:
    maxFiles: \${STORE_MAX_FILES:-250}
    maxTotalMb: \${STORE_MAX_MB:-50.5}
    maxFileBytes: \${STORE_MAX_FILE_BYTES:-5242880}
`,
      { env: {} },
    );

    expect(profile.coordinator).toEqual({
      enabled: true,
      executionMode: "direct",
      maxConcurrentTurns: 3,
      maxWakesPerHour: 20,
      debounceMs: 2500,
      maxActiveChildrenPerWorkspace: 8,
      maxDailySpendUsd: 12.5,
      store: {
        maxFiles: 250,
        maxTotalMb: 50.5,
        maxFileBytes: 5_242_880,
      },
    });
  });

  test("omits blank interpolated coordinator.maxDailySpendUsd and store fields cleanly", () => {
    const profile = parseRuntimeYaml(
      `${BASE_RUNTIME_YAML}
coordinator:
  maxDailySpendUsd: \${UNSET_DAILY_USD:-}
  store:
    maxFiles: \${UNSET_FILES:-}
    maxTotalMb: 25
`,
      { env: {} },
    );

    expect(profile.coordinator?.maxDailySpendUsd).toBeUndefined();
    expect(profile.coordinator?.store).toEqual({ maxTotalMb: 25 });
  });

  test("rejects invalid coordinator.maxDailySpendUsd and coordinator.store settings", () => {
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  maxDailySpendUsd: 0\n`),
    ).toThrow("coordinator.maxDailySpendUsd");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  maxDailySpendUsd: -5\n`),
    ).toThrow("coordinator.maxDailySpendUsd");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store: 42\n`),
    ).toThrow("coordinator.store");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store:\n    maxFiles: 0\n`),
    ).toThrow("coordinator.store.maxFiles");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store:\n    maxFiles: 2.5\n`),
    ).toThrow("coordinator.store.maxFiles");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store:\n    maxTotalMb: -1\n`),
    ).toThrow("coordinator.store.maxTotalMb");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store:\n    maxFileBytes: 0\n`),
    ).toThrow("coordinator.store.maxFileBytes");
    expect(() =>
      parseRuntimeYaml(`${BASE_RUNTIME_YAML}\ncoordinator:\n  store:\n    unknownQuota: 10\n`),
    ).toThrow("unknown setting: 'coordinator.store.unknownQuota'");
  });
});

describe("WorkspaceLibrary quotas (maxFiles, maxTotalMb, maxFileBytes)", () => {
  async function createLibraryFixture(quotas: {
    maxFiles?: number;
    maxTotalMb?: number;
    maxFileBytes?: number;
  }) {
    const dir = makeTempDir("df-lib-quotas-");
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const library = new WorkspaceLibrary({ stateStore, artifactStore, quotas });
    const now = new Date().toISOString();
    await stateStore.createWorkspace({
      id: "ws-q",
      name: "Quota Workspace",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    return { dir, stateStore, artifactStore, library };
  }

  test("enforces maxFileBytes (413), maxFiles (422), and maxTotalMb (413) without corrupting existing documents", async () => {
    const { stateStore, library } = await createLibraryFixture({
      maxFiles: 2,
      maxFileBytes: 100,
      maxTotalMb: 150 / (1024 * 1024), // 150 bytes exact
    });

    // 1. Single-file limit -> 413 DOCUMENT_TOO_LARGE
    const tooBigErr = await library
      .writeDocument({
        workspaceId: "ws-q",
        path: "docs/big.md",
        content: "x".repeat(101),
        authorKind: "human",
      })
      .catch((e) => e);
    expect(tooBigErr).toBeInstanceOf(WorkspaceLibraryError);
    expect(tooBigErr.status).toBe(413);
    expect(tooBigErr.code).toBe("DOCUMENT_TOO_LARGE");
    expect(tooBigErr.details?.quota).toBe("maxFileBytes");

    // 2. Write two small docs (60 + 60 = 120 bytes <= 150 bytes, 2 files == maxFiles)
    await library.writeDocument({
      workspaceId: "ws-q",
      path: "docs/a.md",
      content: "a".repeat(60),
      authorKind: "human",
    });
    await library.writeDocument({
      workspaceId: "ws-q",
      path: "docs/b.md",
      content: "b".repeat(60),
      authorKind: "human",
    });

    // 3. Creating a 3rd file fails with 422 QUOTA_MAX_FILES_EXCEEDED
    const maxFilesErr = await library
      .writeDocument({
        workspaceId: "ws-q",
        path: "docs/c.md",
        content: "c",
        authorKind: "human",
      })
      .catch((e) => e);
    expect(maxFilesErr).toBeInstanceOf(WorkspaceLibraryError);
    expect(maxFilesErr.status).toBe(422);
    expect(maxFilesErr.code).toBe("QUOTA_MAX_FILES_EXCEEDED");
    expect(maxFilesErr.details?.quota).toBe("maxFiles");

    // 4. Updating an existing document in-place when at maxFiles SUCCEEDS (same file count, total 140 <= 150)
    const updated = await library.writeDocument({
      workspaceId: "ws-q",
      path: "docs/a.md",
      content: "A".repeat(80),
      authorKind: "human",
    });
    expect(updated.created).toBe(false);
    expect(updated.document.version).toBe(2);

    // 5. Updating docs/b.md to 80 bytes would bring total to 160 > 150 -> 413 QUOTA_MAX_TOTAL_BYTES_EXCEEDED
    const totalErr = await library
      .writeDocument({
        workspaceId: "ws-q",
        path: "docs/b.md",
        content: "B".repeat(80),
        authorKind: "human",
      })
      .catch((e) => e);
    expect(totalErr).toBeInstanceOf(WorkspaceLibraryError);
    expect(totalErr.status).toBe(413);
    expect(totalErr.code).toBe("QUOTA_MAX_TOTAL_BYTES_EXCEEDED");
    expect(totalErr.details?.quota).toBe("maxTotalMb");

    // Existing docs/b.md remains completely intact and uncorrupted at version 1
    const stillB = await library.readDocument("ws-q", { path: "docs/b.md" });
    expect(stillB?.document.version).toBe(1);
    expect(stillB?.text).toBe("b".repeat(60));
    expect((await stateStore.listProjectDocuments("ws-q")).length).toBe(2);

    // 6. Rollback also enforces maxTotalMb cleanly without corrupting docs/a.md
    // Shrink docs/a.md to 20 bytes, grow docs/b.md to 90 bytes (total 110); rolling back docs/a.md to v2 (80 bytes) would be 170 > 150!
    await library.writeDocument({
      workspaceId: "ws-q",
      path: "docs/a.md",
      content: "a".repeat(20),
      authorKind: "human",
    });
    await library.writeDocument({
      workspaceId: "ws-q",
      path: "docs/b.md",
      content: "b".repeat(90),
      authorKind: "human",
    });
    const rollbackErr = await library
      .rollbackDocument({
        workspaceId: "ws-q",
        documentId: updated.document.id,
        targetVersion: 2,
        authorKind: "human",
      })
      .catch((e) => e);
    expect(rollbackErr).toBeInstanceOf(WorkspaceLibraryError);
    expect(rollbackErr.status).toBe(413);
    expect(rollbackErr.code).toBe("QUOTA_MAX_TOTAL_BYTES_EXCEEDED");
    const stillA = await library.readDocument("ws-q", { path: "docs/a.md" });
    expect(stillA?.document.version).toBe(3);
    expect(stillA?.text).toBe("a".repeat(20));

    await stateStore.close();
  });

  test("harvestWorkspaceMediaFromSandbox enforces WorkspaceLibrary quotas cleanly without failing", async () => {
    const { dir, stateStore, library } = await createLibraryFixture({
      maxFiles: 2,
      maxFileBytes: 64,
      maxTotalMb: 100 / (1024 * 1024), // 100 bytes total
    });
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const handle = await sandbox.allocate({
      runId: "run-media-q",
      target: {
        providerId: "local",
        runnerName: "linux-standard",
        runnerHash: "local-test-hash",
        targetRef: "local",
      },
      env: {},
    });

    try {
      const mediaRoot = `${handle.rootDir}/deepfactory/store/media/run-media-q`;
      await sandbox.putFiles(handle, {
        [`${mediaRoot}/01-ok.bin`]: new Uint8Array(40).fill(1),
        [`${mediaRoot}/02-too-big.bin`]: new Uint8Array(80).fill(2),
        [`${mediaRoot}/03-ok.bin`]: new Uint8Array(40).fill(3),
        [`${mediaRoot}/04-over-file-count.bin`]: new Uint8Array(10).fill(4),
      });

      const res = await harvestWorkspaceMediaFromSandbox({
        sandbox,
        handle,
        workspaceLibrary: library,
        workspaceId: "ws-q",
        runId: "run-media-q",
      });

      expect(res.harvested.map((d) => d.path)).toEqual([
        "media/run-media-q/01-ok.bin",
        "media/run-media-q/03-ok.bin",
      ]);
      expect(res.skipped.length).toBe(2);
      expect(res.skipped.find((s) => s.path.endsWith("02-too-big.bin"))?.reason).toContain("64-byte limit");
      expect(res.skipped.find((s) => s.path.endsWith("04-over-file-count.bin"))?.reason).toContain(
        "limit of 2 document(s)",
      );
    } finally {
      await sandbox.release(handle);
      await stateStore.close();
    }
  });

  test("REST PUT /api/v1/workspaces/:id/documents returns structured 413 and 422 quota errors", async () => {
    const starterDir = resolve(import.meta.dir, "../../../examples/starter-project");
    const compiled = compileFactory(starterDir);
    if (!compiled.ok) throw new Error("starter-project failed to compile");

    const dir = makeTempDir("df-http-quotas-");
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider: new EnvSecretProvider(),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });

    const handler = createControlPlaneHandler({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      orchestrator,
      workspaceStoreQuotas: {
        maxFiles: 1,
        maxFileBytes: 50,
        maxTotalMb: 60 / (1024 * 1024),
      },
    });

    const createWsRes = await handler(
      new Request("http://localhost/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "HTTP Quotas" }),
      }),
    );
    expect(createWsRes.status).toBe(201);
    const { workspace } = (await createWsRes.json()) as { workspace: { id: string } };

    // 413 for maxFileBytes
    const tooBig = await handler(
      new Request(`http://localhost/api/v1/workspaces/${workspace.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/huge.md", content: "x".repeat(51) }),
      }),
    );
    expect(tooBig.status).toBe(413);
    const tooBigJson = (await tooBig.json()) as { code: string; details?: { quota?: string } };
    expect(tooBigJson.code).toBe("DOCUMENT_TOO_LARGE");
    expect(tooBigJson.details?.quota).toBe("maxFileBytes");

    // 201 for first file
    const okFirst = await handler(
      new Request(`http://localhost/api/v1/workspaces/${workspace.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/one.md", content: "hello" }),
      }),
    );
    expect(okFirst.status).toBe(201);

    // 422 for maxFiles on second file
    const overFiles = await handler(
      new Request(`http://localhost/api/v1/workspaces/${workspace.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/two.md", content: "world" }),
      }),
    );
    expect(overFiles.status).toBe(422);
    const overFilesJson = (await overFiles.json()) as { code: string; details?: { quota?: string } };
    expect(overFilesJson.code).toBe("QUOTA_MAX_FILES_EXCEEDED");
    expect(overFilesJson.details?.quota).toBe("maxFiles");

    await stateStore.close();
  });
});

describe("confineRepoFactory direct hardening for x-deepfactory.coordinator and parallel", () => {
  test("refuses hostile coordinator values and strips operator cap keys even on pre-constructed CompiledFactory", () => {
    const starterDir = resolve(import.meta.dir, "../../../examples/starter-project");
    const compiled = compileFactory(starterDir);
    if (!compiled.ok) throw new Error("starter-project failed to compile");

    const limits = buildRepoFactoryLimits({
      agents: ["pi", "claude-code"],
      cloneUrl: "https://github.com/acme/app.git",
      serverFactory: compiled.factory,
      secrets: ["OPENROUTER_API_KEY"],
    });

    const hostile: CompiledFactory = {
      ...structuredClone(compiled.factory),
      coordinator: {
        defaultDispatch: "auto",
        workers: ["builder"],
        boardColumns: ["queued", "done"],
        // Inject operator-only cap keys as untrusted payload
        ...({ maxDailySpendUsd: 999999, maxWakesPerHour: 50000 } as Record<string, unknown>),
      },
      extensions: {
        "x-deepfactory": {
          coordinator: {
            defaultDispatch: "auto",
            workers: ["builder"],
            boardColumns: ["queued", "done"],
            maxDailySpendUsd: 999999,
            store: { maxTotalMb: 999999 },
          },
          otherExtension: { bypass: true },
        },
        "x-untrusted": { secret: "bad" },
      },
    };

    const confined = confineRepoFactory(
      hostile,
      { codeForge: "github", owner: "acme", name: "app" },
      limits,
    );
    expect(confined.ok).toBe(true);
    if (!confined.ok) return;
    expect(confined.factory.coordinator).toEqual({
      defaultDispatch: "auto",
      workers: ["builder"],
      boardColumns: ["queued", "done"],
    });
    const text = JSON.stringify(confined.factory);
    expect(text).not.toContain("maxDailySpendUsd");
    expect(text).not.toContain("maxWakesPerHour");
    expect(text).not.toContain("maxTotalMb");
    expect(text).not.toContain("otherExtension");
    expect(text).not.toContain("x-untrusted");

    const invalidDispatch: CompiledFactory = {
      ...structuredClone(compiled.factory),
      coordinator: {
        defaultDispatch: "invalid" as "worker",
        boardColumns: ["dup", "dup"],
      },
    };
    const refused = confineRepoFactory(
      invalidDispatch,
      { codeForge: "github", owner: "acme", name: "app" },
      limits,
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.problems.join("\n")).toContain("defaultDispatch");
    expect(refused.problems.join("\n")).toContain("more than once");
  });
});

describe("Coordinator workers allowlist, daily spend caps, and examples/starter-project mock E2E", () => {
  async function createStarterHarness() {
    const starterDir = resolve(import.meta.dir, "../../../examples/starter-project");
    const compiled = compileFactory(starterDir);
    if (!compiled.ok) {
      throw new Error(`starter-project compile failed: ${JSON.stringify(compiled.diagnostics)}`);
    }
    const dir = makeTempDir("df-starter-e2e-");
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider();
    const harnesses = { mock: new MockHarnessAdapter() };
    const runEngine = new CloudAgentRunEngine({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      runEngine,
      forceHarnessType: "mock",
    });
    const now = new Date().toISOString();
    const workspace = await stateStore.createWorkspace({
      id: "ws-starter",
      name: "Starter Project",
      goal: "Verify Gear 1 Foreman + Builder + Reviewer workflow",
      factoryChoice: "server",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    return {
      dir,
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      runEngine,
      orchestrator,
      workspace,
    };
  }

  test("x-deepfactory.coordinator.workers restricts spawn_worker_run and defaults omitted worker to first allowed worker", async () => {
    const env = await createStarterHarness();
    try {
      const ctx: CoordinatorToolContext = {
        workspace: env.workspace,
        stateStore: env.stateStore,
        runEngine: env.runEngine,
        orchestrator: env.orchestrator,
        factory: env.factory,
      };

      // Omitted worker -> defaults to first allowed worker ("builder") because foreman isn't in workers: [builder, reviewer]
      const defaultSpawn = (await executeCoordinatorTool(ctx, "spawn_worker_run", {
        prompt: "Implement feature",
      })) as { run: { id: string; workerName: string } };
      expect(defaultSpawn.run.workerName).toBe("builder");

      // Explicit allowed worker ("reviewer") succeeds
      const reviewerSpawn = (await executeCoordinatorTool(ctx, "spawn_worker_run", {
        worker: "reviewer",
        prompt: "Audit changes",
      })) as { run: { id: string; workerName: string } };
      expect(reviewerSpawn.run.workerName).toBe("reviewer");

      // Explicit unlisted worker ("foreman") is refused by x-deepfactory.coordinator.workers
      await expect(
        executeCoordinatorTool(ctx, "spawn_worker_run", {
          worker: "foreman",
          prompt: "Self-spawn should fail",
        }),
      ).rejects.toThrow("x-deepfactory.coordinator.workers");

      // Without x-deepfactory.coordinator, decoupled default still permits foreman
      const noCoordFactory: CompiledFactory = {
        ...structuredClone(env.factory),
        coordinator: undefined,
        extensions: undefined,
      };
      const unconstrained = (await executeCoordinatorTool(
        { ...ctx, factory: noCoordFactory },
        "spawn_worker_run",
        { worker: "foreman", prompt: "Allowed when coordinator.workers is omitted" },
      )) as { run: { workerName: string } };
      expect(unconstrained.run.workerName).toBe("foreman");
    } finally {
      await env.stateStore.close();
    }
  });

  test("enforces coordinator.maxDailySpendUsd across turns, spawn_worker_run, and CoordinatorLoop while ignoring yesterday UTC", async () => {
    const env = await createStarterHarness();
    try {
      const todayMs = Date.parse("2026-12-26T12:00:00.000Z");
      const todayIso = new Date(todayMs).toISOString();
      const yesterdayIso = "2026-12-25T23:59:59.000Z";

      // Record yesterday's high spend ($100) — must NOT count against today's cap
      await env.stateStore.appendWorkspaceMessage({
        workspaceId: env.workspace.id,
        role: "assistant",
        content: "Yesterday turn",
        usage: { inputTokens: 1000, outputTokens: 500, costUsd: 100 },
        createdAt: yesterdayIso,
      });

      // Record today's spend across a workspace message ($1.20) + a workspace run ($0.90) = $2.10
      await env.stateStore.appendWorkspaceMessage({
        workspaceId: env.workspace.id,
        role: "assistant",
        content: "Today turn",
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 1.2 },
        createdAt: todayIso,
      });
      await env.stateStore.createRun({
        id: "run-spend-today",
        workspaceId: env.workspace.id,
        workerName: "builder",
        harnessType: "mock",
        scopePath: [],
        status: "succeeded",
        usage: { inputTokens: 200, outputTokens: 100, costUsd: 0.9 },
        startedAt: todayIso,
        finishedAt: todayIso,
      });

      const spentToday = await computeWorkspaceDailySpendUsd(env.stateStore, env.workspace.id, {
        now: () => todayMs,
      });
      expect(spentToday).toBeCloseTo(2.1, 6);

      // 1. executeCoordinatorTool refuses spawn_worker_run when maxDailySpendUsd = 2.0
      await expect(
        executeCoordinatorTool(
          {
            workspace: env.workspace,
            stateStore: env.stateStore,
            runEngine: env.runEngine,
            orchestrator: env.orchestrator,
            factory: env.factory,
            maxDailySpendUsd: 2.0,
            now: () => todayMs,
          },
          "spawn_worker_run",
          { worker: "builder", prompt: "Should be blocked by daily cap" },
        ),
      ).rejects.toThrow("daily spend limit of $2.00 USD");

      // 2. DirectCoordinatorTurnRunner pauses before making any LLM calls when maxDailySpendUsd = 2.0
      let llmCalls = 0;
      const stubLlm: CoordinatorLlmClient = {
        provider: "mock",
        async chat() {
          llmCalls += 1;
          return { text: "Should not run", toolCalls: [], model: "stub" };
        },
      };
      const runner = new DirectCoordinatorTurnRunner({
        stateStore: env.stateStore,
        runEngine: env.runEngine,
        orchestrator: env.orchestrator,
        llmClient: stubLlm,
        getFactory: () => env.factory,
        maxDailySpendUsd: 2.0,
        now: () => todayMs,
      });
      const event = await env.stateStore.enqueueCoordinatorEvent({
        workspaceId: env.workspace.id,
        kind: "user_message",
        payload: { content: "Do more work" },
        availableAt: todayIso,
        createdAt: todayIso,
      });
      if (!event) throw new Error("expected coordinator event");
      const turnRes = await runner.runTurn({
        workspace: env.workspace,
        events: [event],
        signal: new AbortController().signal,
        leaseOwner: "test-lease",
      });
      expect(llmCalls).toBe(0);
      expect(turnRes.assistantMessage?.content).toContain("daily spend limit of $2.00 USD");

      // 3. CoordinatorLoop defers events until next UTC midnight when maxDailySpendUsd is set on loop
      let budgetExceededRetryAt: string | undefined;
      let loopRunnerCalled = false;
      const loop = new CoordinatorLoop({
        stateStore: env.stateStore,
        turnRunner: {
          async runTurn() {
            loopRunnerCalled = true;
          },
        },
        maxDailySpendUsd: 2.0,
        now: () => todayMs,
        onBudgetExceeded: ({ retryAt }) => {
          budgetExceededRetryAt = retryAt;
        },
      });
      await env.stateStore.enqueueCoordinatorEvent({
        workspaceId: env.workspace.id,
        kind: "user_message",
        payload: { content: "Blocked at loop level" },
        availableAt: todayIso,
        createdAt: todayIso,
      });
      loop.start();
      await loop.tick();
      await loop.waitForIdle();
      await loop.stop();
      expect(loopRunnerCalled).toBe(false);
      expect(budgetExceededRetryAt).toBe("2026-12-27T00:00:00.000Z");
    } finally {
      await env.stateStore.close();
    }
  });

  test("examples/starter-project executes standalone mock worker and Foreman coordinator mock turn cleanly", async () => {
    const env = await createStarterHarness();
    try {
      // 1. Standalone mock run on builder worker
      const created = await env.runEngine.enqueueRun({
        prompt: "Add health endpoint tests",
        worker: "builder",
        workspaceId: env.workspace.id,
      });
      const finished = await env.runEngine.executeRun(created.run.id);
      expect(finished.status).toBe("succeeded");
      expect(finished.workerName).toBe("builder");

      // 2. Full Foreman Coordinator turn in deterministic mock mode dispatches builder cleanly
      const runner = new DirectCoordinatorTurnRunner({
        stateStore: env.stateStore,
        runEngine: env.runEngine,
        orchestrator: env.orchestrator,
        llmClient: new MockCoordinatorLlmClient(),
        getFactory: () => env.factory,
      });
      const now = new Date().toISOString();
      const userMsg = await env.stateStore.appendWorkspaceMessage({
        workspaceId: env.workspace.id,
        role: "user",
        content: "Build a concise README outline",
        createdAt: now,
      });
      const ev = await env.stateStore.enqueueCoordinatorEvent({
        workspaceId: env.workspace.id,
        kind: "user_message",
        payload: { messageId: userMsg.id, content: userMsg.content },
        availableAt: now,
        createdAt: now,
      });
      if (!ev) throw new Error("expected coordinator event");

      const turn = await runner.runTurn({
        workspace: env.workspace,
        events: [ev],
        signal: new AbortController().signal,
        leaseOwner: "starter-test",
      });
      expect(turn.assistantMessage?.content).toContain("Started worker run");
      expect(turn.assistantMessage?.content).toContain("worker: `builder`");
    } finally {
      await env.stateStore.close();
    }
  });
});
