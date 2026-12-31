import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { COMMENT_ACK_MARKERS } from "@deepagentsdk/factory-protocol";
import { parseAgentMentionCommand } from "@deepagentsdk/factory-core";

/** The rename script skips this file, because it holds both of the app's names. */
const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "a-key-for-both-names";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "both-names-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts a real server with these settings and nothing else, and returns its address. */
async function serve(settings: Record<string, string>, args: string[] = [], cwd = ROOT): Promise<string> {
  const dir = tempDir();
  const { PATH = "", HOME = "" } = process.env;
  const server = Bun.spawn(
    [join(ROOT, "apps/cli/src/index.ts"), "serve", join(ROOT, "examples/sample-factory"), ...args],
    {
      cwd,
      env: {
        PATH,
        HOME,
        SPECFOUNDRY_STATE_DB: join(dir, "state.db"),
        SPECFOUNDRY_ARTIFACTS_DIR: join(dir, "artifacts"),
        SPECFOUNDRY_SANDBOX: "local",
        ...settings,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.push(async () => {
    server.kill("SIGKILL");
    await server.exited;
  });

  let output = "";
  for await (const chunk of server.stdout) {
    output += new TextDecoder().decode(chunk);
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (url) return url;
  }
  throw new Error(`The server stopped: ${output}${await new Response(server.stderr).text()}`);
}

async function freePort(): Promise<string> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = probe;
  await probe.stop(true);
  return String(port);
}

async function status(url: string, key?: string): Promise<number> {
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  return (await fetch(`${url}/api/v1/runs`, { headers })).status;
}

async function setupAdminKey(url: string): Promise<string> {
  const signup = await fetch(`${url}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com", password: "password123", name: "Admin" }),
  });
  if (!signup.ok) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  const cookie = signup.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("no session cookie");
  const keyRes = await fetch(`${url}/api/v1/account/api-keys`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "both-names" }),
  });
  if (!keyRes.ok) throw new Error(`key failed: ${keyRes.status} ${await keyRes.text()}`);
  return String(((await keyRes.json()) as { key: string }).key);
}

describe("a server's settings", () => {
  test.each(["DEEPFACTORY", "SPECFOUNDRY"])("work as %s_*, sign-in included", async (prefix) => {
    const port = await freePort();
    const url = await serve({ [`${prefix}_PORT`]: port, [`${prefix}_AUTH_ENABLED`]: "true", [`${prefix}_HARNESS`]: "mock" });
    expect(url).toEndWith(`:${port}`);
    expect(await status(url)).toBe(401);
    const me = (await (await fetch(`${url}/api/auth/me`)).json()) as { authEnabled: boolean };
    expect(me.authEnabled).toBe(true);
    const key = await setupAdminKey(url);
    expect(await status(url, key)).toBe(200);
  });

  test.each(["DEEPFACTORY", "SPECFOUNDRY"])("work as %s_* in a file given with --env-file", async (prefix) => {
    const port = await freePort();
    const file = join(tempDir(), "server.env");
    writeFileSync(file, `${prefix}_PORT=${port}\n${prefix}_AUTH_ENABLED=true\n`);
    const url = await serve({}, ["--env-file", file]);
    expect(url).toEndWith(`:${port}`);
    expect(await status(url)).toBe(401);
    expect(await status(url, await setupAdminKey(url))).toBe(200);
  });

  test.each(["DEEPFACTORY", "SPECFOUNDRY"])("stop it from starting without the %s_AUTH_ENABLED in an unused .env", async (prefix) => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `${prefix}_AUTH_ENABLED=true\n`);
    expect(serve({}, [], cwd)).rejects.toThrow(`sets ${prefix}_AUTH_ENABLED`);
  });

  test.each(["DEEPFACTORY", "SPECFOUNDRY"])("limit every run as %s_MAX_RUN_*", async (prefix) => {
    for (const [setting, limit] of [["HOURS", "hours"], ["DISK_GB", "diskGb"]]) {
      await expect(serve({ [`${prefix}_MAX_RUN_${setting}`]: "0" })).rejects.toThrow(`The limit '${limit}' must be a number`);
    }
  });

  test("an empty new name doesn't turn sign-in off", async () => {
    const url = await serve({
      DEEPFACTORY_PORT: await freePort(),
      DEEPFACTORY_AUTH_ENABLED: "",
      SPECFOUNDRY_AUTH_ENABLED: "true",
    });
    expect(await status(url)).toBe(401);
  });

  test("fill in a runtime.yaml that uses the other name", async () => {
    const runtime = join(tempDir(), "runtime.yaml");
    writeFileSync(
      runtime,
      [
        "state: { provider: sqlite, path: '${SPECFOUNDRY_STATE_DB}' }",
        "artifacts: { provider: local-fs, root: '${DEEPFACTORY_ARTIFACTS_DIR}' }",
        "secrets: { provider: env }",
        "sandbox: { provider: local }",
        "server: { host: 127.0.0.1, port: '${SPECFOUNDRY_PORT}' }",
      ].join("\n"),
    );
    const port = await freePort();
    expect(await serve({ DEEPFACTORY_PORT: port }, ["--runtime", runtime])).toEndWith(`:${port}`);
  });
});

test.each(["DEEPFACTORY", "SPECFOUNDRY"])("the command finds a server and its key in %s_*", async (prefix) => {
  const url = await serve({
    SPECFOUNDRY_PORT: await freePort(),
    SPECFOUNDRY_AUTH_ENABLED: "true",
    SPECFOUNDRY_HARNESS: "mock",
  });
  const key = await setupAdminKey(url);
  const { PATH = "", HOME = "" } = process.env;
  const list = async (token: string) => {
    const env = { PATH, HOME, [`${prefix}_SERVER_URL`]: url, [`${prefix}_API_TOKEN`]: token };
    const command = Bun.spawn([join(ROOT, "apps/cli/src/index.ts"), "agent", "list"], { env, stdout: "pipe", stderr: "pipe" });
    return command.exited;
  };
  expect(await list(key)).toBe(0);
  expect(await list("not-the-key")).not.toBe(0);
});

describe("GitHub comments", () => {
  const comment = (body: string, login = "dana") =>
    parseAgentMentionCommand({
      event: "comment_created",
      payload: {
        action: "created",
        issue: { number: 7, pull_request: { url: "https://api.github.com/repos/acme/app/pulls/7" } },
        comment: { body, user: { login, type: "User" } },
        repository: { full_name: "acme/app", name: "app", owner: { login: "acme" } },
      },
    })?.instruction ?? null;

  test.each(["/deepfactory", "@deepfactory", "/specfoundry", "@specfoundry"])("%s starts an agent", (name) => {
    expect(comment(`${name} fix the login test`)).toBe("fix the login test");
    expect(comment(`Thanks! ${name}: fix the login test`)).toBe("fix the login test");
  });

  test("the app doesn't answer itself, or an email address", () => {
    for (const marker of COMMENT_ACK_MARKERS) expect(comment(`${marker}\n/deepfactory go`)).toBeNull();
    for (const login of ["deepfactory", "specfoundry[bot]"]) expect(comment("/deepfactory go", login)).toBeNull();
    expect(comment("Write to ops@deepfactory.dev or ops@specfoundry.dev please")).toBeNull();
  });
});
