import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, createHost, DOCKER_IMAGE } from "./blueprint-host.ts";
import {
  DATABASE,
  listContainers,
  listNetworks,
  PARALLEL,
  TEST_TIMEOUT_MS,
} from "./docker-host.ts";

afterEach(cleanUp);

describe.skipIf(!DOCKER_IMAGE)("parallel Blueprint stages on real Docker", () => {
  test(
    "merges stages that ran at the same time, and pushes their work once",
    async () => {
      const host = await createHost({ factory: PARALLEL, database: DATABASE, sandbox: "docker" });
      const server = await host.serve();
      const blueprintRunId = await server.start();

      // It starts six sandboxes, one after another for the most part.
      const task = await server.waitForEnd(blueprintRunId, 90_000);
      expect([task.status, task.errorMessage]).toEqual(["completed", undefined]);
      expect(host.pushedWork(blueprintRunId)).toEqual(["plan", "ship"]);
      for (const stage of ["own-api", "own-page"]) {
        expect(host.pushedWork(blueprintRunId, `${stage}.txt`)).toEqual([stage]);
      }
      expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
      for (const run of await server.listRuns(blueprintRunId)) {
        expect([...listContainers(run.id), ...listNetworks(run.id)]).toEqual([]);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
