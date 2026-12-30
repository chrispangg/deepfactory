import { createCompute, platform } from "computesdk";
import {
  SandboxStagingError,
  type ExecStreamChunk,
  type ResolvedRuntimeTarget,
  type SandboxAllocateRequest,
  type SandboxCapabilities,
  type SandboxExecRequest,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxWarning,
} from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";

/**
 * The parts of a ComputeSDK instance handle this provider uses. Structurally typed, so the unit
 * tests can hand in a fake without pulling the SDK's full surface in.
 */
export interface ComputeSdkInstance {
  readonly instanceId: string;
  runCommand(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeout?: number;
      onStdout?: (data: string) => void;
      onStderr?: (data: string) => void;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean }>;
  destroy(): Promise<void>;
  filesystem: {
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    exists(path: string): Promise<boolean>;
    remove(path: string): Promise<void>;
  };
}

/** The ComputeSDK instances manager this provider talks to (the router's `compute.instances`). */
export interface ComputeSdkClient {
  instances: {
    create(options?: Record<string, unknown>): Promise<ComputeSdkInstance>;
    getById(id: string): Promise<ComputeSdkInstance | null>;
    destroy(id: string): Promise<void>;
  };
}

export interface ComputeSdkSandboxProviderOptions {
  /** ComputeSDK org API key (`csdk_…`). */
  apiKey?: string;
  /** Built-in starter/template slug: "claude-code", "opencode", "pi", "fullstack-agent", … */
  template?: string;
  /** Software modules composed into the sandbox, e.g. ["node", "github-cli"]. */
  modules?: string[];
  /** Router size, one of "small" | "medium" | "large" | "xlarge" | "2xlarge" | "3xlarge". */
  size?: string;
  /** Walk exactly this provider order instead of letting the router choose. */
  providerOrder?: string[];
  /** Sandbox lifetime in minutes — the router destroys the sandbox when it runs out. */
  lifetimeMinutes?: number;
  /** Directory a run works in inside the sandbox (default "/workspace"). */
  workspaceDir?: string;
  /** Override for the ComputeSDK platform API base URL (tests, or a self-hosted router). */
  baseUrl?: string;
  /** Test seam: stand in for the instances manager. */
  client?: ComputeSdkClient;
  /** Test seam: stand in for the global fetch the platform client uses. */
  fetch?: typeof fetch;
}

const DEFAULT_WORKSPACE_DIR = "/workspace";
/** The router's own limit for a sandbox name. */
const MAX_SANDBOX_NAME = 200;

/** POSIX single-quote a shell argument. */
function shQuote(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Absolute sandbox path for a path that may be relative to the workspace. */
function resolveSandboxPath(workspaceDir: string, filePath: string): string {
  if (filePath.startsWith("/")) return filePath;
  return `${workspaceDir.replace(/\/+$/, "")}/${filePath}`;
}

function posixDirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function isPermissionDenied(message: string): boolean {
  return /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|access denied|read-only file system/i.test(
    message,
  );
}

function isAlreadyExists(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bEEXIST\b|already exists|file exists/i.test(message);
}

/** Wrap EACCES-style staging errors as a classified transient sandbox error. */
function classifyPutError(path: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (isPermissionDenied(message)) {
    return new SandboxStagingError(`ComputeSDK putFiles('${path}') permission denied: ${message}`, {
      path,
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(message);
}

function sandboxName(runId: string): string {
  const name = `deepfactory-${runId}`.replace(/[^a-zA-Z0-9-]/g, "-");
  return name.length > MAX_SANDBOX_NAME ? name.slice(0, MAX_SANDBOX_NAME) : name;
}

/** Base64 transfer chunks: a multiple of 4 so each chunk decodes on its own. */
const B64_CHUNK = 60_000;
/**
 * How long one streamed command (an agent run, a stage, a setup command) may take when the
 * caller names no timeout. ComputeSDK's platform applies its own default when none is given
 * (minutes, not hours), which killed long agent runs with "seed daemon: command timed out".
 */
const DEFAULT_EXEC_TIMEOUT_MS = 60 * 60 * 1000;

function buildClient(options: ComputeSdkSandboxProviderOptions): ComputeSdkClient {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error(
      "ComputeSDK sandbox provider needs a ComputeSDK API key — save one in Settings → Providers → " +
        "ComputeSDK, set COMPUTESDK_API_KEY, or set sandbox.apiKey in runtime.yaml.",
    );
  }
  const provider = platform({
    apiKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const compute = createCompute({ defaultProvider: provider as never });
  return compute as unknown as ComputeSdkClient;
}

/**
 * SandboxProvider backed by the ComputeSDK sandbox router (https://computesdk.com).
 *
 * Each run gets its own sandbox created through the ComputeSDK platform API; commands run through
 * the router's `runCommand` (streamed where the provider supports it) and files move over the
 * sandbox filesystem API. There is no host Docker daemon involved, so this is the provider to use
 * when runs should execute on managed compute instead of the Control Plane host.
 */
export class ComputeSdkSandboxProvider implements SandboxProvider {
  readonly id = "computesdk";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux"],
    // A ComputeSDK sandbox sits behind the router's provider; a run's own egress policy cannot be
    // enforced there the way the Docker egress proxy enforces it.
    networkPolicyEnforcement: "none",
    supportsLiveExec: true,
    containerIsolation: true,
  };

  private readonly options: ComputeSdkSandboxProviderOptions;
  private readonly workspaceDir: string;
  private readonly instances = new Map<string, ComputeSdkInstance>();
  /** Built on first use so a missing API key only fails when a sandbox is actually needed. */
  private client?: ComputeSdkClient;

  constructor(options: ComputeSdkSandboxProviderOptions) {
    this.options = options;
    this.workspaceDir = options.workspaceDir ?? DEFAULT_WORKSPACE_DIR;
    this.client = options.client;
  }

  private getClient(): ComputeSdkClient {
    this.client ??= buildClient(this.options);
    return this.client;
  }

  async resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget> {
    if (runner.os !== "linux") {
      throw new Error(
        `ComputeSDK sandboxes are Linux only; runner '${runner.name}' requests os='${runner.os}'.`,
      );
    }

    const hint = (runner.extensions?.["x-computesdk"] ?? {}) as {
      template?: string;
      modules?: string[];
      size?: string;
    };
    const template = hint.template ?? this.options.template;
    const modules = hint.modules ?? this.options.modules;

    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef: template ? `computesdk:${template}` : "computesdk:router",
      metadata: {
        ...(template ? { template } : {}),
        ...(modules && modules.length > 0 ? { modules } : {}),
        ...(hint.size ? { size: hint.size } : {}),
        setupCommands: runner.setupCommands,
      },
    };
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const meta = req.target.metadata ?? {};
    const template = typeof meta.template === "string" ? meta.template : undefined;
    const modules = Array.isArray(meta.modules) ? (meta.modules as string[]) : undefined;
    const size = typeof meta.size === "string" ? meta.size : (this.options.size ?? undefined);
    const setupCommands = Array.isArray(meta.setupCommands)
      ? (meta.setupCommands as string[]).filter((cmd) => typeof cmd === "string")
      : [];

    // The ComputeSDK platform router only accepts its own create keys (size, template, modules,
    // envs, name, timeout, …) — anything else is refused before a sandbox is made.
    const createOptions: Record<string, unknown> = {
      name: sandboxName(req.runId),
    };
    if (Object.keys(req.env).length > 0) createOptions.envs = req.env;
    if (template) createOptions.template = template;
    if (modules && modules.length > 0) createOptions.modules = modules;
    if (size) createOptions.size = size;
    if (this.options.providerOrder && this.options.providerOrder.length > 0) {
      createOptions.providerOrder = this.options.providerOrder;
    }
    if (this.options.lifetimeMinutes && this.options.lifetimeMinutes > 0) {
      createOptions.timeout = Math.round(this.options.lifetimeMinutes * 60_000);
    }

    const instance = await this.getClient().instances.create(createOptions);
    this.instances.set(instance.instanceId, instance);

    const warnings: SandboxWarning[] = [];
    try {
      await instance.runCommand(`mkdir -p ${shQuote(this.workspaceDir)}`);
      for (const command of setupCommands) {
        const result = await instance.runCommand(command, { cwd: this.workspaceDir });
        if (result.exitCode !== 0) {
          warnings.push({
            code: "computesdk.setup-command-failed",
            message: `Setup command '${command}' exited ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`,
          });
        }
      }
    } catch (error) {
      await this.release({ sandboxId: instance.instanceId, providerId: this.id, runId: req.runId, workspaceDir: this.workspaceDir });
      throw error;
    }

    return {
      sandboxId: instance.instanceId,
      providerId: this.id,
      ...(req.taskId ? { taskId: req.taskId } : {}),
      runId: req.runId,
      workspaceDir: this.workspaceDir,
      ...(warnings.length > 0 ? { warnings } : {}),
      metadata: {
        targetRef: req.target.targetRef,
        ...(template ? { template } : {}),
      },
    };
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void> {
    const entries = Object.entries(files);
    if (entries.length === 0) return;
    const instance = await this.instance(handle.sandboxId);

    for (const [path, raw] of entries) {
      const target = resolveSandboxPath(handle.workspaceDir, path);
      if (typeof raw === "string") {
        // The files API does not create parent folders for us; `/run` is not writable by non-root
        // sandbox users, so this fails with EACCES there (and the engine falls back to /tmp).
        try {
          await instance.filesystem.mkdir(posixDirname(target));
        } catch (error) {
          if (!isAlreadyExists(error)) throw classifyPutError(path, error);
        }
        try {
          await instance.filesystem.writeFile(target, raw);
        } catch (error) {
          throw classifyPutError(path, error);
        }
        continue;
      }
      // Binary payloads travel as base64 through the shell: the filesystem API only takes text.
      const encoded = Buffer.from(raw).toString("base64");
      try {
        const mkdir = await instance.runCommand(`mkdir -p ${shQuote(posixDirname(target))}`);
        if (mkdir.exitCode !== 0) {
          throw new Error(
            `ComputeSDK putFiles('${path}') failed to create parent directory (exit ${mkdir.exitCode}): ${mkdir.stderr.trim().slice(0, 200)}`,
          );
        }
        for (let offset = 0; offset < encoded.length || offset === 0; offset += B64_CHUNK) {
          const chunk = encoded.slice(offset, offset + B64_CHUNK);
          const append = offset === 0 ? ">" : ">>";
          const res = await instance.runCommand(
            `printf %s ${shQuote(chunk)} | base64 -d ${append} ${shQuote(target)}`,
          );
          if (res.exitCode !== 0) {
            throw new Error(
              `ComputeSDK putFiles('${path}') failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 200)}`,
            );
          }
        }
      } catch (error) {
        throw classifyPutError(path, error);
      }
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    const instance = await this.instance(handle.sandboxId);
    const out: Record<string, Uint8Array> = {};

    for (const path of paths) {
      const target = resolveSandboxPath(handle.workspaceDir, path);
      // Each entry is "<absolute path>\t<base64>\n". Files inside a folder keep the requested
      // path as their key prefix, like the Docker provider's archive read.
      const script = [
        `t=${shQuote(target)}`,
        `if [ -d "$t" ]; then`,
        `  find "$t" -type f | while IFS= read -r f; do printf '%s\\t' "$f"; base64 -w0 "$f" 2>/dev/null; printf '\\n'; done`,
        `elif [ -f "$t" ]; then`,
        `  printf '%s\\t' "$t"; base64 -w0 "$t"; printf '\\n'`,
        `fi`,
      ].join("\n");
      // Plain runCommand output is cut to its tail past the provider's cap, which drops the
      // "<path>\t" prefix the parser needs (a large patch looked like "the sandbox didn't
      // return the patch"). Streaming callbacks deliver every chunk, so read through them.
      let streamed = "";
      const res = await instance.runCommand(script, {
        onStdout: (data) => {
          if (data) streamed += data;
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(
          `ComputeSDK getFiles('${path}') failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 200)}`,
        );
      }
      if (!streamed && res.truncated) {
        throw new Error(
          `ComputeSDK getFiles('${path}') was truncated by the provider (${res.stdout.length} chars returned).`,
        );
      }
      const stdout = streamed || res.stdout;
      for (const line of stdout.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const file = line.slice(0, tab);
        const b64 = line.slice(tab + 1).trim();
        // An existing file with no bytes prints an empty base64 field; keep it, so callers can tell
        // "the file is empty" (e.g. a workspace snapshot patch with no changes) from "no such file".
        const key =
          file === target
            ? path
            : `${path.replace(/\/+$/, "")}/${file.slice(target.replace(/\/+$/, "").length + 1)}`;
        out[key] = b64 ? new Uint8Array(Buffer.from(b64, "base64")) : new Uint8Array(0);
      }
    }
    return out;
  }

  async *execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    const instance = await this.instance(handle.sandboxId);
    if (req.signal?.aborted) {
      yield { stream: "stderr", data: "ComputeSDK execution cancelled before start.\n" };
      yield { stream: "exit", code: 130 };
      return;
    }

    const command = req.cmd.map(shQuote).join(" ");
    const queue: ExecStreamChunk[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    let streamed = false;
    const push = (chunk: ExecStreamChunk) => {
      queue.push(chunk);
      wake?.();
      wake = undefined;
    };

    const timeoutMs = req.timeoutSec ? req.timeoutSec * 1000 : DEFAULT_EXEC_TIMEOUT_MS;
    void instance
      .runCommand(command, {
        cwd: req.cwd ?? this.workspaceDir,
        ...(req.env ? { env: req.env } : {}),
        timeout: timeoutMs,
        onStdout: (data) => {
          if (!data) return;
          streamed = true;
          push({ stream: "stdout", data });
        },
        onStderr: (data) => {
          if (!data) return;
          streamed = true;
          push({ stream: "stderr", data });
        },
      })
      .then((result) => {
        // Providers without streaming callbacks hand back the whole output at the end.
        if (!streamed) {
          if (result.stdout) push({ stream: "stdout", data: result.stdout });
          if (result.stderr) push({ stream: "stderr", data: result.stderr });
        }
        push({ stream: "exit", code: result.exitCode });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        push({ stream: "stderr", data: `ComputeSDK execution error: ${message}\n` });
        push({ stream: "exit", code: 1 });
      })
      .finally(() => {
        finished = true;
        wake?.();
        wake = undefined;
      });

    while (true) {
      while (queue.length > 0) {
        const chunk = queue.shift();
        if (chunk) yield chunk;
      }
      if (finished) break;
      if (req.signal?.aborted) {
        yield { stream: "stderr", data: "ComputeSDK execution cancelled.\n" };
        yield { stream: "exit", code: 130 };
        return;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }

  async release(handle: SandboxHandle): Promise<void> {
    const cached = this.instances.get(handle.sandboxId);
    this.instances.delete(handle.sandboxId);
    try {
      if (cached) {
        await cached.destroy();
      } else {
        await this.getClient().instances.destroy(handle.sandboxId);
      }
    } catch (error) {
      // A sandbox the router already expired or destroyed is not an error.
      const message = error instanceof Error ? error.message : String(error);
      if (!/not found|already (destroyed|terminated)|404/i.test(message)) throw error;
    }
  }

  private async instance(sandboxId: string): Promise<ComputeSdkInstance> {
    const cached = this.instances.get(sandboxId);
    if (cached) return cached;
    const found = await this.getClient().instances.getById(sandboxId);
    if (!found) throw new Error(`Unknown ComputeSDK sandbox '${sandboxId}'.`);
    this.instances.set(sandboxId, found);
    return found;
  }
}
