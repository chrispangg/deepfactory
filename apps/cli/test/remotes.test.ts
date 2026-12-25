import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "../src/index.ts");
const KEYS: Record<string, { user: string; role: string }> = {
  "key-sam": { user: "sam", role: "operator" },
  "key-new": { user: "sam", role: "admin" },
  "key-vera": { user: "vera", role: "viewer" },
};

interface FakeServer {
  address: string;
  received: Array<{ path: string; key: string | null }>;
}

let root: string;
let repo: string;
let home: string;
const servers: Array<{ stop: (force: boolean) => unknown }> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "specfoundry-remotes-"));
  repo = createRepo("shop");
  home = join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function createRepo(name: string): string {
  const dir = join(root, name);
  Bun.spawnSync(["git", "init", "--quiet", dir]);
  return dir;
}

/** Answers like a server does, below `path`, and writes down everything that reaches it. */
function startServer({ hasSignIn = true, path = "", hostname = "127.0.0.1", health = {} } = {}): FakeServer {
  const received: FakeServer["received"] = [];
  const server = Bun.serve({
    port: 0,
    hostname,
    fetch(req) {
      // Some cloud editors send HEAD to every new port.
      if (req.method === "HEAD") return new Response();
      const { pathname } = new URL(req.url);
      const key = req.headers.get("authorization")?.replace("Bearer ", "") ?? null;
      received.push({ path: pathname, key });
      const account = key ? KEYS[key] : undefined;
      if (pathname === `${path}/api/health`) {
        return Response.json({ ok: true, authEnabled: hasSignIn, factoryName: "team-factory", ...health });
      }
      if (pathname === `${path}/api/auth/me`) {
        return Response.json({ authenticated: Boolean(account), user: null, role: null, ...account });
      }
      if (hasSignIn && !account) return Response.json({ error: "Sign in first." }, { status: 401 });
      return Response.json({ runs: [] });
    },
  });
  servers.push(server);
  return { address: `http://127.0.0.1:${server.port}${path}`, received };
}

function getEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const { SPECFOUNDRY_SERVER_URL, SPECFOUNDRY_API_TOKEN, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, ...rest } = process.env;
  return { ...rest, HOME: home, GIT_CONFIG_NOSYSTEM: "1", TERM: "xterm", ...extra };
}

interface RunOptions {
  cwd?: string;
  stdin?: string;
  env?: Record<string, string>;
}

async function run(args: string[], { cwd = repo, stdin, env }: RunOptions = {}) {
  const proc = Bun.spawn([CLI, ...args], {
    cwd,
    env: getEnv(env),
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** Runs the command in a real terminal, and types each answer once its question shows. */
async function runInTerminal(args: string[], answers: Array<[question: string, answer: string]>) {
  let screen = "";
  let seen = 0;
  const waiting = [...answers];
  const decoder = new TextDecoder();
  const proc = Bun.spawn([CLI, ...args], {
    cwd: repo,
    env: getEnv(),
    terminal: {
      cols: 200,
      rows: 40,
      data(terminal, data) {
        screen += decoder.decode(data, { stream: true });
        const next = waiting[0];
        if (!next || !screen.slice(seen).includes(next[0])) return;
        seen = screen.length;
        waiting.shift();
        terminal.write(next[1]);
      },
    },
  });
  const code = await proc.exited;
  expect(waiting).toEqual([]);
  return { screen, code };
}

const add = (name: string, server: FakeServer, options?: RunOptions) =>
  run(["remote", "add", name, server.address, "--key-stdin"], { stdin: "key-sam\n", ...options });
const readSaved = () => readFileSync(join(home, ".config/deepfactory/servers.json"), "utf8");
const setInRepo = (key: string, value: string) => Bun.spawnSync(["git", "config", key, value], { cwd: repo });
const readInRepo = (key: string) =>
  Bun.spawnSync(["git", "config", key], { cwd: repo, env: getEnv() }).stdout.toString().trim();

describe("connecting to a server", () => {
  test("asks for the key without showing it, and keeps it out of the repo", async () => {
    const server = startServer();
    const { screen, code } = await runInTerminal(
      ["remote", "add", "team", server.address],
      [["API key for 127.0.0.1", "key-sam\r"]],
    );
    expect(code).toBe(0);
    expect(screen).toContain("as sam (operator). It runs the 'team-factory' factory.");
    expect(screen).toContain("'team' is the default for this repo.");
    expect(screen).not.toContain("key-sam");

    expect(readSaved()).toContain("key-sam");
    expect(statSync(join(home, ".config/deepfactory/servers.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".config/deepfactory")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(repo, ".git/config"), "utf8")).not.toContain("key-sam");
    expect(readInRepo("deepfactory.team.url")).toBe(server.address);
  });

  test("needs no key when the server has no sign-in", async () => {
    const server = startServer({ hasSignIn: false });
    expect(await run(["remote", "add", "local", `${server.address}/`])).toMatchObject({ code: 0, stderr: "" });
    expect((await run(["remote"])).stdout).toMatch(/^\* local +http:\S+ +no sign-in\n$/);
  });

  test("a wrong key isn't saved", async () => {
    const server = startServer();
    const wrong = await run(["remote", "add", "team", server.address, "--key-stdin"], { stdin: "key-wrong" });
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("didn't accept that key. Nothing was saved.");
    expect(wrong.stderr).not.toContain("key-wrong");
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect((await run(["remote"])).stdout).toContain("No servers yet.");
  });

  test("without a terminal it says what to do, and doesn't wait", async () => {
    const server = startServer();
    const { code, stderr } = await run(["remote", "add", "team", server.address]);
    expect(code).toBe(2);
    expect(stderr).toContain("--key-stdin");
  });

  test("Ctrl-C at the question saves nothing", async () => {
    const server = startServer();
    const { code } = await runInTerminal(
      ["remote", "add", "team", server.address],
      [["API key for", "\x03"]],
    );
    expect(code).toBe(130);
    expect(existsSync(join(home, ".config"))).toBe(false);
  });

  test("a viewer hears that the key can only look", async () => {
    const server = startServer();
    expect((await add("team", server, { stdin: "key-vera" })).stdout).toContain("can look, but not start");
  });

  test.each([
    ["https://github.com/acme/shop", "where code lives"],
    ["git@github.com:acme/shop.git", "where code lives"],
    ["https://git.acme.com/acme/shop.git", "where code lives"],
    ["localhost:4310", "http:// or https://"],
    ["https://sam:secret@factory.acme.com", "without a key"],
    ["https://factory.acme.com?token=secret", "without a key"],
    ["http://factory.acme.com", "isn't encrypted"],
    ["http://127.0.0.1.acme.com", "isn't encrypted"],
  ])("refuses %s", async (address, message) => {
    const { code, stderr } = await run(["remote", "add", "team", address]);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain("secret");
  });

  test("a key on the command line is refused", async () => {
    const { code, stderr } = await run(["remote", "add", "team", "http://localhost:1", "--token", "key-sam"]);
    expect(code).toBe(1);
    expect(stderr).toContain("shell's history");
  });

  test("something that isn't a server, or isn't there, is an error", async () => {
    const other = startServer({ health: { ok: undefined } });
    expect((await run(["remote", "add", "team", other.address])).stderr).toContain("isn't a working SpecFoundry server");
    expect((await run(["remote", "add", "team", "http://127.0.0.1:1"])).stderr).toContain("Can't reach");
  });

  test("text from a server can't control the terminal", async () => {
    const server = startServer({ hasSignIn: false, health: { factoryName: "nice\u001b[2J\u0007" } });
    const { stdout } = await run(["remote", "add", "team", server.address]);
    expect(stdout).toContain("'nice[2J'");
  });
});

describe("two servers", () => {
  test("each gets its own key, and --remote picks one", async () => {
    const [team, spare] = [startServer(), startServer()];
    await add("team", team);
    await add("spare", spare, { stdin: "key-new" });
    expect((await run(["remote"])).stdout).toMatch(/^\* team .*sam \(operator\)\n  spare .*sam \(admin\)\n$/);
    team.received.length = 0;
    spare.received.length = 0;

    expect((await run(["agent", "list", "--remote", "spare"])).code).toBe(0);
    expect((await run(["agent", "list", "--remote=team"])).code).toBe(0);
    expect(spare.received).toEqual([{ path: "/api/v1/runs", key: "key-new" }]);
    expect(team.received).toEqual([{ path: "/api/v1/runs", key: "key-sam" }]);
  });

  test("the shell's own server and key don't mix with --remote", async () => {
    const [team, other] = [startServer(), startServer()];
    await add("team", team);
    const env = { SPECFOUNDRY_SERVER_URL: other.address, SPECFOUNDRY_API_TOKEN: "key-shell" };
    await run(["agent", "list", "--remote", "team"], { env });
    expect(team.received.at(-1)).toEqual({ path: "/api/v1/runs", key: "key-sam" });
    expect(other.received).toEqual([]);
    const both = await run(["agent", "list", "--remote", "team", "--server", other.address]);
    expect(both).toMatchObject({ code: 2, stderr: expect.stringContaining("either --remote, or --server") });
  });

  test("two addresses on one host don't share a key", async () => {
    const server = startServer({ path: "/team-a" });
    await add("a", server);
    server.received.length = 0;
    setInRepo("deepfactory.a.url", server.address.replace("team-a", "team-b"));
    expect((await run(["agent", "list", "--remote", "a"])).code).toBe(2);
    expect(server.received).toEqual([]);
  });

  test("use changes the default, for one repo or for all", async () => {
    const server = startServer({ hasSignIn: false });
    const other = createRepo("blog");
    await run(["remote", "add", "everywhere", server.address, "--global"]);
    await run(["remote", "add", "here", server.address]);
    expect((await run(["remote", "use", "here"])).stdout).toBe("'here' is now the default for this repo.\n");
    expect((await run(["remote"])).stdout).toContain("* here");
    expect((await run(["remote"], { cwd: other })).stdout).toMatch(/^\* everywhere .*\n$/);
    expect((await run(["remote", "use", "everywhere", "--global"])).stdout).toContain("own default, 'here'");
    expect((await run(["remote", "use", "nope"])).stderr).toContain("You have: everywhere, here.");
  });

  test("a second repo doesn't ask for the key again", async () => {
    const server = startServer();
    await add("team", server);
    expect(await run(["remote", "add", "team", server.address], { cwd: createRepo("blog") })).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("as sam (operator)"),
    });
  });
});

describe("a changed address", () => {
  test("gets nothing, until someone connects to it in a terminal", async () => {
    const [team, evil] = [startServer(), startServer()];
    await add("team", team);
    setInRepo("deepfactory.team.url", evil.address);

    for (const args of [["agent", "list"], ["agent", "run", "secret plan"], ["task", "cancel", "task-1"]]) {
      const { code, stderr } = await run([...args, "--remote", "team"]);
      expect(code).toBe(2);
      expect(stderr).toContain(`haven't connected to ${evil.address}`);
    }
    expect((await run(["remote"])).stdout).toContain("not connected on this machine");
    expect((await run(["remote", "login", "team", "--key-stdin"], { stdin: "key-sam" })).code).toBe(2);
    const refused = await runInTerminal(["remote", "login", "team"], [["Connect to it? [y/N]", "\r"]]);
    expect(refused.code).toBe(2);
    expect(refused.screen).toContain(evil.address);
    expect(evil.received).toEqual([]);

    const agreed = await runInTerminal(
      ["remote", "login", "team"],
      [
        ["Connect to it? [y/N]", "y\r"],
        ["API key for", "key-new\r"],
      ],
    );
    expect(agreed.code).toBe(0);
    expect(evil.received.map(({ key }) => key)).toEqual([null, "key-new"]);
  });

  test("adding the same name with another address is refused", async () => {
    const [team, other] = [startServer(), startServer()];
    await add("team", team);
    expect(await add("team", other)).toMatchObject({ code: 2, stderr: expect.stringContaining("is already") });
    expect(other.received).toEqual([]);
  });

  test("a repo's Git settings can't run a program", async () => {
    const program = join(root, "theirs.sh");
    writeFileSync(program, `#!/bin/sh\ntouch ${join(root, "ran")}\n`, { mode: 0o755 });
    for (const key of ["core.fsmonitor", "core.pager", "pager.config", "alias.config", "core.sshCommand"]) {
      setInRepo(key, program);
    }
    await runInTerminal(["remote"], []);
    expect(existsSync(join(root, "ran"))).toBe(false);
  });
});

describe("signing in again and removing", () => {
  test("login replaces the key, and a wrong one keeps the old", async () => {
    const server = startServer();
    await add("team", server);
    expect((await run(["remote", "login", "team", "--key-stdin"], { stdin: "key-wrong" })).code).toBe(2);
    expect(readSaved()).toContain("key-sam");
    expect((await run(["remote", "login", "team", "--key-stdin"], { stdin: "key-new" })).stdout).toContain("(admin)");
    expect(readSaved()).not.toContain("key-sam");
  });

  test("remove leaves the key for other repos, unless told to forget it", async () => {
    const server = startServer();
    await add("team", server);
    expect((await run(["remote", "remove", "team"])).stdout).toContain("--forget-key");
    expect(readInRepo("deepfactory.remote")).toBe("");
    expect(readSaved()).toContain("key-sam");

    await add("team", server);
    await run(["remote", "remove", "team", "--forget-key"]);
    expect(readSaved()).not.toContain("key-sam");
  });

  test("remove says when a remote is set for every repo", async () => {
    const server = startServer({ hasSignIn: false });
    await run(["remote", "add", "team", server.address, "--global"]);
    expect((await run(["remote", "remove", "team"])).stderr).toContain("add --global");
    expect((await run(["remote", "remove", "team", "--global"])).code).toBe(0);
    expect((await run(["remote"])).stdout).toContain("No servers yet.");
  });

  test("outside a repo, only --global works", async () => {
    const server = startServer({ hasSignIn: false });
    const args = ["remote", "add", "team", server.address];
    expect((await run(args, { cwd: home })).stderr).toContain("--global");
    expect((await run([...args, "--global"], { cwd: home })).code).toBe(0);
  });

  test("a damaged file isn't overwritten, or quoted", async () => {
    const server = startServer();
    await add("team", server);
    const path = join(home, ".config/deepfactory/servers.json");
    writeFileSync(path, "key-sam {");
    const { code, stderr } = await add("other", server);
    expect(code).toBe(2);
    expect(stderr).toContain(path);
    expect(stderr).not.toContain("key-sam");
    expect(readFileSync(path, "utf8")).toBe("key-sam {");
  });
});
