import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";

/** Runs the Docker image's start script, with a stand-in for the command it starts. */
const ENTRYPOINT = resolve(import.meta.dir, "../../../deploy/docker/entrypoint.sh");
const CLI_IN_IMAGE = "/app/apps/cli/src/index.ts";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "specfoundry-entrypoint-"));
  const cli = join(dir, "cli.sh");
  writeFileSync(cli, '#!/bin/sh\necho "cli: $*"\n');
  chmodSync(cli, 0o755);
  const script = readFileSync(ENTRYPOINT, "utf8");
  expect(script).toContain(CLI_IN_IMAGE);
  writeFileSync(join(dir, "entrypoint.sh"), script.replaceAll(CLI_IN_IMAGE, cli));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const startImage = (...args: string[]) =>
  Bun.spawnSync(["bash", join(dir, "entrypoint.sh"), ...args]).stdout.toString().trim();

test("every command in the help works after the image's name", async () => {
  let help = "";
  await runCli(["--help"], { stdout: (text) => (help += text), stderr: () => {} });
  const commands = [...new Set([...help.matchAll(/^ {2}specfoundry (\S+)/gm)].map((match) => match[1]!))];
  expect(commands.length).toBeGreaterThan(10);
  expect(commands.filter((command) => startImage(command, "x") !== `cli: ${command} x`)).toEqual([]);
});

test("other programs still run, and nothing after the name starts the server", () => {
  expect(startImage("echo", "hello")).toBe("hello");
  expect(startImage()).toStartWith("cli: serve ");
});
