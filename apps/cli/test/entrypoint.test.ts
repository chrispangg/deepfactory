import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";

/** Runs the Docker image's start script, with a stand-in for the command it starts. */
const ENTRYPOINT = resolve(import.meta.dir, "../../../deploy/docker/entrypoint.sh");
const CLI_IN_IMAGE = "/app/apps/cli/src/index.ts";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "deepfactory-entrypoint-"));
  const cli = join(dir, "cli.sh");
  writeFileSync(cli, '#!/bin/sh\necho "cli: $*"\n');
  chmodSync(cli, 0o755);
  const script = readFileSync(ENTRYPOINT, "utf8");
  expect(script).toContain(CLI_IN_IMAGE);
  writeFileSync(join(dir, "entrypoint.sh"), script.replaceAll(CLI_IN_IMAGE, cli));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const startImage = (args: string[] = [], env: Record<string, string> = {}) =>
  Bun.spawnSync(["bash", join(dir, "entrypoint.sh"), ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
  })
    .stdout.toString()
    .trim();

test("every command in the help works after the image's name", async () => {
  let help = "";
  await runCli(["--help"], { stdout: (text) => (help += text), stderr: () => {} });
  const commands = [...new Set([...help.matchAll(/^ {2}deepfactory (\S+)/gm)].map((match) => match[1]!))];
  expect(commands.length).toBeGreaterThan(10);
  expect(commands.filter((command) => startImage([command, "x"]) !== `cli: ${command} x`)).toEqual([]);
});

test("other programs still run, and nothing after the name starts the server", () => {
  expect(startImage(["echo", "hello"])).toBe("hello");
  expect(startImage()).toStartWith("cli: serve ");
});

test("factory fallback prefers explicit env overrides and mounted /factory, else /app/factory", () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), "deepfactory-entrypoint-root-"));
  try {
    const cli = join(fakeRoot, "cli.sh");
    writeFileSync(cli, '#!/bin/sh\necho "$2"\n');
    chmodSync(cli, 0o755);

    const mountedFactory = join(fakeRoot, "mounted-factory");
    const appFactory = join(fakeRoot, "app-factory");
    const customFactory = join(fakeRoot, "custom-factory");
    const legacyFactory = join(fakeRoot, "legacy-factory");
    for (const f of [appFactory, customFactory, legacyFactory]) {
      mkdirSync(f, { recursive: true });
      writeFileSync(join(f, "factory.yaml"), 'schemaVersion: "0.2.0"\nname: test\n');
    }

    const script = readFileSync(ENTRYPOINT, "utf8")
      .replaceAll(CLI_IN_IMAGE, cli)
      .replaceAll("/app/factory", appFactory)
      .replaceAll('FACTORY_DIR="${FACTORY_DIR:-/factory}"', `FACTORY_DIR="\${FACTORY_DIR:-${mountedFactory}}"`);
    const patchedEntrypoint = join(fakeRoot, "entrypoint.sh");
    writeFileSync(patchedEntrypoint, script);

    const runPatched = (env: Record<string, string> = {}) =>
      Bun.spawnSync(["bash", patchedEntrypoint], {
        env: { PATH: process.env.PATH ?? "", ...env },
      })
        .stdout.toString()
        .trim();

    // No mounted /factory -> falls back to bundled /app/factory
    expect(runPatched()).toBe(appFactory);

    // Explicit SPECFOUNDRY_FACTORY_DIR wins over fallback
    expect(runPatched({ SPECFOUNDRY_FACTORY_DIR: legacyFactory })).toBe(legacyFactory);

    // DEEPFACTORY_FACTORY_DIR wins over SPECFOUNDRY_FACTORY_DIR
    expect(
      runPatched({
        DEEPFACTORY_FACTORY_DIR: customFactory,
        SPECFOUNDRY_FACTORY_DIR: legacyFactory,
      }),
    ).toBe(customFactory);

    // Mounted /factory wins over /app/factory fallback when no env override is given
    mkdirSync(mountedFactory, { recursive: true });
    writeFileSync(join(mountedFactory, "factory.yaml"), 'schemaVersion: "0.2.0"\nname: mounted\n');
    expect(runPatched()).toBe(mountedFactory);
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});
