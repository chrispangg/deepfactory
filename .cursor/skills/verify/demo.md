# Browser demo

- `demo/` builds the web app with `demo/recording.json` in place of a server. How to build, embed and re-record it: `apps/web/content/docs/developers/contributing.mdx`.
- Every action, embedding in another site's page, search keeping `/demo`, no request except for the demo's own files, and no trace of the demo in `apps/web/out`: `apps/web/e2e/demo.e2e.ts`. It needs both `bun run build:web` and `bun run build:demo` first.
- The recorder, and whether the recording still matches `demo/shop` and names the same agents as the API: `demo/record.test.ts`. If it fails, run `bun run demo:record`.
- `--agent claude-code` and `--agent codex` have never been run, because they need a key.
- Demo code in `apps/web/src` must sit behind `process.env.NEXT_PUBLIC_DEMO_REQUEST`, so normal builds drop it.
- The demo stand-in serves canonical `/api/v1/factories` (no legacy `/api/v1/workspaces` fixture), and the built demo still uses the recorded frames and schema-2 SSE (`blueprint_run_updated`) with the Factories/Manager UI hidden by `NEXT_PUBLIC_DEMO_REQUEST`.
