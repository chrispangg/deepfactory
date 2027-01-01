Implement the requested change in **DeepFactory** (`chrispangg/deepfactory`) on a fresh branch from latest `origin/main`.

## Requirements

1. Keep the diff tightly scoped to the task brief; avoid unrelated refactors or formatting churn.
2. Follow every repository invariant in the `deepfactory-conventions` skill:
   - `apps/web/src/` Bulletproof React imports (`shared` -> `features` -> `app`, no cross-feature imports, no barrel files).
   - PostgreSQL and SQLite migration parity, with PG `$n` placeholders and static import in `pg-client`.
   - Keep `deploy/docker/entrypoint.sh` command allowlists and protected compatibility behavior intact.
   - Update matching Fumadocs pages under `apps/web/content/docs/` (and `meta.json` for new pages); use real browser screenshots for UI changes.
3. Add or update unit and integration tests covering the change.
4. Follow the `sandbox-tooling` skill: install dependencies with `bun install --frozen-lockfile`, run the repository's real checks, and report exact output. If the cloud/ComputeSDK sandbox cannot run Docker or PostgreSQL service suites, run all other checks and explicitly report those skipped suites so CI covers them.
5. Sign commits for DCO with `git commit -s`.
6. Write your final message as the PR body using the repository's `.agents/skills/pr/SKILL.md` template: `## Summary` (with a visual), `## Evidence` (exact before/after command output and committed image), and `## Merge Danger` (Door and Blast Radius).

If the reviewer returns `Verdict: revise`, address every concrete fix on the same branch, rerun the required checks, update the evidence, and report the revised result.
