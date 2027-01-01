Review the implemented branch and diff for **DeepFactory** (`chrispangg/deepfactory`) against the task brief and repository invariants.

## Review Steps

1. Inspect the scoped diff, commit history, and DCO sign-off (`git commit -s`) for unintended changes, secrets, or generated artifacts.
2. Check repository invariants from the `deepfactory-conventions` skill: Bulletproof React imports, PostgreSQL/SQLite migration parity, `deploy/docker/entrypoint.sh` allowlists, docs-with-every-feature, and protected compatibility behavior.
3. Verify the tests, docs updates, and PR body evidence match the brief, including a committed visual artifact and real screenshots for UI changes.
4. Rerun the required checks yourself and record exact output. If the sandbox cannot run Docker or PostgreSQL service suites, confirm the implementation explicitly reported them as skipped so CI covers them.
5. On re-review, confirm every prior fix landed and rerun the checks.

## Verdict

End your reply with exactly one line beginning `Verdict: approved` or `Verdict: revise`, followed by concrete fixes and evidence. Return `Verdict: approved` only when the required checks pass and the diff matches the brief; otherwise return `Verdict: revise` with the exact files and checks to fix.
