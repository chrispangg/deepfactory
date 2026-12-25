import { expect, test } from "bun:test";
import { DEFAULT_SANDBOX_IMAGE } from "@deepagentsdk/factory-protocol";
import { computeRunnerHash, type ResolvedRunner } from "@deepagentsdk/factory-spec";
import { type CommandResult, DockerSandboxProvider, type ProcessExecutor } from "../src/index.ts";

/** The rename script skips this file, because it holds both of the app's names. */
const tag = DEFAULT_SANDBOX_IMAGE.split(":")[1];
const NEW_IMAGE = `deepfactory-agents:${tag}`;
const OLD_IMAGE = `specfoundry-agents:${tag}`;

/** A Docker host with one image, which records the Dockerfiles it is asked to build. */
class FakeDocker implements ProcessExecutor {
  readonly dockerfiles: string[] = [];
  readonly started: string[][] = [];
  constructor(private readonly image: string) {}

  async run(cmd: string[]): Promise<CommandResult> {
    if (cmd[1] === "image" && cmd.at(-1) !== this.image) {
      return { exitCode: 1, stdout: "", stderr: `Error response from daemon: No such image: ${cmd.at(-1)}` };
    }
    if (cmd[1] === "build") this.dockerfiles.push(await Bun.file(cmd[cmd.indexOf("-f") + 1]!).text());
    if (cmd[1] === "run") {
      this.started.push(cmd);
      return { exitCode: 0, stdout: "c0ffee\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async *stream() {
    yield { stream: "exit" as const, code: 0 };
  }
}

function runner(dockerImage: string, setupCommands: string[] = []): ResolvedRunner {
  return {
    name: "test",
    os: "linux",
    linux: { dockerImage },
    capabilities: { computerUse: false },
    setupCommands,
    runnerHash: computeRunnerHash({ os: "linux", dockerImage, setupCommands }),
  };
}

test.each([
  [NEW_IMAGE, OLD_IMAGE],
  [OLD_IMAGE, NEW_IMAGE],
])("a runner that names %s uses %s when only that one is built", async (asked, built) => {
  const docker = new FakeDocker(built);
  const provider = new DockerSandboxProvider({ executor: docker });

  expect((await provider.resolveRunner(runner(asked))).targetRef).toBe(built);
  await provider.resolveRunner(runner(asked, ["corepack enable"]));
  expect(docker.dockerfiles).toEqual([`FROM ${built}\nWORKDIR /workspace\nRUN corepack enable\n`]);
});

test.each([NEW_IMAGE, OLD_IMAGE])("a sandbox's network forwarder runs on %s when only that one is built", async (built) => {
  const docker = new FakeDocker(built);
  const provider = new DockerSandboxProvider({ executor: docker });
  const target = await provider.resolveRunner(runner("ghcr.io/acme/agents:7"));
  const handle = await provider.allocate({ runId: "run-1", target, env: {} });

  const forwarder = docker.started.find((cmd) => cmd.includes("--read-only"))!;
  expect(forwarder[forwarder.indexOf("--entrypoint") + 2]).toBe(built);
  await provider.release(handle);
});
