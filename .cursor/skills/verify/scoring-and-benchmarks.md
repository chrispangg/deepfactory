# Scoring, LLM judges and benchmarks

- `ScorerEngine`: `packages/core/test/orchestrator.test.ts`.
- `AnthropicMessagesClient` and `OpenAIChatClient`, `LlmBlueprintEvaluator` (with its deterministic fallback) and `LlmScorerJudge`, on-demand scoring of a standalone run (`POST /api/v1/runs/:id/score`), and `BenchmarkEngine` matrix execution (`/api/v1/benchmarks`): `packages/core/test/slices-9-10.test.ts`.
- A scorer that names a model whose model gives no usable answer saves no score, only the reason, which holds no key and nothing the provider sent. A task still finishes, averages leave it out, and scoring again replaces it: `packages/core/test/missing-scores.test.ts`, which also checks that requests have only settings that reasoning models accept. On SQLite and PostgreSQL, with `0014_missing_scores_pg.sql`: `packages/adapter-store-drizzle/test/task-step.test.ts`. In the CLI without an API key: `apps/cli/test/cli.test.ts`. On the Scores, chat and Benchmarks pages: `apps/web/e2e/scores.e2e.ts`.
- `specfoundry agent score` and `specfoundry benchmark list|run`: `apps/cli/test/cli.test.ts`.
- The comparison matrix is at `/settings/admin/benchmarks`.
- `0004_slices_9_10_pg.sql` + SQLite migrations: nullable `scores.task_id`, `run_mailbox`, `benchmark_runs`, `benchmark_trials`.
