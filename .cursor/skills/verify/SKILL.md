---
name: verify
description: Verify DeepFactory builds, types, tests, protocol conformance, sandbox egress proxy, harness adapters, Next.js 16 + Fumadocs docs, Bulletproof React imports, and documentation sync. Use after completing a slice, after modifying packages/ or apps/, or before committing and pushing.
---

# Verify DeepFactory

Run the full verification loop from the repository root (`bun` `>= 1.4` and `node` `>= 22` on `PATH`) and confirm every check goes green.

## Steps

1. **Run the unified verification script:**
   ```bash
   bun run verify
   ```
   Completion criterion: exit code `0` with:
   - zero TypeScript errors across backend (`tsconfig.json`) and Web UI (`apps/web/tsconfig.json`, including `next typegen`)
   - zero failing `bun test` cases across all workspaces (`packages/spec`, `packages/protocol`, `packages/adapter-secrets-env`, `packages/adapter-harness-*`, `packages/adapter-sandbox-docker`, `packages/adapter-store-drizzle`, `packages/adapter-azure`, `packages/core`, `apps/cli`)
   - Next.js 16 static export succeeds (`bun run build:web` -> `apps/web/out`, compiling Control Plane routes, Fumadocs MDX, static `/api/search`, `/llms.txt`, and `/llms-full.txt`)
   - `bun run build:demo` builds the browser demo into `apps/web/out-demo`
   - `bun run build:site` builds the public website into `apps/site/out`
   - `bun run docs:check` passes with zero broken links/anchors and zero orphan MDX files unregistered in `meta.json`
   - `bun run docs:changed` finds a docs change next to the code change, or a commit that says why none is needed
   - `bun run imports:check` finds no import that breaks the rules for `apps/web/src/` in `AGENTS.md`
   - `examples/sample-factory` reports `Valid Open Factory Spec v0.2.0`
   - `run:sample:mock` emits `[session]`, `[assistant]`, and `[done:succeeded]`

2. **Verify standalone Next.js build (required when touching `apps/web/next.config.mjs`, docs routing, or API routes):**
   ```bash
   NEXT_OUTPUT=standalone bun run build:web && bun run build:web
   ```
   Completion criterion: both `NEXT_OUTPUT=standalone` and the final default static export (`apps/web/out`) succeed with exit code `0`.

3. **Run the Fumadocs structural check (required when touching `apps/web/content/docs/` or Fumadocs config):**
   ```bash
   (cd apps/web && npx @fumadocs/cli@latest agent)
   ```
   Completion criterion: exit code `0` with zero project/configuration mistakes reported.

4. **Check that the right docs changed:**
   ```bash
   git diff --name-only origin/main...HEAD
   git status --short
   ```
   `docs:changed` only sees whether any page changed. Cross-check every modified code surface against the **Code-Surface to Docs-Page Mapping** in root `AGENTS.md`:
   - Confirm every changed CLI command/flag, REST/SSE/webhook/auth endpoint, `runtime.yaml` key, env var, Open Factory Spec capability, Control Plane view, Docker/deploy manifest, or protocol/adapter/plugin has matching updates in `apps/web/content/docs/` in the same PR.
   - Confirm any new or renamed MDX file is registered in its folder's `meta.json` and `README.md` stays aligned when top-level positioning, commands, or capabilities change.
   Completion criterion: every mapped docs page is up to date (or a commit has a `No docs needed: <reason>` line, for a change that users and developers won't notice).

5. **Spot-check CLI inspection output:**
   ```bash
   bun run inspect:sample
   ```
   Completion criterion: prints resolved workers (`foreman`, `task-worker`, `implementer`), runner hashes, Blueprint stages with `schema_signoff`, and the `Implementation Code Quality` scorer with exit code `0`.

6. **Confirm git hygiene:**
   ```bash
   git status --short
   ```
   Completion criterion: every modified or untracked file belongs to the current task, with no `.env.secrets`, SQLite files, or scratch fixtures left behind.

## Feature Notes

What each feature's tests cover, and what `verify` doesn't check, is in one file per feature in this folder. Open every file that matches your change:

| File | Open it when you change |
| --- | --- |
| [agent-cli.md](agent-cli.md) | `deepfactory docs agents`, `deepfactory setup`/coordinator skill, agent CLI reference and embedded skill tests |
| [agent-names.md](agent-names.md) | Which agent and model a run records, and how the app names them |
| [azure.md](azure.md) | Azure adapters, `runtime.yaml` loading, `runners build`, `deploy/azure-aca/` |
| [blueprint-approvals.md](blueprint-approvals.md) | Gates, conditions, send-backs |
| [blueprint-graph.md](blueprint-graph.md) | The Blueprint graph and its layout |
| [blueprint-parallel-stages.md](blueprint-parallel-stages.md) | `x-deepfactory.parallel`, stages that run at the same time, merging their work |
| [blueprint-pull-request.md](blueprint-pull-request.md) | When and how a Blueprint opens its pull request |
| [blueprint-restart.md](blueprint-restart.md) | What a Blueprint does after its server stops, leases |
| [blueprint-stages.md](blueprint-stages.md) | `BlueprintOrchestrator`, stage order and limit, how stages show in the app |
| [blueprint-stop-retry-limits.md](blueprint-stop-retry-limits.md) | Stopping or retrying a task, a task's token or cost limit |
| [chat.md](chat.md) | `/chat`, the Changes panel |
| [child-runs.md](child-runs.md) | Child runs, mailbox, multi-agent MCP, merging a child's changes into its parent |
| [ci.md](ci.md) | `origin.ci.ts`, the root `verify` script, the web import and docs change checks, the copy of `main` on GitHub |
| [cloud-agent-runs.md](cloud-agent-runs.md) | `/api/v1/runs`, `deepfactory agent`, snapshots, replies, failed runs |
| [code-forges.md](code-forges.md) | GitHub, GitLab or Azure DevOps pull requests |
| [demo.md](demo.md) | `demo/`, API answers the web app reads |
| [factory-versions.md](factory-versions.md) | Which version of the factory a run, reply, retry or child run uses |
| [factory-manager.md](factory-manager.md) | Factory Manager workspaces, manager tools, HMAC role claims, lifecycle wake hooks, `CoordinatorLoop` |
| [guardrails.md](guardrails.md) | Sign-in, roles, secret redaction, a run's budget |
| [harnesses.md](harnesses.md) | Claude Code, Codex, OpenCode, Gemini CLI, Pi, custom and mock agents |
| [home.md](home.md) | `/`, the prompt box and request rows |
| [model-keys.md](model-keys.md) | How agents reach their models, token counts, prices |
| [notifications.md](notifications.md) | Signed outbound webhook notifications, Settings → Notifications, retries/replay, notification secret store |
| [org-factories.md](org-factories.md) | Organization default Factory definitions, team override toggle, effective resolution and Task/Run pinning |
| [remote-clients.md](remote-clients.md) | What the server offers the CLI from another machine: its version, names on answers, the starting commit, `?repo=` |
| [repo-factories.md](repo-factories.md) | Reading a repo's `factory/` folder, its limits and secrets, choosing it for a run, `validate --repo` |
| [run-queue.md](run-queue.md) | `worker.concurrency`, the order in which agents start |
| [run-restart.md](run-restart.md) | What a run outside a Blueprint does after its server stops |
| [sandboxes.md](sandboxes.md) | Docker and local sandboxes, egress, size limits, `deploy/sandbox/` |
| [scoring-and-benchmarks.md](scoring-and-benchmarks.md) | Scorers, LLM judges, benchmarks |
| [settings-and-admin.md](settings-and-admin.md) | `/settings`, the Admin pages, Analytics, redirects from old links |
| [site.md](site.md) | `apps/site/`, the public home page |
| [spec-and-cli.md](spec-and-cli.md) | `packages/spec`, `packages/protocol`, `validate`, `inspect`, `doctor` |
| [stores-and-secrets.md](stores-and-secrets.md) | SQLite and PostgreSQL stores, migrations, artifacts, secrets |
| [web-build-and-docs.md](web-build-and-docs.md) | The HTTP server, `next.config.mjs`, the docs site |
| [webhooks-and-triggers.md](webhooks-and-triggers.md) | Webhooks, cron, PR, Slack and Teams triggers |

Playwright browser tests in `apps/web/e2e/` run with `bun run test:web`. They need Chromium, so they are separate from `verify`.

When you ship or change a feature:

- Update that feature's file. For a new feature, add a file and a row above, in alphabetical order. Keep feature details out of this file, so parallel pull requests don't collide here.
- Add new kinds of checks to the root `verify` script in `package.json`.
