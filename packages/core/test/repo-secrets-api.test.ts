import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  createControlPlaneHandler,
  GitHubCodeForgeAdapter,
  GitLabCodeForgeAdapter,
  RepoFactories,
  RepoSecretStore,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  offReason?: string;
  renamed?: Record<string, { owner: string; name: string }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-repo-secrets-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const factoryDir = join(dir, "factory");
  cpSync(SAMPLE_FACTORY, factoryDir, { recursive: true });
  const compiled = compileFactory(factoryDir);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  if (opts?.auth?.enabled !== false) {
    seedTestAccounts(stateStore, [
      { name: "ada", role: "admin", key: "sk-admin" },
      { name: "omar", role: "member", key: "sk-operator" },
      { name: "vera", role: "viewer", key: "sk-viewer" },
    ]);
  }
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: {} });
  const secrets = new RepoSecretStore(join(dir, "repo-secrets"));

  const github = new GitHubCodeForgeAdapter({ secretProvider });
  if (opts?.renamed) {
    const map = opts.renamed;
    github.getRepoName = async (owner, name) => map[`${owner}/${name}`.toLowerCase()] ?? null;
  } else {
    github.getRepoName = async () => null;
  }
  const gitlab = new GitLabCodeForgeAdapter({ secretProvider });
  gitlab.getRepoName = async () => null;

  const repoFactories = new RepoFactories({
    forges: { github, gitlab },
    agents: ["claude-code"],
    secrets,
    ...(opts?.offReason ? { offReason: opts.offReason } : {}),
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider(),
    harnesses: { mock: new MockHarnessAdapter() },
    secretProvider,
  });

  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    repoFactories,
    auth: opts?.auth,
  });

  return { dir, factoryDir, secrets, handler };
}

describe("RepoSecretStore.listAll", () => {
  test("lists repos and secret names without values, handles subgroup owners, and ignores temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-repo-secrets-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const folder = join(dir, "repo-secrets");
    const store = new RepoSecretStore(folder);

    expect(store.listAll()).toEqual([]);

    store.set({ codeForge: "github", owner: "Acme", name: "Shop" }, "NPM_READ_TOKEN", "npm_super_secret");
    store.set({ codeForge: "github", owner: "Acme", name: "Shop" }, "API_KEY", "api_super_secret");
    store.set(
      { codeForge: "gitlab", owner: "platform/payments", name: "ledger" },
      "REGISTRY_TOKEN",
      "gl_super_secret",
    );
    // Temp write draft file should be ignored
    writeFileSync(join(folder, "github%2Facme%2Fshop.json.draft-uuid"), "{");

    const listed = store.listAll();
    expect(listed).toEqual([
      {
        repo: { codeForge: "github", owner: "acme", name: "shop" },
        secrets: ["API_KEY", "NPM_READ_TOKEN"],
      },
      {
        repo: { codeForge: "gitlab", owner: "platform/payments", name: "ledger" },
        secrets: ["REGISTRY_TOKEN"],
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain("super_secret");

    store.remove({ codeForge: "gitlab", owner: "platform/payments", name: "ledger" }, "REGISTRY_TOKEN");
    expect(store.listAll()).toEqual([
      {
        repo: { codeForge: "github", owner: "acme", name: "shop" },
        secrets: ["API_KEY", "NPM_READ_TOKEN"],
      },
    ]);
  });
});

describe("Admin-only /api/v1/repo-secrets and server factory write RBAC", () => {
  const auth: ControlPlaneAuthConfig = { enabled: true };

  test("rejects unauthenticated with 401 and operator/viewer with 403 on all /api/v1/repo-secrets methods", async () => {
    const { handler } = createServer({ auth });

    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const init =
        method === "GET"
          ? { method }
          : {
              method,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ repo: "acme/shop", secretName: "NPM_TOKEN", value: "tok" }),
            };

      const anon = await handler(new Request("http://localhost/api/v1/repo-secrets", init));
      expect(anon.status).toBe(401);

      for (const key of ["sk-operator", "sk-viewer"]) {
        const res = await handler(
          new Request("http://localhost/api/v1/repo-secrets", {
            ...init,
            headers: { ...(init.headers ?? {}), authorization: `Bearer ${key}` },
          }),
        );
        expect(res.status).toBe(403);
      }
    }
  });

  test("admin can list, set, update, and remove repo secrets without ever exposing values", async () => {
    const { handler, secrets } = createServer({ auth });
    const adminHeaders = {
      authorization: "Bearer sk-admin",
      "content-type": "application/json",
    };

    const initial = await handler(
      new Request("http://localhost/api/v1/repo-secrets", { headers: adminHeaders }),
    );
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      repos: [],
      forges: ["github", "gitlab"],
      repoFactoriesEnabled: true,
    });

    const putRes = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          codeForge: "github",
          repo: "acme/shop",
          secretName: "NPM_READ_TOKEN",
          value: "npm_secret_value_12345",
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain("npm_secret_value_12345");
    expect(JSON.parse(putText)).toEqual({
      ok: true,
      repo: { codeForge: "github", owner: "acme", name: "shop" },
      secrets: ["NPM_READ_TOKEN"],
    });

    // Subgroup repo on GitLab
    const glRes = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          codeForge: "gitlab",
          repo: "group/sub/payments",
          secretName: "PRIVATE_KEY",
          value: "gl_secret_value_999",
        }),
      }),
    );
    expect(glRes.status).toBe(200);

    const listRes = await handler(
      new Request("http://localhost/api/v1/repo-secrets", { headers: adminHeaders }),
    );
    const listText = await listRes.text();
    expect(listText).not.toContain("npm_secret_value_12345");
    expect(listText).not.toContain("gl_secret_value_999");
    expect(JSON.parse(listText)).toEqual({
      repos: [
        { repo: { codeForge: "github", owner: "acme", name: "shop" }, secrets: ["NPM_READ_TOKEN"] },
        {
          repo: { codeForge: "gitlab", owner: "group/sub", name: "payments" },
          secrets: ["PRIVATE_KEY"],
        },
      ],
      forges: ["github", "gitlab"],
      repoFactoriesEnabled: true,
    });

    expect(
      secrets.resolve({ codeForge: "github", owner: "acme", name: "shop" }, ["NPM_READ_TOKEN"]),
    ).toEqual({ NPM_READ_TOKEN: "npm_secret_value_12345" });

    // Remove via DELETE body
    const delRes = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "DELETE",
        headers: adminHeaders,
        body: JSON.stringify({
          codeForge: "github",
          repo: "acme/shop",
          secretName: "NPM_READ_TOKEN",
        }),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      ok: true,
      repo: { codeForge: "github", owner: "acme", name: "shop" },
      secrets: [],
    });

    // Deleting missing secret returns 404
    const delAgain = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "DELETE",
        headers: adminHeaders,
        body: JSON.stringify({
          codeForge: "github",
          repo: "acme/shop",
          secretName: "NPM_READ_TOKEN",
        }),
      }),
    );
    expect(delAgain.status).toBe(404);
  });

  test("validates input and supports removing secrets stored under an old repo name", async () => {
    const { handler, secrets } = createServer({
      auth,
      renamed: { "acme/old-shop": { owner: "acme", name: "new-shop" } },
    });
    const adminHeaders = {
      authorization: "Bearer sk-admin",
      "content-type": "application/json",
    };

    // Invalid repo, forge, secret name, and empty value return 400
    for (const body of [
      { repo: "noslash", secretName: "TOK", value: "abc" },
      { repo: "acme/../escape", secretName: "TOK", value: "abc" },
      { codeForge: "unknown", repo: "acme/shop", secretName: "TOK", value: "abc" },
      { repo: "acme/shop", secretName: "123BAD", value: "abc" },
      { repo: "acme/shop", secretName: "TOK", value: "" },
    ]) {
      const res = await handler(
        new Request("http://localhost/api/v1/repo-secrets", {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify(body),
        }),
      );
      expect(res.status).toBe(400);
    }

    // Setting under old name stores under canonical current name
    const putOld = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ repo: "acme/old-shop", secretName: "NEW_TOK", value: "val" }),
      }),
    );
    expect(putOld.status).toBe(200);
    const putOldBody = (await putOld.json()) as {
      repo: { codeForge: string; owner: string; name: string };
    };
    expect(putOldBody.repo).toEqual({
      codeForge: "github",
      owner: "acme",
      name: "new-shop",
    });

    // A secret saved before the rename under the old name can still be removed directly
    secrets.set({ codeForge: "github", owner: "acme", name: "old-shop" }, "OLD_TOK", "legacy");
    const delOld = await handler(
      new Request("http://localhost/api/v1/repo-secrets", {
        method: "DELETE",
        headers: adminHeaders,
        body: JSON.stringify({ repo: "acme/old-shop", secretName: "OLD_TOK" }),
      }),
    );
    expect(delOld.status).toBe(200);
    expect(secrets.list({ codeForge: "github", owner: "acme", name: "old-shop" })).toEqual([]);
  });

  test("PUT /api/v1/factory/files requires admin role when auth is enabled", async () => {
    const { handler } = createServer({ auth });
    const body = JSON.stringify({
      path: "factory.yaml",
      content: "invalid",
      validateOnly: true,
    });

    for (const key of ["sk-operator", "sk-viewer"]) {
      const res = await handler(
        new Request("http://localhost/api/v1/factory/files", {
          method: "PUT",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body,
        }),
      );
      expect(res.status).toBe(403);
    }

    // Admin reaches the validator (400 because content is invalid YAML, not 403)
    const adminRes = await handler(
      new Request("http://localhost/api/v1/factory/files", {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: "Bearer sk-admin" },
        body,
      }),
    );
    expect(adminRes.status).toBe(400);
  });
});
