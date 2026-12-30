# Chat page

- `/chat?id=` shows a run or a whole Blueprint task as one chat with a sidebar, message box, docked approval bar, Changes panel and Details (`apps/web/src/features/chat/`). It replaces the run page, and `/runs?run=`, `/runs?runId=` and `/blueprints?task=` redirect to it.
- How events become a chat and how a finished Blueprint continues: `apps/web/test/chat.test.ts`.
- Inline shared-workspace subagents render as chat cards in the parent conversation (not in Details), expanding into a nested prompt/transcript chat: `apps/web/test/chat.test.ts`, `apps/web/e2e/chat.e2e.ts`, `apps/web/src/features/chat/components/turn-list.tsx`.
- `deepfactory follow` prints the same chat, and `approve`, `reply` and `stop` go by what it says, from the files that `apps/web/package.json` exports. After changing one, also run `apps/cli/test/send-and-follow.test.ts` and `answer.test.ts`.
- Every state, both kinds of run, asking for changes, queueing, reconnecting, scrolling, keyboard use, viewers and phone width: `apps/web/e2e/chat.e2e.ts` (live tests use `apps/web/e2e/scripted-agent.ts`).
- Inside-run pinned **Blueprint** and read-only **Factory files** (`run-factory-panel.tsx`, `run-stage-inspector.tsx`, `factory-files-viewer.tsx`, `use-run-factory.ts`) on desktop and phone for 4-stage, 32-stage grouped, and standalone runs: `apps/web/e2e/run-factory.e2e.ts`.
- Several stages at once, choosing who gets a message, and an approval whose reply is lost while the server is away (`use-answer-gate.ts`): `apps/web/e2e/parallel-stages.e2e.ts`.
- The Terminal view shows the same turns as terminal output (`terminal-list.tsx`). Colours, removed screen codes and long output: `apps/web/test/terminal-output.test.ts`; following, messaging, approving and stopping a run in it: "as a terminal" in `apps/web/e2e/chat.e2e.ts`.
- The Changes panel groups a run's changes by file (`apps/web/src/features/changes/`): `apps/web/src/features/changes/utils/run-changes.test.ts`.
- The inside-run Blueprint & Factory files panel (`apps/web/src/features/chat/components/run-factory-panel.tsx`, `factory-files-viewer.tsx`, `utils/line-diff.ts`), including editing repo factory files, live validation, inline diffs, concurrent edit & merge conflict recovery, permission errors, and read-only enforcement for server factories and viewers: `apps/web/test/line-diff.test.ts`, `apps/web/e2e/run-factory.e2e.ts`.
