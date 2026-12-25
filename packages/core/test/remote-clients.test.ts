import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type { GateRecord, RunRecord, RunRepoSpec, TaskRecord } from "@specfoundry/protocol";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  GitHubCodeForgeAdapter,
  hydrateWorkspaceRepo,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const KEYS = { alice: "key-alice", bob: "key-bob", vera: "key-vera" };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-remote-clients-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class SlowMockHarness extends MockHarnessAdapter {
  delaySeconds = 0;
  override buildCommand(req: Parameters<MockHarnessAdapter["buildCommand"]>[0]) {
    const spec = super.buildCommand(req);
    return {
      ...spec,
      cmd: ["sh", "-c", `sleep ${this.delaySeconds}; exec "$@"`, "sh", ...spec.cmd],
    };
  }
}

function startServer({ hasSignIn = true } = {}) {
  const dir = createTempDir();
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("The sample factory doesn't compile.");
  const { factory } = compiled;
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const harness = new SlowMockHarness();
  const secretProvider = new EnvSecretProvider({ env: {} });
  const shared = {
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider,
    harnesses: { mock: harness },
    forceHarnessType: "mock",
  };
  const runEngine = new CloudAgentRunEngine({ ...shared, factory });
  const orchestrator = new BlueprintOrchestrator({ ...shared, runEngine });
  const handler = createControlPlaneHandler({
    factory,
    stateStore,
    orchestrator,
    runEngine,
    codeForges: { github: new GitHubCodeForgeAdapter({ secretProvider }) },
    auth: {
      enabled: hasSignIn,
      apiKeys: Object.entries(KEYS).map(([user, key]) => ({
        key,
        user,
        role: user === "vera" ? ("viewer" as const) : ("operator" as const),
      })),
    },
  });
  const call = async <T>(path: string, options: { as?: keyof typeof KEYS; body?: unknown } = {}) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        headers: options.as ? { authorization: `Bearer ${KEYS[options.as]}` } : {},
        ...(options.body ? { method: "POST", body: JSON.stringify(options.body) } : {}),
      }),
    );
    return { status: response.status, data: (await response.json()) as T };
  };
  const openApproval = async () => {
    const { data } = await call<{ openGate: GateRecord }>("/api/tasks", {
      as: "alice",
      body: { prompt: "Add a database schema migration" },
    });
    return data.openGate;
  };
  const addTask = (repo?: RunRepoSpec) =>
    orchestrator.startTask(factory, { prompt: "Do it", ...(repo ? { repo } : {}) });
  const addRun = (repo?: RunRepoSpec) =>
    runEngine.enqueueRun({ prompt: "Do it", ...(repo ? { repo } : {}) }, { deferWake: true });
  return { stateStore, harness, call, openApproval, addTask, addRun };
}

describe("the server's version", () => {
  test("is given to people who are signed in, with what the API can do", async () => {
    const { call } = startServer();
    expect((await call("/api/version")).status).toBe(401);
    expect(await call("/api/version", { as: "vera" })).toEqual({
      status: 200,
      data: {
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
        features: ["answer-in-background", "repo-commit", "repo-filter"],
      },
    });
  });
});

describe("answering an approval", () => {
  test("replies before the agent carries on, when asked to", async () => {
    const { stateStore, harness, call, openApproval } = startServer();
    const gate = await openApproval();
    harness.delaySeconds = 1;
    const reply = await call<{ gate: GateRecord }>(`/api/gates/${gate.id}/respond?sync=false`, {
      as: "alice",
      body: { answer: "approved" },
    });
    expect(reply).toMatchObject({ status: 202, data: { gate: { status: "answered" } } });
    expect((await stateStore.getTask(gate.taskId))!.status).not.toBe("completed");

    const deadline = Date.now() + 15_000;
    while ((await stateStore.getTask(gate.taskId))!.status !== "completed") {
      if (Date.now() > deadline) throw new Error("The task never finished.");
      await Bun.sleep(50);
    }
  }, 20_000);

  test("takes one of two answers sent at once, and tells the other who was first", async () => {
    const { stateStore, call, openApproval } = startServer();
    const gate = await openApproval();
    const replies = await Promise.all(
      (["alice", "bob"] as const).map(async (as) => ({
        as,
        ...(await call<{ code?: string; gate: GateRecord }>(`/api/gates/${gate.id}/respond`, {
          as,
          body: { answer: "approved" },
        })),
      })),
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = replies.find(({ status }) => status === 200)!.as;
    expect(replies.find(({ status }) => status === 409)!.data).toMatchObject({
      code: "TASK_CONFLICT",
      gate: { status: "answered", answeredBy: winner },
    });
    expect((await stateStore.getGate(gate.id))!.answeredBy).toBe(winner);
  });

  test("records whose key it was, whatever name the request gives", async () => {
    const { stateStore, call, openApproval } = startServer();
    const gate = await openApproval();
    await call(`/api/gates/${gate.id}/respond`, {
      as: "bob",
      body: { answer: "approved", answeredBy: "alice" },
    });
    expect((await stateStore.getGate(gate.id))!.answeredBy).toBe("bob");
    const events = await stateStore.listEvents({ taskId: gate.taskId });
    expect(events.map(({ event }) => event).find(({ kind }) => kind === "gate_answered")).toMatchObject({
      answeredBy: "bob",
    });
  });
});

describe("the author of a message", () => {
  test("is the owner of the key when sign-in is on", async () => {
    const { stateStore, call } = startServer();
    const { data } = await call<{ run: RunRecord }>("/api/v1/runs?sync=true", {
      as: "bob",
      body: { prompt: "Do it", author: "alice" },
    });
    await call(`/api/v1/runs/${data.run.id}/followups?sync=true`, {
      as: "bob",
      body: { content: "Do more", author: "alice" },
    });
    const messages = await stateStore.listRunMessages(data.run.id);
    expect(messages.filter(({ role }) => role === "user").map(({ author }) => author)).toEqual(["bob", "bob"]);
  });

  test("is what the request says when sign-in is off", async () => {
    const { stateStore, call } = startServer({ hasSignIn: false });
    const { data } = await call<{ run: RunRecord }>("/api/v1/runs", {
      body: { prompt: "Do it", author: "alice" },
    });
    expect((await stateStore.listRunMessages(data.run.id))[0]!.author).toBe("alice");
  });
});

describe("listing one repo's work", () => {
  const SHOP: RunRepoSpec[] = [
    { owner: "Acme", name: "shop" },
    { cloneUrl: "https://github.com/acme/shop.git" },
    { cloneUrl: "git@github.com:acme/shop.git" },
  ];
  const OTHERS: Array<RunRepoSpec | undefined> = [
    { owner: "acme", name: "shop-2" },
    { owner: "other", name: "shop" },
    undefined,
  ];

  test("finds it by name or by any form of its address, before the limit applies", async () => {
    const { call, addTask, addRun } = startServer();
    const tasks: string[] = [];
    const runs: string[] = [];
    for (const repo of SHOP) {
      tasks.push((await addTask(repo)).id);
      runs.push((await addRun(repo)).run.id);
    }
    for (const repo of OTHERS) {
      await addTask(repo);
      await addRun(repo);
    }
    for (const wanted of [
      "acme/shop",
      "https://github.com/acme/shop",
      "https://github.com/Acme/Shop.git/",
      "git@github.com:acme/shop.git",
      "ssh://git@github.com:22/acme/shop.git",
    ]) {
      const query = `repo=${encodeURIComponent(wanted)}&limit=3`;
      const found = await call<{ tasks: Array<{ task: TaskRecord }> }>(`/api/tasks?${query}`, { as: "vera" });
      expect(found.data.tasks.map(({ task }) => task.id).sort()).toEqual([...tasks].sort());
      const foundRuns = await call<{ runs: RunRecord[] }>(`/api/v1/runs?${query}`, { as: "vera" });
      expect(foundRuns.data.runs.map(({ id }) => id).sort()).toEqual([...runs].sort());
    }
  });

  test("tells the same name on two git hosts apart by address", async () => {
    const { call, addRun } = startServer();
    const { run } = await addRun({ cloneUrl: "https://git.example.com/acme/shop.git" });
    await addRun(SHOP[0]);
    const list = async (repo: string) =>
      (await call<{ runs: RunRecord[] }>(`/api/v1/runs?repo=${encodeURIComponent(repo)}`, { as: "vera" })).data
        .runs;
    expect((await list("https://git.example.com/acme/shop")).map(({ id }) => id)).toEqual([run.id]);
    expect(await list("acme/shop")).toHaveLength(2);
  });
});

describe("where the work starts", () => {
  function git(cwd: string, ...args: string[]): string {
    const done = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd },
    );
    if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`);
    return done.stdout.toString().trim();
  }

  function createRepo(branch = "main") {
    const dir = createTempDir();
    const remote = join(dir, "remote.git");
    const local = join(dir, "local");
    mkdirSync(local);
    git(dir, "init", "--quiet", "--bare", `--initial-branch=${branch}`, remote);
    git(local, "init", "--quiet", `--initial-branch=${branch}`);
    git(local, "remote", "add", "origin", remote);
    const commit = (text: string) => {
      writeFileSync(join(local, "file.txt"), text);
      git(local, "add", ".");
      git(local, "commit", "--quiet", "-m", text);
      return git(local, "rev-parse", "HEAD");
    };
    return { remote, local, commit, push: (...args: string[]) => git(local, "push", "--quiet", "origin", ...args) };
  }

  async function checkOut(repoSpec: RunRepoSpec) {
    const sandbox = new LocalSandboxProvider({ baseTempDir: createTempDir() });
    const target = await sandbox.resolveRunner({
      name: "local",
      os: "linux",
      capabilities: { computerUse: false },
      setupCommands: [],
      runnerHash: "local-test",
    });
    const handle = await sandbox.allocate({ runId: "run-1", target, env: {} });
    const result = await hydrateWorkspaceRepo({
      sandbox,
      handle,
      runId: "run-1",
      repoSpec,
      secretScope: { factoryName: "demo", purpose: "worker" },
    });
    return { ...result, head: git(handle.workspaceDir, "rev-parse", "HEAD") };
  }

  test("is the commit that was sent, even after the branch moved on", async () => {
    const repo = createRepo();
    const sent = repo.commit("one");
    const later = repo.commit("two");
    repo.push("main");
    const spec = { cloneUrl: repo.remote, baseBranch: "main" };
    expect(await checkOut({ ...spec, commit: sent })).toMatchObject({
      head: sent,
      baseSha: sent,
      baseBranch: "main",
      workingBranch: "specfoundry/run-1",
    });
    expect(await checkOut(spec)).toMatchObject({ head: later, baseSha: later });
  });

  test("is still that commit after the branch was rewritten, if the git host kept it", async () => {
    const repo = createRepo();
    repo.commit("one");
    const sent = repo.commit("two");
    repo.push("main");
    git(repo.local, "reset", "--quiet", "--hard", "HEAD~1");
    repo.commit("rewritten");
    repo.push("--force", "main");
    git(repo.remote, "config", "uploadpack.allowAnySHA1InWant", "true");
    // A plain path would be copied whole, so the commit would be there without being fetched.
    const spec = { cloneUrl: `file://${repo.remote}`, baseBranch: "main", commit: sent };
    expect(await checkOut(spec)).toMatchObject({ head: sent, baseSha: sent });
  });

  test("says when the commit or the branch was never pushed", async () => {
    const repo = createRepo();
    repo.commit("one");
    repo.push("main");
    const unpushed = repo.commit("two");
    const spec = { cloneUrl: repo.remote };
    await expect(checkOut({ ...spec, baseBranch: "main", commit: unpushed })).rejects.toThrow(
      `The repository doesn't have commit ${unpushed.slice(0, 7)}. Push it to 'main', then start again.`,
    );
    await expect(checkOut({ ...spec, baseBranch: "feature/new" })).rejects.toThrow(
      "The repository has no branch called 'feature/new'. Push it first, or choose another one.",
    );
  });

  test("is the default branch when nobody chose one, and the pull request goes there too", async () => {
    const repo = createRepo("master");
    const head = repo.commit("one");
    repo.push("master");
    // Runs save "main" when no branch was chosen.
    for (const baseBranch of [undefined, "main"]) {
      expect(await checkOut({ cloneUrl: repo.remote, ...(baseBranch ? { baseBranch } : {}) })).toMatchObject({
        head,
        baseBranch: "master",
      });
    }
    await expect(checkOut({ cloneUrl: repo.remote, baseBranch: "main", commit: head })).rejects.toThrow(
      "no branch called 'main'",
    );
  });

  test.each([
    ["a short commit", { baseBranch: "main", commit: "abc1234" }, "full commit id"],
    ["an option for git", { baseBranch: "main", commit: `--upload-pack=${"a".repeat(26)}` }, "full commit id"],
    ["a commit without its branch", { commit: "a".repeat(40) }, "also needs 'repo.baseBranch'"],
  ])("refuses %s before anything starts", async (_, start, message) => {
    const { stateStore, call } = startServer();
    const body = { prompt: "Do it", repo: { owner: "acme", name: "shop", ...start } };
    for (const path of ["/api/tasks?sync=false", "/api/v1/runs"]) {
      const { status, data } = await call<{ error: string }>(path, { as: "alice", body });
      expect(status).toBe(400);
      expect(data.error).toContain(message);
    }
    expect(await stateStore.listTasks()).toEqual([]);
    expect(await stateStore.listRuns()).toEqual([]);
  });
});
