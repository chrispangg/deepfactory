import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type {
  ExecStreamChunk,
  ResolvedRuntimeTarget,
  SandboxAllocateRequest,
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { DEFAULT_SANDBOX_IMAGE, labelFormat, sandboxImageNames } from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import { DiskWatch } from "./disk-watch.ts";
import { EgressProxy } from "./egress-proxy.ts";
import {
  createSandboxNetwork,
  findServerRoute,
  removeSandboxNetwork,
  SANDBOX_NO_PROXY,
  SANDBOX_PROXY_URL,
  type SandboxNetwork,
  type ServerRoute,
} from "./sandbox-network.ts";
import {
  DOCKER_HOST_FORMAT,
  type DockerHost,
  fitToHost,
  GIB,
  type InstanceShape,
  parseDockerHost,
} from "./host-limits.ts";

const EXEC_ID_ENV = "DEEPFACTORY_EXEC_ID";
/** How long a container outlives its run's time limit, if its server isn't there to remove it. */
const LEFTOVER_SEC = 15 * 60;

/**
 * Stops every process that inherited the exec ID in `$1`, and waits until they're gone. Gives them
 * four seconds to save their work before killing them.
 */
const STOP_EXEC_SCRIPT = `
for signal in TERM KILL; do
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    found=$(grep -ls "${EXEC_ID_ENV}=$1" /proc/[0-9]*/environ 2>/dev/null)
    [ -n "$found" ] || exit 0
    if [ "$attempt" = 1 ]; then
      for file in $found; do
        pid=\${file#/proc/}
        kill -s "$signal" "\${pid%/environ}" 2>/dev/null
      done
    fi
    sleep 0.2
  done
done
`;

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Exact output bytes. `DockerSandboxProvider.getFiles` needs them, because `stdout` is decoded as text. */
  stdoutBytes?: Uint8Array;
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
    const [stdoutBytes, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).bytes(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode,
      get stdout() {
        return new TextDecoder().decode(stdoutBytes);
      },
      stderr,
      stdoutBytes,
    };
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
   * Gives each sandbox a Docker network that leads only to its own proxy (default `true`). With
   * `false`, sandboxes can reach the Docker host and everything it can.
   */
  useInternalNetwork?: boolean;
  /** Hosts on a private network that sandboxes may reach, if their `networkPolicy` allows them. */
  privateHosts?: string[];
  /** How often to measure what a sandbox has on disk, at most (default 3 seconds). */
  diskCheckMs?: number;
}

interface ActiveDockerSandbox {
  containerId?: string;
  network?: SandboxNetwork;
  proxy?: EgressProxy;
  user?: SandboxUser;
  disk?: DiskWatch;
  isServerFactory?: boolean;
}

/** The user an image asks for its agents to run as, through a `deepfactory.user` label. */
interface SandboxUser {
  name: string;
  /** Folders this user owns, along with everything in them. */
  folders: string[];
}

const USER_LABEL = "deepfactory.user";

/**
 * What root in a sandbox still needs to install packages, own files and switch users. Docker's other
 * defaults are left out, such as sending forged network packets and creating devices.
 */
const PRIVILEGE_ARGS = [
  "--cap-drop",
  "ALL",
  ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"].flatMap((cap) => ["--cap-add", cap]),
  "--security-opt",
  "no-new-privileges",
  // Counts threads too. Big builds and browsers stay well below it, and a runaway loop hits it
  // before the host runs out.
  "--pids-limit",
  "4096",
];
/** Where harnesses stage their config. Codex also writes here. */
const RUNTIME_DIR = "/run/factory";
const WORKSPACE_STORE_DIR = "/deepfactory/store";

export const MISSING_DEFAULT_IMAGE = [
  `The default sandbox image '${DEFAULT_SANDBOX_IMAGE}' is not on this Docker host.`,
  "Build it from your DeepFactory checkout, then start the run again.",
  "Docker Compose: `docker compose build sandbox-image`.",
  "With docker-compose.dind.yml: `docker compose -f docker-compose.yml -f docker-compose.dind.yml run --rm sandbox-image-dind`.",
  `Without Compose: \`docker build -t ${DEFAULT_SANDBOX_IMAGE} deploy/sandbox\`.`,
].join(" ");

function networkPrefix(runId: string): string {
  return `specfoundry-net-${runId}-`.replace(/[^a-zA-Z0-9_.-]/g, "-");
}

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
 * - Derived runner image layer caching keyed by runnerHash (`deepfactory-runner:<hash>`)
 * - A network of its own for each sandbox, which leads only to its `EgressProxy`
 * - Tar-stream file transfer (`putFiles`/`getFiles`) with zero host bind mounts
 * - Streaming `docker exec`
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly id = "docker";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux"],
    networkPolicyEnforcement: "strict",
    supportsLiveExec: true,
    containerIsolation: true,
  };

  private readonly docker: string;
  private readonly imagePrefix: string;
  private readonly workspaceDir: string;
  private readonly executor: ProcessExecutor;
  private readonly proxyListenHost?: string;
  private readonly containerProxyHost: string;
  private readonly controlPlaneContainerOption?: string;
  private readonly useInternalNetwork: boolean;
  private readonly privateHosts: string[];
  private readonly diskCheckMs: number;
  /** Set once Docker has refused to hold a container to a size. */
  private cantCapDisk = false;
  private readonly cli: { docker: string; executor: ProcessExecutor };
  private resolvedControlPlaneContainer?: string | null;
  private serverRoute?: Promise<ServerRoute>;
  private readonly active = new Map<string, ActiveDockerSandbox>();

  constructor(options: DockerSandboxOptions = {}) {
    this.docker = options.dockerBinary ?? "docker";
    this.imagePrefix = options.imagePrefix ?? "deepfactory-runner";
    this.workspaceDir = options.workspaceDir ?? "/workspace";
    this.executor = options.executor ?? new BunProcessExecutor();
    this.proxyListenHost = options.proxyListenHost;
    this.containerProxyHost = options.containerProxyHost ?? "host.docker.internal";
    this.controlPlaneContainerOption = options.controlPlaneContainer;
    this.useInternalNetwork = options.useInternalNetwork ?? true;
    this.privateHosts = options.privateHosts ?? [];
    this.diskCheckMs = options.diskCheckMs ?? 3_000;
    this.cli = { docker: this.docker, executor: this.executor };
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
        targetRef: await this.findBaseImage(runner.linux.dockerImage),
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

    const dockerImage = await this.findBaseImage(runner.linux.dockerImage);
    const dockerfile = buildRunnerDockerfile({ ...runner, linux: { ...runner.linux, dockerImage } });
    const buildDir = mkdtempSync(join(tmpdir(), "deepfactory-build-"));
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

  /**
   * The default image may have been built under the app's other name. If it wasn't built at all, Docker
   * would try to pull this local-only image and report "access denied".
   */
  private async findBaseImage(image: string): Promise<string> {
    const names = sandboxImageNames(image);
    if (!names.includes(DEFAULT_SANDBOX_IMAGE)) return image;
    for (const name of names) {
      const inspect = await this.executor.run([this.docker, "image", "inspect", name]);
      if (inspect.exitCode === 0 || !/no such image/i.test(inspect.stderr)) return name;
    }
    throw new Error(MISSING_DEFAULT_IMAGE);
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

  /** Asks the daemon that runs the sandboxes, which can be on another machine or have fewer CPUs than this one. */
  private async readDockerHost(): Promise<DockerHost | undefined> {
    const info = await this.executor.run([
      this.docker,
      "info",
      "--format",
      DOCKER_HOST_FORMAT,
    ]);
    return info.exitCode === 0 ? parseDockerHost(info.stdout) : undefined;
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const labels = [
      "--label",
      "specfoundry.managed=true",
      ...(req.blueprintRunId ? ["--label", `specfoundry.task=${req.blueprintRunId}`] : []),
      "--label",
      `specfoundry.run=${req.runId}`,
    ];
    const args: string[] = [
      this.docker,
      "run",
      "-d",
      "--init",
      "-w",
      this.workspaceDir,
      ...PRIVILEGE_ARGS,
      ...labels,
    ];

    const { limits, isServerFactory } = req;
    const shape = req.target.metadata?.instanceShape as InstanceShape | undefined;
    const host = shape || limits ? await this.readDockerHost() : undefined;
    const { runnerName } = req.target;
    const size = fitToHost({ runnerName, shape, limits, isServerFactory }, host);
    args.push(...size.args);
    // An agent can write to the container's log, which doesn't count towards its size.
    args.push("--log-driver", "none");
    if (limits) args.push("--ulimit", `fsize=${Math.floor(limits.diskGb * GIB)}`);

    const state: ActiveDockerSandbox = { isServerFactory };
    const containerEnv: Record<string, string> = { ...req.env };
    let proxyUrl: string | undefined;
    try {
      const isIsolated = this.useInternalNetwork;
      const usesProxy = isIsolated || (req.networkPolicy !== undefined && req.networkPolicy !== null);
      if (usesProxy || req.serverUrls?.length) {
        const route = isIsolated ? await this.getServerRoute() : undefined;
        const proxy = new EgressProxy(req.networkPolicy, {
          listenHost: this.proxyListenHost ?? route?.listenHost ?? "0.0.0.0",
          serverUrls: req.serverUrls,
          privateHosts: this.privateHosts,
          trustsAllowedHosts: isServerFactory,
        });
        await proxy.start();
        state.proxy = proxy;
        proxyUrl = `http://${this.containerProxyHost}:${proxy.port}`;

        if (route) {
          state.network = await createSandboxNetwork(this.cli, {
            name: `${networkPrefix(req.runId)}${Date.now()}`,
            labels,
            route,
            proxyPort: proxy.port,
          });
          args.push("--network", state.network.name);
          proxyUrl = SANDBOX_PROXY_URL;
          containerEnv.NO_PROXY = SANDBOX_NO_PROXY;
          containerEnv.no_proxy = SANDBOX_NO_PROXY;
        }
        if (usesProxy) {
          for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
            containerEnv[name] = proxy.getUrl(proxyUrl);
          }
        }
      }
      if (!isIsolated && this.containerProxyHost === "host.docker.internal") {
        args.push("--add-host", `${this.containerProxyHost}:host-gateway`);
      }

      for (const [k, v] of Object.entries(containerEnv)) {
        args.push("-e", `${k}=${v}`);
      }
      const lifetime = limits ? String(Math.ceil(limits.hours * 3600) + LEFTOVER_SEC) : "infinity";
      const command = [req.target.targetRef, "sleep", lifetime];
      // Room to save the work, once the run has gone past its limit.
      const diskCap =
        limits && host?.mayCapDisk && !this.cantCapDisk
          ? ["--storage-opt", `size=${Math.ceil(limits.diskGb + 1)}g`]
          : [];

      let res = await this.executor.run([...args, ...diskCap, ...command]);
      if (res.exitCode !== 0 && diskCap.length > 0 && /storage-opt|quota/i.test(res.stderr)) {
        this.cantCapDisk = true;
        res = await this.executor.run([...args, ...command]);
      }
      if (res.exitCode !== 0) {
        throw new Error(`Failed to start Docker sandbox container: ${res.stderr.trim()}`);
      }
      state.containerId = res.stdout.trim();
      state.user = await this.prepareSandboxUser(state.containerId);
      if (limits) this.watchDisk(state, state.containerId, limits.diskGb, req.onDiskLimit);
    } catch (err) {
      await this.tearDown(state);
      throw err;
    }

    this.active.set(state.containerId, state);
    return {
      sandboxId: state.containerId,
      providerId: this.id,
      blueprintRunId: req.blueprintRunId,
      runId: req.runId,
      workspaceDir: this.workspaceDir,
      ...(size.warning ? { warnings: [size.warning] } : {}),
      ...(state.proxy && proxyUrl && req.serverUrls
        ? { serverUrls: state.proxy.getServerUrls(proxyUrl) }
        : {}),
      ...(state.proxy
        ? { metadata: { proxyPort: state.proxy.port, networkName: state.network?.name } }
        : {}),
    };
  }

  private getServerRoute(): Promise<ServerRoute> {
    this.serverRoute ??= this.resolveControlPlaneContainer()
      .then((container) =>
        findServerRoute(this.cli, {
          container,
          proxyHost: this.containerProxyHost,
          findDefaultImage: () => this.findBaseImage(DEFAULT_SANDBOX_IMAGE),
        }),
      )
      .catch((err) => {
        this.serverRoute = undefined;
        throw err;
      });
    return this.serverRoute;
  }

  private watchDisk(
    state: ActiveDockerSandbox,
    containerId: string,
    limitGb: number,
    onLimit?: (message: string) => void,
  ): void {
    const rank = ({ isServerFactory, disk }: ActiveDockerSandbox) =>
      (isServerFactory ? 0 : Number.MAX_SAFE_INTEGER) + (disk?.usedBytes ?? 0);
    state.disk = new DiskWatch({
      ...this.cli,
      containerId,
      forwarderId: state.network?.forwarderId,
      limitGb,
      checkMs: this.diskCheckMs,
      // A factory from a repo goes first: its author could be hiding files from the measurement.
      isFirstToStop: () => [...this.active.values()].every((other) => rank(state) >= rank(other)),
      onLimit: onLimit ?? (() => {}),
      remove: () => void this.executor.run([this.docker, "rm", "-f", "-v", containerId]),
    });
    state.disk.start();
  }

  private async tearDown({ containerId, network, proxy, disk }: ActiveDockerSandbox): Promise<void> {
    disk?.stop();
    if (containerId) await this.executor.run([this.docker, "rm", "-f", "-v", containerId]);
    if (network) await removeSandboxNetwork(this.cli, network);
    if (proxy) await proxy.stop();
  }

  /** Gives the image's `deepfactory.user`, if it names one, the folders an agent writes to. */
  private async prepareSandboxUser(containerId: string): Promise<SandboxUser | undefined> {
    const label = await this.executor.run([
      this.docker,
      "inspect",
      "--format",
      labelFormat(USER_LABEL),
      containerId,
    ]);
    const name = label.exitCode === 0 ? label.stdout.trim() : "";
    if (!name) return undefined;

    const prepared = await this.executor.run([
      this.docker,
      "exec",
      "-u",
      "0",
      containerId,
      "sh",
      "-c",
      'mkdir -p "$2" "$3" "$4" && chown "$1" "$2" "$3" "$4" && eval "echo ~$1"',
      "sh",
      name,
      this.workspaceDir,
      RUNTIME_DIR,
      WORKSPACE_STORE_DIR,
    ]);
    if (prepared.exitCode !== 0) {
      throw new Error(`Failed to prepare sandbox user '${name}': ${prepared.stderr.trim()}`);
    }
    return {
      name,
      folders: [this.workspaceDir, RUNTIME_DIR, WORKSPACE_STORE_DIR, prepared.stdout.trim()],
    };
  }

  /**
   * `docker cp` leaves files, and the folders on the way to them, owned by someone else. Hands them
   * back to the sandbox user, except for folders that were never theirs, such as `/run`.
   */
  private async giveToSandboxUser(containerId: string, files: string[]): Promise<void> {
    const user = this.active.get(containerId)?.user;
    if (!user) return;

    const owned = new Set(files);
    for (const file of files) {
      const base = user.folders.find((folder) => file.startsWith(`${folder}/`));
      for (let dir = posix.dirname(file); base && dir.startsWith(base); dir = posix.dirname(dir)) {
        owned.add(dir);
      }
    }
    // Over stdin, because a big workspace has more paths than fit on a command line.
    const res = await this.executor.run(
      [this.docker, "exec", "-i", "-u", "0", containerId, "xargs", "-0", "chown", "-h", user.name],
      { stdin: [...owned].map((path) => `${path}\0`).join("") },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to give files to sandbox user '${user.name}': ${res.stderr.trim()}`);
    }
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    const entries = Object.entries(files);
    if (entries.length === 0) return;

    const archive = new Bun.Archive(
      Object.fromEntries(
        entries.map(([path, content]) => [
          resolveContainerPath(handle.workspaceDir, path).replace(/^\/+/, ""),
          content,
        ]),
      ),
    );
    const res = await this.executor.run([this.docker, "cp", "-", `${handle.sandboxId}:/`], {
      stdin: await archive.bytes(),
    });
    if (res.exitCode !== 0) {
      throw new Error(`docker cp putFiles failed: ${res.stderr.trim()}`);
    }
    await this.giveToSandboxUser(
      handle.sandboxId,
      Object.keys(files).map((path) => resolveContainerPath(handle.workspaceDir, path)),
    );
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    // Read as an archive in memory, never unpacked on this machine: the agent controls these files,
    // and a link among them could point at anything the Control Plane can read.
    const out: Record<string, Uint8Array> = {};
    for (const path of paths) {
      const containerPath = resolveContainerPath(handle.workspaceDir, path);
      const res = await this.executor.run([
        this.docker,
        "cp",
        `${handle.sandboxId}:${containerPath}`,
        "-",
      ]);
      if (res.exitCode !== 0) continue;
      if (!res.stdoutBytes) throw new Error("The ProcessExecutor didn't return stdoutBytes.");

      // `files()` leaves out links. Names start with the last part of the path that was asked for.
      const root = posix.basename(containerPath);
      for (const [name, file] of await new Bun.Archive(res.stdoutBytes).files()) {
        const key = name === root ? path : posix.join(path, name.slice(root.length + 1));
        out[key] = await file.bytes();
      }
    }
    return out;
  }

  async *execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    if (!this.active.has(handle.sandboxId)) {
      throw new Error(`Unknown Docker sandbox handle: ${handle.sandboxId}`);
    }

    const user = this.active.get(handle.sandboxId)?.user;
    const asUser = user ? ["-u", user.name] : [];
    const args: string[] = [this.docker, "exec", ...asUser];
    if (req.cwd) args.push("-w", req.cwd);
    if (req.env) {
      for (const [k, v] of Object.entries(req.env)) {
        args.push("-e", `${k}=${v}`);
      }
    }
    if (!req.signal) {
      yield* this.executor.stream([...args, handle.sandboxId, ...req.cmd]);
      return;
    }

    const execId = crypto.randomUUID();
    args.push("-e", `${EXEC_ID_ENV}=${execId}`, handle.sandboxId, ...req.cmd);
    try {
      yield* this.executor.stream(args, { signal: req.signal });
    } finally {
      // Aborting only ends the `docker exec` client. The command itself keeps running in the
      // container, where it would edit files and hold locks while the next turn runs.
      if (req.signal.aborted) {
        // Without extra privileges, not even root can read another user's /proc/<pid>/environ.
        const stop = ["sh", "-c", STOP_EXEC_SCRIPT, "sh", execId];
        await this.executor.run([this.docker, "exec", ...asUser, handle.sandboxId, ...stop]);
      }
    }
  }

  async stopProcesses(handle: SandboxHandle): Promise<void> {
    if (!this.active.has(handle.sandboxId)) return;
    // Signals from inside could miss a process that keeps starting others.
    const res = await this.executor.run([this.docker, "restart", "-t", "0", handle.sandboxId]);
    if (res.exitCode !== 0) throw new Error(`Failed to stop the sandbox: ${res.stderr.trim()}`);
  }

  async release(handle: SandboxHandle): Promise<void> {
    const state = this.active.get(handle.sandboxId);
    if (!state) return;
    this.active.delete(handle.sandboxId);

    await this.tearDown(state);
  }

  async releaseLeftover(runId: string): Promise<void> {
    const label = `label=specfoundry.run=${runId}`;
    const found = await this.executor.run([this.docker, "ps", "-aq", "--filter", label]);
    const containerIds = found.stdout.split(/\s+/).filter(Boolean);
    if (containerIds.length > 0) {
      await this.executor.run([this.docker, "rm", "-f", "-v", ...containerIds]);
    }

    const listed = await this.executor.run([
      this.docker,
      "network",
      "ls",
      "--format",
      "{{.Name}}",
      "--filter",
      `name=${networkPrefix(runId)}`,
    ]);
    for (const network of listed.stdout.split(/\s+/).filter(Boolean)) {
      // A network can't be removed while a server is attached to it, and it may not be this one.
      const filter = `network=${network}`;
      const attached = await this.executor.run([this.docker, "ps", "-aq", "--filter", filter]);
      for (const container of attached.stdout.split(/\s+/).filter(Boolean)) {
        await this.executor.run([this.docker, "network", "disconnect", "-f", network, container]);
      }
      await this.executor.run([this.docker, "network", "rm", network]);
    }
  }
}
