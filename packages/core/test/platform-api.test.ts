import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  LocalFsArtifactStore,
  PgStateStore,
  SqliteStateStore,
  type PgQueryExecutor,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  MAX_FILE_PREVIEW_BYTES,
  type FactoryFilesListPayload,
  type FactoryFileSaveResponse,
  type RunFilesPayload,
  type SpendAnalyticsPayload,
  type WebhookDeliveriesPayload,
  type WorkspaceSnapshotBundle,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(prefix = "deepfactory-platform-api-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTestHarness(factoryDir = SAMPLE_FACTORY) {
  const dir = makeTempDir();
  const compiled = compileFactory(factoryDir);
  if (!compiled.ok) {
    throw new Error(`Factory failed to compile: ${JSON.stringify(compiled.diagnostics)}`);
  }

  const store = new SqliteStateStore(join(dir, "state.db"));
  const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
  const sandboxProvider = new LocalSandboxProvider();
  const secretProvider = new EnvSecretProvider({});

  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore: store,
    artifactStore: artifacts,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore: store,
    artifactStore: artifacts,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
    runEngine,
  });

  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore: store,
    artifactStore: artifacts,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
  });

  return { dir, store, artifacts, handler, factory: compiled.factory };
}

describe("Tier 3 Platform APIs", () => {
  test("GET /api/v1/analytics/spend aggregates runs across workers, models, statuses, and days", async () => {
    const { store, handler } = createTestHarness();
    try {
      await store.createRun({
        id: "run-1",
        scopePath: [],
        workerName: "implementer",
        harnessType: "claude-code",
        model: "claude-sonnet-4-5",
        status: "succeeded",
        usage: {
          inputTokens: 1200,
          outputTokens: 400,
          cachedInputTokens: 300,
          costUsd: 0.015,
        },
        startedAt: "2026-12-20T10:00:00.000Z",
        finishedAt: "2026-12-20T10:02:00.000Z",
      });

      await store.createRun({
        id: "run-2",
        scopePath: [],
        workerName: "implementer",
        harnessType: "claude-code",
        model: "claude-sonnet-4-5",
        status: "failed",
        usage: {
          inputTokens: 800,
          outputTokens: 200,
          cachedInputTokens: 100,
          costUsd: 0.01,
        },
        startedAt: "2026-12-20T14:00:00.000Z",
        finishedAt: "2026-12-20T14:01:00.000Z",
      });

      await store.createRun({
        id: "run-3",
        scopePath: [],
        workerName: "foreman",
        harnessType: "codex",
        model: "gpt-5.3-codex",
        status: "succeeded",
        usage: {
          inputTokens: 2000,
          outputTokens: 1000,
          costUsd: 0.045,
        },
        startedAt: "2026-12-21T09:00:00.000Z",
        finishedAt: "2026-12-21T09:03:00.000Z",
      });

      await store.createRun({
        id: "run-4",
        scopePath: [],
        workerName: "task-worker",
        harnessType: "mock",
        model: "mock-1",
        status: "cancelled",
        startedAt: "2026-12-21T11:00:00.000Z",
        finishedAt: "2026-12-21T11:00:05.000Z",
      });

      const res = await handler(new Request("http://127.0.0.1/api/v1/analytics/spend"));
      expect(res.status).toBe(200);
      const data = (await res.json()) as SpendAnalyticsPayload;

      expect(data.totals).toEqual({
        totalRuns: 4,
        succeeded: 2,
        failed: 1,
        cancelled: 1,
        inputTokens: 4000,
        outputTokens: 1600,
        cachedInputTokens: 400,
        totalCostUsd: 0.07,
      });

      const foreman = data.byWorker.find((w) => w.workerName === "foreman");
      expect(foreman).toEqual({
        workerName: "foreman",
        runs: 1,
        succeeded: 1,
        failed: 0,
        inputTokens: 2000,
        outputTokens: 1000,
        costUsd: 0.045,
      });

      const implementer = data.byWorker.find((w) => w.workerName === "implementer");
      expect(implementer).toEqual({
        workerName: "implementer",
        runs: 2,
        succeeded: 1,
        failed: 1,
        inputTokens: 2000,
        outputTokens: 600,
        costUsd: 0.025,
      });

      const sonnet = data.byModel.find(
        (m) => m.model === "claude-sonnet-4-5" && m.harnessType === "claude-code",
      );
      expect(sonnet).toEqual({
        model: "claude-sonnet-4-5",
        harnessType: "claude-code",
        runs: 2,
        inputTokens: 2000,
        outputTokens: 600,
        costUsd: 0.025,
      });

      expect(data.byDay).toEqual([
        { date: "2026-12-20", runs: 2, tokens: 2600, costUsd: 0.025 },
        { date: "2026-12-21", runs: 2, tokens: 3000, costUsd: 0.045 },
      ]);
    } finally {
      store.close();
    }
  });

  test("GET /api/v1/runs/:id/files returns untracked & modified file previews (binary-safe, 16 KiB cap)", async () => {
    const { store, artifacts, handler } = createTestHarness();
    try {
      const snapshotKey = "snapshots/run-files-1/msg-1.json";
      const largeUtf8 = "hello-é-🚀\n".repeat(3000); // > 16 KiB with multi-byte UTF-8 chars
      const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
      const sampleDiff = [
        "diff --git a/src/app.ts b/src/app.ts",
        "index 1111111..2222222 100644",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,2 +1,3 @@",
        " export const version = 1;",
        "+export const feature = true;",
      ].join("\n");

      const bundle: WorkspaceSnapshotBundle = {
        version: 2,
        runId: "run-files-1",
        messageId: "msg-1",
        capturedAt: "2026-12-23T01:00:00.000Z",
        harnessType: "mock",
        git: {
          baseBranch: "main",
          workingBranch: "deepfactory/run-files-1",
          uncommittedDiff: sampleDiff,
          untrackedFiles: {
            "src/new-feature.ts": Buffer.from("export const ok = true;\n", "utf8").toString(
              "base64",
            ),
            "logs/large.txt": Buffer.from(largeUtf8, "utf8").toString("base64"),
            "assets/icon.png": Buffer.from(binaryBytes).toString("base64"),
          },
          stats: { filesChanged: 4, insertions: 1, deletions: 0 },
        },
        sessionFiles: {},
      };

      await artifacts.put(snapshotKey, new TextEncoder().encode(JSON.stringify(bundle)), {
        contentType: "application/json",
      });

      await store.createRun({
        id: "run-files-1",
        scopePath: [],
        workerName: "implementer",
        harnessType: "mock",
        workspaceSnapshotKey: snapshotKey,
        status: "succeeded",
        startedAt: "2026-12-23T01:00:00.000Z",
      });

      const missingRes = await handler(
        new Request("http://127.0.0.1/api/v1/runs/does-not-exist/files"),
      );
      expect(missingRes.status).toBe(404);

      const res = await handler(new Request("http://127.0.0.1/api/v1/runs/run-files-1/files"));
      expect(res.status).toBe(200);
      const data = (await res.json()) as RunFilesPayload;

      expect(data.runId).toBe("run-files-1");
      expect(data.snapshotKey).toBe(snapshotKey);
      expect(data.files).toHaveLength(4);

      const untrackedTs = data.files.find((f) => f.path === "src/new-feature.ts");
      expect(untrackedTs?.kind).toBe("untracked");
      expect(untrackedTs?.preview).toBe("export const ok = true;\n");
      expect(untrackedTs?.sizeBytes).toBe(Buffer.byteLength("export const ok = true;\n", "utf8"));

      const modifiedTs = data.files.find((f) => f.path === "src/app.ts");
      expect(modifiedTs?.kind).toBe("modified");
      expect(modifiedTs?.preview).toContain("+export const feature = true;");

      const largeFile = data.files.find((f) => f.path === "logs/large.txt");
      expect(largeFile?.kind).toBe("untracked");
      expect(largeFile?.truncated).toBe(true);
      expect(largeFile?.preview).toBeDefined();
      expect(Buffer.byteLength(largeFile!.preview!, "utf8")).toBeLessThanOrEqual(
        MAX_FILE_PREVIEW_BYTES,
      );
      expect(largeFile!.preview!).not.toContain("\uFFFD");

      const binaryFile = data.files.find((f) => f.path === "assets/icon.png");
      expect(binaryFile?.kind).toBe("untracked");
      expect(binaryFile?.sizeBytes).toBe(binaryBytes.byteLength);
      expect(binaryFile?.isBinary).toBe(true);
      expect(binaryFile?.preview).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("GET/PUT /api/v1/factory/files blocks path traversal, rejects invalid YAML without mutating disk, and saves valid updates", async () => {
    const tempFactoryDir = makeTempDir("deepfactory-factory-copy-");
    cpSync(SAMPLE_FACTORY, tempFactoryDir, { recursive: true });

    const { store, handler } = createTestHarness(tempFactoryDir);
    try {
      // 1. List editable files
      const listRes = await handler(new Request("http://127.0.0.1/api/v1/factory/files"));
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as FactoryFilesListPayload;
      const paths = listData.files.map((f) => f.path);
      expect(paths).toContain("factory.yaml");
      expect(paths).toContain("workers/foreman/worker.md");
      expect(paths).toContain("stages/spec.md");
      expect(paths).toContain("scorers/implementation-quality/scorer.md");
      expect(paths).toContain("runners/linux-standard.yaml");
      expect(paths).toContain("automations/issue-intake/automation.md");
      expect(paths).toContain("webhooks/sentry.yaml");

      // 2. Block path traversal on GET and PUT
      const traversalGet = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files?path=../package.json"),
      );
      expect(traversalGet.status).toBe(403);

      const traversalPut = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "../../escape.yaml",
            content: "name: pwned\n",
          }),
        }),
      );
      expect(traversalPut.status).toBe(403);

      const nonSpecPut = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: ".env.secrets",
            content: "API_KEY=secret\n",
          }),
        }),
      );
      expect(nonSpecPut.status).toBe(400);

      // 3. Reject invalid YAML with 400 WITHOUT mutating disk
      const originalManifest = readFileSync(join(tempFactoryDir, "factory.yaml"), "utf8");
      const invalidYamlRes = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "factory.yaml",
            content: "name: [unclosed yaml\n  broken: : :\n",
          }),
        }),
      );
      expect(invalidYamlRes.status).toBe(400);
      const invalidBody = (await invalidYamlRes.json()) as FactoryFileSaveResponse;
      expect(invalidBody.ok).toBe(false);
      expect(invalidBody.saved).toBe(false);
      expect(invalidBody.diagnostics.some((d) => d.severity === "error")).toBe(true);
      expect(readFileSync(join(tempFactoryDir, "factory.yaml"), "utf8")).toBe(originalManifest);

      // 4. Dry-run validation (validateOnly: true) returns 200 without mutating disk
      const updatedDescriptionManifest = originalManifest.replace(
        "description: Acme sample engineering factory",
        "description: Updated via Factory Studio dry-run",
      );
      const dryRunRes = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "factory.yaml",
            content: updatedDescriptionManifest,
            validateOnly: true,
          }),
        }),
      );
      expect(dryRunRes.status).toBe(200);
      const dryRunBody = (await dryRunRes.json()) as FactoryFileSaveResponse;
      expect(dryRunBody.ok).toBe(true);
      expect(dryRunBody.saved).toBe(false);
      expect(readFileSync(join(tempFactoryDir, "factory.yaml"), "utf8")).toBe(originalManifest);

      // 5. Save valid update writes to disk cleanly and reloads live /api/factory
      const savedManifest = originalManifest.replace(
        "name: acme-engineering",
        "name: acme-studio-updated",
      );
      const saveRes = await handler(
        new Request("http://127.0.0.1/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "factory.yaml",
            content: savedManifest,
          }),
        }),
      );
      expect(saveRes.status).toBe(200);
      const saveBody = (await saveRes.json()) as FactoryFileSaveResponse;
      expect(saveBody.ok).toBe(true);
      expect(saveBody.saved).toBe(true);
      expect(readFileSync(join(tempFactoryDir, "factory.yaml"), "utf8")).toBe(savedManifest);

      const reloadedFactoryRes = await handler(new Request("http://127.0.0.1/api/factory"));
      const reloadedFactory = (await reloadedFactoryRes.json()) as { factory: { name: string } };
      expect(reloadedFactory.factory.name).toBe("acme-studio-updated");
    } finally {
      store.close();
    }
  });

  test("GET /api/v1/webhooks/deliveries returns configured webhooks and recorded deliveries from SQLite & PgStateStore", async () => {
    const { store, handler } = createTestHarness();
    try {
      expect(await store.recordWebhookDelivery("sentry", "del-001")).toBe(true);
      expect(await store.recordWebhookDelivery("sentry", "del-001")).toBe(false);
      expect(await store.recordWebhookDelivery("github", "gh-delivery-99")).toBe(true);

      const res = await handler(
        new Request("http://127.0.0.1/api/v1/webhooks/deliveries?limit=10"),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as WebhookDeliveriesPayload;

      expect(data.webhooks.map((w) => w.name)).toContain("sentry");
      const sentry = data.webhooks.find((w) => w.name === "sentry");
      expect(sentry?.endpointPath).toBe("/webhooks/sentry");

      expect(data.totalDeliveries).toBe(2);
      expect(data.deliveries.map((d) => `${d.webhookName}:${d.deliveryId}`).sort()).toEqual([
        "github:gh-delivery-99",
        "sentry:del-001",
      ]);

      // Also verify PgStateStore.listWebhookDeliveries SQL mapping
      const mockPg: PgQueryExecutor = {
        transaction: (use) => use(mockPg),
        async query<T>(text: string, params?: unknown[]) {
          expect(text).toContain("FROM webhook_deliveries");
          expect(params).toEqual([25]);
          return {
            rows: [
              {
                webhook_name: "sentry",
                delivery_id: "pg-del-1",
                received_at: new Date("2026-12-23T05:00:00.000Z"),
              },
            ] as unknown as T[],
          };
        },
      };
      const pgStore = new PgStateStore(mockPg);
      const pgDeliveries = await pgStore.listWebhookDeliveries(25);
      expect(pgDeliveries).toEqual([
        {
          webhookName: "sentry",
          deliveryId: "pg-del-1",
          receivedAt: "2026-12-23T05:00:00.000Z",
        },
      ]);
    } finally {
      store.close();
    }
  });
});
