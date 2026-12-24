# Scoring, LLM judges and benchmarks

- `ScorerEngine`: `packages/core/test/orchestrator.test.ts`.
- `AnthropicMessagesClient` and `OpenAIChatClient`, `LlmBlueprintEvaluator` and `LlmScorerJudge` (with deterministic/heuristic fallbacks), on-demand scoring of a standalone run (`POST /api/v1/runs/:id/score`), and `BenchmarkEngine` matrix execution (`/api/v1/benchmarks`): `packages/core/test/slices-9-10.test.ts`.
- `specfoundry agent score` and `specfoundry benchmark list|run`: `apps/cli/test/cli.test.ts`.
- The comparison matrix is at `/settings/admin/benchmarks`.
- `0004_slices_9_10_pg.sql` + SQLite migrations: nullable `scores.task_id`, `run_mailbox`, `benchmark_runs`, `benchmark_trials`.
