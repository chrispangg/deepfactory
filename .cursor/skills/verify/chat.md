# Chat page

- `/chat?id=` shows a run or a whole Blueprint task as one chat with a sidebar, message box, docked approval bar, Changes panel and Details (`apps/web/src/features/chat/`). It replaces the run page, and `/runs?run=`, `/runs?runId=` and `/blueprints?task=` redirect to it.
- How events become a chat and how a finished Blueprint continues: `apps/web/test/chat.test.ts`.
- Every state, both kinds of run, asking for changes, queueing, reconnecting, scrolling, keyboard use, viewers and phone width: `apps/web/e2e/chat.e2e.ts` (live tests use `apps/web/e2e/scripted-agent.ts`).
- The Changes panel groups a run's changes by file (`apps/web/src/features/changes/`): `apps/web/src/features/changes/utils/run-changes.test.ts`.
