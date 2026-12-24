# Contributing to SpecFoundry

The [contributing guide](./apps/web/content/docs/developers/contributing.mdx) in the docs has the full details. A running SpecFoundry also serves it at `/docs/developers/contributing`.

## Setup

Install [Bun](https://bun.sh) `>= 1.4` and Node.js `>= 22`, then run this in your clone:

```bash
bun install
```

## Checks

Run this before you open or update a pull request:

```bash
bun run verify
```

If you changed anything under `apps/web/src/`, run the [browser tests](./apps/web/content/docs/developers/contributing.mdx#browser-smoke-tests) too. Update the docs in the same pull request as the behavior they describe.

## Sign off your commits

Every commit needs a sign-off. It certifies the [Developer Certificate of Origin](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under this project's license.

```bash
git commit -s
```

This adds a line with the name and email from your Git config:

```text
Signed-off-by: Your Name <you@example.com>
```

If you forgot, `git commit --amend -s` fixes the last commit, and `git rebase --signoff main` fixes every commit on your branch.

## License

Contributions are licensed under the [Apache License 2.0](./LICENSE), like the rest of the project. If you copy code or files from another project, add its notice to [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
