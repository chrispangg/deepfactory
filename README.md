# Open Factory Runtime

An open-source, pluggable runtime and control plane for the [Open Factory Spec (`v0.2.0`)](https://github.com/warpdotdev/open-factory-spec).

Run the exact same declarative software factory (`factory.yaml`, `workers/`, `runners/`, `automations/`, `scorers/`) **locally with Docker and SQLite**, or deploy it to cloud infrastructure such as **Azure Container Apps + ACA Dynamic Sessions (Sandboxes)**, Kubernetes, or custom self-hosted microVM fleets — with pluggable coding harnesses (`claude-code`, `codex`, and community adapters).

## Status

This project is currently in the **architecture & design phase**. We are building sequentially toward **v1** using the master design document as our single source of truth:

- **[Master Architecture & v1 Implementation Plan (`docs/DESIGN.md`)](./docs/DESIGN.md)** — Covers UX journeys, C4 diagrams, Open Factory Spec `v0.2.0` compliance rules, the 6 pluggable provider interfaces, explicit DB Blueprint FSM, caching architecture, Azure Container Apps reference profile, Rust `runnerd` extraction seam, and the Slice 1–6 build sequence.

## Core Architecture at a Glance

- **Spec vs. Runtime separation:** Your factory repository stays 100% pure Open Factory Spec `v0.2.0`; an operator-owned `runtime.yaml` binds the runtime's 6 pluggable ports (`SandboxProvider`, `HarnessAdapter`, `StateStore`, `ArtifactStore`, `SecretProvider`, `GateNotifier` / `TriggerIngress`).
- **Stack (v1):** Pure **TypeScript + Bun** monorepo (Drizzle ORM on SQLite locally -> PostgreSQL in cloud; React + Vite + React Flow for the control plane UI), with a serializable `packages/protocol` seam so compute runner nodes (`runnerd`) can later be extracted to Rust / Firecracker without modifying the control plane.
- **Durability model:** Explicit DB-backed Blueprint state machine for **task durability** across long-running stages and multi-hour human gates, paired with `ArtifactStore` workspace/session checkpoints and CLI `--resume` for **run continuity** across ephemeral sandboxes.

## v1 Build Sequence

1. **Slice 1:** Bun monorepo, `packages/spec` (`v0.2.0` parser, JSON Schema + semantic validator, IR compiler), `packages/protocol` interfaces, and `factory validate` / `factory inspect` CLI.
2. **Slice 2:** Local Docker `SandboxProvider` (cached runner layers, bare-repo mirror, `networkPolicy` egress proxy) + `claude-code`, `codex`, and `mock` `HarnessAdapter`s.
3. **Slice 3:** Explicit DB Blueprint FSM, nested scopes, same-worker `--resume`, child worker dispatch, `ArtifactStore` human gate checkpoint/resume, and post-run LLM `scorers`.
4. **Slice 4:** Local Web Control Plane (`factory serve`) with React Flow live Blueprint visualizer, Stage Inspector, Gate Inbox, and Score explorer.
5. **Slice 5:** `webhooks/<name>.yaml` authentication, GitHub event ingress, UTC cron scheduler, and `automations/<name>/automation.md` dispatch.
6. **Slice 6:** Cloud & Azure Container Apps reference profile (`adapter-sandbox-azure-aca`, Azure Key Vault, Azure Blob `ArtifactStore`, PostgreSQL multi-replica mode, Teams gate notifier) and v1 open-source release.

See [`docs/DESIGN.md`](./docs/DESIGN.md) for full specifications, diagrams, interfaces, and per-slice Definitions of Done.
