import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { serveGit } from "../../../test/git-http.ts";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  createSessionCookieValue,
  GitHubCodeForgeAdapter,
  REDACTED_PLACEHOLDER,
  RepoFactories,
  RepoSecretStore,
  resolveControlPlaneAuthConfig,
  SESSION_COOKIE_NAME,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function runGit(cwd: string, args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, stderr: "pipe" },
  );
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function createServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  secrets?: Record<string, string>;
  repoFactories?: RepoFactories;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-promote-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: opts?.secrets ?? {} });
  const eventBus = new ControlPlaneEventBus();
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider,
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
  });

  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    eventBus,
    auth: opts?.auth,
    repoFactories: opts?.repoFactories,
  });

  return { dir, handler, stateStore, artifactStore };
}

describe("POST /api/v1/workspaces/:id/promote-factory-pr", () => {
  test("dryRun validates generated OFS v0.2.0 factory/ files, merges Library context, and redacts secrets", async () => {
    const secretVal = "sk-promote-super-secret-value-998877";
    const { handler } = createServer({
      secrets: { NPM_READ_TOKEN: secretVal },
    });

    const wsRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Storefront Payments",
          goal: `Keep checkout reliable using ${secretVal}`,
          instructions: "Always run bun test before opening a PR.",
          repos: [{ codeForge: "github", owner: "acme-eng", name: "storefront", baseBranch: "main" }],
        }),
      }),
    );
    expect(wsRes.status).toBe(201);
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    // Populate MEMORY.md and preferences.md in Workspace Library.
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: "Checkout uses Postgres 16 with idempotent ledger keys.",
        }),
      }),
    );
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "preferences.md",
          content: "Prefer small PRs with unit tests.",
        }),
      }),
    );

    const previewRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      mode: string;
      repo: { codeForge: string; owner: string; name: string };
      files: Array<{ path: string; content: string }>;
      validation: { ok: boolean; problems: string[]; notices: string[] };
      canOpenPr: boolean;
      reason?: string;
    };

    expect(preview.ok).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(preview.mode).toBe("create");
    expect(preview.repo).toEqual({ codeForge: "github", owner: "acme-eng", name: "storefront" });
    expect(preview.validation.ok).toBe(true);
    expect(preview.validation.problems).toEqual([]);
    expect(preview.canOpenPr).toBe(false);
    expect(preview.reason).toBeTruthy();

    const fileMap = new Map(preview.files.map((f) => [f.path, f.content]));
    expect(fileMap.has("factory.yaml")).toBe(true);
    expect(fileMap.has("workers/foreman/worker.md")).toBe(true);
    expect(fileMap.has("workers/builder/worker.md")).toBe(true);
    expect(fileMap.has("workers/reviewer/worker.md")).toBe(true);

    const foremanMd = fileMap.get("workers/foreman/worker.md")!;
    expect(foremanMd).toContain("Always run bun test before opening a PR.");
    expect(foremanMd).toContain("Checkout uses Postgres 16");
    expect(foremanMd).toContain("Prefer small PRs with unit tests.");
    expect(foremanMd).not.toContain(secretVal);
    expect(foremanMd).toContain(REDACTED_PLACEHOLDER);

    // Non-dry-run offline without repoFactories returns a clean 400 with files preserved.
    const liveRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      }),
    );
    expect(liveRes.status).toBe(400);
    const liveBody = (await liveRes.json()) as { ok: boolean; code: string; files: unknown[] };
    expect(liveBody.ok).toBe(false);
    expect(liveBody.code).toBe("not_repo_factory");
    expect(liveBody.files.length).toBe(4);
  });

  test("returns 400 missing_repo when workspace has no attached repositories", async () => {
    const { handler } = createServer();
    const wsRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "docs-only", repos: [] }),
      }),
    );
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    const res = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("missing_repo");
  });

  test("enforces operator/admin RBAC and session-cookie CSRF protection", async () => {
    const auth: ControlPlaneAuthConfig = {
      enabled: true,
      apiKeys: [
        { key: "op-key-123", user: "op", role: "operator" },
        { key: "view-key-123", user: "viewer", role: "viewer" },
      ],
      sessionSecret: "test-session-secret-for-promote-pr",
    };
    const { handler } = createServer({ auth });
    const resolvedAuth = resolveControlPlaneAuthConfig(auth);

    const wsRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer op-key-123",
        },
        body: JSON.stringify({
          name: "rbac-ws",
          repos: [{ codeForge: "github", owner: "acme", name: "app" }],
        }),
      }),
    );
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    // Viewer cannot invoke promote-factory-pr.
    const viewerRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer view-key-123",
        },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(viewerRes.status).toBe(403);

    // Cross-site session-cookie request is rejected by CSRF protection.
    const cookie = createSessionCookieValue(
      { user: "op", role: "operator" },
      resolvedAuth.sessionSecret,
    );
    const csrfRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie)}`,
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(csrfRes.status).toBe(403);

    // Operator with Bearer token succeeds.
    const okRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer op-key-123",
        },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(okRes.status).toBe(200);
  });

  test("opens a live factory/ PR via RepoFactoryEditor against a real git HTTP remote", async () => {
    const gitRoot = mkdtempSync(join(tmpdir(), "deepfactory-promote-git-"));
    cleanups.push(() => rmSync(gitRoot, { recursive: true, force: true }));

    const bareDir = join(gitRoot, "acme", "shop.git");
    const workDir = join(gitRoot, "work");
    mkdirSync(bareDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    runGit(bareDir, ["init", "--bare", "--initial-branch=main"]);
    runGit(bareDir, ["config", "http.receivepack", "true"]);
    runGit(bareDir, ["config", "uploadpack.allowFilter", "true"]);
    runGit(bareDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    runGit(workDir, ["init", "--initial-branch=main"]);
    writeFileSync(join(workDir, "README.md"), "# Shop\n", "utf8");
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "initial commit"]);
    runGit(workDir, ["remote", "add", "origin", bareDir]);
    runGit(workDir, ["push", "-u", "origin", "main"]);

    const token = "FAKE-PROMOTE-TOKEN-42";
    const expectedAuth = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const gitServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.headers.get("authorization") !== expectedAuth) {
          return new Response("Unauthorized", { status: 401 });
        }
        return serveGit(gitRoot, req);
      },
    });
    cleanups.push(() => gitServer.stop(true));

    const openedPrs: Array<{ title: string; head: string; base: string; body: string }> = [];
    const apiServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/repos/acme/shop" && req.method === "GET") {
          return Response.json({ owner: { login: "acme" }, name: "shop", default_branch: "main" });
        }
        if (url.pathname === "/repos/acme/shop/pulls" && req.method === "GET") {
          return Response.json([]);
        }
        if (url.pathname === "/repos/acme/shop/pulls" && req.method === "POST") {
          const body = (await req.json()) as {
            title: string;
            head: string;
            base: string;
            body: string;
          };
          openedPrs.push(body);
          return Response.json(
            {
              number: 77,
              html_url: "https://github.com/acme/shop/pull/77",
              state: "open",
              draft: false,
            },
            { status: 201 },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    cleanups.push(() => apiServer.stop(true));

    const secretProvider = new EnvSecretProvider({ env: { GITHUB_TOKEN: token } });
    const forge = new GitHubCodeForgeAdapter({
      secretProvider,
      apiBaseUrl: `http://127.0.0.1:${apiServer.port}`,
      webBaseUrl: `http://127.0.0.1:${gitServer.port}`,
    });
    const repoFactories = new RepoFactories({
      forges: { github: forge },
      agents: ["claude-code", "codex", "mock"],
      secrets: new RepoSecretStore(join(gitRoot, "repo-secrets")),
    });

    const { handler } = createServer({
      auth: {
        enabled: true,
        apiKeys: [{ key: "op-key-123", role: "operator", user: "op" }],
      },
      secrets: { GITHUB_TOKEN: token },
      repoFactories,
    });

    const wsRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer op-key-123",
        },
        body: JSON.stringify({
          name: "shop-coordinator",
          goal: "Ship storefront reliability improvements",
          instructions: "Keep PRs focused and verify tests.",
          repos: [{ codeForge: "github", owner: "acme", name: "shop", baseBranch: "main" }],
        }),
      }),
    );
    expect(wsRes.status).toBe(201);
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    const promoteRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/promote-factory-pr`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer op-key-123",
        },
        body: JSON.stringify({
          title: "Promote shop-coordinator to factory/",
        }),
      }),
    );
    const result = (await promoteRes.json()) as {
      ok: boolean;
      error?: string;
      problems?: string[];
      dryRun: boolean;
      mode: string;
      pr: { number: number; url: string };
      branch: string;
      changedFiles: string[];
    };
    expect(result).toMatchObject({ ok: true, dryRun: false, mode: "create" });
    expect(promoteRes.status).toBe(201);
    expect(result.pr.number).toBe(77);
    expect(result.pr.url).toBe("https://github.com/acme/shop/pull/77");
    expect(result.changedFiles).toEqual([
      "factory.yaml",
      "workers/builder/worker.md",
      "workers/foreman/worker.md",
      "workers/reviewer/worker.md",
    ]);
    expect(openedPrs).toHaveLength(1);
    expect(openedPrs[0]!.title).toBe("Promote shop-coordinator to factory/");

    // Verify pushed branch contains the factory files in the bare git repo.
    const tree = runGit(bareDir, ["ls-tree", "-r", "--name-only", result.branch, "factory/"]);
    expect(tree.split("\n")).toContain("factory/factory.yaml");
    expect(tree.split("\n")).toContain("factory/workers/foreman/worker.md");
  });
});
