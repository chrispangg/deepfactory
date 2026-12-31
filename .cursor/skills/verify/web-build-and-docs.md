# Control Plane server, web build and docs site

- Control Plane HTTP + SSE API, the `Sec-Fetch-Site` guard and Next.js static export routing: `packages/core/test/server.test.ts`. `deepfactory serve` starts it.
- `apps/web` is a Next.js 16 App Router app (`apps/web/out` static export + `NEXT_OUTPUT=standalone` toggle, `DEEPFACTORY_SKIP_NEXT_TYPECHECK=1` opt-in for CI's `build` job while defaulting to `false` locally, Bulletproof React structure, Tailwind CSS 4 + shadcn/ui + `@xyflow/react`), checked by `next typegen` + `tsc --noEmit` + a production build.
- Major UI changes commit light/dark real Chromium before/after screenshots under `docs/assets/factory-cli-refinement/` (Ticket 6 background evidence, referenced from the contributing guide); they are outside `apps/web/out` and do not affect the static export.
- Fumadocs at `/docs` (`(user-guide)`, `self-hosting`, `developers` Layout Tabs, static `/api/search`, `/llms.txt`, `/llms-full.txt`), checked by `bun run docs:check` (`apps/web/scripts/check-docs.mjs`). To write docs, read `.cursor/skills/fumadocs/SKILL.md`; which pages a change must update is in the root `AGENTS.md`.
