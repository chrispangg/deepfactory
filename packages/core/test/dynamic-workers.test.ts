import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory, type CompiledFactory, type NetworkPolicy } from "@deepagentsdk/factory-spec";
import type {
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  NormalizedEvent,
} from "@deepagentsdk/factory-protocol";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createRunScopedToken,
  DYNAMIC_WORKER_FORBIDDEN_TOOLS,
  FORBIDDEN_DYNAMIC_WORKER_KEYS,
  MAX_RESPONSE_SCHEMA_BYTES,
  MULTI_AGENT_MCP_SERVER_NAME,
  MultiAgentMcpServer,
  startControlPlaneServer,
  validateDynamicWorkerSpec,
  validateResponseSchema,
  type DynamicWorkerSpec,
} from "../src/index.ts";

const SECRET_VALUE = "dynamic-worker-secret-value-9876";
const FACTORY_POLICY: NetworkPolicy = { allowedHosts: ["factory.example"] };
const CLOSED_POLICY: NetworkPolicy = { allowedHosts: [] };

const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  cleanups.length = 0;
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

interface StagedCall {
  systemPrompt: string;
  skills: string[];
  mcpServers: string[];
}
interface CommandCall {
  prompt: string;
  model?: string;
  reasoningLevel?: string;
  authEnvKeys: string[];
  authEnv: Record<string, string>;
}

class CaptureHarness implements HarnessAdapter {
  readonly sessionStatePaths: string[] = [];
  readonly staged: StagedCall[] = [];
  readonly commands: CommandCall[] = [];
  private readonly summaries: string[];

  constructor(
    readonly type: string,
    summaries: string[] = [],
  ) {
    this.summaries = [...summaries];
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    this.staged.push({
      systemPrompt: ctx.systemPrompt,
      skills: ctx.skills.map((skill) => skill.name),
      mcpServers: Object.keys(ctx.mcpServers),
    });
    return { [`/run/factory/${this.type}/system-prompt.md`]: `${ctx.systemPrompt}\n` };
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    this.commands.push({
      prompt: req.prompt,
      ...(req.model ? { model: req.model } : {}),
      ...(req.reasoningLevel ? { reasoningLevel: req.reasoningLevel } : {}),
      authEnvKeys: Object.keys(req.authEnv),
      authEnv: { ...req.authEnv },
    });
    const summary = this.summaries.shift() ?? "Done";
    const events: NormalizedEvent[] = [
      { kind: "session_init", sessionId: `sess-${this.type}`, harnessType: this.type },
      { kind: "assistant_text", text: summary },
      {
        kind: "run_completed",
        status: "succeeded",
        summary,
      },
    ];
    const payload = events.map((event) => JSON.stringify(event)).join("\n");
    return {
      cmd: ["sh", "-c", `printf '%s\\n' ${shellQuote(payload)}`],
      env: { ...req.authEnv },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as NormalizedEvent;
      return typeof parsed.kind === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
}

function sampleFactory(harnessType = "capture"): CompiledFactory {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  const base = compiled.factory;
  const withCapture = (name: string, extra: Record<string, unknown> = {}) => ({
    ...base.workers[name]!,
    execution: {
      kind: "harness" as const,
      harness: {
        type: harnessType,
        model: "root-model",
        reasoningLevel: "low",
        auth: { source: "environment" as const },
      },
    },
    runner: "linux-standard",
    secrets: ["NPM_READ_TOKEN"],
    ...extra,
  });
  return {
    ...base,
    networkPolicy: FACTORY_POLICY,
    workers: {
      ...base.workers,
      foreman: withCapture("foreman", { networkPolicy: null, spawnableBy: ["foreman"] }),
      implementer: withCapture("implementer", {
        networkPolicy: CLOSED_POLICY,
        spawnableBy: ["foreman"],
      }),
    },
  };
}

interface SetupOptions {
  summaries?: string[];
  schemaMaxRetries?: number;
  harnessType?: string;
}

async function setup(options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-dynamic-workers-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const policies: Array<NetworkPolicy | null | undefined> = [];
  const allocate = sandboxProvider.allocate.bind(sandboxProvider);
  sandboxProvider.allocate = (req) => {
    policies.push(req.networkPolicy);
    return allocate(req);
  };
  const harnessType = options.harnessType ?? "capture";
  const capture = new CaptureHarness(harnessType, options.summaries);
  const alt = new CaptureHarness("alt", options.summaries);
  const mock = new CaptureHarness("mock");
  const harnesses: Record<string, HarnessAdapter> = {
    [harnessType]: capture,
    alt,
    mock,
  };
  const factory = sampleFactory(harnessType);
  const secretProvider = new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET_VALUE } });
  const engine = new CloudAgentRunEngine({
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    multiAgentMcp: { controlPlaneUrl: "http://127.0.0.1:9", tokenSecret: "dynamic-worker-test-secret" },
    ...(options.schemaMaxRetries !== undefined ? { schemaMaxRetries: options.schemaMaxRetries } : {}),
  });
  const root = async (worker = "implementer") =>
    (
      await engine.enqueueRun(
        { prompt: "Root task", worker },
        { deferWake: true },
      )
    ).run;
  return { dir, stateStore, artifactStore, sandboxProvider, secretProvider, harnesses, policies, capture, alt, mock, factory, engine, root };
}

const validSpec = (overrides: Partial<DynamicWorkerSpec> = {}): DynamicWorkerSpec => ({
  name: "reviewer",
  description: "Reviews a diff",
  systemPrompt: "Review the changes carefully.",
  role: "review",
  skills: ["git-hygiene"],
  applyChanges: false,
  ...overrides,
});

describe("validateDynamicWorkerSpec", () => {
  test("accepts a valid spec and applies defaults", () => {
    const { factory } = { factory: sampleFactory() };
    const harnesses = { capture: new CaptureHarness("capture") };
    const minimal = validateDynamicWorkerSpec(
      { name: "researcher", systemPrompt: "Research the repo." },
      { factory, harnesses, parentDefaults: { harness: "capture" } },
    );
    expect(minimal).toEqual({
      ok: true,
      spec: {
        name: "researcher",
        systemPrompt: "Research the repo.",
        role: "implement",
        skills: [],
        applyChanges: false,
      },
    });
    const full = validateDynamicWorkerSpec(validSpec(), {
      factory,
      harnesses,
      parentDefaults: { harness: "capture", model: "parent-model" },
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.spec).toEqual({
        name: "reviewer",
        description: "Reviews a diff",
        systemPrompt: "Review the changes carefully.",
        role: "review",
        skills: ["git-hygiene"],
        applyChanges: false,
      });
    }
  });

  test("rejects forbidden keys, unknown keys and foreman role/name", () => {
    const factory = sampleFactory();
    const harnesses = { capture: new CaptureHarness("capture") };
    for (const key of FORBIDDEN_DYNAMIC_WORKER_KEYS) {
      const result = validateDynamicWorkerSpec(
        { ...validSpec(), [key]: "nope" },
        { factory, harnesses },
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(key);
    }
    const unknown = validateDynamicWorkerSpec(
      { ...validSpec(), somethingElse: true },
      { factory, harnesses },
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.problems.join(" ")).toContain("Unknown dynamic worker field 'somethingElse'");
    for (const bad of [
      { ...validSpec(), role: "foreman" },
      { ...validSpec(), name: "foreman" },
    ]) {
      const result = validateDynamicWorkerSpec(bad, { factory, harnesses });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain("foreman");
    }
  });

  test("rejects invalid names, sizes, roles, harnesses, models and unknown skills", () => {
    const factory = sampleFactory();
    const harnesses = { capture: new CaptureHarness("capture") };
    const cases: Array<[unknown, string]> = [
      [{ ...validSpec(), name: "Bad Name" }, "Field 'name' must match"],
      [{ ...validSpec(), name: "a".repeat(33) }, "Field 'name' must match"],
      [{ ...validSpec(), name: "1x" }, "Field 'name' must match"],
      [{ ...validSpec(), description: "x".repeat(501) }, "at most 500"],
      [{ ...validSpec(), systemPrompt: "" }, "must not be empty"],
      [{ ...validSpec(), systemPrompt: "x".repeat(8001) }, "at most 8000"],
      [{ ...validSpec(), role: "manager" }, "Field 'role' must be one of"],
      [{ ...validSpec(), harness: "nope" }, "isn't configured on this server"],
      [{ ...validSpec(), model: "bad model name" }, "model or reasoning level isn't allowed"],
      [{ ...validSpec(), reasoningLevel: "high!" }, "model or reasoning level isn't allowed"],
      [{ ...validSpec(), skills: ["not-in-factory"] }, "isn't in the factory snapshot"],
      [{ ...validSpec(), skills: "git-hygiene" }, "must be a list"],
      [{ ...validSpec(), applyChanges: "yes" }, "must be true or false"],
      [null, "must be an object"],
    ];
    for (const [raw, expected] of cases) {
      const result = validateDynamicWorkerSpec(raw, { factory, harnesses });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(expected);
    }
  });

  test("validates response schemas up front and enforces the 16 KiB cap", () => {
    expect(validateResponseSchema({ type: "object", required: ["ok"] }).ok).toBe(true);
    const invalid = validateResponseSchema({ type: "not-a-type" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.problems.join(" ")).toContain("Invalid response schema");
    for (const contradictory of [
      { type: "string", enum: [1, 2] },
      { const: "a", enum: ["b"] },
    ]) {
      const result = validateResponseSchema(contradictory);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain("Invalid response schema");
    }
    const huge = validateResponseSchema({
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 500 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(40) }]),
      ),
    });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.problems.join(" ")).toContain(`${MAX_RESPONSE_SCHEMA_BYTES}`);
  });
});

describe("dynamic worker child runs", () => {
  test("resolves the pinned spec, inherits parent scope, and stages only the dynamic prompt and skills", async () => {
    const { engine, capture, policies, root, stateStore } = await setup();
    const parent = await root("implementer");
    expect(parent).toMatchObject({
      workerName: "implementer",
      harnessType: "capture",
      model: "root-model",
      reasoningLevel: "low",
      runnerName: "linux-standard",
    });

    const spawned = await engine.spawnChildRun(
      parent.id,
      {
        prompt: "Review the change",
        worker: "reviewer",
        dynamicWorker: validSpec(),
        triggerSource: "workflow:wfj_test",
      },
      { deferWake: true },
    );
    expect(spawned.run).toMatchObject({
      workerName: "reviewer",
      harnessType: "capture",
      model: "root-model",
      reasoningLevel: "low",
      runnerName: "linux-standard",
      triggerSource: "workflow:wfj_test",
      parentRunId: parent.id,
    });
    expect(spawned.run.inputs?.dynamicWorker).toEqual({
      jobId: "wfj_test",
      workerName: "reviewer",
      role: "review",
      description: "Reviews a diff",
      systemPrompt: "Review the changes carefully.",
      skills: ["git-hygiene"],
      applyChanges: false,
    });
    expect(spawned.run.inputs?.responseSchema).toBeUndefined();

    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("succeeded");
    expect(capture.staged).toHaveLength(1);
    const staged = capture.staged[0]!;
    expect(staged.systemPrompt).toContain("Review the changes carefully.");
    expect(staged.systemPrompt).not.toContain("You are the Implementation worker");
    expect(staged.systemPrompt).toContain("run-scoped dynamic worker");
    expect(staged.systemPrompt).toContain("spawn_child_run");
    expect(staged.skills).toEqual(["git-hygiene"]);
    expect(staged.mcpServers).toContain(MULTI_AGENT_MCP_SERVER_NAME);
    expect(capture.commands[0]).toMatchObject({
      model: "root-model",
      reasoningLevel: "low",
    });
    expect(capture.commands[0]!.authEnv.NPM_READ_TOKEN).toBe(SECRET_VALUE);
    expect(policies).toEqual([CLOSED_POLICY]);

    const saved = (await stateStore.getRun(spawned.run.id))!;
    expect(saved.inputs?.dynamicWorker).toMatchObject({ workerName: "reviewer", role: "review" });
  });

  test("a spec can override harness/model/reasoning and bypasses spawnableBy", async () => {
    const { engine, alt, policies, root } = await setup();
    const parent = await root("implementer");
    // A normal spawnableBy-protected worker is refused for implementer, while a dynamic spec is allowed.
    await expect(
      engine.spawnChildRun(parent.id, { prompt: "Nope", worker: "foreman" }, { deferWake: true }),
    ).rejects.toThrow("not permitted");

    const spawned = await engine.spawnChildRun(
      parent.id,
      {
        prompt: "Review the change",
        dynamicWorker: validSpec({ harness: "alt", model: "alt-model", reasoningLevel: "medium" }),
      },
      { deferWake: true },
    );
    expect(spawned.run).toMatchObject({
      workerName: "reviewer",
      harnessType: "alt",
      model: "alt-model",
      reasoningLevel: "medium",
      runnerName: "linux-standard",
    });
    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("succeeded");
    expect(alt.commands[0]).toMatchObject({
      model: "alt-model",
      reasoningLevel: "medium",
    });
    expect(alt.commands[0]!.authEnv.NPM_READ_TOKEN).toBe(SECRET_VALUE);
    expect(policies).toEqual([CLOSED_POLICY]);
  });

  test("rejects invalid specs before creating a child run", async () => {
    const { engine, root } = await setup();
    const parent = await root();
    const invalidSpecs: Array<Record<string, unknown>> = [
      { ...validSpec(), secrets: ["NPM_READ_TOKEN"] },
      { ...validSpec(), networkPolicy: { allowedHosts: ["evil.example"] } },
      { ...validSpec(), runner: "evil-runner" },
      { ...validSpec(), role: "foreman" },
      { ...validSpec(), skills: ["missing-skill"] },
      { ...validSpec(), harness: "not-configured" },
    ];
    for (const spec of invalidSpecs) {
      await expect(
        engine.spawnChildRun(
          parent.id,
          { prompt: "Bad", dynamicWorker: spec as unknown as DynamicWorkerSpec },
          { deferWake: true },
        ),
      ).rejects.toThrow("Invalid dynamic worker spec");
    }
    expect(await engine.listChildRuns(parent.id)).toEqual([]);
  });

  test("re-validates the pinned spec at execution time and fails tampered runs clearly", async () => {
    const { engine, root, stateStore } = await setup();
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec() },
      { deferWake: true },
    );
    const pinned = spawned.run.inputs!.dynamicWorker as Record<string, unknown>;
    await stateStore.updateRun(spawned.run.id, {
      inputs: {
        ...spawned.run.inputs,
        dynamicWorker: { ...pinned, secrets: ["NPM_READ_TOKEN"] },
      },
    });
    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("INVALID_DYNAMIC_WORKER");
    expect(finished.errorMessage).toContain("secrets");
  });

  test("a dynamic child run cannot spawn children or inline subagents", async () => {
    const { engine, root, stateStore } = await setup();
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec() },
      { deferWake: true },
    );
    await expect(
      engine.spawnChildRun(spawned.run.id, { prompt: "Grandchild" }, { deferWake: true }),
    ).rejects.toThrow("dynamic worker run can't start child runs");
    await expect(
      engine.spawnInlineSubagent(spawned.run.id, { prompt: "Subagent" }),
    ).rejects.toThrow("dynamic worker run can't start in-sandbox subagents");

    const mcp = new MultiAgentMcpServer({
      stateStore,
      runEngine: engine,
      tokenSecret: "dynamic-worker-test-secret",
    });
    const token = createRunScopedToken(spawned.run.id, "dynamic-worker-test-secret");
    const post = async (method: string, params?: Record<string, unknown>) => {
      const res = await mcp.handleHttpRequest(
        new Request("http://localhost/api/v1/mcp/multi-agent", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
        }),
      );
      return (await res.json()) as {
        result?: {
          tools?: Array<{ name: string }>;
          isError?: boolean;
          content?: Array<{ text: string }>;
        };
      };
    };
    const listed = await post("tools/list");
    const names = listed.result!.tools!.map((tool) => tool.name);
    for (const forbidden of DYNAMIC_WORKER_FORBIDDEN_TOOLS) {
      expect(names).not.toContain(forbidden);
    }
    expect(names).toContain("send_mailbox_message");
    expect(names).toContain("AskUserQuestion");
    for (const forbidden of ["spawn_child_run", "spawn_subagent", "run_workflow", "cancel_workflow"]) {
      const called = await post("tools/call", {
        name: forbidden,
        arguments: { prompt: "nope", jobId: "wfj_1" },
      });
      expect(called.result?.isError).toBe(true);
      expect(called.result?.content?.[0]?.text).toContain(forbidden);
    }
  });
});

describe("structured output (responseSchema)", () => {
  const schema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
    additionalProperties: false,
  };

  test("parses fenced JSON, stores structuredOutput, and appends the schema instruction", async () => {
    const { engine, capture, root } = await setup({
      summaries: ['```json\n{"verdict":"approve"}\n```'],
    });
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec(), responseSchema: schema },
      { deferWake: true },
    );
    expect(spawned.run.inputs?.responseSchema).toEqual(schema);
    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.outputs?.summary).toBe('```json\n{"verdict":"approve"}\n```');
    expect(finished.outputs?.structuredOutput).toEqual({ verdict: "approve" });
    expect(capture.staged[0]!.systemPrompt).toContain("# Structured Output Required");
    expect(capture.staged[0]!.systemPrompt).toContain('"verdict"');
    const messages = await engine["stateStore"].listRunMessages(spawned.run.id);
    expect(messages).toHaveLength(1);
  });

  test("retries the same child run after invalid output and succeeds", async () => {
    const { engine, capture, root, stateStore } = await setup({
      summaries: ["not json yet", '{"verdict":"approve"}'],
    });
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec(), responseSchema: schema },
      { deferWake: true },
    );
    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.outputs?.structuredOutput).toEqual({ verdict: "approve" });
    expect(capture.commands).toHaveLength(2);
    const messages = await stateStore.listRunMessages(spawned.run.id);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.author).toBe("system:response-schema");
    expect(messages[1]!.content).toContain("Return only JSON");
    expect(messages[1]!.content).toContain("Validation error:");
  });

  test("fails with RESPONSE_SCHEMA_INVALID after exhausting retries", async () => {
    const { engine, capture, root, stateStore } = await setup({
      summaries: ['{"verdict":"maybe"}', '{"verdict":"nope"}', '{"verdict":"still-nope"}'],
      schemaMaxRetries: 2,
    });
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec(), responseSchema: schema },
      { deferWake: true },
    );
    const finished = await engine.executeRun(spawned.run.id);
    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("RESPONSE_SCHEMA_INVALID");
    expect(finished.errorMessage).toContain("JSON response schema");
    expect(finished.outputs?.structuredOutput).toBeUndefined();
    expect(capture.commands).toHaveLength(3);
    const messages = await stateStore.listRunMessages(spawned.run.id);
    expect(messages).toHaveLength(3);
  });

  test("rejects an invalid schema up front without creating a run", async () => {
    const { engine, root } = await setup();
    const parent = await root();
    await expect(
      engine.spawnChildRun(
        parent.id,
        {
          prompt: "Review",
          dynamicWorker: validSpec(),
          responseSchema: { type: "not-a-type" },
        },
        { deferWake: true },
      ),
    ).rejects.toThrow("Invalid response schema");
    expect(await engine.listChildRuns(parent.id)).toEqual([]);
  });

  test("exposes structuredOutput in MCP run summaries", async () => {
    const { engine, root, stateStore } = await setup({
      summaries: ['{"verdict":"approve"}'],
    });
    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      { prompt: "Review", dynamicWorker: validSpec(), responseSchema: schema },
      { deferWake: true },
    );
    await engine.executeRun(spawned.run.id);
    const mcp = new MultiAgentMcpServer({
      stateStore,
      runEngine: engine,
      tokenSecret: "dynamic-worker-test-secret",
    });
    const token = createRunScopedToken(parent.id, "dynamic-worker-test-secret");
    const res = await mcp.handleHttpRequest(
      new Request("http://localhost/api/v1/mcp/multi-agent", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_child_run", arguments: { runId: spawned.run.id } },
        }),
      }),
    );
    const json = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(json.result.isError).toBe(false);
    const payload = JSON.parse(json.result.content[0]!.text) as {
      run: { structuredOutput: unknown; summary: string };
    };
    expect(payload.run.structuredOutput).toEqual({ verdict: "approve" });
    expect(payload.run.summary).toBe('{"verdict":"approve"}');
  });
});

describe("public REST API confinement", () => {
  test("POST /api/v1/runs rejects internal dynamicWorker/responseSchema and run detail exposes pinned fields", async () => {
    const { engine, root, stateStore, factory, artifactStore, sandboxProvider, secretProvider, harnesses } = await setup({
      summaries: ['{"verdict":"approve"}'],
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
    });
    const server = startControlPlaneServer({
      factory,
      stateStore,
      orchestrator,
      runEngine: engine,
      enableCron: false,
      host: "127.0.0.1",
      port: 0,
    });
    cleanups.push(() => server.stop(true));
    const base = `http://127.0.0.1:${server.port}`;

    for (const extra of [
      { dynamicWorker: validSpec() },
      { responseSchema: { type: "object" } },
    ]) {
      const res = await fetch(`${base}/api/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Public run", worker: "implementer", ...extra }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("internal");
    }
    expect(await stateStore.listRuns({ limit: 10 })).toEqual([]);

    const parent = await root();
    const spawned = await engine.spawnChildRun(
      parent.id,
      {
        prompt: "Review",
        dynamicWorker: validSpec(),
        responseSchema: {
          type: "object",
          required: ["verdict"],
          properties: { verdict: { type: "string" } },
        },
      },
      { deferWake: true },
    );
    await engine.executeRun(spawned.run.id);
    const detail = await fetch(`${base}/api/v1/runs/${spawned.run.id}`);
    expect(detail.status).toBe(200);
    const payload = (await detail.json()) as {
      run: {
        workerName: string;
        inputs: { dynamicWorker: Record<string, unknown>; responseSchema: Record<string, unknown> };
        outputs: { structuredOutput: unknown };
      };
    };
    expect(payload.run.workerName).toBe("reviewer");
    expect(payload.run.inputs.dynamicWorker).toMatchObject({
      workerName: "reviewer",
      role: "review",
      systemPrompt: "Review the changes carefully.",
    });
    expect(payload.run.inputs.responseSchema).toMatchObject({ type: "object" });
    expect(payload.run.outputs.structuredOutput).toEqual({ verdict: "approve" });
  });
});
