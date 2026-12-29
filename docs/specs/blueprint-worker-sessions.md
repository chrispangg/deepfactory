# Spec: Worker sessions + agent foreman for Blueprint tasks (Warp Factory parity)

Status: **Design agreed — Option 1 (Warp's worker-session model) with an agent foreman (Warp's
foreman run). Ready to implement in slices.**
Grounding: `chrispangg/deepfactory` at `dc5bad1` (main, 2026-12-28) and Warp's
[Open Factory Spec §5.3](https://github.com/warpdotdev/open-factory-spec/blob/main/SPEC.md),
[Factory Blueprints](https://docs.warp.dev/factories/blueprints/),
[Factory Workers](https://docs.warp.dev/factories/factory-agents/),
[Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/),
[Multi-agent orchestration](https://docs.warp.dev/platform/orchestration/),
[Factory Blueprints blog](https://www.warp.dev/blog/factory-blueprints-a-new-format-for-defining-software-factories-as-code).
Every path and symbol below was checked in that tree; if line numbers drift, the symbol names are
authoritative.

Objective: DeepFactory is a self-hostable Warp Factories. **The user-facing experience should match
Warp's**; where Warp's docs leave a mechanic unspecified, this spec takes the closest rule and marks
it *decision*.

---

## 0. Summary of the decision

A Blueprint task must stop looking like **one merged transcript** produced by a server-side clerk.
Warp separates **work item**, **run**, **session** — and gives the work item a real **foreman agent**
that decides transitions. We copy both:

1. The **work item conversation is a real agent conversation**: the **foreman session**. It starts
   at intake, is the thread the user talks in, asks/answers gates, and owns the final handoff.
2. A **session** is one worker's agent conversation for that work item. Consecutive stages assigned
   to the same worker share it; a different worker gets a **child session**.
3. Returning to a worker (revision, send-back, re-entry) **continues that worker's existing
   conversation**.
4. **Who decides what happens next is the foreman agent**, not a keyword matcher or a one-shot
   model call. It reasons over real outputs, dispatches stages, opens gates, can ask the user and
   message workers. The server orchestrator remains the guardrail: it validates the choice against
   the Blueprint's declared edges/gates, owns leases, budgets, snapshots and step limits.
5. The UI shows the foreman conversation as the work-item thread and each worker session as its own
   transcript underneath ("View worker" in Warp), with stage boundaries visible inside a session.

DeepFactory already resumes the same harness session for consecutive same-worker stages, but (a)
the UI merges all runs, (b) the resume pointer is a frame-level `activeSessionId` cleared on worker
change and scope exit, (c) there is no foreman session and transition decisions come from
`LlmBlueprintEvaluator` (one-shot model call over a 4,000-char summary) or keyword matching, and
(d) delegated stages are sibling runs, not child runs. This spec fixes all four.

---

## 1. Target: how Warp Factory works (the UX bar)

### 1.1 Three objects

| Warp | Meaning | DeepFactory today |
| --- | --- | --- |
| **Work item** | One request (issue, Slack thread, web chat, MCP task). Keeps identity from intake to handoff across workers. | `TaskRecord` (`packages/protocol/src/ports.ts` L390) |
| **Run** | One worker execution. A request spans several runs as workers pick it up; related runs group under their parent in the Runs list. A run page shows timeline, cost and child runs, and **has no chat input**. | `RunRecord` (`ports.ts` L455) |
| **Session** | The worker's actual agent conversation. **View worker** opens that run's shared agent session: prompt, plan, commands, logs, follow-ups. | No first-class object; implied by `RunRecord.harnessSessionId` (L483) and `ScopeFrame.activeSessionId` (L297) |

### 1.2 The foreman agent (what we now also copy)

- The foreman is the **root scope's worker** (`blueprint.worker` MUST resolve to the foreman). It is
  an agent with its own session, model, harness and tools.
- It *"gathers the stage's inputs, runs stages assigned to itself, and delegates other stages to
  their workers. It reads the returned outputs and follows the matching transition, rather than
  repeating the worker's investigation or implementation."*
- It *"relays a worker's questions to you and sends your answers back to that worker."*
- *"Follow-ups and revisions continue the worker's existing conversation, retaining the findings,
  branch, and PR."*
- Gates are answered **in the foreman conversation** and the foreman relays. *"A work item's
  results can come from several workers, not only the foreman's conversation."*
- The Blueprint still defines the roads: the foreman picks among the declared outgoing edges; it
  cannot invent stages, skip a declared approval, or merge a PR.

### 1.3 What creates a new session vs continues one (Open Factory Spec §5.3)

- **Same worker** as the enclosing scope's worker → stage runs **inline** in that worker's session.
- **Different worker** → the scope's worker **dispatches a child run** with its own session, model,
  runner and environment; parent passes `inputs`, reads `outputs`.
- **Revisions** → the coordinator continues that worker's existing conversation for the work item.
- **Groups** → a nested stage group is its own scope, coordinated by its own worker.
- **Parallel branches** → independent runs; each has its own session.

### 1.4 What the user sees

- **Work item conversation** = the foreman's thread (Slack/Linear/web). Gates, questions, progress,
  final handoff.
- **Runs / sessions list** = one row per run/session, children grouped under their parent.
- **Run page** = timeline, cost, child runs; **View worker** opens the worker's session transcript,
  where follow-up instructions can be sent while the environment is alive.

---

## 2. DeepFactory today (facts this spec builds on)

### 2.1 Data model

| Concern | Today | Where |
| --- | --- | --- |
| Work item | `TaskRecord`: `scopeStack`, `status`, `prompt`, `budget`, `snapshotId` | `packages/protocol/src/ports.ts` L390-412 |
| Scope stack frame | `ScopeFrame { scopePath, currentStage, scopeWorker, activeSessionId?, activeCheckpointKey?, previousRunId?, retriedRunId?, parallel? }`. **One** session pointer per frame. | `ports.ts` L293-309 |
| Run | `RunRecord`: `taskId?`, `parentRunId?`, `scopePath`, `stageName?`, `workerName`, `harnessSessionId?`, `workspaceSnapshotKey?`, `inputs/outputs`, `usage` | `ports.ts` L455-503 |
| Stage runs vs child runs | Stage runs carry `taskId` + `stageName` + `scopePath`; **no `parentRunId`** — siblings under the task. `parentRunId` is used only by `spawnChildRun` for sub-agents (`multi-agent-mcp.ts` L697, `server.ts` L4807). | `orchestrator.ts` `enqueueStage` L1727-1766; `cloud-agent-runner.ts` `spawnChildRun` L1282+ |
| Store | `StateStore.listRunsForTask(taskId)`, `listRuns({ parentRunId })` | `ports.ts` L978; `adapter-store-drizzle` (sqlite + pg) |

### 2.2 Orchestrator behaviour

- **Root frame** starts with `scopeWorker: blueprint.worker` (the foreman) — `startTask` L429-438; a
  blueprint-free factory gets `createForemanFrame` L238-245.
- **Nested scope** pushes a frame with `scopeWorker: stage.worker` and `previousRunId`; no run
  represents the scope — `orchestrator.ts` L1047-1064.
- **Every stage** — including stages of a nested scope — becomes a task run via `enqueueStage`
  (L1727-1766), executed one at a time (or as parallel branches).
- **Resume pointer** — before a stage starts:
  `sameWorkerAsFrame = top.scopeWorker === worker.name || top.activeSessionId !== undefined`;
  `resumeSessionId = sameWorkerAsFrame ? top.activeSessionId : undefined` (L1080-1081). After the
  run: `top.activeSessionId = runResult.sessionId ?? top.activeSessionId`,
  `top.activeCheckpointKey = ...` (L1120-1122). Repo-backed tasks carry the git snapshot across every
  stage regardless of worker (L1085-1089).
- **Reset** — on leaving a stage: `if (scopeStack.length < leafDepth || frame.parallel ||
  next?.worker !== stage.worker) { frame.activeSessionId = undefined; frame.activeCheckpointKey =
  undefined; }` (L1484-1495). Consequences:
  - different worker → new session (matches Warp);
  - **send-back to an earlier worker** → new session (Warp resumes that worker's conversation) —
    **gap**;
  - **returning from a nested scope to the parent** → parent's session pointer is dropped (Warp's
    coordinator keeps its conversation) — **gap**;
  - `|| top.activeSessionId !== undefined` can only make a different worker resume a stale session
    id; it disappears when sessions are looked up by worker.
- **Parallel branches** — `splitIntoBranches` creates branch frames without `activeSessionId`
  (`parallel-stages.ts` L32-41), so each branch starts fresh. The merge run uses `top.scopeWorker`
  and has no `stageName` (L1294-1331).
- **Gates** — `createGate` attaches a gate to the asking stage's run (L287-305); answers are stored
  via `answerGate` and emitted as `gate_answered` (L499-518); feedback is injected as prompt text
  into the next stage (`describeGateFeedback` L282-285, used at L1095).
- **Stage summary** — `summarizeTaskStages` folds runs into one entry per stage name
  (`packages/core/src/task-stages.ts` L25-73).

### 2.3 Who decides transitions and gates today (the piece that is not Warp)

- The orchestrator asks a **`BlueprintEvaluator`** — no agent run, no session, no memory:
  - `orchestrator.ts` L1402 (`chooseStart`), L1530 (`findNextGate` → `evaluateGates`), L1550
    (`decideTransition` → `evaluateTransition`).
  - `DeterministicBlueprintEvaluator` (`evaluator.ts` L47-138): single unconditional edge resolves
    immediately; otherwise keyword-share matching over the task prompt + stage output summary, gate
    answer tokens matched against `when` text, scripted overrides for tests. Default when no model
    client is wired (`apps/cli/src/runtime.ts` L636-642).
  - `LlmBlueprintEvaluator` (`llm-judge.ts` L301-398): **one** model completion per decision with
    `Task Prompt`, `Stage Output Summary` (sliced to 4,000 chars), `Human Gate Answers` JSON, and
    the candidate edges; strict JSON `{nextStage, reason}`; falls back to the deterministic
    evaluator on error.
- Consequences today: decisions see a summary, not the worker's transcript or files; the decision
  maker cannot ask a worker a follow-up, cannot look at the repository, cannot ask the user a
  question unless a gate was pre-declared for that stage, and has no conversation to resume. The
  "chat" is a noticeboard assembled server-side from all runs (§2.5).

### 2.4 Factory Manager workspace (existing precedent, not blueprint path; formerly Foreman Coordinator)

`coordinator-loop.ts` (`CoordinatorLoop`: event wake loop, debounce, leases, rate limits) +
`coordinator-runner.ts` (`CoordinatorTurnRunner.runTurn`, ModelGateway direct model turns) +
`coordinator-tools.ts` (`COORDINATOR_TOOLS` L112-574: `store_*`, `create_task`, `update_task`,
`list_tasks`, `spawn_worker_run`, `start_blueprint_task`, `message_worker_run`, `stop_worker_run`,
`stop_blueprint_task`, `list_workspace_runs`, `get_worker_status`) already implement an
**agent-like coordinator with tools** for workspaces — server-side model turns, not a harness
session. It shows the tool/wake pattern works here; the blueprint foreman below is a real harness
run instead (so it has a session the UI can open, as Warp's does).

### 2.5 Web UI today

- `chat-source.ts`: `loadTask` fetches **every run of the task** and the task detail; `loadChat`
  maps any run id of a task to that task's chat (L37-55).
- `build-chat.ts`: `buildChat` merges the task prompt, human messages from **all** step runs, and
  all events/gates into one `Chat.turns`; `toTurns` sorts entries across runs by time (L295-298)
  and gives each run's first entry a `TurnStage` heading (L42-51, L311-317).
- `chat-view.tsx`: one transcript for the whole task; stage strip/outline above it; a **To**
  selector targets one of several active runs (L320-328); "Show in chat" scrolls to a stage heading
  inside the merged transcript.
- `continue-run.ts` `buildContinuePayload` (L21-47): a finished Blueprint cannot take replies — the
  message starts a **new standalone run**, with *"the agent … doesn't see this chat"*.
- Follow-ups to a single run use `POST /api/v1/runs/:runId/followups` (`server.ts` L4653;
  `api-client.ts` L342); that endpoint already resumes the run's harness session and snapshot.
- Docs asserting the merged behaviour: `apps/web/content/docs/(user-guide)/cloud-runs/live-streaming-and-diffs.mdx`
  L10 (*"A Blueprint's stages read as one conversation…"*) and the "Blueprint Stages" section;
  `followups-and-cancellation.mdx` ("A Blueprint that has ended…", "Replying to a Blueprint's
  Stage").

---

## 3. Delta map (Warp → DeepFactory)

| # | Warp expectation (UX-visible) | DeepFactory today | Gap / change | Severity |
| --- | --- | --- | --- | --- |
| D1 | Work item has **one conversation**; each worker has **its own session** under it | One merged transcript across all runs | Sessions; task chat = work-item thread; worker sessions open separately | **Core** |
| D2 | Session is per **(work item, worker)**; revisions and follow-ups continue it | Frame-level `activeSessionId`, cleared on worker change & scope exit | Persist sessions; look up by worker on every stage | **Core** |
| D3 | Different-worker stage is a **child run** of the coordinator, grouped under it | Sibling task runs with `scopePath`; no `parentRunId` | Stage runs become children of the foreman run; sessions grouped | High |
| D4 | The **foreman is an agent run with a session**, owning the work-item thread | No foreman run; thread synthesised from events | Foreman run per task = root session = work-item thread | **Core** |
| D5 | **The foreman decides** transitions and when gates open, reading real outputs | `BlueprintEvaluator`: keyword matcher or one-shot model call over a 4k-char summary; no memory, no tools, no follow-ups | Foreman control tools; server validates against declared edges/gates | **Core** |
| D6 | Foreman can ask the user ad-hoc questions and relay answers to workers | Only pre-declared stage gates; answers injected as prompt text into next stage | Foreman opens questions/gates, relays answer to the owning worker session | High |
| D7 | Workers can raise questions to the foreman mid-stage | No path; worker can only put it in its output summary | Worker→foreman message tools for blueprint runs (wake foreman) | Medium |
| D8 | Gates asked/answered in the work-item conversation | Gates rendered inline in merged chat; answer stored on gate | Keep gate records; render in foreman thread; mirror marker in owning session | Low |
| D9 | Follow-up in the work-item thread continues the relevant worker conversation | Follow-up targets active run; finished task → new standalone run | Foreman thread routes to owning session; session composer = run follow-up on session's latest run | Medium |
| D10 | Runs list → run page → **View worker** opens the session | No session navigation; "Show in chat" scrolls merged chat | Sessions panel + session view; foreman session included | **Core** (UI) |
| D11 | Stages inside one worker conversation stay legible | Stage headings inside merged transcript | Keep headings/handoff cards inside session transcripts | Low |
| D12 | Parallel branch semantics | Branch frames start fresh; merge run uses scope worker | *Decision*: branch runs get own child sessions; merge belongs to scope session | Medium |
| D13 | Docs & tests describe sessions + foreman | Docs assert one merged conversation; tests assume it | Update docs + tests (§7) | Medium |

---

## 4. Target design

### 4.1 Session model

New record (protocol/ports + store):

```ts
export interface TaskSessionRecord {
  id: string;                 // `sess-<8>`
  taskId: string;
  workerName: string;         // worker that owns the conversation
  /** True for the root session: the foreman's conversation / work-item thread. */
  isRoot?: boolean;
  /** The session that dispatched this one (parent scope's or the foreman's session). */
  parentSessionId?: string;
  /** Where the session was first created. */
  scopePath: string[];
  /** Long-lived run that owns the conversation (the foreman run; future live workers). */
  primaryRunId?: string;
  /** Harness session to resume on the next run of this session. */
  harnessSessionId?: string;
  /** Snapshot bundle to restore on the next run of this session. */
  latestSnapshotKey?: string;
  latestRunId?: string;
  createdAt: string;
  updatedAt: string;
}
```

- `RunRecord` gains `sessionId?: string`. Standalone runs and pre-migration runs may omit it;
  sub-agent child runs (`parentRunId` from `spawnChildRun`) keep their own conversation and are not
  task sessions.
- **Identity rule (decision):** one session per `(taskId, workerName)` — Warp's *"continues that
  worker's existing conversation **for the work item**"*. A session records the `scopePath` it was
  created in; the same worker used from another scope continues the same conversation.
  *Concurrency guard:* a session serves one run at a time. If a stage is dispatched while that
  worker's session is busy (parallel branches, or a same-worker parallel pair), the new run starts a
  **fresh child session** with `parentSessionId` = the busy session — never resume a live session
  concurrently.
- **Root session:** keyed `workerName = blueprint.worker` (foreman), `isRoot: true`, `scopePath:
  []`. It is a **real agent session**: its transcript is the foreman run's conversation, and it is
  the work-item thread (§4.3).

### 4.2 Orchestrator rules for stage sessions (replace `activeSessionId`/`activeCheckpointKey`)

Before a stage run is enqueued for `worker` in scope `frame`:

1. Find the task's session for `(taskId, worker.name)`.
2. **Inline** (`worker.name === frame.scopeWorker`): reuse that session. If absent, create a session
   with `parentSessionId = frame.sessionId`.
3. **Delegated** (`worker.name !== frame.scopeWorker`): reuse the worker's existing session if idle;
   otherwise create a fresh child session with `parentSessionId = frame.sessionId` (root frame's
   session = the foreman's).
4. Create the run with `sessionId`, `parentRunId = foremanRunId` (so stage runs group under the
   foreman run as children), `resumeSessionId = session.harnessSessionId`,
   `restoreSnapshotKey = session.latestSnapshotKey ?? latestWorkspaceSnapshotKey` (repo tasks keep
   carrying the latest snapshot as today). After the run: update `session.harnessSessionId`,
   `session.latestSnapshotKey`, `session.latestRunId`.
5. **Revisions / send-backs / re-entry** need no special case — steps 1–3 find the worker's session
   and resume it. **Remove** the `next?.worker !== stage.worker` and `scopeStack.length < leafDepth`
   resets (L1484-1495) and the `|| top.activeSessionId !== undefined` clause (L1080).
6. **Nested scopes:** pushing a nested frame ensures a session for `stage.worker` (child of the
   parent frame's session) and stores `frame.sessionId`. On leaving, the parent frame's session is
   untouched.
7. **Parallel branches:** each branch frame gets a new session for its stage worker (child of the
   scope session), never a shared resume; the merge run belongs to the scope's session.
8. **Gates:** gate records stay attached to the asking stage's run. The foreman thread renders them;
   the owning session transcript shows a compact question/answer marker.
9. `ScopeFrame.activeSessionId` / `activeCheckpointKey` become redundant once `frame.sessionId`
   exists. Read them for tasks already mid-flight at deploy time, then drop them (slice E).

### 4.3 Agent foreman (replaces evaluator-driven transitions)

**What it is.** One long-lived **foreman run** per Blueprint task, created at intake in the root
session:

- `workerName = factory.foreman`, `taskId`, `sessionId = <root session>`, `parentRunId` unset,
  `stageName` unset (a coordinator run, like Warp's foreman run).
- Executed by the same run engine and harness as any worker (the foreman worker's model, harness,
  tools, environment — `workers/foreman/worker.md` supplies instructions). Its session is viewable
  and steerable like any other session ("View worker").
- It is **woken by follow-up turns** on that same run (the mechanism exists: follow-ups on a run
  resume its harness session and snapshot, and a live run reuses its sandbox). The orchestrator
  posts a turn message on each event: task intake, stage finished (with outputs), gate answered,
  user message, worker question. One run record, one growing conversation.

**Decision protocol (control tools).** Blueprint foreman runs get a dedicated MCP tool server
(`blueprint-foreman`, modelled on `multi-agent-mcp.ts`) with a small, validated contract:

| Tool | Allowed when | Effect (server-validated) |
| --- | --- | --- |
| `decide({ nextStage, reason, note? })` | at a transition point | `nextStage` must be one of the current stage's declared `to` edges (or `end`). Server records a `TransitionDecision`, then enqueues that stage's run (optional `note` appended to the stage prompt). |
| `open_gate({ gateName })` | a gate declared on the current stage | Server opens the `GateRecord` (same table as today); task pauses like today; the answer is delivered back to the foreman conversation. |
| `ask_user({ question })` | any time | Opens an ad-hoc question record (a `GateRecord` with `kind: "question"`, no transition semantics). Task is `waiting_on_gate`; the answer returns to the foreman conversation. |
| `message_worker({ sessionId, text })` | a worker session exists | Posts a follow-up to that session's latest run (revision/rework without a new stage). Foreman is woken with the worker's reply. |
| `finish({ summary })` | current stage may go to `end`, or the task has no blueprint | Final handoff message in the work-item thread; task completes as today. |
| `read_session({ sessionId, tail? })`, `read_run({ runId })` | any time | Read-only look at worker output beyond the summary posted with the event. |

- **Invalid calls** return a tool error to the foreman in the same turn (it can retry). Repeated
  invalid calls (e.g. 3) end the turn with a recorded failure; the deterministic evaluator then
  chooses among the declared edges so the task never dead-ends.
- **Inline foreman stages** (`stage.worker === foreman`): the orchestrator posts the stage prompt as
  a turn on the foreman run with `stageName` set (the stage heading appears inside the foreman
  session), and the turn ends with `decide`/`open_gate`/`finish` as usual.
- **Delegated stages** (`stage.worker !== foreman`): the stage run is dispatched as a child run of
  the foreman run (§4.2), and its outputs are posted back to the foreman as the next turn's
  context — the foreman reads the result; it never redoes the worker's investigation.
- **Gates:** the blueprint's `gates` remain the formal pause points. The foreman decides **when** a
  gate opens (`when` condition) via `open_gate`; the server validates the gate exists on the stage.
  Gate answers continue to drive `to` edges through the existing answer matching
  (`gate-answers.ts`), so a `revise` answer routes as today.
- **Workers asking questions** (D7): blueprint worker runs get one extra MCP tool —
  `message_foreman({ text, question? })` — which appends to the foreman session inbox and wakes a
  foreman turn. Foreman answers via `message_worker` (and may escalate with `ask_user`). The stage
  run stays open while it waits (same sandbox, like a worker waiting for an answer); a timeout or
  `stop` still ends it.
- **Guardrails stay server-side:** the blueprint graph (`resolveStageAtScope`), declared edges,
  declared gates, `maxSteps`/`maxForemanTurns`, task budgets (`usage-limits.ts`), leases, snapshots,
  PR rules, and stop/cancel. The foreman only chooses among what the Blueprint declares.

**Modes & fallback (decision).** `runtime.yaml`: `blueprint.foreman: agent | rules` (default
`agent`). In `rules` mode — and automatically when the foreman worker cannot run (e.g. `mock`
harness without a scripted foreman, no model client, or `DEEPFACTORY_HARNESS=mock`) — the existing
`BlueprintEvaluator` path (`LlmBlueprintEvaluator`, else `DeterministicBlueprintEvaluator`) drives
transitions and gates as today. Existing deterministic tests keep passing in `rules` mode; new
tests use a scripted/mock foreman.

**Recovery & mid-flight.** The foreman run, its session and its inbox events persist like any run.
A server restart resumes the foreman turn from its snapshot (existing follow-up mechanics); a task
created before this feature adopts a root session lazily (§4.7).

**Costs.** Foreman turns are ordinary runs on the task, counted in task usage and budgets. One
extra agent conversation per task (mock/rules mode costs nothing). `maxForemanTurns` (default e.g.
50) bounds runaway loops; `maxSteps` still bounds stage dispatches.

### 4.4 API changes

- `TaskDetailResponse` (`apps/web/src/types/api.ts` L544): add `sessions?: TaskSessionSummary[]` —
  `{ id, workerName, isRoot, parentSessionId, scopePath, stageNames[], status, latestRunId,
  harnessType, model?, tokens, costUsd, startedAt, updatedAt }` — plus `sessionId` on runs and
  `foremanRunId?: string`. Server computes these in the `/api/tasks/:id` handler (`server.ts`
  L2339-2365).
- `GET /api/v1/tasks/:id/sessions`, `GET /api/v1/sessions/:id` (session + runs + events + messages).
- Session follow-ups reuse `POST /api/v1/runs/:runId/followups` on the session's latest/primary run.
- **Messages in the work-item thread while the task is active** → posted to the followed run of the
  **foreman** session (the foreman decides whether to relay to a worker). For parallel branches the
  **To** selector lists sessions (worker + stage), not raw runs.
- Worker→foreman tool messages and foreman→worker messages reuse the run mailbox tables
  (`RunMailboxMessage`) so the existing "messages between agents" UI (`details-panel.tsx` L407+)
  shows them.

### 4.5 Web UI (Warp-parity screens)

**Work-item page** — `/chat?id=<taskId>` (existing route):
- The **foreman transcript** is the default view: task prompt, foreman's messages, decisions
  ("Chose Planning — reason"), questions/answers, handoff summaries, final `finish` summary. Stage
  transitions render as cards in this thread.
- Stages strip/outline stays (existing). **Sessions** panel (next to **Changes** / **Details**):
  rows per session, indented by parent (Warp's runs-list grouping); row = worker name, stages,
  status, model, tokens/cost, last activity. The root row is the foreman. Select → session view.
- Inline stages assigned to the foreman appear as stage headings inside the foreman transcript.
- Message box: gates, questions, follow-ups as today, routed per §4.4/§4.6.
- A finished task keeps today's "starts a new run" message unless the user replies inside a session
  view (continues that session) — decision 7.

**Session view** — `/chat?id=<taskId>&session=<sessionId>` (or `/sessions/<id>`; route choice is an
implementation detail):
- Transcript of only that session's runs/turns, oldest first, with stage headings between stages and
  the existing activity folding ("Worked for", tool groups, live line).
- Header: worker, agent/model, status, tokens/cost, parent work item link, stage list.
- Message box = follow-up to the session's latest/primary run (existing follow-up semantics).
- No separate "run page" in this slice; a run is a row inside the session timeline and **Details**
  already exposes per-run IDs, model, usage, scores, children and raw events.

**Reused components:** `build-chat.ts` turn builder becomes `buildSessionChat(source, sessionId)`;
the merged view leaves the default path. `chat-source.ts` loads task detail once and groups runs by
`sessionId`. "Show in chat" in the stage inspector opens the owning session at that stage's
heading. The foreman's decision cards come from the stored `TransitionDecision`/control-tool events.

### 4.6 Follow-ups

| Situation | Today | Target |
| --- | --- | --- |
| Active task, human message in work-item thread | goes to the active run | goes to the foreman session; foreman relays |
| Active task, several runs | **To** picks a run | **To** picks a session (worker + stage) |
| Gate/question open | answer = approve / ask for changes | unchanged; surfaced in the foreman thread |
| Session view, run finished/failed | no composer | composer posts `POST /api/v1/runs/:runId/followups` on that session's latest run — resumes the worker conversation |
| Work-item thread, task finished | new standalone run; "agent doesn't see this chat" | unchanged in this spec; revisit after sessions ship (decision 7) |

### 4.7 Backfill & mid-flight tasks

- Pure function `deriveTaskSessions(runs, task): TaskSessionRecord[]` in `packages/core`
  (`task-sessions.ts`) implements §4.2 over existing runs chronologically: start with a root
  foreman session; a run whose `workerName` matches the current session's worker joins it; a
  different worker joins that worker's existing session (or opens a child session). Used for task
  detail responses of pre-migration tasks and any backfill job.
- Derived sessions are read-only history; the next stage of a mid-flight task adopts the derived
  session (writes `sessionId` on it) before creating a new run.
- New runs always carry `sessionId`. A task created before the foreman feature gets a root session
  only when the `agent` mode first runs a foreman turn; `rules`-mode tasks have no foreman run and
  the work-item thread shows the noticeboard as today.

### 4.8 Constraints from the spec compiler (do not break)

- Root scope worker MUST be the foreman (`compiler.ts` L1759-1772).
- The foreman MUST NOT be staffed inside a nested scope (L1844-1850).
- Worker containment across nested scopes is acyclic.

So the root session is always the foreman's; nested scope sessions always belong to a different
worker; dispatched leaf stages always belong to a worker that is not the enclosing scope's.

---

## 5. Decisions taken (flag if you disagree)

| # | Question | Decision | Why |
| --- | --- | --- | --- |
| 1 | Session key: worker vs worker+stage | `(taskId, workerName)` | Warp: "continues that worker's existing conversation for the work item"; stage-per-session was rejected (option 2) |
| 2 | Same worker in two places | Same session, unless busy → fresh child session | avoids concurrent resume of one harness session |
| 3 | Parallel branch sessions | Fresh child sessions | branch work is independent |
| 4 | Send-back to earlier worker | Resume that worker's session | Warp revision rule |
| 5 | Nested scope exit | Parent session retained | Warp coordinator keeps its conversation |
| 6 | **Foreman** | **Real agent run + root session (Warp parity); server keeps graph/budget/lease guardrails; `rules` mode fallback** | Chris prefers Warp's behaviour — decisions need real context and two-way communication |
| 7 | Finished task reply in work-item thread | Keeps today's new-run behaviour for now | scope control; revisit once sessions/foreman ship |
| 8 | Session IDs in API | `sessionId` on `RunRecord`, `sessions[]` + `foremanRunId` on task detail | one fetch per page; mirrors Warp's runs list |
| 9 | Stage headings inside a session | Keep them | Warp shows stage work inside the worker conversation |
| 10 | Foreman turn granularity | One long-lived foreman run, woken by follow-up turns on events | Warp's foreman is one ongoing conversation; avoids run-per-decision noise |
| 11 | Foreman control surface | MCP tool server with `decide/open_gate/ask_user/message_worker/finish/read_*`, strict validation | same pattern as existing multi-agent MCP + coordinator tools; testable with mocked tools |
| 12 | Ad-hoc questions | `GateRecord` with `kind: "question"`, no transition semantics | reuses gate pause/resume/notify/UI machinery |
| 13 | Worker questions | `message_foreman` MCP tool on blueprint worker runs | Warp: foreman relays worker questions |
| 14 | Fallback | `rules` mode = existing evaluator; auto for mock/no-model; server recovers from repeated invalid foreman calls | keeps CI deterministic and tasks never dead-end |

---

## 6. Implementation slices

**Slice A — sessions model + orchestrator bookkeeping (core)**
- [ ] `TaskSessionRecord` (`packages/protocol/src/ports.ts`); `sessionId?` on `RunRecord`.
- [ ] Store: `createSession`, `getSession`, `updateSession`, `listSessionsForTask`, `findSession(taskId, workerName)`; sqlite + pg schema/migrations; conformance tests.
- [ ] `orchestrator.ts`: session lookup/reuse rules §4.2; remove frame resets; keep `frame.sessionId`; stage runs get `parentRunId = foremanRunId` when the foreman exists; merge/branch paths updated; `spawnChildRun` untouched.
- [ ] `task-sessions.ts`: `deriveTaskSessions` (backfill + legacy tasks).
- [ ] Tests: `blueprint-routing.test.ts` (same-worker recurrence, send-back resume, scope exit), `orchestrator.test.ts`, `task-stages.test.ts`, store tests.

**Slice B — API**
- [ ] `TaskDetailResponse.sessions[]`, `sessionId` on runs, `foremanRunId`; routes `GET /api/v1/tasks/:id/sessions`, `GET /api/v1/sessions/:id`.
- [ ] Session-aware message routing (§4.4/§4.6).
- [ ] Tests: `server-requests.test.ts`, `server.test.ts`, `store.test.ts`.

**Slice C — web UI**
- [ ] `chat-source.ts` groups runs by session; `build-chat.ts` builds per-session chats and the foreman work-item thread; merged view removed from default path.
- [ ] Sessions panel + session view route; handoff cards; "Show in chat" → owning session; **To** lists sessions; foreman decision cards.
- [ ] Offline sample data (`apps/web/src/lib/sample-data.ts`) gains sessions + a foreman run.
- [ ] Tests: `apps/web/test/chat.test.ts`, `stages.test.ts`, `requests.test.ts`.

**Slice F — agent foreman (can start after A)**
- [ ] Foreman run lifecycle: create at intake (root session), wake by follow-up per event (intake/stage finished/gate answered/user message/worker question), `maxForemanTurns`.
- [ ] `blueprint-foreman` MCP tool server: `decide`, `open_gate`, `ask_user`, `message_worker`, `finish`, `read_session`, `read_run`; validation against graph; tool errors returned in-turn; repeated-invalid fallback to evaluator.
- [ ] `ask_user` → `GateRecord` `kind: "question"`; gate answer delivery back to foreman; existing `gate-answers.ts` routing preserved.
- [ ] Inline foreman stages (prompt turn with `stageName`); delegated stage dispatch as child runs; outputs posted back as next foreman turn context.
- [ ] Worker `message_foreman` tool + inbox wake + reply via `message_worker`; mailbox records surfaced in Details.
- [ ] `runtime.yaml` `blueprint.foreman: agent | rules` (default agent); auto-rules for mock/no-model; foreman worker instructions in default factory (`workers/foreman/worker.md`).
- [ ] Tests: scripted foreman mock (decide/open_gate/ask_user/finish), invalid-tool fallback, gate relay, worker question relay, budget/step caps, restart recovery.

**Slice D — docs**
- [ ] `live-streaming-and-diffs.mdx`: replace L10 + "Blueprint Stages" with foreman thread + sessions wording; describe session view and decision cards.
- [ ] `followups-and-cancellation.mdx`: update "Replying to a Blueprint's Stage" and finished-Blueprint behaviour.
- [ ] `concepts/blueprints-and-gates.mdx`: who decides (`foreman` agent), ad-hoc questions, gate relay.
- [ ] `multi-agent-orchestration.mdx`, `docs/DESIGN.md` §8 (session + foreman notes), `runtime-yaml.mdx` (`blueprint.foreman`).

**Slice E — cleanup**
- [ ] Remove `ScopeFrame.activeSessionId` / `activeCheckpointKey` once no live task relies on them.
- [ ] Remove the `|| top.activeSessionId !== undefined` clause and the dead reset branches.

---

## 7. Test matrix (what must be true after slices A/B/F)

| Case | Expected |
| --- | --- |
| triage → plan → implement all `worker: task-worker` | 1 child session for `task-worker`; all 3 runs share `sessionId`; 2nd/3rd `resumeSessionId` = previous `harnessSessionId`; runs are children of the foreman run |
| above, then `worker: reviewer` | new child session for `reviewer`, `parentSessionId` = root session; reviewer run has no inherited `resumeSessionId` |
| reviewer sends work back to `task-worker` implement | the **existing** `task-worker` session resumes (same `sessionId`, `resumeSessionId` = its latest `harnessSessionId`) |
| root stage `worker: foreman` | run belongs to the root session with `stageName`; stage heading inside foreman transcript |
| nested scope group `worker: builder` | its session is a child of the root session; inline stages share it |
| leave nested scope, return to root | root session untouched; next foreman stage resumes it |
| parallel branches | each branch run gets its own child session; no two live runs share a `harnessSessionId` |
| merge run | belongs to the scope session (`top.scopeWorker`) |
| gate asked at plan, approved, build resumes | gate stays on the plan run; foreman thread shows question+answer; build resumes `task-worker` session |
| `rules` mode | evaluator path behaves exactly as today; deterministic tests pass unchanged |
| foreman `decide` with an undeclared stage | tool error returned in turn; foreman may retry; 3 invalid calls → evaluator fallback, task continues |
| foreman `ask_user` | task `waiting_on_gate`; answer appears in foreman thread and foreman turn resumes with it |
| worker calls `message_foreman` | foreman turn wakes with the question; reply reaches the worker run; mailbox records visible |
| foreman `finish` when edges allow `end` | task completes with handoff summary; disallowed → tool error |
| restart while foreman waits for gate | foreman run/session resumes from snapshot on answer |
| pre-migration task (no `sessionId`) | `deriveTaskSessions` produces the same grouping; next stage adopts |
| standalone cloud run (no task) | no session; unchanged |
| sub-agent child run of a stage run | `parentRunId` set as today; not a task session |

---

## 8. Out of scope (for this change)

- Extending the **Factory Manager workspace** to use blueprint tooling (the manager is unchanged; the
  work item's Factory Foreman is a separate harness run).
- Per-session budgets (task budgets already cover all runs via `listRunTree`).
- Session sharing links / external viewers.
- Reworking sub-agent (MCP `spawnChildRun`) presentation; it already renders under **Sub-agents**
  (foreman child runs will also show there — label by stage/session).
- Changing parallel-stage semantics beyond session assignment.
- Letting the foreman merge PRs or bypass gates (never; server-enforced).

---

## Appendix — Warp reference quotes

- Open Factory Spec §5.3 — *"The enclosing scope's `worker` drives execution of that scope. When a
  stage's `worker` equals the enclosing scope's `worker`, the stage runs **inline** in that worker's
  session. When a stage's `worker` differs, the scope's worker dispatches it as a **child run**,
  passing `inputs` from context and reading `outputs` from the child's result."*
- Blueprints doc — *"A dispatched worker follows the named stage, reports its outputs, and stops."*
- Blueprints doc — *"A Worker runs assigned stages and keeps its conversation for later stages or
  revisions on the same work item."*
- Stages doc — *"When a stage uses the worker already driving its workflow, it runs in that
  conversation. A different worker receives a delegated stage. For later revisions, the coordinator
  continues that worker's existing conversation for the work item."*
- Factory Workers doc — *"The foreman passes your request and prior decisions to the worker assigned
  by the top-level blueprint. It gathers the stage's inputs, runs stages assigned to itself, and
  delegates other stages to their workers. It reads the returned outputs and follows the matching
  transition, rather than repeating the worker's investigation or implementation."* *"The foreman
  relays a worker's questions to you and sends your answers back to that worker. Follow-ups and
  revisions continue the worker's existing conversation, retaining the findings, branch, and PR."*
  Default lifecycle worker *"carries a change through triage, planning, implementation, and review
  in one conversation"*.
- Blueprints doc (human decisions) — *"Answer a gate in the original conversation with the foreman."*
- Factory dashboard doc — *"A run is a single worker execution. A request can span several runs as
  different workers pick it up, and related runs group under their parent in the list."* *"View
  worker opens the worker's shared agent session… Run pages themselves don't have a chat input."*
- Factory Blueprints blog — *"No matter where work enters the factory — Slack, Jira, MCP, an
  automation, or elsewhere — the foreman agent guides it through the Blueprint."* *"Multiple stages
  can run within a single context window or be separated across different workers."*

---

## Implementation status (branch `feat/blueprint-sessions-foreman`)

Delivered in this change:

- **Sessions (Slice A/B):** `TaskSessionRecord` in protocol + sqlite/pg stores (+ PG migration `0019`), `RunRecord.sessionId`, `ScopeFrame.sessionId`; orchestrator resolves one conversation per `(task, worker)` — inline stages share the scope's session, delegated stages reuse the worker's idle session or get a child session, send-backs and nested-scope exits resume the worker's existing conversation, parallel branches get their own child sessions, and merge runs belong to the scope session. Stage runs become children of the foreman run (`parentRunId`). Legacy runs are backfilled by `deriveTaskSessions`/`reconcileTaskSessions`; the next stage adopts the derived sessions and their harness/snapshot state by writing `sessionId` onto old runs, and the deprecated `ScopeFrame.activeSessionId`/`activeCheckpointKey` fields have been removed.
- **API:** task detail carries `sessions[]`, `foremanRunId` and a `sessionId` on every run (legacy tasks included); `GET /api/v1/tasks/:id/sessions` (also `/api/tasks/:id/sessions`) and `GET /api/v1/sessions/:id` (also `/api/sessions/:id`). Session routes follow the same auth/RBAC as other `/api/*` routes and are covered by `server.test.ts`.
- **Agent foreman (Slice F):** the long-lived foreman run opens in the root session (`primaryRunId`) at intake with an intake turn and is woken by follow-up turns; `foreman.ts` builds the intake/decision prompts and parses actions from tool output or JSON text. Orchestrator validates `decide` / `open_gate` / `ask_user` / `message_worker` / `finish`, retries invalid replies, prevents deciding past a declared approval gate, returns ad-hoc question prompts and answers to the foreman context, and falls back to the evaluator after 3 invalid replies or `maxForemanTurns` (counted from the foreman run's persisted turn messages, so it survives gate pauses/restarts). `message_worker` sends a follow-up to a worker session's latest run and returns its reply before the next consultation. `rules` mode (mock agents, `DEEPFACTORY_BLUEPRINT_FOREMAN=rules`/`blueprint.foreman: rules`, or `forceHarnessType: "mock"`) keeps the evaluator path.
- **Foreman MCP tools:** `decide`, `open_gate`, `ask_user`, `message_worker`, `finish`, `read_session`, `read_run` are offered to a task's foreman run on the existing multi-agent MCP endpoint; `orchestrator.recordForemanAction` validates them against the current stage and stores the action on the run until the turn ends. Workers reach the foreman with either `send_mailbox_message` to their parent (the foreman run) or the new `message_foreman` tool; unread messages are included in the next foreman decision prompt.
- **Web UI (Slice C):** task chat shows a **Sessions** strip ordered as a tree (root foreman session first, children indented, with stage names, model/tokens/cost in the title, and running/waiting badges); `?id=<taskId>&session=<sessionId>` opens that session's own transcript with an **Overview** pill back to the whole task. The foreman root session shows ad-hoc questions the foreman asked; a finished session's composer continues the session's latest run, and an active task's work-item composer targets the foreman session (with stage runs still available to pick when several run at once). Offline sample data derives sessions for its task details.
- **Docs & config:** user-guide, reference, plugin, and self-hosting pages updated (chat/sessions, follow-ups, blueprints & gates, `runtime.yaml` `blueprint.foreman` / `maxForemanTurns`, `DEEPFACTORY_BLUEPRINT_FOREMAN`, REST session routes, storage/session columns, foreman MCP tools, `docs/DESIGN.md` §8). Runtime config + CLI wiring for `blueprintForeman` / `maxForemanTurns`.
- **Tests:** `packages/core/test/sessions-foreman.test.ts` (rules-mode sessions, send-back resume, nested scope, parallel/merge sessions, scripted foreman gates/questions/finish, gate-skip guardrail, agent-mode foreman run + evaluator fallback, `maxForemanTurns` persistence, `message_worker`, legacy session reconciliation), `packages/core/test/server.test.ts` (task detail and session routes/aliases), `packages/adapter-store-drizzle/test/task-step.test.ts` (worker sessions, `RunRecord.sessionId`, question gates for SQLite/PostgreSQL), `apps/web/test/sessions.test.ts` (session filtering, follow-up target, foreman question visibility), plus existing core/server/store/web/parallel suites.

Deliberate differences / still to consider:

- Worker→foreman questions are queued (`message_foreman`/mailbox) and delivered on the foreman's next decision; they do not synchronously wake and block a running worker mid-stage.
- The task page keeps the merged **overview** as its default screen, with the foreman's root session one click away in the Sessions strip (so existing approval/chat flows stay unchanged).
- The blueprint's entry stage is still chosen by the start evaluator (`chooseStart`); the foreman decides every transition after the first stage.
- Inline foreman stages run as stage runs in the root session (with stage headings) rather than as turns on the foreman primary run.
- Transition decisions are recorded as `stage_transition` events; there is no separate decision-card UI component beyond the stage heading/reason text.
- PostgreSQL store changes and migration `0019` were exercised by the Docker and PostgreSQL CI job; offline sample tasks derive sessions dynamically instead of carrying a synthetic foreman run.

## Role terminology (Factory Manager split)

DeepFactory now distinguishes three roles explicitly:

- **Factory Manager** — the project/workspace-level manager (`/manager`, formerly the Foreman Coordinator). It manages incoming work and factory health, dispatches standalone worker runs and Blueprint tasks, and maintains the Task Board and Workspace Library. It does not orchestrate Blueprint stages; `get_factory_health` reports factory/worker/queue/gate health.
- **Factory Foreman** — the work-item-level Blueprint coordinator (one run/session per task, `workers/foreman/worker.md`). It owns stage transitions, declared gates, worker handoffs, and the requester conversation for that work item.
- **Workers** — stage executors such as `planner`, `implementer`, and `reviewer`. They do the actual investigation, implementation, and review.

The workspace API remains `/api/v1/workspaces` and `/foreman` redirects to `/manager`; the legacy `foreman` API feature alias and document `authorKind: "foreman"` rows remain accepted for compatibility.
