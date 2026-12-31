import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  assertArtifactStoreConformance,
  assertSandboxProviderConformance,
  assertSecretProviderConformance,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  AcaDynamicSessionsSandboxProvider,
  AzureBlobArtifactStore,
  AzureKeyVaultSecretProvider,
  ManagedIdentityTokenProvider,
  TeamsGateNotifier,
  type FetchLike,
} from "../src/index.ts";

const SAMPLE_FACTORY = join(import.meta.dir, "../../../examples/sample-factory");

function createFakeAcaFetch(): FetchLike {
  const sessionFiles = new Map<string, Map<string, Uint8Array>>();

  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const identifier = url.searchParams.get("identifier") ?? "default";
    let files = sessionFiles.get(identifier);
    if (!files) {
      files = new Map();
      sessionFiles.set(identifier, files);
    }

    if (url.pathname.endsWith("/files/upload") && init?.method === "POST") {
      const form = init.body as FormData;
      const entry = form.get("file");
      if (entry instanceof File) {
        files.set(entry.name, new Uint8Array(await entry.arrayBuffer()));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url.pathname.includes("/files/content/") && init?.method === "GET") {
      const encoded = url.pathname.split("/files/content/")[1] ?? "";
      const key = decodeURIComponent(encoded);
      const data = files.get(key);
      if (!data) return new Response("Not Found", { status: 404 });
      return new Response(new Uint8Array(data), { status: 200 });
    }

    if (url.pathname.endsWith("/code/execute") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as {
        properties: { cmd: string[]; env?: Record<string, string> };
      };
      const cmd = body.properties.cmd;
      const proc = Bun.spawnSync(cmd, {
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
            status: proc.exitCode === 0 ? "Succeeded" : "Failed",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response("Not Found", { status: 404 });
  };
}

function createFakeBlobFetch(): FetchLike {
  const blobs = new Map<string, Uint8Array>();

  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (!auth?.startsWith("Bearer ")) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (url.searchParams.get("comp") === "list") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const names = [...blobs.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => `<Blob><Name>${k}</Name></Blob>`)
        .join("");
      return new Response(`<EnumerationResults><Blobs>${names}</Blobs></EnumerationResults>`, {
        status: 200,
      });
    }

    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const key = parts.slice(1).map(decodeURIComponent).join("/");

    if (init?.method === "PUT") {
      const bytes =
        init.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new Uint8Array(await new Response(init.body).arrayBuffer());
      blobs.set(key, bytes);
      return new Response(null, { status: 201 });
    }

    if (init?.method === "HEAD") {
      return new Response(null, { status: blobs.has(key) ? 200 : 404 });
    }

    if (init?.method === "GET") {
      const data = blobs.get(key);
      if (!data) return new Response("NotFound", { status: 404 });
      return new Response(new Uint8Array(data), { status: 200 });
    }

    if (init?.method === "DELETE") {
      blobs.delete(key);
      return new Response(null, { status: 202 });
    }

    return new Response("Unsupported", { status: 400 });
  };
}

describe("packages/adapter-azure", () => {
  test("ManagedIdentityTokenProvider acquires and caches ACA managed identity tokens", async () => {
    let calls = 0;
    const provider = new ManagedIdentityTokenProvider({
      env: {
        IDENTITY_ENDPOINT: "http://127.0.0.1:42356/msi/token",
        IDENTITY_HEADER: "local-header-secret",
      },
      fetchImpl: async (input, init) => {
        calls++;
        const url = new URL(String(input));
        expect(url.searchParams.get("resource")).toBe("https://vault.azure.net");
        expect((init?.headers as Record<string, string>)["X-IDENTITY-HEADER"]).toBe(
          "local-header-secret",
        );
        return new Response(
          JSON.stringify({
            access_token: "eyJ-mock-token",
            expires_on: Math.floor(Date.now() / 1000) + 3600,
          }),
          { status: 200 },
        );
      },
    });

    const t1 = await provider.getToken("https://vault.azure.net");
    const t2 = await provider.getToken("https://vault.azure.net");
    expect(t1).toBe("eyJ-mock-token");
    expect(t2).toBe("eyJ-mock-token");
    expect(calls).toBe(1);
  });

  test("ManagedIdentityTokenProvider supports Entra Service Principal client_credentials for self-hosted control planes (Dokploy/VPS)", async () => {
    let calls = 0;
    const provider = new ManagedIdentityTokenProvider({
      env: {
        AZURE_TENANT_ID: "tenant-123",
        AZURE_CLIENT_ID: "client-456",
        AZURE_CLIENT_SECRET: "secret-789",
      },
      fetchImpl: async (input, init) => {
        calls++;
        expect(String(input)).toBe(
          "https://login.microsoftonline.com/tenant-123/oauth2/v2.0/token",
        );
        expect(init?.method).toBe("POST");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("grant_type")).toBe("client_credentials");
        expect(body.get("client_id")).toBe("client-456");
        expect(body.get("client_secret")).toBe("secret-789");
        expect(body.get("scope")).toBe("https://dynamicsessions.io/.default");
        return new Response(
          JSON.stringify({ access_token: "sp-access-token", expires_in: 3600 }),
          { status: 200 },
        );
      },
    });

    const t1 = await provider.getToken("https://dynamicsessions.io");
    const t2 = await provider.getToken("https://dynamicsessions.io");
    expect(t1).toBe("sp-access-token");
    expect(t2).toBe("sp-access-token");
    expect(calls).toBe(1);
  });

  test("AcaDynamicSessionsSandboxProvider passes SandboxProvider conformance suite and reads x-azure-aca runner hints", async () => {
    const provider = new AcaDynamicSessionsSandboxProvider({
      poolManagementEndpoint: "https://australiaeast.dynamicsessions.io/subscriptions/sub1/resourceGroups/rg1/sessionPools/standard-linux",
      acrRegistry: "acme.azurecr.io",
      tokenProvider: new ManagedIdentityTokenProvider({ staticToken: "test-token" }),
      fetchImpl: createFakeAcaFetch(),
    });

    // Verify x-azure-aca hint on examples/sample-factory/runners/linux-standard.yaml
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const runner = compiled.factory.runners["linux-standard"]!;
    await assertSandboxProviderConformance(provider, runner);

    const target = await provider.resolveRunner(runner);
    expect(target.providerId).toBe("azure-aca-sessions");
    expect(target.targetRef).toContain("acme.azurecr.io/deepfactory-runner:");
    expect(target.metadata?.sessionPool).toBe("linux-standard");

    const routedProvider = new AcaDynamicSessionsSandboxProvider({
      poolManagementEndpoint: "https://fallback.dynamicsessions.io/pools/default",
      poolEndpointsByName: {
        "linux-standard": "https://australiaeast.dynamicsessions.io/pools/linux-standard",
      },
      tokenProvider: new ManagedIdentityTokenProvider({ staticToken: "test-token" }),
    });
    const routedTarget = await routedProvider.resolveRunner(runner);
    expect(routedTarget.metadata?.poolEndpoint).toBe(
      "https://australiaeast.dynamicsessions.io/pools/linux-standard",
    );

    // Fail closed on non-Linux OS
    await expect(
      provider.resolveRunner({ ...runner, os: "macos" }),
    ).rejects.toThrow("only supports Linux runners");
  });

  test("AzureKeyVaultSecretProvider passes SecretProvider conformance suite", async () => {
    const vaultSecrets: Record<string, string> = {
      "test-secret-alpha": "alpha-secret-value",
      "npm-read-token": "npm_live_token",
    };

    const kv = new AzureKeyVaultSecretProvider({
      vaultUrl: "https://acme-factory-kv.vault.azure.net",
      tokenProvider: new ManagedIdentityTokenProvider({ staticToken: "kv-token" }),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const name = decodeURIComponent(url.pathname.split("/secrets/")[1] ?? "");
        if (!(name in vaultSecrets)) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(JSON.stringify({ value: vaultSecrets[name] }), { status: 200 });
      },
    });

    await assertSecretProviderConformance(kv, "TEST_SECRET_ALPHA");
    const resolved = await kv.resolve(["NPM_READ_TOKEN"], {
      factoryName: "acme-engineering",
      workerName: "implementer",
      purpose: "worker",
    });
    expect(resolved.NPM_READ_TOKEN).toBe("npm_live_token");
  });

  test("AzureBlobArtifactStore passes ArtifactStore conformance suite", async () => {
    const blobStore = new AzureBlobArtifactStore({
      accountUrl: "https://acmefactorysa.blob.core.windows.net",
      containerName: "factory-artifacts",
      tokenProvider: new ManagedIdentityTokenProvider({ staticToken: "blob-token" }),
      fetchImpl: createFakeBlobFetch(),
    });

    await assertArtifactStoreConformance(blobStore);
  });

  test("TeamsGateNotifier posts Adaptive Card v1.4 payloads on open and resolve", async () => {
    const posted: unknown[] = [];
    const notifier = new TeamsGateNotifier({
      webhookUrl: "https://prod.australiaeast.logic.azure.com/workflows/teams-hook",
      controlPlaneUrl: "https://deepfactory.acme.internal",
      fetchImpl: async (_input, init) => {
        posted.push(JSON.parse(String(init?.body)));
        return new Response("1", { status: 200 });
      },
    });

    const gate = {
      id: "gate-1",
      blueprintRunId: "task-1",
      runId: "run-1",
      stageName: "spec",
      gateName: "schema_signoff",
      prompt: "Approve database schema?",
      expectedOutputs: "approved or revise",
      status: "open" as const,
      createdAt: "2026-12-22T00:00:00Z",
    };
    const task = {
      id: "task-1",
      factoryName: "acme-engineering",
      prompt: "Add schema migration",
      status: "waiting_on_gate" as const,
    };

    await notifier.notifyGateOpened(gate, task);
    await notifier.notifyGateResolved(
      { ...gate, status: "answered", responseAnswer: "approved", answeredBy: "alice" },
      { ...task, status: "running" },
    );

    expect(posted).toHaveLength(2);
    const openCard = posted[0] as { attachments: Array<{ content: { type: string; actions: unknown[] } }> };
    expect(openCard.attachments[0]!.content.type).toBe("AdaptiveCard");
    expect(openCard.attachments[0]!.content.actions).toHaveLength(1);
  });
});
