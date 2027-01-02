<div align="center">

<img src="./docs/assets/brand-mark.svg" alt="DeepFactory mark" width="44" height="44" />

# DeepFactory

**Self-hosted software factory runtime and Cloud Agent Run control plane.**

Built on [Open Factory Spec `v0.2.0`](https://github.com/warpdotdev/open-factory-spec). Agents plan, build, check, and open pull requests on your own server — and stop when it's your call.

[![Open Factory Spec v0.2.0](https://img.shields.io/badge/Open_Factory_Spec-v0.2.0-0a0a0a?style=flat-square&labelColor=27272a)](./apps/web/content/docs/(user-guide)/concepts/spec-support.mdx)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-0a0a0a?style=flat-square&labelColor=27272a)](./LICENSE)
[![Runtime: Bun >= 1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-0a0a0a?style=flat-square&labelColor=27272a)](https://bun.sh)
[![Control Plane: port 4310](https://img.shields.io/badge/Control_Plane-port_4310-ff4b2b?style=flat-square&labelColor=0a0a0a)](#5-minute-quickstart)

[Quickstart](#5-minute-quickstart) · [Control Plane](#control-plane) · [How It Works](#how-it-works) · [Capabilities](#capabilities) · [Documentation](#documentation) · [Packages](#workspace-packages)

<br />

<img src="./docs/assets/factory-hero.gif" alt="DeepFactory animated 3D factory: work moves through Plan, pauses at a human approval gate, then continues through Build, Check, and Hand off to open a pull request" width="100%" />

<sub>Plan → human approval gate → build → check → pull request. Finished stages are saved; nothing runs while a task waits for you.</sub>

</div>

---

DeepFactory runs the exact same declarative GitOps factory (`factory.yaml`, `workers/`, `runners/`, `stages/`, `automations/`, `webhooks/`, `scorers/`, `benchmarks/`) locally with SQLite, on a single VPS with **Docker Compose**, **Dokploy**, or **Coolify**, or in hybrid cloud on **Azure Container Apps Dynamic Sessions** — with pluggable coding harnesses (`claude-code`, `codex`, `opencode`, `gemini-cli`, `pi`, `mock`, and custom CLIs).

## Control Plane

In **Settings → Budgets & Limits**, instance admins can adjust Agent Run and Blueprint Run defaults and repo factory ceilings without restarting workers. Positive deployment limits stay locked. See **Details** in a run for cached and uncached input, output and cost when reported.

A single container on port `4310` serves the REST API, SSE streams, Next.js 16 Control Plane UI, and offline-searchable Fumadocs documentation (`/docs`, `/llms.txt`, `/api/search`).

**Simple** opens a Runs inbox on phones and touch tablets. Review approvals, follow a conversation or open a task or document from a short list. **Advanced** keeps the launch form, Runs sidebar and resizable review pane at hand on desktop. Choose either view or **Auto** from the view menu. Both share sessions, drafts, approvals and changes. See [DESIGN.md](./DESIGN.md) for the interface conventions.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/control-plane-home-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/control-plane-home-light.png" />
  <img src="./docs/assets/control-plane-home-dark.png" alt="DeepFactory Control Plane home view showing prompt launcher, Needs you approval gates, PR review queue, and Working multi-agent runs" width="100%" />
</picture>
<p align="center"><sub><b>Run Queue & Approval Gates (<code>/</code>)</b> — launch standalone runs or Blueprints, answer <b>Needs you</b> gates, and monitor live multi-agent work across harnesses.</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/run-detail-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/run-detail-light.png" />
  <img src="./docs/assets/run-detail-dark.png" alt="DeepFactory run detail view with staged chat transcript, stateless human approval gate, and side-by-side file diffs" width="100%" />
</picture>
<p align="center"><sub><b>Live Chat, Stateless Gate & Inline Diff (<code>/chat?id=...</code>)</b> — read each stage as chat, inspect grouped diffs, approve, revise, or reply.</sub></p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/run-blueprint-dark.png" alt="Pinned Blueprint DAG inside a run showing Triage, Spec approval gate, Implement, and Handoff stages" width="100%" />
      <p align="center"><sub><b>Pinned Blueprint DAG</b> — inspect the exact stages, conditional edges, worker config, and approval gates pinned when a run started.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/run-factory-files-light.png" alt="Factory files viewer inside a run showing factory.yaml, stages, workers, scorers, and webhooks" width="100%" />
      <p align="center"><sub><b>In-Run Factory Files</b> — browse pinned <code>factory/</code> files, edit repo-owned factories with live v0.2.0 validation, and open a PR.</sub></p>
    </td>
  </tr>
</table>

## How It Works

```mermaid
flowchart TB
    subgraph In["Triggers & Factory"]
        direction LR
        T["Triggers<br/>Web UI · deepfactory send · /deepfactory<br/>Slack · Teams · Webhooks · Cron"]
        F["Repo factory/ or Server Factory<br/>Open Factory Spec v0.2.0 · pinned SHA"]
    end

    subgraph BP["Blueprint Orchestrator (SQLite / PostgreSQL)"]
        direction LR
        S1["Plan / Triage"] --> G{"Human Gate<br/>(zero idle sandbox)"}
        G -- "revise" --> S1
        G -- "approved" --> P["Parallel Stages<br/>x-deepfactory.parallel"]
        P --> S2["Check / Handoff"]
    end

    subgraph Exec["Isolated Sandboxes"]
        direction LR
        SB["Docker · DinD · Azure ACA<br/>EgressProxy allowlist<br/>CPU · RAM · disk · spend caps"]
        H["Claude Code · Codex · OpenCode<br/>Gemini CLI · Pi · Custom CLIs<br/>Multi-Agent MCP Bridge"]
        SB <--> H
    end

    subgraph Out["Delivery & Analytics"]
        direction LR
        PR["Single Merged Pull Request<br/>GitHub · GitLab · Azure DevOps"]
        AN["LLM Scorers · Benchmarks<br/>Token & USD Spend Analytics"]
    end

    In --> BP
    BP <--> Exec
    BP --> Out
```

1. **Declarative factory, swappable runtime.** Portable workflow definitions live in Git (`factory.yaml` + `workers/`, `runners/`, `stages/`), while infrastructure bindings live separately in [`runtime.yaml`](./apps/web/content/docs/self-hosting/runtime-yaml.mdx).
2. **Work that moves itself — until it needs you.** Multi-stage Blueprints persist every finished stage in SQLite or PostgreSQL, route conditionally between stages, run independent stages in parallel, and release sandboxes completely while waiting on a human approval gate.
3. **Bounded, isolated execution.** Every turn runs inside a sandbox with an `EgressProxy` domain allowlist, server-held provider keys, secret redaction before persistence/SSE broadcast, and server-counted token and USD caps.

## Capabilities

- **Per-Repo Factories & Live In-Run Editing** — Put a `factory/` folder on a repository's default branch and runs on that repo use its own workers and Blueprint automatically, pinned to the default-branch commit SHA and bounded by server-enforced sandbox, host, secret, and daily spend caps. Operators and admins can edit a repo's `factory/` files directly inside a run with live `v0.2.0` validation, automatic 3-way merge, and one-click PR creation. ([Repo Factories](./apps/web/content/docs/(user-guide)/foundry-config/repo-factories.mdx))
- **Durable Blueprints, Parallel Stages & Stateless Gates** — Run database-backed multi-stage DAGs with nested scopes, LLM or deterministic routing evaluators, same-worker session continuity, parallel stage groups (`x-deepfactory.parallel`) merged into one pull request, configurable loop limits (`DEEPFACTORY_BLUEPRINT_MAX_STEPS`), crash recovery without repeating finished stages, and zero-idle-sandbox approval gates. ([Blueprints & Gates](./apps/web/content/docs/(user-guide)/concepts/blueprints-and-gates.mdx))
- **Pluggable Multi-Harness & Multi-Agent Runtime** — Mix `claude-code`, `codex`, `opencode`, `gemini-cli`, `pi`, `mock`, and custom CLI harnesses across workers in the same Blueprint. Every sandbox receives a run-scoped Streamable HTTP MCP bridge (`POST /api/v1/mcp/multi-agent`) so agents can spawn `spawnableBy` child runs, wait on results, exchange durable `run_mailbox` messages, or use **in-sandbox subagents** (`spawn_subagent`) that share the parent run's sandbox, working tree and budget with immediate file edits and compressed results. ([Workers & Harnesses](./apps/web/content/docs/(user-guide)/foundry-config/workers-and-harnesses.mdx) · [Multi-Agent Orchestration](./apps/web/content/docs/(user-guide)/cloud-runs/multi-agent-orchestration.mdx))
- **Dynamic Workflows** — A root standalone `foreman` Agent Run can plan run-scoped dynamic workers and a deterministic strategy script (`run_workflow`) that fans out separate child Agent Runs for review, verification, classification, or bounded fix-until-pass loops, with optional validated structured output and ordered workspace applies. Each terminal step or job is saved with its replay event in one transaction. The chat opens on **Main chat**. Workflows and Blueprints share a searchable **Sessions** list, a **Timeline** and a **Workflow map**. Open a step to read its transcript, inspect its changes and return to the root run for PR delivery. ([Dynamic Workflows](./apps/web/content/docs/(user-guide)/cloud-runs/multi-agent-orchestration.mdx#dynamic-workflows))
- **Control Plane + Single-File `deepfactory` CLI** — Launch and follow runs from the Web UI (chat or terminal view, grouped file diffs, multi-turn follow-ups, cooperative cancellation), REST, GitHub PR comments (`/deepfactory`), Slack, Microsoft Teams, webhooks, cron, or your terminal (`deepfactory send`, `approve`, `revise`, `reply`, `stop`). Manage Factories, board Tasks, unified Agent/Blueprint Runs, the Factory Library, human gates, and one-call `inbox`/`factory status` views remotely with Factory-scoped keys, JSON/jq, cursor pagination, idempotency keys, and `--exit-codes=agent` (`deepfactory factory`, `task`, `runs`, `blueprint`, `library`, `gate`, `inbox`). Install the bundled CLI-first coordinator skill into Claude Code, Codex, Cursor, or Pi/`.agents` with `deepfactory setup`, and print the version-matched agent reference with `deepfactory docs agents`. Build `dist/deepfactory` as a single self-contained binary with zero runtime dependencies. ([CLI Reference](./apps/web/content/docs/(user-guide)/reference/cli.mdx))
- **Outbound Webhook Notifications** — Per-Factory signed outbound webhook subscriptions in **Settings → Notifications** (`/settings/notifications`): T3 Code webhook tasks, Microsoft Teams Adaptive Cards, or generic JSON. Specific event payloads with stable `action`, bounded redacted `summary`, and per-event details (run transition/PR/diff/cost, task status, gate/question text, library provenance), HMAC-SHA256 signatures, SSRF-checked destinations, encrypted signing secrets, retries with backoff (`10s`–`1h`, max 6 attempts), delivery log, and replay. ([Automations & Webhooks](./apps/web/content/docs/(user-guide)/foundry-config/automations-and-webhooks.mdx) · [REST API](./apps/web/content/docs/(user-guide)/reference/rest-api.mdx))
- **Security, Tenancy, Repo Secrets & Spend Analytics** — Instance → Organizations → Teams → Factories tenancy with explicit Factory membership ACLs (`owner`/`manager`/`approver`/`viewer`), private-by-default Factories with optional organizations/teams (no mandatory or auto-created Personal Factory; users can start with zero Factories), sidebar Factories switching, **Factories & access** (`/settings/factories`) org/team/Factory/member/invite management plus organization default Factory definitions, **Allow teams to override** toggle and team override editors with effective-definition resolution pinned on Tasks/Runs, private per-user Factory Manager chat/context, scoped one-time invitations (email match, expiry, revocation, regenerate), and instance admin separation (no implicit Factory content access). Better Auth accounts (Google/GitHub OAuth + email/password) with invitation-only onboarding, personal hashed API keys, first-admin bootstrap and sessions, plus optional static/factory-scoped keys mapped to the same capability matrix with human-gate separation and RBAC (`admin`, `member`, legacy `operator`, read-only `viewer`), `Sec-Fetch-Site` CSRF protection, provider API keys managed in **Settings → Providers** (encrypted at rest, env vars as optional fallbacks), write-only per-repo secrets (`/settings/admin/secrets`), `EgressProxy` `networkPolicy` enforcement, server-counted token/USD budget caps per run and per Blueprint task, LLM rubric scorers, benchmark matrices, and spend analytics (`/settings/admin/analytics`). ([Security & Networking](./apps/web/content/docs/self-hosting/security-and-networking.mdx) · [Organizations, Teams & Factory Membership](./apps/web/content/docs/(user-guide)/foundry-config/organizations-and-teams.mdx) · [Admin & Analytics](./apps/web/content/docs/(user-guide)/foundry-config/studio-and-analytics.mdx))
- **Strict Open Factory Spec `v0.2.0` Conformance** — Bundles the published `v0.2.0` JSON Schemas verbatim and fails closed with clear compile diagnostics on unsupported fields instead of silently ignoring them. ([Spec Support Matrix](./apps/web/content/docs/(user-guide)/concepts/spec-support.mdx))

## 5-Minute Quickstart

### Docker Compose (Recommended)

Requires Docker Engine with Docker Compose v2.

```bash
git clone https://github.com/chrispangg/deepfactory.git deepfactory
cd deepfactory
cp .env.example .env
docker compose up --build
```

The first start builds the default sandbox image (`deepfactory-agents:3`, ~3 GB, containing Bun, Playwright Chromium, Claude Code, Codex, Gemini CLI, OpenCode, and Pi), mounts the repo's self-hosting [`factory/`](./factory/factory.yaml) (with the Factory Manager enabled and `chrispangg/deepfactory` preconfigured as a selectable repository), runs PostgreSQL 16 migrations automatically, and opens with a first-admin setup screen (no generated admin key; sign-in uses Better Auth accounts with Google/GitHub OAuth or email + password, then invite-only registration). The `sandbox-image` builder container exits once the image is built.

- **Control Plane UI:** `http://localhost:4310` (choose **New run** to open the prompt in Simple)
- **Integrated Docs:** `http://localhost:4310/docs`
- **Health Check:** `http://localhost:4310/api/health`

`DEEPFACTORY_HARNESS` defaults to `auto`, and the first boot with no provider keys runs the built-in practice agent (`mock`) so you can test runs, Blueprints, gates, scorers, repo secrets, and analytics immediately. To run real coding agents, sign in (first account becomes admin), invite your team from **Settings → Users**, create personal API keys under **Settings → Account**, and add the provider keys you use in **Settings → Providers** (`/settings/admin/providers`): keys are stored encrypted on the server and take effect on the next run with no restart and no redeploy. The optional `.env` route still works as a fallback — set the keys there and restart:

```bash
# In .env (optional — a key saved in Settings → Providers wins):
# DEEPFACTORY_HARNESS=auto
# DEEPSEEK_API_KEY=sk-...   # used by the default factory/ (Pi + DeepSeek Flash on the DeepSeek API)
docker compose up -d
```

#### Self-Hosting Topologies

| Topology | How to Run | Guide |
| --- | --- | --- |
| **All-in-one VPS (Compose / Dokploy / Coolify)** | Point Compose at `docker-compose.yml`, expose port `4310` behind HTTPS, mount your factory via `DEEPFACTORY_FACTORY_HOST_DIR` | [Docker Compose](./apps/web/content/docs/self-hosting/docker-compose.mdx) · [Dokploy & Coolify](./apps/web/content/docs/self-hosting/dokploy-and-coolify.mdx) |
| **Docker-in-Docker (isolated daemon)** | `docker compose -f docker-compose.yml -f docker-compose.dind.yml up --build` | [Docker-in-Docker](./apps/web/content/docs/self-hosting/docker-compose.mdx) |
| **Hybrid VPS + Azure ACA Sandboxes (no Docker socket)** | `deploy/dokploy/docker-compose.azure-aca.yml` + `examples/runtime.dokploy-azure-aca.yaml` | [Azure ACA Hybrid](./apps/web/content/docs/self-hosting/azure-aca-hybrid.mdx) |

### Local Bun CLI & Sending Work from Your Repo

Requires [Bun](https://bun.sh) `>= 1.4` and Node.js `>= 22` (for building the Next.js 16 Web UI and Fumadocs docs).

```bash
bun install
bun run build:web
bun run serve -- --sandbox local
```

Running `deepfactory serve` (or `bun run serve`) from a repository checkout automatically loads the root [`factory/`](./factory/factory.yaml) and [`factory/runtime.yaml`](./factory/runtime.yaml) with the Factory Manager enabled and `chrispangg/deepfactory` ready to select in the repo picker. Explicit `--factory-dir <dir>` (or its alias `--dir <dir>`), positional `[dir]`, or `DEEPFACTORY_FACTORY_DIR` overrides always take precedence (and `bun run serve:sample` continues to run `examples/sample-factory`).

To build a single self-contained `deepfactory` binary (no Bun or Node.js required on target machines) and send work directly from any repository on your machine:

```bash
bun run build:web && bun run build:cli
sudo install dist/deepfactory /usr/local/bin/

deepfactory remote add local http://localhost:4310
deepfactory send "Fix the login page"

# Or drive the Factory Manager remotely:
deepfactory factory create --name docs --if-not-exists
deepfactory task create "Fix retries" --factory docs
deepfactory inbox --factory docs --format json
# Approve, revise, reply, or stop from your terminal:
deepfactory approve

# Install the coordinator skill for a coding agent and print the agent reference:
deepfactory setup --agent claude-code --project   # or cursor | codex | pi; --global for user level
deepfactory docs agents
```

> With no provider key stored or set in the environment, `bun run serve` runs the practice agent (`mock`) and the examples below stay on it with `--harness mock`. Add a key in **Settings → Providers** to run the factory's real agent. To run real agents in Docker without Compose, build the sandbox image once with `bun run sandbox:build`.

<details>
<summary>Common CLI workflows against <code>examples/sample-factory</code></summary>

```bash
# Validate and inspect an Open Factory Spec v0.2.0 directory
./apps/cli/src/index.ts validate examples/sample-factory
./apps/cli/src/index.ts inspect examples/sample-factory --worker implementer
./apps/cli/src/index.ts doctor examples/sample-factory --runtime examples/runtime.local.yaml

# Run a standalone Cloud Agent Run, follow up, and inspect diffs
./apps/cli/src/index.ts agent run "Audit retry handling" examples/sample-factory --repo owner/repo --branch main --harness mock --sandbox local
./apps/cli/src/index.ts agent list examples/sample-factory
./apps/cli/src/index.ts agent followup <run-id> "Add regression tests" examples/sample-factory --harness mock --sandbox local
./apps/cli/src/index.ts agent diff <run-id> examples/sample-factory

# Run a multi-stage Blueprint and respond to a stateless human gate
./apps/cli/src/index.ts run "Add database schema migration" examples/sample-factory --harness mock --sandbox local
./apps/cli/src/index.ts gate list examples/sample-factory
./apps/cli/src/index.ts gate respond <gate-id> --answer approved --dir examples/sample-factory --harness mock --sandbox local

# Benchmarks and runner image builds
./apps/cli/src/index.ts benchmark list examples/sample-factory
./apps/cli/src/index.ts runners build examples/sample-factory --registry acme.azurecr.io --push --dry-run
```

</details>

## Documentation

Every self-hosted instance bundles the full Fumadocs site at `/docs` (with offline search at `/api/search` and AI-ready exports at `/llms.txt` and `/llms-full.txt`). Source MDX lives in [`apps/web/content/docs/`](./apps/web/content/docs/):

| Area | Key Guides |
| --- | --- |
| **Start & Concepts** | [Overview](./apps/web/content/docs/(user-guide)/index.mdx) · [5-Minute Quickstart](./apps/web/content/docs/(user-guide)/quickstart.mdx) · [Open Factory Spec `v0.2.0`](./apps/web/content/docs/(user-guide)/concepts/open-factory-spec.mdx) · [Spec Support Matrix](./apps/web/content/docs/(user-guide)/concepts/spec-support.mdx) · [Blueprints & Gates](./apps/web/content/docs/(user-guide)/concepts/blueprints-and-gates.mdx) |
| **Cloud Runs & Factory Config** | [Launching Runs](./apps/web/content/docs/(user-guide)/cloud-runs/launching-runs.mdx) · [Live Streaming & Diffs](./apps/web/content/docs/(user-guide)/cloud-runs/live-streaming-and-diffs.mdx) · [Multi-Agent Orchestration](./apps/web/content/docs/(user-guide)/cloud-runs/multi-agent-orchestration.mdx) · [Repo Factories](./apps/web/content/docs/(user-guide)/foundry-config/repo-factories.mdx) · [Blueprints](./apps/web/content/docs/(user-guide)/foundry-config/blueprints.mdx) · [Workers & Harnesses](./apps/web/content/docs/(user-guide)/foundry-config/workers-and-harnesses.mdx) · [Runners & Sandboxes](./apps/web/content/docs/(user-guide)/foundry-config/runners-and-sandboxes.mdx) · [Admin & Analytics](./apps/web/content/docs/(user-guide)/foundry-config/studio-and-analytics.mdx) |
| **Reference** | [CLI Reference](./apps/web/content/docs/(user-guide)/reference/cli.mdx) · [REST API & Webhooks](./apps/web/content/docs/(user-guide)/reference/rest-api.mdx) · [Environment Variables](./apps/web/content/docs/(user-guide)/reference/environment-variables.mdx) · [Sample Factory](./examples/sample-factory/factory.yaml) |
| **Self-Hosting** | [Topologies](./apps/web/content/docs/self-hosting/index.mdx) · [Docker Compose](./apps/web/content/docs/self-hosting/docker-compose.mdx) · [Dokploy & Coolify](./apps/web/content/docs/self-hosting/dokploy-and-coolify.mdx) · [Azure ACA Hybrid](./apps/web/content/docs/self-hosting/azure-aca-hybrid.mdx) · [`runtime.yaml`](./apps/web/content/docs/self-hosting/runtime-yaml.mdx) · [Security & Networking](./apps/web/content/docs/self-hosting/security-and-networking.mdx) · [Upgrading from SpecFoundry](./apps/web/content/docs/self-hosting/upgrading-from-specfoundry.mdx) |
| **Developers & Plugins** | [Architecture](./apps/web/content/docs/developers/index.mdx) · [Protocol Ports](./apps/web/content/docs/developers/protocol-ports.mdx) · [Plugins & Adapters](./apps/web/content/docs/developers/plugins/overview.mdx) · [Conformance Testing](./apps/web/content/docs/developers/plugins/conformance-testing.mdx) · [Extending the Control Plane](./apps/web/content/docs/developers/extending-control-plane.mdx) · [Contributing](./apps/web/content/docs/developers/contributing.mdx) |

Historical design RFCs live in [`docs/DESIGN.md`](./docs/DESIGN.md) and [`docs/CLOUD_AGENT_RUNS.md`](./docs/CLOUD_AGENT_RUNS.md).

## Workspace Packages

| Path | Role |
| --- | --- |
| `packages/spec` (`@deepagentsdk/factory-spec`) | Bundled Open Factory Spec `v0.2.0` JSON Schemas, YAML/frontmatter parser, inheritance flattener, semantic validator, and `CompiledFactory` IR compiler |
| `packages/protocol` (`@deepagentsdk/factory-protocol`) | 7 pluggable provider ports (`SandboxProvider`, `HarnessAdapter`, `ArtifactStore`, `SecretProvider`, `StateStore`, `GateNotifier`/`TriggerIngress`, `CodeForgeAdapter`), `NormalizedEvent`, and conformance suites |
| `packages/core` (`@deepagentsdk/factory-core`) | `CloudAgentRunEngine`, `RunWorkerPool`, `BlueprintOrchestrator`, `WorkspaceSnapshotBundle` v3 (commit bundle + worktree patch), GitHub/GitLab/Azure DevOps code forges, OpenCode/GeminiCli/Pi/CustomCli harnesses, scorers, benchmarks, auth/RBAC/redaction/budget guardrails, Multi-Agent MCP bridge, webhooks/cron, signed outbound webhook notifications, repo factories & secrets, and HTTP/SSE server |
| `packages/adapter-sandbox-docker` | `DockerSandboxProvider` (cached runner layers, `EgressProxy`, per-run networks, disk/time caps, `RepoMirrorCache`) and `LocalSandboxProvider` |
| `packages/adapter-harness-{claude,codex,mock}` | Pluggable coding CLI `HarnessAdapter` implementations |
| `packages/adapter-secrets-env` | Environment and `.env.secrets` `SecretProvider` |
| `packages/adapter-store-drizzle` | `SqliteStateStore`, multi-replica `PgStateStore` (`FOR UPDATE SKIP LOCKED` + `NOTIFY` + auto-migrations), and `LocalFsArtifactStore` |
| `packages/adapter-azure` | `AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, and `ManagedIdentityTokenProvider` |
| `apps/cli` (`@deepagentsdk/factory-cli`) | `deepfactory` CLI, single-file binary builder, runtime composition root, embedded coordinator skill (`setup`/`docs agents`), and agent reference |
| `apps/web` (`@deepagentsdk/factory-web`) | Next.js 16 App Router Control Plane with shared Simple and Advanced workspaces + Fumadocs docs (`/docs`), supporting static export (`apps/web/out`) and `NEXT_OUTPUT=standalone` |
| `demo/` & `apps/site` (`@deepagentsdk/factory-site`) | Public browser demo (`bun run build:demo`) and public website with 3D factory scene (`bun run build:site`); omitted from production Docker images |
| `factory/` | Self-hosting Open Factory Spec `v0.2.0` factory for DeepFactory itself (`factory.yaml`, `runtime.yaml`, Factory Foreman + specialist workers, self-improvement Blueprint, repo conventions skills, and scorer) |
| `examples/` & `deploy/` | `examples/sample-factory`, swappable `runtime.*.yaml` profiles, multi-stage `Dockerfile`, `docker-compose.yml`, `docker-compose.dind.yml`, `deploy/sandbox/Dockerfile`, Dokploy/Azure ACA Compose, and Bicep template |

## Contributing & License

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for local setup, `bun run verify`, and DCO commit sign-off (`git commit -s`).

DeepFactory is licensed under the [Apache License 2.0](./LICENSE). Third-party notices are listed in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md). Built on the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec). Not affiliated with LangChain or Warp.
