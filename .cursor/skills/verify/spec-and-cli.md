# Open Factory Spec, protocol and CLI

- `packages/spec` v0.2.0 schema and semantic tests, and `packages/protocol` conformance tests.
- The command inside a repo you don't trust (`.env`, `bunfig.toml`, `tsconfig.json`), `--env-file`, redirects, and commands that refuse `--server`: `apps/cli/test/untrusted-repo.test.ts`. The protection is the first line of `apps/cli/src/index.ts`, so start that file itself. `verify` doesn't build the Docker image.
- `validate`, `inspect` and `doctor`: `apps/cli/test/cli.test.ts`.
- Every command in `--help` after the Docker image's name: `apps/cli/test/entrypoint.test.ts`. A new command goes in the list in `deploy/docker/entrypoint.sh`.
