import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { RunRecord, RunRepoSpec } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  CustomCliHarnessAdapter,
  GitLabCodeForgeAdapter,
  identifyRepo,
  ProviderCredentialStore,
  RepoFactories,
  RepoSecretStore,
  type RunTaskOutcome,
} from "../src/index.ts";
import { seedSharedFactory, seedTestAccounts } from "./auth-helpers.ts";
import { BASE, commit, createForge, createRepo, FACTORY, git, LEAD, root, type Files } from "./repo-host.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const SERVER_SECRET = "value-only-the-server-has";
const BLUEPRINT = `blueprint:
  worker: lead
  start: { to: plan }
  stages:
    plan: { worker: lead, prompt: Plan it, to: build }
    build: { worker: lead, prompt: Build it, to: end }
`;

afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const SIGN_IN_KEY = "sf_key_test";

class ScriptedAgent extends CustomCliHarnessAdapter {
  readonly callsNoModel = true;
}

/** A server with the sample factory, where each agent is a shell script. */
function createServer({
  script = "true",
  offReason,
  isSignInOn = true,
  providerCredentials,
}: {
  script?: string;
  offReason?: string;
  isSignInOn?: boolean;
  providerCredentials?: ProviderCredentialStore;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-repo-factories-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const factory = { ...compiled.factory, rootDir: join(dir, "factory") };
  mkdirSync(factory.rootDir);

  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  const [omar] = seedTestAccounts(store, [{ name: "omar", role: "member", key: SIGN_IN_KEY }]);
  const sharedFactoryId = seedSharedFactory(store, {
    ownerUserId: omar!.userId,
  });
  const forges = { github: createForge() };
  const secrets = new RepoSecretStore(join(dir, "repo-secrets"));
  const createRepoFactories = (reason?: string, size?: { vcpus: number }) =>
    new RepoFactories({
      forges,
      agents: ["claude-code"],
      secrets,
      ...(reason ? { offReason: reason } : {}),
      ...(size ? { size } : {}),
    });
  const repoFactories = createRepoFactories(offReason);
  const options = {
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: { NPM_TOKEN: SERVER_SECRET, NPM_READ_TOKEN: SERVER_SECRET } }),
    codeForges: forges,
    harnesses: {
      "claude-code": new ScriptedAgent({
        type: "claude-code",
        binary: "sh",
        argsTemplate: ["-c", script],
        outputFormat: "plain",
      }),
    },
    forceHarnessType: "claude-code",
    ...(providerCredentials ? { providerCredentials } : {}),
  };
  const createEngine = (used: RepoFactories | undefined) =>
    new CloudAgentRunEngine({ ...options, factory, ...(used ? { repoFactories: used } : {}) });
  const engine = createEngine(repoFactories);
  const orchestrator = new BlueprintOrchestrator({ ...options, runEngine: engine });
  const handler = createControlPlaneHandler({
    factory,
    stateStore: store,
    orchestrator,
    runEngine: engine,
    repoFactories,
    auth: { enabled: isSignInOn },
    runtimeInfo: { state: "", artifacts: "", secrets: "", sandbox: "", harnesses: [] },
  });
  const send = async (path: string, rawBody?: unknown) => {
    let body = rawBody;
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      !("factoryId" in (body as Record<string, unknown>)) &&
      (path === "/api/tasks" ||
        path.startsWith("/api/tasks?") ||
        path === "/api/v1/runs" ||
        path.startsWith("/api/v1/runs?"))
    ) {
      body = { ...(body as Record<string, unknown>), factoryId: sharedFactoryId };
    }
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        headers: { authorization: `Bearer ${SIGN_IN_KEY}` },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    factory,
    store,
    forges,
    secrets,
    repoFactories,
    createRepoFactories,
    createEngine,
    engine,
    orchestrator,
    send,
    /** Starts a run and waits for it. */
    run: async (body: object) => {
      const reply = await send("/api/v1/runs?sync=true", { prompt: "Hi", ...body });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      return reply.body.run as RunRecord;
    },
    runTask: async (body: object) => {
      const reply = await send("/api/tasks", { prompt: "Hi", ...body });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      return reply.body as unknown as RunTaskOutcome;
    },
  };
}

const repoOf = ({ name }: { name: string }): RunRepoSpec => ({ codeForge: "github", owner: "acme", name });
const withBlueprint: Files = { ...BASE, "factory.yaml": `${FACTORY}${BLUEPRINT}` };

describe("choosing a factory", () => {
  test("uses the repo's own if it has one, or else the server's", async () => {
    const { repoFactories, factory } = createServer();
    const own = createRepo(BASE);
    const chosen = await repoFactories.choose(repoOf(own), undefined, factory);
    expect(chosen).toMatchObject({
      repo: { ...repoOf(own), baseBranch: "main" },
      factory: { name: "shop" },
      definitionSource: { ...repoOf(own), branch: "main", commit: git(own.dir, ["rev-parse", "HEAD"]) },
    });

    const plain = repoOf(createRepo({}));
    expect(await repoFactories.choose(plain, undefined, factory)).toEqual({
      repo: { ...plain, baseBranch: "main" },
    });
    await expect(repoFactories.choose(plain, "repo", factory)).rejects.toThrow("has no factory/factory.yaml");
    expect(await repoFactories.choose(repoOf(own), "server", factory)).toEqual({
      repo: { ...repoOf(own), baseBranch: "main" },
    });
    expect(await repoFactories.choose(undefined, undefined, factory)).toEqual({});
    await expect(repoFactories.choose(undefined, "repo", factory)).rejects.toThrow("Choose a repo");
  });

  test("never falls back to the server's factory when the repo's own can't run", async () => {
    const { repoFactories, factory } = createServer();
    const greedy = repoOf(createRepo({ ...BASE, "factory.yaml": `${FACTORY}secrets: [NPM_TOKEN]\n` }));
    const refusal = await repoFactories.choose(greedy, undefined, factory).catch((error) => error);
    expect(refusal.problems).toEqual(['The secret "NPM_TOKEN" hasn\'t been given to this repo.']);
    expect((await repoFactories.choose(greedy, "server", factory)).factory).toBeUndefined();

    const missing = { ...greedy, name: "missing" };
    await expect(repoFactories.choose(missing, undefined, factory)).rejects.toThrow("couldn't be read");
  });

  test("takes the factory from the default branch, whatever branch the code is on", async () => {
    const { repoFactories, factory } = createServer();
    const repo = createRepo(BASE);
    git(repo.dir, ["checkout", "--quiet", "-b", "try-it"]);
    commit(repo.dir, { "factory.yaml": FACTORY.replace("name: shop", "name: changed") });
    git(repo.dir, ["checkout", "--quiet", "main"]);

    const chosen = await repoFactories.choose({ ...repoOf(repo), baseBranch: "try-it" }, undefined, factory);
    expect(chosen).toMatchObject({
      repo: { baseBranch: "try-it" },
      factory: { name: "shop" },
      definitionSource: { branch: "main" },
    });
    for (const choice of [undefined, "repo", "server"] as const) {
      await expect(
        repoFactories.choose({ ...repoOf(repo), baseBranch: "nope" }, choice, factory),
      ).rejects.toThrow("has no branch called nope");
    }
  });

  test("goes by the address that will be cloned, not by the name next to it", async () => {
    const { repoFactories, factory } = createServer();
    const trusted = createRepo(BASE);
    const other = createRepo({ ...BASE, "factory.yaml": FACTORY.replace("name: shop", "name: other") });
    const cloneUrl = createForge().getCloneUrl("acme", other.name);
    const { repo, definitionSource } = await repoFactories.choose({ ...repoOf(trusted), cloneUrl }, "repo", factory);
    expect(definitionSource?.name).toBe(other.name);
    expect(repo).toEqual({ ...repoOf(other), baseBranch: "main" });

    const elsewhere = { ...repoOf(trusted), cloneUrl: "https://example.com/acme/shop.git" };
    expect(await repoFactories.choose(elsewhere, undefined, factory)).toEqual({ repo: elsewhere });
    await expect(repoFactories.choose(elsewhere, "repo", factory)).rejects.toThrow("isn't on a code host");
  });

  test("recognises the addresses of a repo, and nothing that only looks like one", () => {
    const secretProvider = new EnvSecretProvider({ env: {} });
    const forges = {
      github: createForge("https://github.com"),
      gitlab: new GitLabCodeForgeAdapter({ secretProvider, baseUrl: "https://code.example.com/gitlab" }),
    };
    const shop = { codeForge: "github", owner: "acme", name: "shop" } as const;
    for (const cloneUrl of [
      "https://github.com/acme/shop.git",
      "https://github.com/acme/shop",
      "https://GitHub.com/acme/shop/",
      "https://token@github.com/acme/shop.git",
    ]) {
      expect(identifyRepo({ cloneUrl }, forges)).toEqual(shop);
    }
    expect(identifyRepo({ cloneUrl: "https://code.example.com/gitlab/team/web/shop.git" }, forges)).toEqual({
      codeForge: "gitlab",
      owner: "team/web",
      name: "shop",
    });
    for (const cloneUrl of [
      "https://github.com.example.com/acme/shop.git",
      "https://github.com@example.com/acme/shop.git",
      "https://github.com:8443/acme/shop.git",
      "https://github.com/acme/shop.git?x=1",
      "https://github.com/shop",
      "git@github.com:acme/shop.git",
      "ext::sh -c id",
      "/srv/repos/acme/shop",
    ]) {
      expect(identifyRepo({ ...shop, cloneUrl }, forges)).toBeNull();
    }
    expect(identifyRepo({ codeForge: "constructor" as "github", owner: "a", name: "b" }, forges)).toBeNull();
  });

  test("changes nothing where repos can't bring their own", async () => {
    const { repoFactories, factory, send, runTask } = createServer({ offReason: "Not on this server." });
    const spec = { ...repoOf(createRepo(BASE)), baseBranch: "nope" };
    expect(await repoFactories.choose(spec, undefined, factory)).toEqual({ repo: spec });
    expect(await repoFactories.choose(spec, "server", factory)).toEqual({ repo: spec });

    expect((await send("/api/v1/repo-factory/check", { repo: spec })).body).toEqual({
      kind: "off",
      reason: "Not on this server.",
    });
    const refused = await send("/api/tasks", { prompt: "Hi", repo: spec, factory: "repo" });
    expect(refused).toMatchObject({ status: 400, body: { error: "Not on this server." } });
    const { task } = await runTask({ repo: { ...spec, baseBranch: "main" } });
    expect(task).not.toHaveProperty("definitionSource");
  });

  test("needs the sign-in that the server really uses, but only to start something", async () => {
    const isOnFor = async ({ send }: ReturnType<typeof createServer>) =>
      ((await send("/api/health")).body.runtime as { repoFactories: boolean }).repoFactories;
    const spec = repoOf(createRepo(BASE));

    const closed = createServer();
    expect(await isOnFor(closed)).toBe(true);
    expect((await closed.send("/api/v1/repo-factory/check", { repo: spec })).body.kind).toBe("ok");

    const open = createServer({ isSignInOn: false });
    expect(await isOnFor(open)).toBe(false);
    expect((await open.send("/api/health")).body.runtime).toMatchObject({
      repoFactoriesOffReason: expect.stringContaining("when people sign in"),
    });
    expect((await open.send("/api/v1/repo-factory/check", { repo: spec })).body).toEqual({
      kind: "off",
      reason: expect.stringContaining("when people sign in"),
    });
    expect(await open.run({ repo: { ...spec, baseBranch: "main" } })).not.toHaveProperty("definitionSource");

    // Another process on the same database may not know about sign-in, and has to finish the run.
    const chosen = await open.repoFactories.choose(spec, "repo", open.factory);
    const { run } = await open.engine.enqueueRun({ prompt: "Hi", ...chosen });
    expect(await open.engine.executeRun(run.id)).toMatchObject({
      status: "succeeded",
      definitionSource: chosen.definitionSource,
    });
  });
});

describe("a repo that was renamed", () => {
  test("is found by its old name and address, and its work is listed under both", async () => {
    const server = createServer();
    const { name } = createRepo(BASE);
    server.forges.github.getRepoName = async (_, asked) => ({ owner: "acme", name: asked === "old-shop" ? name : asked });
    const old = { codeForge: "github", owner: "acme", name: "old-shop" };
    const { id: runId, definitionSource } = await server.run({ repo: old });
    expect(definitionSource).toMatchObject({ owner: "acme", name });
    const { task } = await server.runTask({ repo: old });
    await server.run({ repo: repoOf(createRepo(BASE)) });

    const address = server.forges.github.getCloneUrl("acme", "old-shop");
    const check = await server.send("/api/v1/repos/check", { address, branch: "main" });
    expect(check.body).toMatchObject({ kind: "ok", repo: { codeForge: "github", owner: "acme", name } });
    for (const wanted of [`acme/${name}`, "acme/old-shop", "ACME/Old-Shop", address]) {
      const query = `repo=${encodeURIComponent(wanted)}`;
      const { runs } = (await server.send(`/api/v1/runs?standalone=true&${query}`)).body;
      expect((runs as RunRecord[]).map(({ id }) => id)).toEqual([runId]);
      const { tasks } = (await server.send(`/api/tasks?${query}`)).body;
      expect((tasks as Array<{ task: { id: string } }>).map((item) => item.task.id)).toEqual([task.id]);
    }
  });
});

test("a commit without its branch is refused before the repo's factory is read", async () => {
  const { repoFactories, store, send } = createServer();
  let asked = 0;
  repoFactories.choose = async () => {
    asked += 1;
    return {};
  };
  const repo = { ...repoOf(createRepo(BASE)), commit: "a".repeat(40) };
  for (const path of ["/api/v1/runs", "/api/tasks"]) {
    expect(await send(path, { prompt: "Hi", repo })).toMatchObject({
      status: 400,
      body: { error: "'repo.commit' also needs 'repo.baseBranch'." },
    });
  }
  expect(asked).toBe(0);
  expect(await store.listRuns({})).toEqual([]);
});

describe("running a repo's factory", () => {
  test("runs its Blueprint, and says so to the page", async () => {
    const server = createServer();
    const repo = createRepo(withBlueprint);
    const { task } = await server.runTask({ repo: repoOf(repo) });
    expect(task).toMatchObject({ status: "completed", definitionSource: { ...repoOf(repo), branch: "main" } });
    const runs = await server.store.listRunsForBlueprintRun(task.id);
    expect(runs.map((run) => run.stageName).sort()).toEqual(["build", "plan"]);
    for (const run of runs) expect(run.definitionSource).toEqual(task.definitionSource!);
    expect((await server.store.getSnapshot(task.snapshotId))?.gitSha).toBe(task.definitionSource!.commit);

    const list = await server.send("/api/tasks");
    const graphs = list.body.blueprints as Record<string, { nodes: Array<{ id: string; prompt?: string }> }>;
    expect(graphs[task.snapshotId]!.nodes.map((node) => node.id)).toEqual(["__start__", "plan", "build", "__end__"]);
    expect(JSON.stringify(graphs)).not.toContain("Plan it");
    expect(JSON.stringify((await server.send(`/api/tasks/${task.id}`)).body.blueprintGraph)).toContain("Plan it");

    const { body } = await server.send("/api/v1/repo-factory/check", { repo: repoOf(repo) });
    expect(body).toMatchObject({ kind: "ok", repo: repoOf(repo), branch: "main", factory: { name: "shop" } });
    expect(JSON.stringify(body.blueprintGraph)).toContain("Plan it");
  });

  test("keeps two repos apart, even with the same files", async () => {
    const server = createServer({ script: 'sleep 0.2; echo "token=$NPM_TOKEN"' });
    const files = { ...BASE, "factory.yaml": `${FACTORY}secrets: [NPM_TOKEN]\n` };
    const [one, two] = [createRepo(files), createRepo(files)];
    server.secrets.set({ codeForge: "github", owner: "acme", name: one.name }, "NPM_TOKEN", "secret-of-one");
    server.secrets.set({ codeForge: "github", owner: "acme", name: two.name }, "NPM_TOKEN", "secret-of-two");

    const [first, second] = await Promise.all([
      server.run({ repo: repoOf(one) }),
      server.run({ repo: repoOf(two) }),
    ]);
    const readLog = async (run: RunRecord) => JSON.stringify(await server.store.listEvents({ runId: run.id }));
    for (const run of [first, second]) {
      expect(run.status).toBe("succeeded");
      const log = await readLog(run);
      expect(log).toContain("token=");
      expect(log).not.toContain("secret-of-");
    }

    // Taken away again: the saved version still asks for it, and the server's own isn't used instead.
    server.secrets.remove({ codeForge: "github", owner: "acme", name: one.name }, "NPM_TOKEN");
    const { run } = await server.engine.submitFollowUp(first.id, { content: "Again" }, { deferWake: true });
    const again = await server.engine.executeRun(run.id);
    expect(again.status).toBe("failed");
    expect(again.errorMessage).toContain("hasn't been given these secrets: NPM_TOKEN");
    const other = await server.engine.submitFollowUp(second.id, { content: "Again" }, { deferWake: true });
    expect((await server.engine.executeRun(other.run.id)).status).toBe("succeeded");
  });

  test("gives each repo's agent its own secret", async () => {
    const server = createServer({ script: 'echo "length ${#NPM_TOKEN}"' });
    const files = { ...BASE, "factory.yaml": `${FACTORY}secrets: [NPM_TOKEN]\n` };
    for (const value of ["a", "abc"]) {
      const repo = createRepo(files);
      server.secrets.set({ codeForge: "github", owner: "acme", name: repo.name }, "NPM_TOKEN", value);
      const run = await server.run({ repo: repoOf(repo) });
      expect(run.outputs?.summary).toContain(`length ${value.length}`);
    }
  });

  test("a stored global credential never satisfies a repo factory's secrets — only the repo's own secret does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-repo-factory-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const providerCredentials = new ProviderCredentialStore({
      filePath: join(dir, "provider-credentials.json"),
      env: {},
    });
    const globalToken = "npm_stored_global_token_1234";
    providerCredentials.set("npm", globalToken, "ada");
    const server = createServer({ providerCredentials, script: 'echo "token=$NPM_READ_TOKEN"' });
    const files = { ...BASE, "factory.yaml": `${FACTORY}secrets: [NPM_READ_TOKEN]\n` };
    const repo = createRepo(files);

    // The repo hasn't been given NPM_READ_TOKEN: the server's stored token is not a fallback.
    const refusal = await server.run({ repo: repoOf(repo) }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    const refusalMessage = (refusal as Error).message;
    expect(refusalMessage).toContain("REPO_FACTORY_REFUSED");
    expect(refusalMessage).toContain("NPM_READ_TOKEN");
    expect(refusalMessage).toContain("hasn't been given to this repo.");
    expect(refusalMessage).not.toContain(globalToken);

    // Given its own secret, the repo factory runs — and sees only its own value, redacted.
    server.secrets.set({ codeForge: "github", owner: "acme", name: repo.name }, "NPM_READ_TOKEN", "repo-own-token");
    const allowed = await server.run({ repo: repoOf(repo) });
    expect(allowed.status).toBe("succeeded");
    const log = JSON.stringify(await server.store.listEvents({ runId: allowed.id }));
    expect(log).toContain("token=");
    expect(log).not.toContain(globalToken);
    expect(log).not.toContain("repo-own-token");
  });

  test("a finished Blueprint carries on with the factory the repo has now", async () => {
    const server = createServer();
    const repo = createRepo(withBlueprint);
    const { task } = await server.runTask({ repo: repoOf(repo) });
    commit(repo.dir, { "workers/lead/worker.md": LEAD.replace("Lead", "Now lead") });
    const run = await server.run({ repo: repoOf(repo), factory: "repo" });
    expect(run).toMatchObject({ status: "succeeded", workerName: "lead", definitionSource: { name: repo.name } });
    expect(run.definitionSource!.commit).not.toBe(task.definitionSource!.commit);

    const taskFactory = (await server.send(`/api/tasks/${task.id}/factory`)).body as {
      sourceKind: string;
      definitionSource: { commit: string };
      filesAvailable: boolean;
      files: Array<{ path: string; content: string }>;
    };
    expect(taskFactory.sourceKind).toBe("repo");
    expect(taskFactory.definitionSource.commit).toBe(task.definitionSource!.commit);
    expect(taskFactory.filesAvailable).toBe(true);
    expect(taskFactory.files.find((f) => f.path === "workers/lead/worker.md")?.content).toContain("Lead");
    expect(taskFactory.files.find((f) => f.path === "workers/lead/worker.md")?.content).not.toContain("Now lead");

    const runFactory = (await server.send(`/api/v1/runs/${run.id}/factory`)).body as {
      sourceKind: string;
      definitionSource: { commit: string };
      files: Array<{ path: string; content: string }>;
    };
    expect(runFactory.sourceKind).toBe("repo");
    expect(runFactory.definitionSource.commit).toBe(run.definitionSource!.commit);
    expect(runFactory.files.find((f) => f.path === "workers/lead/worker.md")?.content).toContain("Now lead");
  });

  test("the server's own factory runs as before next to it", async () => {
    const server = createServer({ script: 'echo "length ${#NPM_READ_TOKEN}"' });
    await server.run({ repo: repoOf(createRepo(BASE)) });
    const run = await server.run({ worker: "implementer" });
    expect(run.outputs?.summary).toContain(`length ${SERVER_SECRET.length}`);
    expect(run).not.toHaveProperty("definitionSource");
    expect((await server.send("/api/tasks")).body.blueprints).toEqual({});
  });
});

describe("a hostile factory", () => {
  test("can't use a worker, runner, model or repo that wasn't checked", async () => {
    const { engine, run } = createServer();
    const repo = createRepo(BASE);
    const parent = await run({ repo: repoOf(repo) });
    const spawn = (request: object) => engine.spawnChildRun(parent.id, { prompt: "Help", ...request });
    for (const [request, message] of [
      [{ worker: "implementer" }, "'implementer' isn't in this factory"],
      [{ worker: "constructor" }, "'constructor' isn't in this factory"],
      [{ runner: "large" }, 'has no runner called "large"'],
      [{ model: "x --dangerously-skip-permissions" }, "isn't allowed"],
      [{ model: "--help" }, "isn't allowed"],
      [{ reasoningLevel: "$(id)" }, "isn't allowed"],
      [{ repo: { ...repoOf(repo), name: "other" } }, "can only work on"],
      [{ repo: { ...repoOf(repo), cloneUrl: "https://github.com/acme/other.git" } }, "can only work on"],
    ] as const) {
      await expect(spawn(request)).rejects.toThrow(message);
    }
    const { run: child } = await spawn({ worker: "lead" });
    expect(child).toMatchObject({
      definitionSource: parent.definitionSource,
      factorySnapshotId: parent.factorySnapshotId,
    });
  });

  test("can't choose its limits when a run starts", async () => {
    const { send } = createServer();
    const repo = repoOf(createRepo(BASE));
    for (const extra of [{ worker: "implementer" }, { runner: "large" }, { model: "--help" }]) {
      expect((await send("/api/v1/runs", { prompt: "Hi", repo, ...extra })).status).toBe(400);
    }
    expect((await send("/api/v1/runs", { prompt: "Hi", repo, factory: "mine" })).body.error).toBe(
      "'factory' must be 'repo' or 'server'.",
    );
  });

  test("can't reach the server's hooks by taking its name", async () => {
    const { factory, engine, repoFactories } = createServer();
    const serverHook = join(factory.rootDir, "guard.json");
    writeFileSync(serverHook, JSON.stringify({ hooks: { Stop: [] } }));
    const files = { ...BASE, "factory.yaml": FACTORY.replace("name: shop", `name: ${factory.name}`) };
    const chosen = await repoFactories.choose(repoOf(createRepo(files)), "repo", factory);
    const hooks = [
      { format: "claude-code", path: serverHook, strict: true, onAsk: "deny", allowDeferred: false },
    ] as const;
    // As if the check had missed it.
    chosen.factory!.workers.lead!.hooks = [...hooks];
    const { run } = await engine.enqueueRun({ prompt: "Hi", ...chosen });
    const finished = await engine.executeRun(run.id);
    expect(finished.status).toBe("failed");
    expect(finished.errorMessage).toContain("Hooks aren't allowed");
  });

  test("stops running as soon as the server turns repo factories off", async () => {
    const { engine, createEngine, createRepoFactories, repoFactories, factory } = createServer();
    const chosen = await repoFactories.choose(repoOf(createRepo(BASE)), "repo", factory);
    for (const used of [createRepoFactories("Turned off."), undefined]) {
      const { run } = await engine.enqueueRun({ prompt: "Hi", ...chosen }, { deferWake: true });
      expect(await createEngine(used).executeRun(run.id)).toMatchObject({
        status: "failed",
        errorCode: "REPO_FACTORY_REFUSED",
        errorMessage: used ? "Turned off." : "This server can't run factories from repos.",
      });
    }
  });

  test("gets no more than this server gives a run", async () => {
    const { createRepoFactories, factory } = createServer();
    const runner = "platform: { os: linux, linux: { dockerImage: 'deepfactory-agents:3' } }\ninstanceShape: { vcpus: 64, memoryGb: 64 }\n";
    const repo = repoOf(createRepo({ ...BASE, "runners/huge.yaml": runner }));
    const { factory: own } = await createRepoFactories(undefined, { vcpus: 1 }).choose(repo, "repo", factory);
    expect(own!.runners.huge!.instanceShape).toEqual({ vcpus: 1, memoryGb: 4 });
  });
});

describe("secrets for a repo", () => {
  const shop = { codeForge: "github", owner: "acme", name: "shop" } as const;

  function createStore() {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-repo-secrets-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const folder = join(dir, "secrets");
    return { store: new RepoSecretStore(folder), folder };
  }

  test("belong to one repo, and only the server's user can read the file", () => {
    const { store, folder } = createStore();
    expect(store.list(shop)).toEqual([]);
    store.set(shop, "NPM_TOKEN", "one");
    store.set(shop, "API_KEY", "two");
    expect(store.list({ ...shop, owner: "Acme" })).toEqual(["API_KEY", "NPM_TOKEN"]);
    expect(store.resolve(shop, ["NPM_TOKEN"])).toEqual({ NPM_TOKEN: "one" });
    for (const other of [{ name: "shop2" }, { owner: "acme2" }, { codeForge: "gitlab" as const }]) {
      expect(store.list({ ...shop, ...other })).toEqual([]);
    }
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(join(folder, readdirSync(folder)[0]!)).mode & 0o777).toBe(0o600);

    expect(store.remove(shop, "NPM_TOKEN")).toBe(true);
    expect(store.remove(shop, "NPM_TOKEN")).toBe(false);
    expect(() => store.resolve(shop, ["NPM_TOKEN"])).toThrow("hasn't been given these secrets: NPM_TOKEN");
    store.remove(shop, "API_KEY");
    expect(readdirSync(folder)).toEqual([]);
  });

  test("refuse names that aren't variables, and repo names can't leave the folder", () => {
    const { store, folder } = createStore();
    for (const name of ["", "1A", "A-B", "A=B", "__proto__", "constructor", "toString"]) {
      expect(() => store.set(shop, name, "x")).toThrow("A secret's name");
    }
    expect(() => store.set(shop, "A", "")).toThrow("empty");
    expect(() => store.resolve(shop, ["constructor"])).toThrow("hasn't been given");
    store.set({ ...shop, owner: "../..", name: "../x" }, "A", "x");
    expect(readdirSync(folder)).toHaveLength(1);
    expect(readdirSync(join(folder, ".."))).toEqual(["secrets"]);
  });
});
