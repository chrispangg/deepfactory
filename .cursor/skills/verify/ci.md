# Checks on every pull request

- `origin.ci.ts` runs types, unit tests, the web build, the docs check, the import check (`apps/web/scripts/check-imports.mjs`), the docs change check (`check-docs-changed.mjs`, pull requests only), the sample factory and the browser tests on Origin CI, for every pull request and every push to `main`.
- `.github/workflows/ci.yml` mirrors every pull-request job from `origin.ci.ts` on GitHub Actions and runs strictly on `pull_request` targeting `main`. `test/ci-workflow.test.ts` checks YAML syntax, trigger/permissions/concurrency, Bun version, and 1:1 job/command parity with `origin.ci.ts`.
- When you add or change a job in `origin.ci.ts`, update `.github/workflows/ci.yml` in the same PR so `test/ci-workflow.test.ts` stays green.
- Read results with `origin pr checks <number>`, and a job's log with `--log <check>`. If a pull request has no checks at all, see whether it conflicts with `main`: Origin started none for one that did.
- `apps/web/test/check-scripts.test.ts` runs the import and docs change checks on small made-up projects, and checks that every path in the table in `AGENTS.md` exists. The docs change check reads that table.
- `services` starts a Docker daemon and PostgreSQL (`-c fsync=off -c synchronous_commit=off -c max_connections=300`) and runs the Docker and PostgreSQL test suites concurrently at `--parallel=4` with buffered logs, but only when a file in its `selectOn` list changes. Add new code that those tests cover to that list. It doesn't build or test the default sandbox image, or start a real agent.
- Keep `services` at the default 2 CPUs: Origin runs two jobs at once for this repository, and a 4-CPU job waited until nothing else ran.
- Pin a job's image as `name@sha256:<digest>`, without a tag. That is the format Origin documents.
- `Infrastructure failure` on `services` with no log means its machine didn't start, so no test ran. It has happened with a working config: re-run it once before looking for a cause.
- When you add a step to the root `verify` script, add it to `origin.ci.ts` too.
- A job can only reach the hosts in its `egress` list. A download that fails with `ENOTFOUND` needs its host added.
- If `services` fails with sandboxes that time out, containers can't reach each other. The job's `sysctl` step prevents that on Origin's machines. See [sandboxes.md](sandboxes.md).
- `github-sync` copies `main` to a private GitHub repository after each merge. `test/github-sync.test.ts` runs its script against local repositories, and checks that only a push to `main` gets the job. It doesn't test SSH, or Origin handing over a real key. A change to its `egress` or `secrets` only shows on `main`, so watch the first run after the merge.
- A CI secret goes to pushes to `main` and, unless its own settings say otherwise, to pull requests from this repository's branches. Leaving a job out of pull requests doesn't protect its secret, because a pull request can change `origin.ci.ts`. Release each secret only to the default branch.
- A job that names a missing secret fails before its first step, and a secret can't be marked optional. Add the secret first, then the job that names it.
- A job with `secrets` needs `egress: { mode: "block", ... }`. With `"alert"`, Origin refuses it before its first step.
- `Infrastructure failure` with no log can also mean that Origin refused the job. `origin pr checks <number> --log <check>` gives the reason on a pull request. For a run on `main`, open the job's page.
- In block mode, SSH needs a `tcp` entry with a host name and port, such as `github.com:22`. Port 443 doesn't work for SSH, because it goes through Origin's HTTP proxy. A `tcp` entry allows only the addresses found before the run, and GitHub's change each minute, so `scripts/github-sync.sh` looks for one that answers. Don't add names that could disappear: one that doesn't resolve fails every job in the run.
