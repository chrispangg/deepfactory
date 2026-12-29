# DeepFactory Agent Guide

DeepFactory is the **open-source, self-hosted Dokploy / Coolify of Warp.dev** — a pluggable software factory runtime and Cloud Agent Run control plane built on the [Open Factory Spec `v0.2.0`](https://github.com/warpdotdev/open-factory-spec).

## Architecture & Runtime Essentials

- **Monorepo:** Bun workspaces (`packages/*`, `apps/*`). Requires **Bun `>= 1.4`** for backend/CLI/tests and **Node.js `>= 22`** for building `apps/web` (Next.js 16 + Fumadocs MDX).
- **Single-port serving model (`4310`):**
  - Default `NEXT_OUTPUT=export` compiles `apps/web` to static files in `apps/web/out` (Control Plane UI + pre-rendered `/docs` + static `/api/search` + `/llms.txt` + `/llms-full.txt`).
  - Bun (`packages/core/src/server.ts`) serves `apps/web/out` alongside `/api/*`, `/api/v1/*`, `/webhooks/*`, and SSE streams (`/api/events/stream`, `/api/v1/runs/:id/stream`) from one container with zero proxy buffering.
  - `NEXT_OUTPUT=standalone` switches `apps/web/next.config.mjs` to standalone Next.js SSR for hosted deployments.
- **Core workspace commands:**
  - `bun run verify` — Full release gate (`typecheck` -> `bun test` -> `build:web` -> `build:cli` -> `build:demo` -> `build:site` -> `docs:check` -> `docs:changed` -> `imports:check` -> `validate:sample` -> `run:sample:mock`).
  - `bun run typecheck` — Workspace `tsc --noEmit` plus `demo`, `apps/site` and `apps/web` `next typegen && tsc --noEmit`.
  - `bun run build:web` — Build default static export (`apps/web/out`). Run `NEXT_OUTPUT=standalone bun run build:web && bun run build:web` after changing `apps/web/next.config.mjs`, docs routes, or API routes.
  - `bun run build:demo` / `serve:demo` / `demo:record` — Build, open or re-record the public browser demo in `demo/`. No normal build or image contains it.
  - `bun run build:site` / `serve:site` — Build or open the public website in `apps/site/`: the home page, with the demo at `/demo` and the docs at `/docs`. Needs `build:web` and `build:demo` first. No image contains it.
  - `bun run docs:check` — Validate all `apps/web/content/docs/**/meta.json` entries (no orphan MDX pages) and internal doc links/anchors (`next-validate-link`).
  - `bun run serve:sample` + `bun run --cwd apps/web dev` — Local backend (`127.0.0.1:4310`) + Next.js dev server (`127.0.0.1:4311`, rewrites `/api/*` and `/webhooks/*` to `DEEPFACTORY_API_URL`).
  - `bun run imports:check` — Check the import rules for `apps/web/src/` below.
  - `bun run docs:changed` — Fail when the branch changes code but no docs page (see the docs contract below).
  - `bun run inspect:sample` — Inspect `examples/sample-factory` workers, runner hashes, Blueprint stages, and scorers.

## `apps/web` Bulletproof React Architecture

Enforce strict unidirectional imports under `apps/web/src/`:

```text
shared (src/components/, src/lib/, src/types/)  -->  features (src/features/<feature>/)  -->  app (src/app/)
```

- **Shared layer** (`src/components/`, `src/lib/`, `src/types/`): reusable UI primitives, API client, Fumadocs loader, shared types. Import only from other shared modules or external packages.
- **Feature layer** (`src/features/<feature>/`): self-contained domain UI and utils (`admin`, `analytics`, `auth`, `benchmarks`, `blueprints`, `changes`, `chat`, `docs`, `requests`, `scores`). Import only from the same feature or `shared`. Never import across features (`src/features/<other>/`) or from `src/app/`; promote cross-cutting code to `shared`.
- **App layer** (`src/app/`): Next.js App Router layouts, routes, route-group `_components/`, and `provider.tsx`. Composes `features` and `shared`.
- **Shared with the CLI:** `apps/cli` imports the files under `exports` in `apps/web/package.json`. Those files, and what they import, use relative imports and no React or browser code.
- **Direct imports only:** Keep zero barrel files (`index.ts` / `index.tsx`) inside `apps/web/src/`.
- **Static-export routing:** Use query parameters (e.g., `/chat?id=...`) rather than unenumerable dynamic route segments for Control Plane deep links.

## Cursor Cloud specific instructions

Cloud agents start with Bun, the packages, Playwright's Chromium, Docker with the sandbox image, and PostgreSQL 16 installed (`.cursor/cloud-agent/install.sh`) and running (`.cursor/cloud-agent/services.sh`, installed as `specfoundry-services`).

- **Turn on the PostgreSQL and Docker tests** in each shell before `bun run verify` or `bun test`: `source ~/.specfoundry-services.env`. Without it they are skipped.
- **Just after boot, wait for that file** before you start anything by hand. It usually appears within 10 seconds, or about 40 if Docker fails: `timeout 45 bash -c 'until [ -f ~/.specfoundry-services.env ]; do sleep 1; done'`.
- **If it is still missing or sets only one variable,** run `specfoundry-services`. It starts what is down and says what failed. If Docker still doesn't start, say in your report that its tests were skipped.
- **Before the browser tests** (`bun run test:web`), run `bun run build:web && bun run build:demo`, which takes about 30 seconds. A new machine has neither.
- **After changing `bun.lock` or `deploy/sandbox`,** or checking out a branch that does, run `bash .cursor/cloud-agent/install.sh && specfoundry-services`.

## Skills

- **Verify changes / complete a slice / before commit or push:** read `.cursor/skills/verify/SKILL.md`, then the feature files next to it that match your change.
- **Author or edit Fumadocs pages, navigation, search, or docs config:** read `.cursor/skills/fumadocs/SKILL.md` and run `npx @fumadocs/cli@latest agent` inside `apps/web` instead of relying on memory.
- **Submit work to a DeepFactory server / check runs / manage board tasks from a local checkout:** read `.cursor/skills/factory/SKILL.md` and use `bun scripts/factory-agent.ts` (Claude Code also discovers `.claude/skills/factory/SKILL.md`).

## Mandatory "Docs-with-Every-Feature-Release" Contract

**Rule:** Every feature release, slice, CLI command or flag, REST/SSE/webhook/auth endpoint, `runtime.yaml` key, environment variable, Open Factory Spec capability, Control Plane view, Docker/deployment change, or protocol/adapter/plugin change **MUST** update the corresponding Fumadocs MDX pages under `apps/web/content/docs/` in the **same PR/release**. No user-facing or developer-facing change is complete until its docs ship with it.

`bun run docs:changed` checks this on every pull request, and names the pages from the table below. It can't tell whether you changed the right page, so check that yourself. If users and developers won't notice the change, give the reason in any commit message on the branch:

```bash
git commit --allow-empty -m "No docs needed: <reason>"
```

### Code-Surface to Docs-Page Mapping

Paths in the right column are under `apps/web/content/docs/`:

| Code Surface Changed | Required Docs Pages (under `apps/web/content/docs/`) |
|---|---|
| `apps/cli/src/` (commands, flags, exit codes) | `(user-guide)/reference/cli.mdx`, `(user-guide)/quickstart.mdx`, `(user-guide)/foundry-config/validation-and-inspection.mdx` |
| `packages/core/src/server.ts`, `packages/core/src/platform-api.ts`, `packages/core/src/auth-guardrails.ts` (REST, SSE, auth/RBAC, redaction, budgets) | `(user-guide)/reference/rest-api.mdx`, `self-hosting/security-and-networking.mdx` |
| `packages/core/src/runtime-config.ts`, `apps/cli/src/runtime.ts`, `examples/runtime.*.yaml`, `.env.example` | `self-hosting/runtime-yaml.mdx`, `(user-guide)/reference/environment-variables.mdx` |
| `packages/spec/` (Open Factory Spec `v0.2.0` schemas, parser, compiler, inheritance) | `(user-guide)/concepts/open-factory-spec.mdx`, `(user-guide)/foundry-config/factory-yaml.mdx`, `(user-guide)/foundry-config/validation-and-inspection.mdx` |
| `packages/core/src/repo-factor*.ts`, `packages/core/src/repo-secrets.ts`, `apps/cli/src/check-repo.ts`, `apps/cli/src/repo-secrets.ts` (a repo's own factory, its limits and secrets) | `(user-guide)/foundry-config/repo-factories.mdx`, `self-hosting/security-and-networking.mdx`, `(user-guide)/foundry-config/validation-and-inspection.mdx`, `(user-guide)/reference/cli.mdx` |
| `packages/core/src/cloud-agent-runner.ts`, `packages/core/src/workspace-snapshot.ts`, `packages/core/src/code-forge.ts`, `packages/core/src/code-forges-enterprise.ts` | `(user-guide)/concepts/cloud-agent-runs.mdx`, `(user-guide)/cloud-runs/launching-runs.mdx`, `(user-guide)/cloud-runs/live-streaming-and-diffs.mdx`, `(user-guide)/cloud-runs/followups-and-cancellation.mdx`, `(user-guide)/cloud-runs/pull-request-delivery.mdx` |
| `packages/core/src/multi-agent-mcp.ts` (child spawning, mailbox, MCP bridge) | `(user-guide)/cloud-runs/multi-agent-orchestration.mdx`, `(user-guide)/reference/rest-api.mdx` |
| `packages/core/src/orchestrator.ts`, `packages/core/src/parallel-stages.ts`, `packages/core/src/evaluator.ts`, `packages/core/src/checkpoint.ts` (Blueprints, scopes, gates) | `(user-guide)/concepts/blueprints-and-gates.mdx`, `(user-guide)/foundry-config/blueprints.mdx` |
| `packages/core/src/webhook-ingress.ts`, `packages/core/src/automation-dispatcher.ts`, `packages/core/src/cron.ts`, `packages/core/src/interactive-triggers.ts` | `(user-guide)/foundry-config/automations-and-webhooks.mdx`, `(user-guide)/reference/rest-api.mdx` |
| `packages/core/src/scorer-engine.ts`, `packages/core/src/llm-judge.ts`, `packages/core/src/benchmark-engine.ts` | `(user-guide)/foundry-config/scorers-and-benchmarks.mdx`, `(user-guide)/reference/rest-api.mdx` |
| `packages/core/src/custom-harnesses.ts`, `packages/core/src/pi-harness.ts`, `packages/core/src/hooks-staging.ts`, `packages/adapter-harness-*` | `(user-guide)/foundry-config/workers-and-harnesses.mdx`, `developers/plugins/harness-adapter.mdx` |
| `packages/adapter-sandbox-docker/` (`EgressProxy`, `RepoMirrorCache`, Docker/local sandboxes) | `(user-guide)/foundry-config/runners-and-sandboxes.mdx`, `self-hosting/security-and-networking.mdx`, `developers/plugins/sandbox-provider.mdx` |
| `docker-compose.dind.yml` | `self-hosting/docker-compose.mdx`, `self-hosting/security-and-networking.mdx` |
| `packages/protocol/` (7 ports, `NormalizedEvent`, conformance suites) | `developers/protocol-ports.mdx`, `developers/plugins/overview.mdx`, `developers/plugins/conformance-testing.mdx` |
| `packages/adapter-store-drizzle/`, `packages/adapter-secrets-env/`, `packages/adapter-azure/` | `developers/plugins/state-artifact-secrets.mdx`, `developers/plugins/code-forge-and-notifiers.mdx`, `developers/plugins/sandbox-provider.mdx`, `self-hosting/azure-aca-hybrid.mdx` |
| `apps/web/src/` (Control Plane views, Server factory, Repo secrets, Spend Analytics, Auth Gate) | `(user-guide)/foundry-config/studio-and-analytics.mdx`, `developers/extending-control-plane.mdx`, `(user-guide)/index.mdx` |
| `Dockerfile`, `docker-compose.yml`, `deploy/docker/entrypoint.sh`, `deploy/dokploy/docker-compose.azure-aca.yml`, `deploy/azure-aca/main.bicep` | `self-hosting/index.mdx`, `self-hosting/docker-compose.mdx`, `self-hosting/dokploy-and-coolify.mdx`, `self-hosting/azure-aca-hybrid.mdx`, `self-hosting/security-and-networking.mdx` |
| `demo/`, `apps/site/` | `developers/contributing.mdx` |
| `package.json`, `apps/web/package.json`, `apps/web/next.config.mjs`, `apps/web/scripts/check-*.mjs`, `origin.ci.ts`, `.github/workflows/ci.yml`, `scripts/github-sync.sh` | `developers/contributing.mdx`, `developers/index.mdx`, `developers/extending-control-plane.mdx` |

### MDX Authoring Rules

- Set `title` and `description` in YAML frontmatter; omit a duplicate `# Title` heading in the body.
- Register every added or renamed MDX file in its folder's `meta.json` `pages` array (unregistered files fail `bun run docs:check`).
- Use root-relative internal links (e.g., `/docs/reference/cli`, `/docs/self-hosting/runtime-yaml`).
- Wrap literal `<` or `{` in inline code (e.g., `` `/api/v1/runs/{id}` ``) so MDX does not parse them as JSX.

### Mandatory Verification & Release Checklist

Every PR/release must pass all checks before completion:

1. **Docs structural lint:** run `npx @fumadocs/cli@latest agent` inside `apps/web` and resolve any warnings.
2. **Docs link & tree check:** run `bun run docs:check` (zero broken links, zero broken anchors, zero orphan MDX files unregistered in `meta.json`).
3. **Full verification gate:** run `bun run verify` (typecheck + `next typegen` + all tests + static export `apps/web/out` + the CLI as one file + the browser demo + `docs:check` + `docs:changed` + `imports:check` + sample validation + mock smoke run).
4. **Standalone check (when touching `apps/web/next.config.mjs`, docs routing, or API routes):** run `NEXT_OUTPUT=standalone bun run build:web` and then rebuild the default static export with `bun run build:web`.
5. **Release alignment:** keep `README.md` (highlights, quickstart, package map), release/slice notes, and the matching feature file in `.cursor/skills/verify/` aligned with shipped behavior.
