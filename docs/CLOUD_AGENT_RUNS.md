# DeepFactory — Cloud Agent Runs Architecture & API Specification

> **Status:** Implemented (Slices 7–10 complete)
> **Scope:** Slices 7–10 — Incorporating first-class **Cloud Agent Runs** (akin to Cursor Cloud Agents and Warp Cloud Agents) as the foundational execution primitive beneath DeepFactory Factories.
> **Related Docs:** [`docs/DESIGN.md`](./DESIGN.md) · [`README.md`](../README.md)

---

## 1. Motivation & Architectural Inversion

Today, DeepFactory executes agent work strictly as synchronous, fire-and-forget steps inside `BlueprintOrchestrator.runUntilBlocked()`:

- There is no standalone way to launch a background coding agent on a repository/branch outside a Blueprint.
- HTTP requests (`POST /api/tasks`) execute inline rather than being dispatched through an async worker queue, even though `StateStore` already defines `lease_owner`, `lease_expires_at`, and `FOR UPDATE SKIP LOCKED`.
- Sandboxes do not yet hydrate Git repositories, create working branches, capture diffs, or open pull requests (`RepoMirrorCache` exists in `packages/adapter-sandbox-docker` but is not yet invoked by `packages/core`).
- Runs cannot be cancelled mid-flight, steered with follow-up messages, or resumed after completion via workspace snapshots.

In both **Warp** (Automation Platform → Warp Factories) and **Cursor** (Cloud Agents → Automations), the **Cloud Agent Run** is the foundational compute primitive, and everything higher-level builds on top of it:

```mermaid
flowchart TB
  subgraph Surfaces["User & Trigger Surfaces"]
    WebUI["Web Control Plane\n(Runs UI + Blueprints UI)"]
    CLI["deepfactory CLI\n(agent run / serve)"]
    API["REST + SSE API\n(/api/v1/runs)"]
    Triggers["Webhooks / Cron / Integrations\n(GitHub, Sentry, Linear, Slack)"]
  end

  subgraph Higher["Higher-Level Orchestration"]
    BP["BlueprintOrchestrator\n(Stages, Scopes, Human Gates)"]
    Multi["Multi-Agent Orchestrator\n(Parent -> Child Runs + Mailbox)"]
    Bench["Benchmark Runner\n(Matrix Trials + Scorers)"]
  end

  subgraph Primitive["Foundational Primitive: Cloud Agent Run Engine"]
    Queue["Durable Run Queue\n(Postgres SKIP LOCKED / SQLite)"]
    Worker["RunWorkerPool\n(Async Leases, Heartbeats, Cancel)"]
    Hydrate["WorkspaceManager\n(Repo Clone, Branch, Snapshot Restore/Capture)"]
    Forge["CodeForgeAdapter\n(Push Branch, Open/Update PR)"]
  end

  subgraph Ports["Existing Pluggable Ports (packages/protocol)"]
    Sandbox["SandboxProvider\n(Docker / DinD / Local / Azure ACA)"]
    Harness["HarnessAdapter\n(claude-code / codex / mock / custom)"]
    Store["StateStore + ArtifactStore + SecretProvider"]
  end

  Surfaces --> Higher
  Surfaces --> Primitive
  Higher --> Primitive
  Primitive --> Ports
```

**Key architectural benefit:** Every improvement to the Cloud Agent Run primitive — repo checkout, diff capture, live streaming, cancellation, follow-up continuation, PR creation, cost tracking — automatically upgrades **both** standalone cloud agents **and** every Factory Blueprint stage, automation, and benchmark trial.

---

## 2. Core Domain Model

### 2.1 Unified `Run` Model (Standalone + Factory + Child)

Rather than maintaining two parallel execution tables (`runs` for Blueprints and a separate `cloud_runs` table for standalone agents), we extend the existing `runs` model additively:

| Field | Type | Notes |
|---|---|---|
| `id` | `string` (`run_...`) | Stable external run identity across turns and cloud-to-cloud continuations. |
| `taskId` | `string \| null` | **Nullable** (`null` for standalone Cloud Agent Runs; set when owned by a Blueprint `Task`). |
| `parentRunId` | `string \| null` | Already in schema; links child runs in multi-agent orchestration. |
| `externalRef` | `string \| null` | Optional idempotency/correlation key (e.g. `github:acme/api#412`, `slack:C123:170000.1`). |
| `title` | `string \| null` | Short human-readable summary (derived from initial prompt or caller-provided). |
| `triggerSource` | `string` | `web` \| `cli` \| `api` \| `blueprint` \| `automation:<name>` \| `webhook:<name>` \| `parent:<runId>`. |
| `factoryName` | `string \| null` | Optional factory context when run uses a factory worker/runner definition. |
| `factorySnapshotId` | `string \| null` | The factory version the run started with, also used for its replies and child runs. Blueprint stages use their task's `snapshotId`. |
| `workerName` | `string` | Worker profile name (or `"adhoc"` for standalone runs without a worker file). |
| `stageName` | `string \| null` | Set only for Blueprint stage runs. |
| `scopePath` | `string[]` | Blueprint scope path (`[]` for standalone runs). |
| `harnessType` | `string` | `claude-code` \| `codex` \| `mock` \| custom adapter ID. |
| `model` | `string \| null` | Effective model requested for the run. |
| `reasoningLevel` | `string \| null` | Optional reasoning effort (`low`, `medium`, `high`, etc.). |
| `runnerName` | `string \| null` | Runner spec name (e.g. `linux-standard`) or ad-hoc Docker image ref. |
| `sandboxTarget` | `string \| null` | Resolved image tag or Azure ACA session pool reference. |
| `repoSpec` | `RunRepoSpec \| null` | Target repository (`cloneUrl`, `codeForge`, `owner`, `name`, `baseBranch`, `workingBranch`, `autoCreatePr`, `prDraft`). |
| `status` | `RunStatus` | `queued` \| `running` \| `paused_on_gate` \| `succeeded` \| `failed` \| `cancelling` \| `cancelled`. |
| `harnessSessionId` | `string \| null` | Latest resumable session/thread ID reported by the `HarnessAdapter`. |
| `workspaceSnapshotKey` | `string \| null` | Latest `ArtifactStore` key for cloud-to-cloud continuation. |
| `gitOutcome` | `RunGitOutcome \| null` | `{ baseSha, headSha, branchName, filesChanged, insertions, deletions, prUrl, prNumber, pushed }`. |
| `usage` | `UsageMetrics \| null` | Cumulative token counts and USD cost across all turns of the run. |
| `leaseOwner` | `string \| null` | Worker replica ID currently executing this run. |
| `leaseExpiresAt` | `string \| null` | Lease expiry timestamp (renewed via heartbeat). |
| `cancelRequestedAt` | `string \| null` | Set on cancel request; triggers sandbox abort across replicas. |
| `errorCode` / `errorMessage` | `string \| null` | Structured failure diagnostics when `status = 'failed'`. |
| `createdAt` / `startedAt` / `finishedAt` / `updatedAt` | `string` | ISO-8601 UTC timestamps. |

### 2.2 Run Turns / Follow-Up Queue (`run_messages`)

Every prompt sent to a run — the initial prompt **and** every subsequent follow-up or steering instruction — is persisted as an ordered row in `run_messages`:

| Field | Type | Notes |
|---|---|---|
| `id` | `string` (`msg_...`) | Unique turn/message ID. |
| `runId` | `string` | FK → `runs.id`. |
| `seq` | `number` | Monotonic per-run message sequence (`1, 2, 3...`). |
| `role` | `'user' \| 'system'` | Message sender role. |
| `author` | `string \| null` | Optional user email/handle or `"blueprint"` / `"parent:<runId>"`. |
| `content` | `string` | Prompt / follow-up instruction text. |
| `status` | `'queued' \| 'running' \| 'completed' \| 'failed' \| 'cancelled'` | Tracks turn execution state. |
| `snapshotKey` | `string \| null` | `WorkspaceSnapshotBundle` captured at the end of this turn. |
| `createdAt` / `startedAt` / `finishedAt` | `string \| null` | Turn lifecycle timestamps. |

**Why this model is so clean:**
- Follow-ups work uniformly across **every** run state (matching Warp's `POST /agent/runs/{runId}/followups` semantics):
  - **Run is `queued`:** Message is appended to `run_messages` (executed in order once claimed).
  - **Run is `running`:** Message is stored as `queued`; as soon as the current turn finishes (or immediately after `interrupt`), the worker executes the next queued message inside the **same live sandbox** (zero cold start!).
  - **Run is `succeeded`, `failed`, or `cancelled`:** Message is stored as `queued` and the run transitions back to `queued`. The worker allocates a fresh sandbox, restores the prior `workspaceSnapshotKey` (repo branch + diff + untracked files + harness session state), and executes the follow-up with `--resume` — appending to the **same run conversation**.
  - **Run is `paused_on_gate`:** Rejected with `409 Conflict` (`Respond to the open human gate instead`).

### 2.3 Run State Machine

```mermaid
stateDiagram-v2
  [*] --> queued: POST /api/v1/runs
  queued --> running: RunWorker claims lease
  queued --> cancelled: POST /cancel

  running --> succeeded: All queued turns exit 0 + snapshot saved
  running --> failed: Turn exit != 0 or infra error + snapshot saved
  running --> paused_on_gate: Blueprint stage opens human gate
  running --> cancelling: POST /cancel
  cancelling --> cancelled: Sandbox killed & released

  paused_on_gate --> queued: Human answers gate

  succeeded --> queued: POST /followups (cloud-to-cloud resume)
  failed --> queued: POST /followups (resume/retry with snapshot)
  cancelled --> queued: POST /followups (resume from last snapshot)
```

---

## 3. Execution Lifecycle & Workspace Continuity

### 3.1 Async Execution Sequence

```mermaid
sequenceDiagram
  autonumber
  actor Caller as Web UI / CLI / API / Blueprint
  participant API as Control Plane HTTP/SSE
  participant DB as StateStore (Postgres / SQLite)
  participant Worker as RunWorkerPool
  participant Artifacts as ArtifactStore
  participant Sandbox as SandboxProvider (Docker / ACA)

  Caller->>API: POST /api/v1/runs { prompt, repo, harness, ... }
  API->>DB: INSERT run (status=queued) + run_message #1 (queued)
  API-->>Caller: 202 Accepted { run }
  Caller->>API: GET /api/v1/runs/:id/stream (SSE)

  Worker->>DB: claimNextRunnableRun(workerId, ttlMs) [SKIP LOCKED]
  DB-->>Worker: run + pending run_messages
  Worker->>Sandbox: resolveRunner() + allocate(networkPolicy, env)

  Note over Worker,Sandbox: Phase A: Workspace Hydration
  Worker->>Sandbox: Clone repo (via RepoMirrorCache or HTTPS token) & checkout branch
  opt Resuming from prior snapshot
    Worker->>Artifacts: get(run.workspaceSnapshotKey)
    Worker->>Sandbox: Restore git patch + untracked files + harness session state
  end

  Note over Worker,Sandbox: Phase B: Turn Execution & Live Streaming
  Worker->>Sandbox: putFiles(staged prompt, skills, MCP config)
  Worker->>Sandbox: execStream(harness.buildCommand({ prompt, resumeSessionId }), { signal })
  loop NDJSON output lines
    Sandbox-->>Worker: stdout chunk -> NormalizedEvent
    Worker->>DB: appendEvent() + pg_notify(runId)
    DB-->>API: Event bus / LISTEN fan-out
    API-->>Caller: SSE event (tool_use, assistant_text, usage, ...)
  end

  Note over Worker,Artifacts: Phase C: Snapshot, Diff & Optional PR Delivery
  Worker->>Sandbox: Capture git diff, untracked files, headSha, harness session state
  Worker->>Artifacts: put(snapshots/<runId>/<msgId>.json)
  opt autoCreatePr && commits/changes present (a Blueprint task does this once, after its last run)
    Sandbox->>Worker: new commits, as a git bundle
    Worker->>Worker: git push deepfactory/<runId> from a temporary repository
    Worker->>API: CodeForgeAdapter.ensurePullRequest()
  end
  Worker->>Sandbox: release(handle)
  Worker->>DB: UPDATE run (status=succeeded, gitOutcome, workspaceSnapshotKey)
```

### 3.2 Workspace Snapshot Bundle (`WorkspaceSnapshotBundle`)

Extending the existing `CheckpointBundle` (`packages/core/src/checkpoint.ts`) so **every** completed or failed turn produces a portable snapshot in `ArtifactStore`:

```ts
export interface WorkspaceSnapshotBundle {
  version: 2;
  runId: string;
  messageId: string;
  capturedAt: string;
  harnessType: string;
  harnessSessionId?: string;
  git?: {
    baseBranch: string;
    workingBranch: string;
    baseSha: string;
    headSha: string;
    /** Last commit the turn shares with the branch it cloned. Unlike `headSha`, it's on the remote. */
    startSha?: string;
    /** Unified diff against `baseSha`, for people to read. It leaves out binary contents. */
    uncommittedDiff: string;
    /** Base64-encoded untracked non-ignored files (bounded by maxSnapshotBytes). */
    untrackedFiles: Record<string, string>;
    /** Base64-encoded binary patch from `baseSha` to the whole workspace, used to restore it. */
    restorePatch?: string;
    /** New files left out: past the size limit, or in a nested git repository. */
    unsavedFiles?: string[];
    /** Summary stats for fast UI rendering without parsing patches. */
    stats: { filesChanged: number; insertions: number; deletions: number };
  };
  /** Base64-encoded harness session state files (e.g. Claude / Codex session logs), with the run's secrets removed. */
  sessionFiles: Record<string, string>;
}
```

**Size & safety guardrails:**
- Snapshot capture enforces a configurable byte ceiling (`maxSnapshotBytes`, default `25 MiB`), skipping build artifacts/ignored directories (`git ls-files --others --exclude-standard`) and leaving out untracked files past the limit. The next turn emits a `SNAPSHOT_FILES_MISSING` error event that lists them.
- Restore merges the saved workspace into the working branch. On a conflict it goes back to the commit the turn started on. If the changes can't be restored, the turn fails before the agent starts and the snapshot is kept.
- Session files have their own 100 MiB limit. If the conversation is missing or can't be resumed, the turn runs in a new session and emits a `SESSION_NOT_RESTORED` error event.
- Secret values resolved via `SecretProvider` are **never** written into `.git/config`, snapshot bundles, or persisted events. Git gets the token per command, for the forge's own host only (`packages/core/src/git-auth.ts`).

### 3.3 Repo Hydration Across Sandbox Providers

| Sandbox Provider | Hydration Strategy |
|---|---|
| **`DockerSandboxProvider`** (Local / Dokploy VPS) | Uses host/volume `RepoMirrorCache` (`/data/repo-cache`) to refresh the bare mirror once, creates a fast local bundle/clone into `/workspace` via `docker cp` (no host bind mounts required, preserving strict sandbox isolation), then configures `origin` remote URL and checks out `deepfactory/<runId>`. |
| **`AcaDynamicSessionsSandboxProvider`** (Hybrid Dokploy → Azure ACA) | Executes shallow `git clone --branch <baseBranch>` directly inside the ACA microVM using an ephemeral short-lived token (or uploads a lightweight git bundle from Control Plane's `RepoMirrorCache` for private repos behind internal networks!). |
| **`LocalSandboxProvider`** (Dev / CI) | Uses `RepoMirrorCache.cloneIntoWorkspace()` directly into the isolated temp workspace directory. |

### 3.4 Cancellation, Interrupts & Lease Recovery

1. **Lease Heartbeat:** While a `RunWorker` holds a run, it renews `lease_expires_at` every `leaseTtlMs / 3` (e.g. every 20s on a 60s lease) and checks `cancel_requested_at`.
2. **Crash Recovery:** A Blueprint task whose server stopped is claimed by another (or the restarted) server once its lease has expired, or at once after a clean stop. A stage that was cut short starts again once from the files it began with; if it is cut short again, it fails with `SERVER_STOPPED_NOT_RESTARTED`. The task's pull request is opened after the last stage, outside any run; a crash after `gitOutcome.pushStarted` was saved and before `pushed` was fails the task.
   Runs without an unfinished task are claimed with `claimCutOffRun`, and `planCutOffRun` decides what becomes of them. The same run is queued again (`restartRun`) rather than replaced, because its chat and links use its id. `restartedMessageId` is saved in the same statement, so each message starts again at most once.
3. **Hard Cancel (`POST /api/v1/runs/:id/cancel`):**
   - Sets `cancel_requested_at = NOW()` and `status = 'cancelling'` in DB.
   - Publishes `{ type: "cancel", runId }` on the local event bus + Postgres `NOTIFY`.
   - The worker holding the run triggers its `AbortController.abort()`, which kills the active `execStream` process (via `AbortSignal` added to `SandboxProvider.execStream`), releases the sandbox container/session, and transitions the run to `cancelled`.
4. **Turn Interrupt (`POST /api/v1/runs/:id/interrupt`):**
   - Stops only the active turn's command, inside the sandbox, and keeps the sandbox alive so the next queued follow-up message runs immediately against the current workspace.

---

## 4. Protocol & Database Evolution (Additive Changes)

### 4.1 `packages/protocol` Extensions

1. **Cancellable `SandboxProvider.execStream`:**
   ```ts
   export interface SandboxExecRequest {
     cmd: string[];
     cwd?: string;
     env?: Record<string, string>;
     timeoutSec?: number;
     signal?: AbortSignal; // NEW: allows deterministic cancel/interrupt
   }
   ```
2. **New Optional Port #7 — `CodeForgeAdapter`:**
   ```ts
   export interface CreatePullRequestInput {
     owner: string;
     repo: string;
     headBranch: string;
     baseBranch: string;
     title: string;
     body: string;
     draft?: boolean;
   }

   export interface PullRequestResult {
     number: number;
     url: string;
     state: "open" | "draft" | "merged" | "closed";
   }

   export interface CodeForgeAdapter {
     readonly forge: "github" | "gitlab" | "origin" | "bitbucket";
     getCloneUrl(owner: string, repo: string): string;
     resolveGitAuthEnv(scope: SecretScope): Promise<Record<string, string>>;
     createOrUpdatePullRequest(input: CreatePullRequestInput): Promise<PullRequestResult>;
   }
   ```
   - Slice 8 ships `GitHubCodeForgeAdapter` (using `GITHUB_TOKEN` / GitHub App installation token via `SecretProvider`), keeping the port cleanly open for GitLab, Bitbucket, and Origin adapters.
3. **`StateStore` Additions:**
   - `getRun(id: string): Promise<RunRecord | null>`
   - `listRuns(filter?: RunListFilter): Promise<RunRecord[]>`
   - `claimNextRunnableRun(leaseOwner: string, leaseTtlMs: number, filter?: { parentRunIds?: string[] }): Promise<RunRecord | null>`
   - `claimCutOffRun(leaseOwner: string, leaseTtlMs: number, runId?: string): Promise<RunRecord | null>`
   - `restartRun(id: string, leaseOwner: string, restartedMessageId?: string): Promise<boolean>`
   - `renewRunLease(runId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean>`
   - `requestRunCancel(runId: string, requestedAt: string): Promise<RunRecord | null>`
   - `appendRunMessage(msg: Omit<RunMessageRecord, "id" | "seq">): Promise<RunMessageRecord>`
   - `listRunMessages(runId: string): Promise<RunMessageRecord[]>`
   - `updateRunMessage(id: string, patch: Partial<RunMessageRecord>): Promise<void>`
   - `listEvents` supports querying by `runId` alone (when `taskId` is `null` for standalone runs!).

### 4.2 Database Migration (`0003_cloud_agent_runs_pg.sql` + SQLite equivalent)

All changes are strictly **additive** (existing Slice 1–6 data and queries continue working):

```sql
-- Allow standalone Cloud Agent Runs without a parent Blueprint task
ALTER TABLE runs ALTER COLUMN task_id DROP NOT NULL;
ALTER TABLE events ALTER COLUMN task_id DROP NOT NULL;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS title TEXT,
  ADD COLUMN IF NOT EXISTS trigger_source TEXT NOT NULL DEFAULT 'blueprint',
  ADD COLUMN IF NOT EXISTS external_ref TEXT,
  ADD COLUMN IF NOT EXISTS factory_name TEXT,
  ADD COLUMN IF NOT EXISTS model TEXT,
  ADD COLUMN IF NOT EXISTS reasoning_level TEXT,
  ADD COLUMN IF NOT EXISTS runner_name TEXT,
  ADD COLUMN IF NOT EXISTS repo_spec JSONB,
  ADD COLUMN IF NOT EXISTS workspace_snapshot_key TEXT,
  ADD COLUMN IF NOT EXISTS git_outcome JSONB,
  ADD COLUMN IF NOT EXISTS lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS error_code TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS pg_idx_runs_status_updated ON runs (status, updated_at);
CREATE INDEX IF NOT EXISTS pg_idx_runs_external_ref ON runs (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS pg_idx_runs_parent ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pg_idx_events_run_seq ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pg_idx_run_messages_run_seq ON run_messages (run_id, seq);
```

*(SQLite performs the equivalent schema creation / additive column initialization cleanly inside `SqliteStateStore.initSchema()`.)*

---

## 5. Control Plane HTTP & SSE API Contract (`/api/v1/runs`)

All existing `/api/*` endpoints (`/api/health`, `/api/factory`, `/api/tasks`, `/api/gates`, `/api/scores`, `/webhooks/*`) remain backward compatible. The new Cloud Agent Run API lives under `/api/v1/runs`:

| Method & Path | Purpose | Status |
|---|---|---|
| `POST /api/v1/runs` | Enqueue a new standalone Cloud Agent Run (`202 Accepted`; optional `?sync=true` for CLI/tests). | `202` / `201` |
| `GET /api/v1/runs` | List runs with filters (`?status=`, `?harness=`, `?repo=`, `?standalone=true`, `?parentRunId=`, `?limit=`). | `200` |
| `GET /api/v1/runs/:id` | Fetch run metadata, `gitOutcome`, `usage`, `messages` (turns), and latest error diagnostics. | `200` / `404` |
| `GET /api/v1/runs/:id/events` | Paginated normalized event history (`?afterSeq=0&limit=500`). | `200` |
| `GET /api/v1/runs/:id/stream` | Live SSE stream for a single run (`event`, `run_updated`, `message_updated`), supporting `?afterSeq=` replay on reconnect. | `200` |
| `GET /api/v1/runs/:id/diff` | Returns latest captured `git.uncommittedDiff`, `git.stats`, and changed file list from `ArtifactStore`. | `200` / `404` |
| `POST /api/v1/runs/:id/followups` | Submit a follow-up / steering prompt (`{ content, author? }`). Transparently queues, chains, or wakes a finished run from its workspace snapshot. | `200` / `409` |
| `POST /api/v1/runs/:id/cancel` | Hard-cancel a queued or running Cloud Agent Run and tear down its sandbox. | `202` |
| `POST /api/v1/runs/:id/interrupt` | Interrupt the currently executing turn while keeping the run open for follow-ups. | `202` |

### Example `POST /api/v1/runs` Request & Response

```json
// POST /api/v1/runs
{
  "prompt": "Fix the race condition in webhook retry backoff and add unit tests.",
  "title": "Fix webhook retry backoff race",
  "worker": "implementer",
  "harness": "claude-code",
  "model": "claude-sonnet-4-6",
  "runner": "linux-standard",
  "repo": {
    "codeForge": "github",
    "owner": "acme-eng",
    "name": "payments-api",
    "baseBranch": "main",
    "autoCreatePr": true,
    "prDraft": true
  },
  "externalRef": "github:acme-eng/payments-api#412"
}
```

```json
// 202 Accepted
{
  "run": {
    "id": "run_9f3c2a1b",
    "taskId": null,
    "status": "queued",
    "title": "Fix webhook retry backoff race",
    "workerName": "implementer",
    "harnessType": "claude-code",
    "model": "claude-sonnet-4-6",
    "runnerName": "linux-standard",
    "repoSpec": {
      "codeForge": "github",
      "owner": "acme-eng",
      "name": "payments-api",
      "baseBranch": "main",
      "workingBranch": "deepfactory/run-9f3c2a1b",
      "autoCreatePr": true,
      "prDraft": true
    },
    "createdAt": "2026-12-22T05:00:00.000Z"
  },
  "message": {
    "id": "msg_01",
    "runId": "run_9f3c2a1b",
    "seq": 1,
    "role": "user",
    "status": "queued"
  }
}
```

---

## 6. CLI & Web Control Plane UX

### 6.1 CLI Commands (`apps/cli`)

New `deepfactory agent` command group (works locally or against a remote self-hosted Control Plane via `--server http://...` / `DEEPFACTORY_SERVER_URL`):

```bash
deepfactory agent run "Add rate limiting to /api/login" \
  --repo acme-eng/payments-api --branch main \
  --harness claude-code --model claude-sonnet-4-6 --pr

deepfactory agent list [--status running|queued|succeeded|failed] [--json]
deepfactory agent logs <run-id> [--follow]
deepfactory agent diff <run-id>
deepfactory agent followup <run-id> "Also cover 429 Retry-After header in tests"
deepfactory agent cancel <run-id>
```

### 6.2 Web Control Plane (`apps/web`)

Add a dedicated **Cloud Runs** top-level tab (alongside **Blueprints**, **Gates**, and **Scores**):

1. **Launch Cloud Agent Dialog:** Select target repository (from `factory.yaml` repositories or custom Git URL + base branch), worker preset (optional), harness (`claude-code`, `codex`, `mock`), model, runner, and PR delivery toggle (`Push branch & open draft PR`).
2. **Runs Split View:**
   - **Left rail:** Filterable run list (`All`, `Active`, `Standalone`, `Factory`) with live status pills, repo/branch badge, harness badge, and elapsed time.
   - **Right workspace:**
     - Header bar: Title, status pill, repo/branch link, opened PR badge (clickable), token/cost pill, **Cancel** button (when active).
     - Sub-tabs: **Conversation** (interleaved user prompts/follow-ups, collapsible tool calls, streaming assistant responses) · **Diff** (rendered unified diff + file stats from `GET /api/v1/runs/:id/diff`) · **Details** (sandbox target, runner hash, snapshot key, raw normalized events).
     - **Sticky Follow-Up Composer** at the bottom of the Conversation tab: works during active runs (queues next turn) and after completion (triggers cloud-to-cloud snapshot resume seamlessly).

---

## 7. Self-Hosting & Scaling Model (Dokploy + Azure ACA)

### 7.1 Single-Service by Default, Horizontally Scalable When Needed

Add a single optional env var / `runtime.yaml` setting:

```yaml
worker:
  mode: ${DEEPFACTORY_MODE:-all}        # all (API + Worker in one container) | api | worker
  concurrency: ${DEEPFACTORY_WORKER_CONCURRENCY:-4}
  leaseTtlSec: 60
  pollIntervalMs: 1000
```

- **Small VPS / Docker Compose / Dokploy (`mode: all`):** Zero extra containers needed — the existing `control-plane` service runs both the HTTP/SSE API and an in-process `RunWorkerPool`. `concurrency` (default `4`) is one limit for queued runs and Blueprint stages (`RunSlots`).
- **Scaled Deployment (`mode: api` + `mode: worker` replicas):** Scale API and Worker containers independently against the same PostgreSQL + ArtifactStore (`Azure Blob` or shared volume). PostgreSQL `FOR UPDATE SKIP LOCKED` prevents double-claiming, and PostgreSQL `LISTEN/NOTIFY` fans out live events and cancel signals across replicas.

### 7.2 Relationship to Blueprint Tasks & LLM Evaluators

- `BlueprintOrchestrator` refactors `executeWorkerStage()` to delegate directly to `CloudAgentRunEngine.executeTurn()`, so Blueprint stages inherit repo hydration, cancellation, snapshots, and live streaming without duplicating sandbox logic.
- In Slice 9, we also replace the two remaining v1 placeholders:
  - `LlmBlueprintEvaluator` (alongside `DeterministicBlueprintEvaluator` for mock/CI) using structured JSON output to evaluate natural-language `when` clauses on stages and gates.
  - `LlmScorerJudge` (alongside `HeuristicScorerJudge` for mock/CI) running the scorer's rubric (`scorer.md`) with constrained classification output matching `labels[].value`.

---

## 8. Phased Implementation Plan (Slices 7–10)

Each slice is independently shippable, tested with `bun run verify`, and leaves `docker-compose.yml` working out of the box:

- **Slice 7 — Cloud Agent Run Engine, Async Worker & Follow-Up Continuation (Core Primitive)**
  - `0003` SQLite + Postgres migrations (`runs` extensions + `run_messages` table).
  - `AbortSignal` support in `SandboxProvider.execStream` (`LocalSandboxProvider`, `DockerSandboxProvider`, `AcaDynamicSessionsSandboxProvider`).
  - `CloudAgentRunEngine` + `RunWorkerPool` (async queue, `SKIP LOCKED` leasing, heartbeats, hard cancel, turn interrupt, end-of-turn `WorkspaceSnapshotBundle` capture & cloud-to-cloud follow-up restore).
  - `/api/v1/runs` HTTP + SSE endpoints (`create`, `list`, `get`, `events`, `stream`, `followups`, `cancel`, `interrupt`).
  - `deepfactory agent` CLI commands (`run`, `list`, `logs`, `followup`, `cancel`).
  - Refactor `BlueprintOrchestrator` to run on the same async engine & worker pool.

- **Slice 8 — Git Workspace Hydration, Diff Viewer, GitHub PR Delivery & Cloud Runs Web UI**
  - `WorkspaceManager` integrating `RepoMirrorCache` + ephemeral git credentials + branch creation + unified diff / untracked file capture.
  - `CodeForgeAdapter` port + `GitHubCodeForgeAdapter` (push branch & create/update draft/ready PR).
  - `GET /api/v1/runs/:id/diff` endpoint + `deepfactory agent diff`.
  - Web Control Plane **Cloud Runs** tab (Launch dialog, live streaming conversation, Diff viewer, Cancel button, Follow-up composer).

- **Slice 9 — Live LLM Blueprint Evaluator & Live LLM Scorer Judge**
  - `LlmBlueprintEvaluator` (Anthropic / OpenAI API or configured judge harness) wired into `runtime.yaml` with fallback to `DeterministicBlueprintEvaluator` in mock mode.
  - `LlmScorerJudge` grading real run transcripts against `scorer.md` rubrics with on-demand re-scoring endpoint (`POST /api/v1/runs/:id/score`).

- **Slice 10 — Multi-Agent Orchestration & Benchmarks Engine**
  - Parent → child run spawning (`parentRunId`), durable `run_mailbox` table, MCP tool/CLI bridge allowing a running agent (any harness) to spawn, inspect, and message child Cloud Agent Runs.
  - Benchmark suite execution engine (`benchmarks/<suite>/suite.yaml`), Correctness Scorer matrix trials, and comparison table in Web UI.

---

## 9. Open Decisions to Confirm Before Slice 7

1. **Table strategy:** Extending `runs` with nullable `task_id` (recommended — single unified run ID & UI/API surface for both standalone and Blueprint runs) vs. creating a separate `cloud_runs` table.
2. **PR delivery default on standalone runs:** Opt-in per run (`autoCreatePr: false` by default, push branch + open draft PR when enabled) vs. always auto-creating a draft PR when a run modifies files.
3. **First `CodeForgeAdapter`:** Start with GitHub (`GITHUB_TOKEN` / GitHub App) in Slice 8, with GitLab/Origin/Bitbucket following the same port interface later.
4. **LLM Evaluator / Scorer timing:** Keep Slice 7 focused purely on the Cloud Agent Run Engine (zero external LLM API required to verify the engine + UI), then land real LLM Evaluator & Scorer Judge in Slice 9 — or pull Slice 9 ahead of Slice 8?
