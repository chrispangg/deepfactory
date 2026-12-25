# DeepFactory

**The open-source, self-hosted Dokploy / Coolify of Warp.dev** — a pluggable software factory runtime and Cloud Agent Run control plane built on the [Open Factory Spec (`v0.2.0`)](https://github.com/warpdotdev/open-factory-spec).

Run the exact same declarative GitOps software factory (`factory.yaml`, `workers/`, `runners/`, `stages/`, `automations/`, `webhooks/`, `scorers/`, `benchmarks/`) locally with SQLite, on a single VPS with Docker Compose, Dokploy, or Coolify, or in hybrid/full cloud on **Azure Container Apps Dynamic Sessions** — with pluggable coding harnesses (`claude-code`, `codex`, `opencode`, `gemini-cli`, `pi`, `mock`, and custom CLIs).

## Highlights

- **Cloud Agent Runs (`/`)** — Launch sandboxed coding agents from the Web UI, CLI, REST, GitHub PR comments (`/deepfactory`), Slack, or Microsoft Teams with one live chat per request that names the coding agent and model behind the work and can also be read as terminal output, changes grouped by file, multi-turn follow-ups, cooperative cancellation, and opt-in pull request delivery across **GitHub**, **GitLab**, and **Azure DevOps**.
- **Blueprints & Stateless Human Gates** — Execute durable database-backed multi-stage DAGs with nested scopes, LLM or deterministic routing evaluators, same-worker session continuity, stages that run at the same time and are merged into one pull request, a configurable stage limit, stopping and retrying without repeating finished stages, and zero-idle-sandbox human approval gates.
- **Multi-Agent Orchestration** — Automatically injects a run-scoped Streamable HTTP MCP bridge (`POST /api/v1/mcp/multi-agent`) into every sandbox so agents can spawn child runs (`spawnableBy`), wait for completion, apply their changes to one pull request, and exchange durable `run_mailbox` messages.
- **Server Factory, Repo Secrets, Scorers, Benchmarks & Spend Analytics (Settings → Admin, `/settings/admin/*`)** — Inspect server health, the server's Blueprint and read-only Factory files, manage write-only per-repo secrets as an admin, grade runs with LLM rubric judges, compare worker/model matrices, track token and USD spend by worker/model/day, and inspect webhook deliveries.
- **Production Security & Budget Guardrails** — Built-in API key and `HttpOnly` session-cookie authentication with RBAC (`admin`, `operator`, `viewer`), `Sec-Fetch-Site` CSRF protection, automatic secret redaction before persistence/SSE broadcast, provider keys that stay on the server, token and USD budget caps per run and per Blueprint task that the server counts itself, and `EgressProxy` outbound `networkPolicy` enforcement.
- **Single-Port Self-Hosting (`4310`)** — Bun serves the Control Plane API, SSE streams, Next.js 16 Web UI, and integrated Fumadocs documentation (`/docs`, `/llms.txt`, `/api/search`) from one container with zero extra proxy sidecars.
- **Send work from your repo** — `deepfactory send "Fix the login page"` starts the server's Blueprint on your branch, shows the work in your terminal, and opens a draft pull request. `approve`, `revise`, `reply` and `stop` work from the terminal too. The web chat shows the same work.

## 5-Minute Quickstart (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

The first start also builds the sandbox image with Claude Code, Codex, Gemini CLI, OpenCode, and Pi (about 2.8 GB). Its `sandbox-image` container exits when it's done.

The first start prints an admin key in the log. `docker compose exec control-plane deepfactory admin-key` shows it again.

Open `http://localhost:4310` for the Control Plane UI and sign in with that key, `http://localhost:4310/docs` for the full integrated documentation, and `http://localhost:4310/api/health` for provider and database health.

- **Zero-key first boot:** `DEEPFACTORY_HARNESS` defaults to `mock` so you can test Cloud Agent Runs, Blueprints, Gates, Scorers, Repo secrets, and Analytics immediately. Set `DEEPFACTORY_HARNESS=auto` in `.env`, plus the keys for the agents you use (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`), then run `docker compose up -d` to use each worker's configured harness.
- **Bring your own sandbox image:** Set `dockerImage` in `runners/*.yaml`. See [Runners & Sandboxes](./apps/web/content/docs/(user-guide)/foundry-config/runners-and-sandboxes.mdx).
- **Bring your own factory:** Set `DEEPFACTORY_FACTORY_HOST_DIR=/path/to/your-factory` to mount your Open Factory Spec `v0.2.0` repository at `/factory`.
- **Keep a factory in a repo:** With sign-in on and Docker sandboxes, runs on a repo use the factory in its `factory/` folder, within limits. See [A Factory in Your Repo](./apps/web/content/docs/(user-guide)/foundry-config/repo-factories.mdx).
- **Dokploy / Coolify (All-in-One VPS):** Point a Compose service at `docker-compose.yml` and attach your HTTPS domain to `control-plane` port `4310`. Set `DEEPFACTORY_API_KEYS`, or sign in with the admin key from the first start's log.
- **Hybrid VPS + Azure ACA Sandboxes (zero Docker socket):** Use `deploy/dokploy/docker-compose.azure-aca.yml` (`examples/runtime.dokploy-azure-aca.yaml`) with `ACA_SESSION_POOL_ENDPOINT`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`.
- **Docker-in-Docker:** Run `docker compose -f docker-compose.yml -f docker-compose.dind.yml up --build` to keep sandboxes off the host's Docker. See [what it does and doesn't protect](./apps/web/content/docs/self-hosting/docker-compose.mdx).

## Quickstart (Local CLI)

Requires [Bun](https://bun.sh) `>= 1.4` and Node.js `>= 22` (for building the Next.js 16 Web UI & Fumadocs docs).

```bash
bun install
bun run verify
bun run serve:sample
```

These use the `mock` harness. To run real agents in Docker without Compose, build the sandbox image first with `bun run sandbox:build`.

Common CLI workflows against any Open Factory Spec `v0.2.0` directory:

```bash
./apps/cli/src/index.ts validate examples/sample-factory
./apps/cli/src/index.ts inspect examples/sample-factory --worker implementer
./apps/cli/src/index.ts agent run "Audit retry handling" examples/sample-factory --repo owner/repo --branch main --harness mock --sandbox local
./apps/cli/src/index.ts agent list examples/sample-factory
./apps/cli/src/index.ts agent followup <run-id> "Add regression tests" examples/sample-factory --harness mock --sandbox local
./apps/cli/src/index.ts agent diff <run-id> examples/sample-factory
./apps/cli/src/index.ts run "Add database schema migration" examples/sample-factory --harness mock --sandbox local
./apps/cli/src/index.ts gate list examples/sample-factory
./apps/cli/src/index.ts gate respond <gate-id> --answer approved --dir examples/sample-factory --harness mock --sandbox local
./apps/cli/src/index.ts benchmark list examples/sample-factory
./apps/cli/src/index.ts runners build examples/sample-factory --registry acme.azurecr.io --push --dry-run
./apps/cli/src/index.ts doctor examples/sample-factory --runtime examples/runtime.local.yaml
```

To use the command outside this repository, build it as one file that needs neither Bun nor Node.js: `bun run build:web && bun run build:cli`, then put `dist/deepfactory` on your `PATH`. See [Installing the Command](./apps/web/content/docs/(user-guide)/reference/cli.mdx#installing-the-command).

## Documentation (`/docs`)

DeepFactory ships a full Fumadocs documentation site bundled directly inside every self-hosted instance at `/docs` (with offline search at `/api/search` and AI-ready exports at `/llms.txt` and `/llms-full.txt`). Source MDX lives in [`apps/web/content/docs/`](./apps/web/content/docs/):

- **Foundry & Runs (`/docs`)** — [Overview](./apps/web/content/docs/(user-guide)/index.mdx), [5-Minute Quickstart](./apps/web/content/docs/(user-guide)/quickstart.mdx), [Open Factory Spec v0.2.0](./apps/web/content/docs/(user-guide)/concepts/open-factory-spec.mdx), [Open Factory Spec Support](./apps/web/content/docs/(user-guide)/concepts/spec-support.mdx), [Cloud Agent Runs](./apps/web/content/docs/(user-guide)/cloud-runs/launching-runs.mdx), [Admin, Server Factory & Spend Analytics](./apps/web/content/docs/(user-guide)/foundry-config/studio-and-analytics.mdx), [CLI Reference](./apps/web/content/docs/(user-guide)/reference/cli.mdx), [REST API & Webhooks](./apps/web/content/docs/(user-guide)/reference/rest-api.mdx), and [Environment Variables](./apps/web/content/docs/(user-guide)/reference/environment-variables.mdx).
- **Self-Hosting (`/docs/self-hosting`)** — [Topologies](./apps/web/content/docs/self-hosting/index.mdx), [Docker Compose](./apps/web/content/docs/self-hosting/docker-compose.mdx), [Dokploy & Coolify](./apps/web/content/docs/self-hosting/dokploy-and-coolify.mdx), [Azure ACA Hybrid & Cloud](./apps/web/content/docs/self-hosting/azure-aca-hybrid.mdx), [`runtime.yaml` Reference](./apps/web/content/docs/self-hosting/runtime-yaml.mdx), and [Security & Networking](./apps/web/content/docs/self-hosting/security-and-networking.mdx).
- **Developers & Plugins (`/docs/developers`)** — [Architecture Overview](./apps/web/content/docs/developers/index.mdx), [Contributing](./apps/web/content/docs/developers/contributing.mdx), [Protocol Ports](./apps/web/content/docs/developers/protocol-ports.mdx), [Plugins & Adapters](./apps/web/content/docs/developers/plugins/overview.mdx), [Conformance Testing](./apps/web/content/docs/developers/plugins/conformance-testing.mdx), and [Extending the Control Plane](./apps/web/content/docs/developers/extending-control-plane.mdx).

Historical design RFCs remain available in [`docs/DESIGN.md`](./docs/DESIGN.md) and [`docs/CLOUD_AGENT_RUNS.md`](./docs/CLOUD_AGENT_RUNS.md).

## Workspace Packages

- `packages/spec` (`@deepagentsdk/factory-spec`) — Bundled Open Factory Spec `v0.2.0` JSON Schemas, YAML/frontmatter parser, inheritance flattener, semantic validator, and `CompiledFactory` IR compiler.
- `packages/protocol` (`@deepagentsdk/factory-protocol`) — The 7 pluggable provider ports (`SandboxProvider`, `HarnessAdapter`, `ArtifactStore`, `SecretProvider`, `StateStore`, `GateNotifier` / `TriggerIngress`, `CodeForgeAdapter`), `NormalizedEvent` union, and reusable conformance test suites.
- `packages/core` (`@deepagentsdk/factory-core`) — `CloudAgentRunEngine`, `RunWorkerPool`, `BlueprintOrchestrator`, `WorkspaceSnapshotBundle` v2, `GitHub`/`GitLab`/`AzureDevOps` code forges, `OpenCode`/`GeminiCli`/`Pi`/`CustomCli` harnesses, `ScorerEngine`, `BenchmarkEngine`, Control Plane auth/RBAC/redaction/budget guardrails, Multi-Agent MCP server, webhook/cron/interactive triggers, Spend Analytics, per-repo secrets, and HTTP/SSE server.
- `packages/adapter-sandbox-docker` — `DockerSandboxProvider` (cached runner layers, `EgressProxy`, per-run networks, size and disk limits, `RepoMirrorCache`) and `LocalSandboxProvider`.
- `packages/adapter-harness-{claude,codex,mock}` — Pluggable coding CLI `HarnessAdapter`s.
- `packages/adapter-secrets-env` — Environment & `.env.secrets` `SecretProvider`.
- `packages/adapter-store-drizzle` — `SqliteStateStore`, multi-replica `PgStateStore` (`FOR UPDATE SKIP LOCKED` + `NOTIFY` + auto-migrations), and `LocalFsArtifactStore`.
- `packages/adapter-azure` — `AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, and `ManagedIdentityTokenProvider`.
- `apps/cli` (`@deepagentsdk/factory-cli`) — `deepfactory` CLI and runtime provider composition root.
- `apps/web` (`@deepagentsdk/factory-web`) — Next.js 16 App Router Control Plane UI (Bulletproof React) + Fumadocs documentation (`/docs`), supporting default static export (`apps/web/out`) and `NEXT_OUTPUT=standalone`.
- `demo/` — The public browser demo: the web app with a recording in place of a server (`bun run build:demo`). Normal builds and Docker images leave it out.
- `apps/site` (`@deepagentsdk/factory-site`) — The public website: a home page with the browser demo and the docs (`bun run build:site`). Docker images leave it out.
- `examples/` & `deploy/` — `examples/sample-factory`, swappable `runtime.*.yaml` profiles, multi-stage `Dockerfile`, `docker-compose.yml`, `deploy/sandbox/Dockerfile` (default sandbox image), `deploy/dokploy/docker-compose.azure-aca.yml`, and `deploy/azure-aca/main.bicep`.

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for setup, checks, and signing off your commits.

## License

DeepFactory is licensed under the [Apache License 2.0](./LICENSE). It includes work from other projects under their own licenses, listed in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
