# Checks on every pull request

- `origin.ci.ts` runs types, unit tests, the web build, the docs check, the import check (`apps/web/scripts/check-imports.mjs`), the docs change check (`check-docs-changed.mjs`, pull requests only), the sample factory and the browser tests on Origin CI, for every pull request and every push to `main`.
- Read results with `origin pr checks <number>`, and a job's log with `--log <check>`. If a pull request has no checks at all, see whether it conflicts with `main`: Origin started none for one that did.
- `apps/web/test/check-scripts.test.ts` runs both of those scripts on small made-up projects, and checks that every path in the table in `AGENTS.md` exists. The docs change check reads that table.
- Tests that need Docker or PostgreSQL are skipped there.
- When you add a step to the root `verify` script, add it to `origin.ci.ts` too.
- A job can only reach the hosts in its `egress` list. A download that fails with `ENOTFOUND` needs its host added.
