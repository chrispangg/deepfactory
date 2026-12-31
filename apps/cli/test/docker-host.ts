import {
  cleanups,
  DATABASES,
  type Server,
  waitFor,
} from "./blueprint-host.ts";

/**
 * Shared helpers for Blueprint tests that run on real `deepfactory serve` processes
 * and a real Docker daemon. Set `DEEPFACTORY_TEST_DOCKER_IMAGE` to turn them on.
 */
export const TEST_TIMEOUT_MS = 120_000;
export const DATABASE = DATABASES.at(-1)!;

export const FACTORY = `
schemaVersion: "0.2.0"
name: docker-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: wait }
    wait: { worker: builder, prompt: Check it., to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`;

export const PARALLEL = `
schemaVersion: "0.2.0"
name: docker-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  x-deepfactory: { parallel: [[own-api, own-page]] }
  start: { to: plan }
  stages:
    plan: { worker: foreman, prompt: Plan it., to: own-api }
    own-api: { worker: builder, prompt: Build the API., to: own-page }
    own-page: { worker: builder, prompt: Build the page., to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`;

/** A run's sandbox, and the forwarder on its network. */
export const CONTAINERS_PER_RUN = 2;

export function docker(...args: string[]): string[] {
  const proc = Bun.spawnSync(["docker", ...args]);
  if (proc.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString().split("\n").filter(Boolean);
}

/** The newest first, which is the sandbox. */
export const listContainers = (runId: string) =>
  docker("ps", "-aq", "--filter", `label=specfoundry.run=${runId}`);

export const listNetworks = (runId: string) =>
  docker("network", "ls", "-q", "--filter", `name=specfoundry-net-${runId}-`);

/** Removes what a run leaves on Docker when the test ends before its server cleans up. */
function removeAfterTest(runId: string): void {
  // Runs after the servers have stopped, which is a later step.
  cleanups.unshift(() => {
    for (const id of listContainers(runId)) docker("rm", "-f", id);
    for (const id of listNetworks(runId)) docker("network", "rm", id);
  });
}

/** Waits until the agent of a task's newest run is at the "wait" stage, and returns that run. */
export async function waitForAgent(server: Server, blueprintRunId: string, attempt = 1) {
  const run = await waitFor(
    "the run",
    async () => {
      const waiting = (await server.listRuns(blueprintRunId)).filter((run) => run.stageName === "wait");
      return waiting.length === attempt && waiting.at(-1);
    },
    60_000,
  );
  await waitForContainer(run.id);
  return run;
}

export async function waitForContainer(runId: string): Promise<void> {
  removeAfterTest(runId);
  await waitFor(
    "the agent to start in its container",
    () => {
      const [id] = listContainers(runId);
      return id && Bun.spawnSync(["docker", "exec", id, "test", "-e", "/tmp/waiting"]).exitCode === 0;
    },
    60_000,
  );
}

export function letAgentFinish(runId: string): void {
  docker("exec", listContainers(runId)[0]!, "touch", "/tmp/go");
}
