import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_SANDBOX_IMAGE } from "@deepagentsdk/factory-protocol";
import { computeRunnerHash, type ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  type CommandResult,
  DockerSandboxProvider,
  MISSING_DEFAULT_IMAGE,
  type ProcessExecutor,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const CONTAINER = "c0ffee";

interface Call {
  cmd: string[];
  stdin: string;
}

/** Answers like Docker, for a host with or without the image and an image with or without a user. */
class FakeDocker implements ProcessExecutor {
  readonly calls: Call[] = [];
  constructor(private readonly opts: { user?: string; missing?: boolean; failPrepare?: boolean } = {}) {}

  async run(cmd: string[], opts: { stdin?: Uint8Array | string } = {}): Promise<CommandResult> {
    const stdin = typeof opts.stdin === "string" ? opts.stdin : "";
    this.calls.push({ cmd, stdin });
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (cmd[1] === "image" && this.opts.missing) {
      return { exitCode: 1, stdout: "", stderr: `Error response from daemon: No such image: ${cmd.at(-1)}` };
    }
    if (cmd[1] === "run" || cmd[1] === "create") return ok(`${CONTAINER}\n`);
    if (cmd[1] === "inspect") return ok(`${this.opts.user ?? ""}\n`);
    if (cmd[1] === "exec" && cmd.some((arg) => arg.includes("mkdir -p"))) {
      if (this.opts.failPrepare) return { exitCode: 1, stdout: "", stderr: "unknown user" };
      return ok("/home/agent\n");
    }
    return ok();
  }

  async *stream(cmd: string[]) {
    this.calls.push({ cmd, stdin: "" });
    yield { stream: "exit" as const, code: 0 };
  }

  find(match: (cmd: string[]) => boolean): Call | undefined {
    return this.calls.find((call) => match(call.cmd));
  }
}

function runner(setupCommands: string[] = [], dockerImage = DEFAULT_SANDBOX_IMAGE): ResolvedRunner {
  return {
    name: "test",
    os: "linux",
    linux: { dockerImage },
    capabilities: { computerUse: false },
    setupCommands,
    runnerHash: computeRunnerHash({ os: "linux", dockerImage, setupCommands }),
  };
}

async function allocate(docker: FakeDocker) {
  const provider = new DockerSandboxProvider({ executor: docker });
  const target = await provider.resolveRunner(runner());
  return { provider, handle: await provider.allocate({ runId: "run-1", target, env: {} }) };
}

describe("default sandbox image", () => {
  test("has the same tag everywhere it is built or used", () => {
    const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
    for (const [path, count] of [
      ["docker-compose.yml", 1],
      ["docker-compose.dind.yml", 1],
      ["package.json", 1],
      ["factory/runners/linux-standard.yaml", 1],
      ["examples/sample-factory/runners/linux-standard.yaml", 1],
      ["origin.ci.ts", 1],
      [".github/workflows/ci.yml", 1],
      ["apps/web/content/docs/developers/contributing.mdx", 1],
      ["apps/web/content/docs/self-hosting/security-and-networking.mdx", 3],
    ] as const) {
      const tags = [...(read(path).match(/deepfactory-agents:[\w.-]+/g) ?? [])];
      expect({ path, tags }).toEqual({ path, tags: Array(count).fill(DEFAULT_SANDBOX_IMAGE) });
    }
  });

  test("a missing image fails with build instructions, with or without setupCommands", async () => {
    for (const setupCommands of [[], ["corepack enable"]]) {
      const docker = new FakeDocker({ missing: true });
      const provider = new DockerSandboxProvider({ executor: docker });
      await expect(provider.resolveRunner(runner(setupCommands))).rejects.toThrow(MISSING_DEFAULT_IMAGE);
      expect(docker.find((cmd) => cmd[1] === "build")).toBeUndefined();
    }
    expect(MISSING_DEFAULT_IMAGE).toContain("docker compose build sandbox-image");
  });

  test("someone's own image is left for Docker to pull", async () => {
    const docker = new FakeDocker({ missing: true });
    const provider = new DockerSandboxProvider({ executor: docker });
    const target = await provider.resolveRunner(runner([], "ghcr.io/acme/agents:7"));
    expect(target.targetRef).toBe("ghcr.io/acme/agents:7");
  });
});

describe("images with a deepfactory.user label", () => {
  test("run commands, and stop them, as that user", async () => {
    const docker = new FakeDocker({ user: "agent" });
    const { provider, handle } = await allocate(docker);
    const abort = new AbortController();
    abort.abort();
    for await (const _ of provider.execStream(handle, { cmd: ["codex"], signal: abort.signal })) {
    }

    const run = docker.find((cmd) => cmd.at(-1) === "codex")!;
    expect(run.cmd.slice(1, 4)).toEqual(["exec", "-u", "agent"]);
    const stop = docker.find((cmd) => cmd.some((arg) => arg.includes("/environ")))!;
    expect(stop.cmd.slice(1, 5)).toEqual(["exec", "-u", "agent", CONTAINER]);
  });

  test("own the files copied in and their folders, but no folder that wasn't theirs", async () => {
    const docker = new FakeDocker({ user: "agent" });
    const { provider, handle } = await allocate(docker);
    await provider.putFiles(handle, {
      "src/a b.ts": "x",
      "/home/agent/.codex/sessions/1.jsonl": "{}",
      "/run/secrets/token": "t",
    });

    const chown = docker.find((cmd) => cmd.includes("chown") && cmd.includes("xargs"))!;
    expect(chown.cmd.slice(1, 5)).toEqual(["exec", "-i", "-u", "0"]);
    expect(chown.stdin.split("\0").filter(Boolean).sort()).toEqual([
      "/home/agent",
      "/home/agent/.codex",
      "/home/agent/.codex/sessions",
      "/home/agent/.codex/sessions/1.jsonl",
      "/run/secrets/token",
      "/workspace",
      "/workspace/src",
      "/workspace/src/a b.ts",
    ]);
  });

  test("leave no container behind when the user can't be prepared", async () => {
    const docker = new FakeDocker({ user: "nobody-here", failPrepare: true });
    await expect(allocate(docker)).rejects.toThrow("Failed to prepare sandbox user 'nobody-here'");
    expect(docker.find((cmd) => cmd[1] === "rm")?.cmd).toContain(CONTAINER);
  });
});

test("removes the containers and networks a stopped server left for a run", async () => {
  const commands: string[][] = [];
  const provider = new DockerSandboxProvider({
    controlPlaneContainer: "server",
    executor: {
      async run(cmd) {
        commands.push(cmd);
        const command = cmd.join(" ");
        const stdout = command.includes("network=net-1")
          ? "server\nother-server\n"
          : command.includes(" ps ")
            ? "left-1\nleft-2\n"
            : command.includes("network ls")
              ? "net-1\n"
              : "";
        return { exitCode: 0, stdout, stderr: "" };
      },
      async *stream() {},
    },
  });
  await provider.releaseLeftover("run-1");
  expect(commands).toEqual([
    ["docker", "ps", "-aq", "--filter", "label=specfoundry.run=run-1"],
    ["docker", "rm", "-f", "-v", "left-1", "left-2"],
    ["docker", "network", "ls", "--format", "{{.Name}}", "--filter", "name=specfoundry-net-run-1-"],
    ["docker", "ps", "-aq", "--filter", "network=net-1"],
    ["docker", "network", "disconnect", "-f", "net-1", "server"],
    ["docker", "network", "disconnect", "-f", "net-1", "other-server"],
    ["docker", "network", "rm", "net-1"],
  ]);
});

test("images without the label keep running as the image's own user", async () => {
  const docker = new FakeDocker();
  const { provider, handle } = await allocate(docker);
  await provider.putFiles(handle, { "a.ts": "x" });
  for await (const _ of provider.execStream(handle, { cmd: ["codex"] })) {
  }
  expect(docker.find((cmd) => cmd.includes("-u"))).toBeUndefined();
  expect(docker.find((cmd) => cmd.includes("chown"))).toBeUndefined();
});
