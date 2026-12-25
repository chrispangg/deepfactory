import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  BunProcessExecutor,
  DockerSandboxProvider,
  type ProcessExecutor,
} from "../src/index.ts";

/** Set it to an image that has `sh` and `grep` to run the same check against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;

/** Runs what `docker exec` is given on this machine, and pretends every other command worked. */
class ExecHereExecutor implements ProcessExecutor {
  private readonly real = new BunProcessExecutor();

  private unwrap(cmd: string[]): string[] {
    const env: string[] = [];
    let i = 2;
    for (; cmd[i]!.startsWith("-"); i += 2) if (cmd[i] === "-e") env.push(cmd[i + 1]!);
    return ["env", ...env, ...cmd.slice(i + 1)];
  }
  async run(cmd: string[]) {
    if (cmd[1] === "exec") return this.real.run(this.unwrap(cmd));
    // The image names no sandbox user, so nothing here needs to switch users.
    return { exitCode: 0, stdout: cmd[1] === "inspect" ? "\n" : "container\n", stderr: "" };
  }
  stream(cmd: string[], opts?: { signal?: AbortSignal }) {
    return this.real.stream(this.unwrap(cmd), opts);
  }
}

/** Leaves a process behind that ignores SIGTERM, as `docker exec` does with the whole command. */
const STUBBORN = `
  (trap "" TERM; while :; do echo tick >> "$OUT"; sleep 0.1; done) >/dev/null 2>&1 &
  echo started; wait`;

async function expectStopped(sandbox: DockerSandboxProvider, out: string, read: () => string) {
  const runner: ResolvedRunner = {
    name: "stop",
    os: "linux",
    arch: "x86_64",
    linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
    instanceShape: { vcpus: 1, memoryGb: 1 },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: "stop",
  };
  const target = { ...(await sandbox.resolveRunner(runner)), image: DOCKER_IMAGE ?? "unused" };
  const handle = await sandbox.allocate({ runId: "stop", target, env: {} });
  try {
    const abort = new AbortController();
    const codes: number[] = [];
    for await (const chunk of sandbox.execStream(handle, {
      cmd: ["sh", "-c", STUBBORN],
      env: { OUT: out },
      signal: abort.signal,
    })) {
      if (chunk.stream === "exit") codes.push(chunk.code);
      else if (chunk.data.includes("started")) setTimeout(() => abort.abort(), 300);
    }
    expect(codes).toEqual([130]);

    const ticks = read();
    expect(ticks).toContain("tick");
    await Bun.sleep(500);
    expect(read()).toBe(ticks);
  } finally {
    await sandbox.release(handle);
  }
}

test.skipIf(process.platform !== "linux")(
  "aborting stops everything the command started, not just the docker client",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-stop-"));
    const out = join(dir, "ticks");
    try {
      const sandbox = new DockerSandboxProvider({
        executor: new ExecHereExecutor(),
        useInternalNetwork: false,
      });
      await expectStopped(sandbox, out, () => readFileSync(out, "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(!DOCKER_IMAGE)(
  "aborting stops everything the command started in a real container",
  async () => {
    const sandbox = new DockerSandboxProvider();
    let id = "";
    const allocate = sandbox.allocate.bind(sandbox);
    sandbox.allocate = async (req) => {
      const handle = await allocate(req);
      id = handle.sandboxId;
      return handle;
    };
    await expectStopped(sandbox, "/tmp/ticks", () =>
      Bun.spawnSync(["docker", "exec", id, "cat", "/tmp/ticks"]).stdout.toString(),
    );
  },
  30_000,
);
