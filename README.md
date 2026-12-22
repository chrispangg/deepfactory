# SpecFoundry — Open Factory Runtime

An open-source, pluggable runtime and control plane for the [Open Factory Spec (`v0.2.0`)](https://github.com/warpdotdev/open-factory-spec).

Run the exact same declarative software factory (`factory.yaml`, `workers/`, `runners/`, `automations/`, `scorers/`) **locally with Docker and SQLite**, or deploy it to cloud infrastructure such as **Azure Container Apps + ACA Dynamic Sessions (Sandboxes)**, Kubernetes, or custom self-hosted microVM fleets — with pluggable coding harnesses (`claude-code`, `codex`, and community adapters).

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
bun run apps/cli/src/index.ts run "Verify webhook idempotency" examples/sample-factory --worker implementer --harness mock --sandbox local
bun run apps/cli/src/index.ts doctor examples/sample-factory
```

## Architecture & Master Plan

- **[Master Architecture & v1 Design Document (`docs/DESIGN.md`)](./docs/DESIGN.md)** — UX journeys, C4 diagrams, Open Factory Spec `v0.2.0` compliance matrix, the 6 pluggable provider interfaces, explicit DB Blueprint FSM, caching strategy, Azure Container Apps reference profile, Rust `runnerd` extraction seam, and Slice 1–6 build plan.
- **[Verification Skill (`.cursor/skills/verify/SKILL.md`)](./.cursor/skills/verify/SKILL.md)** — Living verification checklist updated with each slice.

## Current Workspace Packages

- `packages/spec` (`@specfoundry/spec`) — Bundled Open Factory Spec `v0.2.0` JSON Schemas, YAML/frontmatter parser, semantic validator, inheritance flattener, and deterministic `CompiledFactory` IR compiler.
- `packages/protocol` (`@specfoundry/protocol`) — The 6 pluggable provider ports (`SandboxProvider`, `HarnessAdapter`, `ArtifactStore`, `StateStore`, `SecretProvider`, `GateNotifier` / `TriggerIngress`), `NormalizedEvent` schema, and reusable provider conformance test suites.
- `packages/adapter-sandbox-docker` (`@specfoundry/adapter-sandbox-docker`) — `DockerSandboxProvider` (derived runner image caching, `--internal` network + HTTP/HTTPS `CONNECT` `EgressProxy`, `RepoMirrorCache` bare Git mirror, tar file staging) and `LocalSandboxProvider`.
- `packages/adapter-harness-{claude,codex,mock}` — Pluggable coding CLI `HarnessAdapter`s with deterministic file staging and `NormalizedEvent` NDJSON parsing.
- `packages/adapter-secrets-env` (`@specfoundry/adapter-secrets-env`) — Environment & `.env.secrets` `SecretProvider`.
- `apps/cli` (`@specfoundry/cli`) — `validate`, `inspect`, `run`, and `doctor` commands.
- `examples/sample-factory` — Complete valid `v0.2.0` reference factory (Blueprint, human gate, specialist workers, Linux runner with `x-azure-aca` hint, skills, automation, webhook, and scorer).

## v1 Build Sequence

- [x] **Slice 1:** Bun monorepo, `packages/spec`, `packages/protocol` + conformance suites, `examples/sample-factory`, `apps/cli`, and `.cursor/skills/verify/SKILL.md`.
- [x] **Slice 2:** Local Docker `SandboxProvider` (cached runner layers, bare-repo mirror, `networkPolicy` egress proxy) + `LocalSandboxProvider` + `claude-code`, `codex`, and `mock` `HarnessAdapter`s + `EnvSecretProvider` + single-worker CLI `run`.
- [ ] **Slice 3:** Explicit DB Blueprint FSM, nested scopes, same-worker `--resume`, child worker dispatch, `ArtifactStore` human gate checkpoint/resume, and post-run LLM `scorers`.
- [ ] **Slice 4:** Local Web Control Plane (`factory serve`) with React Flow live Blueprint visualizer, Stage Inspector, Gate Inbox, and Score explorer.
- [ ] **Slice 5:** `webhooks/<name>.yaml` authentication, GitHub event ingress, UTC cron scheduler, and `automations/<name>/automation.md` dispatch.
- [ ] **Slice 6:** Cloud & Azure Container Apps reference profile (`adapter-sandbox-azure-aca`, Azure Key Vault, Azure Blob `ArtifactStore`, PostgreSQL multi-replica mode, Teams gate notifier) and v1 open-source release.
