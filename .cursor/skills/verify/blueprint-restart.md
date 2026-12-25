# Blueprint restart recovery

For runs outside a Blueprint, and replies to its finished stages, see [run-restart.md](run-restart.md).

- `apps/cli/test/restart.test.ts` starts real `serve` processes, stops or crashes them at chosen points (mid-agent, between stages, at an approval, in nested stages and send-back loops, around the pull request), and checks what the next server does.
- The decision table: `packages/core/test/interrupted-run.test.ts`.

- On real Docker, a killed server's containers and networks are removed and the task still finishes: `apps/cli/test/docker.test.ts`. Set `DEEPFACTORY_TEST_DOCKER_IMAGE` as in [sandboxes.md](sandboxes.md).

After changing recovery or leases, also set `DEEPFACTORY_TEST_POSTGRES_URL` to an empty PostgreSQL database, to run the same cases plus several servers at once.
