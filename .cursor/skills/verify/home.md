# Chat home

- `/` is a prompt box with one row per request under Needs you, Working and Done, and Approve on the row (`apps/web/src/features/requests/`). It replaces the run list, Kanban board, Launch Agent dialog and Approvals page, whose links redirect to `/`.
- Grouping, opened-state and payload rules: `apps/web/test/requests.test.ts`.
- Rows with several open approvals: `apps/web/e2e/parallel-stages.e2e.ts`.
- Starting, approving, slow and dropped approvals, viewers and sample data: `apps/web/e2e/home.e2e.ts`. The sidebar **Factories** section, **New factory** dialog with the **Factory definition** selector, and read-only/scoped role states are asserted there too (`apps/web/src/features/requests/components/request-sidebar.tsx`, `apps/web/src/components/new-factory-dialog.tsx`, `apps/web/src/lib/auth-roles.ts`).
- Settled requests (swipe/button, Show settled at the bottom of the sidebar and in the phone runs drawer, un-settle, resurfacing) use `apps/web/src/lib/settled-requests.ts`, `use-settled-requests.ts`, and `use-swipe-action.ts`, shared by the home list, sidebar, and Factory Manager runs panel. Tests: `apps/web/test/settled-requests.test.ts` and `apps/web/e2e/settled-requests.e2e.ts`. The Factory Manager task board is not included because its **Needs You** column is a persisted project-task status, not a request row.
