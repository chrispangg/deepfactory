import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanUp,
  cleanups,
  createHost,
  DATABASES,
  DOCKER_IMAGE,
  type Server,
  waitFor,
} from "./blueprint-host.ts";

/**
 * These tests run Blueprint tasks on real `deepfactory serve` processes and a real Docker daemon.
 * Set `DEEPFACTORY_TEST_DOCKER_IMAGE` to turn them on.
 */
const TEST_TIMEOUT_MS = 60_000;
const DATABASE = DATABASES.at(-1)!;

afterEach(cleanUp);

const FACTORY = `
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
const PARALLEL = `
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
const CONTAINERS_PER_RUN = 2;

function docker(...args: string[]): string[] {
  const proc = Bun.spawnSync(["docker", ...args]);
  if (proc.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString().split("\n").filter(Boolean);
}
/** The newest first, which is the sandbox. */
const listContainers = (runId: string) => docker("ps", "-aq", "--filter", `label=specfoundry.run=${runId}`);
const listNetworks = (runId: string) => docker("network", "ls", "-q", "--filter", `name=specfoundry-net-${runId}-`);

/** Removes what a run leaves on Docker when the test ends before its server cleans up. */
function removeAfterTest(runId: string): void {
  // Runs after the servers have stopped, which is a later step.
  cleanups.unshift(() => {
    for (const id of listContainers(runId)) docker("rm", "-f", id);
    for (const id of listNetworks(runId)) docker("network", "rm", id);
  });
}

/** Waits until the agent of a task's newest run is at the "wait" stage, and returns that run. */
async function waitForAgent(server: Server, taskId: string, attempt = 1) {
  const run = await waitFor("the run", async () => {
    const waiting = (await server.listRuns(taskId)).filter((run) => run.stageName === "wait");
    return waiting.length === attempt && waiting.at(-1);
  });
  await waitForContainer(run.id);
  return run;
}

async function waitForContainer(runId: string): Promise<void> {
  removeAfterTest(runId);
  await waitFor("the agent to start in its container", () => {
    const [id] = listContainers(runId);
    return id && Bun.spawnSync(["docker", "exec", id, "test", "-e", "/tmp/waiting"]).exitCode === 0;
  });
}

function letAgentFinish(runId: string): void {
  docker("exec", listContainers(runId)[0]!, "touch", "/tmp/go");
}

describe.skipIf(!DOCKER_IMAGE)("a Blueprint task on real Docker", () => {
  test(
    "finishes with every stage's work in one pull request, and leaves nothing on Docker",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const taskId = await server.start();
      letAgentFinish((await waitForAgent(server, taskId)).id);

      expect((await server.waitForEnd(taskId)).status).toBe("completed");
      expect(host.pushedWork(taskId)).toEqual(["code", "wait", "ship"]);
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
      const runs = await server.listRuns(taskId);
      expect(runs).toHaveLength(3);
      for (const run of runs) expect([...listContainers(run.id), ...listNetworks(run.id)]).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "merges stages that ran at the same time, and pushes their work once",
    async () => {
      const host = await createHost({ factory: PARALLEL, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const taskId = await server.start();

      // It starts six sandboxes, one after another for the most part.
      const task = await server.waitForEnd(taskId, 50_000);
      expect([task.status, task.errorMessage]).toEqual(["completed", undefined]);
      expect(host.pushedWork(taskId)).toEqual(["plan", "ship"]);
      for (const stage of ["own-api", "own-page"]) {
        expect(host.pushedWork(taskId, `${stage}.txt`)).toEqual([stage]);
      }
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
      for (const run of await server.listRuns(taskId)) {
        expect([...listContainers(run.id), ...listNetworks(run.id)]).toEqual([]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "carries on in a new container after its server is killed, and still opens one pull request",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const first = await host.serve();
      const taskId = await first.start();
      const interrupted = await waitForAgent(first, taskId);
      await first.crash();
      expect(listContainers(interrupted.id)).toHaveLength(CONTAINERS_PER_RUN);

      const second = await host.serve();
      const retry = await waitForAgent(second, taskId, 2);
      expect(listContainers(interrupted.id)).toEqual([]);
      letAgentFinish(retry.id);

      expect((await second.waitForEnd(taskId)).status).toBe("completed");
      expect(host.pushedWork(taskId)).toEqual(["code", "wait", "ship"]);
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "loses the network of an interrupted agent when the next server starts",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const first = await host.serve();
      const taskId = await first.start();
      const interrupted = await waitForAgent(first, taskId);
      await first.crash();
      expect(listNetworks(interrupted.id)).toHaveLength(1);

      const second = await host.serve();
      const retry = await waitForAgent(second, taskId, 2);
      expect(listNetworks(interrupted.id)).toEqual([]);
      expect(listNetworks(retry.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "loses its containers and networks when it's stopped, and other tasks keep theirs",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const taskId = await server.start();
      const parent = await waitForAgent(server, taskId);
      const childId = await server.startRun("wait", { parentId: parent.id });
      await waitForContainer(childId);
      const other = await waitForAgent(server, await server.start());
      for (const runId of [parent.id, childId, other.id]) {
        expect(listContainers(runId)).toHaveLength(CONTAINERS_PER_RUN);
        expect(listNetworks(runId)).toHaveLength(1);
      }

      await server.stopTask(taskId);
      expect((await server.waitForEnd(taskId)).status).toBe("cancelled");
      for (const runId of [parent.id, childId]) {
        await waitFor("the container and network to be removed", () =>
          [...listContainers(runId), ...listNetworks(runId)].length === 0,
        );
      }
      expect(listContainers(other.id)).toHaveLength(CONTAINERS_PER_RUN);
      expect(listNetworks(other.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});
