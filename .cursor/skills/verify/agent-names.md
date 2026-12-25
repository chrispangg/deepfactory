# Agent names

- A run records its agent (`harnessType`), the model asked for (`model`) and the one the agent said it used (`reportedModel`). `resolveRunAgent` (`packages/core/src/harness-launch.ts`) picks the first two when the run is created: `packages/core/test/{harness-launch,run-agent}.test.ts`.
- Replies after a restart keep the run's agent (`run-agent.test.ts`). A retried stage keeps its factory version but follows a changed `DEEPFACTORY_HARNESS`, and its earlier runs keep their agent: `apps/cli/test/stop-and-retry.test.ts`.
- Names, "say it once" and what the prompt box promises: `apps/web/src/lib/agents.ts` and `apps/web/test/agents.test.ts`, which also checks that `planAgent` agrees with `resolveRunAgent`.
- Home rows, prompt box, chat and its Terminal view, All stages, graph, Details, sub-agents, the practice agent and an override, on desktop and phone: `apps/web/e2e/agents.e2e.ts`.
- The browser demo names the agent in its recording: `apps/web/e2e/demo.e2e.ts`.
- Opening a database from before `reported_model`: `packages/adapter-store-drizzle/test/task-step.test.ts`.

The tests use stand-in agents. After changing how a real CLI's output is read, start one and check the model under Details.
