# Dynamic Workflows — Ticket Set

Planning index for the foreman-planned dynamic workflow surface in [`docs/specs/dynamic-workflows.md`](../../specs/dynamic-workflows.md). The spec is binding; each ticket below is self-contained for a dispatched agent (they do not see coordinator context).

## Tickets and dispatch order

| # | File | Goal | Depends on | Separate from workflow work? |
| --- | --- | --- | --- | --- |
| 00 | [00-inline-subagent-concurrency.md](./00-inline-subagent-concurrency.md) | Fix inline subagent concurrency bug: default max concurrent 10 + runtime.yaml/env/CLI wiring | — | **Yes — independent small PR; do first** |
| 01 | [01-dynamic-workers-and-structured-output.md](./01-dynamic-workers-and-structured-output.md) | Dynamic worker specs on child Agent Runs + `responseSchema` validated structured output + confinement/no-recursion | — | No |
| 02 | [02-workflow-runtime-and-foreman-tools.md](./02-workflow-runtime-and-foreman-tools.md) | Workflow store + QuickJS runtime/executor + foreman MCP tools (`run_workflow`, `wait_for_workflow`, …) + REST/events | 01 | No |
| 03 | [03-workflow-ui-and-foreman-guidance.md](./03-workflow-ui-and-foreman-guidance.md) | Control Plane workflow UI (workers/phases/steps), foreman prompt + `workflow-planning` skill, docs, e2e | 02 | No |

Do 00 independently first (one small PR). Then 01 → 02 → 03 sequentially (each merges before the next starts). After 03 merges, the coordinator syncs the hosted `org-default` factory definition from the merged repo `factory/` files and runs the dogfood workflow in the spec (§10).

## Shared rules for every ticket

- Read `AGENTS.md` and `.cursor/skills/verify/SKILL.md` first, plus the matching feature files in `.cursor/skills/verify/`.
- Follow the docs-with-every-feature contract: update mapped Fumadocs pages under `apps/web/content/docs/` and matching `.cursor/skills/verify/*.md` files in the same PR; register any new MDX page in its folder's `meta.json`. Run `bun run docs:check` and `bun run docs:changed`.
- Add both SQLite and PostgreSQL migrations in lockstep (add PG SQL under `packages/adapter-store-drizzle/drizzle/*_pg.sql`, statically import it in `packages/adapter-store-drizzle/src/pg-client.ts`, mirror schema/changes in `schema-sqlite.ts`, `sqlite-store.ts`, `pg-store.ts`). Next migration number after main's `0031_factory_schedules_pg.sql` is `0032`.
- Preserve `apps/web/src/` Bulletproof React layering (`shared` → `features` → `app`), zero cross-feature imports, zero barrel files.
- Install with `bun install --frozen-lockfile`; run real checks and report exact output: `bun run typecheck`, targeted `bun test`, `bun run build:web`, `bun run build:cli`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and full `bun run verify` when feasible. Source `~/.specfoundry-services.env` when present so PostgreSQL/Docker tests run; explicitly name any suites the sandbox could not run (ComputeSDK has no Docker/Postgres services) so CI covers them.
- Keep scratch files under `/tmp`, never in the repo. Commit with DCO sign-off (`git commit -s`); do not push or merge; the factory pushes and opens the draft PR. Your final message is the PR body: use `.agents/skills/pr/SKILL.md` (`## Summary` visual, `## Evidence` Before/After with real screenshots or rendered diagram + exact command output, `## Merge Danger` Door/Blast Radius) and include at least one image/diagram.
- No new secrets, network hosts, MCP servers, hooks, or privilege escalation in dynamic worker specs (spec §9).
