import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  InlineSubagentRecord,
  NormalizedEvent,
  ResolvedRuntimeTarget,
  SandboxAllocateRequest,
  SandboxHandle,
} from "@deepagentsdk/factory-protocol";
import { resolveInSandbox } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  buildInlineSubagentSystemPrompt,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT,
  isolateSubagentHarness,
  MULTI_AGENT_MCP_SERVER_NAME,
  MULTI_AGENT_MCP_TOOLS,
  parseRuntimeYaml,
  resolveInlineSubagentsConfig,
  startControlPlaneServer,
  type InlineSubagentsConfig,
} from "../src/index.ts";

const SECRET = "inline-test-secret-value-9876";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A JS agent that can call the deepfactory-agents MCP bridge, edit files, and emit events. */
const AGENT_SCRIPT = `
  const fs = require("node:fs");
  const path = require("node:path");
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
  const write = (p, c) => {
    const dir = path.dirname(p);
    if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(p, c);
  };
  const emit = (event) => console.log(JSON.stringify(event));
  const say = (value) => emit({ kind: "assistant_text", text: JSON.stringify(value) });
  const runtimeDir = process.env.INLINE_RUNTIME_DIR;
  const bridgePath = path.join(runtimeDir, "bridge.json");
  const bridge = fs.existsSync(bridgePath) ? JSON.parse(fs.readFileSync(bridgePath, "utf8")) : {};
  const call = async (name, args = {}) => {
    if (!bridge || !bridge.url) throw new Error("No deepfactory-agents MCP bridge is available to this agent");
    const res = await fetch(bridge.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...bridge.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.json();
    const result = body.result;
    if (!result) throw new Error(body.error?.message ?? "MCP call failed");
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sessionId = "sess-" + runtimeDir.split("/").filter(Boolean).slice(-3).join("-");
  emit({ kind: "session_init", sessionId, harnessType: "inline-test" });
  const AsyncFunction = (async () => {}).constructor;
  const outcome = await new AsyncFunction(
    "fs", "read", "write", "say", "emit", "call", "sleep", "runtimeDir", "process",
    process.env.INLINE_PROMPT,
  )(fs, read, write, say, emit, call, sleep, runtimeDir, process);
  emit({
    kind: "run_completed",
    status: "succeeded",
    summary: typeof outcome === "string" ? outcome : "Done",
  });
`;

interface StagedCapture {
  runtimeDir: string;
  files: Record<string, string>;
  mcpServers: string[];
  prompt: string;
}

interface CommandCapture {
  runtimeDir: string;
  sessionStatePaths: string[];
  prompt: string;
  model?: string;
  reasoningLevel?: string;
}

class InlineTestHarness implements HarnessAdapter {
  readonly type = "inline-test";
  readonly sessionStatePaths: string[];
  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  readonly staged: StagedCapture[];
  readonly commands: CommandCapture[];

  constructor(options: {
    runtimeDir?: string;
    staged: StagedCapture[];
    commands: CommandCapture[];
  }) {
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/inline-test").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.sessionStatePaths = [`${this.runtimeDir}/sessions`];
    this.staged = options.staged;
    this.commands = options.commands;
  }

  withRuntimeDir(runtimeDir: string): InlineTestHarness {
    return new InlineTestHarness({
      runtimeDir,
      staged: this.staged,
      commands: this.commands,
    });
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const bridge = ctx.mcpServers[MULTI_AGENT_MCP_SERVER_NAME] ?? {};
    const files: Record<string, string> = {
      [`${runtimeDir}/bridge.json`]: `${JSON.stringify(bridge)}\n`,
      [`${runtimeDir}/system-prompt.md`]: `${ctx.systemPrompt.trim()}\n`,
      [`${runtimeDir}/sessions/.keep`]: "",
    };
    for (const skill of ctx.skills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }
    this.staged.push({
      runtimeDir: this.runtimeDir,
      files,
      mcpServers: Object.keys(ctx.mcpServers),
      prompt: ctx.systemPrompt,
    });
    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    this.commands.push({
      runtimeDir: this.runtimeDir,
      sessionStatePaths: [...this.sessionStatePaths],
      prompt: req.prompt,
      ...(req.model ? { model: req.model } : {}),
      ...(req.reasoningLevel ? { reasoningLevel: req.reasoningLevel } : {}),
    });
    return {
      cmd: [process.execPath, "-e", AGENT_SCRIPT],
      env: {
        ...req.authEnv,
        INLINE_PROMPT: req.prompt,
        INLINE_RUNTIME_DIR: runtimeDir,
        INLINE_MODEL: req.model ?? "",
        INLINE_REASONING_LEVEL: req.reasoningLevel ?? "",
      },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const event = JSON.parse(trimmed) as NormalizedEvent;
      return typeof event.kind === "string" ? event : null;
    } catch {
      return null;
    }
  }
}

async function setup(options: { inlineSubagents?: InlineSubagentsConfig } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-inline-subagent-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  mkdirSync(remote);
  mkdirSync(seed);
  git(remote, "init", "--bare", "--initial-branch=main");
  git(seed, "init", "--initial-branch=main");
  git(seed, "config", "user.name", "Fixture");
  git(seed, "config", "user.email", "fixture@example.com");
  writeFileSync(join(seed, "README.md"), "one\ntwo\nthree\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "Initial commit");
  git(seed, "push", remote, "main");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  let allocations = 0;
  const allocateCalls: SandboxAllocateRequest[] = [];
  const realAllocate = sandboxProvider.allocate.bind(sandboxProvider);
  sandboxProvider.allocate = async (req: SandboxAllocateRequest): Promise<SandboxHandle> => {
    allocations += 1;
    allocateCalls.push(req);
    return realAllocate(req);
  };
  const secretProvider = new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } });
  const staged: StagedCapture[] = [];
  const commands: CommandCapture[] = [];
  const harness = new InlineTestHarness({ staged, commands });

  const worker = {
    name: "coder",
    prompt: "You are a test worker.",
    execution: {
      kind: "harness",
      harness: { type: "inline-test", model: "base-model", auth: { source: "environment" } },
    },
    runner: "default",
    secrets: ["NPM_READ_TOKEN"],
    mcpServers: {},
    requiredRepos: [],
    skills: [],
    hooks: [],
    networkPolicy: null,
    spawnableBy: ["coder"],
  };
  const runner = {
    name: "default",
    os: "linux",
    linux: { dockerImage: "unused" },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: "inline-test-runner",
  };
  const reviewer = {
    ...worker,
    name: "reviewer",
    prompt: "You are a reviewer.",
    execution: {
      kind: "harness",
      harness: { type: "inline-test", model: "review-model", auth: { source: "environment" } },
    },
    spawnableBy: ["coder"],
  };
  const blocked = {
    ...worker,
    name: "blocked",
    prompt: "You are blocked.",
    spawnableBy: [],
  };
  const factory = {
    name: "inline-test-factory",
    rootDir: dir,
    foreman: "coder",
    workers: { coder: worker, reviewer, blocked },
    runners: { default: runner },
    scorers: {},
  } as unknown as CompiledFactory;

  const engine = new CloudAgentRunEngine({
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses: { "inline-test": harness },
    forceHarnessType: "inline-test",
    ...(options.inlineSubagents ? { inlineSubagents: options.inlineSubagents } : {}),
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses: { "inline-test": harness },
    runEngine: engine,
    forceHarnessType: "inline-test",
  });
  const server = startControlPlaneServer({
    factory,
    stateStore,
    orchestrator,
    runEngine: engine,
    enableCron: false,
    enableWorker: false,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => server.stop(true));

  const startRun = async (prompt: string, opts?: { budget?: { maxRunTokens?: number } }) => {
    const created = await engine.enqueueRun(
      {
        prompt,
        worker: "coder",
        repo: {
          cloneUrl: remote,
          baseBranch: "main",
          autoCreatePr: false,
        },
        ...(opts?.budget ? { budget: opts.budget } : {}),
      },
      { deferWake: true },
    );
    return created.run.id;
  };
  const run = async (prompt: string, opts?: { budget?: { maxRunTokens?: number } }) => {
    const runId = await startRun(prompt, opts);
    return engine.executeRun(runId);
  };
  const events = async (runId: string) => (await stateStore.listEvents({ runId })).map(({ event }) => event);
  const subagents = async (runId: string) => engine.listInlineSubagents(runId);
  const api = async (path: string) =>
    (await fetch(`http://127.0.0.1:${server.port}${path}`)).json() as Promise<any>;

  return {
    engine,
    stateStore,
    server,
    harness,
    staged,
    commands,
    startRun,
    run,
    events,
    subagents,
    api,
    allocations: () => allocations,
    allocateCalls,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}


describe("inline subagent configuration", () => {
  const BASE = `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: local }
`;

  test("defaults to 10 concurrent inline subagents and keeps the other defaults", () => {
    expect(DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT).toBe(10);
    expect(resolveInlineSubagentsConfig(undefined)).toEqual({
      enabled: true,
      maxConcurrentPerRun: 10,
      maxPerRun: 24,
      timeoutMs: 600_000,
      maxSummaryChars: 4_000,
    });
  });

  test("parses runtime.yaml inlineSubagents strictly, flooring positive values", () => {
    const profile = parseRuntimeYaml(
      `${BASE}
inlineSubagents:
  enabled: false
  maxConcurrentPerRun: 3
  maxPerRun: 40
  timeoutMs: 120000
  maxSummaryChars: 2000
`,
      { env: {}, strictEnv: false },
    );
    expect(profile.inlineSubagents).toEqual({
      enabled: false,
      maxConcurrentPerRun: 3,
      maxPerRun: 40,
      timeoutMs: 120000,
      maxSummaryChars: 2000,
    });
    expect(resolveInlineSubagentsConfig(profile.inlineSubagents)).toEqual({
      enabled: false,
      maxConcurrentPerRun: 3,
      maxPerRun: 40,
      timeoutMs: 120000,
      maxSummaryChars: 2000,
    });

    const floored = parseRuntimeYaml(
      `${BASE}
inlineSubagents:
  maxConcurrentPerRun: 0
  maxPerRun: 2.9
  timeoutMs:
`,
      { env: {}, strictEnv: false },
    );
    expect(floored.inlineSubagents).toEqual({ maxConcurrentPerRun: 1, maxPerRun: 2 });
  });

  test("rejects unknown keys and invalid runtime.yaml values", () => {
    expect(() =>
      parseRuntimeYaml(`${BASE}\ninlineSubagents: { maxConcurrent: 3 }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow("unknown setting: 'inlineSubagents.maxConcurrent'");
    expect(() =>
      parseRuntimeYaml(`${BASE}\ninlineSubagents: { enabled: maybe }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/enabled/);
    expect(() =>
      parseRuntimeYaml(`${BASE}\ninlineSubagents: { maxPerRun: lots }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/maxPerRun/);
    expect(() =>
      parseRuntimeYaml(`${BASE}\ninlineSubagents: []\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/mapping/);
  });

  test("guidance warns that concurrent subagents share one working tree", () => {
    const tool = MULTI_AGENT_MCP_TOOLS.find((item) => item.name === "spawn_subagent");
    expect(tool?.description).toMatch(/disjoint|read-only/i);
    const prompt = buildInlineSubagentSystemPrompt({
      parentRunId: "run-parent",
      subagentId: "sub-1",
      basePrompt: "You are a test worker.",
    });
    expect(prompt).toMatch(/concurrent|parallel/i);
    expect(prompt).toMatch(/disjoint|read-only/i);
  });
});

describe("in-sandbox subagents share the parent workspace", () => {
  test("edits are immediately visible, no new sandbox or apply step, isolated runtime dirs, and surfaced via API/events", async () => {
    const rt = await setup();
    const runId = await rt.startRun(`
      write("README.md", "one\\ntwo\\nPARENT\\n");
      const result = await call("spawn_subagent", {
        title: "Shared edit",
        wait: true,
        prompt: "if (!read('README.md').includes('PARENT')) throw new Error('parent change lost'); write('from-subagent.txt', 'hello from subagent'); write('docs/sub-report.md', '# report'); return 'subagent wrote both files';",
      });
      say({
        status: result.status,
        completed: result.completed,
        summary: result.result,
        sawImmediately: read("from-subagent.txt"),
      });
      write("parent-after.txt", "saw:" + read("from-subagent.txt"));
      return "parent finished";
    `);
    const final = await rt.engine.executeRun(runId);
    expect(final.status).toBe("succeeded");
    expect(rt.allocations()).toBe(1);
    expect(rt.allocateCalls[0]?.runId).toBe(runId);

    const parentReport = (await rt.events(runId))
      .filter((e) => e.kind === "assistant_text")
      .map((e) => JSON.parse((e as Extract<NormalizedEvent, { kind: "assistant_text" }>).text));
    expect(parentReport[0]).toMatchObject({
      status: "succeeded",
      completed: true,
      summary: "subagent wrote both files",
      sawImmediately: "hello from subagent",
    });

    const records = await rt.subagents(runId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      mode: "inline",
      parentRunId: runId,
      title: "Shared edit",
      status: "succeeded",
      summary: "subagent wrote both files",
      harnessType: "inline-test",
      workerName: "coder",
    });

    const eventKinds = (await rt.events(runId)).map((e) => e.kind);
    expect(eventKinds).toContain("subagent_started");
    expect(eventKinds).toContain("subagent_event");
    expect(eventKinds).toContain("subagent_completed");

    const detail = await rt.api(`/api/v1/runs/${runId}`);
    expect(detail.subagents).toHaveLength(1);
    expect(detail.subagents[0]).toMatchObject({
      id: records[0]!.id,
      mode: "inline",
      status: "succeeded",
      summary: "subagent wrote both files",
    });
    expect(detail.children).toEqual([]);
    expect(detail.run.outputs.inlineSubagents).toHaveLength(1);

    const subagentsEndpoint = await rt.api(`/api/v1/runs/${runId}/subagents`);
    expect(subagentsEndpoint.subagents).toHaveLength(1);
    const childrenEndpoint = await rt.api(`/api/v1/runs/${runId}/children`);
    expect(childrenEndpoint.children).toEqual([]);
    expect(childrenEndpoint.subagents).toHaveLength(1);

    // Parent and subagent staged files and session directories are distinct, and the subagent gets
    // no deepfactory-agents bridge (so it can't recursively act as the parent).
    const parentStage = rt.staged.find((s) => s.runtimeDir === "/run/factory/inline-test");
    const subStage = rt.staged.find((s) => s.runtimeDir.includes("/subagents/sub-"));
    expect(parentStage).toBeDefined();
    expect(subStage).toBeDefined();
    expect(parentStage!.mcpServers).toContain(MULTI_AGENT_MCP_SERVER_NAME);
    expect(subStage!.mcpServers).not.toContain(MULTI_AGENT_MCP_SERVER_NAME);
    const subBridge = Object.entries(subStage!.files).find(([path]) => path.endsWith("/bridge.json"));
    expect(JSON.parse(subBridge![1])).toEqual({});
    expect(subStage!.runtimeDir).not.toBe(parentStage!.runtimeDir);

    const parentCmd = rt.commands.find((c) => c.runtimeDir === "/run/factory/inline-test");
    const subCmd = rt.commands.find((c) => c.runtimeDir.includes("/subagents/sub-"));
    expect(parentCmd).toBeDefined();
    expect(subCmd).toBeDefined();
    expect(subCmd!.runtimeDir).not.toBe(parentCmd!.runtimeDir);
    expect(subCmd!.sessionStatePaths).not.toEqual(parentCmd!.sessionStatePaths);
    expect(subCmd!.sessionStatePaths[0]).toContain(subCmd!.runtimeDir);

    // Secrets and the MCP bearer token stay out of the subagent's staged files.
    const stagedText = [...Object.values(subStage!.files), subStage!.prompt].join("\n");
    expect(stagedText).not.toContain(SECRET);
    expect(stagedText).not.toContain("Bearer ");

    // The parent's final turn snapshot includes the subagent's edits (shared workspace, no apply step).
    const diff = await rt.engine.getRunDiff(runId);
    expect(diff?.untrackedFiles).toContain("from-subagent.txt");
    expect(diff?.untrackedFiles).toContain("docs/sub-report.md");
    expect(diff?.untrackedFiles).toContain("parent-after.txt");
    expect(diff?.unifiedDiff).toContain("+PARENT");
  }, 60_000);

  test("usage counts against the parent run, supports async wait/list and model/reasoning overrides", async () => {
    const rt = await setup();
    const final = await rt.run(`
      const started = await call("spawn_subagent", {
        title: "Async worker",
        wait: false,
        model: "override-model",
        reasoningLevel: "high",
        prompt: "emit({ kind: 'usage', usage: { inputTokens: 37, outputTokens: 5 } }); await sleep(80); write('async-file.txt', 'done'); return 'async result ready';",
      });
      const waited = await call("wait_for_subagents", { subagentIds: [started.subagentId], timeoutSec: 5 });
      const listed = await call("list_subagents", {});
      return JSON.stringify({
        startedStatus: started.status,
        startedModel: started.subagent.model,
        startedReasoning: started.subagent.reasoningLevel,
        completed: waited.completed,
        result: waited.results[0]?.summary,
        listedCount: listed.subagents.length,
      });
    `);
    expect(final.status).toBe("succeeded");
    const report = JSON.parse(String(final.outputs?.summary ?? "{}"));
    expect(report).toMatchObject({
      startedStatus: "running",
      startedModel: "override-model",
      startedReasoning: "high",
      completed: true,
      result: "async result ready",
      listedCount: 1,
    });
    expect(final.usage).toMatchObject({ inputTokens: 37, outputTokens: 5 });

    const subCommand = rt.commands.find((c) => c.runtimeDir.includes("/subagents/sub-"));
    expect(subCommand?.model).toBe("override-model");
    expect(subCommand?.reasoningLevel).toBe("high");

    const record = (await rt.subagents(final.id))[0]!;
    expect(record.usage).toMatchObject({ inputTokens: 37, outputTokens: 5 });
    expect(record.status).toBe("succeeded");
  }, 60_000);

  test("background subagent that outlives the parent turn is drained before the turn snapshot", async () => {
    const rt = await setup();
    const final = await rt.run(`
      const started = await call("spawn_subagent", {
        wait: false,
        prompt: "await sleep(120); write('late-from-subagent.txt', 'late'); return 'late done';",
      });
      return "parent turn ended before subagent";
    `);
    expect(final.status).toBe("succeeded");
    const records = await rt.subagents(final.id);
    expect(records[0]?.status).toBe("succeeded");
    const diff = await rt.engine.getRunDiff(final.id);
    expect(diff?.untrackedFiles).toContain("late-from-subagent.txt");
  }, 60_000);

  test("allows 10 concurrent inline subagents by default and refuses an 11th", async () => {
    const rt = await setup();
    const final = await rt.run(`
      const ids = [];
      for (let i = 0; i < 10; i += 1) {
        const started = await call("spawn_subagent", {
          wait: false,
          prompt: "while (!read('.release') && Date.now() < " + (Date.now() + 5000) + ") await sleep(20); return 'done';",
        });
        ids.push(started.subagentId);
      }
      const eleventh = await call("spawn_subagent", { wait: false, prompt: "return 'never';" });
      write(".release", "go");
      const waited = await call("wait_for_subagents", { subagentIds: ids, timeoutSec: 10 });
      return JSON.stringify({
        started: ids.length,
        eleventhError: eleventh.error ?? null,
        completed: waited.completed,
        finished: waited.results.filter((r) => r.status === "succeeded").length,
      });
    `);
    expect(final.status).toBe("succeeded");
    const report = JSON.parse(String(final.outputs?.summary ?? "{}"));
    expect(report).toEqual({
      started: 10,
      eleventhError: expect.stringContaining("limit: 10"),
      completed: true,
      finished: 10,
    });
    const records = await rt.subagents(final.id);
    expect(records).toHaveLength(10);
    expect(records.every((record) => record.status === "succeeded")).toBe(true);
  }, 60_000);

  test("explicit maxConcurrentPerRun override is still enforced as a hard throw alongside the total cap", async () => {
    const rt = await setup({
      inlineSubagents: { maxConcurrentPerRun: 1, maxPerRun: 2 },
    });
    const final = await rt.run(`
      const first = await call("spawn_subagent", {
        wait: false,
        prompt: "await sleep(150); return 'first done';",
      });
      const second = await call("spawn_subagent", { wait: true, prompt: "return 'second';" });
      await call("wait_for_subagents", { subagentIds: [first.subagentId], timeoutSec: 5 });
      const third = await call("spawn_subagent", { wait: true, prompt: "return 'third';" });
      const fourth = await call("spawn_subagent", { wait: true, prompt: "return 'fourth';" });
      return JSON.stringify({
        secondError: second.error ?? null,
        thirdStatus: third.status,
        fourthError: fourth.error ?? null,
      });
    `);
    expect(final.status).toBe("succeeded");
    const report = JSON.parse(String(final.outputs?.summary ?? "{}"));
    expect(report.secondError).toContain("limit: 1");
    expect(report.thirdStatus).toBe("succeeded");
    expect(report.fourthError).toContain("most it may start (2)");
    expect(await rt.subagents(final.id)).toHaveLength(2);
  }, 60_000);

  test("parent budget stops a subagent and counts its usage", async () => {
    const rt = await setup();
    const final = await rt.run(
      `
      const result = await call("spawn_subagent", {
        wait: true,
        prompt: "emit({ kind: 'usage', usage: { inputTokens: 100, outputTokens: 5 } }); await sleep(5000); return 'never';",
      });
      return JSON.stringify(result);
      `,
      { budget: { maxRunTokens: 50 } },
    );
    expect(final.status).toBe("failed");
    expect(final.errorCode).toBe("BUDGET_EXCEEDED");
    const events = await rt.events(final.id);
    expect(events.some((e) => e.kind === "error" && e.code === "BUDGET_EXCEEDED")).toBe(true);
    const records = await rt.subagents(final.id);
    expect(records[0]?.status).toBe("cancelled");
    expect(final.usage?.inputTokens).toBeGreaterThanOrEqual(100);
  }, 60_000);

  test("worker override enforces spawnableBy, stages the worker's prompt, and unsafe harness adapters are refused", async () => {
    const rt = await setup();
    const final = await rt.run(`
      const reviewer = await call("spawn_subagent", {
        worker: "reviewer",
        wait: true,
        prompt: "write('review.txt', 'looks good'); return 'reviewed';",
      });
      const blocked = await call("spawn_subagent", { worker: "blocked", prompt: "nope" });
      const unknown = await call("spawn_subagent", { worker: "missing", prompt: "nope" });
      return JSON.stringify({
        reviewerStatus: reviewer.status,
        reviewerWorker: reviewer.subagent.workerName,
        reviewerModel: reviewer.subagent.model,
        blockedError: blocked.error ?? null,
        unknownError: unknown.error ?? null,
      });
    `);
    expect(final.status).toBe("succeeded");
    const report = JSON.parse(String(final.outputs?.summary ?? "{}"));
    expect(report).toMatchObject({
      reviewerStatus: "succeeded",
      reviewerWorker: "reviewer",
      reviewerModel: "review-model",
    });
    expect(report.blockedError).toContain("not permitted");
    expect(report.unknownError).toContain("isn't in this factory");
    const subStage = rt.staged.find((s) => s.runtimeDir.includes("/subagents/sub-"));
    expect(subStage?.prompt).toContain("You are a reviewer.");

    const stateful = {
      type: "stateful",
      runtimeDir: "/run/factory/stateful",
      sessionStatePaths: ["/run/factory/stateful/sessions"],
      buildStagedFiles: () => ({}),
      buildCommand: () => ({ cmd: ["true"], env: {} }),
      parseOutputLine: () => null,
    };
    expect(() => isolateSubagentHarness(stateful, "/run/factory/stateful/subagents/sub-1")).toThrow(
      /withRuntimeDir/
    );
  }, 60_000);

  test("cancelling the parent stops its running inline subagent without leaving an orphan process", async () => {
    const rt = await setup();
    const runId = await rt.startRun(`
      await call("spawn_subagent", {
        wait: true,
        prompt: "emit({ kind: 'assistant_text', text: String(process.pid) }); await sleep(30000); return 'never';",
      });
      return 'done';
    `);
    const execution = rt.engine.executeRun(runId);
    let childPid: number | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && childPid === undefined) {
      const subagents = await rt.subagents(runId).catch(() => []);
      if (subagents.length > 0) {
        const events = await rt.events(runId);
        for (const event of events) {
          if (event.kind === "subagent_event" && event.event.kind === "assistant_text") {
            const parsed = Number(event.event.text);
            if (Number.isInteger(parsed) && parsed > 0) childPid = parsed;
          }
        }
      }
      if (childPid === undefined) await sleep(20);
    }
    expect(childPid).toBeDefined();
    const startedCancel = Date.now();
    await rt.engine.cancelRun(runId);
    const final = await execution;
    expect(Date.now() - startedCancel).toBeLessThan(5_000);
    expect(final.status).toBe("cancelled");
    const records = await rt.subagents(runId);
    expect(records[0]?.status).toBe("cancelled");
    let alive = true;
    for (let i = 0; i < 50; i += 1) {
      try {
        process.kill(childPid!, 0);
      } catch {
        alive = false;
        break;
      }
      await sleep(20);
    }
    expect(alive).toBe(false);
  }, 60_000);
});
