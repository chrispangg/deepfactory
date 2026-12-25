# Open Factory Spec, protocol and CLI

- `packages/spec` v0.2.0 schema and semantic tests, and `packages/protocol` conformance tests.
- The command inside a repo you don't trust (`.env`, `bunfig.toml`, `tsconfig.json`), `--env-file`, redirects, and commands that refuse `--server`: `apps/cli/test/untrusted-repo.test.ts`. The protection is the first line of `apps/cli/src/index.ts`, so start that file itself. `verify` doesn't build the Docker image.
- `specfoundry remote` and `--remote`, with real terminals, two servers, changed addresses, hostile Git settings, and servers that a repo suggests: `apps/cli/test/remotes.test.ts`. A new message reads the command's name from `apps/cli/src/names.ts`.
- `send`, `follow`, `list` and `open`, with real servers, a real terminal, pushes, a repo that another user owns, and a server that's killed partway: `apps/cli/test/send-and-follow.test.ts`. What's printed, and only once: `apps/cli/test/chat-lines.test.ts`. The Docker image needs `apps/web/src`, because the CLI builds chats with the web app's code.
- `approve`, `revise`, `reply` and `stop`, with an answer in the browser at the same moment, several tasks waiting, parallel stages that each wait, and a reply that gets lost: `apps/cli/test/answer.test.ts`.
- `validate`, `inspect` and `doctor`: `apps/cli/test/cli.test.ts`.
- Settings, GitHub mentions and sandbox images under the app's old and new names (`packages/protocol/src/names.ts`): `packages/protocol/test/names.test.ts`, `apps/cli/test/both-names.test.ts` and `packages/adapter-sandbox-docker/test/both-image-names.test.ts`.
- Every command in `--help` after the Docker image's name: `apps/cli/test/entrypoint.test.ts`. A new command goes in the list in `deploy/docker/entrypoint.sh`.
- The CLI built as one file, run without Bun from a hostile folder: `apps/cli/test/one-file.test.ts`. It only covers the system it runs on. After changing `apps/cli/scripts/build-file.ts`, also run `bun run build:web && bun run build:cli --all` and try the Linux file on a machine with only `git`.

`verify` doesn't check the Compose files or the image. After changing a setting there, start Compose with only the old name set, then only the new one, and check that `/api/health` says `"authEnabled":true` when API keys are set.
