import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DOCKER_IMAGE } from "./blueprint-host.ts";
import {
  CONTAINERS_PER_RUN,
  DATABASE,
  FACTORY,
  letAgentFinish,
  listContainers,
  listNetworks,
  TEST_TIMEOUT_MS,
  waitForAgent,
} from "./docker-host.ts";

afterEach(cleanUp);

describe.skipIf(!DOCKER_IMAGE)("Docker Blueprint recovery after a killed server", () => {
  test(
    "carries on in a new container after its server is killed, and still opens one pull request",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const first = await host.serve();
      const blueprintRunId = await first.start();
      const interrupted = await waitForAgent(first, blueprintRunId);
      await first.crash();
      expect(listContainers(interrupted.id)).toHaveLength(CONTAINERS_PER_RUN);

      const second = await host.serve();
      const retry = await waitForAgent(second, blueprintRunId, 2);
      expect(listContainers(interrupted.id)).toEqual([]);
      letAgentFinish(retry.id);

      expect((await second.waitForEnd(blueprintRunId, 90_000)).status).toBe("completed");
      expect(host.pushedWork(blueprintRunId)).toEqual(["code", "wait", "ship"]);
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "loses the network of an interrupted agent when the next server starts",
    async () => {
      const host = await createHost({ factory: FACTORY, database: DATABASE, sandbox: "docker" });
      const first = await host.serve();
      const blueprintRunId = await first.start();
      const interrupted = await waitForAgent(first, blueprintRunId);
      await first.crash();
      expect(listNetworks(interrupted.id)).toHaveLength(1);

      const second = await host.serve();
      const retry = await waitForAgent(second, blueprintRunId, 2);
      expect(listNetworks(interrupted.id)).toEqual([]);
      expect(listNetworks(retry.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});
