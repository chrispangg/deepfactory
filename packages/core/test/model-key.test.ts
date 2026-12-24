import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@specfoundry/adapter-harness-claude";
import { CodexHarnessAdapter } from "@specfoundry/adapter-harness-codex";
import { DockerSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type { HarnessAdapter, ModelRoute } from "@specfoundry/protocol";
import type { CompiledFactory, ResolvedRunner, ResolvedWorker } from "@specfoundry/spec";
import { CloudAgentRunEngine, GeminiCliHarnessAdapter, OpenCodeHarnessAdapter } from "../src/index.ts";
import { REPLY_TEXT, startFakeProvider } from "./fake-provider.ts";

/** Set it to the agents' image to run these against a real Docker daemon. */
const DOCKER_IMAGE = process.env.SPECFOUNDRY_TEST_DOCKER_IMAGE;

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
  const createEngine = () =>
    new CloudAgentRunEngine({
      stateStore,
      artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
      sandboxProvider: new DockerSandboxProvider(),
      secretProvider: new EnvSecretProvider({ env: secrets }),
      factory,
      harnesses: { [harness.type]: harness },
    });
  const read = async (runId: string) => {
    const events = (await stateStore.listEvents({ runId })).map(({ event }) => event);
    return {
      events,
      said: events.flatMap((event) => (event.kind === "assistant_text" ? [event.text] : [])).join("\n"),
      errors: events.flatMap((event) => (event.kind === "error" ? [`${event.code}: ${event.message}`] : [])),
    };
  };
  return { createEngine, stateStore, read };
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
];

describe.skipIf(!DOCKER_IMAGE)("in a real Docker sandbox", () => {
  test.each(AGENTS)("%s calls its model through the server, also for a reply", async (_, create) => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const { createEngine, read } = createSetup(create(provider.url));
    const engine = createEngine();
    const { run } = await engine.enqueueRun({ prompt: "Say hello.", worker: "coder" }, { deferWake: true });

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
});
