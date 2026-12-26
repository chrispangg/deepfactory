---
name: DeepFactory Implementation Quality
description: Evaluates whether an implemented DeepFactory change satisfies repo invariants, tests, and docs sync.
stages:
  - implement
labels:
  - value: approve
    score: 1.0
    description: Scoped diff respecting all DeepFactory invariants with passing verification output and synced docs.
  - value: needs_verification
    score: 0.5
    description: Plausible change, but tests, build checks, or matching Fumadocs updates are incomplete.
  - value: block
    score: 0.0
    description: Breaks a DeepFactory invariant (Bulletproof React, PG/SQLite migration parity, BUN_BE_BUN=1, compat aliases) or introduces defects.
passingScore: 0.8
samplingRate: 100
---
# Rubric

Evaluate the completed `implement` stage run for **DeepFactory** (`chrispangg/deepfactory`) as a strict maintainer:

1. **Correctness & scope:** Confirm the diff solves the requested problem cleanly without unrelated churn.
2. **DeepFactory invariants:** Confirm Bulletproof React (`apps/web/src/` unidirectional imports, zero cross-feature imports, zero barrel files) and Variant A design tokens are respected, PostgreSQL (`packages/adapter-store-drizzle/src/pg-client.ts`) and SQLite migrations stay in sync if schemas changed, and `BUN_BE_BUN=1` (`packages/adapter-sandbox-docker/src/sandbox-network.ts`) and `specfoundry` / `SPECFOUNDRY_*` aliases are untouched.
3. **Tests & verification:** Confirm `bun run imports:check`, `bun run build:web && bun run build:cli`, and tests / `bun run verify` passed in the transcript.
4. **Docs-with-Every-Feature-Release:** Confirm matching Fumadocs MDX pages under `apps/web/content/docs/` were updated alongside user- or developer-facing changes.

Return `approve` only when merge-ready, `needs_verification` if checks or docs are missing, or `block` on defects or invariant violations.
