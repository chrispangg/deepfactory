# Webhooks, schedules and chat triggers

- Custom webhook auth (`token`, `url-token`, `signature`: `github`/`sentry`/`linear`/`stripe`/`hmac-sha256`), GitHub event normalization, AND-combined trigger filters, 5-field UTC `CronScheduler` deduplication, and the `POST /webhooks/github` and `POST /webhooks/:name` routes: `packages/core/test/ingress.test.ts`, which has no `linear` or `hmac-sha256` case.
- The `webhook_deliveries` SQLite and Postgres idempotency table: `packages/adapter-store-drizzle/test/store.test.ts`.
- The CLI's `trigger`: `apps/cli/test/cli.test.ts`.
- Interactive PR, Slack and Teams triggers (`packages/core/src/interactive-triggers.ts`): `packages/core/test/interactive-triggers.test.ts`.
- Whose GitHub comments and reviews start agents, for `/deepfactory` and for automations (`explainIgnoredComment` in `interactive-triggers.ts`): `packages/core/test/interactive-triggers.test.ts`.

## Factory Schedules (cron jobs)

- Per-Factory persisted schedules (`/api/v1/factories/:id/schedules`, table `factory_schedules`, migration `0031_factory_schedules_pg.sql`) start Agent or Blueprint Runs from a 5-field UTC cron.
- `nextCronOccurrence` computes `nextRunAt`; server ticker calls `handler.tickFactorySchedules(now)`, dedupes via `recordWebhookDelivery("schedule", "factory-schedule:<id>:<minute>")`, records `lastRunAt`/`lastRunId`/`lastError`.
- CLI `schedule` and Factory Manager **Schedules** tab share the API; manageRuns gates mutations and manual `POST .../run`.
