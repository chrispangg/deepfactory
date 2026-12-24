import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@specfoundry/adapter-harness-claude";
import { CodexHarnessAdapter } from "@specfoundry/adapter-harness-codex";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type {
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  NormalizedEvent,
} from "@specfoundry/protocol";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  createRunScopedToken,
  DeterministicBlueprintEvaluator,
  MULTI_AGENT_MCP_PATH,
  MULTI_AGENT_MCP_SERVER_NAME,
  RunWorkerPool,
  startControlPlaneServer,
  verifyRunScopedToken,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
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

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function createBareGitRepo(rootDir: string): string {
  const bareDir = join(rootDir, "remote.git");
  const seedDir = join(rootDir, "seed");
  runGit(["init", "--bare", "-b", "main", bareDir], rootDir);
  runGit(["clone", bareDir, seedDir], rootDir);
  runGit(["config", "user.name", "SpecFoundry Test"], seedDir);
  runGit(["config", "user.email", "test@specfoundry.dev"], seedDir);
  writeFileSync(join(seedDir, "README.md"), "# Demo Repo\n", "utf8");
  runGit(["add", "README.md"], seedDir);
  runGit(["commit", "-m", "initial commit"], seedDir);
  runGit(["push", "-u", "origin", "main"], seedDir);
  return bareDir;
}

/**
 * Harness that writes a deterministic file edit inside the sandbox workspace and emits
 * mock NDJSON completion events so we can verify Blueprint cross-stage git diff continuity.
 */
class StageFileWriterHarness implements HarnessAdapter {
  readonly type = "stage-writer";
  readonly sessionStatePaths: string[] = [];

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    return {
      "/run/factory/stage-writer/mcp.json": JSON.stringify({ mcpServers: ctx.mcpServers }, null, 2),
      "/run/factory/stage-writer/system-prompt.md": ctx.systemPrompt,
    };
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const script = [
      'const fs = require("node:fs");',
      'const prompt = process.env.STAGE_PROMPT || "";',
      'if (prompt.includes("Blueprint Stage: triage")) {',
      '  fs.appendFileSync("README.md", "\\n- triaged by stage 1\\n");',
      '  fs.writeFileSync("triage-notes.txt", "triage complete\\n");',
      '} else if (prompt.includes("Blueprint Stage: spec")) {',
      '  const notes = fs.existsSync("triage-notes.txt") ? fs.readFileSync("triage-notes.txt", "utf8").trim() : "MISSING";',
      '  fs.appendFileSync("README.md", `- spec saw: ${notes}\\n`);',
      '}',
      'console.log(JSON.stringify({ kind: "session_init", sessionId: "sess-bp-1", harnessType: "stage-writer" }));',
      'console.log(JSON.stringify({ kind: "assistant_text", text: "Stage completed cleanly." }));',
      'console.log(JSON.stringify({ kind: "run_completed", status: "succeeded", summary: "Stage completed cleanly." }));',
    ].join(" ");
    return {
      cmd: ["bun", "-e", script],
      env: { ...req.authEnv, STAGE_PROMPT: req.prompt },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const t = line.trim();
    if (!t.startsWith("{")) return null;
    try {
      return JSON.parse(t) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

describe("Unified BlueprintOrchestrator + In-Sandbox Multi-Agent MCP Bridge", () => {
  test("HMAC run-scoped tokens verify valid tokens and reject tampering, wrong secret, or expiry", () => {
    const secret = "super-secret-signing-key";
    const token = createRunScopedToken("run-abc123", secret, 3600);
    const verified = verifyRunScopedToken(token, secret);
    expect(verified?.runId).toBe("run-abc123");

    // Wrong secret
    expect(verifyRunScopedToken(token, "wrong-secret")).toBeNull();
    // Tampered signature
    expect(verifyRunScopedToken(`${token}x`, secret)).toBeNull();
    // Issued by a version that put tokens where an agent could commit them
    const body = Buffer.from(
      JSON.stringify({ runId: "run-abc123", exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url");
    const signature = createHmac("sha256", secret).update(body).digest("base64url");
    expect(verifyRunScopedToken(`sf_run_${body}.${signature}`, secret)).toBeNull();
    // Expired
    const expired = createRunScopedToken("run-old", secret, -10);
    expect(verifyRunScopedToken(expired, secret)).toBeNull();
  });

  test("POST /api/v1/mcp/multi-agent enforces auth, spawnableBy, family scoping, mailbox, and wait_for_children", async () => {
    const dir = createTempDir("specfoundry-mcp-");
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample-factory failed to compile");

    const factory = {
      ...compiled.factory,
      workers: {
        ...compiled.factory.workers,
        implementer: {
          ...compiled.factory.workers.implementer!,
          spawnableBy: ["foreman"],
        },
      },
    };

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({
      env: {
        NPM_READ_TOKEN: "test-npm",
        ANTHROPIC_API_KEY: "test-ant",
        OPENAI_API_KEY: "test-oai",
        SENTRY_API_TOKEN: "test-sentry",
      },
    });
    const harnesses = { mock: new MockHarnessAdapter() };
    const tokenSecret = "test-mcp-secret";

    const runEngine = new CloudAgentRunEngine({
      factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      runEngine,
      forceHarnessType: "mock",
    });
    const handler = createControlPlaneHandler({
      factory,
      stateStore,
      orchestrator,
      runEngine,
      mcpTokenSecret: tokenSecret,
      eventBus: new ControlPlaneEventBus(),
    });

    const callMcp = async (token: string | null, method: string, params?: Record<string, unknown>) =>
      handler(
        new Request(`http://localhost${MULTI_AGENT_MCP_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );

    try {
      // 1. Reject unauthenticated request
      const unauth = await callMcp(null, "initialize");
      expect(unauth.status).toBe(401);

      // Create parent foreman run and an unrelated run
      const parent = await runEngine.enqueueRun(
        { prompt: "Coordinate audit", worker: "foreman", harness: "mock" },
        { deferWake: true },
      );
      const unrelated = await runEngine.enqueueRun(
        { prompt: "Unrelated task", worker: "foreman", harness: "mock" },
        { deferWake: true },
      );

      const parentToken = createRunScopedToken(parent.run.id, tokenSecret);

      // 2. initialize & tools/list
      const initRes = await callMcp(parentToken, "initialize");
      expect(initRes.status).toBe(200);
      const initJson = (await initRes.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      expect(initJson.result.protocolVersion).toBe("2025-03-26");
      expect(initJson.result.serverInfo.name).toBe(MULTI_AGENT_MCP_SERVER_NAME);

      const listToolsRes = await callMcp(parentToken, "tools/list");
      const listToolsJson = (await listToolsRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listToolsJson.result.tools.map((t) => t.name)).toEqual([
        "spawn_child_run",
        "list_child_runs",
        "get_child_run",
        "get_child_changes",
        "apply_child_changes",
        "send_mailbox_message",
        "read_mailbox",
        "wait_for_children",
      ]);

      // 3. spawn_child_run (wait: true) executes implementer child synchronously
      const spawnRes = await callMcp(parentToken, "tools/call", {
        name: "spawn_child_run",
        arguments: {
          prompt: "Verify rate limiter edge cases",
          worker: "implementer",
          wait: true,
        },
      });
      const spawnJson = (await spawnRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(spawnJson.result.isError).toBe(false);
      const spawned = JSON.parse(spawnJson.result.content[0]!.text) as {
        run: { id: string; parentRunId: string; status: string };
      };
      expect(spawned.run.parentRunId).toBe(parent.run.id);
      expect(spawned.run.status).toBe("succeeded");

      // 4. Child cannot spawn implementer (spawnableBy=["foreman"]) -> isError: true
      const active = await runEngine.spawnChildRun(
        parent.run.id,
        { prompt: "Still going", worker: "implementer" },
        { deferWake: true },
      );
      const childToken = createRunScopedToken(active.run.id, tokenSecret);
      const deniedSpawn = await callMcp(childToken, "tools/call", {
        name: "spawn_child_run",
        arguments: { prompt: "Escalate", worker: "implementer" },
      });
      const deniedJson = (await deniedSpawn.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(deniedJson.result.isError).toBe(true);
      expect(deniedJson.result.content[0]!.text).toContain("not permitted");

      // 5. Lateral access to unrelated run is denied
      const lateralRes = await callMcp(parentToken, "tools/call", {
        name: "get_child_run",
        arguments: { runId: unrelated.run.id },
      });
      const lateralJson = (await lateralRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(lateralJson.result.isError).toBe(true);
      expect(lateralJson.result.content[0]!.text).toContain("Access denied");

      // 5b. get_child_run returns the child's workspace diff, not just stats
      const childViewRes = await callMcp(parentToken, "tools/call", {
        name: "get_child_run",
        arguments: { runId: spawned.run.id },
      });
      const childViewJson = (await childViewRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(childViewJson.result.isError).toBe(false);
      const childView = JSON.parse(childViewJson.result.content[0]!.text) as {
        diffStats: unknown;
        unifiedDiff: string;
        untrackedFiles: string[];
      };
      expect(typeof childView.unifiedDiff).toBe("string");
      expect(Array.isArray(childView.untrackedFiles)).toBe(true);

      // 6. read_mailbox sees child's automatic result and marks it read
      const readRes = await callMcp(parentToken, "tools/call", {
        name: "read_mailbox",
        arguments: { unreadOnly: true, markAsRead: true },
      });
      const readJson = (await readRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      const mailboxData = JSON.parse(readJson.result.content[0]!.text) as {
        messages: Array<{ kind: string; fromRunId: string; readAt?: string }>;
      };
      expect(mailboxData.messages.some((m) => m.kind === "result" && m.fromRunId === spawned.run.id)).toBe(
        true,
      );
      expect(mailboxData.messages.every((m) => Boolean(m.readAt))).toBe(true);

      // 7. send_mailbox_message from child to parent succeeds
      const sendRes = await callMcp(childToken, "tools/call", {
        name: "send_mailbox_message",
        arguments: { toRunId: parent.run.id, kind: "status", body: "All tests green" },
      });
      const sendJson = (await sendRes.json()) as { result: { isError: boolean } };
      expect(sendJson.result.isError).toBe(false);

      // 8. wait_for_children returns completed children and results immediately
      const waitRes = await callMcp(parentToken, "tools/call", {
        name: "wait_for_children",
        arguments: { runIds: [spawned.run.id], timeoutSec: 5 },
      });
      const waitJson = (await waitRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      const waitData = JSON.parse(waitJson.result.content[0]!.text) as {
        completed: boolean;
        children: Array<{ id: string }>;
      };
      expect(waitData.completed).toBe(true);
      expect(waitData.children.map((c) => c.id)).toContain(spawned.run.id);
    } finally {
      stateStore.close();
    }
  });

  test("live agent inside a sandbox invokes injected specfoundry-agents MCP over real HTTP server", async () => {
    const dir = createTempDir("specfoundry-live-mcp-");
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample-factory failed to compile");

    // Harness that reads the staged specfoundry-agents MCP URL & Bearer header and calls spawn_child_run!
    class LiveMcpCallingHarness implements HarnessAdapter {
      readonly type = "mcp-caller";
      readonly sessionStatePaths: string[] = [];

      buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
        return {
          "/run/factory/mcp-caller/mcp-bridge.json": JSON.stringify(ctx.mcpServers[MULTI_AGENT_MCP_SERVER_NAME] ?? {}),
        };
      }

      buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
        const script = [
          'const fs = require("node:fs");',
          '(async () => {',
          '  const cfg = JSON.parse(fs.readFileSync(process.env.BRIDGE_CONFIG, "utf8"));',
          '  if (process.env.SHOULD_SPAWN === "1") {',
          '    const res = await fetch(cfg.url, {',
          '      method: "POST",',
          '      headers: { "content-type": "application/json", ...cfg.headers },',
          '      body: JSON.stringify({',
          '        jsonrpc: "2.0", id: 1, method: "tools/call",',
          '        params: { name: "spawn_child_run", arguments: { prompt: "Child work from sandbox", harness: "mock", wait: true } }',
          '      })',
          '    });',
          '    const body = await res.json();',
          '    console.log(JSON.stringify({ kind: "assistant_text", text: "SPAWN_OK:" + body.result.content[0].text }));',
          '  } else {',
          '    console.log(JSON.stringify({ kind: "assistant_text", text: "Leaf work done" }));',
          '  }',
          '  console.log(JSON.stringify({ kind: "run_completed", status: "succeeded", summary: "Done via MCP" }));',
          '})().catch((e) => { console.error(e); process.exit(1); });',
        ].join(" ");
        return {
          cmd: ["bun", "-e", script],
          env: {
            ...req.authEnv,
            BRIDGE_CONFIG: `${req.rootDir}/run/factory/mcp-caller/mcp-bridge.json`,
            SHOULD_SPAWN: req.prompt.includes("DELEGATE") ? "1" : "0",
          },
        };
      }

      parseOutputLine(line: string): NormalizedEvent | null {
        const t = line.trim();
        if (!t.startsWith("{")) return null;
        try {
          return JSON.parse(t) as NormalizedEvent;
        } catch {
          return null;
        }
      }
    }

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({
      env: {
        NPM_READ_TOKEN: "test-npm",
        ANTHROPIC_API_KEY: "test-ant",
        OPENAI_API_KEY: "test-oai",
        SENTRY_API_TOKEN: "test-sentry",
      },
    });
    const harnesses = {
      mock: new MockHarnessAdapter(),
      "mcp-caller": new LiveMcpCallingHarness(),
    };

    const runEngine = new CloudAgentRunEngine({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      runEngine,
    });
    const workerPool = new RunWorkerPool({ engine: runEngine, stateStore, pollIntervalMs: 50 });

    const server = startControlPlaneServer({
      factory: compiled.factory,
      stateStore,
      orchestrator,
      runEngine,
      workerPool,
      enableCron: false,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      // Verify server automatically configured multiAgentMcp on runEngine
      expect(runEngine.getMultiAgentMcpConfig()?.controlPlaneUrl).toContain(`:${server.port}`);

      const created = await runEngine.enqueueRun(
        { prompt: "DELEGATE subtask via MCP", worker: "foreman", harness: "mcp-caller" },
        { deferWake: true },
      );
      const finished = await runEngine.executeRun(created.run.id);
      expect(finished.status).toBe("succeeded");

      // Parent should now have 1 completed child run spawned directly from inside the sandbox!
      const children = await runEngine.listChildRuns(created.run.id);
      expect(children).toHaveLength(1);
      expect(children[0]?.status).toBe("succeeded");
      expect(children[0]?.parentRunId).toBe(created.run.id);
    } finally {
      server.stop(true);
      stateStore.close();
    }
  });

  test("unified BlueprintOrchestrator hydrates git repo, carries diff snapshot across stages, and serves /api/v1/runs/:id/diff", async () => {
    const dir = createTempDir("specfoundry-bp-unified-");
    const bareRepo = createBareGitRepo(dir);
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample-factory failed to compile");

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({
      env: {
        NPM_READ_TOKEN: "test-npm",
        ANTHROPIC_API_KEY: "test-ant",
        OPENAI_API_KEY: "test-oai",
        SENTRY_API_TOKEN: "test-sentry",
      },
    });
    const harnesses = { "stage-writer": new StageFileWriterHarness() };

    const runEngine = new CloudAgentRunEngine({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "stage-writer",
      multiAgentMcp: {
        controlPlaneUrl: "http://127.0.0.1:4310",
        tokenSecret: "bp-mcp-secret",
      },
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      runEngine,
      forceHarnessType: "stage-writer",
      evaluator: new DeterministicBlueprintEvaluator({
        gateOverrides: { schema_signoff: false },
        stageTransitions: { triage: "spec", spec: "end" },
      }),
    });

    try {
      const task = await orchestrator.startTask(compiled.factory, {
        prompt: "Update README through triage and spec stages",
        triggerSource: "api",
        repo: {
          cloneUrl: bareRepo,
          baseBranch: "main",
          autoCreatePr: false,
        },
      });

      const outcome = await orchestrator.runUntilBlocked(task.id);
      expect(outcome.task.status).toBe("completed");

      const stageRuns = await stateStore.listRunsForTask(task.id);
      expect(stageRuns.map((r) => r.stageName)).toEqual(["triage", "spec"]);

      // Stage 2 (spec) restored stage 1's untracked file and diff, and captured the combined unified diff!
      const specRun = stageRuns[1]!;
      expect(specRun.workspaceSnapshotKey).toBeTruthy();
      const diff = await runEngine.getRunDiff(specRun.id);
      expect(diff).not.toBeNull();
      expect(diff?.unifiedDiff).toContain("triaged by stage 1");
      expect(diff?.unifiedDiff).toContain("spec saw: triage complete");
      expect(diff?.untrackedFiles).toContain("triage-notes.txt");
    } finally {
      stateStore.close();
    }
  });

  test("ClaudeCodeHarnessAdapter and CodexHarnessAdapter stage HTTP MCP config with Authorization headers", () => {
    const mcpServers = {
      [MULTI_AGENT_MCP_SERVER_NAME]: {
        url: `http://127.0.0.1:4310${MULTI_AGENT_MCP_PATH}`,
        headers: { Authorization: "Bearer sf_run_demo" },
      },
    };

    const claudeFiles = new ClaudeCodeHarnessAdapter().buildStagedFiles({
      systemPrompt: "Test",
      skills: [],
      mcpServers,
    });
    const claudeMcp = JSON.parse(claudeFiles["/run/factory/claude/mcp.json"]!) as {
      mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
    };
    expect(claudeMcp.mcpServers[MULTI_AGENT_MCP_SERVER_NAME]).toEqual({
      type: "http",
      url: `http://127.0.0.1:4310${MULTI_AGENT_MCP_PATH}`,
      headers: { Authorization: "Bearer sf_run_demo" },
    });

    const codexFiles = new CodexHarnessAdapter().buildStagedFiles({
      systemPrompt: "Test",
      skills: [],
      mcpServers,
    });
    const codexToml = codexFiles["/run/factory/codex/config.toml"]!;
    expect(codexToml).toContain(`url = "http://127.0.0.1:4310${MULTI_AGENT_MCP_PATH}"`);
    expect(codexToml).toContain('http_headers = { "Authorization" = "Bearer sf_run_demo" }');
  });
});
