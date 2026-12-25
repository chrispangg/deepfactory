#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null --no-install
// Bun reads .env, bunfig.toml and tsconfig.json from the folder a command runs in, and a cloned repo can use them to
// send your key elsewhere or to run its own code. So start this file itself, never with `bun run`, outside this repo.
import { COMPILE_REPO_FACTORY } from "@deepagentsdk/factory-core";
import { runCli } from "./cli.ts";
import { useBothSettingNames } from "./env-file.ts";

useBothSettingNames(process.argv[2]);

if (process.argv[2] === COMPILE_REPO_FACTORY) {
  await import("@deepagentsdk/factory-core/repo-factory-compile");
  process.exit(0);
}
const exitCode = await runCli(process.argv.slice(2));
// Exiting drops what a pipe hasn't taken yet. This also goes on when nobody reads it any more.
await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((done) => stream.end(done))));
process.exit(exitCode);
