# Blueprint restart recovery

For runs outside a Blueprint, and replies to its finished stages, see [run-restart.md](run-restart.md).

- `apps/cli/test/restart.test.ts` starts real `serve` processes, stops or crashes them at chosen points (mid-agent, between stages, at an approval, in nested stages and send-back loops, around the pull request), and checks what the next server does.
- The decision table: `packages/core/test/interrupted-run.test.ts`.

After changing recovery or leases, also set:

- `SPECFOUNDRY_TEST_POSTGRES_URL` to an empty PostgreSQL database, to run the same cases plus several servers at once.
- `SPECFOUNDRY_TEST_DOCKER_IMAGE` to an image with `sh`, `git` and no entrypoint, to check that leftover containers are removed.
