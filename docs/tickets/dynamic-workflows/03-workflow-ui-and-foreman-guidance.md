# Ticket 03 — Workflow UI, foreman guidance, docs, and e2e

**Depends on:** ticket 02 (workflow API/REST/events). **Blocks:** final dogfood (coordinator).
Read [`docs/specs/dynamic-workflows.md`](../../specs/dynamic-workflows.md) §7.4, §8–§10 first.

## Goal

Make dynamic workflows visible and operable in the Control Plane, give the repo factory's foreman the guidance/templates it needs to plan reliable workflows, complete the docs-with-every-feature updates, and prove the surface with browser e2e + real evidence.

## 1. Control Plane UI (`apps/web/src/`)

Follow Bulletproof React layering (`shared` → `features` → `app`), zero cross-feature imports, zero barrel files, static-export routing (no dynamic route segments), Variant A design tokens, compact/declutter style from PR #41.

- Add shared types for workflow job/worker/step records (e.g. `apps/web/src/types/` or feature-local types; no cross-feature imports).
- Render workflow information for an Agent Run in the chat/run page:
  - **Workflow panel/cards** on `/chat?id=<rootRunId>` (feature-chat components fit best; e.g. `apps/web/src/features/chat/components/workflow-jobs.tsx` + helpers). Show each job: plan revision, status, timestamps/duration, result/error, total cost/token if available from steps/root; **Workers** (name, role label, model/harness, expandable system prompt); phases/logs; **Steps** list in ordinal order with worker/title, status, link to child run (`/chat?id=<childRunId>`), prompt excerpt, result summary or structured JSON preview (collapsible, bounded with no overflow), error (e.g. apply conflict/schema failure). Newest job first or plan order; keep it collapsed/compact when no workflow jobs exist (don't clutter ordinary runs).
  - Live updates: consume new SSE workflow event kinds (`workflow_job_started`, `workflow_phase`, `workflow_log`, `workflow_step_started`, `workflow_step_completed`, `workflow_job_completed`) through the existing chat stream hook (`use-chat.ts`/`live-chat.ts`/`build-chat.ts`) and/or refresh run detail; also reconcile from `GET /api/v1/runs/:id` `workflowJobs`. Unknown/older events remain ignored safely.
  - Child run links navigate to existing run page; root run stays single PR surface (no new routes needed; if you add query param keep it static-export-safe).
  - Add offline sample data only if needed for demo/screenshots (`apps/web/src/lib/sample-data.ts`); don't break sample mode.
- Tests:
  - Unit tests for workflow job/step rendering states (running/completed/failed, error, structured result, worker list, links) in `apps/web/test` (follow existing testing patterns; pure functions in utils testable).
  - Playwright e2e (desktop + phone if responsive UI) using your choice of real API fixture/mock route or existing e2e server harness: open a run with workflow jobs, assert workers/phases/steps/child links render, status updates or refresh works. Real before/after screenshots under `docs/prototypes/dynamic-workflows/` embedded in the PR body using the repo pr skill template.
- Run `bun run build:web`, `bun run imports:check`, `bun test apps/web/test`, targeted e2e (report command output).

## 2. Foreman guidance & repo factory files

These files are part of the repo's self-hosting factory definition and are synced to the hosted `org-default` definition by the coordinator after merge.

- `factory/workers/foreman/worker.md`: add a concise "Dynamic workflows (standalone Agent Runs)" section:
  - When acting as the top-level standalone Agent Run foreman, use `run_workflow` for tasks that benefit from fan-out/parallel research, adversarial verification, or loops until a check passes; otherwise just do the work with normal tools.
  - Define only the workers needed this job; make read-only workers `role: "review"|"verify"|"research"` with `applyChanges: false`; implementers `role: "implement"` with `applyChanges: true` only when their changes should land in the root PR.
  - Submit a plan, call `wait_for_workflow` until complete, inspect step results/errors, retry with a revised plan if needed, then finish with the normal handoff/PR-body summary.
  - Read the `workflow-planning` skill for templates.
- Add `factory/skills/workflow-planning/SKILL.md` with:
  - Script API recap (`agent`, `parallel`, `pipeline`, `phase`, `log`, `args`) and rules (bounded agents, no recursion, no Date/random, script returns JSON).
  - Four compact templates: (1) fan-out review → synthesize, (2) adversarial verification (findings → independent verifiers → filter confirmed), (3) classify-and-act (triage items → specialist workers), (4) loop until check passes/no-progress stop (run/fix/verify rounds with a max-round bound).
  - Guidance on parallel read-only fan-out vs serialized/ordered apply for edits, and structured output use.
- Update factory tests/docs if the factory skill listing/snapshot expectations need it (`apps/cli/test/default-factory.test.ts` may assert skill/worker files; keep valid under `deepfactory validate factory`). Do not change the implement→review→handoff Blueprint.
- After merge the coordinator will run `PUT /api/v1/organizations/org-default/factory` with the merged `factory/` files and verify `/effective-factory`; mention this in handoff but do not attempt hosted sync from the worker sandbox.

## 3. Remaining docs & verification

- Docs mapping for `apps/web/src/` changes: update `(user-guide)/foundry-config/studio-and-analytics.mdx`, `developers/extending-control-plane.mdx`, `(user-guide)/index.mdx` if user-facing Control Plane documentation changes; update `.cursor/skills/verify/chat.md` / `web-build-and-docs.md` / `child-runs.md` matching changes; update `README.md` highlights only if appropriate (keep concise).
- Any live-streaming doc page: `(user-guide)/cloud-runs/live-streaming-and-diffs.mdx` — document workflow panel/events and child links.
- Run `npx @fumadocs/cli@latest agent` inside `apps/web` for docs lint, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, `bun run typecheck`, targeted tests, `bun run build:web`, `bun run build:cli`, `bun run verify` if feasible; report exact outputs and skipped service suites.
- PR body: pr skill template with Summary visual (screenshot of workflow panel + worker/step cards), Evidence Before/After (real screenshots + exact test output), Merge Danger Door/Blast Radius. Commit screenshots under `docs/prototypes/dynamic-workflows/` and embed raw GitHub URLs.

## 4. Dogfood handoff (coordinator after merge)

After merge + hosted `org-default` sync, create a task that starts a root **Agent Run** with worker `foreman` on `chrispangg/deepfactory` asking for a real dynamic workflow (e.g., fan-out review of the changed files in the PR with adversarial verification and structured findings, or a fix-until-typecheck-passes workflow). Confirm: separate child Agent Run per `agent()` call, worker specs visible, steps recorded, one PR from the root run, budget/cost reported, and UI screenshots. Record outcome + any traps in Library `MEMORY.md`; report PR, run link, child run IDs, cost, checks.
