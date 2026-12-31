import { describe, expect, test } from "bun:test";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  ComputeSdkSandboxError,
  ComputeSdkSandboxProvider,
  type ComputeSdkClient,
  type ComputeSdkInstance,
  type ComputeSdkInstanceInfo,
  type ComputeSdkSandboxProviderOptions,
} from "../src/index.ts";

type RunResult = {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  streamedStdout?: string;
  truncated?: boolean;
  timedOut?: boolean;
};

class FakeInstance implements ComputeSdkInstance {
  instanceId = "sbx-1";
  commands: Array<{ command: string; options?: Record<string, unknown> }> = [];
  destroyed = false;
  files = new Map<string, string>();
  dirs = new Set<string>();
  getInfo?: () => Promise<ComputeSdkInstanceInfo>;
  readonly filesystem = {
    readFile: async (path: string) => {
      const value = this.files.get(path);
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    writeFile: async (path: string, content: string) => {
      this.files.set(path, content);
    },
    mkdir: async (path: string) => {
      this.dirs.add(path);
    },
    exists: async (path: string) => this.files.has(path),
    remove: async (path: string) => {
      this.files.delete(path);
    },
  };

  constructor(
    private readonly respond: (command: string) => RunResult = () => ({}),
    info?: ComputeSdkInstanceInfo,
  ) {
    if (info) this.getInfo = async () => info;
  }

  async runCommand(
    command: string,
    options?: Parameters<ComputeSdkInstance["runCommand"]>[1],
  ): Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean; timedOut?: boolean }> {
    this.commands.push({ command, options: options as Record<string, unknown> | undefined });
    const result = this.respond(command) ?? {};
    const streamed = result.streamedStdout ?? result.stdout;
    if (options?.onStdout && streamed) options.onStdout(streamed);
    if (options?.onStderr && result.stderr) options.onStderr(result.stderr);
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode ?? 0,
      ...(result.truncated ? { truncated: true } : {}),
      ...(result.timedOut ? { timedOut: true } : {}),
    };
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

function fakeClient(instance: FakeInstance, created: Record<string, unknown>[] = []): ComputeSdkClient {
  return {
    instances: {
      create: async (options?: Record<string, unknown>) => {
        created.push(options ?? {});
        return instance;
      },
      getById: async () => instance,
      destroy: async () => {
        instance.destroyed = true;
      },
    },
  };
}

function makeProvider(
  respond: (command: string) => RunResult = () => ({}),
  options: Partial<ComputeSdkSandboxProviderOptions> = {},
  info?: ComputeSdkInstanceInfo,
): { provider: ComputeSdkSandboxProvider; instance: FakeInstance; created: Record<string, unknown>[] } {
  const instance = new FakeInstance(respond, info);
  const created: Record<string, unknown>[] = [];
  const providerOptions: ComputeSdkSandboxProviderOptions = {
    apiKey: "csdk_test_key",
    client: fakeClient(instance, created),
    ...options,
  };
  return { provider: new ComputeSdkSandboxProvider(providerOptions), instance, created };
}

const runner: ResolvedRunner = {
  name: "linux-standard",
  os: "linux",
  runnerHash: "abc123",
  setupCommands: [],
  linux: { dockerImage: "deepfactory-agents:3" },
} as unknown as ResolvedRunner;

describe("ComputeSdkSandboxProvider", () => {
  test("reports a missing API key when a sandbox is first needed", async () => {
    const provider = new ComputeSdkSandboxProvider({});
    await expect(
      provider.allocate({ runId: "run-1", target: await provider.resolveRunner(runner), env: {} }),
    ).rejects.toThrow(/API key/i);
  });

  test("resolveRunner refuses macOS and keeps the runner's template hints", async () => {
    const { provider } = makeProvider();
    await expect(
      provider.resolveRunner({ ...runner, os: "macos" } as unknown as ResolvedRunner),
    ).rejects.toThrow(/Linux only/);

    const target = await provider.resolveRunner({
      ...runner,
      extensions: { "x-computesdk": { template: "claude-code", modules: ["node"] } },
    } as unknown as ResolvedRunner);
    expect(target.providerId).toBe("computesdk");
    expect(target.targetRef).toBe("computesdk:claude-code");
    expect(target.metadata).toMatchObject({ template: "claude-code", modules: ["node"] });
  });

  test("allocate creates a sandbox on the router, seeds env and runs setup commands", async () => {
    const { provider, instance, created } = makeProvider((command) =>
      command === "npm install -g pi" ? { exitCode: 1, stderr: "boom" } : { stdout: "" },
    );
    const target = await provider.resolveRunner({
      ...runner,
      setupCommands: ["export PAGER=cat", "npm install -g pi"],
    } as unknown as ResolvedRunner);

    const handle = await provider.allocate({
      runId: "run-1",
      blueprintRunId: "task-1",
      target,
      env: { DEEPSEEK_API_KEY: "sk-test" },
    });

    expect(instance.instanceId).toBe("sbx-1");
    expect(handle).toMatchObject({
      sandboxId: "sbx-1",
      providerId: "computesdk",
      runId: "run-1",
      blueprintRunId: "task-1",
      workspaceDir: "/workspace",
    });
    expect(created[0]).toMatchObject({
      name: "deepfactory-run-1",
      envs: { DEEPSEEK_API_KEY: "sk-test" },
    });
    const commands = instance.commands;
    expect(commands.slice(0, 2).map((c) => c.command)).toEqual([
      "mkdir -p /workspace",
      "/bin/sh -c true",
    ]);
    expect(commands[2]?.command).toContain("ls -A /workspace");
    expect(commands[3]?.command).toContain("mkdir -p /run/factory");
    expect(commands.slice(4).map((c) => c.command)).toEqual([
      "export PAGER=cat",
      "npm install -g pi",
    ]);
    expect(commands.slice(0, 4).map((c) => c.options?.timeout)).toEqual([
      30_000, 30_000, 30_000, 30_000,
    ]);
    expect(commands[4]?.options).toMatchObject({ cwd: "/workspace", timeout: 30_000 });
    expect(handle.warnings?.[0]?.code).toBe("computesdk.setup-command-failed");
  });

  test("allocate rejects and releases a sandbox when workspace mkdir fails", async () => {
    const { provider, instance } = makeProvider((command) =>
      command.startsWith("mkdir -p /workspace")
        ? { exitCode: 127, stderr: "fork/exec /bin/sh: no such file or directory" }
        : {},
    );
    const target = await provider.resolveRunner(runner);

    const error = await provider.allocate({ runId: "run-1", target, env: {} }).catch((err) => err);
    expect(error).toBeInstanceOf(ComputeSdkSandboxError);
    expect(error).toMatchObject({
      code: "computesdk.shell-missing",
      classification: "temporary",
      temporary: true,
      sandboxId: "sbx-1",
    });
    expect(error.message).toMatch(/failed preflight.*mkdir -p \/workspace/);
    expect(error.metadata?.preflight).toMatchObject({ mkdir: "failed", failed: "workspace creation" });
    expect(instance.destroyed).toBe(true);
  });

  test("allocate rejects and releases a sandbox when /bin/sh cannot run a command", async () => {
    const { provider, instance } = makeProvider((command) =>
      command === "/bin/sh -c true" ? { exitCode: 127, stderr: "sh: not found" } : {},
    );
    const target = await provider.resolveRunner(runner);

    const error = await provider.allocate({ runId: "run-1", target, env: {} }).catch((err) => err);
    expect(error).toBeInstanceOf(ComputeSdkSandboxError);
    expect(error.code).toBe("computesdk.shell-missing");
    expect(error.classification).toBe("temporary");
    expect(instance.destroyed).toBe(true);
  });

  test("allocate rejects and releases a sandbox when the workspace is not empty", async () => {
    const info: ComputeSdkInstanceInfo = {
      id: "sbx-1",
      provider: "platform",
      status: "running",
      metadata: { provider: "flyio", region: "iad", image: "debian:12" },
    };
    const { provider, instance } = makeProvider(
      (command) =>
        command.includes("ls -A /workspace")
          ? { exitCode: 22, stdout: "computesdk.workspace-not-empty\n" }
          : {},
      {},
      info,
    );
    const target = await provider.resolveRunner(runner);

    const error = await provider.allocate({ runId: "run-1", target, env: {} }).catch((err) => err);
    expect(error).toBeInstanceOf(ComputeSdkSandboxError);
    expect(error.code).toBe("computesdk.workspace-not-empty");
    expect(error.metadata).toMatchObject({ provider: "flyio", region: "iad", image: "debian:12" });
    expect(error.message).toContain("provider=flyio");
    expect(instance.destroyed).toBe(true);
  });

  test("allocate accepts a placement when /run/factory is unwritable but the fallback root is writable", async () => {
    const { provider, instance } = makeProvider((command) =>
      command.includes("mkdir -p /run/factory")
        ? { exitCode: 1, stderr: "Permission denied" }
        : {},
    );
    const target = await provider.resolveRunner(runner);

    const handle = await provider.allocate({ runId: "run-1", target, env: {} });
    expect(handle.sandboxId).toBe("sbx-1");
    expect(instance.destroyed).toBe(false);
    expect(instance.commands.some((c) => c.command.includes("mkdir -p /tmp/.deepfactory"))).toBe(true);
  });

  test("allocate rejects and releases a sandbox when neither the runtime-dir parent nor the fallback root is writable", async () => {
    const { provider, instance } = makeProvider((command) =>
      command.includes("mkdir -p /run/factory") || command.includes("mkdir -p /tmp/.deepfactory")
        ? { exitCode: 1, stderr: "Permission denied" }
        : {},
    );
    const target = await provider.resolveRunner(runner);

    const error = await provider.allocate({ runId: "run-1", target, env: {} }).catch((err) => err);
    expect(error).toBeInstanceOf(ComputeSdkSandboxError);
    expect(error.code).toBe("computesdk.runtime-dir-unwritable");
    expect(instance.destroyed).toBe(true);
  });

  test("allocate times out and releases a hung preflight probe", async () => {
    const { provider, instance } = makeProvider(
      (command) =>
        command === "/bin/sh -c true"
          ? { exitCode: 124, timedOut: true, stderr: "command timed out" }
          : {},
      { preflightTimeoutMs: 1234 },
    );
    const target = await provider.resolveRunner(runner);

    const error = await provider.allocate({ runId: "run-1", target, env: {} }).catch((err) => err);
    expect(error).toBeInstanceOf(ComputeSdkSandboxError);
    expect(error.code).toBe("computesdk.preflight-timeout");
    expect(error.classification).toBe("temporary");
    expect(instance.destroyed).toBe(true);
    expect(instance.commands.map((c) => c.options?.timeout)).toEqual([1234, 1234]);
  });

  test("allocate records provider placement metadata from getInfo", async () => {
    const info: ComputeSdkInstanceInfo = {
      id: "sbx-1",
      provider: "platform",
      status: "running",
      metadata: {
        provider: "flyio",
        providerSandboxId: "fly-123",
        region: "iad",
        image: "ghcr.io/computesdk/pi:1",
        placement: { source: "house", size: "medium" },
        platformStatus: "running",
      },
    };
    const { provider } = makeProvider(
      (command) => (command.includes("ls -A /workspace") ? { stdout: "computesdk.uid=1000\n" } : {}),
      {},
      info,
    );
    const target = await provider.resolveRunner({
      ...runner,
      extensions: { "x-computesdk": { template: "pi" } },
    } as unknown as ResolvedRunner);

    const handle = await provider.allocate({ runId: "run-1", target, env: {} });
    expect(handle.metadata).toMatchObject({
      targetRef: "computesdk:pi",
      template: "pi",
      provider: "flyio",
      providerSandboxId: "fly-123",
      region: "iad",
      image: "ghcr.io/computesdk/pi:1",
      placement: { source: "house", size: "medium" },
      platformStatus: "running",
      sandboxUid: 1000,
      preflight: {
        mkdir: "ok",
        shell: "ok",
        workspace: "empty",
        runtimeDir: "writable",
        sandboxUid: 1000,
      },
    });
  });

  test("allocate still succeeds when getInfo fails or is absent", async () => {
    const { provider, instance } = makeProvider();
    instance.getInfo = async () => {
      throw new Error("info unavailable");
    };
    const target = await provider.resolveRunner(runner);
    const handle = await provider.allocate({ runId: "run-1", target, env: {} });
    expect(handle.sandboxId).toBe("sbx-1");
    expect(handle.metadata).toMatchObject({
      targetRef: "computesdk:router",
      preflight: { mkdir: "ok", shell: "ok", workspace: "empty", runtimeDir: "writable" },
    });
  });

  test("allocate passes setup timeouts and records setup warnings on failures", async () => {
    const { provider, instance } = makeProvider(
      (command) => {
        if (command === "slow-install") {
          return { exitCode: 124, timedOut: true, stderr: "still running" };
        }
        if (command === "broken-setup") return { exitCode: 1, stderr: "boom" };
        return {};
      },
      { setupCommandTimeoutMs: 4321 },
    );
    const target = await provider.resolveRunner({
      ...runner,
      setupCommands: ["slow-install", "broken-setup"],
    } as unknown as ResolvedRunner);

    const handle = await provider.allocate({ runId: "run-1", target, env: {} });
    const setupCalls = instance.commands.filter(
      (c) => c.command === "slow-install" || c.command === "broken-setup",
    );
    expect(setupCalls.map((c) => c.options?.timeout)).toEqual([4321, 4321]);
    expect(handle.warnings).toHaveLength(2);
    expect(handle.warnings?.[0]).toMatchObject({ code: "computesdk.setup-command-failed" });
    expect(handle.warnings?.[0]?.message).toMatch(/timed out after 4321ms/);
    expect(handle.warnings?.[1]?.message).toMatch(/exited 1: boom/);
    expect(instance.destroyed).toBe(false);
  });

  test("putFiles writes text through the filesystem API and binary through base64", async () => {
    const { provider, instance } = makeProvider();
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };

    await provider.putFiles(handle, {
      "notes.txt": "hello\n",
      "/abs/data.bin": new Uint8Array([0, 1, 254]),
    });

    expect(instance.files.get("/workspace/notes.txt")).toBe("hello\n");
    expect(instance.dirs.has("/workspace")).toBe(true);
    const writeCommands = instance.commands.map((c) => c.command);
    expect(writeCommands[0]).toBe("mkdir -p /abs");
    expect(writeCommands[1]).toMatch(/^printf %s .* \| base64 -d > \/abs\/data\.bin$/);
  });

  test("putFiles classifies permission denied as a transient staging error", async () => {
    const instance = new FakeInstance();
    instance.filesystem.writeFile = async (path: string) => {
      throw new Error(
        `Cannot write ${path}: daemond: write ${path}: permission denied`,
      );
    };
    const provider = new ComputeSdkSandboxProvider({
      apiKey: "csdk_test_key",
      client: fakeClient(instance),
    });
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };

    await expect(
      provider.putFiles(handle, { "/run/factory/pi/system-prompt.md": "hello" }),
    ).rejects.toMatchObject({
      code: "SANDBOX_STAGING_PERMISSION_DENIED",
      transient: true,
      path: "/run/factory/pi/system-prompt.md",
    });
    expect(instance.dirs.has("/run/factory/pi")).toBe(true);
  });

  test("getFiles returns file bytes and directory listings keyed by the asked path", async () => {
    const b64 = Buffer.from("hello").toString("base64");
    const { provider } = makeProvider((command) => {
      if (command.includes("t=/workspace/sub")) {
        return { stdout: `/workspace/sub/a.txt\t${b64}\n/workspace/sub/b.txt\t${b64}\n` };
      }
      if (command.includes("t=/workspace/single.txt")) {
        return { stdout: `/workspace/single.txt\t${b64}\n` };
      }
      return {};
    });
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };

    const files = await provider.getFiles(handle, ["sub", "single.txt"]);
    expect(Object.keys(files).sort()).toEqual(["single.txt", "sub/a.txt", "sub/b.txt"]);
    expect(new TextDecoder().decode(files["sub/a.txt"])).toBe("hello");
  });

  test("getFiles keeps an empty file as zero bytes, unlike a missing one", async () => {
    const { provider } = makeProvider((command) => {
      if (command.includes("t=/workspace/empty.patch")) {
        return { stdout: "/workspace/empty.patch\t\n" };
      }
      return {};
    });
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };

    const files = await provider.getFiles(handle, ["empty.patch", "missing.patch"]);
    expect(Object.keys(files)).toEqual(["empty.patch"]);
    expect(files["empty.patch"]?.byteLength).toBe(0);
    expect(files["missing.patch"]).toBeUndefined();
  });

  test("getFiles reads through streaming callbacks when plain stdout is truncated", async () => {
    const content = "large patch ".repeat(2000);
    const b64 = Buffer.from(content).toString("base64");
    const { provider, instance } = makeProvider((command) => {
      if (command.includes("t=/workspace/big.patch")) {
        return {
          stdout: `${b64.slice(0, 40)}tail`,
          streamedStdout: `/workspace/big.patch\t${b64}\n`,
          truncated: true,
        };
      }
      return {};
    });
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };

    const files = await provider.getFiles(handle, ["big.patch"]);
    expect(new TextDecoder().decode(files["big.patch"])).toBe(content);
    expect(typeof instance.commands[0]?.options?.onStdout).toBe("function");
  });

  test("getFiles fails clearly when a provider truncates output without streaming", async () => {
    const { provider } = makeProvider(() => ({ stdout: "tail-without-prefix", truncated: true, streamedStdout: "" }));
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };
    await expect(provider.getFiles(handle, ["big.patch"])).rejects.toThrow(/truncated/);
  });

  test("execStream streams stdout/stderr chunks and the exit code", async () => {
    const { provider, instance } = makeProvider(() => ({
      stdout: "hello\n",
      stderr: "warn\n",
      exitCode: 3,
    }));
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };
    const chunks = [];
    for await (const chunk of provider.execStream(handle, { cmd: ["bash", "-lc", "echo hello"] })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { stream: "stdout", data: "hello\n" },
      { stream: "stderr", data: "warn\n" },
      { stream: "exit", code: 3 },
    ]);
    expect(instance.commands[0]?.command).toBe("bash -lc 'echo hello'");
    expect(instance.commands[0]?.options).toMatchObject({ cwd: "/workspace", timeout: 60 * 60 * 1000 });
  });

  test("execStream reports a pre-aborted signal without running anything", async () => {
    const { provider, instance } = makeProvider();
    const handle = { sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" };
    const controller = new AbortController();
    controller.abort();
    const chunks = [];
    for await (const chunk of provider.execStream(handle, {
      cmd: ["echo", "hi"],
      signal: controller.signal,
    })) {
      chunks.push(chunk);
    }
    expect(chunks.at(-1)).toEqual({ stream: "exit", code: 130 });
    expect(instance.commands).toHaveLength(0);
  });

  test("release destroys the sandbox through the router", async () => {
    const { provider, instance } = makeProvider();
    await provider.release({ sandboxId: "sbx-1", providerId: "computesdk", runId: "run-1", workspaceDir: "/workspace" });
    expect(instance.destroyed).toBe(true);
  });
});
