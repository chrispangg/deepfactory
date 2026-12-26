import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { cleanUp, cleanups, DATABASES } from "./blueprint-host.ts";

const REPO = resolve(import.meta.dir, "../../..");
const CLI = join(REPO, "apps/cli/src/index.ts");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;

afterEach(cleanUp);

/** An install with a database of its own, whose server can be started more than once. */
async function createInstall(database: (typeof DATABASES)[number]) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-sign-in-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let state: Record<string, unknown> = { provider: "sqlite", path: join(dir, "state.db") };
  if (database === "postgres") {
    const name = `sf_test_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL!);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    cleanups.push(async () => {
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    });
    state = { provider: "postgres", url: Object.assign(new URL(POSTGRES_URL!), { pathname: `/${name}` }).href };
  }
  const runtime = join(dir, "runtime.yaml");
  writeFileSync(
    runtime,
    JSON.stringify({
      state,
      artifacts: { provider: "local-fs", root: join(dir, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: "local" },
    }),
  );

  const run = (args: string[], env: Record<string, string>) => {
    const { DEEPFACTORY_API_KEYS: _, DEEPFACTORY_AUTH_ENABLED: __, ...inherited } = process.env;
    return Bun.spawn(["bun", CLI, ...args, "--runtime", runtime], {
      cwd: REPO,
      env: { ...inherited, ...env },
      stdout: "pipe",
      stderr: "inherit",
    });
  };

  return {
    async start(host: string, env: Record<string, string> = {}) {
      const proc = run(
        ["serve", "examples/sample-factory", "--host", host, "--port", "0", "--harness", "mock"],
        env,
      );
      const stop = async () => {
        proc.kill();
        await proc.exited;
      };
      cleanups.push(stop);
      let log = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        log += decoder.decode(chunk);
        if (log.includes("Web UI:")) break;
      }
      const url = `http://127.0.0.1:${/URL: +http:\/\/[^\s]*:(\d+)/.exec(log)![1]}`;
      const getStatus = async (key?: string) =>
        (await fetch(`${url}/api/v1/runs`, { headers: key ? { authorization: `Bearer ${key}` } : {} })).status;
      return {
        log,
        stop,
        getStatus,
        startRun: () =>
          fetch(`${url}/api/v1/runs?sync=true`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: "hi", harness: "mock" }),
          }),
        getMe: async () => (await fetch(`${url}/api/auth/me`)).json(),
      };
    },
    /** Leaves the database as a version that never made keys would. */
    async forgetKey() {
      const sql = new SQL(state.provider === "postgres" ? String(state.url) : `sqlite://${state.path}`);
      await sql`DROP TABLE settings`;
      await sql.close();
    },
    readKey: async () => (await new Response(run(["admin-key"], {}).stdout).text()).trim(),
  };
}

const KEY = /sf_key_[\w-]{32}/;

describe.each([...DATABASES])("sign-in when nobody set it up (%s)", (database) => {
  test("a new install that other machines can reach makes a key, and keeps it", async () => {
    const install = await createInstall(database);
    const first = await install.start("0.0.0.0");
    const key = KEY.exec(first.log)?.[0];
    expect(key).toBeDefined();
    expect(await first.getStatus()).toBe(401);
    expect(await first.getStatus(key)).toBe(200);
    await first.stop();

    const second = await install.start("0.0.0.0");
    expect(second.log).not.toMatch(KEY);
    expect(second.log).toContain("admin-key");
    expect(await second.getStatus()).toBe(401);
    expect(await second.getStatus(key)).toBe(200);
    expect(await install.readKey()).toBe(key!);
    await second.stop();

    const configured = await install.start("0.0.0.0", { DEEPFACTORY_API_KEYS: "my-own-key" });
    expect(await configured.getStatus(key)).toBe(401);
    expect(await configured.getStatus("my-own-key")).toBe(200);
  }, 30_000);

  test("a server that starts listening for other machines, or loses its keys, asks for a key", async () => {
    const install = await createInstall(database);
    const local = await install.start("127.0.0.1");
    expect((await local.startRun()).status).toBe(201);
    await local.stop();

    const exposed = await install.start("0.0.0.0");
    expect(await exposed.getStatus()).toBe(401);
    expect(await exposed.getStatus(await install.readKey())).toBe(200);
    await exposed.stop();

    await install.forgetKey();
    const configured = await install.start("0.0.0.0", { DEEPFACTORY_API_KEYS: "my-own-key" });
    await configured.stop();
    const withoutKeys = await install.start("0.0.0.0");
    expect(await withoutKeys.getStatus()).toBe(401);
  }, 30_000);

  test("an install that's already in use stays open after an upgrade, with a warning", async () => {
    const install = await createInstall(database);
    const before = await install.start("127.0.0.1");
    expect(before.log).not.toContain("WARNING");
    expect((await before.startRun()).status).toBe(201);
    await before.stop();
    await install.forgetKey();

    const upgraded = await install.start("0.0.0.0");
    expect(upgraded.log).toContain("WARNING: Sign-in is off");
    expect(await upgraded.getStatus()).toBe(200);
    expect(await upgraded.getMe()).toMatchObject({ authEnabled: false, signInNotSetUp: true });
    await upgraded.stop();

    const turnedOn = await install.start("0.0.0.0", { DEEPFACTORY_AUTH_ENABLED: "true" });
    expect(await turnedOn.getStatus()).toBe(401);
    expect(await turnedOn.getStatus(KEY.exec(turnedOn.log)![0])).toBe(200);
  }, 30_000);

  test("an owner can turn it off without a warning", async () => {
    const install = await createInstall(database);
    const server = await install.start("0.0.0.0", { DEEPFACTORY_AUTH_ENABLED: "false" });
    expect(server.log).not.toContain("WARNING");
    expect(await server.getStatus()).toBe(200);
    expect(await server.getMe()).not.toHaveProperty("signInNotSetUp");
  }, 30_000);

  test("an empty setting counts as not set", async () => {
    const install = await createInstall(database);
    const server = await install.start("0.0.0.0", { DEEPFACTORY_AUTH_ENABLED: "", DEEPFACTORY_API_KEYS: "" });
    expect(await server.getStatus()).toBe(401);
  }, 30_000);
});
