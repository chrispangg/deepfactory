import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandboxProvider, LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { assertHarnessAdapterConformance, type NormalizedEvent } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, McpServerEntry } from "@deepagentsdk/factory-spec";
import { CloudAgentRunEngine, isTransientPiConnectionError, PiHarnessAdapter } from "../src/index.ts";
import { type FakeProvider, REPLY_TEXT, startFakeProvider, streamEvents } from "./fake-provider.ts";

/** Set it to the agents' image to run the real Pi against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const TOO_LOW = '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}';
const USAGE = { input: 500, output: 50, cacheRead: 400, cacheWrite: 100, totalTokens: 1050, cost: { total: 0.00179 } };
const assistant = (fields: object) => ({ role: "assistant", content: [], provider: "anthropic", usage: USAGE, ...fields });

/** What Pi 1.11.0 wrote for a run with one tool call, shortened. */
const OUTPUT: Array<[event: object, expected: NormalizedEvent | null]> = [
  [
    { type: "session", version: 3, id: "01a2aa26", timestamp: "2026-12-24T22:22:50.464Z", cwd: "/workspace" },
    { kind: "session_init", sessionId: "01a2aa26", harnessType: "pi" },
  ],
  [{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Test it" }] } }, null],
  [{ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", delta: "Runn" } }, null],
  [
    { type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_end", content: "Running it." } },
    { kind: "assistant_text", text: "Running it." },
  ],
  [
    { type: "message_end", message: assistant({ stopReason: "toolUse" }) },
    { kind: "usage", usage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50, costUsd: 0.00179 } },
  ],
  [
    { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "bun test" } },
    { kind: "tool_use", callId: "t1", name: "bash", input: { command: "bun test" } },
  ],
  [
    { type: "tool_execution_end", toolCallId: "t1", result: { content: [{ type: "text", text: "1 fail" }] }, isError: true },
    { kind: "tool_result", callId: "t1", output: "1 fail", isError: true },
  ],
  [{ type: "turn_end", message: assistant({ stopReason: "stop" }), toolResults: [] }, null],
  [
    { type: "agent_end", messages: [assistant({ stopReason: "stop" })], willRetry: false },
    { kind: "run_completed", status: "succeeded" },
  ],
  [{ type: "agent_settled", aborted: false }, null],
];

describe("what Pi writes", () => {
  const pi = new PiHarnessAdapter();
  const parse = (event: object) => pi.parseOutputLine(JSON.stringify(event));

  test("becomes events", async () => {
    for (const [event, expected] of OUTPUT) expect(parse(event)).toEqual(expected);
    await assertHarnessAdapterConformance(pi, OUTPUT.map(([event]) => JSON.stringify(event)));
  });

  test("says why a run failed, or that Pi tries again", () => {
    const failed = assistant({ stopReason: "error", errorMessage: TOO_LOW });
    expect(parse({ type: "agent_end", messages: [failed], willRetry: true })).toBeNull();
    expect(parse({ type: "agent_end", messages: [failed], willRetry: false })).toEqual({
      kind: "run_completed",
      status: "failed",
      summary: "Your credit balance is too low (HTTP 400)",
    });
    const retry = { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Connection error." };
    expect(parse(retry)).toMatchObject({ message: "Pi is trying again (1 of 3): Connection error.", fatal: false });
    expect(parse({ type: "agent_end", messages: [assistant({ stopReason: "aborted" })] })).toMatchObject({ status: "cancelled" });
  });

  test("can't break a run when it isn't what Pi documents", () => {
    const types = ["session", "message_update", "message_end", "compaction_end", "tool_execution_end", "auto_retry_start", "agent_end"];
    for (const type of types) expect(() => parse({ type })).not.toThrow();
    for (const line of ["", "plain text", "[1]", "{broken"]) expect(pi.parseOutputLine(line)).toBeNull();
  });
});

describe("how Pi is started", () => {
  const pi = new PiHarnessAdapter();
  const request = { prompt: "Fix it", authEnv: { OPENAI_API_KEY: "k" } };

  test("with the model, effort and session of the run", () => {
    const { cmd, env } = pi.buildCommand({
      ...request,
      model: "openai/gpt-5.5",
      reasoningLevel: "high",
      resumeSessionId: "s1",
      containerIsolation: true,
    });
    expect(cmd.join(" ")).toBe(
      "pi --mode json --session-dir /run/factory/pi/sessions --append-system-prompt /run/factory/pi/system-prompt.md " +
        "--approve --model openai/gpt-5.5 --thinking high --session s1 -- Fix it",
    );
    expect(env).toEqual({ OPENAI_API_KEY: "k", PI_CODING_AGENT_DIR: "/run/factory/pi/agent", PI_OFFLINE: "1" });
  });

  test("with a prompt that looks like a flag or a file", () => {
    expect(pi.buildCommand({ ...request, prompt: "--help" }).cmd.slice(-2)).toEqual(["--", "--help"]);
    expect(pi.buildCommand({ ...request, prompt: "@src/app.ts is broken" }).cmd.at(-1)).toBe(" @src/app.ts is broken");
  });

  test("with a copy of the session where the folder changes", () => {
    const { cmd } = pi.buildCommand({ ...request, resumeSessionId: "s1", rootDir: "/tmp/run/root" });
    expect(cmd).toContain("--fork");
    expect(cmd).toContain("/tmp/run/root/run/factory/pi/sessions");
  });

  test("with its MCP servers, and the server's address in place of each provider's", () => {
    const files = pi.buildStagedFiles({
      systemPrompt: "You are Pi.",
      skills: [{ name: "testing", scope: "factory", relativePath: "skills/testing/SKILL.md", content: "# Testing" }],
      mcpServers: {
        linear: { url: "https://mcp.linear.app/mcp", headers: { "X-Team": "eng" } },
        files: { command: "npx", args: ["-y", "mcp-files"], env: { MODE: "dev" } },
      },
      modelEndpoints: [
        { id: "openai", api: "openai", upstream: "https://api.openai.com/v1", keyName: "OPENAI_API_KEY", url: "http://server/run/openai" },
        { id: "google", api: "gemini", upstream: "https://generativelanguage.googleapis.com", keyName: "GEMINI_API_KEY", url: "http://server/run/google" },
      ],
    });
    expect(files["/run/factory/pi/system-prompt.md"]).toContain("- testing: /run/factory/pi/skills/testing/SKILL.md");
    expect(files["/run/factory/pi/skills/testing/SKILL.md"]).toBe("# Testing");
    expect(JSON.parse(files["/run/factory/pi/agent/mcp.json"]!)).toEqual({
      mcpServers: {
        files: { command: "npx", args: ["-y", "mcp-files"], env: { MODE: "dev" }, exposure: "direct" },
        linear: { url: "https://mcp.linear.app/mcp", headers: { "X-Team": "eng" }, exposure: "direct" },
      },
    });
    expect(JSON.parse(files["/run/factory/pi/agent/models.json"]!)).toEqual({
      providers: { openai: { baseUrl: "http://server/run/openai" }, google: { baseUrl: "http://server/run/google/v1beta" } },
    });
    expect(JSON.parse(files["/run/factory/pi/agent/settings.json"]!)).toEqual({
      retry: { enabled: true, maxRetries: 4, baseDelayMs: 3000 },
    });
  });
});

const KEY = "fake-provider-key-0123456789";

function createSetup(options: { pi?: PiHarnessAdapter; mcpServers?: Record<string, McpServerEntry>; docker?: boolean; key?: string }) {
  const provider = startFakeProvider(KEY);
  cleanups.push(() => provider.stop());
  const dir = mkdtempSync(join(tmpdir(), "pi-harness-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());

  const pi = options.pi ?? new PiHarnessAdapter();
  const findRoutes = pi.findModelRoutes.bind(pi);
  pi.findModelRoutes = async (req) => (await findRoutes(req)).map((route) => ({ ...route, upstream: provider.url }));

  const secrets: Record<string, string> = options.key === "" ? {} : { ANTHROPIC_API_KEY: options.key ?? KEY };
  const worker = {
    name: "coder",
    prompt: "You write code.",
    execution: { kind: "harness", harness: { type: "pi", model: "anthropic/claude-sonnet-5-5", auth: { source: "secret" } } },
    runner: "default",
    secrets: Object.keys(secrets),
    mcpServers: options.mcpServers ?? {},
    requiredRepos: [],
    skills: [],
    hooks: [],
    networkPolicy: null,
    spawnableBy: [],
  };
  const runner = {
    name: "default",
    os: "linux",
    linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: `pi-harness-${DOCKER_IMAGE}`,
  };
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: options.docker ? new DockerSandboxProvider({ controlPlaneContainer: "auto" }) : new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: secrets }),
    factory: { name: "test", rootDir: dir, workers: { coder: worker }, runners: { default: runner }, scorers: {} } as unknown as CompiledFactory,
    harnesses: { pi },
  });
  const start = async (prompt: string) => (await engine.enqueueRun({ prompt, worker: "coder" }, { deferWake: true })).run.id;
  const reply = async (runId: string, content: string) => {
    await engine.submitFollowUp(runId, { content }, { deferWake: true });
    return engine.executeRun(runId);
  };
  const readEvents = async (runId: string) => (await stateStore.listEvents({ runId })).map(({ event }) => event);
  return { provider, engine, stateStore, start, reply, readEvents };
}

/** Has the model call one tool, and give its usual answer once it has the result. */
function callToolOnce(name: string, input: object): FakeProvider["onRequest"] {
  return (_, { model, messages }) => (JSON.stringify(messages).includes('"tool_result"') ? undefined : callTool(model, name, input));
}

function callTool(model: string, name: string, input: object): Response {
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool_1", name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
  return streamEvents(events.map((event) => [event.type, event]));
}

describe("a run fails with the agent's reason", () => {
  /** Ends like Pi: with the lines and stderr it's given, and always with code `exitCode`. */
  const createFake = (lines: object[], exitCode: number, stderr = "") => {
    const pi = new PiHarnessAdapter();
    const script = `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\necho '${stderr}' >&2; exit ${exitCode}`;
    pi.buildCommand = () => ({ cmd: ["sh", "-c", script], env: {} });
    return createSetup({ pi });
  };
  const ended = (fields: object) => ({ type: "agent_end", messages: [assistant(fields)], willRetry: false });
  const failure = ended({ stopReason: "error", errorMessage: TOO_LOW });

  test("even if the agent exits with 0", async () => {
    const { engine, start, stateStore } = createFake([failure], 0);
    const runId = await start("Hi");
    expect(await engine.executeRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "HARNESS_REPORTED_FAILURE",
      errorMessage: "Agent 'pi' failed: Your credit balance is too low (HTTP 400)",
    });
    expect((await stateStore.listRunMessages(runId)).map(({ status }) => status)).toEqual(["failed"]);
  });

  test("unless the agent recovered", async () => {
    const { engine, start } = createFake([failure, ended({ stopReason: "stop" })], 0);
    expect((await engine.executeRun(await start("Hi"))).status).toBe("succeeded");
  });

  test("which may only be on stderr, without the secrets in it", async () => {
    const { engine, start } = createFake([], 1, `Error: Model "x" not found. ${KEY}`);
    const { errorCode, errorMessage } = await engine.executeRun(await start("Hi"));
    expect(errorCode).toBe("HARNESS_EXIT_NONZERO");
    expect(errorMessage).toStartWith(`Agent 'pi' exited with code 1: Error: Model "x" not found.`);
    expect(errorMessage).not.toContain(KEY);
  });
});

describe("a Pi connection failure before any activity", () => {
  const connectionFailure = {
    type: "agent_end",
    messages: [assistant({ stopReason: "error", errorMessage: "Connection error.: AggregateError (ECONNREFUSED)" })],
    willRetry: false,
  };
  const success = { type: "agent_end", messages: [assistant({ stopReason: "stop" })], willRetry: false };

  function createRetrying(options: { activity?: "text" | "tool"; failedUsage?: boolean } = {}) {
    const pi = new PiHarnessAdapter();
    let attempts = 0;
    const failedUsage = {
      type: "message_end",
      message: assistant({ stopReason: "error", errorMessage: "Connection error.: AggregateError (ECONNREFUSED)" }),
    };
    const activityLine =
      options.activity === "text"
        ? { type: "message_update", assistantMessageEvent: { type: "text_end", content: "Working" } }
        : options.activity === "tool"
          ? { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "true" } }
          : undefined;
    pi.buildCommand = (req) => {
      if (req.prompt === "Say hello.") return { cmd: ["sh", "-c", "exit 0"], env: {} };
      attempts += 1;
      const lines = activityLine
        ? [activityLine, ...(options.failedUsage ? [failedUsage] : []), connectionFailure]
        : attempts === 1
          ? [...(options.failedUsage ? [failedUsage] : []), connectionFailure]
          : [success];
      const script = `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`;
      return { cmd: ["sh", "-c", script], env: {} };
    };
    return { ...createSetup({ pi }), attempts: () => attempts };
  }

  test("is classified as transient", () => {
    expect(isTransientPiConnectionError("Connection error.: AggregateError (ECONNREFUSED)")).toBe(true);
    expect(isTransientPiConnectionError("connect ETIMEDOUT 203.0.113.1:443")).toBe(true);
    expect(isTransientPiConnectionError("Your credit balance is too low (HTTP 400)")).toBe(false);
    expect(isTransientPiConnectionError(undefined)).toBe(false);
  });

  test("is retried once and can succeed", async () => {
    const { engine, start, stateStore, readEvents, attempts } = createRetrying();
    const runId = await start("Do the work");
    expect((await engine.executeRun(runId)).status).toBe("succeeded");
    expect(attempts()).toBe(2);
    expect(await readEvents(runId)).toContainEqual(
      expect.objectContaining({ kind: "error", code: "MODEL_CONNECTION_RETRY", fatal: false }),
    );
    expect((await stateStore.listRunMessages(runId)).map(({ status }) => status)).toEqual(["completed"]);
  });

  test("is retried when Pi emitted usage for the failed model call before any work", async () => {
    const { engine, start, readEvents, attempts } = createRetrying({ failedUsage: true });
    const runId = await start("Do the work");
    expect((await engine.executeRun(runId)).status).toBe("succeeded");
    expect(attempts()).toBe(2);
    expect(await readEvents(runId)).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "MODEL_CONNECTION_RETRY",
        fatal: false,
        metadata: expect.objectContaining({
          attempt: 1,
          classification: "transient",
          retryable: true,
          code: "AGENT_MODEL_CONNECTION",
          phase: "model_connect",
        }),
      }),
    );
  });

  test("is not retried after the agent produced activity", async () => {
    const { engine, start, readEvents, attempts } = createRetrying({ activity: "text" });
    const runId = await start("Do the work");
    expect(await engine.executeRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "HARNESS_REPORTED_FAILURE",
    });
    expect(attempts()).toBe(1);
    expect(
      (await readEvents(runId)).some((event) => event.kind === "error" && event.code === "MODEL_CONNECTION_RETRY"),
    ).toBe(false);
  });

  test("is not retried after a tool call even if Pi emitted usage", async () => {
    const { engine, start, readEvents, attempts } = createRetrying({ activity: "tool", failedUsage: true });
    const runId = await start("Do the work");
    expect(await engine.executeRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "HARNESS_REPORTED_FAILURE",
    });
    expect(attempts()).toBe(1);
    expect(
      (await readEvents(runId)).some((event) => event.kind === "error" && event.code === "MODEL_CONNECTION_RETRY"),
    ).toBe(false);
  });
});

describe.skipIf(!DOCKER_IMAGE)("the real Pi in a Docker sandbox", () => {
  test("runs a tool, which can't find the key", async () => {
    const { provider, engine, start, readEvents } = createSetup({ docker: true });
    // The brackets keep the search from finding itself.
    const search = (pattern: string) =>
      `{ cat /proc/*/environ /proc/*/cmdline | tr '\\0' '\\n' | grep "${pattern}"; ` +
      `grep -rl "${pattern}" /etc /home /opt /root /run /srv /tmp /var /workspace; } 2>/dev/null | wc -l`;
    const command = `echo "keys: $(${search("fake-provider-k[e]y")})"; echo "tokens: $(${search("model_ru[n]_")})"; exit 3`;
    provider.onRequest = callToolOnce("bash", { command });

    const runId = await start("Search for the key.");
    expect((await engine.executeRun(runId)).status).toBe("succeeded");
    const events = await readEvents(runId);
    expect(events).toContainEqual({ kind: "tool_use", callId: "tool_1", name: "bash", input: { command } });
    const result = events.find((event) => event.kind === "tool_result")!;
    expect(result).toMatchObject({ callId: "tool_1", isError: true });
    expect(result.output).toContain("keys: 0\n");
    expect(result.output).toMatch(/tokens: [1-9]/);
    expect(events).toContainEqual({ kind: "assistant_text", text: REPLY_TEXT });
  }, 180_000);

  test("calls a tool of an MCP server", async () => {
    const server = `
      const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } });
        if (method === "tools/list") reply(id, { tools: [{ name: "greet", description: "Greets", inputSchema: { type: "object", properties: { who: { type: "string" } } } }] });
        if (method === "tools/call") reply(id, { content: [{ type: "text", text: "Hello " + params.arguments.who }] });
      });`;
    const { provider, engine, start, readEvents } = createSetup({
      docker: true,
      mcpServers: { local: { command: "node", args: ["-e", server] } },
    });
    provider.onRequest = callToolOnce("mcp__local__greet", { who: "Pi" });
    const runId = await start("Greet Pi.");
    expect((await engine.executeRun(runId)).status).toBe("succeeded");
    expect(await readEvents(runId)).toContainEqual({ kind: "tool_result", callId: "tool_1", output: "Hello Pi", isError: false });
  }, 180_000);

  test("says why its model request failed, and can go on in the same session", async () => {
    const { provider, engine, start, reply } = createSetup({ docker: true });
    const error = { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" } };
    provider.onRequest = () => Response.json(error, { status: 400 });
    const runId = await start("Say hello.");
    expect(await engine.executeRun(runId)).toMatchObject({
      status: "failed",
      errorMessage: "Agent 'pi' failed: Your credit balance is too low (HTTP 400)",
    });

    provider.onRequest = undefined;
    expect((await reply(runId, "Try again.")).status).toBe("succeeded");
    expect(JSON.stringify(provider.requests.at(-1)!.body)).toContain("Say hello.");
  }, 180_000);

  test("stops in the middle of a tool, and can go on afterwards", async () => {
    const { provider, engine, start, reply, readEvents } = createSetup({ docker: true });
    provider.onRequest = callToolOnce("bash", { command: "sleep 600" });
    const runId = await start("Wait for it.");
    const execution = engine.executeRun(runId);
    while (!(await readEvents(runId)).some(({ kind }) => kind === "tool_use")) await Bun.sleep(100);
    await engine.cancelRun(runId);
    expect((await execution).status).toBe("cancelled");

    expect((await reply(runId, "Never mind.")).status).toBe("succeeded");
    expect(JSON.stringify(provider.requests.at(-1)!.body)).toContain("Wait for it.");
  }, 180_000);

  test("starts a new session when the old one is gone", async () => {
    const { engine, start, reply, stateStore, readEvents } = createSetup({ docker: true });
    const runId = await start("Say hello.");
    await engine.executeRun(runId);
    await stateStore.updateRun(runId, { harnessSessionId: "gone" });
    expect((await reply(runId, "And again.")).status).toBe("succeeded");
    expect((await readEvents(runId)).filter(({ kind }) => kind === "error")).toEqual([
      expect.objectContaining({ code: "SESSION_NOT_RESTORED" }),
    ]);
  }, 180_000);

  test("says that it has no key", async () => {
    const { engine, start } = createSetup({ docker: true, key: "" });
    const { status, errorMessage } = await engine.executeRun(await start("Say hello."));
    expect(status).toBe("failed");
    expect(errorMessage).toContain("exited with code 1: No API key found for anthropic.");
  }, 180_000);
});
