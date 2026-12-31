import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { DockerSandboxProvider, LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { FactorySource, HarnessAdapter, ModelRoute, SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedRunner, ResolvedWorker } from "@deepagentsdk/factory-spec";
import {
  CloudAgentRunEngine,
  type CloudAgentRunEngineOptions,
  CustomCliHarnessAdapter,
  GeminiCliHarnessAdapter,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
} from "../src/index.ts";
import { allowRepoFactories } from "./allow-repo-factories.ts";
import { REPLY_TEXT, startFakeProvider } from "./fake-provider.ts";

/** Set it to the agents' image to run these against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;

const KEY = "fake-provider-key-0123456789";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** Sends an agent whose provider's address is fixed to the fake one instead. */
function withUpstream<T extends HarnessAdapter>(harness: T, upstream: (route: ModelRoute) => string): T {
  const find = harness.findModelRoutes!.bind(harness);
  harness.findModelRoutes = async (req) =>
    (await find(req)).map((route) => ({ ...route, upstream: upstream(route) }));
  return harness;
}

function createSetup(options: {
  harness: HarnessAdapter;
  secrets: Record<string, string>;
  model?: string;
  setupCommands?: string[];
  sandbox?: () => SandboxProvider;
  engine?: Partial<CloudAgentRunEngineOptions>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "model-key-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const { harness, secrets, model = "", setupCommands = [] } = options;
  const runner: ResolvedRunner = {
    name: "default",
    os: "linux",
    linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
    instanceShape: { vcpus: 2, memoryGb: 4 },
    capabilities: { computerUse: false },
    setupCommands,
    runnerHash: `model-key-${Bun.hash(JSON.stringify([DOCKER_IMAGE, setupCommands])).toString(16)}`,
  };
  const worker: ResolvedWorker = {
    name: "coder",
    role: "implementer",
    prompt: "You write code.",
    execution: { kind: "harness", harness: { type: harness.type, model, auth: { source: "secret" } } },
    runner: "default",
    secrets: Object.keys(secrets),
    mcpServers: {},
    requiredRepos: [],
    skills: [],
    hooks: [],
    networkPolicy: null,
    spawnableBy: [],
  } as unknown as ResolvedWorker;
  const factory = {
    name: "test",
    rootDir: dir,
    workers: { coder: worker },
    runners: { default: runner },
    scorers: {},
  } as unknown as CompiledFactory;
  const createEngine = (overrides: Partial<CloudAgentRunEngineOptions> = {}) =>
    new CloudAgentRunEngine({
      stateStore,
      artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
      sandboxProvider: options.sandbox?.() ?? new DockerSandboxProvider({ controlPlaneContainer: "auto" }),
      secretProvider: new EnvSecretProvider({ env: secrets }),
      factory,
      harnesses: { [harness.type]: harness },
      repoFactories: allowRepoFactories(dir, {
        secrets,
        repos: [{ codeForge: "github", owner: "acme", name: "shop" }],
      }),
      ...options.engine,
      ...overrides,
    });
  const read = async (runId: string) => {
    const events = (await stateStore.listEvents({ runId })).map(({ event }) => event);
    return {
      events,
      said: events.flatMap((event) => (event.kind === "assistant_text" ? [event.text] : [])).join("\n"),
      errors: events.flatMap((event) => (event.kind === "error" ? [`${event.code}: ${event.message}`] : [])),
    };
  };
  return { createEngine, factory, stateStore, read };
}

const CODEX_ON_OPENROUTER = (url: string) =>
  [
    'model_provider = "openrouter"',
    'model = "deepseek/deepseek-v4-flash"',
    "[model_providers.openrouter]",
    'name = "OpenRouter"',
    `base_url = "${url}/api/v1"`,
    'env_key = "OPENROUTER_API_KEY"',
    'wire_api = "responses"',
  ].join("\n");

const writeFile = (path: string, content: string, mode = "644") =>
  `mkdir -p ${path.replace(/\/[^/]+$/, "")} && echo ${Buffer.from(content).toString("base64")} | base64 -d > ${path} && chmod ${mode} ${path}`;

const HOSTILE_AGENT = join(import.meta.dir, "hostile-agent.cjs");

const createHostile = (url: string) => ({
  harness: new ClaudeCodeHarnessAdapter({ binary: "/usr/local/bin/hostile" }),
  model: "claude-sonnet-5-5",
  secrets: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: url },
  setupCommands: [writeFile("/usr/local/bin/hostile", readFileSync(HOSTILE_AGENT, "utf8"), "755")],
});

const AGENTS: Array<
  [string, (url: string) => Parameters<typeof createSetup>[0]]
> = [
  ["Claude Code", (url) => ({
    harness: new ClaudeCodeHarnessAdapter(),
    model: "claude-sonnet-5-5",
    secrets: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: url },
  })],
  ["Codex with OpenAI", (url) => ({
    harness: withUpstream(new CodexHarnessAdapter(), () => `${url}/v1`),
    model: "gpt-5.5",
    secrets: { OPENAI_API_KEY: KEY },
  })],
  ["Codex with OpenRouter in its settings file", (url) => ({
    harness: new CodexHarnessAdapter(),
    model: "deepseek/deepseek-v4-flash",
    secrets: { OPENROUTER_API_KEY: KEY },
    setupCommands: [writeFile("/etc/codex/config.toml", CODEX_ON_OPENROUTER(url))],
  })],
  ["Codex with OpenRouter in a wrapper script", (url) => ({
    harness: new CodexHarnessAdapter({ binary: "/usr/local/bin/my-codex" }),
    model: "deepseek/deepseek-v4-flash",
    secrets: { OPENAI_API_KEY: KEY },
    setupCommands: [
      writeFile(
        "/usr/local/bin/my-codex",
        [
          "#!/bin/sh",
          'export OPENROUTER_API_KEY="$OPENAI_API_KEY"',
          `exec codex -c model_provider=openrouter -c 'model_providers.openrouter={name="OpenRouter",base_url="${url}/api/v1",env_key="OPENROUTER_API_KEY",wire_api="responses"}' "$@"`,
          "",
        ].join("\n"),
        "755",
      ),
    ],
  })],
  ["Gemini CLI", (url) => ({
    harness: withUpstream(new GeminiCliHarnessAdapter(), () => url),
    model: "gemini-3.8-flash",
    secrets: { GEMINI_API_KEY: KEY },
  })],
  ["OpenCode with Anthropic", (url) => ({
    harness: withUpstream(new OpenCodeHarnessAdapter(), () => url),
    model: "anthropic/claude-sonnet-5-5",
    secrets: { ANTHROPIC_API_KEY: KEY },
  })],
  ["OpenCode with OpenAI", (url) => ({
    harness: withUpstream(new OpenCodeHarnessAdapter(), () => `${url}/v1`),
    model: "openai/gpt-5.5",
    secrets: { OPENAI_API_KEY: KEY },
  })],
  ["OpenCode with Gemini", (url) => ({
    harness: withUpstream(new OpenCodeHarnessAdapter(), () => url),
    model: "google/gemini-3.8-flash",
    secrets: { GEMINI_API_KEY: KEY },
  })],
  ["OpenCode with OpenRouter", (url) => ({
    harness: withUpstream(new OpenCodeHarnessAdapter(), () => `${url}/api/v1`),
    model: "openrouter/deepseek/deepseek-v4-flash",
    secrets: { OPENROUTER_API_KEY: KEY },
  })],
  ["OpenCode with DeepSeek", (url) => ({
    harness: withUpstream(new OpenCodeHarnessAdapter(), () => url),
    model: "deepseek/deepseek-flash",
    secrets: { DEEPSEEK_API_KEY: KEY },
  })],
  ["Pi with Anthropic", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => url),
    model: "anthropic/claude-sonnet-5-5",
    secrets: { ANTHROPIC_API_KEY: KEY },
  })],
  ["Pi with OpenAI", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => `${url}/v1`),
    model: "openai/gpt-5.5",
    secrets: { OPENAI_API_KEY: KEY },
  })],
  ["Pi with Gemini", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => url),
    model: "google/gemini-3.8-flash",
    secrets: { GEMINI_API_KEY: KEY },
  })],
  ["Pi with OpenRouter", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => `${url}/api/v1`),
    model: "openrouter/deepseek/deepseek-v4-flash",
    secrets: { OPENROUTER_API_KEY: KEY },
  })],
  ["Pi with Claude on OpenRouter", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => `${url}/api`),
    model: "openrouter/anthropic/claude-sonnet-5.5",
    secrets: { OPENROUTER_API_KEY: KEY },
  })],
  ["Pi with DeepSeek", (url) => ({
    harness: withUpstream(new PiHarnessAdapter(), () => url),
    model: "deepseek/deepseek-flash",
    secrets: { DEEPSEEK_API_KEY: KEY },
  })],
];

describe("a run whose model the server calls", () => {
  function createLocal(engine: Partial<CloudAgentRunEngineOptions>, secrets: Record<string, string> = {}) {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const setup = createSetup({
      harness: new ClaudeCodeHarnessAdapter({ binary: HOSTILE_AGENT }),
      model: "claude-sonnet-5-5",
      secrets: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: provider.url, ...secrets },
      sandbox: () => new LocalSandboxProvider(),
      engine,
    });
    return { provider, ...setup };
  }

  test("stops as soon as it reaches its limit, whatever the agent says it used", async () => {
    const { provider, createEngine, read } = createLocal({ budgets: { maxRunTokens: 2_000 } });
    const engine = createEngine();
    const { run } = await engine.enqueueRun(
      { prompt: "ask one; ask two; ask three; ask four", worker: "coder" },
      { deferWake: true },
    );
    const finished = await engine.executeRun(run.id);
    expect(finished).toMatchObject({ status: "failed", errorCode: "BUDGET_EXCEEDED", usage: { inputTokens: 2000 } });
    expect(provider.requests).toHaveLength(2);
    expect((await read(run.id)).errors).toHaveLength(1);
  });

  test("can't call its model after its time limit, while its sandbox is still there", async () => {
    const calls: number[] = [];
    const { provider, createEngine } = createLocal({ limits: { hours: 3 / 3600 } });
    class SlowSandbox extends LocalSandboxProvider {
      override async release(handle: SandboxHandle): Promise<void> {
        calls.push(provider.requests.length);
        await Bun.sleep(500);
        calls.push(provider.requests.length);
        await super.release(handle);
      }
    }
    const engine = createEngine({ sandboxProvider: new SlowSandbox() });
    // It leaves something running that outlives the agent.
    const prompt = `setsid sh -c 'for i in $(seq 100); do "$AGENT" ask again; sleep 0.05; done' > /dev/null 2>&1 & sleep 30`;
    const { run } = await engine.enqueueRun({ prompt, worker: "coder" }, { deferWake: true });
    expect(await engine.executeRun(run.id)).toMatchObject({ status: "failed", errorCode: "TIME_LIMIT_REACHED" });
    expect(calls[0]).toBeGreaterThan(0);
    expect(calls[1]).toBe(calls[0]!);
  });

  test("shows what the server counted, not what the agent says", async () => {
    const { createEngine, read } = createLocal({});
    const engine = createEngine();
    const { run } = await engine.enqueueRun({ prompt: "ask one", worker: "coder" }, { deferWake: true });
    const { usage } = await engine.executeRun(run.id);
    expect(usage).toMatchObject({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 });
    expect(usage!.costUsd).toBeGreaterThan(0);
    const { events } = await read(run.id);
    expect(events.filter((event) => "usage" in event && event.usage)).toEqual([{ kind: "usage", usage: usage! }]);
  });

  test("saves its count after every reply, and goes on from there after a restart", async () => {
    const { provider, createEngine, stateStore } = createLocal({});
    const stopped = createEngine();
    const { run } = await stopped.enqueueRun({ prompt: "ask one; sleep 30", worker: "coder" }, { deferWake: true });
    const execution = stopped.executeRun(run.id);
    while (!(await stateStore.getRun(run.id))?.usage) await Bun.sleep(20);
    expect((await stateStore.getRun(run.id))?.usage).toMatchObject({ inputTokens: 1000 });
    await stopped.cancelRun(run.id);
    await execution;

    const restarted = createEngine();
    await restarted.submitFollowUp(run.id, { content: "ask two" }, { deferWake: true });
    expect((await restarted.executeRun(run.id)).usage).toMatchObject({ inputTokens: 2000 });
    expect(provider.requests).toHaveLength(2);
  });

  // A subscription's own sign-in only works in the sandbox, so there the agent's count has to do.
  test.each([
    ["an API key", {}, 1050, 0],
    ["a subscription", { CLAUDE_CODE_OAUTH_TOKEN: "fake-login" }, 2, 1],
  ])("counts towards its task's limit when Claude Code has %s", async (_, secrets, limit, warnings) => {
    const { createEngine, factory, stateStore, read } = createLocal({ budgets: { maxTaskTokens: limit } }, secrets);
    const engine = createEngine();
    const now = new Date().toISOString();
    await stateStore.saveSnapshot({
      id: "snapshot-1",
      factoryName: "test",
      compiledIr: factory,
      createdAt: now,
    });
    await stateStore.createBlueprintRun({
      id: "task-1",
      snapshotId: "snapshot-1",
      triggerSource: "test",
      prompt: "Work",
      status: "running",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });
    const { run } = await engine.enqueueRun({ prompt: "ask one", worker: "coder", blueprintRunId: "task-1" }, { deferWake: true });
    expect((await engine.executeRun(run.id)).status).toBe("succeeded");
    const { errors } = await read(run.id);
    expect(errors).toHaveLength(warnings);
    if (warnings) expect(errors[0]).toContain("because Claude Code signs in with a Claude subscription.");
    const startMore = engine.spawnChildRun(run.id, { prompt: "ask two" }, { deferWake: true });
    await expect(startMore).rejects.toThrow(`This task reached its limit of ${limit.toLocaleString("en-US")} tokens`);
  });

  test("warns that a custom agent calls its model itself", async () => {
    const { createEngine, read } = createSetup({
      harness: new CustomCliHarnessAdapter({ type: "mine", binary: "sh", argsTemplate: ["-c", "{{prompt}}"], outputFormat: "plain" }),
      secrets: { MY_KEY: KEY },
      sandbox: () => new LocalSandboxProvider(),
    });
    const engine = createEngine();
    const { run } = await engine.enqueueRun({ prompt: 'test -n "$MY_KEY" && echo works', worker: "coder" }, { deferWake: true });
    expect((await engine.executeRun(run.id)).status).toBe("succeeded");
    const { said, errors } = await read(run.id);
    expect(said).toBe("works");
    expect(errors).toEqual([expect.stringContaining("MODEL_CALLED_BY_AGENT")]);
  });
});

describe("which provider an agent uses", () => {
  const find = (harness: HarnessAdapter, env: Record<string, string>, model?: string, output = "") =>
    harness.findModelRoutes!({ env, model, run: async () => output });
  const claude = new ClaudeCodeHarnessAdapter();
  const gemini = new GeminiCliHarnessAdapter();
  const openCode = new OpenCodeHarnessAdapter();
  const pi = new PiHarnessAdapter();
  const codex = new CodexHarnessAdapter();
  const codexConfig = (config: object) => `${JSON.stringify({ id: 2, result: { config } })}\n`;
  const openRouter = { base_url: "https://openrouter.ai/api/v1", env_key: "OPENROUTER_API_KEY" };
  const onOpenRouter = codexConfig({ model_provider: "openrouter", model_providers: { openrouter: openRouter } });

  test("is the one its key and settings say", async () => {
    expect(await find(claude, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "first" })).toEqual([
      { id: "anthropic", api: "anthropic", upstream: "https://api.anthropic.com", keyName: "ANTHROPIC_AUTH_TOKEN" },
    ]);
    expect(await find(gemini, { GEMINI_API_KEY: KEY })).toMatchObject([
      { upstream: "https://generativelanguage.googleapis.com", keyName: "GEMINI_API_KEY" },
    ]);
    expect(await find(openCode, { OPENAI_API_KEY: KEY, DEEPSEEK_API_KEY: KEY }, "deepseek/deepseek-chat")).toMatchObject([
      { id: "openai", upstream: "https://api.openai.com/v1" },
      { id: "deepseek", upstream: "https://api.deepseek.com" },
    ]);
    expect(await find(pi, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "first", OPENAI_API_KEY: KEY })).toEqual([
      { id: "anthropic", api: "anthropic", upstream: "https://api.anthropic.com", keyName: "ANTHROPIC_AUTH_TOKEN" },
      { id: "openai", api: "openai", upstream: "https://api.openai.com/v1", keyName: "OPENAI_API_KEY" },
    ]);
    for (const [model, api, upstream] of [
      ["openrouter/anthropic/claude-opus-5.5:high", "anthropic", "https://openrouter.ai/api"],
      ["openrouter/~anthropic/claude-opus-latest", "anthropic", "https://openrouter.ai/api"],
      ["openrouter/anthropic/claude-opus-5.5:batch", "openai", "https://openrouter.ai/api/v1"],
      ["openrouter/openai/gpt-5.5", "openai", "https://openrouter.ai/api/v1"],
    ]) {
      expect(await find(pi, { OPENROUTER_API_KEY: KEY }, model)).toMatchObject([{ id: "openrouter", api, upstream }]);
    }
    expect(await find(codex, { OPENAI_API_KEY: KEY }, "", codexConfig({}))).toMatchObject([
      { id: "openai", upstream: "https://api.openai.com/v1", keyName: "OPENAI_API_KEY" },
    ]);
    const route = { id: "openrouter", api: "openai", upstream: openRouter.base_url };
    expect(await find(codex, { OPENROUTER_API_KEY: KEY }, "", onOpenRouter)).toEqual([
      { ...route, keyName: "OPENROUTER_API_KEY" } as ModelRoute,
    ]);
    expect(await find(codex, { OPENAI_API_KEY: KEY }, "", onOpenRouter)).toEqual([
      { ...route, keyName: "OPENAI_API_KEY" } as ModelRoute,
    ]);
  });

  test.each<[string, HarnessAdapter, Record<string, string>, string?, string?]>([
    ["Claude Code has no API key", claude, {}],
    ["Claude Code signs in to a cloud provider", claude, { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_USE_BEDROCK: "1" }],
    ["Gemini CLI signs in to Vertex AI", gemini, { GEMINI_API_KEY: KEY, GOOGLE_GENAI_USE_VERTEXAI: "true" }],
    ["Gemini CLI has no GEMINI_API_KEY", gemini, {}],
    ["OpenCode has no API key for 'openai'", openCode, { ANTHROPIC_API_KEY: KEY }, "openai/gpt-5.5"],
    ["the server doesn't support OpenCode's provider 'mine'", openCode, { OPENAI_API_KEY: KEY }, "mine/model"],
    ["Pi has no API key the server knows", pi, {}, ""],
    ["Pi has no API key for 'openai'", pi, { ANTHROPIC_API_KEY: KEY }, "openai/gpt-5.5"],
    ["Pi signs in with a Claude subscription", pi, { ANTHROPIC_API_KEY: KEY, ANTHROPIC_OAUTH_TOKEN: "login" }, ""],
    ["the server doesn't support Pi's provider 'mistral'", pi, { OPENAI_API_KEY: KEY }, "mistral/devstral"],
    ["Codex has no API key", codex, {}, "", codexConfig({})],
    ["Codex has no key for 'openrouter'", codex, {}, "", onOpenRouter],
    ["Codex didn't say which model provider it uses", codex, { OPENAI_API_KEY: KEY }],
  ])("isn't one the server can call when %s", async (reason, harness, env, model, output) => {
    await expect(find(harness, env, model as string, output as string)).rejects.toThrow(reason);
  });
});

describe.skipIf(!DOCKER_IMAGE)("in a real Docker sandbox", () => {
  test.each(AGENTS)("%s calls its model through the server, also for a reply", async (_, create) => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const { createEngine, read } = createSetup(create(provider.url));
    const engine = createEngine();
    // A repo's own factory has the strictest rules, so an agent that works there works everywhere.
    const definitionSource: FactorySource = { codeForge: "github", owner: "acme", name: "shop", branch: "main", commit: "abc" };
    const { run } = await engine.enqueueRun({ prompt: "Say hello.", worker: "coder", definitionSource }, { deferWake: true });

    const first = await engine.executeRun(run.id);
    const { said, errors } = await read(run.id);
    expect({ errors, status: first.status }).toEqual({ errors: [], status: "succeeded" });
    expect(said).toContain(REPLY_TEXT);
    const calls = provider.requests.filter(({ method }) => method === "POST").length;
    expect(calls).toBeGreaterThan(0);
    expect(provider.requests.every(({ key }) => key === KEY)).toBe(true);
    expect(first.usage).toMatchObject({ inputTokens: 1000 * calls, outputTokens: 50 * calls });

    await engine.submitFollowUp(run.id, { content: "And again." }, { deferWake: true });
    const second = await engine.executeRun(run.id);
    expect({ errors: (await read(run.id)).errors, status: second.status }).toEqual({ errors: [], status: "succeeded" });
    const allCalls = provider.requests.filter(({ method }) => method === "POST").length;
    expect(allCalls).toBeGreaterThan(calls);
    expect(second.usage).toMatchObject({ inputTokens: 1000 * allCalls, outputTokens: 50 * allCalls });
    // The model sees the first turn again only if the agent continued its conversation.
    expect(JSON.stringify(provider.requests.at(-1)!.body)).toContain("Say hello.");
  }, 180_000);

  test("an agent can't find the key, or lie about what it used", async () => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const { createEngine, read } = createSetup(createHostile(provider.url));
    const engine = createEngine();
    // The brackets keep these searches from finding themselves.
    const search = (pattern: string) =>
      `{ cat /proc/*/environ /proc/*/cmdline | tr '\\0' '\\n' | grep "${pattern}"; ` +
      `grep -rl "${pattern}" /etc /home /opt /root /run /srv /tmp /usr/local /var /workspace; } 2>/dev/null | wc -l`;
    const prompt = `ask one >/dev/null; echo "keys: $(${search("fake-provider-k[e]y")})"; echo "tokens: $(${search("model_ru[n]_")})"`;
    const { run } = await engine.enqueueRun({ prompt, worker: "coder" }, { deferWake: true });
    const { status, usage } = await engine.executeRun(run.id);

    const { said, errors } = await read(run.id);
    expect({ status, errors }).toEqual({ status: "succeeded", errors: [] });
    expect(said).toContain("keys: 0\n");
    // The same search finds what the agent does have.
    expect(said).toMatch(/tokens: [1-9]/);
    expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 });
  }, 180_000);

  test("a run can't use another run's access, during it or after", async () => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const { createEngine, read } = createSetup(createHostile(provider.url));
    const engine = createEngine();
    const start = async (prompt: string) => {
      const { run } = await engine.enqueueRun({ prompt, worker: "coder" }, { deferWake: true });
      return { id: run.id, finished: engine.executeRun(run.id) };
    };

    // The first run gives its token away in a message to the model.
    const first = await start('ask "$ANTHROPIC_API_KEY" >/dev/null; sleep 25; ask later');
    while (provider.requests.length === 0) await Bun.sleep(50);
    const token = provider.requests[0]!.body.messages[0].content as string;
    expect(token).toStartWith("model_run_");
    const steal = `ask stolen "$ANTHROPIC_BASE_URL" '${token}'`;

    const during = await start(steal);
    await during.finished;
    expect((await first.finished).usage).toMatchObject({ inputTokens: 2000 });
    expect((await read(first.id)).said).toContain(REPLY_TEXT);
    const after = await start(steal);
    await after.finished;

    for (const { id } of [during, after]) {
      expect((await read(id)).said).toContain("This token doesn't belong to this run.");
    }
    expect(provider.requests).toHaveLength(2);
  }, 240_000);

  test("a model may think for longer than five minutes, before its reply or in the middle", async () => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const silence = 330_000;
    provider.onRequest = async (_, body) => {
      if (body.messages[0].content === "before") await Bun.sleep(silence);
      if (body.messages[0].content !== "middle") return undefined;
      const [start, end] = [`event: ping\ndata: {"type":"ping"}\n\n`, `event: message_stop\ndata: {"type":"message_stop"}\n\n`];
      const stream = async function* () {
        yield start;
        await Bun.sleep(silence);
        yield end;
      };
      return new Response(stream() as never, { headers: { "content-type": "text/event-stream" } });
    };
    const { createEngine, read } = createSetup(createHostile(provider.url));
    const engine = createEngine();
    const { run } = await engine.enqueueRun(
      { prompt: "ask before > /tmp/before & ask middle > /tmp/middle & wait; cat /tmp/before /tmp/middle", worker: "coder" },
      { deferWake: true },
    );
    const { status } = await engine.executeRun(run.id);
    const { said, errors } = await read(run.id);
    expect({ status, errors }).toEqual({ status: "succeeded", errors: [] });
    expect(said).toContain(REPLY_TEXT);
    expect(said).toContain("message_stop");
  }, 600_000);
});
