import { afterEach, describe, expect, test } from "bun:test";
import type { SandboxHandle, SandboxLimits } from "@specfoundry/protocol";
import type { ResolvedRunner } from "@specfoundry/spec";
import { BunProcessExecutor, type CommandResult, DockerSandboxProvider, type ProcessExecutor } from "../src/index.ts";

/** Set it to an image that has `sh`, `curl`, `git`, `npm` and `node` to run these against a real Docker daemon. */
const DOCKER_IMAGE = process.env.SPECFOUNDRY_TEST_DOCKER_IMAGE;
const LIMITS: SandboxLimits = { vcpus: 2, memoryGb: 4, diskGb: 10, hours: 2 };
const GB = 1024 ** 3;

const runner: ResolvedRunner = {
  name: "default",
  os: "linux",
  linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
  capabilities: { computerUse: false },
  setupCommands: [],
  runnerHash: "disk-limit",
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitUntil(isTrue: () => unknown, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await isTrue())) {
    if (Date.now() > end) throw new Error("Waited too long.");
    await Bun.sleep(5);
  }
}

async function start(
  provider: DockerSandboxProvider,
  { isServerFactory = false, limits = LIMITS }: { isServerFactory?: boolean; limits?: SandboxLimits } = {},
): Promise<{ handle: SandboxHandle; messages: string[] }> {
  const messages: string[] = [];
  const handle = await provider.allocate({
    runId: `disk-${crypto.randomUUID()}`,
    target: await provider.resolveRunner(runner),
    env: {},
    networkPolicy: { allowedHosts: ["registry.npmjs.org", "github.com"] },
    isServerFactory,
    limits,
    onDiskLimit: (message) => messages.push(message),
  });
  cleanups.push(() => provider.release(handle));
  return { handle, messages };
}

describe("a sandbox's disk use", () => {
  /** Answers like Docker. `disk` can change while sandboxes run. */
  class FakeDocker implements ProcessExecutor {
    readonly calls: string[][] = [];
    readonly disk = { used: {} as Record<string, number>, free: 100 * GB, freeFiles: 1_000_000 };
    volumeSize = "";
    driver = 'overlay2 [["Backing Filesystem","extfs"]]';
    refusesCap = false;
    private count = 0;

    async run(cmd: string[]): Promise<CommandResult> {
      this.calls.push(cmd);
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      if (cmd[1] === "info") return ok(`8 ${32 * GB} ${this.driver}`);
      if (cmd[1] === "run" && this.refusesCap && cmd.includes("--storage-opt")) {
        return { exitCode: 125, stdout: "", stderr: "--storage-opt is supported only for overlay over xfs with 'pquota'" };
      }
      if (cmd[1] === "run") return ok(`box-${++this.count}`);
      if (cmd[1] === "exec" && cmd.includes("stat")) {
        return ok(`${this.disk.free / 4096} 4096 ${this.disk.freeFiles} 10000000`);
      }
      if (cmd[1] === "inspect" && cmd.includes("--size")) return ok(String(this.disk.used[cmd.at(-1)!] ?? 0));
      if (cmd[1] === "inspect" && cmd.join(" ").includes(".Mounts")) return ok(this.volumeSize && "data ");
      if (cmd[1] === "system") return ok(JSON.stringify([{ Name: "data", Size: this.volumeSize }, { Name: "db", Size: "90GB" }]));
      if (cmd[1] === "container") {
        return ok(JSON.stringify([{ Image: "server", NetworkSettings: { Networks: { app: { IPAddress: "172.20.0.3" } } } }]));
      }
      return ok();
    }
    async *stream() {
      yield { stream: "exit" as const, code: 0 };
    }
    runs() {
      return this.calls.filter((cmd) => cmd[1] === "run" && cmd.includes("--ulimit"));
    }
  }

  const createProvider = (docker: FakeDocker) =>
    new DockerSandboxProvider({ executor: docker, controlPlaneContainer: "server", diskCheckMs: 5 });

  test("may not go over the limit, with the image's own volumes counted", async () => {
    for (const volumeSize of ["", "6GB"]) {
      const docker = new FakeDocker();
      docker.volumeSize = volumeSize;
      const { handle, messages } = await start(createProvider(docker));
      docker.disk.used[handle.sandboxId] = volumeSize ? 3 * GB : 9 * GB;
      await Bun.sleep(60);
      expect(messages).toEqual([]);
      docker.disk.used[handle.sandboxId] = volumeSize ? 5 * GB : 11 * GB;
      await waitUntil(() => messages.length > 0);
      expect(messages).toEqual(["This run used more than 10 GB of disk, the most a run may use on this server."]);
    }
  });

  test("removes the sandbox if it goes on writing after that", async () => {
    const docker = new FakeDocker();
    const { handle, messages } = await start(createProvider(docker));
    docker.disk.used[handle.sandboxId] = 11 * GB;
    await waitUntil(() => messages.length > 0);
    await Bun.sleep(50);
    const isRemoved = () => docker.calls.some((cmd) => cmd[1] === "rm" && cmd.at(-1) === handle.sandboxId);
    expect(isRemoved()).toBe(false);
    docker.disk.used[handle.sandboxId] = 12.5 * GB;
    await waitUntil(isRemoved);
  });

  for (const [what, fill] of [
    ["space", { free: GB }],
    ["room for more files", { freeFiles: 1000 }],
  ] as const) {
    test(`stops one run when the disk has little ${what} left: the biggest whose factory is a repo's`, async () => {
      const docker = new FakeDocker();
      const provider = createProvider(docker);
      const own = await start(provider, { isServerFactory: true });
      const small = await start(provider);
      const big = await start(provider);
      docker.disk.used[own.handle.sandboxId] = 9 * GB;
      docker.disk.used[small.handle.sandboxId] = 2 * GB;
      docker.disk.used[big.handle.sandboxId] = 5 * GB;
      await Bun.sleep(60);
      Object.assign(docker.disk, fill);
      await waitUntil(() => big.messages.length > 0);
      Object.assign(docker.disk, { free: 100 * GB, freeFiles: 1_000_000 });
      expect(big.messages).toEqual(["The server's disk is almost full, and this run was using the most of it."]);
      expect([...own.messages, ...small.messages]).toEqual([]);
    });
  }

  test("is held to a size by Docker where it can, and only asks once where it can't", async () => {
    const docker = new FakeDocker();
    const provider = createProvider(docker);
    await start(provider);
    expect(docker.runs().at(-1)).not.toContain("--storage-opt");

    docker.driver = 'overlay2 [["Backing Filesystem","xfs"]]';
    await start(provider);
    expect(docker.runs().at(-1)!.join(" ")).toContain("--storage-opt size=11g");

    docker.refusesCap = true;
    await start(provider);
    await start(provider);
    expect(docker.runs().slice(-3).map((cmd) => cmd.includes("--storage-opt"))).toEqual([true, false, false]);
  });

  test("doesn't grow through the container's log, and no file is bigger than the limit", async () => {
    const docker = new FakeDocker();
    await start(createProvider(docker));
    expect(docker.runs()[0]!.join(" ")).toContain(`--log-driver none --ulimit fsize=${10 * GB}`);
    expect(docker.runs()[0]!.slice(-2)).toEqual(["sleep", String(2 * 3600 + 900)]);
  });
});

describe.skipIf(!DOCKER_IMAGE)("a real sandbox", () => {
  const provider = new DockerSandboxProvider({ controlPlaneContainer: "auto", diskCheckMs: 200 });
  const small = { ...LIMITS, vcpus: 1, memoryGb: 0.25, diskGb: 0.1 };

  async function sh(handle: SandboxHandle, script: string): Promise<string> {
    let out = "";
    for await (const chunk of provider.execStream(handle, { cmd: ["sh", "-c", `${script} 2>&1`] })) {
      if (chunk.stream !== "exit") out += chunk.data;
    }
    return out.trim();
  }

  test("has its CPUs and memory held to the limits", async () => {
    const { handle } = await start(provider, { limits: small });
    expect(await sh(handle, "cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max")).toBe(
      `100000 100000\n${0.25 * GB}\n0`,
    );
    const eat = "node -e 'const all = []; for (;;) all.push(Buffer.alloc(1e7, 1))'; echo code $?";
    expect(await sh(handle, eat)).toContain("code 137");
  }, 60_000);

  test("reports files past its limit, and keeps them when its processes are stopped", async () => {
    const { handle, messages } = await start(provider, { limits: small });
    expect(await sh(handle, "head -c 200000000 /dev/zero > /workspace/big; stat -c %s /workspace/big")).toContain(
      String(Math.floor(0.1 * GB)),
    );
    expect(await sh(handle, "head -c 50000000 /dev/zero > /workspace/more; echo kept > /workspace/work")).toBe("");
    await waitUntil(() => messages.length > 0, 10_000);

    await sh(handle, "(setsid sh -c 'while :; do echo tick >> /tmp/ticks; sleep 0.1; done' > /dev/null &) ; sleep 1");
    await provider.stopProcesses(handle);
    const ticks = await sh(handle, "wc -l < /tmp/ticks");
    expect(Number(ticks)).toBeGreaterThan(3);
    await Bun.sleep(500);
    expect(await sh(handle, "wc -l < /tmp/ticks")).toBe(ticks);
    expect(await sh(handle, "cat /workspace/work")).toBe("kept");
    // Saving the work can need the network.
    expect(await sh(handle, "git ls-remote https://github.com/octocat/Hello-World HEAD")).toContain("HEAD");
  }, 60_000);

  test("is removed when it goes on writing", async () => {
    const { handle, messages } = await start(provider, { limits: small });
    await sh(handle, "for i in 1 2 3; do head -c 100000000 /dev/zero > /workspace/$i; done");
    await waitUntil(() => messages.length > 0, 10_000);
    await sh(handle, "for i in $(seq 4 30); do head -c 100000000 /dev/zero > /workspace/$i || exit; done");
    const isGone = async () =>
      (await new BunProcessExecutor().run(["docker", "inspect", handle.sandboxId])).exitCode !== 0;
    await waitUntil(isGone, 15_000);
  }, 60_000);

  test("reaches the internet with its own proxy password, and not without", async () => {
    const { handle } = await start(provider);
    const getStatus = (extra: string) =>
      sh(handle, `curl -s -m 20 -o /dev/null -w '%{http_code} %{http_connect}' ${extra} https://registry.npmjs.org/`);
    expect(await getStatus("")).toBe("200 200");
    expect(await getStatus("-x http://specfoundry-proxy:8080")).toBe("000 407");
    expect(await sh(handle, "npm view left-pad version")).toStartWith("1.3.0");
    expect(await sh(handle, "git ls-remote https://github.com/octocat/Hello-World HEAD")).toContain("HEAD");
  }, 90_000);
});
