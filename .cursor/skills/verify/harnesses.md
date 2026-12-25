# Agent harnesses

- `packages/adapter-harness-{claude,codex,mock}` conformance tests, and the `run:sample:mock` end-to-end CLI smoke check.
- `opencode`, `gemini-cli` and custom CLI harnesses (`packages/core/src/custom-harnesses.ts`): `packages/core/test/spec-harnesses-hooks.test.ts`.
- Which keys and model an agent gets: `packages/core/test/harness-launch.test.ts`.

After changing an agent's flags, also start each agent in a real Docker sandbox, as [model-keys.md](model-keys.md) says: `verify` doesn't run them.
