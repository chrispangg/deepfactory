import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { HarnessAdapter, SandboxHandle } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  assertStagedOutsideWorkspace,
  CloudAgentRunEngine,
  CustomCliHarnessAdapter,
  fallbackHarnessRuntimeDir,
  GeminiCliHarnessAdapter,
  HarnessStagingError,
  isPermissionDeniedError,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
  stageHarnessFiles,
} from "../src/index.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const PI_DONE = JSON.stringify({
  type: "agent_end",
  messages: [{ role: "assistant", stopReason: "stop" }],
  willRetry: false,
});

/** A local sandbox whose non-root filesystem denies writes under /run/factory, like ComputeSDK placements. */
class NonRootLocalSandboxProvider extends LocalSandboxProvider {
  readonly stagingAttempts: Array<{ paths: string[]; workspaceDir: string }> = [];
  fallbackDir?: string;
  fallbackDirMode?: number;

  override async putFiles(
    handle: SandboxHandle,
    files: Record<string, Uint8Array | string>,
  ): Promise<void> {
    const paths = Object.keys(files);
    this.stagingAttempts.push({ paths, workspaceDir: handle.workspaceDir });
    if (paths.some((path) => path.includes("/run/factory/pi/"))) {
      throw new Error(
        "Cannot write /run/factory/pi/system-prompt.md: daemond: write /run/factory/pi/system-prompt.md: permission denied",
      );
    }
    await LocalSandboxProvider.prototype.putFiles.call(this, handle, files);
    const fallbackFile = paths.find((path) => path.endsWith("/tmp/.deepfactory/pi/system-prompt.md"));
    if (fallbackFile) {
      this.fallbackDir = fallbackFile.slice(0, -"/system-prompt.md".length);
      // The engine releases the sandbox at the end of the run, so record the mode while it exists.
      this.fallbackDirMode = statSync(this.fallbackDir).mode & 0o777;
    }
  }
}

const RUNNER = {
  name: "default",
  os: "linux",
  runnerHash: "runtime-dir-test",
  setupCommands: [],
  linux: { dockerImage: "unused" },
};

function createEngine(sandboxProvider: LocalSandboxProvider, harness: HarnessAdapter) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-runtime-dir-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const worker = {
    name: "coder",
    prompt: "You write code.",
    execution: {
      kind: "harness",
      harness: { type: harness.type, model: "anthropic/claude-sonnet-5-5", auth: { source: "secret" } },
    },
    runner: "default",
    secrets: [],
    mcpServers: {},
    requiredRepos: [],
    skills: [],
    hooks: [],
    networkPolicy: null,
    spawnableBy: [],
  };
  const runner = {
    name: "default",
    os: "linux",
    linux: { dockerImage: "unused" },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: "runtime-dir-test",
  };
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider,
    secretProvider: new EnvSecretProvider({ env: {} }),
    factory: {
      name: "test",
      rootDir: dir,
      workers: { coder: worker },
      runners: { default: runner },
      scorers: {},
    } as unknown as CompiledFactory,
    harnesses: { [harness.type]: harness },
  });
  const start = async () => (await engine.enqueueRun({ prompt: "Hi", worker: "coder" }, { deferWake: true })).run.id;
  return { engine, start };
}

function fakePiAdapter(options: { runtimeDir?: string } = {}): PiHarnessAdapter {
  const pi = new PiHarnessAdapter(options);
  // No model request is needed to exercise staging.
  (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
  pi.buildCommand = () => ({
    cmd: ["sh", "-c", `echo '${PI_DONE}'`],
    env: {},
  });
  return pi;
}

describe("writable harness runtime directories", () => {
  test("maps default and custom /run/factory paths to /tmp/.deepfactory", () => {
    expect(fallbackHarnessRuntimeDir("/run/factory/pi", "pi")).toBe("/tmp/.deepfactory/pi");
    expect(fallbackHarnessRuntimeDir("/run/factory/custom/my-cli", "my-cli")).toBe(
      "/tmp/.deepfactory/custom/my-cli",
    );
    expect(fallbackHarnessRuntimeDir("/opt/custom-dir", "pi")).toBe("/tmp/.deepfactory/pi");
  });

  test("recognizes EACCES and permission-denied staging errors", () => {
    expect(isPermissionDeniedError(new Error("permission denied"))).toBe(true);
    expect(
      isPermissionDeniedError(
        new Error("Cannot write /run/factory/pi/system-prompt.md: daemond: write ... permission denied"),
      ),
    ).toBe(true);
    expect(isPermissionDeniedError(Object.assign(new Error("nope"), { code: "EACCES" }))).toBe(true);
    expect(isPermissionDeniedError(new Error("network timeout"))).toBe(false);
  });

  test.each([
    ["claude-code", () => new ClaudeCodeHarnessAdapter()],
    ["codex", () => new CodexHarnessAdapter()],
    ["opencode", () => new OpenCodeHarnessAdapter()],
    ["gemini-cli", () => new GeminiCliHarnessAdapter()],
    ["pi", () => new PiHarnessAdapter()],
    ["mock", () => new MockHarnessAdapter()],
    ["my-cli", () => new CustomCliHarnessAdapter({ type: "my-cli", binary: "my-cli" })],
  ])("%s can be copied to a fallback runtimeDir without changing the original", (_type, create) => {
    const original = create();
    const fallbackDir = "/tmp/.deepfactory/fallback-test";
    const fallback = original.withRuntimeDir!(fallbackDir);

    expect(original.runtimeDir).toMatch(/^\/run\/factory\//);
    expect(fallback.runtimeDir).toBe(fallbackDir);
    expect(fallback).not.toBe(original);

    const files = fallback.buildStagedFiles({
      systemPrompt: "You are a test agent.",
      skills: [{ name: "alpha", scope: "factory", relativePath: "skills/alpha/SKILL.md", content: "# Alpha" }],
      mcpServers: {},
    });
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(Object.keys(files).every((path) => path.startsWith(`${fallbackDir}/`))).toBe(true);
  });

  test("assertStagedOutsideWorkspace accepts the fallback dir and rejects workspace paths", () => {
    expect(() =>
      assertStagedOutsideWorkspace(["/tmp/.deepfactory/pi/system-prompt.md"], "/workspace", "pi"),
    ).not.toThrow();
    expect(() =>
      assertStagedOutsideWorkspace(["/workspace/.pi/system-prompt.md"], "/workspace", "pi"),
    ).toThrow(/inside the workspace/);
  });

  test("stageHarnessFiles retries in /tmp/.deepfactory/<harness> with mode 0700", async () => {
    const sandbox = new NonRootLocalSandboxProvider();
    const target = await sandbox.resolveRunner(RUNNER as never);
    const handle = await sandbox.allocate({ runId: "run-1", target, env: {} });
    cleanups.push(() => sandbox.release(handle));
    const attempts: string[][] = [];
    sandbox.putFiles = async (h, files) => {
      const paths = Object.keys(files);
      attempts.push(paths);
      if (paths.some((path) => path.includes("/run/factory/pi/"))) {
        throw new Error("daemond: write /run/factory/pi/system-prompt.md: permission denied");
      }
      return LocalSandboxProvider.prototype.putFiles.call(sandbox, h, files);
    };

    const staged = await stageHarnessFiles({
      sandbox,
      handle,
      harness: new PiHarnessAdapter(),
      validate: (files, activeHarness) =>
        assertStagedOutsideWorkspace(Object.keys(files), handle.workspaceDir, activeHarness.type),
      build: (activeHarness) =>
        activeHarness.buildStagedFiles({
          systemPrompt: "You are Pi.",
          skills: [],
          mcpServers: {},
          rootDir: handle.rootDir,
        }),
    });

    expect(staged.usedFallback).toBe(true);
    expect(staged.runtimeDir).toBe("/tmp/.deepfactory/pi");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.some((path) => path.endsWith("/run/factory/pi/system-prompt.md"))).toBe(true);
    const fallbackFile = attempts[1]!.find((path) => path.endsWith("/tmp/.deepfactory/pi/system-prompt.md"));
    expect(fallbackFile).toBeDefined();
    for (const path of attempts.flat()) {
      expect(path.startsWith(`${handle.workspaceDir}/`)).toBe(false);
    }
    const fallbackDir = fallbackFile!.slice(0, -"/system-prompt.md".length);
    expect(statSync(fallbackDir).mode & 0o777).toBe(0o700);
  });

  test("stageHarnessFiles maps explicit runtimeDir permission errors to a classified transient error", async () => {
    const sandbox = new NonRootLocalSandboxProvider();
    const target = await sandbox.resolveRunner(RUNNER as never);
    const handle = await sandbox.allocate({ runId: "run-1", target, env: {} });
    cleanups.push(() => sandbox.release(handle));
    const harness = new PiHarnessAdapter({ runtimeDir: "/run/factory/pi" });

    const error = await stageHarnessFiles({
      sandbox,
      handle,
      harness,
      build: (activeHarness) =>
        activeHarness.buildStagedFiles({
          systemPrompt: "You are Pi.",
          skills: [],
          mcpServers: {},
          rootDir: handle.rootDir,
        }),
    }).catch((err) => err);

    expect(error).toBeInstanceOf(HarnessStagingError);
    expect(error).toMatchObject({
      code: "HARNESS_RUNTIME_DIR_UNWRITABLE",
      transient: true,
      runtimeDir: "/run/factory/pi",
    });
    expect(error.message).toContain("permission denied");
    expect(error.message).toContain("runtimeDir");
  });

  test("a non-root sandbox run falls back from /run/factory/pi to /tmp/.deepfactory/pi and succeeds", async () => {
    const sandbox = new NonRootLocalSandboxProvider();
    const { engine, start } = createEngine(sandbox, fakePiAdapter());
    const finished = await engine.executeRun(await start());

    expect(finished.status).toBe("succeeded");
    expect(sandbox.stagingAttempts).toHaveLength(2);
    const [first, second] = sandbox.stagingAttempts;
    expect(first!.paths.some((path) => path.endsWith("/run/factory/pi/system-prompt.md"))).toBe(true);
    const fallbackFile = second!.paths.find((path) => path.endsWith("/tmp/.deepfactory/pi/system-prompt.md"));
    expect(fallbackFile).toBeDefined();
    for (const attempt of sandbox.stagingAttempts) {
      for (const path of attempt.paths) {
        expect(path.startsWith(`${attempt.workspaceDir}/`)).toBe(false);
      }
    }
    expect(sandbox.fallbackDir).toBe(fallbackFile!.slice(0, -"/system-prompt.md".length));
    expect(sandbox.fallbackDirMode).toBe(0o700);
  });

  test("an explicit runtimeDir override fails with a classified run error instead of falling back", async () => {
    const sandbox = new NonRootLocalSandboxProvider();
    const { engine, start } = createEngine(
      sandbox,
      fakePiAdapter({ runtimeDir: "/run/factory/pi" }),
    );
    const finished = await engine.executeRun(await start());

    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("HARNESS_RUNTIME_DIR_UNWRITABLE");
    expect(finished.errorMessage).toContain("permission denied");
    expect(finished.errorMessage).toContain("/run/factory/pi");
    expect(sandbox.stagingAttempts).toHaveLength(1);
  });
});
