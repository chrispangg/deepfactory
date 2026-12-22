# SpecFoundry — Open Factory Runtime

An open-source, pluggable runtime and control plane for the [Open Factory Spec (`v0.2.0`)](https://github.com/warpdotdev/open-factory-spec).

Run the exact same declarative software factory (`factory.yaml`, `workers/`, `runners/`, `automations/`, `scorers/`) **locally with Docker and SQLite**, or deploy it to cloud infrastructure such as **Azure Container Apps + ACA Dynamic Sessions (Sandboxes)**, Kubernetes, or custom self-hosted microVM fleets — with pluggable coding harnesses (`claude-code`, `codex`, and community adapters).

## Quickstart (Docker Compose / Self-Hosted)

Host the full SpecFoundry stack (Control Plane API + Web UI + PostgreSQL + Docker sandboxes) with one command:

```bash
cp .env.example .env
docker compose up --build
```

Open `http://localhost:4310` for the Web Control Plane (and `http://localhost:4310/api/health` for provider/DB health).

- **Zero-key first boot:** `SPECFOUNDRY_HARNESS` defaults to `mock` so you can test Blueprints, Human Gates, and Scorers immediately. Set `SPECFOUNDRY_HARNESS=auto` (plus `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY` in `.env`) to run each worker's configured harness (`claude-code`, `codex`, etc.).
- **Bring your own factory:** Set `SPECFOUNDRY_FACTORY_HOST_DIR=/path/to/your-factory` to mount your own Open Factory Spec `v0.2.0` repository read-only at `/factory`.
- **Dokploy (all-in-one VPS):** Point a Dokploy Compose service at this repo with `Compose Path = docker-compose.yml` and attach your domain to `control-plane` port `4310`. PostgreSQL schema migrations run automatically on startup, and sibling Docker sandboxes connect over isolated `--internal` networks directly to the Control Plane's `EgressProxy`.
- **Dokploy + Azure Container Apps Sandboxes (hybrid):** Use `Compose Path = deploy/dokploy/docker-compose.azure-aca.yml` (uses `examples/runtime.dokploy-azure-aca.yaml`, zero Docker socket mount) and set `ACA_SESSION_POOL_ENDPOINT`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`.
- **Optional isolated Docker-in-Docker (`dind`):** Run `DOCKER_HOST=tcp://dind:2375 SPECFOUNDRY_DOCKER_INTERNAL_NETWORK=false SPECFOUNDRY_DOCKER_PROXY_HOST=control-plane docker compose --profile dind up --build` to avoid sharing the host Docker socket.

## Quickstart (Local)

Requires [Bun](https://bun.sh) `>= 1.2`.

```bash
bun install
bun run verify
bun run inspect:sample
```

CLI usage against any Open Factory Spec `v0.2.0` directory:

```bash
bun run apps/cli/src/index.ts validate examples/sample-factory
bun run apps/cli/src/index.ts inspect examples/sample-factory --worker implementer
bun run apps/cli/src/index.ts run "Add database schema migration" examples/sample-factory --harness mock --sandbox local
bun run apps/cli/src/index.ts agent run "Audit retry handling" examples/sample-factory --repo owner/repo --branch main --harness mock --sandbox local
bun run apps/cli/src/index.ts agent list examples/sample-factory
bun run apps/cli/src/index.ts agent followup <run-id> "Add regression tests" examples/sample-factory --harness mock --sandbox local
bun run apps/cli/src/index.ts agent diff <run-id> examples/sample-factory
bun run apps/cli/src/index.ts gate list examples/sample-factory
bun run apps/cli/src/index.ts gate respond <gate-id> --answer approved --dir examples/sample-factory --harness mock --sandbox local
bun run apps/cli/src/index.ts runs examples/sample-factory
bun run apps/cli/src/index.ts scores examples/sample-factory
bun run apps/cli/src/index.ts trigger issue-intake examples/sample-factory --harness mock --sandbox local
bun run apps/cli/src/index.ts runners build examples/sample-factory --registry acme.azurecr.io --push --dry-run
bun run apps/cli/src/index.ts serve examples/sample-factory --harness mock --sandbox local
bun run apps/cli/src/index.ts doctor examples/sample-factory --runtime examples/runtime.local.yaml
```

## Architecture & Master Plan

- **[Master Architecture & v1 Design Document (`docs/DESIGN.md`)](./docs/DESIGN.md)** — UX journeys, C4 diagrams, Open Factory Spec `v0.2.0` compliance matrix, the 6 pluggable provider interfaces, explicit DB Blueprint FSM, caching strategy, Azure Container Apps reference profile, Rust `runnerd` extraction seam, and Slice 1–6 build plan.
- **[Cloud Agent Runs Architecture & API Spec (`docs/CLOUD_AGENT_RUNS.md`)](./docs/CLOUD_AGENT_RUNS.md)** — Design for incorporating first-class standalone & factory Cloud Agent Runs (async worker pool, repo hydration, workspace snapshot follow-ups, cancel/interrupt, PR delivery, and Runs Web UI — Slices 7–10).
- **[Verification Skill (`.cursor/skills/verify/SKILL.md`)](./.cursor/skills/verify/SKILL.md)** — Living verification checklist updated with each slice.

## Current Workspace Packages

- `packages/spec` (`@specfoundry/spec`) — Bundled Open Factory Spec `v0.2.0` JSON Schemas, YAML/frontmatter parser, semantic validator, inheritance flattener, and deterministic `CompiledFactory` IR compiler.
- `packages/protocol` (`@specfoundry/protocol`) — The 6 pluggable provider ports (`SandboxProvider`, `HarnessAdapter`, `ArtifactStore`, `StateStore`, `SecretProvider`, `GateNotifier` / `TriggerIngress`), `NormalizedEvent` schema, and reusable provider conformance test suites.
- `packages/adapter-sandbox-docker` (`@specfoundry/adapter-sandbox-docker`) — `DockerSandboxProvider` (derived runner image caching, `--internal` network + HTTP/HTTPS `CONNECT` `EgressProxy`, `RepoMirrorCache` bare Git mirror, tar file staging) and `LocalSandboxProvider`.
- `packages/adapter-harness-{claude,codex,mock}` — Pluggable coding CLI `HarnessAdapter`s with deterministic file staging and `NormalizedEvent` NDJSON parsing.
- `packages/adapter-secrets-env` (`@specfoundry/adapter-secrets-env`) — Environment & `.env.secrets` `SecretProvider`.
- `packages/adapter-store-drizzle` (`@specfoundry/adapter-store-drizzle`) — Drizzle SQLite (`SqliteStateStore`) & multi-replica PostgreSQL (`PgStateStore` with `FOR UPDATE SKIP LOCKED` + `NOTIFY`, DDL migrations) + `LocalFsArtifactStore`.
- `packages/adapter-azure` (`@specfoundry/adapter-azure`) — Azure Container Apps cloud profile (`AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, `ManagedIdentityTokenProvider`).
- `packages/core` (`@specfoundry/core`) — Pure-domain `BlueprintOrchestrator` FSM, `CloudAgentRunEngine` & async `RunWorkerPool`, `WorkspaceSnapshotBundle` v2 git hydration & diff capture, `GitHubCodeForgeAdapter` (opt-in PR delivery), stateless `ArtifactStore` gate checkpoint/resume, `DeterministicBlueprintEvaluator`, `ScorerEngine`, Webhook/GitHub ingress authenticator, UTC `CronScheduler`, `AutomationDispatcher`, `runtime.yaml` loader, and Control Plane HTTP + SSE server (`/api/*` and `/api/v1/runs/*`).
- `apps/cli` (`@specfoundry/cli`) — `validate`, `inspect`, `run`, `agent <run|list|logs|diff|followup|cancel>`, `gate list`, `gate respond`, `runs`, `scores`, `trigger`, `runners build`, `serve`, and `doctor` commands.
- `apps/web` (`@specfoundry/web`) — React + Vite + Tailwind + shadcn/ui + React Flow Web Control Plane (**Cloud Runs** live conversation / diff / follow-up workspace, interactive Blueprint DAG, Stage Inspector & transcript stream, Human Gate Inbox, Score Explorer).
- `examples/` — Complete valid `v0.2.0` reference factory (`examples/sample-factory`) plus swappable runtime profiles (`runtime.local.yaml`, `runtime.docker-compose.yaml`, `runtime.dokploy-azure-aca.yaml`, and `runtime.azure-aca.yaml`).
- `Dockerfile`, `docker-compose.yml`, `.env.example`, `deploy/dokploy/docker-compose.azure-aca.yml` — Multi-stage container build and Compose stacks for local self-hosting, Dokploy VPS (all-in-one Docker sandboxes or optional DinD), and hybrid Dokploy Control Plane + Azure ACA Dynamic Sessions.
- `deploy/azure-aca/main.bicep` — Reference Azure Container Apps + ACA Dynamic Sessions + PostgreSQL Flexible Server + Key Vault + Blob Storage Bicep template.

## v1 Build Sequence

- [x] **Slice 1:** Bun monorepo, `packages/spec`, `packages/protocol` + conformance suites, `examples/sample-factory`, `apps/cli`, and `.cursor/skills/verify/SKILL.md`.
- [x] **Slice 2:** Local Docker `SandboxProvider` (cached runner layers, bare-repo mirror, `networkPolicy` egress proxy) + `LocalSandboxProvider` + `claude-code`, `codex`, and `mock` `HarnessAdapter`s + `EnvSecretProvider` + single-worker CLI `run`.
- [x] **Slice 3:** Explicit DB Blueprint FSM (`packages/core`), SQLite + Postgres Drizzle schemas & `LocalFsArtifactStore` (`packages/adapter-store-drizzle`), nested scopes, same-worker `--resume`, stateless human gate checkpoint/resume, post-run `ScorerEngine`, and CLI `run` / `gate` / `runs` / `scores`.
- [x] **Slice 4:** Local Web Control Plane (`specfoundry serve` + `apps/web`) with Control Plane HTTP + SSE API, React Flow Blueprint visualizer, Stage Inspector, Gate Inbox, and Score Explorer.
- [x] **Slice 5:** `webhooks/<name>.yaml` authentication (`token`, `url-token`, `signature`), durable delivery-ID idempotency, GitHub event ingress (`POST /webhooks/github`), AND-combined filter predicates, 5-field UTC `CronScheduler`, `AutomationDispatcher`, and CLI `trigger`.
- [x] **Slice 6:** Cloud & Azure Container Apps reference profile (`PgStateStore` with `FOR UPDATE SKIP LOCKED`, `packages/adapter-azure`, `runtime.yaml` profiles, `deploy/azure-aca/main.bicep`, `specfoundry runners build`) — **v1 complete**.
- [x] **Slices 7 & 8:** First-class **Cloud Agent Runs** — durable `runs` + `run_messages` schema (SQLite & Postgres `0003`), async `RunWorkerPool`, `AbortSignal` cooperative cancellation across sandbox providers, git workspace hydration + `WorkspaceSnapshotBundle` v2 diff capture & seamless post-completion follow-ups, opt-in GitHub PR delivery (`autoCreatePr` / `--pr`), `/api/v1/runs` HTTP + SSE API, `specfoundry agent` CLI, and **Cloud Runs** Web UI tab.
- [x] **Slices 9 & 10:** Live **LLM Blueprint Evaluator & Scorer Judge** (`AnthropicMessagesClient`, `OpenAIChatClient`, `LlmBlueprintEvaluator`, `LlmScorerJudge`, on-demand `POST /api/v1/runs/:id/score`), **Multi-Agent Orchestration** (`parentRunId`, `spawnableBy` enforcement, durable `run_mailbox`, `specfoundry agent spawn|mailbox`), and **Benchmark Suite Execution Engine** (`BenchmarkEngine` matrix trials, `/api/v1/benchmarks`, `specfoundry benchmark list|run`, and **Benchmarks** Web UI matrix tab).
- [x] **Unified Orchestrator + In-Sandbox Multi-Agent MCP Bridge:** `BlueprintOrchestrator` unified onto `CloudAgentRunEngine` (git repo hydration, cross-stage diff snapshots, `/api/v1/runs/:id/diff`, and cancellation on Blueprint stages), plus Streamable HTTP MCP server (`POST /api/v1/mcp/multi-agent`) with HMAC run-scoped tokens automatically injected into sandboxed harnesses (`spawn_child_run`, `wait_for_children`, `list_child_runs`, `get_child_run`, `send_mailbox_message`, `read_mailbox`).
