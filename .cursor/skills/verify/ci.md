# Checks on every pull request

- `origin.ci.ts` runs types, unit tests, the web build, the docs check, the import check (`apps/web/scripts/check-imports.mjs`), the docs change check (`check-docs-changed.mjs`, pull requests only), the sample factory and the browser tests on Origin CI, for every pull request and every push to `main`.
- Read results with `origin pr checks <number>`, and a job's log with `--log <check>`. If a pull request has no checks at all, see whether it conflicts with `main`: Origin started none for one that did.
- `apps/web/test/check-scripts.test.ts` runs the import and docs change checks on small made-up projects, and checks that every path in the table in `AGENTS.md` exists. The docs change check reads that table.
- `services` starts a Docker daemon and PostgreSQL and runs the tests the other checks skip, but only when a file in its `selectOn` list changes. Add new code that those tests cover to that list. It doesn't build or test the default sandbox image, or start a real agent.
- Keep `services` at the default 2 CPUs: Origin runs two jobs at once for this repository, and a 4-CPU job waited until nothing else ran.
- Pin a job's image as `name@sha256:<digest>`, without a tag. That is the format Origin documents.
- `Infrastructure failure` on `services` with no log means its machine didn't start, so no test ran. It has happened with a working config: re-run it once before looking for a cause.
- When you add a step to the root `verify` script, add it to `origin.ci.ts` too.
- A job can only reach the hosts in its `egress` list. A download that fails with `ENOTFOUND` needs its host added.
- If `services` fails with sandboxes that time out, containers can't reach each other. The job's `sysctl` step prevents that on Origin's machines. See [sandboxes.md](sandboxes.md).
