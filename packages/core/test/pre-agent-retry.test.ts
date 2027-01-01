import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { ComputeSdkSandboxError } from "@deepagentsdk/factory-adapter-sandbox-computesdk";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  SandboxStagingError,
  type ExecStreamChunk,
  type HarnessAdapter,
  type HarnessCommandSpec,
  type NormalizedEvent,
  type SandboxAllocateRequest,
  type SandboxExecRequest,
  type SandboxHandle,
  type SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  CloudAgentRunEngine,
  PiHarnessAdapter,
  SecretRedactor,
  buildPreAgentDiagnostics,
  classifyPreAgentError,
  sanitizeDiagnosticText,
} from "../src/index.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createBareRepo(): string {
  const root = createTempDir("deepfactory-retry-git-");
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  mkdirSync(bare, { recursive: true });
  mkdirSync(seed, { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(new TextDecoder().decode(proc.stderr));
  };
  git(bare, "init", "--bare", "--initial-branch=main");
  git(seed, "init", "--initial-branch=main");
  git(seed, "config", "user.name", "Test");
  git(seed, "config", "user.email", "test@example.com");
  writeFileSync(join(seed, "README.md"), "# Test\n", "utf8");
  git(seed, "add", "README.md");
  git(seed, "commit", "-m", "initial");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-u", "origin", "main");
  return bare;
}

class ShellHarness implements HarnessAdapter {
  readonly type = "shell-script";
  readonly sessionStatePaths: string[] = [];

  buildStagedFiles({ systemPrompt }: { systemPrompt: string }) {
    return { "/run/factory/shell-script/system-prompt.md": systemPrompt };
  }

  buildCommand(req: { prompt: string }): HarnessCommandSpec {
    return { cmd: ["sh", "-ec", req.prompt], env: {} };
  }

  parseOutputLine(): NormalizedEvent | null {
    return null;
  }
}

/** Local sandbox provider with scriptable pre-agent failures and release tracking. */
class ScriptedProvider extends LocalSandboxProvider {
  allocateCalls = 0;
  readonly handles: SandboxHandle[] = [];
  readonly released: string[] = [];
  readonly releasedAtAllocate: string[][] = [];
  readonly attachMetadata: boolean;

  constructor(options: { baseTempDir: string; attachMetadata?: boolean }) {
    super({ baseTempDir: options.baseTempDir });
    this.attachMetadata = options.attachMetadata !== false;
  }

  onAllocate?: (call: number) => void | Promise<void>;
  onExec?: (
    handle: SandboxHandle,
    req: SandboxExecRequest,
  ) => ExecStreamChunk[] | undefined;
  onPutFiles?: (
    handle: SandboxHandle,
    files: Record<string, Uint8Array | string>,
  ) => Error | undefined;

  override async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    this.allocateCalls += 1;
    await this.onAllocate?.(this.allocateCalls);
    this.releasedAtAllocate.push([...this.released]);
    const handle = await super.allocate(req);
    const enriched: SandboxHandle = this.attachMetadata
      ? {
          ...handle,
          metadata: {
            provider: "local",
            region: "test",
            image: "local-test",
            sandboxUid: 1000,
            preflight: { mkdir: "ok", shell: "ok", workspace: "empty", runtimeDir: "writable" },
            ...(handle.metadata ?? {}),
          },
        }
      : handle;
    this.handles.push(enriched);
    return enriched;
  }

  override async release(handle: SandboxHandle): Promise<void> {
    this.released.push(handle.sandboxId);
    await super.release(handle);
  }

  override async putFiles(
    handle: SandboxHandle,
    files: Record<string, Uint8Array | string>,
  ): Promise<void> {
    const failure = this.onPutFiles?.(handle, files);
    if (failure) throw failure;
    await super.putFiles(handle, files);
  }

  override async *execStream(
    handle: SandboxHandle,
    req: SandboxExecRequest,
  ): AsyncIterable<ExecStreamChunk> {
    const synthetic = this.onExec?.(handle, req);
    if (synthetic) {
      for (const chunk of synthetic) yield chunk;
      return;
    }
    yield* super.execStream(handle, req);
  }
}

function createEngine(options: {
  provider: SandboxProvider;
  harness: HarnessAdapter;
  secretNames?: string[];
  secrets?: Record<string, string>;
  preAgentRetry?: { maxAttempts?: number; baseDelayMs?: number; jitter?: number };
}) {
  const dir = createTempDir("deepfactory-pre-agent-");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const worker = {
    name: "coder",
    prompt: "You write code.",
    execution: {
      kind: "harness",
      harness: { type: options.harness.type, model: "test/model", auth: { source: "secret" } },
    },
    runner: "default",
    secrets: options.secretNames ?? [],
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
    runnerHash: "pre-agent-test",
  };
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: options.provider,
    secretProvider: new EnvSecretProvider({ env: options.secrets ?? {} }),
    factory: {
      name: "test",
      rootDir: dir,
      workers: { coder: worker },
      runners: { default: runner },
      scorers: {},
    } as unknown as CompiledFactory,
    harnesses: { [options.harness.type]: options.harness },
    preAgentRetry: options.preAgentRetry ?? { maxAttempts: 3, baseDelayMs: 0, jitter: 0 },
  });
  const start = async (overrides: Record<string, unknown> = {}) =>
    (
      await engine.enqueueRun(
        {
          prompt: "echo ok",
          worker: "coder",
          harness: options.harness.type,
          ...overrides,
        },
        { deferWake: true },
      )
    ).run.id;
  const events = async (runId: string) =>
    (await stateStore.listEvents({ runId })).map(({ event }) => event);
  return { engine, stateStore, start, events };
}

function setupProvider() {
  const dir = createTempDir("deepfactory-pre-agent-sandboxes-");
  return new ScriptedProvider({ baseTempDir: join(dir, "sandboxes") });
}

describe("pre-agent retry boundary", () => {
  test("retries a transient ComputeSDK placement failure on a fresh sandbox with diagnostics", async () => {
    const provider = setupProvider();
    provider.onAllocate = (call) => {
      if (call !== 1) return;
      throw new ComputeSdkSandboxError(
        "computesdk.shell-missing",
        "ComputeSDK sandbox 'bad-1' failed preflight: fork/exec /bin/sh: no such file or directory",
        {
          classification: "temporary",
          sandboxId: "bad-1",
          metadata: {
            provider: "flyio",
            providerSandboxId: "fly-1",
            region: "iad",
            image: "ghcr.io/computesdk/pi:1",
            placement: { source: "house", size: "medium" },
            sandboxUid: 1000,
            preflight: { mkdir: "ok", shell: "failed", failed: "/bin/sh readiness probe" },
          },
        },
      );
    };
    const harness = new ShellHarness();
    const { engine, start, events } = createEngine({ provider, harness });
    const runId = await start();
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(provider.allocateCalls).toBe(2);
    const retry = (await events(runId)).find(
      (event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY",
    );
    expect(retry).toMatchObject({
      kind: "error",
      code: "PRE_AGENT_RETRY",
      fatal: false,
      metadata: {
        attempt: 1,
        nextAttempt: 2,
        maxAttempts: 3,
        classification: "transient",
        retryable: true,
        code: "computesdk.shell-missing",
        sandboxId: "bad-1",
        provider: "flyio",
        providerSandboxId: "fly-1",
        region: "iad",
        image: "ghcr.io/computesdk/pi:1",
        placement: { source: "house", size: "medium" },
        sandboxUid: 1000,
        preflight: { mkdir: "ok", shell: "failed", failed: "/bin/sh readiness probe" },
        phase: "setup",
      },
    });
  });

  test("releases the failed sandbox before allocating a fresh one on transient staging failure", async () => {
    const provider = setupProvider();
    provider.onPutFiles = (handle, files) => {
      if (
        handle.sandboxId === provider.handles[0]?.sandboxId &&
        Object.keys(files).some((path) => path.includes("system-prompt.md"))
      ) {
        return new SandboxStagingError(
          "ComputeSDK putFiles('/run/factory/shell-script/system-prompt.md') permission denied",
          { path: "/run/factory/shell-script/system-prompt.md" },
        );
      }
      return undefined;
    };
    const harness = new ShellHarness();
    const { engine, start, events } = createEngine({ provider, harness });
    const runId = await start();
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(provider.allocateCalls).toBe(2);
    expect(provider.handles).toHaveLength(2);
    expect(provider.handles[0]!.sandboxId).not.toBe(provider.handles[1]!.sandboxId);
    expect(provider.releasedAtAllocate[1]).toContain(provider.handles[0]!.sandboxId);
    const retry = (await events(runId)).find(
      (event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY",
    );
    expect(retry).toMatchObject({
      metadata: {
        attempt: 1,
        classification: "transient",
        code: "HARNESS_RUNTIME_DIR_UNWRITABLE",
        sandboxId: provider.handles[0]!.sandboxId,
        provider: "local",
        region: "test",
        image: "local-test",
        sandboxUid: 1000,
      },
    });
  });

  test("releases the failed sandbox and retries a transient clone network failure", async () => {
    const provider = setupProvider();
    const repo = createBareRepo();
    provider.onExec = (handle, req) => {
      if (
        handle.sandboxId === provider.handles[0]?.sandboxId &&
        req.cmd.includes("clone")
      ) {
        return [
          {
            stream: "stderr",
            data: "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com\n",
          },
          { stream: "exit", code: 128 },
        ];
      }
      return undefined;
    };
    const harness = new ShellHarness();
    const { engine, start, events } = createEngine({ provider, harness });
    const runId = await start({ repo: { cloneUrl: repo, baseBranch: "main" } });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(provider.allocateCalls).toBe(2);
    expect(provider.releasedAtAllocate[1]).toContain(provider.handles[0]!.sandboxId);
    const retry = (await events(runId)).find(
      (event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY",
    );
    expect(retry).toMatchObject({
      metadata: {
        attempt: 1,
        classification: "transient",
        code: "REPO_CLONE_TRANSIENT",
        reason: expect.stringContaining("Could not resolve host"),
      },
    });
  });

  test.each([
    [
      "missing branch",
      "fatal: Remote branch missing not found in upstream origin\n",
      { cloneUrl: "https://github.com/acme/app.git", baseBranch: "missing" },
      "REPO_BRANCH_NOT_FOUND",
    ],
    [
      "GitHub authentication failure",
      "fatal: Authentication failed for 'https://github.com/acme/app.git/'\n",
      { cloneUrl: "https://github.com/acme/app.git", baseBranch: "feature/x" },
      "REPO_AUTH_FAILED",
    ],
  ] as const)(
    "does not retry a fatal %s",
    async (_label, stderr, repo, expectedCode) => {
      const provider = setupProvider();
      provider.onExec = (_handle, req) =>
        req.cmd.includes("clone")
          ? [
              { stream: "stderr", data: stderr },
              { stream: "exit", code: 128 },
            ]
          : undefined;
      const harness = new ShellHarness();
      const { engine, start, events } = createEngine({ provider, harness });
      const runId = await start({ repo });
      const run = await engine.executeRun(runId);

      expect(run.status).toBe("failed");
      expect(run.errorCode).toBe(expectedCode);
      expect(provider.allocateCalls).toBe(1);
      const errorEvents = (await events(runId)).filter(
        (event) => event.kind === "error",
      );
      expect(errorEvents.some((event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY")).toBe(false);
      expect(errorEvents.at(-1)).toMatchObject({
        kind: "error",
        code: expectedCode,
        fatal: true,
        metadata: { attempts: 1, classification: "fatal", code: expectedCode },
      });
    },
  );

  test("caps pre-agent retries and persists attempt/classification diagnostics", async () => {
    const provider = setupProvider();
    provider.onAllocate = (call) => {
      throw new ComputeSdkSandboxError(
        "computesdk.preflight-timeout",
        `ComputeSDK sandbox 'bad-${call}' failed preflight: /bin/sh readiness probe timed out`,
        {
          classification: "temporary",
          sandboxId: `bad-${call}`,
          metadata: {
            provider: "flyio",
            region: "iad",
            image: "ghcr.io/computesdk/pi:1",
            placement: { source: "house" },
            sandboxUid: 1000,
            preflight: { failed: "/bin/sh readiness probe" },
          },
        },
      );
    };
    const harness = new ShellHarness();
    const { engine, start, events } = createEngine({ provider, harness });
    const runId = await start();
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("computesdk.preflight-timeout");
    expect(provider.allocateCalls).toBe(3);
    expect(run.outputs?.preAgentDiagnostics).toMatchObject({
      attempts: 3,
      maxAttempts: 3,
      classification: "transient",
      code: "computesdk.preflight-timeout",
      provider: "flyio",
      region: "iad",
      image: "ghcr.io/computesdk/pi:1",
      sandboxId: "bad-3",
      retries: [
        { attempt: 1, code: "computesdk.preflight-timeout", classification: "transient" },
        { attempt: 2, code: "computesdk.preflight-timeout", classification: "transient" },
      ],
    });
    const all = await events(runId);
    expect(
      all.filter((event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY"),
    ).toHaveLength(2);
    expect(all.filter((event) => event.kind === "error" && event.fatal)).toMatchObject([
      {
        code: "computesdk.preflight-timeout",
        metadata: { attempts: 3, provider: "flyio", region: "iad", sandboxId: "bad-3" },
      },
    ]);
  });

  test("retries a pre-activity model connection failure on a fresh sandbox", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      const lines =
        attempts === 1
          ? [
              {
                type: "agent_end",
                messages: [
                  {
                    role: "assistant",
                    stopReason: "error",
                    errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
                  },
                ],
                willRetry: false,
              },
            ]
          : [
              {
                type: "agent_end",
                messages: [{ role: "assistant", stopReason: "stop" }],
                willRetry: false,
              },
            ];
      return {
        cmd: ["sh", "-c", `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`],
        env: {},
      };
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(attempts).toBe(2);
    expect(provider.allocateCalls).toBe(2);
    expect(provider.releasedAtAllocate[1]).toContain(provider.handles[0]!.sandboxId);
    const all = await events(runId);
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "MODEL_CONNECTION_RETRY",
        fatal: false,
        metadata: expect.objectContaining({
          attempt: 1,
          classification: "transient",
          code: "AGENT_MODEL_CONNECTION",
          phase: "model_connect",
        }),
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "PRE_AGENT_RETRY",
        fatal: false,
        metadata: expect.objectContaining({ attempt: 1, nextAttempt: 2 }),
      }),
    );
  });

  test("retries a failed Pi model call that emitted usage but no agent activity", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    const connectionFailure = {
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          stopReason: "error",
          errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
        },
      ],
      willRetry: false,
    };
    pi.buildCommand = () => {
      attempts += 1;
      const lines =
        attempts === 1
          ? [
              { type: "session", id: "session-failed" },
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "error",
                  errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
                  usage: { input: 500, output: 50, cacheRead: 400, cacheWrite: 100, cost: { total: 0.00179 } },
                },
              },
              connectionFailure,
            ]
          : [{ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }], willRetry: false }];
      return {
        cmd: ["sh", "-c", `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`],
        env: {},
      };
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(attempts).toBe(2);
    expect(provider.allocateCalls).toBe(2);
    expect(provider.releasedAtAllocate[1]).toContain(provider.handles[0]!.sandboxId);
    const all = await events(runId);
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "MODEL_CONNECTION_RETRY",
        fatal: false,
        metadata: expect.objectContaining({
          attempt: 1,
          attempts: 1,
          maxAttempts: 3,
          classification: "transient",
          retryable: true,
          code: "AGENT_MODEL_CONNECTION",
          provider: "local",
          region: "test",
          image: "local-test",
          sandboxId: provider.handles[0]!.sandboxId,
          sandboxUid: 1000,
          phase: "model_connect",
        }),
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "PRE_AGENT_RETRY",
        fatal: false,
        metadata: expect.objectContaining({
          attempt: 1,
          nextAttempt: 2,
          maxAttempts: 3,
          classification: "transient",
          retryable: true,
          code: "AGENT_MODEL_CONNECTION",
          provider: "local",
          region: "test",
          image: "local-test",
        }),
      }),
    );
  });

  test("caps pre-activity Pi model connection retries with transient diagnostics", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      const lines = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
            usage: { input: 500, output: 50, cacheRead: 400, cacheWrite: 100 },
          },
        },
        {
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
            },
          ],
          willRetry: false,
        },
      ];
      return {
        cmd: ["sh", "-c", `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`],
        env: {},
      };
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("HARNESS_REPORTED_FAILURE");
    expect(attempts).toBe(3);
    expect(provider.allocateCalls).toBe(3);
    expect(run.outputs?.preAgentDiagnostics).toMatchObject({
      attempts: 3,
      maxAttempts: 3,
      classification: "transient",
      retryable: true,
      code: "AGENT_MODEL_CONNECTION",
      phase: "model_connect",
      provider: "local",
      region: "test",
      image: "local-test",
      sandboxId: provider.handles[2]!.sandboxId,
      sandboxUid: 1000,
      retries: [
        { attempt: 1, code: "AGENT_MODEL_CONNECTION", classification: "transient", retryable: true },
        { attempt: 2, code: "AGENT_MODEL_CONNECTION", classification: "transient", retryable: true },
      ],
    });
    const all = await events(runId);
    expect(all.filter((event) => event.kind === "error" && event.code === "MODEL_CONNECTION_RETRY")).toHaveLength(2);
    expect(all.filter((event) => event.kind === "error" && event.code === "PRE_AGENT_RETRY")).toHaveLength(2);
    expect(all.at(-1)).toMatchObject({
      kind: "run_status",
      status: "failed",
      metadata: {
        attempts: 3,
        classification: "transient",
        retryable: true,
        code: "AGENT_MODEL_CONNECTION",
        provider: "local",
        region: "test",
        sandboxId: provider.handles[2]!.sandboxId,
      },
    });
  });

  test("retries a pre-activity HARNESS_REPORTED_FAILURE connection error from the outer error path", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      return {
        cmd: ["sh", "-c", attempts === 1 ? "echo trigger" : "exit 0"],
        env: {},
      };
    };
    pi.parseOutputLine = (line) => {
      if (line.includes("trigger")) {
        throw Object.assign(
          new Error("Agent 'pi' failed: Connection error.: AggregateError (ECONNREFUSED)"),
          { code: "HARNESS_REPORTED_FAILURE" },
        );
      }
      return null;
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("succeeded");
    expect(attempts).toBe(2);
    expect(provider.allocateCalls).toBe(2);
    expect(provider.releasedAtAllocate[1]).toContain(provider.handles[0]!.sandboxId);
    expect(await events(runId)).toContainEqual(
      expect.objectContaining({
        kind: "error",
        code: "MODEL_CONNECTION_RETRY",
        fatal: false,
        metadata: expect.objectContaining({
          attempt: 1,
          classification: "transient",
          retryable: true,
          code: "AGENT_MODEL_CONNECTION",
          provider: "local",
          sandboxId: provider.handles[0]!.sandboxId,
        }),
      }),
    );
  });

  test("does not retry a HARNESS_REPORTED_FAILURE connection error after agent activity", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      return { cmd: ["sh", "-c", "echo active; echo trigger"], env: {} };
    };
    pi.parseOutputLine = (line) => {
      if (line.includes("active")) return { kind: "assistant_text", text: "Working" };
      if (line.includes("trigger")) {
        throw Object.assign(
          new Error("Agent 'pi' failed: Connection error.: AggregateError (ECONNREFUSED)"),
          { code: "HARNESS_REPORTED_FAILURE" },
        );
      }
      return null;
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("HARNESS_REPORTED_FAILURE");
    expect(attempts).toBe(1);
    expect(provider.allocateCalls).toBe(1);
    const all = await events(runId);
    expect(
      all.some(
        (event) =>
          event.kind === "error" &&
          (event.code === "PRE_AGENT_RETRY" || event.code === "MODEL_CONNECTION_RETRY"),
      ),
    ).toBe(false);
    expect(run.outputs?.preAgentDiagnostics).toMatchObject({
      attempts: 1,
      classification: "fatal",
      code: "HARNESS_REPORTED_FAILURE",
      provider: "local",
      sandboxId: provider.handles[0]!.sandboxId,
    });
  });

  test("does not retry a model connection failure after agent activity", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      const lines = [
        { type: "message_update", assistantMessageEvent: { type: "text_end", content: "Working" } },
        {
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
            },
          ],
          willRetry: false,
        },
      ];
      return {
        cmd: ["sh", "-c", `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`],
        env: {},
      };
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("HARNESS_REPORTED_FAILURE");
    expect(attempts).toBe(1);
    expect(provider.allocateCalls).toBe(1);
    const all = await events(runId);
    expect(
      all.some(
        (event) =>
          event.kind === "error" &&
          (event.code === "PRE_AGENT_RETRY" || event.code === "MODEL_CONNECTION_RETRY"),
      ),
    ).toBe(false);
    expect(all.at(-1)).toMatchObject({
      kind: "run_status",
      status: "failed",
      metadata: {
        attempts: 1,
        classification: "fatal",
        code: "HARNESS_REPORTED_FAILURE",
        provider: "local",
        region: "test",
        image: "local-test",
        sandboxId: provider.handles[0]!.sandboxId,
        sandboxUid: 1000,
      },
    });
  });

  test("does not retry a model connection failure after a tool call and usage", async () => {
    const provider = setupProvider();
    const pi = new PiHarnessAdapter();
    (pi as unknown as { findModelRoutes?: unknown }).findModelRoutes = undefined;
    let attempts = 0;
    pi.buildCommand = () => {
      attempts += 1;
      const lines = [
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            usage: { input: 500, output: 50, cacheRead: 400, cacheWrite: 100 },
          },
        },
        { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "true" } },
        {
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "Connection error.: AggregateError (ECONNREFUSED)",
            },
          ],
          willRetry: false,
        },
      ];
      return {
        cmd: ["sh", "-c", `${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}\nexit 0`],
        env: {},
      };
    };
    const { engine, start, events } = createEngine({ provider, harness: pi });
    const runId = await start({ prompt: "Do the work" });
    const run = await engine.executeRun(runId);

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("HARNESS_REPORTED_FAILURE");
    expect(attempts).toBe(1);
    expect(provider.allocateCalls).toBe(1);
    const all = await events(runId);
    expect(
      all.some(
        (event) =>
          event.kind === "error" &&
          (event.code === "PRE_AGENT_RETRY" || event.code === "MODEL_CONNECTION_RETRY"),
      ),
    ).toBe(false);
    expect(all.at(-1)).toMatchObject({
      kind: "run_status",
      status: "failed",
      metadata: {
        attempts: 1,
        classification: "fatal",
        code: "HARNESS_REPORTED_FAILURE",
        provider: "local",
        region: "test",
        image: "local-test",
        sandboxId: provider.handles[0]!.sandboxId,
        sandboxUid: 1000,
      },
    });
  });

  test("redacts secrets and URL credentials from retry diagnostics, run outputs, and failure logs", async () => {
    const provider = setupProvider();
    const SECRET = "s3cret-token-0123456789";
    provider.onAllocate = () => {
      throw new ComputeSdkSandboxError(
        "computesdk.shell-missing",
        `failed to clone https://user:superpass@github.com/acme/app.git with token ${SECRET}`,
        {
          classification: "temporary",
          sandboxId: "sbx-secret",
          metadata: {
            provider: "flyio",
            region: "iad",
            image: "ghcr.io/computesdk/pi:1",
            placement: { source: "house" },
            sandboxUid: 1000,
            preflight: { shell: "failed" },
          },
        },
      );
    };
    const harness = new ShellHarness();
    const { engine, start, stateStore } = createEngine({
      provider,
      harness,
      secretNames: ["API_TOKEN"],
      secrets: { API_TOKEN: SECRET },
      preAgentRetry: { maxAttempts: 2, baseDelayMs: 0, jitter: 0 },
    });
    const logs: string[] = [];
    using _warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    const runId = await start();
    const run = await engine.executeRun(runId);
    const events = await stateStore.listEvents({ runId });
    const persisted = JSON.stringify({ run, events });

    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("computesdk.shell-missing");
    expect(persisted).not.toContain(SECRET);
    expect(persisted).not.toContain("superpass");
    expect(persisted).toContain("[REDACTED]");
    expect(run.outputs?.preAgentDiagnostics).toMatchObject({
      attempts: 2,
      maxAttempts: 2,
      classification: "transient",
      code: "computesdk.shell-missing",
      provider: "flyio",
      region: "iad",
      image: "ghcr.io/computesdk/pi:1",
      sandboxId: "sbx-secret",
      sandboxUid: 1000,
      preflight: { shell: "failed" },
    });
    const failureEvent = events.find(
      ({ event }) => event.kind === "error" && event.fatal,
    )?.event;
    expect(failureEvent).toMatchObject({
      kind: "error",
      code: "computesdk.shell-missing",
      metadata: {
        attempts: 2,
        provider: "flyio",
        region: "iad",
        sandboxId: "sbx-secret",
        sandboxUid: 1000,
      },
    });
    const logText = logs.join("\n");
    expect(logText).toContain("[cloud-agent-run] pre_agent_retry");
    expect(logText).toContain("[cloud-agent-run] run_failure");
    expect(logText).toContain('"provider":"flyio"');
    expect(logText).not.toContain(SECRET);
    expect(logText).not.toContain("superpass");
  });
});

describe("pre-agent classifier and diagnostics helpers", () => {
  test("classifies typed and network failures while refusing config/auth errors", () => {
    expect(
      classifyPreAgentError(
        new ComputeSdkSandboxError("computesdk.workspace-not-empty", "workspace not empty", {
          classification: "temporary",
        }),
      ),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "computesdk.workspace-not-empty",
    });
    expect(
      classifyPreAgentError(
        new ComputeSdkSandboxError("computesdk.preflight-failed", "fatal placement", {
          classification: "fatal",
        }),
      ),
    ).toMatchObject({
      retryable: false,
      classification: "fatal",
      code: "computesdk.preflight-failed",
    });
    expect(
      classifyPreAgentError(new SandboxStagingError("permission denied")),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "SANDBOX_STAGING_PERMISSION_DENIED",
    });
    expect(
      classifyPreAgentError(new Error("The repository has no branch called 'missing'.")),
    ).toMatchObject({
      retryable: false,
      classification: "fatal",
      code: "REPO_BRANCH_NOT_FOUND",
    });
    expect(
      classifyPreAgentError(new Error("Failed to clone repository: Could not resolve host: github.com")),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "REPO_CLONE_TRANSIENT",
    });
    expect(
      classifyPreAgentError(new Error("Your token budget exceeded")),
    ).toMatchObject({ retryable: false, classification: "fatal" });
    expect(
      classifyPreAgentError(new Error("git: command not found")),
    ).toMatchObject({ retryable: false, classification: "fatal" });
  });

  test("classifies unresolved ComputeSDK sandbox creates as transient", () => {
    expect(
      classifyPreAgentError(
        new Error(
          "Sandbox create is unresolved; retry the same idempotency key (requestId: req-1)",
        ),
      ),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "SANDBOX_TRANSIENT_ERROR",
    });
    expect(
      classifyPreAgentError(
        new Error("Sandbox create outcome unknown after 6 minutes (idempotencyKey: key-1)"),
      ),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "SANDBOX_TRANSIENT_ERROR",
    });
    expect(
      classifyPreAgentError({ code: "create_outcome_unknown", message: "create_outcome_unknown" }),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "SANDBOX_TRANSIENT_ERROR",
    });
    expect(
      classifyPreAgentError(
        new ComputeSdkSandboxError("computesdk.create-unresolved", "still unresolved", {
          classification: "temporary",
        }),
      ),
    ).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "computesdk.create-unresolved",
    });
  });

  test("treats a pre-activity HARNESS_REPORTED_FAILURE Pi connection error as transient", () => {
    const failure = Object.assign(
      new Error("Agent 'pi' failed: Connection error.: AggregateError (ECONNREFUSED)"),
      { code: "HARNESS_REPORTED_FAILURE" },
    );
    expect(classifyPreAgentError(failure)).toMatchObject({
      retryable: true,
      classification: "transient",
      code: "AGENT_MODEL_CONNECTION",
    });
    expect(classifyPreAgentError(failure, { sawAgentActivity: true })).toMatchObject({
      retryable: false,
      classification: "fatal",
      code: "HARNESS_REPORTED_FAILURE",
    });
    expect(
      classifyPreAgentError({
        code: "HARNESS_REPORTED_FAILURE",
        message: "Agent 'pi' failed: Your credit balance is too low (HTTP 400)",
      }),
    ).toMatchObject({ retryable: false, classification: "fatal", code: "HARNESS_REPORTED_FAILURE" });
  });

  test("builds redacted placement diagnostics and sanitizes credentials", () => {
    const secret = "dsk-secret-0123456789";
    const diagnostics = buildPreAgentDiagnostics({
      attempt: 1,
      maxAttempts: 3,
      harnessType: "pi",
      classification: {
        retryable: true,
        classification: "transient",
        code: "computesdk.shell-missing",
        reason: `clone https://user:pass@github.com/acme/app.git failed with ${secret}`,
        sandboxId: "sbx-1",
        metadata: {
          provider: "flyio",
          providerSandboxId: "fly-1",
          region: "iad",
          image: "img:1",
          placement: { source: "house" },
          sandboxUid: 1000,
          preflight: { shell: "failed" },
        },
      },
    });

    expect(diagnostics).toMatchObject({
      attempt: 1,
      maxAttempts: 3,
      harnessType: "pi",
      code: "computesdk.shell-missing",
      sandboxId: "sbx-1",
      provider: "flyio",
      providerSandboxId: "fly-1",
      region: "iad",
      image: "img:1",
      placement: { source: "house" },
      sandboxUid: 1000,
      preflight: { shell: "failed" },
    });
    expect(String(diagnostics.reason)).not.toContain("pass@");
    expect(String(diagnostics.reason)).toContain("https://[REDACTED]@github.com/acme/app.git");
    expect(sanitizeDiagnosticText("Authorization: Bearer abc123\nnext line")).toBe(
      "Authorization: Bearer [REDACTED] next line",
    );

    const redactor = new SecretRedactor({ API_TOKEN: secret });
    const redacted = redactor.redactEvent({
      kind: "error",
      code: "PRE_AGENT_RETRY",
      message: `failed with ${secret}`,
      fatal: false,
      metadata: {
        reason: `token=${secret}`,
        nested: { provider: "flyio", value: secret },
        preflight: { detail: `Bearer ${secret}` },
      },
    });
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted.kind === "error" && redacted.metadata).toMatchObject({
      nested: { provider: "flyio", value: "[REDACTED]" },
      preflight: { detail: "Bearer [REDACTED]" },
    });
    expect(
      redactor.redactEvent({
        kind: "run_status",
        status: "failed",
        reason: secret,
        metadata: { provider: "flyio", reason: secret },
      }),
    ).toMatchObject({
      metadata: { provider: "flyio", reason: "[REDACTED]" },
    });
  });
});
