import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider, RepoMirrorCache } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  BunPgNotifyTransport,
  LocalFsArtifactStore,
  SqliteStateStore,
  type PgNotifyClientLike,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import type { ExecStreamChunk, SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import {
  AzureDevOpsCodeForgeAdapter,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  GitLabCodeForgeAdapter,
  hydrateWorkspaceRepo,
  PgEventBusBridge,
  type LiveStreamMessage,
  type PgNotifyTransport,
  type RepoCacheAdapter,
} from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr).trim()}`,
    );
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function createSeededBareGitRepo(): { bareRepoPath: string } {
  const root = createTempDir("deepfactory-mirror-origin-");
  const bareRepoPath = join(root, "origin.git");
  const seedDir = join(root, "seed");
  mkdirSync(bareRepoPath, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  runGit(bareRepoPath, ["init", "--bare", "--initial-branch=main"]);
  runGit(seedDir, ["init", "--initial-branch=main"]);
  runGit(seedDir, ["config", "user.name", "DeepFactory Fixture"]);
  runGit(seedDir, ["config", "user.email", "fixture@deepfactory.dev"]);
  writeFileSync(join(seedDir, "README.md"), "# Mirror Test Repo\n", "utf8");
  runGit(seedDir, ["add", "README.md"]);
  runGit(seedDir, ["commit", "-m", "Initial commit"]);
  runGit(seedDir, ["remote", "add", "origin", bareRepoPath]);
  runGit(seedDir, ["push", "-u", "origin", "main"]);

  return { bareRepoPath };
}

/**
 * In-memory PostgreSQL LISTEN/NOTIFY broker simulating broadcast delivery to ALL subscribed
 * replicas (including echoing back to the sender, just like PostgreSQL NOTIFY).
 */
class InMemoryPgNotifyBroker {
  private readonly channels = new Map<string, Set<(payload: string) => void>>();
  readonly published: Array<{ channel: string; payload: string }> = [];

  createTransport(): PgNotifyTransport {
    return {
      publish: async (channel, payload) => {
        this.published.push({ channel, payload });
        const listeners = this.channels.get(channel);
        if (!listeners) return;
        for (const listener of [...listeners]) {
          listener(payload);
        }
      },
      subscribe: async (channel, onMessage) => {
        let listeners = this.channels.get(channel);
        if (!listeners) {
          listeners = new Set();
          this.channels.set(channel, listeners);
        }
        listeners.add(onMessage);
        return () => {
          listeners?.delete(onMessage);
        };
      },
    };
  }
}

describe("PgEventBusBridge & BunPgNotifyTransport", () => {
  test("fans out events across replicas, suppresses self-echoes, and delivers remote cancel_run signals", async () => {
    const broker = new InMemoryPgNotifyBroker();
    const busA = new ControlPlaneEventBus();
    const busB = new ControlPlaneEventBus();

    const receivedA: LiveStreamMessage[] = [];
    const receivedB: LiveStreamMessage[] = [];
    busA.subscribe((msg) => receivedA.push(msg));
    busB.subscribe((msg) => receivedB.push(msg));

    const cancelledOnA: string[] = [];
    const cancelledOnB: string[] = [];

    const bridgeA = new PgEventBusBridge({
      eventBus: busA,
      transport: broker.createTransport(),
      replicaId: "replica-a",
      channel: "sf_events",
      runEngine: {
        cancelRun: async (runId) => {
          cancelledOnA.push(runId);
        },
      },
    });
    const bridgeB = new PgEventBusBridge({
      eventBus: busB,
      transport: broker.createTransport(),
      replicaId: "replica-b",
      channel: "sf_events",
      runEngine: {
        cancelRun: async (runId) => {
          cancelledOnB.push(runId);
        },
      },
    });

    await bridgeA.start();
    await bridgeB.start();

    try {
      // Publish all supported SSE event types on Replica A
      busA.publish({ type: "event", runId: "run-1", seq: 1, payload: { kind: "assistant_text", text: "hi" } });
      busA.publish({ type: "run_updated", runId: "run-1", payload: { id: "run-1", status: "running" } });
      busA.publish({ type: "message_updated", runId: "run-1", payload: { id: "msg-1", status: "running" } });
      busA.publish({ type: "task_updated", blueprintRunId: "task-1", payload: { id: "task-1", status: "running" } });
      busA.publish({ type: "gate_opened", blueprintRunId: "task-1", payload: { id: "gate-1" } });
      busA.publish({ type: "scores_updated", blueprintRunId: "task-1", payload: [{ id: "score-1", passed: true }] });
      // Local handshake messages must not be bridged across replicas
      busA.publish({ type: "connected", payload: { factoryName: "demo" } });

      await bridgeA.flush();
      await bridgeB.flush();

      // Replica A sees its 7 local publishes exactly once (no self-echo duplicates!)
      expect(receivedA.map((m) => m.type)).toEqual([
        "event",
        "run_updated",
        "message_updated",
        "task_updated",
        "gate_opened",
        "scores_updated",
        "connected",
      ]);

      // Replica B receives all 6 bridged remote events, and never re-publishes them back
      expect(receivedB.map((m) => m.type)).toEqual([
        "event",
        "run_updated",
        "message_updated",
        "task_updated",
        "gate_opened",
        "scores_updated",
      ]);
      expect(receivedB[0]?.runId).toBe("run-1");
      expect(receivedB[0]?.seq).toBe(1);
      expect(broker.published).toHaveLength(6);

      // Broadcast cancel_run from Replica A -> triggers runEngine.cancelRun on Replica B only
      await bridgeA.publishCancelRun("run-active-42");
      await bridgeA.flush();
      await bridgeB.flush();

      expect(cancelledOnA).toEqual([]);
      expect(cancelledOnB).toEqual(["run-active-42"]);
    } finally {
      await bridgeA.stop();
      await bridgeB.stop();
    }
  });

  test("BunPgNotifyTransport uses pg_notify + native LISTEN when supported and falls back to polling otherwise", async () => {
    // 1. Native Bun.SQL-like client with listen() + unsafe()
    const notifyCalls: Array<{ sql: string; params?: unknown[] }> = [];
    const channelHandlers = new Map<string, (payload: string) => void>();
    let unlistened = false;

    const nativeClient: PgNotifyClientLike = {
      async unsafe(text, params) {
        notifyCalls.push({ sql: text, params });
        if (text.includes("pg_notify") && params && params.length === 2) {
          channelHandlers.get(String(params[0]))?.(String(params[1]));
        }
        return [];
      },
      async listen(channel, onnotify) {
        channelHandlers.set(channel, onnotify);
        return {
          async unlisten() {
            unlistened = true;
            channelHandlers.delete(channel);
          },
        };
      },
    };

    const nativeTransport = new BunPgNotifyTransport({ client: nativeClient });
    const receivedNative: string[] = [];
    const unsubNative = await nativeTransport.subscribe("specfoundry_events", (p) => {
      receivedNative.push(p);
    });
    await nativeTransport.publish("specfoundry_events", '{"ok":true}');
    expect(notifyCalls[0]?.sql).toContain("pg_notify");
    expect(receivedNative).toEqual(['{"ok":true}']);
    await unsubNative();
    expect(unlistened).toBe(true);

    // 2. Fallback polling when driver exposes query() only (no listen / on)
    let pollReturned = false;
    const queryOnlyClient: PgNotifyClientLike = {
      async query(text) {
        if (text.includes("FROM events") && !pollReturned) {
          pollReturned = true;
          return {
            rows: [
              {
                id: "ev-poll-1",
                run_id: "run-poll-1",
                seq: 3,
                payload: JSON.stringify({ kind: "assistant_text", text: "polled" }),
                ts: new Date().toISOString(),
              },
            ] as never[],
          };
        }
        return { rows: [] };
      },
    };

    const pollingTransport = new BunPgNotifyTransport({
      client: queryOnlyClient,
      pollIntervalMs: 50,
    });
    const polledPayloads: string[] = [];
    const unsubPoll = await pollingTransport.subscribe("specfoundry_events", (p) => {
      polledPayloads.push(p);
    });

    await Bun.sleep(120);
    await unsubPoll();
    await pollingTransport.close();

    expect(polledPayloads.length).toBe(1);
    const decoded = JSON.parse(polledPayloads[0]!) as {
      originReplicaId: string;
      kind: string;
      message: { type: string; runId: string; seq: number };
    };
    expect(decoded.originReplicaId).toBe("pg-poll-fallback");
    expect(decoded.kind).toBe("stream");
    expect(decoded.message.runId).toBe("run-poll-1");
    expect(decoded.message.seq).toBe(3);
  });
});

describe("GitLabCodeForgeAdapter", () => {
  const scope = { factoryName: "demo", workerName: "implementer", purpose: "worker" as const };

  test("builds clone URLs, resolves Basic oauth2 auth headers, and creates/updates MRs with Draft prefix", async () => {
    const secretProvider = new EnvSecretProvider({ env: { GITLAB_TOKEN: "glpat-secret-123" } });
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
    let existingMrs: Array<{ iid: number; web_url: string; state: string; draft: boolean; title: string }> = [];

    const adapter = new GitLabCodeForgeAdapter({
      secretProvider,
      baseUrl: "https://gitlab.corp.example/",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, headers, body });

        if (method === "GET" && url.includes("/merge_requests?")) {
          return new Response(JSON.stringify(existingMrs), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/merge_requests")) {
          const b = body as { title: string };
          const created = {
            iid: 19,
            web_url: "https://gitlab.corp.example/acme/platform/service/-/merge_requests/19",
            state: "opened",
            draft: b.title.startsWith("Draft: "),
            title: b.title,
          };
          existingMrs = [created];
          return new Response(JSON.stringify(created), { status: 201 });
        }
        if (method === "PUT" && url.endsWith("/merge_requests/19")) {
          const b = body as { title: string };
          const updated = {
            iid: 19,
            web_url: "https://gitlab.corp.example/acme/platform/service/-/merge_requests/19",
            state: "opened",
            draft: b.title.startsWith("Draft: "),
            title: b.title,
          };
          existingMrs = [updated];
          return new Response(JSON.stringify(updated), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(adapter.forge).toBe("gitlab");
    expect(adapter.getCloneUrl("acme/platform", "service")).toBe(
      "https://gitlab.corp.example/acme/platform/service.git",
    );

    const authHeaders = await adapter.resolveGitAuthHeaders(scope);
    const expectedBasic = Buffer.from("oauth2:glpat-secret-123", "utf8").toString("base64");
    expect(authHeaders).toEqual({ Authorization: `Basic ${expectedBasic}` });

    // 1. Create draft MR -> prefixes title with "Draft: "
    const created = await adapter.createOrUpdatePullRequest(
      {
        owner: "acme/platform",
        repo: "service",
        headBranch: "deepfactory/run-1",
        baseBranch: "main",
        title: "Add billing webhook",
        body: "Automated MR body",
        draft: true,
      },
      scope,
    );
    expect(created).toEqual({
      number: 19,
      url: "https://gitlab.corp.example/acme/platform/service/-/merge_requests/19",
      state: "draft",
    });

    const postCall = calls.find((c) => c.method === "POST")!;
    expect(postCall.url).toBe(
      "https://gitlab.corp.example/api/v4/projects/acme%2Fplatform%2Fservice/merge_requests",
    );
    expect(postCall.headers["PRIVATE-TOKEN"]).toBe("glpat-secret-123");
    expect(postCall.body).toEqual({
      source_branch: "deepfactory/run-1",
      target_branch: "main",
      title: "Draft: Add billing webhook",
      description: "Automated MR body",
    });

    // 2. Update existing MR (non-draft) -> issues PUT to /merge_requests/19
    const updated = await adapter.createOrUpdatePullRequest(
      {
        owner: "acme/platform",
        repo: "service",
        headBranch: "deepfactory/run-1",
        baseBranch: "main",
        title: "Add billing webhook",
        body: "Ready for review",
        draft: false,
      },
      scope,
    );
    expect(updated).toEqual({
      number: 19,
      url: "https://gitlab.corp.example/acme/platform/service/-/merge_requests/19",
      state: "open",
    });

    const putCall = calls.find((c) => c.method === "PUT")!;
    expect(putCall.url).toBe(
      "https://gitlab.corp.example/api/v4/projects/acme%2Fplatform%2Fservice/merge_requests/19",
    );
    expect(putCall.body).toEqual({
      title: "Add billing webhook",
      description: "Ready for review",
      target_branch: "main",
    });
  });
});

describe("AzureDevOpsCodeForgeAdapter", () => {
  const scope = { factoryName: "demo", workerName: "implementer", purpose: "worker" as const };

  test("formats org/project URLs, PAT Basic auth headers, refs/heads/ branches, and creates/updates PRs with isDraft", async () => {
    const secretProvider = new EnvSecretProvider({ env: { AZURE_DEVOPS_PAT: "ado-pat-999" } });
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
    let activePrs: Array<{ pullRequestId: number; status: string; isDraft: boolean; _links: { web: { href: string } } }> = [];

    const adapter = new AzureDevOpsCodeForgeAdapter({
      secretProvider,
      project: "DefaultProj",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, headers, body });

        if (method === "GET" && url.includes("searchCriteria.sourceRefName=")) {
          return new Response(JSON.stringify({ value: activePrs }), { status: 200 });
        }
        if (method === "POST" && url.includes("/pullrequests?api-version=7.1")) {
          const b = body as { isDraft: boolean };
          const created = {
            pullRequestId: 77,
            status: "active",
            isDraft: b.isDraft,
            _links: {
              web: { href: "https://dev.azure.com/contoso/payments/_git/ledger/pullrequest/77" },
            },
          };
          activePrs = [created];
          return new Response(JSON.stringify(created), { status: 201 });
        }
        if (method === "PATCH" && url.includes("/pullrequests/77?api-version=7.1")) {
          const b = body as { isDraft: boolean };
          const patched = {
            pullRequestId: 77,
            status: "active",
            isDraft: b.isDraft,
            _links: {
              web: { href: "https://dev.azure.com/contoso/payments/_git/ledger/pullrequest/77" },
            },
          };
          activePrs = [patched];
          return new Response(JSON.stringify(patched), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(adapter.forge).toBe("azure-devops");
    expect(adapter.getCloneUrl("contoso/payments", "ledger")).toBe(
      "https://dev.azure.com/contoso/payments/_git/ledger",
    );
    expect(adapter.getCloneUrl("contoso", "ledger")).toBe(
      "https://dev.azure.com/contoso/DefaultProj/_git/ledger",
    );

    const authHeaders = await adapter.resolveGitAuthHeaders(scope);
    const expectedBasic = Buffer.from(":ado-pat-999", "utf8").toString("base64");
    expect(authHeaders).toEqual({ Authorization: `Basic ${expectedBasic}` });

    // 1. Create draft PR with refs/heads/ branch names
    const created = await adapter.createOrUpdatePullRequest(
      {
        owner: "contoso/payments",
        repo: "ledger",
        headBranch: "deepfactory/run-77",
        baseBranch: "main",
        title: "Fix settlement rounding",
        body: "PR description",
        draft: true,
      },
      scope,
    );
    expect(created).toEqual({
      number: 77,
      url: "https://dev.azure.com/contoso/payments/_git/ledger/pullrequest/77",
      state: "draft",
    });

    const getCall = calls.find((c) => c.method === "GET")!;
    expect(getCall.url).toContain(
      `searchCriteria.sourceRefName=${encodeURIComponent("refs/heads/deepfactory/run-77")}`,
    );
    expect(getCall.url).toContain("api-version=7.1");

    const postCall = calls.find((c) => c.method === "POST")!;
    expect(postCall.headers.Authorization).toBe(`Basic ${expectedBasic}`);
    expect(postCall.body).toEqual({
      sourceRefName: "refs/heads/deepfactory/run-77",
      targetRefName: "refs/heads/main",
      title: "Fix settlement rounding",
      description: "PR description",
      isDraft: true,
    });

    // 2. Update existing active PR via PATCH with isDraft: false
    const updated = await adapter.createOrUpdatePullRequest(
      {
        owner: "contoso/payments",
        repo: "ledger",
        headBranch: "deepfactory/run-77",
        baseBranch: "main",
        title: "Fix settlement rounding (ready)",
        body: "Updated PR description",
        draft: false,
      },
      scope,
    );
    expect(updated).toEqual({
      number: 77,
      url: "https://dev.azure.com/contoso/payments/_git/ledger/pullrequest/77",
      state: "open",
    });

    const patchCall = calls.find((c) => c.method === "PATCH")!;
    expect(patchCall.body).toEqual({
      title: "Fix settlement rounding (ready)",
      description: "Updated PR description",
      isDraft: false,
    });
  });
});

describe("RepoMirrorCache hydration acceleration", () => {
  test("hydrateWorkspaceRepo uses RepoMirrorCache --reference-if-able in local sandbox and skips host mirrors for remote sandboxes", async () => {
    const dir = createTempDir("deepfactory-hydrate-mirror-");
    const { bareRepoPath } = createSeededBareGitRepo();
    const cacheDir = join(dir, "repo-cache");
    const mirrorCache: RepoCacheAdapter = new RepoMirrorCache(cacheDir);
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });

    const target = await sandbox.resolveRunner({
      name: "local",
      os: "linux",
      capabilities: { computerUse: false },
      setupCommands: [],
      runnerHash: "local-test",
    });
    const handle = await sandbox.allocate({ runId: "run-mirror-1", target, env: {} });

    try {
      const result = await hydrateWorkspaceRepo({
        sandbox,
        handle,
        runId: "run-mirror-1",
        repoSpec: {
          cloneUrl: bareRepoPath,
          baseBranch: "main",
        },
        repoCache: mirrorCache,
        secretScope: { factoryName: "demo", purpose: "worker" },
      });

      expect(result.baseBranch).toBe("main");
      expect(result.workingBranch).toBe("deepfactory/run-mirror-1");
      expect(result.baseSha).toBeDefined();
      expect(result.mirrorPath).toBeDefined();
      expect(existsSync(join(result.mirrorPath!, "HEAD"))).toBe(true);
      expect(readFileSync(join(handle.workspaceDir, "README.md"), "utf8")).toContain(
        "# Mirror Test Repo",
      );

      // Verify git clone --reference-if-able wired the mirror via .git/objects/info/alternates
      const alternatesPath = join(handle.workspaceDir, ".git", "objects", "info", "alternates");
      expect(existsSync(alternatesPath)).toBe(true);
      expect(readFileSync(alternatesPath, "utf8")).toContain(join(result.mirrorPath!, "objects"));
    } finally {
      await sandbox.release(handle);
    }

    // Remote sandbox (e.g. azure-aca-sessions) falls back cleanly to direct git clone without invoking host mirror
    let ensureMirrorCalled = false;
    const trackingCache: RepoCacheAdapter = {
      async ensureMirror(url, headers) {
        ensureMirrorCalled = true;
        return mirrorCache.ensureMirror(url, headers);
      },
    };
    const remoteExecCalls: string[][] = [];
    const fakeRemoteSandbox: SandboxProvider = {
      id: "azure-aca-sessions",
      capabilities: {
        supportedOs: ["linux"],
        networkPolicyEnforcement: "strict",
        supportsLiveExec: true,
      },
      async resolveRunner(runner) {
        return { providerId: "azure-aca-sessions", runnerName: runner.name, runnerHash: runner.runnerHash, targetRef: "pool" };
      },
      async allocate(req) {
        return { sandboxId: "aca-1", providerId: "azure-aca-sessions", runId: req.runId, workspaceDir: "/workspace" };
      },
      async putFiles() {},
      async getFiles() {
        return {};
      },
      async *execStream(_h: SandboxHandle, req): AsyncIterable<ExecStreamChunk> {
        remoteExecCalls.push(req.cmd);
        if (req.cmd[0] === "git" && req.cmd[1] === "rev-parse") {
          yield { stream: "stdout", data: "abc123\n" };
        }
        yield { stream: "exit", code: 0 };
      },
      async release() {},
    };

    const remoteRes = await hydrateWorkspaceRepo({
      sandbox: fakeRemoteSandbox,
      handle: { sandboxId: "aca-1", providerId: "azure-aca-sessions", runId: "run-aca-1", workspaceDir: "/workspace" },
      runId: "run-aca-1",
      repoSpec: { cloneUrl: "https://github.com/acme/repo.git", baseBranch: "main" },
      repoCache: trackingCache,
      secretScope: { factoryName: "demo", purpose: "worker" },
    });

    expect(ensureMirrorCalled).toBe(false);
    expect(remoteRes.mirrorPath).toBeUndefined();
    const cloneCmd = remoteExecCalls.find((c) => c.includes("clone"))!;
    expect(cloneCmd).not.toContain("--reference-if-able");
  });

  test("CloudAgentRunEngine accepts repoCache and uses it during run execution", async () => {
    const dir = createTempDir("deepfactory-engine-mirror-");
    const { bareRepoPath } = createSeededBareGitRepo();
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });
    const repoCache = new RepoMirrorCache(join(dir, "repo-cache"));

    let mirroredUrl: string | undefined;
    const spyCache: RepoCacheAdapter = {
      async ensureMirror(url, headers) {
        mirroredUrl = url;
        return repoCache.ensureMirror(url, headers);
      },
    };

    const engine = new CloudAgentRunEngine({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses: { mock: new MockHarnessAdapter() },
      repoCache: spyCache,
    });

    try {
      const { run } = await engine.enqueueRun(
        {
          prompt: "Inspect README",
          harness: "mock",
          repo: { cloneUrl: bareRepoPath, baseBranch: "main" },
        },
        { deferWake: true },
      );
      const finished = await engine.executeRun(run.id);
      expect(finished.status).toBe("succeeded");
      expect(mirroredUrl).toBe(bareRepoPath);
    } finally {
      stateStore.close();
    }
  });
});
