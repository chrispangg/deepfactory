import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  FactorySource,
  HarnessAdapter,
  RunRecord,
  RunRepoSpec,
  SandboxAllocateRequest,
  SandboxHandle,
  SandboxLimits,
} from "@deepagentsdk/factory-protocol";
import {
  type BlueprintLeafStage,
  type BlueprintScopeStage,
  type CompiledFactory,
  compileFactory,
  type ResolvedBlueprintStage,
} from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  buildMultiAgentSystemPromptHint,
  CloudAgentRunEngine,
  GitHubCodeForgeAdapter,
  LlmBlueprintEvaluator,
  OpenAIChatClient,
  parseRunLimits,
  parseRuntimeYaml,
  RunWorkerPool,
} from "../src/index.ts";
import { allowRepoFactories } from "./allow-repo-factories.ts";
import { LimitedSandbox } from "../src/limited-sandbox.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const SOURCE: FactorySource = { codeForge: "github", owner: "acme", name: "shop", branch: "main", commit: "abc" };

/** The factory of the repo at `SOURCE`. */
const REPO_FACTORY = {
  name: "shop",
  foreman: "lead",
  workers: {
    lead: {
      name: "lead",
      role: "foreman",
      prompt: "Lead the work.",
      execution: { kind: "harness", harness: { type: "shell", model: "none" } },
      secrets: [],
      mcpServers: {},
      requiredRepos: [],
      skills: [],
      hooks: [],
      networkPolicy: null,
      spawnableBy: [],
    },
  },
  runners: {},
  scorers: {},
} as unknown as CompiledFactory;
/** What a run of the server's own factory (`undefined`) or a repo's needs. */
const from = (definitionSource?: FactorySource) => (definitionSource ? { definitionSource, factory: REPO_FACTORY } : {});

/** Runs its prompt as a shell script. */
const SHELL: HarnessAdapter = {
  type: "shell",
  callsNoModel: true,
  sessionStatePaths: [],
  buildStagedFiles: ({ systemPrompt }) => ({ "/run/factory/prompt.md": systemPrompt }),
  buildCommand: ({ prompt }) => ({ cmd: ["sh", "-c", prompt], env: {} }),
  parseOutputLine: () => null,
};

class WatchedSandbox extends LocalSandboxProvider {
  readonly requests: SandboxAllocateRequest[] = [];
  readonly stopped: string[] = [];
  open = 0;
  most = 0;

  override async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    this.requests.push(req);
    this.most = Math.max(this.most, ++this.open);
    return super.allocate(req);
  }
  async stopProcesses(handle: SandboxHandle): Promise<void> {
    this.stopped.push(handle.runId);
  }
  override async release(handle: SandboxHandle): Promise<void> {
    this.open--;
    await super.release(handle);
  }
}

function setUp(options: { limits?: Partial<SandboxLimits>; concurrency?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-limits-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const sandbox = new WatchedSandbox({ baseTempDir: join(dir, "sandboxes") });
  const adapters = {
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: sandbox,
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: "token" } }),
    codeForges: {
      github: new GitHubCodeForgeAdapter({
        webBaseUrl: pathToFileURL(dir).href,
        secretProvider: new EnvSecretProvider({ env: {} }),
      }),
    },
    repoFactories: allowRepoFactories(dir, { secrets: { NPM_READ_TOKEN: "token" }, repos: [SOURCE] }),
    harnesses: { shell: SHELL },
    forceHarnessType: "shell",
  };
  const engine = new CloudAgentRunEngine({ ...adapters, ...options });
  const folder = join(dir, "acme", "shop.git");
  const git = (...args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@b.c", ...args], { cwd: folder });
    if (exitCode !== 0) throw new Error(stderr.toString());
  };
  mkdirSync(folder, { recursive: true });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  const repo: RunRepoSpec = { codeForge: "github", owner: "acme", name: "shop" };
  const enqueue = async (prompt: string, definitionSource?: FactorySource, parentRunId?: string) =>
    (await engine.enqueueRun({ prompt, ...from(definitionSource), parentRunId })).run.id;
  return { engine, stateStore, sandbox, enqueue, repo, adapters };
}

const buildStage = (name: string): BlueprintLeafStage => ({
  kind: "leaf",
  name,
  worker: "implementer",
  prompt: "true",
  gates: [],
  to: [{ stage: "end" }],
});

/** A factory whose Blueprint is these stages, all at the same time. */
function buildParallelFactory(stages: ResolvedBlueprintStage[]): CompiledFactory {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("The sample factory doesn't compile");
  const names = stages.map(({ name }) => name);
  const linked = stages.map((stage, index) => ({ ...stage, to: [{ stage: names[index + 1] ?? "end" }] }));
  return {
    ...compiled.factory,
    scorers: {},
    blueprint: {
      worker: "foreman",
      start: [{ stage: names[0]! }],
      stages: Object.fromEntries(linked.map((stage) => [stage.name, stage])),
      parallel: [names],
      stageIndex: Object.fromEntries(
        stages.map(({ name, worker, kind }) => [name, { scopePath: [], worker, kind }]),
      ),
    },
  };
}

async function waitUntil(isTrue: () => unknown): Promise<void> {
  const end = Date.now() + 5_000;
  while (!(await isTrue())) {
    if (Date.now() > end) throw new Error("Waited too long.");
    await Bun.sleep(5);
  }
}

describe("a run", () => {
  test("gets this server's limits, and says whose factory it follows", async () => {
    const { engine, sandbox, enqueue } = setUp({ limits: { diskGb: 5 } });
    await engine.executeRun(await enqueue("true"));
    await engine.executeRun(await enqueue("true", SOURCE));
    const limits = { vcpus: 2, memoryGb: 4, diskGb: 5, hours: 2 };
    expect(sandbox.requests).toMatchObject([
      { isServerFactory: true, limits },
      { isServerFactory: false, limits },
    ]);
  });

  test("of a Blueprint stage follows the same factory as its task", async () => {
    const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
    if (!compiled.ok) throw new Error("The sample factory doesn't compile");
    const { engine, sandbox, stateStore, adapters } = setUp();
    const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine: engine });
    const task = await orchestrator.startTask(compiled.factory, { prompt: "true", definitionSource: SOURCE });
    await orchestrator.runUntilBlocked(task.id);
    expect(sandbox.requests[0]).toMatchObject({ isServerFactory: false });
    expect((await stateStore.listRuns({}))[0]).toMatchObject({ definitionSource: SOURCE });
  });

  test("of a Blueprint stage keeps its place in line, however slow the database is", async () => {
    const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
    if (!compiled.ok) throw new Error("The sample factory doesn't compile");
    const { engine, stateStore } = setUp({ concurrency: 1 });
    const first = (await engine.enqueueRun({ prompt: "true" })).run;
    const second = (await engine.enqueueRun({ prompt: "true" })).run;
    const getRun = stateStore.getRun.bind(stateStore);
    stateStore.getRun = async (id) => {
      if (id === first.id) await Bun.sleep(50);
      return getRun(id);
    };
    const started: string[] = [];
    const execute = (run: RunRecord) =>
      engine.executeStage(run, "test", {
        factoryOverride: compiled.factory,
        beforeStart: async () => void started.push(run.id),
      });
    await Promise.all([execute(first), execute(second)]);
    expect(started).toEqual([first.id, second.id]);
  });

  // Each answer takes half as long as the one before it, so stages that don't wait for each other swap.
  test.each([
    ["the approvals", "listGatesForBlueprintRun", undefined],
    ["the runs", "listRunsForBlueprintRun", undefined],
    ["the runs", "listRunsForBlueprintRun", SOURCE],
    ["what the task used", "listRunTree", undefined],
    ["what the repo spent", "addRepoSpending", SOURCE],
    ["a stage's first events", "appendEvent", undefined],
  ] as const)("of stages at the same time starts in order while the database is slow with %s (%#)", async (_, method, definitionSource) => {
    const names = ["api", "page", "guide"];
    const factory = buildParallelFactory(names.map((name) => buildStage(name)));
    const { engine, stateStore, adapters } = setUp({ concurrency: 1 });
    const answer = stateStore[method].bind(stateStore) as (...args: unknown[]) => Promise<never>;
    let delayMs = 320;
    stateStore[method] = async (...args: unknown[]) => {
      await Bun.sleep((delayMs /= 2));
      return answer(...args);
    };
    const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine: engine });
    const { id } = await orchestrator.startTask(factory, { prompt: "true", definitionSource });
    expect((await orchestrator.runUntilBlocked(id)).task).toMatchObject({ status: "completed" });
    const runs = (await stateStore.listRunsForBlueprintRun(id)).filter(({ stageName }) => stageName);
    runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    expect(runs.map(({ stageName }) => stageName)).toEqual(names);
  });

  // The stages after a group wait until the model has said where the group begins.
  test.each([
    ["and keywords pick it instead", true, ["one", "page"]],
    ["and the group fails", false, ["page"]],
  ])("of a stage after a group starts when the model that picks the group's start hangs, %s", async (_, fallbackToDeterministic, expected) => {
    const group: BlueprintScopeStage = {
      kind: "scope",
      name: "api",
      worker: "implementer",
      gates: [],
      start: [{ stage: "one", when: "The database changes" }, { stage: "two" }],
      stages: { one: buildStage("one"), two: buildStage("two") },
      to: [],
    };
    const { engine, stateStore, adapters } = setUp({ concurrency: 1 });
    const model = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    cleanups.push(() => model.stop(true));
    const client = new OpenAIChatClient({ apiKey: "key", baseUrl: model.url.href });
    const evaluator = new LlmBlueprintEvaluator({ client, fallbackToDeterministic, timeoutMs: 100 });
    const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine: engine, evaluator });
    const factory = buildParallelFactory([group, buildStage("page")]);
    const { id } = await orchestrator.startTask(factory, { prompt: "The database changes" });
    await orchestrator.runUntilBlocked(id);
    const names = (await stateStore.listRunsForBlueprintRun(id)).flatMap(({ stageName }) => stageName ?? []);
    expect(names).toEqual(expected);
  });

  test("keeps its limits in the sandbox that opens a task's pull request", async () => {
    const { engine, sandbox, repo } = setUp({ limits: { diskGb: 5 } });
    for (const definitionSource of [undefined, SOURCE]) {
      const { id } = (await engine.enqueueRun({ prompt: "echo done > work.txt", repo, ...from(definitionSource) })).run;
      await engine.executeRun(id);
      sandbox.requests.length = 0;
      const stopHere = async () => {
        throw new Error("Not pushed.");
      };
      const options = { repo, blueprintRunId: "task", summary: "Done.", onBeforePush: stopHere, onPushStarted: stopHere };
      await expect(engine.openPullRequest(id, options)).rejects.toThrow("Not pushed.");
      expect(sandbox.requests).toMatchObject([
        { isServerFactory: !definitionSource, limits: { vcpus: 2, memoryGb: 4, diskGb: 5, hours: 2 } },
      ]);
    }
  });

  describe("of a stage that worked at the same time as another", () => {
    async function setUpMerge(definitionSource?: FactorySource) {
      const { engine, sandbox, stateStore, repo } = setUp({ limits: { diskGb: 5 } });
      const branches: Array<{ stage: string; run: RunRecord }> = [];
      for (const stage of ["api", "page"]) {
        const { id } = (await engine.enqueueRun({ prompt: `echo done > ${stage}.txt`, repo, ...from(definitionSource) })).run;
        await engine.executeRun(id);
        branches.push({ stage, run: (await stateStore.getRun(id))! });
      }
      sandbox.requests.length = 0;
      const factory = { name: "test", workers: {}, runners: {}, scorers: {} } as unknown as CompiledFactory;
      return { sandbox, merge: () => engine.mergeStages({ factory, repo, blueprintRunId: "task", branches }) };
    }

    test("keeps its limits in the sandbox that merges their work", async () => {
      for (const definitionSource of [undefined, SOURCE]) {
        const { sandbox, merge } = await setUpMerge(definitionSource);
        expect(await merge()).toMatchObject({ conflicts: [], gitOutcome: { filesChanged: 2 } });
        expect(sandbox.requests).toMatchObject([
          { isServerFactory: !definitionSource, limits: { vcpus: 2, memoryGb: 4, diskGb: 5, hours: 2 } },
        ]);
      }
    });

    test("isn't merged by halves when that sandbox reaches a limit", async () => {
      const { sandbox, merge } = await setUpMerge();
      const merged = merge();
      await waitUntil(() => sandbox.requests.length > 0);
      sandbox.requests[0]!.onDiskLimit!("This run used more than 5 GB of disk.");
      await expect(merged).rejects.toThrow("This run used more than 5 GB of disk.");
      expect(sandbox.open).toBe(0);
    });
  });

  test("ends at its time limit, with its work saved", async () => {
    const { engine, sandbox, stateStore, repo } = setUp({ limits: { hours: 2 / 3600 } });
    const prompt = "echo done > work.txt; exec sleep 30";
    const { id } = (await engine.enqueueRun({ prompt, repo })).run;
    const run = await engine.executeRun(id);
    expect(run).toMatchObject({ status: "failed", errorCode: "TIME_LIMIT_REACHED" });
    expect(run.errorMessage).toContain("the most a run may take on this server");
    expect(sandbox.stopped).toEqual([id]);
    expect(run.workspaceSnapshotKey).toBeTruthy();
    const errors = (await stateStore.listEvents({ runId: id })).filter(({ event }) => event.kind === "error");
    expect(errors).toMatchObject([{ event: { code: "TIME_LIMIT_REACHED", fatal: true } }]);

    // The next reply starts with that work, and with all of its time.
    await engine.submitFollowUp(id, { content: "grep done work.txt" }, { deferWake: true });
    expect(await engine.executeRun(id)).toMatchObject({ status: "succeeded" });
  }, 20_000);

  test("ends when its sandbox uses too much disk", async () => {
    const { engine, sandbox, enqueue } = setUp();
    const id = await enqueue("exec sleep 30");
    const ended = engine.executeRun(id);
    await waitUntil(() => sandbox.requests.length > 0);
    await Bun.sleep(200);
    sandbox.requests[0]!.onDiskLimit!("This run used more than 10 GB of disk.");
    expect(await ended).toMatchObject({
      status: "failed",
      errorCode: "DISK_LIMIT_REACHED",
      errorMessage: "This run used more than 10 GB of disk.",
    });
  }, 20_000);
});

test("a sandbox past its limit is removed even if nobody gives it back", async () => {
  const sandbox = new WatchedSandbox();
  const reached: string[] = [];
  const limits = { vcpus: 2, memoryGb: 4, diskGb: 10, hours: 0.05 / 3600 };
  const target = { providerId: "local", runnerName: "default", runnerHash: "x", targetRef: "local" };
  await LimitedSandbox.allocate(
    sandbox,
    { runId: "stuck", target, env: {} },
    { limits, onLimit: ({ code }) => reached.push(code), saveMs: 50 },
  );
  await waitUntil(() => sandbox.open === 0);
  expect(reached).toEqual(["TIME_LIMIT_REACHED"]);
  expect(sandbox.stopped).toEqual(["stuck"]);
});

describe("runs of one repo", () => {
  const LONG = "exec sleep 30";

  test("take half of the places, however they start, and leave the rest to others", async () => {
    const { engine, sandbox, stateStore, enqueue } = setUp({ concurrency: 4 });
    const pool = new RunWorkerPool({ engine, stateStore, pollIntervalMs: 10 });
    const own: string[] = [];
    for (const owner of ["acme", "Acme", "ACME"]) own.push(await enqueue(LONG, { ...SOURCE, owner }));
    pool.start();
    await waitUntil(() => sandbox.open === 2);

    const { run } = await engine.enqueueRun({ prompt: LONG, ...from(SOURCE) }, { deferWake: true });
    const direct = engine.executeRun(run.id);
    await Bun.sleep(200);
    expect(sandbox.open).toBe(2);

    const others = [await enqueue(LONG, { ...SOURCE, name: "other" }), await enqueue(LONG)];
    await waitUntil(() => sandbox.open === 4);
    expect(sandbox.requests.slice(2).map((req) => req.runId).sort()).toEqual(others.sort());

    await engine.cancelRun(run.id);
    expect(await direct).toMatchObject({ status: "cancelled" });
    pool.stop();
    await Promise.all([...own, ...others].map((id) => engine.cancelRun(id)));
    await waitUntil(() => sandbox.open === 0);
    expect(sandbox.most).toBe(4);
  }, 20_000);
});

describe("child runs of a repo's factory", () => {
  test("are ten at most for each request, even when asked for at once", async () => {
    const { engine, enqueue } = setUp();
    const parent = await enqueue("true", SOURCE);
    const spawnMany = async () =>
      (await Promise.allSettled(Array.from({ length: 13 }, () => enqueue("true", undefined, parent)))).filter(
        ({ status }) => status === "fulfilled",
      ).length;
    expect(await spawnMany()).toBe(10);
    await expect(enqueue("true", undefined, parent)).rejects.toThrow("This task has started 10 child runs");

    await engine.executeRun(parent);
    await engine.submitFollowUp(parent, { content: "sleep 1" }, { deferWake: true });
    const reply = engine.executeRun(parent);
    await Bun.sleep(300);
    expect(await spawnMany()).toBe(10);
    await reply;
  }, 30_000);

  test("can't start their own, and are told so", async () => {
    const { engine, sandbox, enqueue } = setUp();
    const parent = await enqueue("true", SOURCE);
    const child = await enqueue("true", undefined, parent);
    await expect(enqueue("true", undefined, child)).rejects.toThrow("can't start child runs of its own");
    await expect(engine.spawnChildRun(child, { prompt: "true" })).rejects.toThrow("can't start child runs of its own");
    expect(sandbox.requests).toEqual([]);
    expect(buildMultiAgentSystemPromptHint(child, { maxChildRuns: 0 })).not.toContain("spawn_child_run");
    expect(buildMultiAgentSystemPromptHint(parent, { maxChildRuns: 10 })).toContain("at most 10 child runs");
  });

  test("don't have these limits in the server's own factory", async () => {
    const { enqueue } = setUp();
    const parent = await enqueue("true");
    for (let i = 0; i < 12; i++) await enqueue("true", undefined, parent);
    await enqueue("true", undefined, await enqueue("true", undefined, parent));
  });
});

describe("the limits in runtime.yaml", () => {
  const read = (limits: string) =>
    parseRuntimeYaml(
      `state: { provider: sqlite }\nartifacts: { provider: local-fs }\nsecrets: { provider: env }\nsandbox: { provider: docker }\n${limits}`,
    ).limits;

  test("are read, and empty ones are left to the defaults", () => {
    expect(read("")).toEqual({});
    expect(read('limits: { vcpus: 1.5, memoryGb: "3", hours: "" }')).toEqual({ vcpus: 1.5, memoryGb: 3 });
  });

  test("fail when they're misspelt or no limit at all", () => {
    expect(() => read("limits: { memory: 4 }")).toThrow("unknown setting: 'limits.memory'");
    expect(() => read("limits: 5")).toThrow("must be a mapping");
    for (const hours of [0, -1, "two", Infinity]) {
      expect(() => parseRunLimits({ hours })).toThrow("must be a number above 0");
    }
  });
});
