import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { RunRecord, RunRepoSpec } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { serveGit } from "../../../test/git-http.ts";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  CustomCliHarnessAdapter,
  GitHubCodeForgeAdapter,
  RepoFactories,
  RepoSecretStore,
  type RunTaskOutcome,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const TOKEN = "FAKE-EDITOR-TOKEN-12345";
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
const OPERATOR_KEY = "sf_key_operator";
const ALICE_KEY = "sf_key_alice";
const BOB_KEY = "sf_key_bob";
const VIEWER_KEY = "sf_key_viewer";

const FACTORY_BASE = `schemaVersion: "0.2.0"
name: shop
repositories:
  - owner: acme
    name: shop
workerDefaults:
  harness: { type: claude-code, model: claude-sonnet-4-6 }
blueprint:
  worker: lead
  start: { to: plan }
  stages:
    plan:
      worker: lead
      prompt: Plan the storefront work cleanly.
      to: build
    build:
      worker: lead
      prompt: Build the storefront change and test it.
      to: end
`;
const LEAD_BASE = "---\nworkerRole: foreman\n---\nLead the storefront work.\n";

class ScriptedAgent extends CustomCliHarnessAdapter {
  readonly callsNoModel = true;
}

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

interface HttpGitFixture {
  root: string;
  bareDir: string;
  workDir: string;
  url: string;
  setPushDenied: (denied: boolean) => void;
  setPrStatus: (status: number, body?: string) => void;
  setRedirectTo: (targetOrigin: string | null) => void;
  createdPrs: Array<{ number: number; head: string; base: string; title: string; body: string }>;
  requests: Array<{ path: string; method: string; auth: string | null }>;
  commitOnMain: (files: Record<string, string | null>, message?: string) => string;
  headSha: () => string;
  listBranches: () => string[];
  readBranchFile: (branch: string, filePath: string) => string;
  stop: () => void;
}

function createHttpGitFixture(
  initialFiles: Record<string, string>,
  repoName = "shop",
): HttpGitFixture {
  const root = mkdtempSync(join(tmpdir(), "deepfactory-editor-git-"));
  const workDir = join(root, "work");
  const bareDir = join(root, "acme", `${repoName}.git`);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dirname(bareDir), { recursive: true });

  runGit(workDir, ["init", "--quiet", "--initial-branch=main"]);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(workDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  runGit(workDir, ["add", "--all"]);
  runGit(workDir, ["commit", "--quiet", "-m", "Initial commit"]);
  runGit(root, ["clone", "--quiet", "--bare", workDir, bareDir]);
  runGit(bareDir, ["config", "http.receivepack", "true"]);
  runGit(bareDir, ["config", "uploadpack.allowFilter", "true"]);
  runGit(bareDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  runGit(workDir, ["remote", "add", "origin", bareDir]);

  let pushDenied = false;
  let prStatus = 201;
  let prErrorBody = JSON.stringify({ message: "Resource not accessible by integration" });
  let redirectTo: string | null = null;
  let nextPrNumber = 1;
  const createdPrs: HttpGitFixture["createdPrs"] = [];
  const requests: HttpGitFixture["requests"] = [];

  let serverUrl = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      requests.push({
        path: url.pathname + url.search,
        method: req.method,
        auth: req.headers.get("authorization"),
      });

      if (redirectTo) {
        return new Response(null, {
          status: 302,
          headers: { location: `${redirectTo}${url.pathname}${url.search}` },
        });
      }

      // GitHub PR API routes
      if (url.pathname.startsWith("/api/v3/repos/")) {
        const auth = req.headers.get("authorization");
        if (auth !== `Bearer ${TOKEN}`) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        if (req.method === "GET" && url.pathname.endsWith("/pulls")) {
          return Response.json([]);
        }
        if (req.method === "POST" && url.pathname.endsWith("/pulls")) {
          if (prStatus !== 201) {
            return new Response(prErrorBody, { status: prStatus });
          }
          const body = (await req.json()) as {
            head: string;
            base: string;
            title: string;
            body: string;
          };
          const number = nextPrNumber++;
          createdPrs.push({ number, ...body });
          return Response.json(
            {
              number,
              html_url: `${serverUrl}/acme/${repoName}/pull/${number}`,
              draft: false,
            },
            { status: 201 },
          );
        }
        if (req.method === "GET") {
          return Response.json({ name: repoName, owner: { login: "acme" } });
        }
        return Response.json({ message: "Not found" }, { status: 404 });
      }

      // Git HTTP routes
      const isReceivePack =
        url.pathname.endsWith("/git-receive-pack") ||
        url.searchParams.get("service") === "git-receive-pack";
      if (isReceivePack && pushDenied) {
        return new Response("Permission to acme/shop.git denied to token.", { status: 403 });
      }
      return serveGit(root, req);
    },
  });

  serverUrl = `http://127.0.0.1:${server.port}`;

  return {
    root,
    bareDir,
    workDir,
    url: serverUrl,
    setPushDenied: (denied) => {
      pushDenied = denied;
    },
    setPrStatus: (status, body) => {
      prStatus = status;
      if (body !== undefined) prErrorBody = body;
    },
    setRedirectTo: (target) => {
      redirectTo = target;
    },
    createdPrs,
    requests,
    commitOnMain: (files, message = "Advance main") => {
      for (const [rel, content] of Object.entries(files)) {
        const abs = join(workDir, rel);
        if (content === null) {
          rmSync(abs, { force: true });
        } else {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content, "utf8");
        }
      }
      runGit(workDir, ["add", "--all"]);
      runGit(workDir, ["commit", "--quiet", "-m", message]);
      runGit(workDir, ["push", "--quiet", "origin", "main"]);
      return runGit(bareDir, ["rev-parse", "refs/heads/main"]);
    },
    headSha: () => runGit(bareDir, ["rev-parse", "refs/heads/main"]),
    listBranches: () =>
      runGit(bareDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])
        .split("\n")
        .filter(Boolean),
    readBranchFile: (branch, filePath) => {
      const res = Bun.spawnSync(["git", "show", `refs/heads/${branch}:${filePath}`], {
        cwd: bareDir,
        stderr: "pipe",
      });
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
      return res.stdout.toString();
    },
    stop: () => {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTestServer(gitFixture: HttpGitFixture, tokenEnv: Record<string, string> = { GITHUB_TOKEN: TOKEN }) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-editor-server-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const factory = { ...compiled.factory, rootDir: SAMPLE_FACTORY };

  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  seedTestAccounts(store, [
    { name: "omar", role: "member", key: OPERATOR_KEY },
    { name: "alice", role: "member", key: ALICE_KEY },
    { name: "bob", role: "member", key: BOB_KEY },
    { name: "vera", role: "viewer", key: VIEWER_KEY },
  ]);

  const github = new GitHubCodeForgeAdapter({
    webBaseUrl: gitFixture.url,
    apiBaseUrl: `${gitFixture.url}/api/v3`,
    secretProvider: new EnvSecretProvider({ env: tokenEnv }),
  });
  const forges = { github };
  const secrets = new RepoSecretStore(join(dir, "repo-secrets"));
  const repoFactories = new RepoFactories({
    forges,
    agents: ["claude-code"],
    secrets,
  });

  const engineOptions = {
    factory,
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: tokenEnv }),
    codeForges: forges,
    repoFactories,
    harnesses: {
      "claude-code": new ScriptedAgent({
        type: "claude-code",
        binary: "sh",
        argsTemplate: ["-c", "true"],
        outputFormat: "plain",
      }),
    },
    forceHarnessType: "claude-code",
  };
  const engine = new CloudAgentRunEngine(engineOptions);
  const orchestrator = new BlueprintOrchestrator({ ...engineOptions, runEngine: engine });
  const handler = createControlPlaneHandler({
    factory,
    stateStore: store,
    orchestrator,
    runEngine: engine,
    repoFactories,
    codeForges: forges,
    auth: { enabled: true },
    runtimeInfo: { state: "", artifacts: "", secrets: "", sandbox: "", harnesses: [] },
  });

  const request = async (
    path: string,
    options: { method?: string; body?: unknown; key?: string } = {},
  ) => {
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
        headers: {
          authorization: `Bearer ${options.key ?? OPERATOR_KEY}`,
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const repoSpec: RunRepoSpec = { codeForge: "github", owner: "acme", name: "shop" };
  let sharedWorkspacePromise: Promise<string> | null = null;
  const sharedWorkspaceId = () =>
    (sharedWorkspacePromise ??= (async () => {
      const created = await request("/api/v1/workspaces", {
        body: { name: "Repo Factory Editors" },
      });
      if (created.status !== 201) {
        throw new Error(`Could not create shared workspace: ${JSON.stringify(created.body)}`);
      }
      const workspaceId = String((created.body.workspace as { id: string }).id);
      for (const [email, role] of [
        ["alice@example.com", "editor"],
        ["bob@example.com", "editor"],
      ] as const) {
        const added = await request(`/api/v1/workspaces/${workspaceId}/members`, {
          body: { email, role },
        });
        if (added.status !== 201) {
          throw new Error(`Could not add ${email} to shared workspace: ${JSON.stringify(added.body)}`);
        }
      }
      return workspaceId;
    })());

  return {
    store,
    request,
    startRepoTask: async (): Promise<RunTaskOutcome> => {
      const workspaceId = await sharedWorkspaceId();
      const reply = await request("/api/tasks", {
        body: { prompt: "Test storefront run", repo: repoSpec, workspaceId },
      });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      return reply.body as unknown as RunTaskOutcome;
    },
    startRepoRun: async (): Promise<RunRecord> => {
      const workspaceId = await sharedWorkspaceId();
      const reply = await request("/api/v1/runs?sync=true", {
        body: { prompt: "Test standalone repo run", repo: repoSpec, workspaceId },
      });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      return reply.body.run as RunRecord;
    },
    startServerRun: async (): Promise<RunRecord> => {
      const reply = await request("/api/v1/runs?sync=true", {
        body: { prompt: "Test server factory run", factory: "server" },
      });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      return reply.body.run as RunRecord;
    },
  };
}

describe("editing repo factory files inside a run", () => {
  test("validates edits, opens a PR against main, and leaves the active run's pinned snapshot untouched", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const pinnedSha = git.headSha();

    const { task } = await server.startRepoTask();
    const beforeFactory = await server.request(`/api/tasks/${task.id}/factory`);
    expect(beforeFactory.status).toBe(200);
    expect(beforeFactory.body.sourceKind).toBe("repo");
    expect(beforeFactory.body.edit).toMatchObject({ canEdit: true, editRevision: "0", openPrs: [] });

    const editedYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Plan the storefront work cleanly and verify 360px phone layout.",
    );
    const editedLead = `${LEAD_BASE}\nAlways check mobile breakpoints.\n`;

    // 1. Validate edited files
    const validation = await server.request(`/api/tasks/${task.id}/factory/validate`, {
      body: {
        edits: {
          "factory.yaml": editedYaml,
          "workers/lead/worker.md": editedLead,
        },
      },
    });
    expect(validation.status).toBe(200);
    expect(validation.body).toEqual({ ok: true, problems: [], notices: [] });

    // 2. Open PR
    const opened = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      key: ALICE_KEY,
      body: {
        baseCommit: pinnedSha,
        expectedEditRevision: "0",
        edits: {
          "factory.yaml": editedYaml,
          "workers/lead/worker.md": editedLead,
        },
      },
    });
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({
      ok: true,
      baseBranch: "main",
      baseCommit: pinnedSha,
      pinnedCommit: pinnedSha,
      changedFiles: ["factory.yaml", "workers/lead/worker.md"],
      pr: { number: 1, state: "open" },
    });

    const branch = opened.body.branch as string;
    expect(branch).toMatch(/^deepfactory\/factory-edit-/);
    expect(git.readBranchFile(branch, "factory/factory.yaml")).toBe(editedYaml);
    expect(git.readBranchFile(branch, "factory/workers/lead/worker.md")).toBe(editedLead);
    // Untouched repo files stay intact on the PR branch
    expect(git.readBranchFile(branch, "README.md")).toBe("# Storefront\n");
    // `main` itself was not touched
    expect(git.readBranchFile("main", "factory/factory.yaml")).toBe(FACTORY_BASE);

    // 3. The open task's pinned snapshot MUST be completely unchanged
    const afterFactory = await server.request(`/api/tasks/${task.id}/factory`);
    expect(afterFactory.body.snapshotId).toBe(beforeFactory.body.snapshotId);
    expect(afterFactory.body.gitSha).toBe(pinnedSha);
    const pinnedFiles = afterFactory.body.files as Array<{ path: string; content: string }>;
    expect(pinnedFiles.find((f) => f.path === "factory.yaml")?.content).toBe(FACTORY_BASE);
    expect(pinnedFiles.find((f) => f.path === "workers/lead/worker.md")?.content).toBe(LEAD_BASE);
  });

  test("rejects invalid YAML, repo-factory limit violations, and unsafe paths without pushing", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const run = await server.startRepoRun();

    // Invalid YAML syntax
    const badYamlRes = await server.request(`/api/v1/runs/${run.id}/factory/validate`, {
      body: { edits: { "factory.yaml": "schemaVersion: [\n" } },
    });
    expect(badYamlRes.status).toBe(200);
    expect(badYamlRes.body.ok).toBe(false);
    expect((badYamlRes.body.problems as string[]).length).toBeGreaterThan(0);

    // Disallowed network host & undeclared secret (repo-factory limits)
    const hostileYaml = `${FACTORY_BASE}secrets:\n  - SERVER_MASTER_KEY\nnetworkPolicy:\n  allowedHosts:\n    - evil.example.com\n`;
    const limitVal = await server.request(`/api/v1/runs/${run.id}/factory/validate`, {
      body: { edits: { "factory.yaml": hostileYaml } },
    });
    expect(limitVal.status).toBe(200);
    expect(limitVal.body.ok).toBe(false);
    const problems = (limitVal.body.problems as string[]).join("\n");
    expect(problems).toContain("SERVER_MASTER_KEY");
    expect(problems).toContain("evil.example.com");

    const limitPr = await server.request(`/api/v1/runs/${run.id}/factory/pr`, {
      body: { edits: { "factory.yaml": hostileYaml } },
    });
    expect(limitPr.status).toBe(400);
    expect(limitPr.body.code).toBe("validation_failed");

    // Path traversal & built-in prototype names
    const traversalPr = await server.request(`/api/v1/runs/${run.id}/factory/pr`, {
      body: { edits: { "../README.md": "pwned" } },
    });
    expect(traversalPr.status).toBe(400);
    expect(traversalPr.body.code).toBe("invalid_path");

    const protoPr = await server.request(`/api/v1/runs/${run.id}/factory/pr`, {
      body: { edits: { "workers/__proto__/worker.md": LEAD_BASE } },
    });
    expect(protoPr.status).toBe(400);
    expect(protoPr.body.code).toBe("invalid_path");

    // No changes
    const noChangePr = await server.request(`/api/v1/runs/${run.id}/factory/pr`, {
      body: { edits: { "factory.yaml": FACTORY_BASE } },
    });
    expect(noChangePr.status).toBe(400);
    expect(noChangePr.body.code).toBe("no_changes");

    // Nothing was pushed and no PRs were opened
    expect(git.listBranches()).toEqual(["main"]);
    expect(git.createdPrs).toHaveLength(0);
  });

  test("handles two people editing concurrently without clobbering, and supports explicitly opening a separate PR", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const pinnedSha = git.headSha();
    const { task } = await server.startRepoTask();

    const aliceYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Alice's improved planning prompt.",
    );
    const bobYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Bob's alternative planning prompt.",
    );

    // Alice and Bob click "Open a PR" at the exact same time from the same revision
    const [resA, resB] = await Promise.all([
      server.request(`/api/tasks/${task.id}/factory/pr`, {
        key: ALICE_KEY,
        body: {
          baseCommit: pinnedSha,
          expectedEditRevision: "0",
          edits: { "factory.yaml": aliceYaml },
        },
      }),
      server.request(`/api/tasks/${task.id}/factory/pr`, {
        key: BOB_KEY,
        body: {
          baseCommit: pinnedSha,
          expectedEditRevision: "0",
          edits: { "factory.yaml": bobYaml },
        },
      }),
    ]);

    const sorted = [resA, resB].sort((a, b) => a.status - b.status);
    const winner = sorted[0]!;
    const loser = sorted[1]!;

    expect(winner.status).toBe(201);
    expect(loser.status).toBe(409);
    expect(loser.body.code).toBe("concurrent_edit");
    expect(loser.body.existingPr).toMatchObject({
      number: 1,
      branch: winner.body.branch,
      changedFiles: ["factory.yaml"],
    });
    expect(git.createdPrs).toHaveLength(1);

    // The second person chooses to open a separate PR anyway -> gets its own unique branch
    const winnerIsAlice = resA.status === 201;
    const secondRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      key: winnerIsAlice ? BOB_KEY : ALICE_KEY,
      body: {
        baseCommit: pinnedSha,
        edits: { "factory.yaml": winnerIsAlice ? bobYaml : aliceYaml },
        allowConcurrentPr: true,
      },
    });
    expect(secondRes.status).toBe(201);
    expect(secondRes.body.branch).not.toBe(winner.body.branch);
    expect(git.createdPrs).toHaveLength(2);
    // Both branches preserve their own content untouched
    expect(git.readBranchFile(winner.body.branch as string, "factory/factory.yaml")).toBe(
      winnerIsAlice ? aliceYaml : bobYaml,
    );
    expect(git.readBranchFile(secondRes.body.branch as string, "factory/factory.yaml")).toBe(
      winnerIsAlice ? bobYaml : aliceYaml,
    );
  });

  test("handles main advancing cleanly (non-factory commit and non-overlapping factory edit)", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const pinnedSha = git.headSha();
    const { task } = await server.startRepoTask();

    // Someone advances `main` with BOTH an app change and a non-overlapping edit to `build` stage
    const mainUpdatedYaml = FACTORY_BASE.replace(
      "Build the storefront change and test it.",
      "Build the storefront change, run unit tests, and capture logs.",
    );
    const newMainSha = git.commitOnMain({
      "README.md": "# Storefront v2\n",
      "factory/factory.yaml": mainUpdatedYaml,
    });
    expect(newMainSha).not.toBe(pinnedSha);

    // User edits the `plan` stage starting from the old pinned commit `pinnedSha`
    const userEditedYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Plan the storefront work cleanly with explicit edge cases.",
    );

    const res = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: {
        baseCommit: pinnedSha,
        edits: { "factory.yaml": userEditedYaml },
      },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      ok: true,
      baseBranch: "main",
      baseCommit: newMainSha,
      pinnedCommit: pinnedSha,
      rebasedFrom: pinnedSha,
      mergedFiles: ["factory.yaml"],
    });

    const branch = res.body.branch as string;
    const pushedYaml = git.readBranchFile(branch, "factory/factory.yaml");
    // Contains BOTH main's newer change AND the user's edit!
    expect(pushedYaml).toContain("Plan the storefront work cleanly with explicit edge cases.");
    expect(pushedYaml).toContain("Build the storefront change, run unit tests, and capture logs.");
    expect(git.readBranchFile(branch, "README.md")).toBe("# Storefront v2\n");
  });

  test("detects conflicting edits when main changed the same lines and lets user reload latest from main", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const pinnedSha = git.headSha();
    const { task } = await server.startRepoTask();

    // `main` changes the EXACT same line in factory.yaml
    const mainYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Main branch changed the planning instructions.",
    );
    const newMainSha = git.commitOnMain({ "factory/factory.yaml": mainYaml });

    // User edits the same line from `pinnedSha`
    const userYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "User's conflicting planning instructions.",
    );

    const conflictRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: {
        baseCommit: pinnedSha,
        edits: { "factory.yaml": userYaml },
      },
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe("merge_conflict");
    expect(conflictRes.body.latestCommit).toBe(newMainSha);
    expect(conflictRes.body.conflictingFiles).toEqual([
      {
        path: "factory.yaml",
        reason: "content_conflict",
        baseContent: FACTORY_BASE,
        currentContent: mainYaml,
        yoursContent: userYaml,
      },
    ]);
    const latestFiles = conflictRes.body.latestFiles as Array<{ path: string; content: string }>;
    expect(latestFiles.find((f) => f.path === "factory.yaml")?.content).toBe(mainYaml);
    expect(git.createdPrs).toHaveLength(0);

    // User reloads latest from `main` (newMainSha + latestFiles) and re-applies their edit cleanly
    const resolvedYaml = mainYaml.replace(
      "Main branch changed the planning instructions.",
      "Combined planning instructions from main and user.",
    );
    const retryRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: {
        baseCommit: newMainSha,
        baseFiles: latestFiles,
        edits: { "factory.yaml": resolvedYaml },
      },
    });
    expect(retryRes.status).toBe(201);
    expect(retryRes.body.baseCommit).toBe(newMainSha);
    expect(retryRes.body.pinnedCommit).toBe(pinnedSha);
    expect(git.readBranchFile(retryRes.body.branch as string, "factory/factory.yaml")).toBe(
      resolvedYaml,
    );

    // Active run's pinned snapshot STILL holds the original commit and original YAML
    const pinnedAfter = await server.request(`/api/tasks/${task.id}/factory`);
    expect(pinnedAfter.body.gitSha).toBe(pinnedSha);
    expect(
      (pinnedAfter.body.files as Array<{ path: string; content: string }>).find(
        (f) => f.path === "factory.yaml",
      )?.content,
    ).toBe(FACTORY_BASE);
  });

  test("rejects with merge_validation_failed when main + user edits combine into an invalid factory", async () => {
    const builderWorker = "---\nworkerRole: implement\n---\nBuild changes.\n";
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
      "factory/workers/builder/worker.md": builderWorker,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const pinnedSha = git.headSha();
    const { task } = await server.startRepoTask();

    // `main` deletes workers/builder/worker.md (still valid on main because no stage references builder)
    const newMainSha = git.commitOnMain({
      "factory/workers/builder/worker.md": null,
    });

    // User's edit references `builder` in `build` stage (valid against pinnedSha, invalid against newMainSha!)
    const userYaml = FACTORY_BASE.replace(
      "    build:\n      worker: lead",
      "    build:\n      worker: builder",
    );

    const res = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: {
        baseCommit: pinnedSha,
        edits: { "factory.yaml": userYaml },
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("merge_validation_failed");
    expect(res.body.latestCommit).toBe(newMainSha);
    expect((res.body.problems as string[]).length).toBeGreaterThan(0);
    expect(Array.isArray(res.body.latestFiles)).toBe(true);
    expect(git.createdPrs).toHaveLength(0);
    expect(git.listBranches()).toEqual(["main"]);
  });

  test("returns clear actionable errors when token cannot push or cannot create PRs, and never leaks token", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);
    const { task } = await server.startRepoTask();
    const editedYaml = FACTORY_BASE.replace(
      "Plan the storefront work cleanly.",
      "Updated prompt.",
    );

    // 1. Token lacks push permission (403 on git-receive-pack)
    git.setPushDenied(true);
    const pushDeniedRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: { edits: { "factory.yaml": editedYaml } },
    });
    expect(pushDeniedRes.status).toBe(403);
    expect(pushDeniedRes.body.code).toBe("permission_denied");
    expect(String(pushDeniedRes.body.error)).toContain("push permission");
    expect(String(pushDeniedRes.body.error)).toContain("Contents: Read and write");
    expect(JSON.stringify(pushDeniedRes.body)).not.toContain(TOKEN);
    expect(git.listBranches()).toEqual(["main"]);

    // 2. Push succeeds, but token lacks Pull requests: write permission (403 on PR API)
    git.setPushDenied(false);
    git.setPrStatus(403);
    const prDeniedRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: { edits: { "factory.yaml": editedYaml } },
    });
    expect(prDeniedRes.status).toBe(403);
    expect(prDeniedRes.body.code).toBe("pr_permission_denied");
    expect(typeof prDeniedRes.body.branch).toBe("string");
    expect(String(prDeniedRes.body.error)).toContain("Pull requests: Read and write");
    expect(String(prDeniedRes.body.error)).toContain(String(prDeniedRes.body.branch));
    expect(JSON.stringify(prDeniedRes.body)).not.toContain(TOKEN);

    // 3. Cross-host redirect never receives the forge's token
    const strangerRequests: Array<{ auth: string | null }> = [];
    const stranger = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        strangerRequests.push({ auth: req.headers.get("authorization") });
        return new Response("no", { status: 404 });
      },
    });
    cleanups.push(() => stranger.stop(true));
    git.setRedirectTo(`http://localhost:${stranger.port}`);
    const redirectRes = await server.request(`/api/tasks/${task.id}/factory/pr`, {
      body: { edits: { "factory.yaml": editedYaml } },
    });
    expect(redirectRes.status).toBeGreaterThanOrEqual(400);
    expect(strangerRequests.some((r) => r.auth !== null && (r.auth.includes(TOKEN) || r.auth.includes(BASIC)))).toBe(false);
  });

  test("keeps server-factory runs and viewer accounts read-only", async () => {
    const git = createHttpGitFixture({
      "README.md": "# Storefront\n",
      "factory/factory.yaml": FACTORY_BASE,
      "factory/workers/lead/worker.md": LEAD_BASE,
    });
    cleanups.push(() => git.stop());
    const server = createTestServer(git);

    // Server-factory run
    const serverRun = await server.startServerRun();
    const serverFactoryRes = await server.request(`/api/v1/runs/${serverRun.id}/factory`);
    expect(serverFactoryRes.status).toBe(200);
    expect(serverFactoryRes.body.sourceKind).toBe("server");
    expect(serverFactoryRes.body.edit).toMatchObject({
      canEdit: false,
      reason: "This run uses the server's factory.",
    });

    const serverVal = await server.request(`/api/v1/runs/${serverRun.id}/factory/validate`, {
      body: { edits: { "factory.yaml": FACTORY_BASE } },
    });
    expect(serverVal.status).toBe(400);
    expect(serverVal.body.code).toBe("not_repo_factory");

    const serverPr = await server.request(`/api/v1/runs/${serverRun.id}/factory/pr`, {
      body: { edits: { "factory.yaml": FACTORY_BASE } },
    });
    expect(serverPr.status).toBe(400);
    expect(serverPr.body.code).toBe("not_repo_factory");

    // Viewer role on a repo-factory run: explicit workspace membership grants read, not write.
    const repoRun = await server.startRepoRun();
    const sharedWs = await server.request("/api/v1/workspaces", {
      body: { name: "Viewer Repo Workspace" },
    });
    expect(sharedWs.status).toBe(201);
    const sharedWsId = String((sharedWs.body.workspace as { id: string }).id);
    const addViewer = await server.request(`/api/v1/workspaces/${sharedWsId}/members`, {
      body: { email: "vera@example.com", role: "viewer" },
    });
    expect(addViewer.status).toBe(201);
    const attach = await server.request(`/api/v1/workspaces/${sharedWsId}/attach`, {
      body: { runId: repoRun.id },
    });
    expect(attach.status).toBe(200);
    const viewerFactoryRes = await server.request(`/api/v1/runs/${repoRun.id}/factory`, {
      key: VIEWER_KEY,
    });
    expect(viewerFactoryRes.status).toBe(200);
    expect(viewerFactoryRes.body.edit).toMatchObject({
      canEdit: false,
      reason: "Your account has read-only access.",
    });

    const viewerVal = await server.request(`/api/v1/runs/${repoRun.id}/factory/validate`, {
      key: VIEWER_KEY,
      body: { edits: { "factory.yaml": FACTORY_BASE } },
    });
    expect(viewerVal.status).toBe(403);

    const viewerPr = await server.request(`/api/v1/runs/${repoRun.id}/factory/pr`, {
      key: VIEWER_KEY,
      body: { edits: { "factory.yaml": FACTORY_BASE } },
    });
    expect(viewerPr.status).toBe(403);
  });
});
