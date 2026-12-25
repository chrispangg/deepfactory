#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null --no-install
// Bun reads .env, bunfig.toml and tsconfig.json from the folder a command runs in, and a cloned repo can use them to
// send your key elsewhere or to run its own code. So start this file itself, never with `bun run`, outside this repo.
import { runCli } from "./cli.ts";

const exitCode = await runCli(process.argv.slice(2));
process.exit(exitCode);
