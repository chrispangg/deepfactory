import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  assertSandboxProviderConformance,
  type ExecStreamChunk,
} from "@deepagentsdk/factory-protocol";
import { computeRunnerHash, type ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  DockerSandboxProvider,
  EgressProxy,
  isHostAllowed,
  LocalSandboxProvider,
  RepoMirrorCache,
  type CommandResult,
  type ProcessExecutor,
} from "../src/index.ts";

const AS_CLIENT = (proxy: EgressProxy) => ({
  "proxy-authorization": `Basic ${btoa(decodeURIComponent(new URL(proxy.getUrl()).username + ":" + new URL(proxy.getUrl()).password))}`,
});

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_RUNNER: ResolvedRunner = {
  name: "linux-standard",
  os: "linux",
  arch: "x86_64",
  linux: { dockerImage: "node:22-bookworm" },
  instanceShape: { vcpus: 4, memoryGb: 8 },
  capabilities: { computerUse: false },
  setupCommands: ["export PAGER=cat", "corepack enable"],
  runnerHash: "2e37c7d1cf768a85",
};

describe("EgressProxy & networkPolicy", () => {
  test("evaluates SPEC.md §5.1 networkPolicy semantics accurately", () => {
    expect(isHostAllowed("example.com", null)).toBe(true);
    expect(isHostAllowed("example.com", undefined)).toBe(true);
    // Empty object {} denies all non-platform egress
    expect(isHostAllowed("example.com", {})).toBe(false);
    expect(isHostAllowed("127.0.0.1", {})).toBe(false);

    // allowedHosts & deniedHosts (deny always wins)
    const policy = {
      allowedHosts: ["api.anthropic.com", "github.com"],
      deniedHosts: ["github.com"],
    };
    expect(isHostAllowed("API.ANTHROPIC.COM", policy)).toBe(true);
    expect(isHostAllowed("github.com", policy)).toBe(false);
    expect(isHostAllowed("evil.example", policy)).toBe(false);
  });

  test("blocks HTTP and HTTPS CONNECT requests when networkPolicy is {} and permits serverUrls", async () => {
    // Spin up a local echo upstream HTTP server
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("upstream-ok");
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const denyAllProxy = new EgressProxy({});
    const allowLocalProxy = new EgressProxy({}, { serverUrls: [`http://127.0.0.1:${upstreamPort}/ping`] });
    await denyAllProxy.start();
    await allowLocalProxy.start();

    try {
      // 1. HTTP GET through deny-all proxy -> 403
      const blockedStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: denyAllProxy.port,
            headers: AS_CLIENT(denyAllProxy),
            method: "GET",
            path: `http://127.0.0.1:${upstreamPort}/ping`,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(blockedStatus).toBe(403);
      expect(denyAllProxy.auditLog.some((e) => e.host === "127.0.0.1" && !e.allowed)).toBe(true);

      // 2. HTTPS CONNECT through deny-all proxy -> 403
      const connectBlocked = await new Promise<string>((resolve, reject) => {
        const sock = netConnect(denyAllProxy.port, "127.0.0.1", () => {
          const auth = AS_CLIENT(denyAllProxy)["proxy-authorization"];
          sock.write(
            `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\nProxy-Authorization: ${auth}\r\n\r\n`,
          );
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString();
        });
        sock.on("end", () => resolve(data));
        sock.on("error", reject);
      });
      expect(connectBlocked).toContain("403 Forbidden");

      // 3. HTTP GET through allowLocalProxy -> 200 upstream-ok
      const allowedBody = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: allowLocalProxy.port,
            headers: AS_CLIENT(allowLocalProxy),
            method: "GET",
            path: `http://127.0.0.1:${upstreamPort}/ping`,
          },
          (res) => {
            let body = "";
            res.on("data", (c) => {
              body += c.toString();
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(allowedBody).toEqual({ status: 200, body: "upstream-ok" });
    } finally {
      await denyAllProxy.stop();
      await allowLocalProxy.stop();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

describe("RepoMirrorCache", () => {
  test("creates bare mirror and accelerates workspace clone with --reference", () => {
    const root = makeTempDir("deepfactory-git-cache-");
    const originRepo = join(root, "origin-repo");
    const cacheDir = join(root, "cache");
    const workspace = join(root, "workspace-checkout");

    mkdirSync(originRepo, { recursive: true });
    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: originRepo });
    Bun.spawnSync(["git", "config", "user.email", "test@deepfactory.dev"], { cwd: originRepo });
    Bun.spawnSync(["git", "config", "user.name", "DeepFactory Test"], { cwd: originRepo });
    writeFileSync(join(originRepo, "hello.txt"), "hello-mirror\n");
    Bun.spawnSync(["git", "add", "hello.txt"], { cwd: originRepo });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: originRepo });

    const cache = new RepoMirrorCache(cacheDir);
    const key = { codeForge: "github", owner: "acme", name: "origin-repo" };
    cache.cloneIntoWorkspace(originRepo, key, workspace);

    expect(existsSync(join(cache.mirrorPath(key), "HEAD"))).toBe(true);
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hello-mirror\n");

    // Second call refreshes existing mirror without error
    const workspace2 = join(root, "workspace-checkout-2");
    cache.cloneIntoWorkspace(originRepo, key, workspace2);
    expect(readFileSync(join(workspace2, "hello.txt"), "utf8")).toBe("hello-mirror\n");
  });
});

describe("LocalSandboxProvider", () => {
  test("keeps files with absolute paths out of the workspace, and removes both on release", async () => {
    const provider = new LocalSandboxProvider({ baseTempDir: makeTempDir("specfoundry-local-root-") });
    const handle = await provider.allocate({
      runId: "run-1",
      target: await provider.resolveRunner(SAMPLE_RUNNER),
      env: {},
    });
    const rootDir = handle.rootDir!;
    await provider.putFiles(handle, {
      "notes.txt": "relative",
      "/run/factory/claude/mcp.json": "sandbox path",
      [`${rootDir}/run/factory/codex/config.toml`]: "real path",
    });

    expect(readdirSync(handle.workspaceDir)).toEqual(["notes.txt"]);
    expect(readFileSync(join(rootDir, "run/factory/claude/mcp.json"), "utf8")).toBe("sandbox path");
    expect(readFileSync(join(rootDir, "run/factory/codex/config.toml"), "utf8")).toBe("real path");
    const read = await provider.getFiles(handle, ["/run/factory/claude/mcp.json"]);
    expect(new TextDecoder().decode(read["/run/factory/claude/mcp.json"])).toBe("sandbox path");

    await provider.release(handle);
    expect(existsSync(handle.workspaceDir)).toBe(false);
    expect(existsSync(rootDir)).toBe(false);
  });

  test("passes SandboxProvider conformance suite", async () => {
    const provider = new LocalSandboxProvider();
    await assertSandboxProviderConformance(provider, SAMPLE_RUNNER);
  });

  test("injects live EgressProxy for networkPolicy: {} and blocks outbound HTTP", async () => {
    const provider = new LocalSandboxProvider();
    const target = await provider.resolveRunner(SAMPLE_RUNNER);
    const handle = await provider.allocate({
      blueprintRunId: "t-egress",
      runId: "r-egress",
      target,
      env: {},
      networkPolicy: {},
    });

    try {
      let out = "";
      for await (const chunk of provider.execStream(handle, {
        cmd: [
          "sh",
          "-c",
          'curl -s -o /dev/null -w "%{http_code}" --proxy "$HTTP_PROXY" http://example.com/ || true',
        ],
      })) {
        if (chunk.stream === "stdout") out += chunk.data;
      }
      expect(out.trim()).toBe("403");
      expect(provider.getProxyAuditLog(handle.sandboxId).some((e) => !e.allowed)).toBe(true);
    } finally {
      await provider.release(handle);
    }
  });
});

/** Answers `docker cp <container>:<path> -` from a folder that stands in for the container. */
function copyOut(root: string, path: string): CommandResult {
  const target = join(root, path);
  const tar = Bun.spawnSync(["tar", "-cf", "-", "-C", dirname(target), basename(target)]);
  return {
    exitCode: tar.exitCode ?? 1,
    stdout: "",
    stderr: tar.stderr.toString(),
    stdoutBytes: new Uint8Array(tar.stdout),
  };
}

describe("DockerSandboxProvider", () => {
  test("passes SandboxProvider conformance suite, caches derived image, and enforces internal network", async () => {
    const calls: string[][] = [];
    const builtImages = new Set<string>();
    const containerFs = new Map<string, string>(); // containerId -> backing temp dir

    const fakeExecutor: ProcessExecutor = {
      async run(cmd, opts): Promise<CommandResult> {
        calls.push(cmd);
        if (cmd[1] === "image" && cmd[2] === "inspect") {
          return { exitCode: builtImages.has(cmd[3]!) ? 0 : 1, stdout: "", stderr: "not found" };
        }
        if (cmd[1] === "build") {
          const tagIdx = cmd.indexOf("-t");
          if (tagIdx > -1) builtImages.add(cmd[tagIdx + 1]!);
          return { exitCode: 0, stdout: "built\n", stderr: "" };
        }
        if (cmd[1] === "network") {
          return { exitCode: 0, stdout: "net-ok\n", stderr: "" };
        }
        if (cmd[1] === "run") {
          const cid = `fake-cid-${containerFs.size + 1}`;
          containerFs.set(cid, makeTempDir("deepfactory-fake-docker-"));
          return { exitCode: 0, stdout: `${cid}\n`, stderr: "" };
        }
        if (cmd[1] === "cp") {
          // putFiles: docker cp - <cid>:/
          if (cmd[2] === "-" && opts?.stdin) {
            const cid = cmd[3]!.split(":")[0]!;
            const root = containerFs.get(cid)!;
            const tarPath = join(makeTempDir("deepfactory-untar-"), "in.tar");
            writeFileSync(tarPath, opts.stdin);
            Bun.spawnSync(["tar", "-xf", tarPath, "-C", root]);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          // getFiles: docker cp <cid>:<path> -
          const [cid, path] = cmd[2]!.split(":");
          return copyOut(containerFs.get(cid!)!, path!);
        }
        if (cmd[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },

      async *stream(cmd): AsyncIterable<ExecStreamChunk> {
        calls.push(cmd);
        // docker exec <cid> <cmd...>
        const cidIdx = cmd.findIndex((c) => c.startsWith("fake-cid-"));
        const innerCmd = cmd.slice(cidIdx + 1);
        const proc = Bun.spawnSync(innerCmd, { stdout: "pipe", stderr: "pipe" });
        yield { stream: "stdout", data: new TextDecoder().decode(proc.stdout) };
        yield { stream: "exit", code: proc.exitCode ?? 1 };
      },
    };

    const provider = new DockerSandboxProvider({ executor: fakeExecutor });
    await assertSandboxProviderConformance(provider, SAMPLE_RUNNER);

    // Calling resolveRunner a second time hits the image cache (no second `docker build`)
    await provider.resolveRunner(SAMPLE_RUNNER);
    const buildCalls = calls.filter((c) => c[0] === "docker" && c[1] === "build");
    expect(buildCalls.length).toBe(1);
    expect(buildCalls[0]).toContain(`deepfactory-runner:${SAMPLE_RUNNER.runnerHash}`);

    // Allocating with networkPolicy creates an --internal network and wires HTTP_PROXY
    const target = await provider.resolveRunner(SAMPLE_RUNNER);
    const handle = await provider.allocate({
      blueprintRunId: "t-net",
      runId: "r-net",
      target,
      env: { MY_VAR: "1" },
      networkPolicy: {},
    });
    await provider.release(handle);

    const netCreate = calls.find((c) => c[0] === "docker" && c[1] === "network" && c[2] === "create");
    expect(netCreate).toBeDefined();
    expect(netCreate).toContain("--internal");

    const runCall = calls.filter((c) => c[0] === "docker" && c[1] === "run").at(-1)!;
    expect(runCall).toContain("--cpus");
    expect(runCall).toContain("4");
    expect(runCall).toContain("--memory");
    expect(runCall).toContain("8g");
    expect(runCall.join(" ")).toMatch(/ HTTP_PROXY=http:\/\/run:[\w-]{32}@deepfactory-proxy:8080 /);
  });

  test("fails closed on non-Linux runners", async () => {
    const provider = new DockerSandboxProvider();
    await expect(
      provider.resolveRunner({ ...SAMPLE_RUNNER, os: "macos", linux: undefined }),
    ).rejects.toThrow("only supports Linux runners");
  });

  test("puts only a forwarder on the sandbox's network when the server is a container, and handles relative workspace file paths (Docker Compose / Dokploy)", async () => {
    const calls: string[][] = [];
    const containerFs = new Map<string, string>();

    const fakeExecutor: ProcessExecutor = {
      async run(cmd, opts): Promise<CommandResult> {
        calls.push(cmd);
        if (cmd[1] === "image" && cmd[2] === "inspect") {
          return { exitCode: 0, stdout: "cached", stderr: "" };
        }
        if (cmd[1] === "container" && cmd[2] === "inspect") {
          const Networks = { specfoundry_default: { IPAddress: "172.20.0.3" } };
          const info = [{ Image: "sha256:server", NetworkSettings: { Networks } }];
          return { exitCode: 0, stdout: JSON.stringify(info), stderr: "" };
        }
        if (cmd[1] === "run") {
          const cid = `sibling-cid-${containerFs.size + 1}`;
          containerFs.set(cid, makeTempDir("deepfactory-sibling-docker-"));
          return { exitCode: 0, stdout: `${cid}\n`, stderr: "" };
        }
        if (cmd[1] === "cp") {
          if (cmd[2] === "-" && opts?.stdin) {
            const cid = cmd[3]!.split(":")[0]!;
            const root = containerFs.get(cid)!;
            const tarPath = join(makeTempDir("deepfactory-untar-sibling-"), "in.tar");
            writeFileSync(tarPath, opts.stdin);
            Bun.spawnSync(["tar", "-xf", tarPath, "-C", root]);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          const [cid, path] = cmd[2]!.split(":");
          return copyOut(containerFs.get(cid!)!, path!);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async *stream(): AsyncIterable<ExecStreamChunk> {
        yield { stream: "exit", code: 0 };
      },
    };

    const provider = new DockerSandboxProvider({
      executor: fakeExecutor,
      controlPlaneContainer: "deepfactory-cp-container",
    });

    const target = await provider.resolveRunner(SAMPLE_RUNNER);
    const handle = await provider.allocate({
      blueprintRunId: "t-compose",
      runId: "r-compose",
      target,
      env: {},
      networkPolicy: { allowedHosts: ["api.anthropic.com"] },
    });

    // Relative path resolves under /workspace inside container
    await provider.putFiles(handle, { ".specfoundry-mock/session.json": '{"ok":true}' });
    const extracted = await provider.getFiles(handle, [".specfoundry-mock/session.json"]);
    expect(new TextDecoder().decode(extracted[".specfoundry-mock/session.json"])).toBe('{"ok":true}');

    const rootDir = containerFs.get(handle.sandboxId)!;
    expect(existsSync(join(rootDir, "workspace/.specfoundry-mock/session.json"))).toBe(true);

    await provider.release(handle);

    const [forwarder, sandbox] = calls.filter((c) => c[1] === "run");
    expect(forwarder).toContain("specfoundry_default");
    expect(forwarder).toContain("TARGET_HOST=172.20.0.3");
    expect(forwarder).toContain("sha256:server");
    expect(sandbox!.join(" ")).toMatch(/ HTTP_PROXY=http:\/\/run:[\w-]{32}@deepfactory-proxy:8080 /);

    const network = sandbox![sandbox!.indexOf("--network") + 1]!;
    const connected = calls.filter((c) => c[1] === "network" && c[2] === "connect");
    expect(connected.map((c) => c.slice(-2))).toEqual([[network, "sibling-cid-1"]]);
    expect(calls.at(-1)).toEqual(["docker", "network", "rm", network]);
  });

  test("a Docker of its own gets the server's address, because it can't look up the server's name", async () => {
    const calls: string[][] = [];
    const executor: ProcessExecutor = {
      async run(cmd): Promise<CommandResult> {
        calls.push(cmd);
        return { exitCode: 0, stdout: cmd[1] === "run" ? "cid\n" : "", stderr: "" };
      },
      async *stream(): AsyncIterable<ExecStreamChunk> {
        yield { stream: "exit", code: 0 };
      },
    };
    const provider = new DockerSandboxProvider({ executor, containerProxyHost: "localhost" });
    const target = await provider.resolveRunner({ ...SAMPLE_RUNNER, setupCommands: [] });
    await provider.release(await provider.allocate({ runId: "run-1", target, env: {} }));

    const forwarder = calls.find((c) => c[1] === "run")!;
    expect(forwarder.find((arg) => arg.startsWith("TARGET_HOST="))).toMatch(/^TARGET_HOST=(127\.0\.0\.1|::1)$/);
  });

  test("supports a remote Docker daemon with useInternalNetwork: false", async () => {
    const calls: string[][] = [];
    const fakeExecutor: ProcessExecutor = {
      async run(cmd): Promise<CommandResult> {
        calls.push(cmd);
        if (cmd[1] === "run") return { exitCode: 0, stdout: "dind-cid-1\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async *stream(): AsyncIterable<ExecStreamChunk> {
        yield { stream: "exit", code: 0 };
      },
    };

    const provider = new DockerSandboxProvider({
      executor: fakeExecutor,
      useInternalNetwork: false,
      containerProxyHost: "control-plane",
    });

    const target = await provider.resolveRunner({ ...SAMPLE_RUNNER, setupCommands: [] });
    const handle = await provider.allocate({
      blueprintRunId: "t-dind",
      runId: "r-dind",
      target,
      env: {},
      networkPolicy: {},
    });
    await provider.release(handle);

    expect(calls.some((c) => c[1] === "network" && c[2] === "create")).toBe(false);
    const runCall = calls.find((c) => c[1] === "run")!;
    expect(runCall.join(" ")).toMatch(/ HTTP_PROXY=http:\/\/run:[\w-]{32}@control-plane:\d+ /);
  });

  test("ensureRunnerImageCached hits cache for identical runnerHash and rebuilds when setupCommands change", async () => {
    const builtTags: string[] = [];
    const builtImages = new Set<string>();

    const fakeExecutor: ProcessExecutor = {
      async run(cmd): Promise<CommandResult> {
        if (cmd[1] === "image" && cmd[2] === "inspect") {
          return {
            exitCode: builtImages.has(cmd[3]!) ? 0 : 1,
            stdout: "",
            stderr: "No such image",
          };
        }
        if (cmd[1] === "build") {
          const tagIdx = cmd.indexOf("-t");
          const tag = tagIdx > -1 ? cmd[tagIdx + 1]! : "";
          builtTags.push(tag);
          builtImages.add(tag);
          return { exitCode: 0, stdout: "built\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async *stream(): AsyncIterable<ExecStreamChunk> {
        yield { stream: "exit", code: 0 };
      },
    };

    const provider = new DockerSandboxProvider({ executor: fakeExecutor });

    const setupV1 = ["corepack enable", "apt-get update"];
    const hashV1 = computeRunnerHash({
      os: "linux",
      dockerImage: "node:22-bookworm",
      setupCommands: setupV1,
    });
    const runnerV1: ResolvedRunner = {
      ...SAMPLE_RUNNER,
      setupCommands: setupV1,
      runnerHash: hashV1,
    };

    // First call -> cache miss -> docker build
    const first = await provider.ensureRunnerImageCached(runnerV1);
    expect(first).toEqual({ targetRef: `deepfactory-runner:${hashV1}`, cacheHit: false });
    expect(builtTags).toEqual([`deepfactory-runner:${hashV1}`]);

    // Second call with identical setupCommands -> cache hit -> no rebuild
    const second = await provider.ensureRunnerImageCached(runnerV1);
    expect(second).toEqual({ targetRef: `deepfactory-runner:${hashV1}`, cacheHit: true });
    expect(builtTags).toHaveLength(1);

    // Changing setupCommands changes runnerHash -> cache miss -> rebuilds new tag
    const setupV2 = [...setupV1, "npm install -g pnpm"];
    const hashV2 = computeRunnerHash({
      os: "linux",
      dockerImage: "node:22-bookworm",
      setupCommands: setupV2,
    });
    expect(hashV2).not.toBe(hashV1);
    const runnerV2: ResolvedRunner = {
      ...SAMPLE_RUNNER,
      setupCommands: setupV2,
      runnerHash: hashV2,
    };

    const third = await provider.ensureRunnerImageCached(runnerV2);
    expect(third).toEqual({ targetRef: `deepfactory-runner:${hashV2}`, cacheHit: false });
    expect(builtTags).toEqual([
      `deepfactory-runner:${hashV1}`,
      `deepfactory-runner:${hashV2}`,
    ]);

    // Subsequent call with V2 hits cache
    const fourth = await provider.ensureRunnerImageCached(runnerV2);
    expect(fourth).toEqual({ targetRef: `deepfactory-runner:${hashV2}`, cacheHit: true });
    expect(builtTags).toHaveLength(2);
  });
});
