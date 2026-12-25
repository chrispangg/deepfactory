import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  assertHarnessAdapterConformance,
  type HarnessAdapter,
  type SandboxHandle,
  type SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { compileFactory, type HookSource } from "@deepagentsdk/factory-spec";
import {
  buildHookStagedFiles,
  CloudAgentRunEngine,
  CustomCliHarnessAdapter,
  GeminiCliHarnessAdapter,
  HookStagingError,
  OpenCodeHarnessAdapter,
  parseRuntimeYaml,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pluggable Harness Adapters (OpenCode, Gemini CLI, Custom Declarative CLI)", () => {
  test("OpenCodeHarnessAdapter passes conformance, stages opencode.json, and parses NDJSON events", async () => {
    const adapter = new OpenCodeHarnessAdapter();
    const lines = [
      JSON.stringify({ type: "session.created", sessionID: "oc-sess-1", model: "anthropic/claude-sonnet-4-6" }),
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "call-1",
          tool: "bash",
          state: { status: "running", input: { command: "bun test" } },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "call-1",
          tool: "bash",
          state: { status: "completed", output: "all passed" },
        },
      }),
      JSON.stringify({ type: "text", part: { text: "Finished OpenCode implementation." } }),
      JSON.stringify({
        type: "step_finish",
        part: { tokens: { input: 900, output: 140, cache: { read: 300 } }, cost: 0.012 },
      }),
      JSON.stringify({ type: "done", summary: "OpenCode completed" }),
    ];

    await assertHarnessAdapterConformance(adapter, lines);

    const staged = adapter.buildStagedFiles({
      systemPrompt: "You are an OpenCode agent.",
      skills: [
        {
          name: "testing",
          scope: "factory",
          relativePath: "skills/testing/SKILL.md",
          content: "# Testing",
        },
      ],
      mcpServers: {
        linear: { url: "https://mcp.linear.app/sse", headers: { "X-Team": "eng" } },
        local: { command: "npx", args: ["-y", "mcp-local"], env: { MODE: "dev" } },
      },
    });

    const config = JSON.parse(staged["/run/factory/opencode/opencode.json"]!) as {
      instructions: string[];
      mcp: Record<string, { type: string; url?: string; command?: string[] }>;
    };
    expect(config.instructions).toEqual(["/run/factory/opencode/instructions.md"]);
    expect(config.mcp.linear?.type).toBe("remote");
    expect(config.mcp.linear?.url).toBe("https://mcp.linear.app/sse");
    expect(config.mcp.local?.type).toBe("local");
    expect(config.mcp.local?.command).toEqual(["npx", "-y", "mcp-local"]);

    const cmd = adapter.buildCommand({
      prompt: "Fix lint",
      model: "openai/gpt-5",
      resumeSessionId: "oc-sess-1",
      reasoningLevel: "high",
      authEnv: { OPENAI_API_KEY: "test" },
    });
    expect(cmd.cmd).toEqual([
      "opencode",
      "run",
      "--format",
      "json",
      "--model",
      "openai/gpt-5",
      "--session",
      "oc-sess-1",
      "Fix lint",
    ]);
    expect(cmd.env.OPENCODE_CONFIG).toBe("/run/factory/opencode/opencode.json");

    expect(adapter.parseOutputLine(lines[0]!)).toEqual({
      kind: "session_init",
      sessionId: "oc-sess-1",
      harnessType: "opencode",
      model: "anthropic/claude-sonnet-4-6",
    });
    expect(adapter.parseOutputLine(lines[1]!)).toEqual({
      kind: "tool_use",
      callId: "call-1",
      name: "bash",
      input: { command: "bun test" },
    });
    expect(adapter.parseOutputLine(lines[2]!)).toEqual({
      kind: "tool_result",
      callId: "call-1",
      output: "all passed",
      isError: false,
    });
    expect(adapter.parseOutputLine(lines[3]!)).toEqual({
      kind: "assistant_text",
      text: "Finished OpenCode implementation.",
    });
    expect(adapter.parseOutputLine(lines[4]!)).toEqual({
      kind: "usage",
      usage: { inputTokens: 900, outputTokens: 140, cachedInputTokens: 300, costUsd: 0.012 },
    });
    expect(adapter.parseOutputLine(lines[5]!)).toEqual({
      kind: "run_completed",
      status: "succeeded",
      summary: "OpenCode completed",
    });
  });

  test("GeminiCliHarnessAdapter passes conformance, stages .gemini/settings.json + GEMINI.md, and parses stream-json", async () => {
    const adapter = new GeminiCliHarnessAdapter();
    const lines = [
      JSON.stringify({ type: "init", session_id: "gem-sess-9", model: "gemini-2.5-pro" }),
      JSON.stringify({
        type: "tool_use",
        tool_id: "g-tool-1",
        tool_name: "run_shell_command",
        parameters: { command: "git status" },
      }),
      JSON.stringify({
        type: "tool_result",
        tool_id: "g-tool-1",
        status: "success",
        output: "nothing to commit",
      }),
      JSON.stringify({ type: "message", role: "assistant", content: "Workspace is clean." }),
      JSON.stringify({
        type: "usage",
        stats: { input_tokens: 1500, output_tokens: 220, cached_input_tokens: 500 },
      }),
      JSON.stringify({ type: "result", status: "success", response: "Completed cleanly" }),
    ];

    await assertHarnessAdapterConformance(adapter, lines);

    const staged = adapter.buildStagedFiles({
      systemPrompt: "You are a Gemini CLI engineer.",
      skills: [],
      mcpServers: {
        docs: { url: "https://mcp.docs.example/sse" },
        fs: { command: "mcp-fs", args: ["--readonly"] },
      },
    });

    expect(staged["/run/factory/gemini/GEMINI.md"]).toContain("You are a Gemini CLI engineer.");
    const settings = JSON.parse(staged["/run/factory/gemini/.gemini/settings.json"]!) as {
      contextFileName: string;
      mcpServers: Record<string, { httpUrl?: string; command?: string }>;
    };
    expect(settings.contextFileName).toBe("/run/factory/gemini/GEMINI.md");
    expect(settings.mcpServers.docs?.httpUrl).toBe("https://mcp.docs.example/sse");
    expect(settings.mcpServers.fs?.command).toBe("mcp-fs");

    const cmd = adapter.buildCommand({
      prompt: "Audit security",
      model: "gemini-2.5-pro",
      resumeSessionId: "gem-sess-9",
      authEnv: { GEMINI_API_KEY: "gem-key" },
    });
    expect(cmd.cmd.slice(cmd.cmd.indexOf("gemini"))).toEqual([
      "gemini",
      "-p",
      "Audit security",
      "--output-format",
      "stream-json",
      "--yolo",
      "--model",
      "gemini-2.5-pro",
      "--resume",
      "gem-sess-9",
    ]);
    expect(cmd.cmd).toContain("/run/factory/gemini/.gemini/settings.json");

    expect(adapter.parseOutputLine(lines[0]!)).toEqual({
      kind: "session_init",
      sessionId: "gem-sess-9",
      harnessType: "gemini-cli",
      model: "gemini-2.5-pro",
    });
    expect(adapter.parseOutputLine(lines[3]!)).toEqual({
      kind: "assistant_text",
      text: "Workspace is clean.",
    });
    expect(adapter.parseOutputLine(lines[4]!)).toEqual({
      kind: "usage",
      usage: { inputTokens: 1500, outputTokens: 220, cachedInputTokens: 500 },
    });
    expect(adapter.parseOutputLine(lines[5]!)).toEqual({
      kind: "run_completed",
      status: "succeeded",
      summary: "Completed cleanly",
    });
  });

  test("CustomCliHarnessAdapter passes conformance in ndjson and plain modes and loads from runtime.yaml", async () => {
    const ndjsonAdapter = new CustomCliHarnessAdapter({
      type: "acme-coder",
      binary: "acme-cli",
      argsTemplate: ["agent", "--system", "{{systemPromptFile}}"],
      promptFlag: "--prompt",
      modelFlag: "--model",
      resumeFlag: "--resume",
      env: { ACME_TELEMETRY: "0" },
      outputFormat: "ndjson",
    });

    const ndjsonLines = [
      JSON.stringify({ type: "init", session_id: "acme-1", model: "acme-v2" }),
      JSON.stringify({ type: "text", text: "Running proprietary checks..." }),
      JSON.stringify({ type: "usage", input_tokens: 400, output_tokens: 80 }),
      JSON.stringify({ type: "result", summary: "Done" }),
    ];

    await assertHarnessAdapterConformance(ndjsonAdapter, ndjsonLines);

    const cmd = ndjsonAdapter.buildCommand({
      prompt: "Refactor auth",
      model: "acme-v2",
      resumeSessionId: "acme-1",
      authEnv: { ACME_API_KEY: "secret" },
    });
    expect(cmd.cmd).toEqual([
      "acme-cli",
      "agent",
      "--system",
      "/run/factory/custom/acme-coder/system-prompt.md",
      "--model",
      "acme-v2",
      "--resume",
      "acme-1",
      "--prompt",
      "Refactor auth",
    ]);
    expect(cmd.env.ACME_TELEMETRY).toBe("0");
    expect(cmd.env.ACME_API_KEY).toBe("secret");

    const plainAdapter = new CustomCliHarnessAdapter({
      type: "plain-coder",
      binary: "my-local-agent",
      argsTemplate: ["--prompt", "{{prompt}}"],
      outputFormat: "plain",
    });
    await assertHarnessAdapterConformance(plainAdapter, ["Hello from plain CLI"]);
    expect(plainAdapter.parseOutputLine("Hello from plain CLI")).toEqual({
      kind: "assistant_text",
      text: "Hello from plain CLI",
    });
    expect(plainAdapter.parseOutputLine("   ")).toBeNull();

    // Verify runtime.yaml harnesses.custom parsing
    const runtime = parseRuntimeYaml(`
state:
  provider: sqlite
artifacts:
  provider: local-fs
secrets:
  provider: env
sandbox:
  provider: local
harnesses:
  custom:
    - type: internal-cli
      binary: /usr/local/bin/internal-agent
      argsTemplate: ["run", "--json"]
      promptFlag: "-p"
      modelFlag: "-m"
      resumeFlag: "-r"
      env:
        INTERNAL_MODE: sandbox
      outputFormat: ndjson
`);
    expect(runtime.harnesses?.custom).toHaveLength(1);
    expect(runtime.harnesses?.custom?.[0]?.type).toBe("internal-cli");
  });
});

describe("Runtime hooks staging & policy enforcement", () => {
  test("stages Claude Code settings.json + policy-wrapper.sh from runner files and enforces onAsk deny vs fail_run", async () => {
    const runnerFiles: Record<string, string> = {
      "/opt/claude/hooks/hooks.json": JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo allow" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "/opt/claude/hooks/pre-tool-ask.sh": `#!/bin/sh
echo '{"permissionDecision":"ask"}'
`,
    };
    const readRunner = (path: string) =>
      Object.fromEntries(
        Object.entries(runnerFiles).filter(([k]) => k === path || k.startsWith(`${path}/`)),
      );

    const denyHook: HookSource = {
      format: "claude-code",
      path: "/opt/claude/hooks",
      strict: true,
      onAsk: "deny",
      allowDeferred: false,
    };

    const stagedDeny = await buildHookStagedFiles(
      [denyHook],
      "claude-code",
      "/run/factory/claude",
      readRunner,
    );
    expect(stagedDeny["/run/factory/claude/settings.json"]).toBeDefined();
    expect(stagedDeny["/run/factory/claude/hooks/policy-wrapper.sh"]).toBeDefined();

    const settings = JSON.parse(stagedDeny["/run/factory/claude/settings.json"]!) as {
      hooks: Record<string, unknown[]>;
      deepfactoryPolicy: { onAsk: string; strict: boolean };
    };
    expect(settings.deepfactoryPolicy.onAsk).toBe("deny");
    expect(settings.deepfactoryPolicy.strict).toBe(true);
    expect(settings.hooks.PreToolUse!.length).toBeGreaterThanOrEqual(2);
    expect(settings.hooks.PermissionRequest!.length).toBe(1);

    // Execute generated policy-wrapper.sh locally to verify deny vs fail_run behavior!
    const execDir = createTempDir("deepfactory-wrapper-exec-");
    const denyWrapper = join(execDir, "deny-wrapper.sh");
    const askScript = join(execDir, "ask.sh");
    writeFileSync(denyWrapper, stagedDeny["/run/factory/claude/hooks/policy-wrapper.sh"]!, "utf8");
    writeFileSync(askScript, '#!/bin/sh\necho \'{"permissionDecision":"ask"}\'\n', "utf8");
    chmodSync(denyWrapper, 0o755);
    chmodSync(askScript, 0o755);

    const denyProc = Bun.spawnSync(["sh", denyWrapper, "sh", askScript], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(denyProc.exitCode).toBe(0);
    expect(new TextDecoder().decode(denyProc.stdout)).toContain('"permissionDecision":"deny"');

    // Now verify onAsk: "fail_run"
    const failRunHook: HookSource = { ...denyHook, onAsk: "fail_run" };
    const stagedFail = await buildHookStagedFiles(
      [failRunHook],
      "claude-code",
      "/run/factory/claude",
      readRunner,
    );
    const failWrapper = join(execDir, "fail-wrapper.sh");
    writeFileSync(failWrapper, stagedFail["/run/factory/claude/hooks/policy-wrapper.sh"]!, "utf8");
    chmodSync(failWrapper, 0o755);

    const failProc = Bun.spawnSync(["sh", failWrapper, "sh", askScript], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(failProc.exitCode).toBe(3);
    expect(new TextDecoder().decode(failProc.stderr)).toContain("onAsk=fail_run");
  });

  test("stages Codex hooks manifest deterministically and fails closed on missing/unsupported/repo/relative hooks", async () => {
    const runnerFiles: Record<string, string> = {
      "/opt/codex/hooks/guard.sh": "#!/bin/sh\nexit 0\n",
    };
    const readRunner = (path: string) =>
      Object.fromEntries(
        Object.entries(runnerFiles).filter(([k]) => k === path || k.startsWith(`${path}/`)),
      );

    const codexHook: HookSource = {
      format: "codex",
      path: "/opt/codex/hooks",
      strict: true,
      onAsk: "fail_run",
      allowDeferred: false,
    };

    const staged1 = await buildHookStagedFiles([codexHook], "codex", "/run/factory/codex", readRunner);
    const staged2 = await buildHookStagedFiles([codexHook], "codex", "/run/factory/codex", readRunner);
    expect(JSON.stringify(staged1)).toBe(JSON.stringify(staged2));

    const manifest = JSON.parse(staged1["/run/factory/codex/hooks.json"]!) as {
      harnessType: string;
      policy: { onAsk: string; strict: boolean };
      hooks: Array<{ command: string }>;
    };
    expect(manifest.harnessType).toBe("codex");
    expect(manifest.policy.onAsk).toBe("fail_run");
    expect(manifest.hooks).toHaveLength(1);
    expect(manifest.hooks[0]!.command).toContain("policy-wrapper.sh");

    // Missing strict hook on runner -> fails closed
    await expect(
      buildHookStagedFiles(
        [
          {
            format: "claude-code",
            path: "/opt/claude/does-not-exist",
            strict: true,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "claude-code",
        "/run/factory/claude",
        readRunner,
      ),
    ).rejects.toThrow(HookStagingError);

    // Unsupported format with strict: true -> fails closed
    await expect(
      buildHookStagedFiles(
        [
          {
            format: "cursor",
            path: "/opt/cursor/hooks",
            strict: true,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "claude-code",
        "/run/factory/claude",
        readRunner,
      ),
    ).rejects.toThrow(HookStagingError);

    // Incompatible format (claude-code hook on codex harness) with strict: true -> fails closed
    await expect(
      buildHookStagedFiles(
        [
          {
            format: "claude-code",
            path: "/opt/codex/hooks",
            strict: true,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "codex",
        "/run/factory/codex",
        readRunner,
      ),
    ).rejects.toThrow(HookStagingError);

    // Repository-hosted hook -> fails closed
    await expect(
      buildHookStagedFiles(
        [
          {
            format: "claude-code",
            repository: { owner: "acme", name: "core" },
            path: ".claude/hooks",
            strict: false,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "claude-code",
        "/run/factory/claude",
        readRunner,
      ),
    ).rejects.toThrow("repository 'acme/core' is not supported");

    // Relative hook path without repository -> fails closed
    await expect(
      buildHookStagedFiles(
        [
          {
            format: "claude-code",
            path: ".claude/hooks",
            strict: false,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "claude-code",
        "/run/factory/claude",
        readRunner,
      ),
    ).rejects.toThrow("must be an absolute path on the runner");

    // Non-strict missing hook -> skips cleanly
    expect(
      await buildHookStagedFiles(
        [
          {
            format: "claude-code",
            path: "/opt/claude/optional-missing",
            strict: false,
            onAsk: "deny",
            allowDeferred: false,
          },
        ],
        "claude-code",
        "/run/factory/claude",
        readRunner,
      ),
    ).toEqual({});
  });

  test("CloudAgentRunEngine reads worker hooks from the runner sandbox (never the server host) and fails closed when missing", async () => {
    const factoryDir = createTempDir("deepfactory-cloud-hooks-");
    // Place a decoy file on the server host to verify server files are never read as hooks.
    const hostOnlyDir = createTempDir("deepfactory-host-decoy-");
    writeFiles(hostOnlyDir, { "guard.sh": "#!/bin/sh\necho from-host\n" });

    writeFiles(factoryDir, {
      "factory.yaml": `schemaVersion: "0.2.0"
name: hooks-factory
codeForges:
  - github
repositories:
  - owner: acme
    name: core
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
hooks:
  - format: claude-code
    path: /opt/runner-hooks
    strict: true
    onAsk: deny
---
Foreman with strict runner hooks.
`,
    });

    const compiled = compileFactory(factoryDir);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const stateDir = createTempDir("deepfactory-cloud-hooks-state-");
    const stateStore = new SqliteStateStore(join(stateDir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(stateDir, "artifacts"));
    const baseSandbox = new LocalSandboxProvider({ baseTempDir: join(stateDir, "sandboxes") });

    let runnerHasHooks = true;
    const putCalls: Array<Record<string, Uint8Array | string>> = [];
    const spyingSandbox: SandboxProvider = {
      id: baseSandbox.id,
      capabilities: baseSandbox.capabilities,
      resolveRunner: (r) => baseSandbox.resolveRunner(r),
      allocate: async (req) => {
        const handle = await baseSandbox.allocate(req);
        if (runnerHasHooks) {
          await baseSandbox.putFiles(handle, {
            "/opt/runner-hooks/guard.sh": "#!/bin/sh\nexit 0\n",
          });
        }
        return handle;
      },
      putFiles: async (handle: SandboxHandle, files: Record<string, Uint8Array | string>) => {
        putCalls.push(files);
        await baseSandbox.putFiles(handle, files);
      },
      getFiles: (h, p) => baseSandbox.getFiles(h, p),
      execStream: (h, req) => baseSandbox.execStream(h, req),
      release: (h) => baseSandbox.release(h),
    };

    // Fake claude-code harness that emits a single successful result line via sh
    const fakeClaudeHarness: HarnessAdapter = {
      type: "claude-code",
      sessionStatePaths: [],
      buildStagedFiles: (ctx) => ({
        "/run/factory/claude/system-prompt.md": `${ctx.systemPrompt}\n`,
      }),
      buildCommand: () => ({
        cmd: [
          "sh",
          "-c",
          `printf '%s\\n' '{"type":"result","is_error":false,"result":"hook-run-ok"}'`,
        ],
        env: {},
      }),
      parseOutputLine: (line) => {
        if (!line.trim().startsWith("{")) return null;
        return { kind: "run_completed", status: "succeeded", summary: "hook-run-ok" };
      },
    };

    try {
      const engine = new CloudAgentRunEngine({
        factory: compiled.factory,
        stateStore,
        artifactStore,
        sandboxProvider: spyingSandbox,
        secretProvider: new EnvSecretProvider({ env: {} }),
        harnesses: { "claude-code": fakeClaudeHarness },
      });

      const { run } = await engine.enqueueRun({
        prompt: "Verify runner hook staging",
        worker: "foreman",
        harness: "claude-code",
      });
      const completed = await engine.executeRun(run.id);
      expect(completed.status).toBe("succeeded");

      const stagedKeys = putCalls.flatMap((call) => Object.keys(call));
      expect(stagedKeys).toContainEqual(expect.stringMatching(/\/root\/run\/factory\/claude\/settings\.json$/));
      expect(stagedKeys).toContainEqual(
        expect.stringMatching(/\/root\/run\/factory\/claude\/hooks\/policy-wrapper\.sh$/),
      );
      expect(stagedKeys).toContainEqual(
        expect.stringMatching(/\/root\/run\/factory\/claude\/hooks\/source-0\/guard\.sh$/),
      );

      // When hooks are missing on the runner, a new run fails closed!
      runnerHasHooks = false;
      const { run: run2 } = await engine.enqueueRun({
        prompt: "Should fail closed when strict hook is absent on the runner",
        worker: "foreman",
        harness: "claude-code",
      });
      const failed = await engine.executeRun(run2.id);
      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toContain("was not found on the runner");

      // A path that exists ONLY on the Control Plane host is never read from the server!
      const hostHookFactory = structuredClone(compiled.factory);
      hostHookFactory.workers.foreman!.hooks = [
        { format: "claude-code", path: hostOnlyDir, strict: true, onAsk: "deny", allowDeferred: false },
      ];
      engine.setFactory(hostHookFactory);
      const { run: run3 } = await engine.enqueueRun({
        prompt: "Must not read host directory",
        worker: "foreman",
        harness: "claude-code",
      });
      const failedHost = await engine.executeRun(run3.id);
      expect(failedHost.status).toBe("failed");
      expect(failedHost.errorMessage).toContain("was not found on the runner");
    } finally {
      stateStore.close();
    }
  });
});
