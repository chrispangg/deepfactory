import { describe, expect, test } from "bun:test";
import type { ResolvedRunner } from "@specfoundry/spec";
import { BunProcessExecutor, DockerSandboxProvider, type ProcessExecutor } from "../src/index.ts";

/** Set it to an image that has `sh` to check the limits against a real Docker daemon. */
const DOCKER_IMAGE = process.env.SPECFOUNDRY_TEST_DOCKER_IMAGE;
const GIB = 1024 ** 3;

const runner = (vcpus: number, memoryGb: number, dockerImage = "unused"): ResolvedRunner => ({
  name: "linux-standard",
  os: "linux",
  linux: { dockerImage },
  instanceShape: { vcpus, memoryGb },
  capabilities: { computerUse: false },
  setupCommands: [],
  runnerHash: "limits",
});

/** Starts a sandbox on a daemon that gives this answer to `docker info`. */
async function start(info: { exitCode?: number; stdout: string }, vcpus: number, memoryGb: number) {
  let runCommand: string[] = [];
  const executor: ProcessExecutor = {
    async run(cmd) {
      if (cmd[1] === "info") return { exitCode: 0, stderr: "", ...info };
      if (cmd[1] === "run") runCommand = cmd;
      return { exitCode: 0, stdout: cmd[1] === "inspect" ? "\n" : "container\n", stderr: "" };
    },
    async *stream() {
      yield { stream: "exit", code: 0 };
    },
  };
  const provider = new DockerSandboxProvider({ executor });
  const target = await provider.resolveRunner(runner(vcpus, memoryGb));
  const handle = await provider.allocate({ runId: "limits", target, env: {} });
  const flag = (name: string) => runCommand[runCommand.indexOf(name) + 1];
  return { cpus: flag("--cpus"), memory: flag("--memory"), warnings: handle.warnings };
}

const host = (cpus: number, memoryGb: number) => ({ stdout: `${cpus} ${memoryGb * GIB}\n` });

describe("a runner that asks for more than the Docker host has", () => {
  test("gets what the host can give, and the run is told", async () => {
    const { cpus, memory, warnings } = await start(host(2, 7.75), 4, 8);
    expect({ cpus, memory }).toEqual({ cpus: "2", memory: "6912m" });
    expect(warnings).toEqual([
      {
        code: "SANDBOX_SIZE_LOWERED",
        message:
          "This sandbox gets 2 CPUs instead of 4 and 6.8 GB of memory instead of 8 GB, because runner 'linux-standard' asks for more than the Docker host can give. " +
          "The host has 2 CPUs and 7.8 GB of memory, and some memory is kept for the server and database. " +
          "To stop this warning, lower instanceShape in runners/linux-standard.yaml or use a bigger host.",
      },
    ]);
  });

  test("keeps the limit that fits", async () => {
    const { cpus, memory, warnings } = await start(host(2, 24), 4, 8);
    expect({ cpus, memory }).toEqual({ cpus: "2", memory: "8g" });
    expect(warnings?.[0]?.message).toStartWith("This sandbox gets 2 CPUs instead of 4, because");
  });

  test("still gets half the memory of a very small host", async () => {
    expect((await start(host(1, 1), 1, 8)).memory).toBe("512m");
  });
});

test("a runner that fits keeps its limits, with no warning", async () => {
  expect(await start(host(2, 4), 2, 3)).toEqual({ cpus: "2", memory: "3g", warnings: undefined });
});

test("limits stay as they are when the daemon doesn't say what it has", async () => {
  const asked = { cpus: "4", memory: "8g", warnings: undefined };
  expect(await start({ exitCode: 1, stdout: "0 0\n" }, 4, 8)).toEqual(asked);
  expect(await start({ stdout: "0 0\n" }, 4, 8)).toEqual(asked);
});

test.skipIf(!DOCKER_IMAGE)("a real daemon accepts the lowered limits", async () => {
  const provider = new DockerSandboxProvider({ executor: new BunProcessExecutor() });
  const target = await provider.resolveRunner(runner(4096, 1_000_000, DOCKER_IMAGE));
  const handle = await provider.allocate({ runId: "limits", target, env: {} });
  await provider.release(handle);
  expect(handle.warnings).toHaveLength(1);
});
