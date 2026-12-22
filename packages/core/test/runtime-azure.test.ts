import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AcaDynamicSessionsSandboxProvider,
  AzureBlobArtifactStore,
  AzureKeyVaultSecretProvider,
  ManagedIdentityTokenProvider,
  TeamsGateNotifier,
  type FetchLike,
} from "@specfoundry/adapter-azure";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import { compileFactory } from "@specfoundry/spec";
import { BlueprintOrchestrator, loadRuntimeProfile } from "../src/index.ts";

const EXAMPLES_DIR = resolve(import.meta.dir, "../../../examples");
const SAMPLE_FACTORY = join(EXAMPLES_DIR, "sample-factory");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Slice 6: Runtime profiles & Azure ACA end-to-end portability", () => {
  test("loads runtime.local.yaml and runtime.azure-aca.yaml with env interpolation", () => {
    const local = loadRuntimeProfile(join(EXAMPLES_DIR, "runtime.local.yaml"));
    expect(local.state.provider).toBe("sqlite");
    expect(local.artifacts.provider).toBe("local-fs");
    expect(local.secrets.provider).toBe("env");
    expect(local.sandbox.provider).toBe("docker");

    // Missing required env vars fail cleanly in strict mode
    expect(() =>
      loadRuntimeProfile(join(EXAMPLES_DIR, "runtime.azure-aca.yaml"), { env: {} }),
    ).toThrow("unset environment variable(s)");

    const azure = loadRuntimeProfile(join(EXAMPLES_DIR, "runtime.azure-aca.yaml"), {
      env: {
        DATABASE_URL: "postgres://user:pass@pg.azure.com/specfoundry",
        AZURE_STORAGE_ACCOUNT: "acmefactorysa",
        AZURE_KEY_VAULT_NAME: "acme-factory-kv",
        ACA_SESSION_POOL_ENDPOINT: "https://eastus.dynamicsessions.io/pools/standard",
        AZURE_ACR_REGISTRY: "acme.azurecr.io",
        TEAMS_GATE_WEBHOOK_URL: "https://teams.webhook.test/hook",
      },
    });
    expect(azure.state.provider).toBe("postgres");
    expect(azure.artifacts.provider).toBe("azure-blob");
    if (azure.artifacts.provider === "azure-blob") {
      expect(azure.artifacts.containerName).toBe("factory-artifacts");
    }
    expect(azure.secrets.provider).toBe("azure-key-vault");
    expect(azure.sandbox.provider).toBe("azure-aca-sessions");
    expect(azure.notifiers?.[0]?.provider).toBe("teams");
  });

  test("executes unmodified examples/sample-factory end-to-end on Azure ACA + Blob + Key Vault + Teams profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specfoundry-azure-e2e-"));
    tempDirs.push(dir);

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    // In-process mock Azure control surfaces for ACA Sessions, Blob Storage, Key Vault, and Teams
    const sessionFiles = new Map<string, Map<string, Uint8Array>>();
    const acaFetch: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const id = url.searchParams.get("identifier") ?? "default";
      let files = sessionFiles.get(id);
      if (!files) {
        files = new Map();
        sessionFiles.set(id, files);
      }
      if (url.pathname.endsWith("/files/upload")) {
        const form = init?.body as FormData;
        const entry = form.get("file");
        if (entry instanceof File) {
          files.set(entry.name, new Uint8Array(await entry.arrayBuffer()));
        }
        return new Response("{}", { status: 200 });
      }
      if (url.pathname.includes("/files/content/")) {
        const key = decodeURIComponent(url.pathname.split("/files/content/")[1] ?? "");
        const data = files.get(key);
        return data ? new Response(new Uint8Array(data), { status: 200 }) : new Response("", { status: 404 });
      }
      if (url.pathname.endsWith("/code/execute")) {
        const body = JSON.parse(String(init?.body)) as { properties: { cmd: string[]; env?: Record<string, string> } };
        const proc = Bun.spawnSync(body.properties.cmd, {
          cwd: dir,
          env: { ...process.env, ...(body.properties.env ?? {}) },
          stdout: "pipe",
          stderr: "pipe",
        });
        return new Response(
          JSON.stringify({
            properties: {
              stdout: new TextDecoder().decode(proc.stdout),
              stderr: new TextDecoder().decode(proc.stderr),
              exitCode: proc.exitCode,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const blobs = new Map<string, Uint8Array>();
    const blobFetch: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const key = url.pathname.replace(/^\/+/, "").split("/").slice(1).map(decodeURIComponent).join("/");
      if (init?.method === "PUT") {
        blobs.set(key, new Uint8Array(await new Response(init.body).arrayBuffer()));
        return new Response(null, { status: 201 });
      }
      if (init?.method === "GET") {
        const b = blobs.get(key);
        return b ? new Response(new Uint8Array(b), { status: 200 }) : new Response("", { status: 404 });
      }
      if (init?.method === "HEAD") return new Response(null, { status: blobs.has(key) ? 200 : 404 });
      return new Response(null, { status: 202 });
    };

    const teamsEvents: string[] = [];
    const teamsNotifier = new TeamsGateNotifier({
      webhookUrl: "https://teams.test/webhook",
      controlPlaneUrl: "https://specfoundry.azurecontainerapps.io",
      fetchImpl: async (_url, init) => {
        teamsEvents.push(String(init?.body));
        return new Response("1", { status: 200 });
      },
    });

    const tokenProvider = new ManagedIdentityTokenProvider({ staticToken: "mi-test-token" });
    const store = new SqliteStateStore(join(dir, "state.db"));
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: new AzureBlobArtifactStore({
        accountUrl: "https://acmefactorysa.blob.core.windows.net",
        containerName: "factory-artifacts",
        tokenProvider,
        fetchImpl: blobFetch,
      }),
      sandboxProvider: new AcaDynamicSessionsSandboxProvider({
        poolManagementEndpoint: "https://australiaeast.dynamicsessions.io/pools/standard",
        acrRegistry: "acme.azurecr.io",
        tokenProvider,
        fetchImpl: acaFetch,
      }),
      secretProvider: new AzureKeyVaultSecretProvider({
        vaultUrl: "https://acme-factory-kv.vault.azure.net",
        tokenProvider,
        fetchImpl: async () => new Response(JSON.stringify({ value: "kv-secret-val" }), { status: 200 }),
      }),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      notifiers: [teamsNotifier],
    });

    try {
      const task = await orchestrator.startTask(compiled.factory, {
        prompt: "Add database schema migration for Azure cloud portability test",
      });
      const paused = await orchestrator.runUntilBlocked(task.id);
      expect(paused.task.status).toBe("waiting_on_gate");
      expect(paused.openGate?.checkpointKey).toBeTruthy();
      expect(blobs.has(paused.openGate!.checkpointKey!)).toBe(true);
      expect(teamsEvents).toHaveLength(1);
      expect(teamsEvents[0]).toContain("schema_signoff");

      await orchestrator.respondToGate(paused.openGate!.id, {
        answer: "approved",
        answeredBy: "cloud-reviewer@acme.io",
      });
      const finished = await orchestrator.runUntilBlocked(task.id);
      expect(finished.task.status).toBe("completed");
      expect(finished.scores).toHaveLength(1);
      expect(finished.scores[0]!.passed).toBe(true);
      expect(teamsEvents).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});
