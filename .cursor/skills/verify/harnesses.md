# Agent harnesses

- `packages/adapter-harness-{claude,codex,mock}` conformance tests, and the `run:sample:mock` end-to-end CLI smoke check.
- `opencode`, `gemini-cli`, custom CLI harnesses (`packages/core/src/custom-harnesses.ts`), and runner-side hook staging (`packages/core/src/hooks-staging.ts`, reading hook files from the runner sandbox rather than the server host): `packages/core/test/spec-harnesses-hooks.test.ts`.
- `pi` (`packages/core/src/pi-harness.ts`), staged retry settings, runs that fail although the agent exits with 0, and bounded pre-activity connection-error retries on fresh sandboxes (including when a failed model call emitted usage, but none after assistant/tool activity): `packages/core/test/pi-harness.test.ts`. With `DEEPFACTORY_TEST_DOCKER_IMAGE` it also runs the real Pi with a fake provider: a tool, an MCP server, a provider error, a stop, a lost session and no key.
- Which keys and model an agent gets: `packages/core/test/harness-launch.test.ts`.
- Writable harness runtime directories across placements (fallback from `/run/factory/<type>` to `/tmp/.deepfactory/<type>` with mode `0700`, explicit `runtimeDir` preserved and classified as `HARNESS_RUNTIME_DIR_UNWRITABLE` on EACCES, and staged paths outside `/workspace`): `packages/core/test/harness-runtime-dir.test.ts` and the permission-denied `putFiles` test in `packages/adapter-sandbox-computesdk/test/computesdk-provider.test.ts`.

After changing an agent's flags, also start each agent in a real Docker sandbox, as [model-keys.md](model-keys.md) says: `verify` doesn't run them.
