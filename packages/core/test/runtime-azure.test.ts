import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AcaDynamicSessionsSandboxProvider,
  AzureBlobArtifactStore,
  AzureKeyVaultSecretProvider,
  ManagedIdentityTokenProvider,
  TeamsGateNotifier,
  type FetchLike,
} from "@deepagentsdk/factory-adapter-azure";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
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

    // Self-hosted Docker Compose / Dokploy profile coerces port & boolean and drops empty notifiers
    const composeProfile = loadRuntimeProfile(join(EXAMPLES_DIR, "runtime.docker-compose.yaml"), {
      env: {
        DATABASE_URL: "postgres://specfoundry:specfoundry@postgres:5432/specfoundry",
        DEEPFACTORY_PORT: "4410",
        DEEPFACTORY_DOCKER_INTERNAL_NETWORK: "false",
        DEEPFACTORY_SANDBOX_PRIVATE_HOSTS: "npm.corp.example, 10.0.0.5",
        DEEPFACTORY_HARNESS: "mock",
      },
    });
    expect(composeProfile.state.provider).toBe("postgres");
    expect(composeProfile.sandbox.provider).toBe("docker");
    if (composeProfile.sandbox.provider === "docker") {
      expect(composeProfile.sandbox.controlPlaneContainer).toBe("auto");
      expect(composeProfile.sandbox.useInternalNetwork).toBe(false);
      expect(composeProfile.sandbox.privateHosts).toEqual(["npm.corp.example", "10.0.0.5"]);
    }
    expect(composeProfile.server?.port).toBe(4410);
    expect(composeProfile.harnesses?.defaultOverride).toBe("mock");
    expect(composeProfile.notifiers).toEqual([]);

    // Hybrid Dokploy Control Plane + Azure ACA Dynamic Sessions profile
    const hybridProfile = loadRuntimeProfile(join(EXAMPLES_DIR, "runtime.dokploy-azure-aca.yaml"), {
      env: {
        DATABASE_URL: "postgres://specfoundry:specfoundry@postgres:5432/specfoundry",
        ACA_SESSION_POOL_ENDPOINT: "https://australiaeast.dynamicsessions.io/pools/standard",
      },
    });
    expect(hybridProfile.state.provider).toBe("postgres");
    expect(hybridProfile.artifacts.provider).toBe("local-fs");
    expect(hybridProfile.secrets.provider).toBe("env");
    expect(hybridProfile.sandbox.provider).toBe("azure-aca-sessions");
  });

  test("validates root docker-compose.yml and hybrid Dokploy Azure ACA compose YAML", () => {
    const repoRoot = resolve(EXAMPLES_DIR, "..");
    const rootCompose = parseYaml(readFileSync(join(repoRoot, "docker-compose.yml"), "utf8")) as {
      services: Record<string, { depends_on?: unknown; healthcheck?: unknown; profiles?: string[] }>;
      volumes: Record<string, unknown>;
      networks: Record<string, unknown>;
    };
    expect(rootCompose.services.postgres).toBeDefined();
    expect(rootCompose.services["control-plane"]).toBeDefined();
    expect(rootCompose.services.postgres?.healthcheck).toBeDefined();
    expect(rootCompose.services["control-plane"]?.healthcheck).toBeDefined();
    expect(rootCompose.volumes.specfoundry_pgdata).toBeDefined();
    expect(rootCompose.volumes.specfoundry_data).toBeDefined();
    expect(rootCompose.networks.specfoundry).toBeDefined();

    const hybridCompose = parseYaml(
      readFileSync(join(repoRoot, "deploy/dokploy/docker-compose.azure-aca.yml"), "utf8"),
    ) as {
      services: Record<string, { volumes?: string[]; environment?: Record<string, string> }>;
    };
    expect(hybridCompose.services.postgres).toBeDefined();
    expect(hybridCompose.services["control-plane"]).toBeDefined();
    expect(
      hybridCompose.services["control-plane"]?.volumes?.some((v) => v.includes("docker.sock")),
    ).toBe(false);
    expect(hybridCompose.services["control-plane"]?.environment?.DEEPFACTORY_RUNTIME).toBe(
      "/app/examples/runtime.dokploy-azure-aca.yaml",
    );
  });

  test("a Docker of its own listens only on a socket shared with the server, which doesn't get the host's", () => {
    type Service = { command?: string[]; environment?: Record<string, string>; volumes?: string[]; ports?: unknown };
    const { services } = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "../docker-compose.dind.yml"), "utf8"), {
      customTags: ["map", "seq"].map((collection) => ({
        tag: "!override",
        collection: collection as "map" | "seq",
        resolve: (value: unknown) => value as never,
      })),
    }) as { services: Record<string, Service> };
    const socket = "unix:///run/dind/docker.sock";
    // Without "dockerd" in front, the image adds an unprotected network port of its own.
    expect(services.dind!.command).toEqual(["dockerd", `--host=${socket}`]);
    expect(services.dind!.ports).toBeUndefined();
    expect(services["control-plane"]!.environment).toMatchObject({
      DOCKER_HOST: socket,
      DEEPFACTORY_DOCKER_INTERNAL_NETWORK: "true",
    });
    expect(services["control-plane"]!.volumes!.filter((volume) => volume.includes("docker.sock"))).toEqual([]);
  });

  test("every Compose file passes keys and the GitHub token on, but only when they're set", () => {
    for (const file of ["docker-compose.yml", "deploy/dokploy/docker-compose.azure-aca.yml"]) {
      const { services } = parseYaml(readFileSync(resolve(EXAMPLES_DIR, "..", file), "utf8")) as {
        services: Record<string, { environment: Record<string, unknown> }>;
      };
      // Compose leaves out a variable with no value in the file when .env doesn't set it.
      expect(services["control-plane"]!.environment).toMatchObject({
        DEEPFACTORY_AUTH_ENABLED: null,
        DEEPFACTORY_SESSION_SECRET: null,
        GITHUB_CLIENT_ID: null,
        GITHUB_CLIENT_SECRET: null,
        GOOGLE_CLIENT_ID: null,
        GOOGLE_CLIENT_SECRET: null,
        GITHUB_TOKEN: null,
      });
    }
  });

  test("executes unmodified examples/sample-factory end-to-end on Azure ACA + Blob + Key Vault + Teams profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-azure-e2e-"));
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
      controlPlaneUrl: "https://deepfactory.azurecontainerapps.io",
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
