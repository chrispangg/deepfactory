import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type {
  ExecStreamChunk,
  ResolvedRuntimeTarget,
  SandboxAllocateRequest,
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxHandle,
  SandboxProvider,
} from "@specfoundry/protocol";
import type { ResolvedRunner } from "@specfoundry/spec";
import { EgressProxy } from "./egress-proxy.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ProcessExecutor {
  run(cmd: string[], opts?: { stdin?: Uint8Array | string; cwd?: string }): Promise<CommandResult>;
  stream(cmd: string[], opts?: { signal?: AbortSignal }): AsyncIterable<ExecStreamChunk>;
}

export class BunProcessExecutor implements ProcessExecutor {
  async run(
    cmd: string[],
    opts: { stdin?: Uint8Array | string; cwd?: string } = {},
  ): Promise<CommandResult> {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      stdin: opts.stdin !== undefined ? new Response(opts.stdin) : undefined,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  async *stream(cmd: string[], opts: { signal?: AbortSignal } = {}): AsyncIterable<ExecStreamChunk> {
    if (opts.signal?.aborted) {
      yield { stream: "stderr", data: "Execution cancelled before start.\n" };
      yield { stream: "exit", code: 130 };
      return;
    }

    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const onAbort = () => {
      try {
        proc.kill();
      } catch {
        // Process already exited
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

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

    const drain = async (stream: ReadableStream<Uint8Array>, kind: "stdout" | "stderr") => {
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
    const all = Promise.all([
      drain(proc.stdout, "stdout"),
      drain(proc.stderr, "stderr"),
      proc.exited,
    ]).then(([, , code]) => {
      opts.signal?.removeEventListener("abort", onAbort);
      push({ stream: "exit", code: opts.signal?.aborted ? 130 : code });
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
    await all;
  }
}

export interface DockerSandboxOptions {
  dockerBinary?: string;
  imagePrefix?: string;
  workspaceDir?: string;
  executor?: ProcessExecutor;
  proxyListenHost?: string;
  containerProxyHost?: string;
  /**
   * Container ID or name running the Control Plane when spawning sibling sandboxes
   * on the same Docker daemon (Docker Compose / Dokploy VPS). Pass `"auto"` to detect
   * automatically when running inside a container (`/.dockerenv` + `HOSTNAME`).
   */
  controlPlaneContainer?: string;
  /**
   * Attach sandboxes with a `networkPolicy` to a `--internal` Docker network (default `true`).
   * Set to `false` when targeting a remote/DinD daemon where `--internal` blocks routing
   * back to the Control Plane's EgressProxy.
   */
  useInternalNetwork?: boolean;
}

interface ActiveDockerSandbox {
  containerId: string;
  networkName?: string;
  attachedControlPlaneContainer?: string;
  proxy?: EgressProxy;
}

const CONTROL_PLANE_PROXY_ALIAS = "specfoundry-proxy";

function resolveContainerPath(workspaceDir: string, filePath: string): string {
  if (filePath.startsWith("/")) return posix.normalize(filePath);
  return posix.normalize(posix.join(workspaceDir, filePath));
}

export function buildRunnerDockerfile(runner: ResolvedRunner): string {
  if (!runner.linux?.dockerImage) {
    throw new Error(`Runner '${runner.name}' is missing platform.linux.dockerImage.`);
  }
  const lines = [`FROM ${runner.linux.dockerImage}`, "WORKDIR /workspace"];
  for (const cmd of runner.setupCommands) {
    lines.push(`RUN ${cmd}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Local Docker Engine SandboxProvider implementing:
 * - Derived runner image layer caching keyed by runnerHash (`specfoundry-runner:<hash>`)
 * - Internal Docker network + host CONNECT EgressProxy for strict `networkPolicy`
 * - Tar-stream file transfer (`putFiles`/`getFiles`) with zero host bind mounts
 * - Streaming `docker exec`
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly id = "docker";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux"],
    networkPolicyEnforcement: "strict",
    supportsLiveExec: true,
  };

  private readonly docker: string;
  private readonly imagePrefix: string;
  private readonly workspaceDir: string;
  private readonly executor: ProcessExecutor;
  private readonly proxyListenHost: string;
  private readonly containerProxyHost: string;
  private readonly controlPlaneContainerOption?: string;
  private readonly useInternalNetwork: boolean;
  private resolvedControlPlaneContainer?: string | null;
  private readonly active = new Map<string, ActiveDockerSandbox>();

  constructor(options: DockerSandboxOptions = {}) {
    this.docker = options.dockerBinary ?? "docker";
    this.imagePrefix = options.imagePrefix ?? "specfoundry-runner";
    this.workspaceDir = options.workspaceDir ?? "/workspace";
    this.executor = options.executor ?? new BunProcessExecutor();
    this.proxyListenHost = options.proxyListenHost ?? "0.0.0.0";
    this.containerProxyHost = options.containerProxyHost ?? "host.docker.internal";
    this.controlPlaneContainerOption = options.controlPlaneContainer;
    this.useInternalNetwork = options.useInternalNetwork ?? true;
  }

  private async resolveControlPlaneContainer(): Promise<string | null> {
    if (this.resolvedControlPlaneContainer !== undefined) {
      return this.resolvedControlPlaneContainer;
    }

    const opt = this.controlPlaneContainerOption?.trim();
    if (!opt) {
      this.resolvedControlPlaneContainer = null;
      return null;
    }

    if (opt !== "auto") {
      this.resolvedControlPlaneContainer = opt;
      return opt;
    }

    const hostname = process.env.HOSTNAME?.trim();
    if (!hostname || !existsSync("/.dockerenv")) {
      this.resolvedControlPlaneContainer = null;
      return null;
    }

    const inspect = await this.executor.run([this.docker, "container", "inspect", hostname]);
    this.resolvedControlPlaneContainer = inspect.exitCode === 0 ? hostname : null;
    return this.resolvedControlPlaneContainer;
  }

  /**
   * Verifies whether the derived runner image (`<imagePrefix>:<runnerHash>`) is cached locally,
   * building it once via `docker build` when missing or when `setupCommands` change the hash.
   */
  async ensureRunnerImageCached(
    runner: ResolvedRunner,
  ): Promise<{ targetRef: string; cacheHit: boolean }> {
    if (runner.os !== "linux") {
      throw new Error(
        `DockerSandboxProvider only supports Linux runners, got '${runner.os}' for runner '${runner.name}'.`,
      );
    }
    if (!runner.linux?.dockerImage) {
      throw new Error(`Linux runner '${runner.name}' is missing platform.linux.dockerImage.`);
    }

    // If no setupCommands, use the base image directly; otherwise cache a derived layer by runnerHash.
    if (runner.setupCommands.length === 0) {
      return {
        targetRef: runner.linux.dockerImage,
        cacheHit: true,
      };
    }

    const derivedTag = `${this.imagePrefix}:${runner.runnerHash}`;
    const inspect = await this.executor.run([this.docker, "image", "inspect", derivedTag]);
    if (inspect.exitCode === 0) {
      return {
        targetRef: derivedTag,
        cacheHit: true,
      };
    }

    const dockerfile = buildRunnerDockerfile(runner);
    const buildDir = mkdtempSync(join(tmpdir(), "specfoundry-build-"));
    try {
      writeFileSync(join(buildDir, "Dockerfile"), dockerfile, "utf8");
      const build = await this.executor.run([
        this.docker,
        "build",
        "-t",
        derivedTag,
        "-f",
        join(buildDir, "Dockerfile"),
        buildDir,
      ]);
      if (build.exitCode !== 0) {
        throw new Error(
          `Failed to build derived runner image '${derivedTag}': ${build.stderr.trim()}`,
        );
      }
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }

    return {
      targetRef: derivedTag,
      cacheHit: false,
    };
  }

  async resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget> {
    const { targetRef } = await this.ensureRunnerImageCached(runner);
    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef,
      metadata: { instanceShape: runner.instanceShape },
    };
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const args: string[] = [
      this.docker,
      "run",
      "-d",
      "--init",
      "-w",
      this.workspaceDir,
      "--label",
      "specfoundry.managed=true",
      ...(req.taskId ? ["--label", `specfoundry.task=${req.taskId}`] : []),
      "--label",
      `specfoundry.run=${req.runId}`,
    ];

    const shape = req.target.metadata?.instanceShape as
      | { vcpus?: number; memoryGb?: number }
      | undefined;
    if (shape?.vcpus) args.push("--cpus", String(shape.vcpus));
    if (shape?.memoryGb) args.push("--memory", `${shape.memoryGb}g`);

    let proxy: EgressProxy | undefined;
    let networkName: string | undefined;
    let attachedControlPlaneContainer: string | undefined;
    const containerEnv: Record<string, string> = { ...req.env };

    if (req.networkPolicy !== undefined && req.networkPolicy !== null) {
      proxy = new EgressProxy(req.networkPolicy, { listenHost: this.proxyListenHost });
      await proxy.start();

      const controlPlaneContainer = await this.resolveControlPlaneContainer();
      let proxyHost = this.containerProxyHost;

      if (this.useInternalNetwork) {
        networkName = `specfoundry-net-${req.runId}-${Date.now()}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
        const netRes = await this.executor.run([
          this.docker,
          "network",
          "create",
          "--internal",
          "--label",
          "specfoundry.managed=true",
          networkName,
        ]);
        if (netRes.exitCode !== 0) {
          await proxy.stop();
          throw new Error(`Failed to create internal Docker network: ${netRes.stderr.trim()}`);
        }
        args.push("--network", networkName);

        if (controlPlaneContainer) {
          const connectRes = await this.executor.run([
            this.docker,
            "network",
            "connect",
            "--alias",
            CONTROL_PLANE_PROXY_ALIAS,
            networkName,
            controlPlaneContainer,
          ]);
          if (connectRes.exitCode !== 0) {
            await this.executor.run([this.docker, "network", "rm", networkName]);
            await proxy.stop();
            throw new Error(
              `Failed to attach Control Plane container '${controlPlaneContainer}' to internal network: ${connectRes.stderr.trim()}`,
            );
          }
          attachedControlPlaneContainer = controlPlaneContainer;
          proxyHost = CONTROL_PLANE_PROXY_ALIAS;
        } else {
          args.push("--add-host", `${this.containerProxyHost}:host-gateway`);
        }
      } else if (!controlPlaneContainer && this.containerProxyHost === "host.docker.internal") {
        args.push("--add-host", `${this.containerProxyHost}:host-gateway`);
      }

      const proxyUrl = `http://${proxyHost}:${proxy.port}`;
      containerEnv.HTTP_PROXY = proxyUrl;
      containerEnv.HTTPS_PROXY = proxyUrl;
      containerEnv.http_proxy = proxyUrl;
      containerEnv.https_proxy = proxyUrl;
    } else if (this.containerProxyHost === "host.docker.internal") {
      args.push("--add-host", `${this.containerProxyHost}:host-gateway`);
    }

    for (const [k, v] of Object.entries(containerEnv)) {
      args.push("-e", `${k}=${v}`);
    }

    args.push(req.target.targetRef, "sleep", "infinity");

    const res = await this.executor.run(args);
    if (res.exitCode !== 0) {
      if (attachedControlPlaneContainer && networkName) {
        await this.executor.run([
          this.docker,
          "network",
          "disconnect",
          "-f",
          networkName,
          attachedControlPlaneContainer,
        ]);
      }
      if (proxy) await proxy.stop();
      if (networkName) await this.executor.run([this.docker, "network", "rm", networkName]);
      throw new Error(`Failed to start Docker sandbox container: ${res.stderr.trim()}`);
    }

    const containerId = res.stdout.trim();
    this.active.set(containerId, {
      containerId,
      networkName,
      attachedControlPlaneContainer,
      proxy,
    });

    return {
      sandboxId: containerId,
      providerId: this.id,
      taskId: req.taskId,
      runId: req.runId,
      workspaceDir: this.workspaceDir,
      ...(proxy ? { metadata: { proxyPort: proxy.port, networkName } } : {}),
    };
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    const entries = Object.entries(files);
    if (entries.length === 0) return;

    const stageDir = mkdtempSync(join(tmpdir(), "specfoundry-put-"));
    try {
      for (const [destPath, content] of entries) {
        const resolvedPath = resolveContainerPath(handle.workspaceDir, destPath);
        const cleanRel = resolvedPath.replace(/^\/+/, "");
        const absLocal = join(stageDir, cleanRel);
        mkdirSync(dirname(absLocal), { recursive: true });
        writeFileSync(absLocal, content);
      }

      const tarFile = join(stageDir, "..", `put-${Date.now()}.tar`);
      const tarProc = await this.executor.run(["tar", "-cf", tarFile, "-C", stageDir, "."]);
      if (tarProc.exitCode !== 0) {
        throw new Error(`Failed to build tar archive for putFiles: ${tarProc.stderr.trim()}`);
      }

      try {
        const tarBytes = new Uint8Array(readFileSync(tarFile));
        const cpRes = await this.executor.run(
          [this.docker, "cp", "-", `${handle.sandboxId}:/`],
          { stdin: tarBytes },
        );
        if (cpRes.exitCode !== 0) {
          throw new Error(`docker cp putFiles failed: ${cpRes.stderr.trim()}`);
        }
      } finally {
        rmSync(tarFile, { force: true });
      }
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    const out: Record<string, Uint8Array> = {};
    const extractRoot = mkdtempSync(join(tmpdir(), "specfoundry-get-"));
    try {
      for (const filePath of paths) {
        const resolvedPath = resolveContainerPath(handle.workspaceDir, filePath);
        const destFile = join(extractRoot, "item");
        const res = await this.executor.run([
          this.docker,
          "cp",
          `${handle.sandboxId}:${resolvedPath}`,
          destFile,
        ]);
        if (res.exitCode === 0 && existsSync(destFile)) {
          if (statSync(destFile).isFile()) {
            out[filePath] = new Uint8Array(readFileSync(destFile));
          }
          rmSync(destFile, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(extractRoot, { recursive: true, force: true });
    }
    return out;
  }

  execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    const args: string[] = [this.docker, "exec"];
    if (req.cwd) args.push("-w", req.cwd);
    if (req.env) {
      for (const [k, v] of Object.entries(req.env)) {
        args.push("-e", `${k}=${v}`);
      }
    }
    args.push(handle.sandboxId, ...req.cmd);
    return this.executor.stream(args, { signal: req.signal });
  }

  async release(handle: SandboxHandle): Promise<void> {
    const state = this.active.get(handle.sandboxId);
    if (!state) return;
    this.active.delete(handle.sandboxId);

    await this.executor.run([this.docker, "rm", "-f", state.containerId]);
    if (state.attachedControlPlaneContainer && state.networkName) {
      await this.executor.run([
        this.docker,
        "network",
        "disconnect",
        "-f",
        state.networkName,
        state.attachedControlPlaneContainer,
      ]);
    }
    if (state.networkName) {
      await this.executor.run([this.docker, "network", "rm", state.networkName]);
    }
    if (state.proxy) {
      await state.proxy.stop();
    }
  }
}
