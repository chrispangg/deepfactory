# Open Factory Runtime — Architecture & v1 Design Document

> **Living Mono-Doc for v1 Delivery**
> Target specification: [Open Factory Spec `v0.2.0`](https://github.com/warpdotdev/open-factory-spec)
> Status: Draft v1.0 — Ready to begin Slice 1

---

## Table of Contents

1. [Executive Summary & Guiding Principles](#1-executive-summary--guiding-principles)
2. [v1 Scope vs. Post-v1 Roadmap](#2-v1-scope-vs-post-v1-roadmap)
3. [Open Factory Spec `v0.2.0` Compliance Matrix](#3-open-factory-spec-v020-compliance-matrix)
4. [User Experience & Operator Workflows](#4-user-experience--operator-workflows)
5. [C4 Architecture & Runtime Flows](#5-c4-architecture--runtime-flows)
6. [Monorepo & Package Topology](#6-monorepo--package-topology)
7. [Pluggable Provider Interfaces (`packages/protocol`)](#7-pluggable-provider-interfaces-packagesprotocol)
8. [Durable Blueprint FSM & Data Model (`packages/core`)](#8-durable-blueprint-fsm--data-model-packagescore)
9. [Caching Architecture & Safety Guardrails](#9-caching-architecture--safety-guardrails)
10. [Security, Networking & Azure Container Apps Reference Profile](#10-security-networking--azure-container-apps-reference-profile)
11. [v1 Build Sequence & Slice Definitions of Done](#11-v1-build-sequence--slice-definitions-of-done)
12. [Open Questions to Resolve During Implementation](#12-open-questions-to-resolve-during-implementation)

---

## 1. Executive Summary & Guiding Principles

This project is an **open-source, pluggable runtime and control plane** that consumes repositories authored in the [Open Factory Spec (`v0.2.0`)](https://github.com/warpdotdev/open-factory-spec).

The Open Factory Spec intentionally separates *what* a software factory does (workers, blueprints, human gates, runners, automations, webhooks, skills, scorers, benchmarks) from *how* and *where* it runs. This runtime fills that execution gap with an architecture that works identically on a developer's laptop and in self-hosted cloud infrastructure (with **Azure Container Apps + ACA Dynamic Sessions** as our first-class cloud reference deployment).

### Guiding Principles

1. **Pure Spec Fidelity (Zero Vendor Lock-in):** A factory repository (`factory.yaml`, `workers/`, `runners/`, etc.) remains 100% portable Open Factory Spec `v0.2.0`. Infrastructure bindings live in a separate operator-owned `runtime.yaml`, and optional provider hints use only spec-compliant `^x-` extension keys.
2. **Hexagonal Pluggability (Ports & Adapters):** Compute sandboxes, coding harnesses, secret stores, state/artifact stores, and human-gate notifiers all sit behind minimal typed interfaces in `packages/protocol` backed by a **Provider Conformance Test Suite**.
3. **Local-First Velocity, Cloud-Ready Seams:** Build v1 in a **pure TypeScript + Bun** monorepo (Docker + SQLite locally, zero external daemons required) while keeping the compute plane behind a clean serializable RPC contract so runner nodes (`runnerd`) can be backed by **Azure Container Apps Sandboxes**, Kubernetes, or extracted later into a **Rust + Firecracker** fleet without changing the control plane.
4. **Explicit Task Durability + Stateless Sandbox Continuity:** An explicit **DB-backed Finite State Machine (FSM)** makes the outer *Task / Blueprint* durable across restarts and multi-day human gates, while **ArtifactStore checkpoint bundles** (git patch + harness session state) make *Runs* resumable across ephemeral sandboxes that recycle on idle timeout.
5. **Fail Closed on Unsupported Capabilities:** Never silently ignore a factory declaration (`hooks`, `extends`/`imports`, `networkPolicy`, non-Linux OS) that the configured runtime profile cannot enforce.

---

## 2. v1 Scope vs. Post-v1 Roadmap

### In Scope for v1

- **Spec Compiler (`v0.2.0`):** Full YAML/frontmatter parsing, JSON Schema 2020-12 validation, cross-file semantic validation, inheritance resolution into a deterministic `CompiledFactory` IR, and fail-closed guards.
- **Pluggable Runtime Core:** All 6 core ports (`SandboxProvider`, `HarnessAdapter`, `StateStore`, `ArtifactStore`, `SecretProvider`, `GateNotifier` / `TriggerIngress`) + conformance test suites.
- **Coding Harnesses:** `claude-code`, `codex`, and a deterministic `mock` harness (for fast CI/testing of Blueprints and gates).
- **Blueprint Orchestrator:** Flat and nested scopes, same-worker inline continuation (`--resume`), different-worker child sandbox dispatch, natural-language conditional transitions, human-in-the-loop `gates` with stateless pause/resume, and non-blueprint `spawnableBy` delegation.
- **Runners (Linux):** Local Docker provider (cached runner image layers, bare-repo mirror, internal-network CONNECT egress proxy) + **Azure Container Apps Dynamic Sessions** reference provider (`adapter-sandbox-azure-aca`) + `factory runners build --push`.
- **Persistence & Checkpoints:** Drizzle ORM on `bun:sqlite` (local) and PostgreSQL (cloud, including `SKIP LOCKED` + `LISTEN/NOTIFY` multi-replica support), plus Local FS and Azure Blob `ArtifactStore`.
- **Observability & Evaluation:** CLI (`validate`, `inspect`, `doctor`, `run`, `gate`, `serve`), local/cloud Web Control Plane (React + Vite + React Flow Blueprint visualizer, Stage Inspector, Gate Inbox, streaming transcripts), and post-run LLM `scorers` (`workers`, `stages`, and `scopeMode: task`).
- **Event Ingress:** Custom `webhooks/<name>.yaml` (`token`, `url-token`, `signature`), GitHub webhook events, UTC cron schedules, and `automations/<name>/automation.md` dispatch.

### Explicitly Deferred to Post-v1

- `imports/<alias>.yaml` & `extends` shared component resolution (fail closed in v1).
- `hooks` runtime enforcement, e.g., `format: cursor` (fail closed in v1).
- `benchmarks/<suite-slug>/` parallel replay matrix (the snapshot & pinned-SHA plumbing is designed to support it cleanly in v1.1).
- macOS and Windows runners, plus `capabilities.computerUse` GUI sandboxes.
- Cloud OIDC workload identity federation (`cloudProviders.aws` / `cloudProviders.gcp`) beyond native ACA Managed Identity.
- Rust `runnerd` with Firecracker / Cloud Hypervisor microVMs (cleanly unlocked by `packages/protocol`).
- Additional community adapters (E2B, Modal, Kubernetes Jobs, Cursor CLI, Gemini CLI, Slack, Linear, Jira, AWS/GCP providers).

---

## 3. Open Factory Spec `v0.2.0` Compliance Matrix

| Spec Area | v1 Support | Normative Rules Enforced |
| --- | --- | --- |
| `factory.yaml` | Full (core) | `schemaVersion: "0.2.0"`; `workerDefaults` xor `agentDefaults`; multi-forge `codeForge` disambiguation; `deferred` repos; `networkPolicy` (`{}` = deny all non-platform egress). |
| Inheritance (`SPEC.md §4`) | Full | Two independent chains: `workerDefaults -> worker -> automation` and `scorerDefaults -> scorer`. `null` inherits on `model`/`runner`/`networkPolicy`/`harness.type` and clears on `harness.reasoningLevel`/`harness.auth`. `secrets` & `mcpServers` **replace**; `requiredRepos` are **additive**; worker skills override factory skills. |
| `workers/<name>/worker.md` | Full | Exactly one effective `workerRole: foreman`; `spawnableBy` defaults to `[foreman]`, forbidden when `blueprint` exists; `model` xor `harness`. |
| `blueprint` & `stages/<name>.md` | Full (inline & nested) | Root `worker` must be `foreman`; globally unique stage names (no `/`, not `start`/`end`/`foreman`); acyclic worker containment; `start.to` targets sibling stages (never `end`); `end` reachable from `start` in every scope; same-worker inline vs. different-worker child dispatch; ordered `gates`. |
| `runners/<name>.yaml` | Linux only | `platform.os` defaults to `linux`; requires `platform.linux.dockerImage`; rejects `macos`/`windows` cleanly at launch if provider lacks OS capability. |
| `skills/**` & `workers/<name>/skills/**` | Full | `SKILL.md` convention; worker-scoped skills win on collision; deterministic ordering for LLM prompt cache stability. |
| `automations/<name>/automation.md` | Full | Targets `worker` (default `foreman`) xor `stage` (forbids per-run overrides when targeting `stage`); AND-combined filter predicates; UTC cron validation (`provider: schedule`, `event: cron_fired`). |
| `webhooks/<name>.yaml` | Full | `authMode` (`token`, `url-token`, `signature`); `signatureScheme` required iff `signature`; `secretName` resolved via `SecretProvider`; rejects credential headers in `deliveryIdHeader`. |
| `scorers/<slug>/scorer.md` | Full | Non-empty Markdown rubric; unique `name`; targets exactly one of `workers`, `stages`, or `scopeMode: task`; >= 2 unique `labels` spanning both `>= passingScore` and `< passingScore`; `samplingRate` in `[0, 100]`. |
| `hooks` | Fail-closed (v1) | Parsed & inherited in append order (`worker.hooks + factory.hooks`), then rejected before run start with a clear capability error until hook profiles are implemented. |
| `imports/` & `extends` | Fail-closed (v1) | Schema-recognized, then rejected cleanly with an explicit unresolved-reference error per `SPEC.md §4.1`. |
| `benchmarks/` | Schema-validated (v1), execution post-v1 | Validated by `factory validate` (1:1 `tasks` mapping, unique config names, 40-char SHAs); execution deferred to v1.1. |

---

## 4. User Experience & Operator Workflows

### 4.1 Developer & Reviewer Journeys

#### Journey 1: Author & Validate ("Factories as Code")
1. Developer authors or edits `factory.yaml`, `workers/*/worker.md`, `stages/*.md`, `runners/*.yaml`, and `scorers/*/scorer.md` in Git.
2. `factory validate` runs in < 100ms with exact `file:line:col` diagnostics across both JSON Schema and cross-file semantic rules (great for local dev and CI pull-request checks).
3. `factory inspect` prints the flattened effective configuration per worker (resolved model/harness, runner hash, secrets list, MCP servers, skills, and repo list) so inheritance is never a black box.
4. `factory doctor` verifies local prerequisites against `runtime.yaml` (Docker daemon reachable, required secret names present in the configured `SecretProvider`, runner images built/reachable).

#### Journey 2: Run & Steer Work (CLI + Web Control Plane)
1. Kick off work via `factory run "Make payment webhook ingestion idempotent"` (optionally `--stage implement` to enter mid-blueprint) or automatically via an inbound webhook/cron `automation`.
2. **CLI UX:** Displays a clean live stage progress rail (`[done triage] -> [active spec] -> [pending implement] -> [pending handoff]`) with structured tool calls (`Read`, `Edit`, `Bash`, opened PR URLs) rather than noisy raw stdout.
3. **Web Control Plane (`factory serve`):**
   - **Workspace view** defaults to Simple for narrow windows and touch tablets, and Advanced for wide windows with a fine pointer. A browser preference overrides Auto. One workspace frame owns navigation and Factory creation for Runs, chat and Manager. Each run keeps one conversation, selected session, review scope and set of actions through layout changes.
   - **Live Blueprint Canvas (React Flow):** Renders all stages, nested scopes, conditional edges, and human gates. Active stages pulse; completed stages display duration and token usage; paused gate stages highlight in amber.
   - **Stage Inspector:** Clicking any node opens its normalized transcript stream, child worker runs, inputs/outputs, and git diff summary.
   - **Gate Inbox:** When a gate opens (e.g., `schema_signoff`), the sandbox checkpoints its state to `ArtifactStore` and shuts down. The reviewer sees a Gate Card with the produced artifact, the gate `prompt`, and quick actions derived from `outputs` (`Approve` / `Revise with feedback`). Responding in the Web UI, Microsoft Teams, or via `factory gate respond <gate-id> --answer revise --note "..."` automatically wakes the task and resumes the worker.

#### Journey 3: Measure & Improve (Scorers)
1. After eligible runs/stages/tasks finish, `ScorerEngine` samples by `samplingRate` and grades the normalized transcript using `scorerDefaults.model` (or scorer override) with structured output constrained to `labels[].value`.
2. Scores appear on each task/stage in the Web UI and via `factory scores`. Clicking a low score jumps directly to the judge rationale alongside the transcript so the team can iterate on prompts/skills in Git.

### 4.2 Operator Experience: Swapping Runtime Profiles

The same `factory.yaml` repo runs across environments by swapping only `runtime.yaml`:

**Local Developer Profile (`runtime.local.yaml`):**
```yaml
state:
  provider: sqlite
  path: .factory/state.db
artifacts:
  provider: local-fs
  root: .factory/artifacts
secrets:
  provider: dotenv
  path: .env.secrets
sandbox:
  provider: docker
  repoCacheDir: ~/.factory/cache/repos
  egressProxy:
    enabled: true
harnesses:
  - claude-code
  - codex
notifiers:
  - cli
  - web-ui
```

**Azure Container Apps Profile (`runtime.azure.yaml`):**
```yaml
state:
  provider: postgres
  connectionSecret: DATABASE_URL
artifacts:
  provider: azure-blob
  accountUrl: https://acmefactory.blob.core.windows.net
  container: factory-artifacts
secrets:
  provider: azure-key-vault
  vaultUrl: https://acme-factory-kv.vault.azure.net
sandbox:
  provider: azure-aca-sessions
  defaultPoolEndpoint: https://eastus.dynamicsessions.io/subscriptions/.../sessionPools/linux-standard
  runnerPoolMap:
    linux-standard: linux-standard
    linux-heavy: linux-heavy
harnesses:
  - claude-code
  - codex
notifiers:
  - web-ui
  - microsoft-teams
```

---

## 5. C4 Architecture & Runtime Flows

### 5.1 C4 Level 1 — System Context

```mermaid
flowchart TB
  Engineer["Engineer / Reviewer\n(Authors factory repo, triggers tasks,\napproves human gates, reviews scores)"]
  Triggers["External Event Sources\n(GitHub, Linear, Sentry Webhooks, UTC Cron)"]

  subgraph System["Open Factory Runtime (Open Source)"]
    OFR["Open Factory Platform\nCompiles Open Factory Spec v0.2.0,\norchestrates Blueprints & Gates,\nexecutes coding CLIs in sandboxes,\ngrades runs with LLM scorers"]
  end

  Forges["Code Forges\n(GitHub / GitLab / Azure DevOps)"]
  LLMs["LLM Providers\n(Anthropic / OpenAI / Azure OpenAI)"]
  Secrets["Secret Providers\n(Local .env -> Azure Key Vault / Vault)"]
  Compute["Sandbox Compute\n(Local Docker -> Azure ACA Sandboxes / K8s / Firecracker)"]

  Engineer -->|"CLI & Web Control Plane"| OFR
  Triggers -->|"Authenticated Webhooks / Schedules"| OFR
  OFR -->|"Clone repos, push branches, open PRs"| Forges
  OFR -->|"Coding CLIs, Transition Router, Scorers"| LLMs
  OFR -->|"Resolve named secrets (never in repo)"| Secrets
  OFR -->|"Allocate & isolate sandboxes"| Compute
```

### 5.2 C4 Level 2 — Container & Hexagonal Plugin Architecture

```mermaid
flowchart TB
  Engineer["Engineer / Reviewer"]

  subgraph Clients["Client Surfaces (TypeScript / Bun)"]
    CLI["CLI (apps/cli)\nvalidate | inspect | doctor | run | gate | serve"]
    WebUI["Web Control Plane (apps/web)\nReact + Vite + React Flow\nBlueprint DAG, Gate Inbox, Transcripts, Scores"]
  end

  subgraph CoreBox["Control Plane Core (Zero Vendor Dependencies)"]
    Server["Control Plane & Orchestrator\n(packages/spec + packages/core)\nSpec Compiler, Blueprint FSM, Gate Engine,\nWebhook/Cron Ingress, Scorer Engine, SSE"]
    Ports["6 Pluggable Ports (packages/protocol)\nSandbox | Harness | Secrets | State | Artifacts | Notify & Ingress"]
    Server <--> Ports
  end

  subgraph LocalProfile["Local Dev Profile (MVP Default)"]
    L_DB[("SQLite + Local FS")]
    L_Run["Docker SandboxProvider\n+ CONNECT Egress Proxy\n+ Bare Repo Mirror"]
    L_Sec["dotenv SecretProvider"]
  end

  subgraph AzureProfile["Azure Container Apps Profile (Cloud Reference)"]
    A_DB[("Azure Postgres +\nAzure Blob Storage")]
    A_Run["ACA Dynamic Sessions Provider\n(Hyper-V Isolated Sandboxes\nbacked by ACR Warm Pools)"]
    A_Sec["Azure Key Vault\n(Managed Identity)"]
    A_Not["Microsoft Teams\nGate Notifier"]
  end

  subgraph FutureProfile["Community & Future Rust Runner Profile"]
    F_Run["Rust runnerd (gRPC / HTTP+NDJSON)\nFirecracker MicroVMs | K8s Jobs | E2B"]
    F_Harn["Pluggable Harnesses\nclaude-code | codex | cursor-cli | custom"]
  end

  Engineer --> CLI
  Engineer --> WebUI
  CLI -->|"HTTP / SSE"| Server
  WebUI -->|"HTTP / SSE"| Server

  Ports --> LocalProfile
  Ports --> AzureProfile
  Ports --> FutureProfile
```

### 5.3 C4 Level 3 — Internal Component Architecture

```mermaid
flowchart LR
  subgraph SpecPkg["packages/spec"]
    Parser["YAML + Frontmatter Parser\n(duplicate key guard, line spans)"]
    SchemaVal["JSON Schema 2020-12 Validator\n(ajv + bundled v0.2.0 schemas)"]
    Compiler["Semantic Validator & IR Compiler\n(inheritance, graph checks, runnerHash, fail-closed)"]
    Parser --> SchemaVal --> Compiler
  end

  subgraph CorePkg["packages/core"]
    Ingress["Trigger Ingress\n(CLI, Webhooks, UTC Cron)"]
    FSM["Blueprint FSM Orchestrator\n(scope stack, stage dispatch, --resume)"]
    GateMgr["Gate Manager\n(checkpoint -> release -> notify -> resume)"]
    EvalLLM["Transition & Gate Evaluator\n(constrained structured output)"]
    ScorerEng["Scorer Engine\n(samplingRate, rubric judge)"]
    EventBus["Event Log & SSE Broadcaster"]
  end

  subgraph Adapters["Pluggable Adapters (implement packages/protocol)"]
    Harnesses["HarnessAdapters\n(claude-code, codex, mock)"]
    Sandboxes["SandboxProviders\n(docker, azure-aca-sessions)"]
    Stores["StateStore & ArtifactStore\n(drizzle sqlite/pg, local-fs/azure-blob)"]
    Secrets["SecretProviders\n(dotenv, azure-key-vault)"]
  end

  Compiler -->|"CompiledFactory IR"| FSM
  Ingress --> FSM
  FSM <--> EvalLLM
  FSM <--> GateMgr
  FSM --> Harnesses
  FSM --> Sandboxes
  FSM --> Secrets
  FSM --> Stores
  GateMgr --> Stores
  FSM --> EventBus
  EventBus --> ScorerEng
  ScorerEng --> Stores
```

### 5.4 Dynamic Sequence — Blueprint Execution, Gate Pause/Resume & Child Dispatch

```mermaid
sequenceDiagram
  actor Human as Engineer / Reviewer
  participant FSM as Blueprint FSM (Core)
  participant DB as StateStore (SQLite / Postgres)
  participant Art as ArtifactStore (Local FS / Azure Blob)
  participant SB as SandboxProvider (Docker / ACA Sandboxes)
  participant CLI as Coding CLI (claude-code / codex)

  Human->>FSM: factory run "Add idempotency to payments webhook"
  FSM->>DB: Create task + factory_snapshot (scope_stack=[triage])
  FSM->>SB: allocate(task-worker) + putFiles(skills, mcp, systemPrompt)
  FSM->>SB: execStream(triage prompt)
  SB->>CLI: claude -p <triage> --output-format stream-json
  CLI-->>FSM: NormalizedEvent stream -> DB.events
  CLI-->>FSM: Completed (sessionId=S1, outputs="Needs DB schema spec")

  FSM->>FSM: Evaluate triage.to -> nextStage = spec (same worker)
  FSM->>SB: execStream(spec prompt, resumeSessionId=S1)
  SB->>CLI: claude --resume S1 -p <spec>
  CLI-->>FSM: Completed (spec drafted, modifies DB schema)
  FSM->>FSM: Evaluate spec.gates -> schema_signoff opens!

  Note over FSM,Art: Stateless Gate Pause (works on Docker AND ACA Sandboxes)
  FSM->>SB: getFiles(git patch + CLI session state)
  FSM->>Art: put("checkpoints/<task>/<run>.tar.zst")
  FSM->>SB: release(sandbox)
  FSM->>DB: Insert gate(open), task(waiting_on_gate)
  FSM-->>Human: Notify Gate Card (Web UI / CLI / Teams)

  Note over Human,FSM: Hours later — zero idle compute billed

  Human->>FSM: gate respond (answer="revise", note="Use composite key")
  FSM->>DB: Update gate(answered), task(running)
  FSM->>SB: allocate(task-worker) [warm pool or Docker]
  FSM->>Art: get("checkpoints/<task>/<run>.tar.zst")
  FSM->>SB: putFiles(restored patch + CLI session state)
  FSM->>SB: execStream("Gate feedback: Use composite key", resumeSessionId=S1)
  CLI-->>FSM: Revised spec -> Gate approved!

  FSM->>FSM: Evaluate spec.to -> nextStage = implement (different worker)
  FSM->>SB: release(task-worker) & allocate(implementer)
  FSM->>SB: execStream(implement prompt + approved spec outputs)
  CLI-->>FSM: PR opened + tests passing
  FSM->>DB: task(completed) -> enqueue eligible scorers
```

---

## 6. Monorepo & Package Topology

Managed with **Bun workspaces** (`bun@1.4+`, strict TypeScript). Dependency direction is strictly acyclic:

```text
packages/
├── spec/                        # Zero runtime deps: v0.2.0 schemas, parser, semantic validator, CompiledFactory IR
├── protocol/                    # The 6 plugin interfaces, capability types, NormalizedEvent schema, conformance suites
├── core/                        # Depends ONLY on spec + protocol: Blueprint FSM, GateMgr, ScorerEngine, Ingress, HTTP/SSE API
├── adapter-store-drizzle/       # StateStore (SQLite + Postgres via Drizzle) & ArtifactStore (Local FS + Azure Blob)
├── adapter-sandbox-docker/      # Local Docker SandboxProvider (cached layers, bare-repo mirror, CONNECT egress proxy)
├── adapter-sandbox-azure-aca/   # Azure Container Apps Dynamic Sessions SandboxProvider
├── adapter-harness-claude/      # Claude Code CLI HarnessAdapter
├── adapter-harness-codex/       # Codex CLI HarnessAdapter
├── adapter-harness-mock/        # Deterministic mock HarnessAdapter for fast Blueprint/Gate/Scorer testing
├── adapter-secrets-env/         # Local .env / process.env SecretProvider
├── adapter-secrets-azure-kv/    # Azure Key Vault SecretProvider (Managed Identity)
├── adapter-notify-teams/        # Microsoft Teams adaptive-card GateNotifier
apps/
├── cli/                         # `factory` CLI binary (validate, inspect, doctor, run, gate, runners, serve)
└── web/                         # React + Vite + Tailwind + React Flow Control Plane UI
examples/
└── sample-factory/              # Reference v0.2.0 factory with Blueprint, Gate, Specialist Workers, Runner & Scorer
```

**Plugin contributor rule:** Adding a new sandbox (e.g., E2B, K8s Jobs, Rust Firecracker), harness (e.g., Cursor CLI, Gemini), secret store, or notifier requires implementing **one interface from `packages/protocol`** and passing its conformance test suite — never editing `packages/core` or `packages/spec`.

---

## 7. Pluggable Provider Interfaces (`packages/protocol`)

All interfaces use **plain JSON-serializable DTOs** (preserving the future RPC boundary for Rust `runnerd`).

### 7.1 `SandboxProvider`

```ts
export interface SandboxCapabilities {
  supportedOs: Array<"linux" | "macos" | "windows">;
  networkPolicyEnforcement: "strict" | "best-effort" | "none";
  supportsLiveExec: boolean;
  maxSessionDurationSec?: number;
}

export interface SandboxProvider {
  readonly id: string;
  readonly capabilities: SandboxCapabilities;

  /** Map a resolved runner spec to an image or pre-warmed pool (e.g. ACA Session Pool). */
  resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget>;

  allocate(req: {
    taskId: string;
    runId: string;
    target: ResolvedRuntimeTarget;
    env: Record<string, string>;
    networkPolicy?: NetworkPolicy | null;
  }): Promise<SandboxHandle>;

  /** Stage virtual files (skills, MCP configs, restored checkpoints) without host bind mounts. */
  putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void>;

  /** Export files (git patch, CLI session state) for ArtifactStore checkpointing. */
  getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>>;

  execStream(
    handle: SandboxHandle,
    req: { cmd: string[]; cwd?: string; env?: Record<string, string>; timeoutSec?: number },
  ): AsyncIterable<ExecStreamChunk>;

  release(handle: SandboxHandle): Promise<void>;
}
```

### 7.2 `HarnessAdapter`

```ts
export interface HarnessAdapter {
  readonly type: string; // e.g. "claude-code" | "codex" | "mock"

  /** Paths inside the sandbox containing resumable session history (for gate checkpoints). */
  readonly sessionStatePaths: string[];

  /** Produce config files to stage into the sandbox (outside tracked git paths). */
  buildStagedFiles(ctx: {
    systemPrompt: string;
    skills: ResolvedSkill[];
    mcpServers: Record<string, McpServerEntry>;
  }): Record<string, string>;

  buildCommand(req: {
    prompt: string;
    model?: string;
    reasoningLevel?: string | null;
    resumeSessionId?: string;
    authEnv: Record<string, string>;
  }): { cmd: string[]; env: Record<string, string> };

  parseOutputLine(line: string): NormalizedEvent | null;
}
```

### 7.3 Remaining 4 Ports (Minimal Contracts)

```ts
export interface ArtifactStore {
  put(key: string, data: Uint8Array | ReadableStream, meta?: Record<string, string>): Promise<ArtifactRef>;
  get(key: string): Promise<Uint8Array | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

export interface SecretProvider {
  resolve(
    names: string[],
    scope: { factoryName: string; workerName?: string; purpose: "worker" | "webhook" | "scorer" },
  ): Promise<Record<string, string>>;
}

export interface GateNotifier {
  readonly id: string;
  notifyGateOpened(gate: GateRecord, task: TaskSummary): Promise<void>;
  notifyGateResolved?(gate: GateRecord): Promise<void>;
}

export interface TriggerIngress {
  readonly provider: string;
  verifyAndNormalize(req: IncomingHttpRequest): Promise<NormalizedTriggerEvent | null>;
}
```

### 7.4 `NormalizedEvent` Stream

Every harness normalizes stdout into one unified event union stored in `events` and streamed via SSE:

- `session_init` (`{ sessionId, model, harnessType }`)
- `assistant_text` (`{ text }`)
- `tool_use` (`{ callId, name, input }`)
- `tool_result` (`{ callId, output, isError }`)
- `usage` (`{ inputTokens, outputTokens, cachedInputTokens, costUsd? }`)
- `stage_transition` (`{ fromStage, toStage, reason }`)
- `gate_opened` / `gate_answered`
- `run_completed` (`{ status, summary, outputs }`)
- `error` (`{ code, message, fatal }`)

---

## 8. Durable Blueprint FSM & Data Model (`packages/core`)

### 8.1 Why an Explicit DB FSM (and Not DBOS/Temporal)

- **Task vs. Run durability:** Coding CLIs (`claude`, `codex`) are opaque subprocesses; no workflow engine can replay their internal tool calls. Instead, **the Task (Blueprint graph)** is durable in the DB, while **a Run** is recovered via `ArtifactStore` checkpoint + `--resume` (or stage retry).
- **Blueprints *are* state machines:** Modeling `scope_stack`, `runs`, and `gates` explicitly in SQL avoids replay-determinism constraints — making live Blueprint visualization, mid-flight human gate feedback, manual stage retries, and stage-targeted `benchmarks` straightforward SQL operations.
- **Zero local dependencies:** Runs directly on `bun:sqlite` locally and scales to multi-replica Azure Container Apps on PostgreSQL using `SELECT ... FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY`.

### 8.2 Relational Schema (Drizzle — SQLite & PostgreSQL)

1. **`factory_snapshots`**: `id`, `factory_name`, `git_sha`, `compiled_ir_json`, `created_at`
   - Pins every task and run to the exact compiled factory definition at launch time. The `id` is a hash of the content, so each version is stored once.
2. **`tasks`**: `id`, `snapshot_id`, `trigger_source`, `trigger_payload_json`, `prompt`, `status` (`queued | running | waiting_on_gate | completed | failed | cancelled`), `scope_stack_json`, `version`, `lease_owner`, `lease_expires_at`, `budget_json`, `retried_at`, `created_at`, `updated_at`
   - `version` counts the saved steps. `commitTaskStep` saves the next position with its run or gate only if `version` and `lease_owner` still match. `stopTask` and `retryTask` raise it too, so a server that was busy with the task notices.
   - `budget_json` is the task's own limit on tokens and cost, child runs included. `retried_at` starts the stage limit's count again.
   - `scope_stack_json`: ordered stack of `{ scopePath, currentStage, scopeWorker, sessionId, previousRunId }`. Each frame points at the task session that owns its conversation; Older frames that still carry `activeSessionId`/`activeCheckpointKey` have their runs adopted into the derived sessions on resume and the deprecated fields are no longer written. Handles flat blueprints and arbitrarily nested scopes cleanly.
   - While stages run at the same time, the top frame has `parallel`: the run and snapshot they started from, the scope session, one branch per stage with its own stack and last run, and later the run of the merge. One server holds the task's lease and works on all of them. Their steps are saved one at a time, so `version` still counts them.
3. **`task_sessions`**: `id`, `task_id`, `worker_name`, `is_root`, `parent_session_id`, `scope_path`, `primary_run_id`, `harness_session_id`, `latest_snapshot_key`, `latest_run_id`, `created_at`, `updated_at`
   - One worker conversation per task (the root session is the foreman's work-item thread). Consecutive stages of the same worker—including send-backs and revisions—resume `harness_session_id`/`latest_snapshot_key`; a different worker gets a child session whose `parent_session_id` is the dispatching session. Parallel branches get fresh child sessions; the merge run stays in the scope session. `deriveTaskSessions`/`reconcileTaskSessions` rebuild and adopt sessions for tasks whose runs predate `session_id`.
4. **`runs`**: `id`, `task_id`, `parent_run_id`, `session_id`, `scope_path`, `stage_name`, `worker_name`, `harness_type`, `harness_session_id`, `sandbox_target`, `status`, `inputs_json`, `outputs_json`, `usage_json`, `restarted_message_id`, `factory_snapshot_id`, `started_at`, `finished_at`
   - `factory_snapshot_id` is empty for a Blueprint's stages, which use their task's `snapshot_id`.
   - Stage runs are children of the task's long-lived foreman run once it exists; the foreman run has no `stage_name`, lives in the root session, and is woken by follow-up turns for transitions, gates, user messages and worker questions.
   - `restarted_message_id` is the message whose turn started again after a server stopped. It starts again only once.
5. **`gates`**: `id`, `task_id`, `run_id`, `stage_name`, `gate_name`, `kind` (`gate | question`), `prompt`, `expected_outputs`, `status` (`open | answered | expired`), `response_answer`, `response_note`, `answered_by`, `checkpoint_key`, `created_at`, `answered_at`
   - Declared Blueprint approvals keep `kind` omitted/`gate`; a foreman's ad-hoc `ask_user` question is `kind: "question"` and has no transition semantics.
6. **`events`**: `id`, `task_id`, `run_id`, `stage_name`, `seq`, `kind`, `payload_json`, `ts`
   - Tagged by `(task_id, run_id, stage_name)` so `workers`, `stages`, and `scopeMode: task` scorers query the exact same log.
7. **`scores`**: `id`, `task_id`, `run_id`, `stage_name`, `scorer_name`, `label`, `score`, `passed`, `rationale`, `model_used`, `created_at`

### 8.3 Blueprint Execution Loop

1. **Claim:** The server that starts or resumes a task takes a row lease and renews it while it works. `TaskRecoveryLoop` claims `queued` and `running` tasks, and `waiting_on_gate` tasks whose gate was answered, when no server holds their lease (`SKIP LOCKED` on Postgres, transaction on SQLite).
2. **Stage Dispatch:** Inspect the top frame of `scope_stack`:
   - If the stage is an **inline nested scope**, push a new frame onto `scope_stack` initialized at `nested.start.to`.
   - If the stage is a **leaf stage** with `stage.worker === previousStage.worker` in the same scope, reuse the sandbox (or restore from checkpoint) and invoke `--resume <sessionId>`.
   - If `stage.worker` differs, allocate a sandbox with `stage.worker`'s resolved runner, secrets, skills, and MCP servers, passing `inputs`.
3. **Transition & Gate Evaluation:** When the CLI turn completes, the task's foreman agent (in its long-lived root-session run) reads the stage outputs and chooses among the declared `gates` and ordered `to` edges through validated control tools (`decide`, `open_gate`, `ask_user`, `message_worker`, `finish`, `read_session`, `read_run`). Rules mode, mock harnesses, and repeated invalid foreman replies fall back to the evaluator:
   - Each worker's stages share one task session. A different worker gets a child session, and revisions send work back to that worker's existing conversation. The chat opens on **Overview**. **Sessions** lists the **Factory Foreman** and worker conversations, **Timeline** shows outcomes and handoffs, and **Workflow map** shows the session tree. Ad-hoc `ask_user` gates record `kind: "question"` and pause the task like an approval while returning the answer to the foreman conversation.
   - **Gate opens:** Export git patch + `sessionStatePaths` to `ArtifactStore`, release sandbox, create `gates` row (`open`), set `task.status = waiting_on_gate`, fire `GateNotifier`.
   - **Transition to sibling stage:** Advance `scope_stack` top to `nextStage`.
   - **Transition to `end`:** Pop `scope_stack`. If empty, mark `task.status = completed` and enqueue eligible `scorers`.
4. **Non-Blueprint Factories:** If `factory.yaml` omits `blueprint`, run the `foreman` with a small host-side control MCP exposing `spawn_worker(worker, prompt)` strictly validated against `spawnableBy`.

---

## 9. Caching Architecture & Safety Guardrails

Caching is layered directly onto our existing ports rather than introducing Redis or a separate cache cluster in v1:

| Layer | Cache Key | Local Dev Implementation | Azure ACA Implementation | When to Build |
| --- | --- | --- | --- | --- |
| **1. Runner Image & Setup** | `sha256(dockerImage + setupCommands + harnessVer)` | Derived local Docker image `factory-runner:<hash>` | Pre-baked ACR image via `factory runners build --push` backing warm ACA Session Pools | Slice 2 (local) / Slice 6 (ACA) |
| **2. Git Repo Objects** | `(forge, owner, repo)` | Bare mirror in `~/.factory/cache/repos/` + `git clone --reference` | Periodically refreshed `.tar.zst` bundle in Azure Blob (`ArtifactStore`) | Slice 2 (local) / Slice 6 (ACA) |
| **3. Dependency / Build Cache** | `(factory, runner, trustTier, lockfileHash)` | `actions/cache`-style `restore`/`save` over Local FS `ArtifactStore` | Same `restore`/`save` over Azure Blob `ArtifactStore` | Slice 6 |
| **4. Gate Checkpoints** | `checkpoints/<taskId>/<runId>.tar.zst` | Local FS `ArtifactStore` | Azure Blob `ArtifactStore` | Slice 3 |
| **5. LLM Prompt Cache Warmth** | Deterministic prompt/skill prefix + `sessionId` | Sorted IR + same-worker `--resume` | Same (plus optional LLM gateway) | Slice 1 & Slice 3 |
| **6. Spec & Future Imports** | `(repoPath, gitSha)` | In-memory memoization in `factory serve` | Same | Slice 4 |

### Mandatory Cache Security & Correctness Guardrails

1. **No Cross-Trust Cache Poisoning:** Scope writable dependency caches by `(factory, runner, trustTier)`. Untrusted triggers (e.g., external issue triage) get read-only cache access and never write to caches consumed by high-privilege implementation/release workers.
2. **Zero Secrets in Cached Artifacts:** Never persist `.npmrc`, git credentials, or API keys inside derived runner images or `ArtifactStore` tarballs; inject credentials transiently at runtime or via the egress proxy.
3. **Clean Benchmark Isolation:** Git object and package caches are allowed for `benchmarks/` (to reach pinned `startingRepoRefs` quickly), but LLM responses and dirty build artifacts are never cached across trials.

---

## 10. Security, Networking & Azure Container Apps Reference Profile

### 10.1 Security & Network Policy

- **Secrets Isolation:** Factory files contain secret *names* only. `SecretProvider.resolve(...)` resolves only the worker's *effective* `secrets` list (honoring list replacement).
- **Git Cleanliness:** Runtime-staged MCP configs, prompts, and skills are placed in container home/runtime directories (`~/.claude/`, `~/.codex/`, `/run/factory/`) or excluded via `.git/info/exclude` so coding CLIs never commit runtime scaffolding into PRs.
- **`networkPolicy` Enforcement:**
  - *Local Docker:* Worker containers attach to an `--internal` Docker network with `HTTP_PROXY`/`HTTPS_PROXY` routed to a lightweight Bun HTTP `CONNECT` proxy enforcing `allowedHosts` / `deniedHosts` (an empty `{}` policy denies all non-platform egress).
  - *Cloud / ACA:* Enforced via VNet egress rules / proxy sidecar or Azure Firewall; providers declare `networkPolicyEnforcement` in `SandboxCapabilities` and fail closed if strict enforcement is requested on an unsupported backend.
- **Git / Forge Credentials:** Prefer short-lived, repository-scoped GitHub App / Forge tokens minted on the control plane over long-lived personal access tokens inside sandboxes.

### 10.2 Azure Container Apps Reference Deployment

- **Control Plane:** Stateless **Azure Container App** (Bun runtime, scales 1..N replicas via HTTP + Postgres `SKIP LOCKED` task leases + `LISTEN/NOTIFY` SSE fan-out), authenticated via **Managed Identity**.
- **Worker Sandboxes:** **Azure Container Apps Dynamic Sessions** (custom container session pools) providing Hyper-V microVM isolation per worker run, backed by pre-built runner images in **Azure Container Registry (ACR)**.
- **Data & Secrets:** **Azure Database for PostgreSQL Flexible Server** (`StateStore`), **Azure Blob Storage** (`ArtifactStore` for gate checkpoints, repo bundles, dependency caches), **Azure Key Vault** (`SecretProvider`).
- **Human Gates:** Built-in Web Control Plane + **Microsoft Teams** adaptive-card notifier (`adapter-notify-teams`).

### 10.3 Future Rust `runnerd` Extraction Path

When graduating to self-hosted bare-metal microVM fleets (Firecracker / Cloud Hypervisor):
- Keep `packages/spec`, `packages/core`, `packages/harnesses`, and `apps/web` untouched.
- Implement a Rust daemon (`runnerd`) serving the `SandboxProvider` contract from `packages/protocol` over gRPC or HTTP+NDJSON (managing microVMs, overlayfs/ZFS copy-on-write workspace snapshots, and a `hyper`/`tokio` TLS/SNI egress & credential-injecting proxy).
- Plug a thin `RemoteRunnerProvider` client into `runtime.yaml`.

---

## 11. v1 Build Sequence & Slice Definitions of Done

We build strictly in **vertical slices**, committing and testing each slice before starting the next.

### Slice 1 — Foundation, `v0.2.0` Spec Compiler & CLI
- **Build:**
  - Initialize Bun workspaces monorepo (`tsconfig`, linting, Vitest/`bun test`).
  - `packages/spec`: bundle official Open Factory Spec `v0.2.0` JSON Schemas; build YAML/frontmatter parser (duplicate-key rejection, line spans), `ajv` Draft 2020-12 validator, full semantic validator, inheritance flattener, deterministic `CompiledFactory` IR, `runnerHash`, and fail-closed guards for `hooks` / `extends`.
  - `packages/protocol`: all 6 TypeScript provider interfaces, `NormalizedEvent` union, and conformance test harnesses.
  - `examples/sample-factory/`: complete valid `v0.2.0` factory (foreman + implementer + blueprint + gate + linux runner + skill + scorer).
  - `apps/cli`: `factory validate`, `factory inspect`, `factory doctor` (initial checks).
- **Definition of Done:**
  - `factory validate examples/sample-factory` passes cleanly.
  - Comprehensive unit test suite covering every `SPEC.md §4` & `§5` rule (inheritance edge cases, `null` inherit vs. clear, unreachable `end`, cyclic worker scopes, duplicate stage names, multi-forge disambiguation, fail-closed `hooks` & `extends`).

### Slice 2 — Local Docker Sandbox & Pluggable Coding Harnesses
- **Build:**
  - `packages/adapter-sandbox-docker`: `SandboxProvider` with derived image layer caching (`runnerHash`), bare-repo mirror cache (`--reference`), `putFiles`/`getFiles` over tar streams, internal-network `CONNECT` egress proxy enforcing `networkPolicy`.
  - `packages/adapter-harness-claude`, `packages/adapter-harness-codex`, `packages/adapter-harness-mock`: config staging, CLI command building, NDJSON `NormalizedEvent` parsing.
  - `packages/adapter-secrets-env`: `.env.secrets` / env resolver.
  - `apps/cli`: single-worker `factory run` streaming normalized events to terminal.
- **Definition of Done:**
  - `SandboxProvider` and `HarnessAdapter` conformance test suites pass.
  - End-to-end local Docker run executes a worker against a real Git repo with mounted skills, isolated secrets, and enforced `networkPolicy` (`{}` verified to block outbound internet).

### Slice 3 — Durable Blueprint FSM, Human Gates & Scorers
- **Build:**
  - `packages/adapter-store-drizzle`: 6-table Drizzle schema (`bun:sqlite` + PostgreSQL migrations) and Local FS `ArtifactStore`.
  - `packages/core`: Blueprint FSM orchestrator (scope stack, inline `--resume` for same-worker stages, child-run dispatch for different-worker stages, non-blueprint `spawnableBy` mode), structured transition/gate evaluator, stateless gate pause/checkpoint/resume, and post-run `ScorerEngine`.
  - `apps/cli`: `factory gate list`, `factory gate respond`, `factory runs`, `factory scores`.
- **Definition of Done:**
  - Full multi-stage Blueprint (`triage -> spec [gate] -> implement -> handoff`) runs end-to-end with `mock` harness in CI and `claude-code` locally.
  - Stopping and restarting the process while a task sits in `waiting_on_gate` resumes cleanly from `ArtifactStore` checkpoint after `factory gate respond` (both `revise` loop and `approve` path).
  - Post-run `scorer.md` grades completed stages/tasks and persists structured labels/scores.

### Slice 4 — Local Web Control Plane (`factory serve`)
- **Build:**
  - `packages/core` HTTP + SSE API server (`tasks`, `runs`, `events`, `gates`, `scores`, `blueprint` graph endpoint).
  - `apps/web` (React + Vite + Tailwind + React Flow): live pulsing Blueprint DAG, Stage Inspector (live transcript stream, inputs/outputs, usage), Gate Inbox (approve/revise with feedback), and Score explorer.
  - `apps/cli`: `factory serve` launching API + Web UI.
- **Definition of Done:**
  - Starting `factory serve` opens a live interactive dashboard where a user can trigger a task, watch stages advance in real time, answer an open gate from the browser, and inspect post-run scorer verdicts.

### Slice 5 — Event Ingress, Webhooks & Automations
- **Build:**
  - `webhooks/<name>.yaml` ingress with `token`, `url-token`, and cryptographic `signature` verification (`github`, `standard-webhooks`, `sentry`, etc.) plus delivery ID deduplication.
  - UTC cron scheduler for `provider: schedule, event: cron_fired`.
  - `automations/<name>/automation.md` filter matcher and dispatch (worker-targeted with overrides, or stage-targeted without overrides).
- **Definition of Done:**
  - Signed webhook payloads and cron schedules trigger matching automations into the Blueprint FSM with idempotency verified on duplicate delivery IDs.

### Slice 6 — Cloud & Azure Container Apps Reference Profile (v1 Release)
- **Build:**
  - PostgreSQL multi-replica verification (`SKIP LOCKED` leases + `LISTEN/NOTIFY` SSE fan-out).
  - `packages/adapter-sandbox-azure-aca`: ACA Dynamic Sessions `SandboxProvider` + `factory runners build --push` for ACR warm pools.
  - `packages/adapter-secrets-azure-kv` (Managed Identity) + Azure Blob `ArtifactStore` (gate checkpoints, repo bundles, `actions/cache`-style dependency cache).
  - `packages/adapter-notify-teams`: Microsoft Teams GateNotifier.
  - Deployment templates (Bicep / Terraform), plugin authoring guide, and open-source release docs.
- **Definition of Done:**
  - The exact same `examples/sample-factory/` repository executes end-to-end on both Local Docker and Azure Container Apps + ACA Dynamic Sessions with zero changes to `factory.yaml`.

---

## 12. Open Questions to Resolve During Implementation

1. **Transition & Gate Evaluator Model:** Should the small structured-output transition/gate check default to the enclosing scope worker's model, or allow a dedicated fast/cheap router model in `runtime.yaml` (e.g., Haiku / GPT-4.1-mini) to minimize latency between stages?
2. **Same-Worker Sandbox Reuse vs. Fresh Container:** On local Docker, keeping the container warm across consecutive same-worker stages is fast; on ACA Dynamic Sessions, should we keep the same session ID alive across fast back-to-back stages and only checkpoint to Blob Storage when a human gate opens or a session nears idle timeout? *(Recommended: yes.)*
3. **Git Push & PR Auth Boundary:** For v1, should sandboxes receive a short-lived repo-scoped GitHub App token via env/credential helper, or should git push / PR creation go through a host-side MCP tool? *(Recommended for v1: short-lived repo-scoped token with credential helper; optional MCP proxy later.)*
4. **CLI Harness Session Portability:** Verify exact `--resume` flags and session state directories for `claude-code` and `codex` versions pinned in Slice 2 so `ArtifactStore` checkpoint restoration works reliably across fresh containers.
