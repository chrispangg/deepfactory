---
name: verify
description: Verify SpecFoundry builds, types, tests, protocol conformance, and sample Open Factory Spec v0.2.0 validation. Use after completing a slice, after modifying packages/ or apps/, or before committing and pushing.
---

# Verify SpecFoundry

Run the full verification loop from the repository root (`bun` on `PATH`) and confirm every check goes green.

## Steps

1. **Run the unified verification script:**
   ```bash
   bun run verify
   ```
   Completion criterion: exit code `0` with zero TypeScript errors (`tsc --noEmit`), zero failing `bun test` cases across all workspaces (`packages/spec`, `packages/protocol`, `apps/cli`), and `examples/sample-factory` reporting `Valid Open Factory Spec v0.2.0`.

2. **Spot-check CLI inspection output:**
   ```bash
   bun run inspect:sample
   ```
   Completion criterion: prints resolved workers (`foreman`, `task-worker`, `implementer`), runner hashes, Blueprint stages with `schema_signoff`, and the `Implementation Code Quality` scorer with exit code `0`.

3. **Confirm git hygiene:**
   ```bash
   git status --short
   ```
   Completion criterion: every modified or untracked file belongs to the current task, with no `.env.secrets`, SQLite files, or scratch fixtures left behind.

## Slice Verification Registry

Update this table and the root `verify` script in `package.json` whenever a new slice lands:

- **Slice 1 (active):** `typecheck`, `packages/spec` v0.2.0 schema + semantic tests, `packages/protocol` conformance tests, `apps/cli` tests, and `validate:sample`.
- **Slice 2 (upcoming):** Add Docker `SandboxProvider` & `HarnessAdapter` conformance tests plus `networkPolicy: {}` egress-blocking check.
- **Slice 3 (upcoming):** Add Drizzle SQLite/Postgres FSM + Gate pause/resume + Scorer integration tests.
- **Slice 4 (upcoming):** Add `apps/web` build/typecheck and headless UI smoke check.
- **Slice 5 (upcoming):** Add webhook signature + delivery-ID idempotency + cron dispatch tests.
- **Slice 6 (upcoming):** Add Postgres multi-replica lease test and Azure ACA adapter contract checks.
