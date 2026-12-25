import { expect, test } from "bun:test";
import { BunProcessExecutor, DockerSandboxProvider } from "../src/index.ts";

/** Set it to an image that has `sh` to run this against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;

/** The bits of `CapBnd` in /proc/self/status, from linux/capability.h. */
const CAPABILITIES = { CHOWN: 0, DAC_OVERRIDE: 1, FOWNER: 3, KILL: 5, SETGID: 6, SETUID: 7 };

test.skipIf(!DOCKER_IMAGE)("a real sandbox has few privileges, even as root, and a limit on processes", async () => {
  const provider = new DockerSandboxProvider();
  const handle = await provider.allocate({
    runId: `privileges-${crypto.randomUUID()}`,
    target: { providerId: "docker", runnerName: "own", runnerHash: "own", targetRef: DOCKER_IMAGE! },
    env: {},
  });
  try {
    const script = "cat /proc/self/status; echo pids: $(cat /sys/fs/cgroup/pids.max /sys/fs/cgroup/pids/pids.max 2>/dev/null)";
    const { stdout } = await new BunProcessExecutor().run([
      "docker", "exec", "-u", "0", handle.sandboxId, "sh", "-c", script,
    ]);
    const kept = Object.values(CAPABILITIES).reduce((bits, bit) => bits + 2 ** bit, 0);
    expect(Number.parseInt(/^CapBnd:\s*(\w+)$/m.exec(stdout)![1]!, 16)).toBe(kept);
    expect(stdout).toMatch(/^NoNewPrivs:\s*1$/m);
    expect(stdout).toContain("pids: 4096");
  } finally {
    await provider.release(handle);
  }
}, 30_000);
