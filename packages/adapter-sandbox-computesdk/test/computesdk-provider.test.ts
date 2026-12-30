import { describe, expect, test } from "bun:test";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  ComputeSdkSandboxProvider,
  type ComputeSdkClient,
  type ComputeSdkInstance,
  type ComputeSdkSandboxProviderOptions,
} from "../src/index.ts";

type RunResult = { stdout?: string; stderr?: string; exitCode?: number; streamedStdout?: string; truncated?: boolean };

class FakeInstance implements ComputeSdkInstance {
  instanceId = "sbx-1";
  commands: Array<{ command: string; options?: Record<string, unknown> }> = [];
  destroyed = false;
  files = new Map<string, string>();
  dirs = new Set<string>();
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

  constructor(private readonly respond: (command: string) => RunResult = () => ({})) {}

  async runCommand(
    command: string,
    options?: Parameters<ComputeSdkInstance["runCommand"]>[1],
  ): Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean }> {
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
): { provider: ComputeSdkSandboxProvider; instance: FakeInstance; created: Record<string, unknown>[] } {
  const instance = new FakeInstance(respond);
  const created: Record<string, unknown>[] = [];
  const options: ComputeSdkSandboxProviderOptions = { apiKey: "csdk_test_key", client: fakeClient(instance, created) };
  return { provider: new ComputeSdkSandboxProvider(options), instance, created };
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
      taskId: "task-1",
      target,
      env: { DEEPSEEK_API_KEY: "sk-test" },
    });

    expect(instance.instanceId).toBe("sbx-1");
    expect(handle).toMatchObject({
      sandboxId: "sbx-1",
      providerId: "computesdk",
      runId: "run-1",
      taskId: "task-1",
      workspaceDir: "/workspace",
    });
    expect(created[0]).toMatchObject({
      name: "deepfactory-run-1",
      envs: { DEEPSEEK_API_KEY: "sk-test" },
    });
    expect(instance.commands.map((c) => c.command)).toEqual([
      "mkdir -p /workspace",
      "export PAGER=cat",
      "npm install -g pi",
    ]);
    expect(handle.warnings?.[0]?.code).toBe("computesdk.setup-command-failed");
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
