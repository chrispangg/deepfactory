# Sandboxes

To run the checks that need real Docker, set `SPECFOUNDRY_TEST_DOCKER_IMAGE` to an image with `sh`, `git` and no entrypoint. Include its tag, because a name without one is read as a runner's name. The `services` check does this for every pull request that changes this code.

## Providers and network

- `EgressProxy` (`networkPolicy: {}` gives a 403), the `RepoMirrorCache` git mirror, and `LocalSandboxProvider` and `DockerSandboxProvider` conformance: `packages/adapter-sandbox-docker/test/sandbox.test.ts`.
- Link escapes: `packages/adapter-sandbox-docker/test/links.test.ts`.
- Aborts: `packages/adapter-sandbox-docker/test/stop.test.ts`.

## A whole task

- A Blueprint task that clones, works and opens its one pull request from containers, recovery after its server is killed, and Stop with a child run and another task's sandbox next to it: `apps/cli/test/docker.test.ts`.

## Size

- A runner that asks for more CPUs or memory than the Docker host has gets what the host can give, and the run shows a warning: `packages/adapter-sandbox-docker/test/host-limits.test.ts`, which also checks a real daemon when `SPECFOUNDRY_TEST_DOCKER_IMAGE` is set.
- A sandbox's warnings show once per run and don't lower its score: `packages/core/test/run-recovery.test.ts`.

## Default image

- `deploy/sandbox/Dockerfile` (`specfoundry-agents:1`) holds the four agent CLIs at pinned versions, and Compose builds it.
- Matching tags, the missing-image error, and running, stopping and owning files as the `specfoundry.user`: `packages/adapter-sandbox-docker/test/sandbox-image.test.ts`.
- Which keys and model an agent gets: `packages/core/test/harness-launch.test.ts`.

After changing the image or an agent's flags, also start each agent in a real Docker sandbox: `verify` doesn't run them.
