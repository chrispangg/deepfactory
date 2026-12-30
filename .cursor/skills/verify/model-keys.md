# Model keys and token counts

The server calls model providers for the agents, so that keys stay out of sandboxes, and counts what each reply used.

- `packages/core/src/model-gateway.ts` and `model-usage.ts`: each API's requests and replies, a run's token, refused paths, provider errors, hang-ups, cut-off replies and prices: `packages/core/test/model-gateway.test.ts`.
- `packages/core/src/model-access.ts` and the engine: an agent that lies about its usage, a run's and a task's limit, a time limit, a subscription login, custom agents and restarts: `packages/core/test/model-key.test.ts`.
- Per-sandbox model connectivity tests (including writable runtime-dir fallback staging), fallback to direct keys with a redacted gateway host, and Pi pre-activity connection retries on a fresh sandbox (with `PRE_AGENT_RETRY`/`MODEL_CONNECTION_RETRY` diagnostics): `packages/core/test/model-access.test.ts`, `packages/core/test/pi-harness.test.ts`, and `packages/core/test/pre-agent-retry.test.ts`.
- `packages/core/src/repo-budget.ts` and the engine: what a repo's own factory may spend for each task and each day, that nothing raises it, that stages at the same time and the agent that merges them count, and which agents and models are refused: `packages/core/test/repo-budget.test.ts`. The day's total in SQLite and Postgres: `packages/adapter-store-drizzle/test/task-step.test.ts`.
- `packages/core/src/usage-limits.ts` and `llm-judge.ts`: the server's own requests for a repo's factory, for scores and choices, count for its task and its day. Timeouts, refused keys, unknown prices, many scorers, very long instructions and several requests at once near a limit: `packages/core/test/server-requests.test.ts`. With the limits and prices of `runtime.yaml`: `apps/cli/test/server-requests.test.ts`. The totals in SQLite and Postgres, with `0015_server_model_usage_pg.sql`: `packages/adapter-store-drizzle/test/task-step.test.ts`.
- `packages/core/src/model-prices.json` is generated. To update it, run `bun packages/core/scripts/update-model-prices.ts`.

`verify` skips the real agents, so after changing this, an agent's flags or the sandbox image, also run:

```bash
DEEPFACTORY_TEST_DOCKER_IMAGE=deepfactory-agents:3 bun test packages/core/test/model-key.test.ts
```

It uses fake providers and keys. It starts every agent, with a reply in the same chat, and Codex with OpenRouter from a settings file and from a wrapper script. Agents that can't be trusted look for the key and use another run's token. One test takes six minutes, because its model thinks for longer than five. To test a server in a container too, run it like the network checks in [sandboxes.md](sandboxes.md).
