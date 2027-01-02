# DF-50 · Budgets & Limits

## Summary

```text
Settings → Budgets & Limits
  GET /api/v1/settings/budgets → effective values, sources, locks and version
  PUT changes or DELETE saved values → version check → shared state → instance audit
  Worker starts an Agent Run → read current per-run defaults
  Blueprint starts or retries a stage → check cumulative usage and hard ceilings
  Repo factory spends → check task usage and the repo’s UTC day
```

With no saved or deployment values, Agent Run and Blueprint Run limits stay disabled. Repo factories keep 10,000,000 tokens and $20 per task and $50 per repo per UTC day.

## Evidence

**Before** — The Settings sidebar offered Providers with no budget editor.

![Settings before DF-50](./before.png)

**After** — The editor shows saved, disabled and inherited values after a reload. These screenshots use temporary local Playwright databases. The test resets both databases after capturing the page.

![Desktop budget editor](./desktop.png)

![Phone budget editor](./phone.png)

To reproduce the browser checks after building the web app, demo and site, run from the repository root.

```bash
DF_BUDGET_SCREENSHOTS="$PWD/docs/prototypes/budgets" bun run test:web budgets.e2e.ts chat.e2e.ts \
  --grep "budget settings|sample budgets|restricted budgets|a step's run ID" --timeout=60000
```

The browser tests check admin and operator access, validation, stale writes, resets and sample locks. The Details test checks 23,800 uncached and 41,000 cached input tokens, 11,200 output tokens and $0.342. The 64,800 input total already includes the cached portion.

```text
8 passed (41.9s)
```

The focused tests used SQLite and PostgreSQL 16.16. A queued Agent Run observes a save made through another database connection. The real CLI server reads a changed Blueprint default between failed attempts. The store tests race writers at creation and update.

```bash
bun test --timeout 30000 packages/core/test/budget packages/adapter-store-drizzle/test/budget \
  packages/core/test/repo-budget.test.ts apps/web/test/chat.test.ts apps/web/test/control-plane-routes.test.ts
bun test apps/cli/test/stop-and-retry.test.ts -t "a task's limit"
```

```text
123 pass
0 fail
367 expect() calls
Ran 123 tests across 6 files. [23.80s]

8 pass
48 filtered out
0 fail
58 expect() calls
Ran 8 tests across 1 file. [34.84s]
```

### Release checks

The final `bun run verify` used PostgreSQL 16.16 and SQLite. The test process ran without inherited Git author and committer variables, `CODEX_HOME` or provider credentials. Docker and the service helper were unavailable. All 45 skips were Docker integration cases.

```text
(fail) Ticket 7: setup hint > suggests setup once on stderr in a coding-agent env, and stays quiet in JSON or when suppressed [5050.64ms]
  ^ this test timed out after 5000ms.

 2276 pass
 45 skip
 1 fail
 17487 expect() calls
Ran 2322 tests across 177 files. [1877.97s]
error: script "verify" exited with code 1
```

The CLI setup file passed separately with `bun test --timeout 30000 apps/cli/test/agent-cli.test.ts`. The setup hint case took 4,823 ms on that run. The full gate remains red.

```text
10 pass
0 fail
373 expect() calls
Ran 10 tests across 1 file. [14.02s]
```

The frozen install, workspace typecheck, standalone and static web builds, CLI build, demo and site builds, Fumadocs agent, docs checks, import check, sample inspection and both validations and mock smoke runs passed individually. The builds and smoke checks ran separately because the gate stops after a failed test.

```text
0 errored file, 0 errors
docs:check passed (48 MDX pages, 10 meta.json files validated).
Docs change check passed (code and docs both changed).
Import check passed (186 files).
[done:succeeded] [mock] Completed: Smoke test self-hosting factory
[done:succeeded] [mock] Completed: Smoke test Slice 2
```

## Merge Danger

**Door** — Two-way. The database change adds a singleton table. Reset saved values before rolling back if they should stay cleared on a future upgrade. Older workers ignore live settings and can allow requests above deployment limits.

**Blast radius** — Instance. Upgrade the control plane and all workers together, using the same store and deployment ceilings. Positive deployment values now cap requests, even when retrying with zero or a larger total. Existing usage stays counted. Custom state stores must implement the two budget methods.
