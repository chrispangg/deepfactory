import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import type {
  ExecStreamChunk,
  ResolvedRuntimeTarget,
  SandboxAllocateRequest,
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import { EgressProxy } from "./egress-proxy.ts";
import { readFilesInside, writeFileInside } from "./local-files.ts";

export interface LocalSandboxOptions {
  baseTempDir?: string;
}

interface ActiveLocalSandbox {
  /** Holds the workspace and, next to it, the root directory. */
  sandboxDir: string;
  workspaceDir: string;
  rootDir: string;
  env: Record<string, string>;
  proxy: EgressProxy | null;
}

function dirPrefix(runId: string): string {
  return `specfoundry-local-${runId}-`;
}

/**
 * Local process SandboxProvider running in isolated temporary directories with real
 * EgressProxy enforcement (`HTTP_PROXY`/`HTTPS_PROXY`). Useful for local development
 * and CI environments without a Docker daemon, while upholding the exact same contract.
 */
export class LocalSandboxProvider implements SandboxProvider {
  readonly id = "local";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux", "macos", "windows"],
    networkPolicyEnforcement: "best-effort",
    supportsLiveExec: true,
  };

  private readonly active = new Map<string, ActiveLocalSandbox>();
  private readonly baseTempDir?: string;

  constructor(options: LocalSandboxOptions = {}) {
    this.baseTempDir = options.baseTempDir;
  }

  async resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget> {
    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef: runner.linux?.dockerImage ?? `local:${runner.os}`,
    };
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const parent = this.baseTempDir ?? tmpdir();
    mkdirSync(parent, { recursive: true });
    const sandboxDir = mkdtempSync(join(parent, dirPrefix(req.runId)));
    // Side by side, so nothing staged for the agent is in the repository it works in.
    const workspaceDir = join(sandboxDir, "workspace");
    const rootDir = join(sandboxDir, "root");
    mkdirSync(workspaceDir);
    mkdirSync(rootDir);

    let proxy: EgressProxy | null = null;
    const proxyEnv: Record<string, string> = {};
    if (req.networkPolicy !== undefined && req.networkPolicy !== null) {
      proxy = new EgressProxy(req.networkPolicy, {
        serverUrls: req.serverUrls,
        trustsAllowedHosts: req.isServerFactory,
      });
      await proxy.start();
      for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
        proxyEnv[name] = proxy.getUrl();
      }
    }

    const sandboxId = `local-${req.runId}-${Date.now()}`;
    this.active.set(sandboxId, {
      sandboxDir,
      workspaceDir,
      rootDir,
      env: { ...req.env, ...proxyEnv },
      proxy,
    });

    return {
      sandboxId,
      providerId: this.id,
      blueprintRunId: req.blueprintRunId,
      runId: req.runId,
      workspaceDir,
      rootDir,
      ...(proxy ? { metadata: { proxyPort: proxy.port } } : {}),
    };
  }

  private resolveSandboxPath(state: ActiveLocalSandbox, filePath: string): string {
    if (!isAbsolute(filePath)) return resolve(state.workspaceDir, filePath);
    const path = resolve(filePath);
    if (path.startsWith(state.workspaceDir + sep) || path.startsWith(state.rootDir + sep)) return path;
    return join(state.rootDir, path);
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void> {
    const state = this.active.get(handle.sandboxId);
    if (!state) throw new Error(`Unknown sandbox handle: ${handle.sandboxId}`);

    for (const [path, content] of Object.entries(files)) {
      const target = this.resolveSandboxPath(state, path);
      writeFileInside(state.sandboxDir, target, content);
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    const state = this.active.get(handle.sandboxId);
    if (!state) throw new Error(`Unknown sandbox handle: ${handle.sandboxId}`);

    const result: Record<string, Uint8Array> = {};
    for (const p of paths) {
      const target = this.resolveSandboxPath(state, p);
      try {
        for (const [name, bytes] of readFilesInside(state.sandboxDir, target)) {
          result[name ? posix.join(p, name) : p] = bytes;
        }
      } catch {
        // Omit files that can't be read
      }
    }
    return result;
  }

  async *execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    const state = this.active.get(handle.sandboxId);
    if (!state) throw new Error(`Unknown sandbox handle: ${handle.sandboxId}`);

    if (req.signal?.aborted) {
      yield { stream: "stderr", data: "Execution cancelled before start.\n" };
      yield { stream: "exit", code: 130 };
      return;
    }

    const proc = Bun.spawn(req.cmd, {
      cwd: req.cwd ?? state.workspaceDir,
      env: { ...process.env, ...state.env, ...(req.env ?? {}) },
      stdout: "pipe",
      stderr: "pipe",
    });

    const onAbort = () => {
      try {
        proc.kill();
      } catch {
        // Process already exited
      }
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const queue: ExecStreamChunk[] = [];
    let notify: (() => void) | null = null;
    const push = (chunk: ExecStreamChunk) => {
      queue.push(chunk);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const drainStream = async (
      stream: ReadableStream<Uint8Array>,
      kind: "stdout" | "stderr",
    ) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) push({ stream: kind, data: decoder.decode(value, { stream: true }) });
      }
      const tail = decoder.decode();
      if (tail) push({ stream: kind, data: tail });
    };

    let done = false;
    const waitAll = Promise.all([
      drainStream(proc.stdout, "stdout"),
      drainStream(proc.stderr, "stderr"),
      proc.exited.then((code) => ({ code })),
    ]).then(([, , exited]) => {
      req.signal?.removeEventListener("abort", onAbort);
      push({ stream: "exit", code: req.signal?.aborted ? 130 : exited.code });
      done = true;
    });

    while (!done || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((r) => {
          notify = r;
        });
      }
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }
    await waitAll;
  }

  getProxyAuditLog(sandboxId: string) {
    return this.active.get(sandboxId)?.proxy?.auditLog ?? [];
  }

  async release(handle: SandboxHandle): Promise<void> {
    const state = this.active.get(handle.sandboxId);
    if (!state) return;
    this.active.delete(handle.sandboxId);
    if (state.proxy) {
      await state.proxy.stop();
    }
    rmSync(state.sandboxDir, { recursive: true, force: true });
  }

  async releaseLeftover(runId: string): Promise<void> {
    const parent = this.baseTempDir ?? tmpdir();
    for (const name of readdirSync(parent)) {
      if (!name.startsWith(dirPrefix(runId))) continue;
      rmSync(join(parent, name), { recursive: true, force: true });
    }
  }
}
