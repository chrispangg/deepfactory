import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { HarnessCommandRequest, HarnessCommandSpec } from "@deepagentsdk/factory-protocol";
import {
  buildRepoFactoryLimits,
  confineRepoFactory,
  ControlPlaneEventBus,
  GitHubCodeForgeAdapter,
  loadRuntimeProfile,
  PiHarnessAdapter,
  resolveEnvironmentAuth,
  startControlPlaneServer,
  CloudAgentRunEngine,
  BlueprintOrchestrator,
} from "@deepagentsdk/factory-core";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { runCli } from "../src/cli.ts";
import { resolveFactoryDir } from "../src/factory-dir.ts";
import { bootstrapRuntime, resolveEffectiveRuntimeProfile } from "../src/runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const ROOT_FACTORY = resolve(REPO_ROOT, "factory");
const SAMPLE_FACTORY = resolve(REPO_ROOT, "examples/sample-factory");

const tempDirs: string[] = [];

function makeTempDir(prefix = "deepfactory-default-factory-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

/** Mock harness whose review stage asks for one revise pass before approving. */
class ReviewLoopHarness extends MockHarnessAdapter {
  private reviewVisits = 0;

  override buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const stage = /^Blueprint Stage: (.+)$/m.exec(req.prompt)?.[1]?.trim();
    if (stage !== "review") return super.buildCommand(req);
    this.reviewVisits += 1;
    const text =
      this.reviewVisits === 1
        ? "The reviewer returned Verdict: revise: add the missing docs page and rerun the required check."
        : "The reviewer returned Verdict: approved: required checks pass.";
    const events = [
      { kind: "session_init", sessionId: "mock-session-1", harnessType: this.type },
      { kind: "assistant_text", text },
      { kind: "usage", usage: { inputTokens: 100, outputTokens: 40 } },
      { kind: "run_completed", status: "succeeded", summary: text },
    ];
    const payload = events.map((event) => JSON.stringify(event)).join("\n");
    return {
      cmd: ["sh", "-c", `printf '%s\\n' '${payload.replaceAll("'", "'\\''")}'`],
      env: { ...req.authEnv },
    };
  }
}

describe("self-hosting root factory/", () => {
  test("compiles and validates cleanly under Open Factory Spec v0.2.0 with chrispangg/deepfactory", () => {
    const result = compileFactory(ROOT_FACTORY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.diagnostics).toEqual([]);
    expect(result.factory.schemaVersion).toBe("0.2.0");
    expect(result.factory.name).toBe("deepfactory");
    expect(result.factory.foreman).toBe("foreman");
    expect(Object.keys(result.factory.workers).sort()).toEqual([
      "foreman",
      "implementer",
      "reviewer",
    ]);
    expect(result.factory.workers.foreman?.role).toBe("foreman");
    expect(result.factory.workers.implementer?.role).toBe("implement");
    expect(result.factory.workers.reviewer?.role).toBe("verify");
    expect(result.factory.skills.map((skill) => skill.name)).toEqual([
      "deepfactory-conventions",
      "sandbox-tooling",
      "workflow-planning",
    ]);
    expect(result.factory.workers.foreman?.skills.map((skill) => skill.name)).toContain(
      "workflow-planning",
    );
    expect(result.factory.workers.foreman?.prompt).toContain("Dynamic workflows (standalone Agent Runs)");
    expect(result.factory.workers.foreman?.prompt).toContain("run_workflow");
    expect(result.factory.workers.foreman?.prompt).toContain("wait_for_workflow");
    expect(result.factory.workers.foreman?.prompt).toContain("graph?");
    expect(result.factory.skills.find((skill) => skill.name === "workflow-planning")?.content).toContain(
      "Plan Graph Metadata",
    );
    expect(result.factory.skills.find((skill) => skill.name === "workflow-planning")?.content).toContain(
      "nodeId",
    );

    for (const worker of Object.values(result.factory.workers)) {
      expect(worker.execution).toMatchObject({
        kind: "harness",
        harness: {
          type: "pi",
          model: "deepseek/deepseek-flash",
          auth: { source: "environment" },
        },
      });
    }
    // The implementer asks for more reasoning than the shared workerDefaults give.
    expect(result.factory.workers.implementer!.execution).toMatchObject({
      kind: "harness",
      harness: { reasoningLevel: "high" },
    });
    expect(result.factory.workers.foreman!.execution).toMatchObject({
      kind: "harness",
      harness: { reasoningLevel: "medium" },
    });
    expect(result.factory.workers.reviewer!.execution).toMatchObject({
      kind: "harness",
      harness: { reasoningLevel: "medium" },
    });

    expect(result.factory.scorers).toEqual({});
    expect(result.factory.automations).toEqual({});
    expect(result.factory.webhooks).toEqual({});
    expect(result.factory.mcpServers).toEqual({});
    expect(result.factory.secrets).toEqual([]);
    expect(result.factory.coordinator).toEqual({
      defaultDispatch: "blueprint",
      workers: ["implementer", "reviewer"],
      boardColumns: ["queued", "in_progress", "needs_you", "in_review", "done"],
    });
    expect(result.factory.networkPolicy?.allowedHosts).toContain("api.deepseek.com");
    expect(result.factory.networkPolicy?.allowedHosts).not.toContain("openrouter.ai");
    expect(result.factory.networkPolicy?.allowedHosts).not.toContain("api.anthropic.com");
    expect(result.factory.networkPolicy?.allowedHosts).not.toContain("api.openai.com");
    expect(result.factory.networkPolicy?.allowedHosts).not.toContain("generativelanguage.googleapis.com");

    expect(result.factory.repositories).toEqual([
      { codeForge: "github", owner: "chrispangg", name: "deepfactory", deferred: false },
    ]);

    const github = new GitHubCodeForgeAdapter({
      secretProvider: new EnvSecretProvider({ env: {} }),
    });
    const repo = result.factory.repositories[0]!;
    expect(github.getCloneUrl(repo.owner, repo.name)).toBe(
      "https://github.com/chrispangg/deepfactory.git",
    );

    expect(result.factory.blueprint).toBeDefined();
    expect(result.factory.blueprint!.start).toEqual([{ stage: "implement" }]);
    expect(Object.keys(result.factory.blueprint!.stageIndex).sort()).toEqual([
      "handoff",
      "implement",
      "review",
    ]);
    expect(result.factory.blueprint!.stageIndex.implement?.worker).toBe("implementer");
    expect(result.factory.blueprint!.stageIndex.review?.worker).toBe("reviewer");
    expect(result.factory.blueprint!.stageIndex.handoff?.worker).toBe("foreman");
    for (const stage of Object.values(result.factory.blueprint!.stages)) {
      expect(stage.gates).toEqual([]);
    }
    expect(result.factory.blueprint!.stages.review!.to.map((edge) => edge.stage)).toEqual([
      "handoff",
      "implement",
    ]);
  });

  test("passes repo-factory confinement limits cleanly with zero problems or notices", () => {
    const compiled = compileFactory(ROOT_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const limits = buildRepoFactoryLimits({
      agents: ["claude-code", "codex", "gemini-cli", "opencode", "pi", "mock"],
      cloneUrl: "https://github.com/chrispangg/deepfactory.git",
      serverFactory: compiled.factory,
    });
    const confined = confineRepoFactory(
      compiled.factory,
      { codeForge: "github", owner: "chrispangg", name: "deepfactory" },
      limits,
    );
    expect(confined.ok).toBe(true);
    if (confined.ok) {
      expect(confined.notices).toEqual([]);
    }
  });

  test("loads factory/runtime.yaml cleanly with Foreman, DeepSeek Flash LLM, and env-var overrides", async () => {
    const profile = loadRuntimeProfile(join(ROOT_FACTORY, "runtime.yaml"), { env: {} });
    expect(profile.coordinator?.enabled).toBe(true);
    expect(profile.coordinator?.executionMode).toBe("direct");
    expect(profile.llm).toEqual({
      provider: "openai",
      model: "deepseek-flash",
      apiKeySecret: "DEEPSEEK_API_KEY",
      baseUrl: "https://api.deepseek.com",
    });
    expect(profile.state.provider).toBe("sqlite");
    expect(profile.secrets.provider).toBe("env");
    expect(profile.limits?.vcpus).toBe(2);
    expect(profile.limits?.memoryGb).toBe(3);

    const pi = new PiHarnessAdapter();
    const authEnv = resolveEnvironmentAuth(pi, undefined, { DEEPSEEK_API_KEY: "deepseek-test-key-0123" });
    expect(authEnv).toEqual({ DEEPSEEK_API_KEY: "deepseek-test-key-0123" });
    const routes = await pi.findModelRoutes({
      env: authEnv,
      model: "deepseek/deepseek-flash",
      run: async () => "",
    });
    expect(routes).toEqual([
      {
        id: "deepseek",
        api: "openai",
        upstream: "https://api.deepseek.com",
        keyName: "DEEPSEEK_API_KEY",
      },
    ]);

    const overridden = loadRuntimeProfile(join(ROOT_FACTORY, "runtime.yaml"), {
      env: {
        DEEPFACTORY_SANDBOX: "local",
        DEEPFACTORY_HARNESS: "mock",
        DEEPFACTORY_LLM_PROVIDER: "heuristic",
        DEEPFACTORY_PORT: "4455",
        DEEPFACTORY_COORDINATOR_MODE: "sandbox",
      },
    });
    expect(overridden.sandbox.provider).toBe("local");
    expect(overridden.harnesses?.defaultOverride).toBe("mock");
    expect(overridden.llm?.provider).toBe("heuristic");
    expect(overridden.server?.port).toBe(4455);
    expect(overridden.coordinator?.executionMode).toBe("sandbox");
  });

  test("resolveEffectiveRuntimeProfile auto-loads factory/runtime.yaml unless overridden or DATABASE_URL is set", () => {
    const auto = resolveEffectiveRuntimeProfile({
      factoryDir: ROOT_FACTORY,
      env: {},
    });
    expect(auto.coordinator?.enabled).toBe(true);
    expect(auto.state.provider).toBe("sqlite");

    const withDbUrl = resolveEffectiveRuntimeProfile({
      factoryDir: ROOT_FACTORY,
      env: { DATABASE_URL: "postgres://user:pass@localhost:5432/deepfactory" },
    });
    expect(withDbUrl.state.provider).toBe("postgres");

    const withExplicitRuntime = resolveEffectiveRuntimeProfile({
      factoryDir: ROOT_FACTORY,
      runtimePath: resolve(REPO_ROOT, "examples/runtime.local.yaml"),
      env: {},
    });
    expect(withExplicitRuntime.coordinator).toBeUndefined();

    const withLegacyEnvRuntime = resolveEffectiveRuntimeProfile({
      factoryDir: ROOT_FACTORY,
      env: { SPECFOUNDRY_RUNTIME: resolve(REPO_ROOT, "examples/runtime.local.yaml") },
    });
    expect(withLegacyEnvRuntime.coordinator).toBeUndefined();
  });

  test("resolveFactoryDir precedence: explicit > DEEPFACTORY_FACTORY_DIR > SPECFOUNDRY_FACTORY_DIR > ./factory.yaml > ./factory/factory.yaml", () => {
    const root = makeTempDir();
    const childFactory = join(root, "factory");
    const customFactory = join(root, "custom");
    const legacyFactory = join(root, "legacy");
    mkdirSync(childFactory, { recursive: true });
    writeFileSync(join(childFactory, "factory.yaml"), 'schemaVersion: "0.2.0"\n');

    // No explicit or env -> resolves <cwd>/factory
    expect(resolveFactoryDir({ cwd: root, env: {} })).toBe(childFactory);

    // If cwd itself has factory.yaml -> resolves cwd directly
    const directRoot = makeTempDir();
    writeFileSync(join(directRoot, "factory.yaml"), 'schemaVersion: "0.2.0"\n');
    expect(resolveFactoryDir({ cwd: directRoot, env: {} })).toBe(directRoot);

    // SPECFOUNDRY_FACTORY_DIR wins over default ./factory
    expect(
      resolveFactoryDir({
        cwd: root,
        env: { SPECFOUNDRY_FACTORY_DIR: legacyFactory },
      }),
    ).toBe(legacyFactory);

    // DEEPFACTORY_FACTORY_DIR wins over SPECFOUNDRY_FACTORY_DIR
    expect(
      resolveFactoryDir({
        cwd: root,
        env: {
          DEEPFACTORY_FACTORY_DIR: customFactory,
          SPECFOUNDRY_FACTORY_DIR: legacyFactory,
        },
      }),
    ).toBe(customFactory);

    // Explicit arg (--factory / --dir / positional) wins over env vars
    expect(
      resolveFactoryDir({
        cwd: root,
        explicit: SAMPLE_FACTORY,
        env: {
          DEEPFACTORY_FACTORY_DIR: customFactory,
          SPECFOUNDRY_FACTORY_DIR: legacyFactory,
        },
      }),
    ).toBe(SAMPLE_FACTORY);

    // Empty dir without factory.yaml falls back to cwd
    const empty = makeTempDir();
    expect(resolveFactoryDir({ cwd: empty, env: {} })).toBe(empty);
  });

  test("CLI defaults to root factory/ while --factory-dir, --dir, positional, and env overrides still win", async () => {
    const prevNew = process.env.DEEPFACTORY_FACTORY_DIR;
    const prevOld = process.env.SPECFOUNDRY_FACTORY_DIR;
    delete process.env.DEEPFACTORY_FACTORY_DIR;
    delete process.env.SPECFOUNDRY_FACTORY_DIR;

    try {
      const def = await captureCli(["validate", "--json"]);
      expect(def.code).toBe(0);
      expect(JSON.parse(def.stdout).factoryName).toBe("deepfactory");

      const viaFactoryFlag = await captureCli(["validate", "--factory-dir", SAMPLE_FACTORY, "--json"]);
      expect(viaFactoryFlag.code).toBe(0);
      expect(JSON.parse(viaFactoryFlag.stdout).factoryName).toBe("acme-engineering");

      const viaDirFlag = await captureCli(["validate", "--dir", SAMPLE_FACTORY, "--json"]);
      expect(viaDirFlag.code).toBe(0);
      expect(JSON.parse(viaDirFlag.stdout).factoryName).toBe("acme-engineering");

      const viaPositional = await captureCli(["validate", SAMPLE_FACTORY, "--json"]);
      expect(viaPositional.code).toBe(0);
      expect(JSON.parse(viaPositional.stdout).factoryName).toBe("acme-engineering");

      process.env.SPECFOUNDRY_FACTORY_DIR = SAMPLE_FACTORY;
      const viaLegacyEnv = await captureCli(["validate", "--json"]);
      expect(viaLegacyEnv.code).toBe(0);
      expect(JSON.parse(viaLegacyEnv.stdout).factoryName).toBe("acme-engineering");

      process.env.DEEPFACTORY_FACTORY_DIR = ROOT_FACTORY;
      const viaNewEnv = await captureCli(["validate", "--json"]);
      expect(viaNewEnv.code).toBe(0);
      expect(JSON.parse(viaNewEnv.stdout).factoryName).toBe("deepfactory");

      // Explicit --factory-dir beats DEEPFACTORY_FACTORY_DIR
      const explicitWins = await captureCli(["validate", "--factory-dir", SAMPLE_FACTORY, "--json"]);
      expect(explicitWins.code).toBe(0);
      expect(JSON.parse(explicitWins.stdout).factoryName).toBe("acme-engineering");
    } finally {
      if (prevNew === undefined) delete process.env.DEEPFACTORY_FACTORY_DIR;
      else process.env.DEEPFACTORY_FACTORY_DIR = prevNew;
      if (prevOld === undefined) delete process.env.SPECFOUNDRY_FACTORY_DIR;
      else process.env.SPECFOUNDRY_FACTORY_DIR = prevOld;
    }
  });

  test("Control Plane serves root factory/ with chrispangg/deepfactory as a selectable repo and Foreman enabled", async () => {
    const tmp = makeTempDir();
    const compiled = compileFactory(ROOT_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const rt = await bootstrapRuntime({
      factoryDir: ROOT_FACTORY,
      env: {},
      overrides: {
        dbPath: join(tmp, "state.db"),
        artifactsDir: join(tmp, "artifacts"),
        sandbox: "local",
        harness: "mock",
        host: "127.0.0.1",
        port: 0,
      },
    });

    const eventBus = new ControlPlaneEventBus();
    const runEngine = new CloudAgentRunEngine({
      limits: rt.profile.limits,
      factory: compiled.factory,
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      sandboxProvider: rt.sandboxProvider,
      secretProvider: rt.secretProvider,
      repoFactories: rt.repoFactories,
      harnesses: rt.harnesses,
      codeForges: rt.codeForges,
      forceHarnessType: rt.forceHarnessType,
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      sandboxProvider: rt.sandboxProvider,
      secretProvider: rt.secretProvider,
      harnesses: rt.harnesses,
      codeForges: rt.codeForges,
      forceHarnessType: rt.forceHarnessType,
      runEngine,
      evaluator: rt.evaluator,
      scorerEngine: rt.scorerEngine,
    });

    const server = startControlPlaneServer({
      factory: compiled.factory,
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      orchestrator,
      runEngine,
      eventBus,
      host: "127.0.0.1",
      port: 0,
      enableCoordinator: rt.profile.coordinator?.enabled === true,
    });

    try {
      const factoryRes = await fetch(`${server.url}/api/factory`);
      expect(factoryRes.status).toBe(200);
      const factoryPayload = (await factoryRes.json()) as {
        factory: {
          name: string;
          foreman: string;
          repositories: Array<{ codeForge: string; owner: string; name: string; deferred?: boolean }>;
        };
      };
      expect(factoryPayload.factory.name).toBe("deepfactory");
      expect(factoryPayload.factory.foreman).toBe("foreman");
      expect(factoryPayload.factory.repositories).toEqual([
        { codeForge: "github", owner: "chrispangg", name: "deepfactory", deferred: false },
      ]);

      const versionRes = await fetch(`${server.url}/api/version`);
      expect(versionRes.status).toBe(200);
      const versionPayload = (await versionRes.json()) as { features: string[] };
      expect(versionPayload.features).toContain("foreman");

      const workspacesRes = await fetch(`${server.url}/api/v1/workspaces`);
      expect(workspacesRes.status).toBe(200);
    } finally {
      server.stop();
      await rt.close();
    }
  });

  test("self-improvement Blueprint completes implement -> review -> handoff with mock harness and no human gates", async () => {
    const tmp = makeTempDir();
    const dbPath = join(tmp, "blueprint.db");
    const artifactsDir = join(tmp, "artifacts");

    const start = await captureCli([
      "run",
      "Improve CLI help output",
      "--harness",
      "mock",
      "--sandbox",
      "local",
      "--db",
      dbPath,
      "--artifacts",
      artifactsDir,
      "--json",
    ]);
    expect(start.code).toBe(0);
    const payload = JSON.parse(start.stdout) as {
      task: { id: string; status: string };
      openGates: Array<{ id: string; gateName: string }>;
    };
    expect(payload.task.status).toBe("completed");
    expect(payload.openGates).toEqual([]);

    const store = new SqliteStateStore(dbPath);
    try {
      const runs = await store.listRunsForBlueprintRun(payload.task.id);
      expect(runs.map((run) => `${run.stageName}:${run.workerName}`)).toEqual([
        "implement:implementer",
        "review:reviewer",
        "handoff:foreman",
      ]);
    } finally {
      store.close();
    }
  });

  test("implement -> review -> implement -> review -> handoff loop completes with no gates or scorer", async () => {
    const tmp = makeTempDir();
    const compiled = compileFactory(ROOT_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const store = new SqliteStateStore(join(tmp, "loop.db"));
    try {
      const orchestrator = new BlueprintOrchestrator({
        stateStore: store,
        artifactStore: new LocalFsArtifactStore(join(tmp, "artifacts")),
        sandboxProvider: new LocalSandboxProvider(),
        secretProvider: new EnvSecretProvider({ env: {} }),
        harnesses: { mock: new ReviewLoopHarness() },
        forceHarnessType: "mock",
      });
      const task = await orchestrator.startTask(compiled.factory, {
        prompt: "Loop through one review revise pass",
      });
      const outcome = await orchestrator.runUntilBlocked(task.id);
      expect(outcome.task.status).toBe("completed");
      expect(outcome.openGates).toEqual([]);
      expect(outcome.scores).toEqual([]);

      const runs = await store.listRunsForBlueprintRun(task.id);
      expect(runs.map((run) => `${run.stageName}:${run.workerName}`)).toEqual([
        "implement:implementer",
        "review:reviewer",
        "implement:implementer",
        "review:reviewer",
        "handoff:foreman",
      ]);

      const events = await store.listEvents({ blueprintRunId: task.id });
      const transitions = events.flatMap(({ event }) =>
        event.kind === "stage_transition" ? [`${event.fromStage}->${event.toStage}`] : [],
      );
      expect(transitions).toEqual([
        "implement->review",
        "review->implement",
        "implement->review",
        "review->handoff",
        "handoff->end",
      ]);
    } finally {
      store.close();
    }
  });
});
