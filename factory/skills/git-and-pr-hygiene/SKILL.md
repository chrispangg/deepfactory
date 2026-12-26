---
name: git-and-pr-hygiene
description: Commit sign-off (DCO), clean diffs, and pull request discipline for DeepFactory contributions.
---
# Git & PR Hygiene

- Sign off every commit for DCO compliance (`git commit -s`).
- Keep commits focused, with clear imperative messages summarizing *why* the change was made.
- Never commit secrets, `.env`, `.env.secrets`, `.factory/`, SQLite `.db` files, or build artifacts (`apps/web/out`, `apps/cli/dist`).
- Include concrete verification output (`bun run imports:check`, `bun run build:web && bun run build:cli`, `bun run verify`) in pull request descriptions.
- Keep pull requests narrowly scoped and include matching `apps/web/content/docs/` updates in the same PR.
