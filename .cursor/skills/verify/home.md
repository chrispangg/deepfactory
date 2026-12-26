# Chat home

- `/` is a prompt box with one row per request under Needs you, Working and Done, and Approve on the row (`apps/web/src/features/requests/`). It replaces the run list, Kanban board, Launch Agent dialog and Approvals page, whose links redirect to `/`.
- Grouping, opened-state and payload rules: `apps/web/test/requests.test.ts`.
- Rows with several open approvals: `apps/web/e2e/parallel-stages.e2e.ts`.
- Starting, approving, slow and dropped approvals, viewers and sample data: `apps/web/e2e/home.e2e.ts`.
