import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DOCKER_IMAGE, waitFor } from "./blueprint-host.ts";
import {
  CONTAINERS_PER_RUN,
  DATABASE,
  FACTORY,
  letAgentFinish,
  listContainers,
  listNetworks,
  TEST_TIMEOUT_MS,
  waitForAgent,
  waitForContainer,
} from "./docker-host.ts";

afterEach(cleanUp);

describe.skipIf(!DOCKER_IMAGE)("a Blueprint task on real Docker", () => {
  test(
    "finishes with every stage's work in one pull request, and leaves nothing on Docker",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const blueprintRunId = await server.start();
      letAgentFinish((await waitForAgent(server, blueprintRunId)).id);

      expect((await server.waitForEnd(blueprintRunId, 90_000)).status).toBe("completed");
      expect(host.pushedWork(blueprintRunId)).toEqual(["code", "wait", "ship"]);
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
      const runs = await server.listRuns(blueprintRunId);
      expect(runs).toHaveLength(3);
      for (const run of runs) expect([...listContainers(run.id), ...listNetworks(run.id)]).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "loses its containers and networks when it's stopped, and other tasks keep theirs",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const blueprintRunId = await server.start();
      const parent = await waitForAgent(server, blueprintRunId);
      const childId = await server.startRun("wait", { parentId: parent.id });
      await waitForContainer(childId);
      const other = await waitForAgent(server, await server.start());
      for (const runId of [parent.id, childId, other.id]) {
        expect(listContainers(runId)).toHaveLength(CONTAINERS_PER_RUN);
        expect(listNetworks(runId)).toHaveLength(1);
      }

      await server.stopBlueprintRun(blueprintRunId);
      expect((await server.waitForEnd(blueprintRunId, 90_000)).status).toBe("cancelled");
      for (const runId of [parent.id, childId]) {
        await waitFor(
          "the container and network to be removed",
          () => [...listContainers(runId), ...listNetworks(runId)].length === 0,
          60_000,
        );
      }
      expect(listContainers(other.id)).toHaveLength(CONTAINERS_PER_RUN);
      expect(listNetworks(other.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});
