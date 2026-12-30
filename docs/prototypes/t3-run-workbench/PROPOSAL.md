# T3 — Run Workbench Unification (Prototype Proposal)

- **Status:** Exploratory prototype — do not merge to `main`
- **Branch:** `prototype/t3-run-workbench`
- **Scope:** Control Plane run workflow (launch → live stream → gate → diff/PR → follow-up/cancel)
- **Prototype route:** `/workbench` (interactive, mock data) → `/workbench?state=running|gate|done|failed`
- **Current source baseline:** `7056c78`

---

## 1. Executive summary

The core developer loop is not missing features — it is spread across too many places
and too many overlapping controls. Most legacy top-level routes already redirect into
`/` or `/chat`, but that has moved the fragmentation **inside** the chat screen, the
home row, the Factory Manager multiplexer, and the admin factory pages.

This proposal consolidates the loop into one focused **Run Workbench**:

- **One status header** with the unit of work, its current state, and the one primary action.
- **One timeline** (`Plan → Build → Review → Deliver`) that makes progress and waiting legible.
- **One activity stream** (conversation by default, raw logs on demand).
- **One focal action/review pane** on the right: the approval card when waiting, the PR card
  when delivered, the error card when failed, and expandable file diffs always available.
- **Simple by default**; tokens, cost, sessions, raw events, factory files and hints live
  behind an **Advanced** toggle instead of competing panels.
- **One composer rule**: while a gate is open, the approval area is the action surface;
  follow-ups queue behind active work and continue from the saved snapshot when done.

An interactive prototype is implemented in the app at `/workbench` using mock data, with
all four key states and local interactions for approve, request changes, stop, retry,
follow-up, file diff expansion, log switching and advanced details.

---

## 2. Current flow map (verified from code at `7056c78`)

![Current flow map — five surfaces and four overlapping panels](./01-current-flow-fragmentation.png)

> **Diagram, not a screenshot.** Source: [`01-current-flow-fragmentation.svg`](./01-current-flow-fragmentation.svg).
> Built from `apps/web/src/app/(control-plane)/`, `features/chat/`, `features/requests/`,
> `features/changes/`, `features/factory-manager/`, and `.cursor/skills/verify/`.

### What exists today

| Stage of the loop | Current surface(s) | What the user does | Where it breaks down |
| --- | --- | --- | --- |
| **Launch** | Home `/` prompt box (`RequestsHome` + `PromptBox`) | Describe work, pick repo/branch, pick **One agent or Blueprint**, Options (`Agent`, `Model`, `Worker`, `Runner`, PR draft/ready), Start run | One form starts either a standalone run or a Blueprint task, but the result has a different mental model. "Blueprint" is an option before the user knows what a Blueprint is. |
| **Watch / stream** | `/chat?id=<run\|task>` (`ChatView`), `TurnList` / `TerminalList` | Read conversation; toggle **Chat / Terminal**; follow live line; jump to latest | Header carries 8+ controls (`Chat/Terminal`, `Blueprint/Factory`, `Changes`, `Move`, `Details`, sidebar, theme, etc.). Conversation, stage strip, session strip and tool folds all compete. |
| **Live diff** | Changes panel (`ChangesView`) opened from chat header; branch picker for parallel stages | Toggle panel, expand files, page through diff rows | Diff is a side panel that covers the conversation on narrow screens; parallel-stage branch picker only appears inside the panel. |
| **Gate approve / revise / send back** | (1) Home row **Approve** under *Needs you*; (2) Chat composer `ApprovalList`: **Approve**, **Ask for changes**, **See changes**; (3) Manager docked multi-gate bar: **Approve**, **See changes**, **Ask for changes**; (4) CLI/REST/Teams | Approve or write a revision note | The same decision has three UI homes and different labels (`Ask for changes` vs `Ask for changes` in composer targeting vs `revise` in API). Diff context is a separate toggle from the approval. |
| **PR delivery** | Chat messages: “The PR is ready” card with **Open on GitHub** / **Review changes**; header PR link; Details `gitOutcome` | Open PR, review changes | PR card and diff live in two different places; header PR link only appears after delivery. Failed runs hide their diff behind `See changes in N files`. |
| **Follow-up / cancel** | Chat composer (`To` target picker), square stop button; Details panel **Interrupt**; Manager inspector Stop/Approve; CLI `stop` / `cancel` | Type follow-up, queue or Send now, interrupt, stop the task/run | The same composer morphs between follow-up input, approval form, retry/continue, and AskUserQuestion form. Discoverability depends on knowing the run state. |
| **Factory Manager / multi-run** | `/manager?id=<workspace>` 3-pane workspace with tmux-style multiplexer (`Tasks`, `Library`, `Runs`, `Settings`; `+` tabs; drag to split) | Coordinate multiple child runs, inspect workers, answer gates across tasks | Powerful but separate mental model; tabs and pane splitting rely on `+` and drag affordances; child runs live here and under Details instead of one run workspace. |
| **Factory files / Blueprint** | `/settings/admin/factory?view=blueprint\|files` and chat’s **Blueprint / Factory** panel | Inspect graph, edit factory files, view inline diffs, validate, open factory PR | Advanced configuration shares the same visual weight as run monitoring. |

### Legacy routes already redirected

`resolveLegacyRoute` in `apps/web/src/lib/control-plane-routes.ts` already sends:

- `/runs`, `/gates` → `/`
- `/foreman` → `/manager`
- `/studio`, `/blueprints`, `/settings/admin/studio`, `/settings/admin/blueprint` → `/settings/admin/factory`
- `/runs?run=<id>` → `/chat?id=<run>`

So the ticket’s list of old screens is mostly historical. **The remaining fragmentation is
in the active `/chat` screen and the seams between `/`, `/chat`, `/manager`, and
`/settings/admin/factory`.**

### Fragmentation findings

1. **Duplicated gate actions.** A gate can be answered on the home row, in the chat
   composer, in the Manager docked bar, and via `deepfactory approve/revise` or REST.
   Labels and available diff context differ between them.
2. **Review split across three places.** Diffs live in the Changes panel, the PR card
   lives in messages, the PR link lives in the header, and failed-run changes are hidden
   behind a secondary button.
3. **Panel and modal sprawl.** Changes, Details, Stages, and Factory panels overlay or
   split the chat; StageStrip and SessionStrip sit above the stream; Chat/Terminal is a
   full-view replacement. On phones, panels cover the run and only one gate can be
   approved from the panel footer.
4. **State-dependent composer overload.** One text box means follow-up, queued message,
   approval note, retry, continue, AskUserQuestion answer, or target picker, depending on
   run state and the `To` menu.
5. **Multiplexer discoverability.** The tmux-style Manager panel is the only multi-run
   home; `+` tabs and drag-to-split are not self-evident, and child runs are split
   between Manager and Details.
6. **Terminology drift.** Users encounter run / task / child / agent / worker / foreman /
   session / blueprint / factory / studio / supervisor, plus `revise` / `send back` /
   `ask for changes` for the same verb.
7. **Progressive-disclosure inversion.** Operator detail (tokens, cost, raw events,
   sessions, factory files) hides behind **Details** / **Factory** panels, while the
   default screen carries many toolbar controls and status strips.

---

## 3. Proposed design — the Run Workbench

![After: waiting on gate — workbench mockup](./03-workbench-waiting-gate.png)

> **Mockup.** Generated as SVG and rasterized to PNG from
> [`03-workbench-waiting-gate.svg`](./03-workbench-waiting-gate.svg).
> Interactive prototype in the app: `/workbench?state=gate`.

### Layout anatomy (desktop)

```text
┌ Prototype banner (removed when shipped) ─────────────────────────────────────────┐
│ [Back] Title · status pill · repo · branch · agent · model · elapsed   [Adv] [Stop] │
│ [01 Plan ✓] [02 Build ✓] [03 Review ●] [04 Deliver ○]                             │
├──────────────────────────────────────────────┬───────────────────────────────────┤
│ Activity (Conversation | Logs)               │ Focal action / review             │
│  • You: request                              │  • Gate card (waiting on gate)    │
│  • Agent: plan / summary                     │  • Error card (failed)            │
│  • Tool folds: "Read 4 files"                │  • PR card (done)                 │
│  • System markers / live line                │  • "What happens next" (running)  │
│                                              │  • Changes card (files + diff)    │
│ Follow-up composer                           │                                   │
│  (hidden while gate open; disabled note)     │                                   │
└──────────────────────────────────────────────┴───────────────────────────────────┘
```

When **Advanced** is toggled on, a compact metadata strip appears above the two columns:
run ID, step, started time, sandbox, sessions, factory source, tokens, cost, and a link to
factory files.

### State behavior

| State | Header / timeline | Focal right pane | Left stream | Composer |
| --- | --- | --- | --- | --- |
| **Running** | Status `Running` + spinner; current step active; secondary `Stop run` | “What happens next” + live Changes card | Conversation with live line; Logs tab available | Follow-up textarea queues behind current turn |
| **Waiting on gate** | Status `Waiting for you` in signal red; Review step waiting; secondary `Stop task` | **Gate card first**: question, summary, changed totals, `Approve & open PR` (primary), `Request changes` (expands note form), hint | Activity pauses at system marker; gate context beside latest summary | Replaced by a note: approvals use the action area (no duplicate form) |
| **Done** | Status `Done`; all steps checked; elapsed | **PR card**: number, Draft badge, title, summary, branch/checks, `Open on GitHub` | Activity closes with approval + PR opened | `Continue run` follow-up on the branch |
| **Failed** | Status `Failed`; failed step highlighted; elapsed | **Error card**: plain-language cause, hint; `Try again` (primary) + `Ask agent to fix` (focuses composer) | Error item inline with command and output | `Continue run` note or follow-up from saved changes |

### Visual evidence — all four states

| Running | Waiting on gate |
| --- | --- |
| ![Running state mockup](./02-workbench-running.png) | ![Waiting on gate mockup](./03-workbench-waiting-gate.png) |
| **Done** | **Failed** |
| ![Done state mockup](./04-workbench-done.png) | ![Failed state mockup](./05-workbench-failed.png) |

Each state also exists as a committed SVG:
[`02-workbench-running.svg`](./02-workbench-running.svg),
[`03-workbench-waiting-gate.svg`](./03-workbench-waiting-gate.svg),
[`04-workbench-done.svg`](./04-workbench-done.svg),
[`05-workbench-failed.svg`](./05-workbench-failed.svg).

### Design rules

1. **The user’s job is the first thing on screen.** While a gate waits, the approval card
   is the top-right focal element, beside the diff summary and totals — not buried in a
   composer or a side panel.
2. **One surface per job.** Gate decisions live in the gate card. Diff review lives in the
   Changes card. PR delivery lives in the PR card. Follow-up/stop lives in the composer
   and header. Nothing is duplicated in the same view.
3. **State changes the focal card, not the page.** The timeline, header, activity stream
   and changes card keep stable positions across running, gate, done and failed.
4. **Simple by default, detail on demand.**
   - Default: status, timeline, conversation, focal action, changes summary, one composer.
   - On demand: raw logs tab, expandable file diffs, Advanced toggle for tokens/cost/
     sessions/sandbox/factory metadata.
   - Existing complex surfaces (Blueprint graph, factory file editor, parallel-stage
     branch picker, session switching) stay reachable from Advanced rather than being
     removed.
5. **Mobile collapses cleanly.** Single column: header → timeline → focal card →
   activity → changes → composer. No panel takeover, no “approve from panel footer”
   special case.

### Terminology proposal

| Concept today | Simple UI term | Where advanced terms remain |
| --- | --- | --- |
| Run / task / work item | **Run** (umbrella unit of work) | Blueprint task, stage graph, stage limit |
| Stage / step | **Step** in timeline (`Plan`, `Build`, `Review`, `Deliver`) | Stage names, stage outline in Advanced |
| Worker / agent / harness / foreman | **Agent** + model in header | Worker profile, harness, Foreman, sessions in Advanced |
| Gate / approval | **Approval** | Gate record, condition, send-back in docs/Advanced |
| Approve / revise / ask for changes / send back | **Approve** / **Request changes** | Gate answer `revise`, note routing in Advanced |
| Changes panel / diff | **Changes** | Unified diff, branch picker, untracked files |
| PR card / git outcome | **Pull request** | `gitOutcome`, head SHA, draft flag |
| Factory Manager / studio / blueprint / factory files | **Manager** / **Factory files** (under Advanced or settings) | Factory Manager workspace, Blueprint graph, `factory/` files |

This does not rename APIs or schemas — it changes labels and hierarchy in the simple UI.

---

## 4. Prototype implementation in the app

The runnable prototype lives in real app code and follows the repository’s
shared → features → app import rules:

| File | Purpose |
| --- | --- |
| `apps/web/src/app/(control-plane)/workbench/page.tsx` | Next.js static-export route wrapper with `Suspense` for `useSearchParams` |
| `apps/web/src/features/workbench/components/run-workbench.tsx` | Workbench shell: prototype state switcher, run header, status pill, stop/advanced, two-column layout, composer |
| `apps/web/src/features/workbench/components/workbench-timeline.tsx` | Four-step timeline with done/active/waiting/failed/upcoming states |
| `apps/web/src/features/workbench/components/activity-stream.tsx` | Conversation stream, folded tool items, live line, raw Logs tab |
| `apps/web/src/features/workbench/components/review-pane.tsx` | Focal gate/error/PR cards, interactive approve/revise/retry, expandable file diffs |
| `apps/web/src/features/workbench/components/advanced-details.tsx` | On-demand metadata, sessions, tokens/cost, factory link |
| `apps/web/src/features/workbench/utils/workbench-model.ts` | Pure view model and four mock scenarios (running, gate, done, failed) |
| `apps/web/test/workbench-model.test.ts` | Model invariants (state coverage, gate/PR/error placement, diff totals, query parsing) |

### Interactive behaviours in `/workbench`

- State switcher: **Running / Waiting on gate / Done / Failed** (also `?state=`).
- **Approve & open PR** shows an inline resolution with Undo; **Request changes** opens a
  note form and shows where the note is routed.
- **Stop run / Stop task** shows a stop-requested confirmation.
- **Try again** and **Ask agent to fix** demonstrate failure recovery and composer focus.
- **Follow-up / Continue run** queues a local message preview.
- File rows expand/collapse diffs; **Conversation / Logs** switches the stream;
  **Advanced** reveals/hides metadata.

No server calls are made; the prototype is explicitly labelled **Prototype · mock data**.

### Path from prototype to production

No new backend endpoints are required. The pure workbench view model can be fed by the
existing app-layer data already assembled in
`apps/web/src/app/(control-plane)/_components/chat-route.tsx`:

- `useChat` / `ChatSource` / `Chat` → header, timeline, activity stream, logs, state.
- `useChanges` + `ChangesView` (or its diff parser) → Changes card and totals.
- `useAnswerGate` / `useChatActions` → approve, revise, stop, retry, follow-up.
- `request.gates`, `request.pr`, `request.errorMessage`, `request.stages`, `chat.sessions`,
  `chat.branches` → focal cards and advanced drawer.

State mapping from existing `RequestState`:

| Existing state | Workbench state |
| --- | --- |
| `queued`, `working`, `stopping`, `stalled` | Running (with stalled/stopping copy variants) |
| `approval` | Waiting on gate (stacked cards for multiple gates) |
| `pr`, `done` | Done |
| `failed`, `stopped` | Failed |

---

## 5. Rationale and tradeoffs

### Why this shape

- **Matches the user’s mental loop**: start → watch → approve → review → follow up. One
  stable screen removes surface hops and duplicate controls.
- **Puts the decision where the evidence is**: the approval card, changed-file totals and
  diff summary sit together, so the reviewer does not toggle a panel to decide.
- **Reduces cognitive load without removing power**: advanced users keep raw logs,
  sessions, factory files, graph and tokens; newcomers are not confronted with them.
- **Buildable incrementally**: reuse existing chat hooks/actions and diff utilities; start
  behind a flag at `/chat?view=workbench` or `/workbench`, keep `/chat` untouched until
  e2e coverage passes.

### Tradeoffs

| Decision | Benefit | Cost / risk |
| --- | --- | --- |
| Gate card replaces composer while waiting | No duplicated approval form; clear primary action | Power users used to typing a follow-up while a gate is open lose the inline composer; they must answer the gate first or use Manager. Existing app allows messaging other stages while one gate waits — stacked cards or a secondary “message another step” control would be needed for parallel Blueprints. |
| Single four-step timeline | Immediate orientation; hides graph complexity | Blueprints with nested/parallel stages or repeated visits do not fit four steps. Needs a compact “+N steps / parallel” summary and the full stage outline in Advanced. |
| Right pane focal card changes by state | Keeps layout stable and action obvious | Simple standalone runs with no gate/PR/error show a lightweight “what happens next” card; must avoid feeling empty on very short runs. |
| Hide sessions and factory graph in Advanced | Simpler default | Debugging and factory editing become one click deeper; evaluators may miss controls. Keep direct links and remember the toggle per user. |
| Unify labels (`Run`, `Agent`, `Approval`) | Less cognitive friction | Docs, CLI help, API names and existing e2e selectors use old terms (`task`, `worker`, `gate`, `revise`). Needs a copy pass and compatibility notes rather than schema renames. |
| Keep `/manager` multiplexer | Existing multi-run power workflow is preserved | Two mental models remain (single run workbench vs multi-run Manager). Could progressively share cards/components and use “Open workbench” from Manager rows. |
| Replace chat rather than add another screen | Avoids creating yet another surface | Highest implementation risk; must preserve keyboard access, terminal view, AskUserQuestion, parallel gates, branch picker, factory editor and mobile behaviour covered by `apps/web/e2e/chat.e2e.ts`, `run-factory.e2e.ts`, `parallel-stages.e2e.ts`, `approvals.e2e.ts`. |

---

## 6. Effort to ship

Rough estimate for one engineer familiar with the codebase, including tests and docs:

| Phase | Work | Estimate |
| --- | --- | --- |
| **0 · Prototype** | This branch: flow map, static design, mock-data interactive `/workbench`, proposal, visual evidence | Done (~1 day) |
| **1 · Live workbench behind a flag** | Map `Chat`/`ChatSource` to workbench model; wire `useChanges`, `useAnswerGate`, `useChatActions`; handle all `RequestState`s, multiple gates, keyboard focus, mobile; add component/unit tests | 3–4 days |
| **2 · Advanced drawer + parity** | Move Details, Stages, Sessions, Factory graph/files, branch picker and raw events into Advanced; keep terminal/logs; preserve AskUserQuestion; add/update e2e tests | 4–5 days |
| **3 · Surface cleanup** | Unify labels/verbs across home rows, chat/workbench, Manager docked bar; reduce duplicate gate actions to quick links that open the same gate card; update copy | 2–3 days |
| **4 · Docs, rollout, cleanup** | Update `cloud-runs/*`, `blueprint-approvals`, `chat` skill/e2e; feature flag rollout; remove old panels or redirect; telemetry | 2–3 days |

**Total to production-ready:** ~2–3 calendar weeks (10–15 focused dev days), with the
main risk concentrated in Blueprint parallel stages, multiple simultaneous gates, session
switching, factory-file editing, and the existing Playwright suite.

---

## 7. Open questions

1. **Replace `/chat` or opt-in view?** Should the workbench become the default `/chat`
   layout behind a feature flag, or a separate `/workbench` view until proven? (Recommend
   flag on `/chat?view=workbench`, then flip after e2e parity.)
2. **Parallel stages and multiple open gates.** Should the right pane stack gate cards,
   show the most urgent gate plus “2 more waiting” with a stage picker, or default to the
   stage associated with the currently reviewed diff? (Recommend stacked cards with one
   expanded at a time and the existing stage/branch picker in Advanced.)
3. **Canonical umbrella term.** Is “Run” acceptable for Blueprint tasks too, or should
   Blueprint tasks keep a separate “Task” label in the header? (Recommend “Run” in the
   simple UI; keep “Blueprint task” in Advanced/docs.)
4. **Manager relationship.** Does the Factory Manager adopt the same workbench cards and
   terminology, or remain a multi-run control room with “Open in workbench” links?
   (Recommend shared cards + same labels; keep the multiplexer for multi-run coordination.)
5. **Advanced boundary.** Which items must remain visible by default for operators —
   token/cost budget warnings, stalled state, PR checks, session failures? (Recommend
   warnings and failures always visible; tokens/cost/sessions/graph behind Advanced.)
6. **Duplication removal.** Should home rows and the Manager docked bar keep quick
   **Approve** buttons? (Recommend keep quick approve only where the gate has no diff
   decision to make; otherwise link to the workbench gate card so the label and context
   match.)
7. **Success metrics.** What proves the simplification worked? Proposed: fewer surface
   hops per approval, shorter time-to-approve, fewer “where do I revise?” questions,
   no increase in failed/accidental approvals, and e2e parity across all run states.

---

## 8. Verification notes for this prototype branch

**Verified locally**

- Re-read all new TSX/TS files for strict TypeScript/JSX consistency.
- `node apps/web/scripts/check-imports.mjs` — **passed** (151 files); shared → features →
  app, no cross-feature imports, no barrels.
- `bun test apps/web/test/workbench-model.test.ts` — **4 pass / 0 fail** (31 assertions),
  using a temporary Bun binary installed under `/tmp/bun-tool` (no project dependencies
  added to `/workspace`).
- `bun build <file> --no-bundle` on every changed TS/TSX source file — **passed**
  (syntax/transpile check only, no project dependency resolution).
- SVG well-formedness and PNG rasterization of all mockups with `@resvg/resvg-js`
  installed under `/tmp` (no project dependencies added).
- File inventory checked; no `node_modules`, build output, or scratch files in the
  workspace.

**Not verified (sandbox constraints)**

- `bun run typecheck`, full `bun test`, `bun run build:web`, `bun run verify` — project
  dependencies are not installed in this 3 GB sandbox, and installing/building inside
  `/workspace` would break the workspace snapshot. CI should run the full suite.
- Browser screenshots — Chromium/Playwright installation is not available here, so
  visuals are explicitly labelled **mockups** (SVG sources + PNG renders), not live
  screenshots of the Next.js build.
- `bun run docs:changed` — this prototype adds no user-facing shipped surface; the commit
  message carries `No docs needed: ...` per the repository contract.
