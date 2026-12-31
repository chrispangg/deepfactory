# Ticket 6 — Web UI: rename Workspaces to Factories; show Task-linked agent and Blueprint runs

**Depends on:** ticket 1 (Factory/Task/Blueprint Run types + canonical routes/SSE schema 2) and ticket 2 (unified Task links & Run API). Can run in parallel with tickets 3/4/5 once tickets 1–2 are merged (only touches `apps/web`, `demo` if needed, and docs/e2e).

## Goal

Make the Control Plane UI match the new vocabulary and Task/Run model:

- User-facing “Workspace” becomes **Factory** (sidebar, dialogs, settings, error/empty states, aria-labels, route copy); “factory definition” is used for `factory.yaml`/`factory/` options so “Factory” never ambiguously means the definition.
- The hosted **Factory Manager** remains the default manager for each Factory at `/manager?id=<factoryId>`; copy makes clear it is the factory's default manager chat.
- Task board/detail and worker/run panels show **Task links to agent and Blueprint Runs** and **multiple PR links** cleanly (kind labels, run statuses, PRs), consistent with ticket 2's API (`linkedRunIds`, `linkedRuns`/nested runs, `kind`, PR aggregation).
- Keep the three-pane `/manager` multiplexer (Tasks / Library / Runs / Settings tabs), gate bar, library browser, and inspector working; no layout redesign or new page required.
- Capture real before/after screenshots (light and dark if feasible) and update Playwright e2e coverage.

Read `AGENTS.md` (Bulletproof React import rules, static-export routing), `.cursor/skills/verify/SKILL.md`, and feature files `.cursor/skills/verify/{factory-manager,home,chat,settings-and-admin,demo,web-build-and-docs}.md` first. Check the current UI copy and e2e tests before changing strings. Respect direct-import rules (no barrels, feature import boundaries) and run `bun run imports:check`.

## Current state (from ticket 1/2 renames)

- Ticket 1 renames code/types/routes (`FactoryRecord`, `task_updated` schema 2, etc.) and updates API client/types; labels may still say Workspace temporarily.
- Ticket 2 adds Task `linkedRunIds` (top-level agent + Blueprint runs), nested Task runs endpoint, unified Run detail/list, and removes `linkedTaskIds` from canonical records (legacy derived only on old aliases). Manager tools are renamed in docs/prompts but hosted UI flow is unchanged.
- Key UI files to inspect/update:
  - `apps/web/src/components/new-workspace-dialog.tsx` → rename to `new-factory-dialog` (update imports; direct imports only).
  - `apps/web/src/components/move-to-workspace-dialog.tsx` → `move-to-factory-dialog`.
  - `apps/web/src/features/requests/components/request-sidebar.tsx` (“Workspaces” sidebar section/title, `New workspace`).
  - `apps/web/src/features/factory-manager/components/factory-manager-view.tsx` (`Factory Manager workspace`, `New workspace`, placeholder `Message Factory Manager in <workspace>...`, archived/paused/read-only copy, errors), `workspace-*-panel.tsx` components (can keep file names if cheap, but user-facing strings must say Factory/Task/Library; rename components/hook files where practical without breaking import rules), `workspace-settings-panel.tsx` (Settings labels: `Factory definition` source options, `Promote to factory/ PR` copy, repo list labels), `workspace-tasks-panel.tsx` (Task board detail: show linked runs by kind + PRs), `workspace-runs-panel.tsx` (Runs panel empty state/kind labels), `workspace-library-panel.tsx` (copy already says Library; add “Factory Library” heading as appropriate), `workspace-message-list.tsx`.
  - `apps/web/src/app/(control-plane)/_components/{factory-manager-route,chat-route,home-route,control-plane-shell}.tsx` (labels, redirects, auth gate copy “workspace” → “factory”).
  - `apps/web/src/features/chat/components/chat-view.tsx` (`Move to workspace` → `Move to factory`; breadcrumb `Back to the Factory Manager`; Blueprint/session views use new “Blueprint Run” wording where user-facing but keep “Blueprint stages/session” concepts).
  - `apps/web/src/features/auth/components/auth-gate.tsx`, `apps/web/src/features/requests/components/request-sidebar.tsx`, `chat-view.tsx`, `home-route.tsx` error/empty copy.
  - `apps/web/src/lib/sample-data.ts` and demo fixtures (`demo/`, `apps/web/src/lib/api-client.ts`? only if demo uses sample mode) for demo consistency: update sample labels/fixtures to Factories/Tasks/Runs; ensure `bun run build:demo` passes and sample mode still shows Tasks/Library/Runs panels.
- Keep URLs stable: `/manager?id=<id>`, `/chat?id=<id>`, `ws-*` IDs; do not add enumerable dynamic routes (static export). Legacy redirects in `control-plane-routes.ts` unchanged.

## Copy/terminology rules

- **Factory** = grouping object. Use “Factory” for navigation (`Factories`, `New factory`, `Move to factory`, `Factory settings`, `This factory is archived/paused`, `Message Factory Manager in <factory name>...`).
- **Factory definition** = Open Factory Spec config. Settings should label the selector “Factory definition” with options: `Auto (repo definition if present)`, `Server definition`, `Repository definition only` (instead of “Auto (repo factory if present)”, “Server factory”, “Repository factory only”). Repo picker labels should say “from factory definition” where currently “from factory…”. Promote card: “Promote to `factory/` PR” copy says “Export this factory's instructions, memory, and default workers as an Open Factory Spec `factory/` definition pull request…”.
- **Task** = board item (`DF-N`); avoid calling a Blueprint execution a task in UI. Use **Blueprint Run** for an execution of a Blueprint (e.g., runs panel filters/labels “Blueprint runs”, task detail “Blueprint runs” section alongside “Agent runs”). Blueprint = definition (`Blueprint stages`, `Blueprint graph` can stay).
- **Factory Library** = Library tab title/description; “Workspace Library” wording removed. Author badges (`human`, `manager`, `foreman (legacy)`, `worker`) unchanged.
- **Factory Manager** = hosted default manager chat; sidebar/top bar labels use “Factory Manager” and “Factory”; keep `/manager`.
- Update error strings from server paths if any UI hardcodes “Workspace … not found” or `WORKSPACE_VERSION_CONFLICT` handling; canonical server uses `FACTORY_VERSION_CONFLICT`/`TASK_VERSION_CONFLICT` (legacy aliases may still return old codes — UI calls canonical routes so handle new code; optionally accept both in client error mapping).
- Remove/replace UI references to `linkedTaskIds` / `linked_run_ids` if any; type changes from ticket 2 compile-driven.

## Task/run presentation

- **Tasks panel/detail**:
  - Task detail shows description, notes, tags, status/priority, links to linked Runs (`kind` chip: Agent / Blueprint; status; worker/stage when available; PRs), and PR refs list (multiple allowed). Clicking a run opens chat/inspector for that run/blueprint (`/chat?id=...` or inline inspector), consistent with existing behavior.
  - Task row/list/kanban shows markers for linked runs/PR/thread as before, adapted to new fields; no assumption of one linked task/run.
  - If ticket 2 exposes a "linked runs" fetch, use `task.linkedRunIds` and Task runs endpoint/Show data; avoid N+1 where practical. If task detail opens, fetch runs once and render agent + blueprint groups.
  - Quick actions (Open thread, Full chat, Approve open gates, Stop active child runs, change status) still work; Approve remains a human action in UI (gates docked bar unchanged); do not add auto-approve.
- **Runs panel / inspector**:
  - Runs panel lists both agent runs and Blueprint runs with clear kind/status labels; clicking opens inspector/chat; Blueprint run detail still shows sessions/stages per existing UI logic (renamed types).
  - Inspector tabs Transcript/Changes/Open full chat keep working for both; `Back to the Factory Manager` breadcrumb copy; task context shown when linked.
  - Empty states mention Factory/Task/Run vocabulary and how to start work (e.g., send a message to the default Factory Manager, or use CLI `deepfactory task create ... --start` in docs; UI copy concise).
- **Factory settings**:
  - Fields: Name, Goal, Standing instructions, Repositories, Status, Factory definition selector (new labels above), Promote to `factory/` PR.
  - Show repos `0..N`; no collision with factory definition naming.
- **Auth/scoping**: if `/api/auth/me` now returns role/factories (ticket 3), ensure scoped viewer/manager keys work in UI; read-only messaging says “read-only access to this factory”; if role cannot message (viewer/approver), hide/disable composer with clear copy instead of failing silently where practical. Do not add key management UI.

## Demo and screenshots

- Update `demo/` sample app data if labels/fixtures reference Workspaces/old task fields so `bun run build:web && bun run build:demo` succeed and the public demo remains coherent (contract: `demo/` changes require `developers/contributing.mdx` if docs/behavior changed).
- Run browser tests (`bun run test:web`) after `source ~/.specfoundry-services.env` and `bun run build:web && bun run build:demo`. Update/expand Playwright e2e tests in `apps/web/e2e/{factory-manager,home,chat,run-factory}.e2e.ts` and any other failing due to renamed labels/fields; add assertions for Factories nav/New factory dialog/Task detail showing agent+blueprint run/PR and factory definition labels.
- Capture **real before/after screenshots** (take “before” from `main`/pre-change build or git stash/build; after from branch) for at least: sidebar Factories + New factory dialog, Factory Manager view with Task detail showing linked agent/Blueprint runs/PRs, and Settings factory definition selector. Commit screenshots in the branch (e.g., `docs/assets/` or `apps/web/e2e/__screenshots__/` — follow repo conventions for committed visual evidence; keep sizes reasonable) and embed them in the PR body with captions. If light/dark exists, capture both for main views.

## Out of scope

- New pages/routes or layout changes; new Task creation form in UI (unless a trivial existing affordance uses new API — keep scope to display/settings/copy; CLI creates tasks).
- Key management UI, per-factory membership editor, analytics changes.
- Server/API/CLI changes beyond tiny client compatibility fixes (server tickets 1–5 own those).

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, feature files `factory-manager.md`, `home.md`, `chat.md`, `settings-and-admin.md`, `demo.md`, `web-build-and-docs.md`; current docs `(user-guide)/cloud-runs/factory-manager.mdx`, `(user-guide)/index.mdx`, `(user-guide)/foundry-config/studio-and-analytics.mdx`, `developers/extending-control-plane.mdx`, `developers/contributing.mdx`.

Primary code: `apps/web/src/components/{new-workspace-dialog,move-to-workspace-dialog}.tsx` (rename), `apps/web/src/features/factory-manager/**` (views/panels/hooks), `apps/web/src/features/requests/components/request-sidebar.tsx`, `apps/web/src/features/chat/components/chat-view.tsx` and related chat components with “workspace” copy, `apps/web/src/features/auth/components/auth-gate.tsx`, `apps/web/src/app/(control-plane)/_components/**`, `apps/web/src/lib/sample-data.ts`, `demo/**`, `apps/web/e2e/**`, `apps/web/test/**`, screenshot assets.

## Acceptance criteria

- [ ] No user-facing UI copy says “Workspace” for the Factory grouping object (including dialogs, sidebar, settings, placeholders, empty/error/read-only states, aria-labels, titles); “Factory definition” is used consistently for `factory.yaml`/repo/server definitions; "Factory Library" and "Blueprint Run" are used consistently.
- [ ] `/manager`, `/chat`, multiplexer panels, gate bar, Library browser, inspector, and redirects all still work; no console errors; static export builds.
- [ ] Task detail/list displays linked agent and Blueprint Runs (kind + status) and multiple PR links; clicking opens the right run/chat/inspector; quick actions still function.
- [ ] Settings selector uses new Factory definition labels and saves the same API fields (`definitionMode`/`definitionName`) via canonical routes; archived/paused/read-only/composer states work.
- [ ] Demo/sample data builds and renders coherently; e2e tests updated and passing; real before/after screenshots committed and embedded in PR body.
- [ ] Import rules, typecheck, unit tests, docs checks pass.

## Verification and PR evidence

- Source `~/.specfoundry-services.env`; run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:demo`, `bun run test:web` (Playwright Chromium), `bun run imports:check`, `bun run docs:check`, `bun run docs:changed`, and `bun run verify` if feasible. Include exact output and any skipped Docker/PG tests. If `apps/web/next.config.mjs`/docs routes/API routes are touched, also run `NEXT_OUTPUT=standalone bun run build:web && bun run build:web` (likely not needed).
- Docs updates: `(user-guide)/cloud-runs/factory-manager.mdx` (UI labels, Task board linked runs/PRs, Factory definition terminology, screenshots if docs use assets), `(user-guide)/index.mdx` (Factory/Factory Manager descriptions and routes table), `(user-guide)/foundry-config/studio-and-analytics.mdx` (admin/Studio copy if mentions Workspace), `developers/extending-control-plane.mdx` (browser storage keys? new component/type rules, stream schema=2), `developers/contributing.mdx` if demo/screenshots/update process changed, plus any grep hits in `apps/web/content/docs` for user-facing Workspace labels (coordinate with tickets 1/2 docs changes; keep only UI/copy updates that belong here). Update verify skill files factory-manager, home, chat, settings-and-admin, demo, web-build-and-docs as relevant.
- `git commit -s`; do not push/merge. Final summary includes screenshots/links, e2e results, exact verification output, any copy compromises, and any API client issue found for other tickets.
