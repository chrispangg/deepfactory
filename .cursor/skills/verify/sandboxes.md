# Sandboxes

To run the checks that need real Docker, set `DEEPFACTORY_TEST_DOCKER_IMAGE` to an image with `sh`, `git` and no entrypoint, such as `deepfactory-agents:3`. Include its tag, because a name without one is read as a runner's name. The network checks also need `curl` and Node.js in it, and internet access. Every sandbox's network also needs `deepfactory-agents:3` on the machine, whichever image you test. The `services` check does this for every pull request that changes this code.

If the network checks fail with "can't reach this server" or time out, containers can't talk to each other or to the host. A `DROP` policy in `iptables-legacy` does that on some cloud machines, because Docker's own rules are in the newer `iptables`. `sudo sysctl -w net.bridge.bridge-nf-call-iptables=0` lets containers talk to each other again.

## Providers and network

- `EgressProxy` (`networkPolicy: {}` gives a 403), the `RepoMirrorCache` git mirror, and `LocalSandboxProvider` and `DockerSandboxProvider` conformance: `packages/adapter-sandbox-docker/test/sandbox.test.ts`.
- What a real Docker sandbox reaches: only the server addresses its run may call, not the rest of the server or the host, whatever its `networkPolicy`. Also long waits, hang-ups and large requests: `packages/adapter-sandbox-docker/test/isolation.test.ts`.
  Without a container this tests a server that runs on the Docker host. After changing the network or the proxy, also run it as a server in a container, from the Compose image (`docker compose build control-plane`):

  ```bash
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
    -e DEEPFACTORY_TEST_DOCKER_IMAGE=deepfactory-agents:3 --entrypoint bun \
    deepfactory-control-plane test packages/adapter-sandbox-docker/test/isolation.test.ts
  ```
- Docker-in-Docker (`docker-compose.dind.yml`): `packages/core/test/runtime-azure.test.ts` checks that the second Docker has no network port and the server no host socket. After changing it, start the stack and run an agent that tries the second Docker, PostgreSQL and the server. All must be closed, with the internet open.
- Which addresses count as private: `packages/adapter-sandbox-docker/test/private-addresses.test.ts`.
- A worker's secrets reach the agent, but not the sandbox's own environment: `packages/core/test/staged-config.test.ts`.
- ComputeSDK allocation preflight, placement/uid/preflight metadata, setup timeout warnings, unresolved-create retry with the same idempotency key and pending-key reuse across attempts, and the engine's fresh-sandbox pre-agent retry with diagnostics (fake instances): `packages/adapter-sandbox-computesdk/test/computesdk-provider.test.ts` and `packages/core/test/pre-agent-retry.test.ts`.
- Link escapes: `packages/adapter-sandbox-docker/test/links.test.ts`.
- Aborts: `packages/adapter-sandbox-docker/test/stop.test.ts`.

## A whole task

- A Blueprint task that clones, works and opens its one pull request from containers, parallel merges, recovery after its server is killed, and Stop with a child run and another task's sandbox next to it: `apps/cli/test/docker-blueprint.test.ts`, `apps/cli/test/docker-parallel.test.ts`, and `apps/cli/test/docker-recovery.test.ts`.

## Size

- A runner that asks for more CPUs or memory than the Docker host has gets what the host can give, and the run shows a warning: `packages/adapter-sandbox-docker/test/host-limits.test.ts`, which also checks a real daemon when `DEEPFACTORY_TEST_DOCKER_IMAGE` is set.
- A factory from a repo never gets more than the server's `limits`, also in a real container: the same file.
- A sandbox's warnings show once per run and don't lower its score: `packages/core/test/run-recovery.test.ts`.

## Time and disk

- A run that reaches a limit is stopped, saved and marked as failed, and its sandbox goes away even if saving hangs: `packages/core/test/run-limits.test.ts`.
- Measuring, a nearly full disk, volumes, and removing a sandbox that goes on writing: `packages/adapter-sandbox-docker/test/disk-limit.test.ts`. With `DEEPFACTORY_TEST_DOCKER_IMAGE` it also fills a real container.
- Docker holds a container to a size only with `overlay2` on XFS with `pquota`. Elsewhere only the measuring counts, so test that first.

## Proxy password and private hosts

- Each run's proxy password, and which private hosts a factory from a repo reaches: `packages/adapter-sandbox-docker/test/egress-access.test.ts`.
- `curl` and `git` with the password in a real container: `packages/adapter-sandbox-docker/test/disk-limit.test.ts`. After changing it, also try `npm` and send a request with each agent CLI.

## Privileges

- Few privileges, even as root, and a process limit in a real container: `packages/adapter-sandbox-docker/test/privileges.test.ts`.

## Default image

- `deploy/sandbox/Dockerfile` (`deepfactory-agents:3`) holds Bun, Playwright Chromium, and the five agent CLIs at pinned versions, and Compose builds it.
- Matching tags, the missing-image error, and running, stopping and owning files as the `deepfactory.user`: `packages/adapter-sandbox-docker/test/sandbox-image.test.ts`.
- Which keys and model an agent gets: `packages/core/test/harness-launch.test.ts`.

After changing the image or an agent's flags, also start each agent in a real Docker sandbox, as [model-keys.md](model-keys.md) says: `verify` doesn't run them.
