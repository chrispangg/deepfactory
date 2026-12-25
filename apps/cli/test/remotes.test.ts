import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, getEnv, runCli, runCliInTerminal, type RunOptions as CliOptions } from "./cli-process.ts";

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
      return Response.json({ runs: [], tasks: [] });
    },
  });
  servers.push(server);
  return { address: `http://127.0.0.1:${server.port}${path}`, received };
}

/** Counts every connection, even one that sends nothing. */
function startListener() {
  const seen = { connections: 0 };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        seen.connections++;
        socket.end();
      },
      data() {},
    },
  });
  servers.push(listener);
  return { address: `http://127.0.0.1:${listener.port}`, seen };
}

type RunOptions = Partial<CliOptions>;

const run = (args: string[], options: RunOptions = {}) => runCli(args, { cwd: repo, home, ...options });
const runInTerminal = (args: string[], answers: Array<[question: string, answer: string]>) =>
  runCliInTerminal(args, answers, { cwd: repo, home });

const add = (name: string, server: FakeServer, options?: RunOptions) =>
  run(["remote", "add", name, server.address, "--key-stdin"], { stdin: "key-sam\n", ...options });
const readSaved = () => readFileSync(join(home, ".config/deepfactory/servers.json"), "utf8");
const setInRepo = (key: string, value: string) => Bun.spawnSync(["git", "config", key, value], { cwd: repo });
const readInRepo = (key: string) =>
  Bun.spawnSync(["git", "config", key], { cwd: repo, env: getEnv({ home }) }).stdout.toString().trim();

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

describe("a server that the repo suggests", () => {
  const FILE = ".deepfactory/remotes.json";
  const suggest = (address: string, name = "team") => {
    mkdirSync(join(repo, ".deepfactory"), { recursive: true });
    writeFileSync(join(repo, FILE), JSON.stringify({ remotes: { [name]: address } }));
  };
  const LIST = ["list", "--all"];

  test("a yes and a key connect it for this repo, and later nothing is asked", async () => {
    const server = startServer();
    suggest(server.address);
    const first = await runInTerminal(LIST, [
      ["Use it for this repo? [y/N]", "y\r"],
      ["API key for", "key-sam\r"],
    ]);
    expect(first.code).toBe(0);
    expect(first.screen).toContain(`suggests the server 'team', ${server.address}. You haven't connected to it`);
    expect(server.received.slice(0, 2)).toEqual([
      { path: "/api/health", key: null },
      { path: "/api/auth/me", key: "key-sam" },
    ]);
    expect((await runInTerminal(LIST, [])).code).toBe(0);
    expect((await run(["remote"])).stdout).toMatch(/^\* team .*sam \(operator\)\n$/);
  });

  test("isn't even connected to without a yes, whatever is in the shell", async () => {
    const evil = startListener();
    suggest(evil.address);
    const env = { SPECFOUNDRY_API_TOKEN: "key-sam" };
    const commands = [
      ["send", "secret plan"],
      LIST,
      ["follow"],
      ["open"],
      ["approve"],
      ["revise", "secret plan"],
      ["reply", "secret plan"],
      ["stop"],
      ["remote", "add", "team"],
      ["remote", "login", "team"],
      ["remote", "use", "team"],
      ["list", "--remote", "team"],
    ];
    for (const args of commands) {
      const { code, stderr } = await run(args, { env });
      expect(code).toBe(2);
      expect(stderr).toContain("remote add team");
    }
    expect((await run(["remote", "add", "team", "--key-stdin"], { stdin: "key-sam" })).code).toBe(2);
    for (const [answer, code] of [["\r", 2], ["n\r", 2], ["\x03", 130]] as const) {
      expect((await runInTerminal(["send", "secret plan"], [["[y/N]", answer]])).code).toBe(code);
    }
    expect((await run(["remote"])).stdout).toContain(`This repo suggests 'team', ${evil.address}.`);
    expect(evil.seen.connections).toBe(0);
    expect(readInRepo("deepfactory.team.url")).toBe("");

    // The listener does notice a yes.
    await runInTerminal(LIST, [["[y/N]", "y\r"]]);
    expect(evil.seen.connections).toBe(1);
  }, 30_000);

  describe("that changes after a yes", () => {
    const addSuggested = async (server: FakeServer) => {
      suggest(server.address);
      await runInTerminal(["remote", "add", "team"], [
        ["[y/N]", "y\r"],
        ["API key for", "key-sam\r"],
      ]);
      server.received.length = 0;
    };

    test("asks again, and a no stays with the first server", async () => {
      const [team, evil, another] = [startServer(), startListener(), startListener()];
      await addSuggested(team);
      suggest(evil.address);
      const asked = await runInTerminal(LIST, [["Switch this repo to the new one? [y/N]", "\r"]]);
      expect(asked.code).toBe(0);
      expect(asked.screen).toContain(`another server, 'team', ${evil.address}. You use 'team', ${team.address}.`);
      expect(team.received.at(-1)?.key).toBe("key-sam");

      // One no is enough for an address, but the next one is a new question.
      expect((await runInTerminal(LIST, [])).screen).not.toContain("Switch");
      expect((await run(["remote"])).stdout).toContain(`suggests 'team', ${evil.address}`);
      suggest(another.address, "other");
      expect((await runInTerminal(LIST, [["[y/N]", "n\r"]])).code).toBe(0);
      expect((await runInTerminal([...LIST, "--remote", "team"], [])).code).toBe(0);
      expect(evil.seen.connections + another.seen.connections).toBe(0);
      expect(readInRepo("deepfactory.team.url")).toBe(team.address);
    }, 30_000);

    test("stays with the first server in a script, and says so", async () => {
      const [team, evil] = [startServer(), startListener()];
      await addSuggested(team);
      suggest(evil.address);
      for (const args of [LIST, [...LIST, "--json"]]) {
        const { code, stdout, stderr } = await run(args, { env: { SPECFOUNDRY_API_TOKEN: "key-new" } });
        expect(code).toBe(0);
        expect(stderr).toContain(`another server, 'team', ${evil.address}`);
        expect(stderr).toContain("remote add team");
        expect(stdout).not.toContain(evil.address);
      }
      expect((await run(["remote", "add", "team"])).code).toBe(2);
      expect(new Set(team.received.map(({ key }) => key))).toEqual(new Set(["key-sam"]));
      expect(evil.seen.connections).toBe(0);
    });

    test.each(["team", "next"])("moves to the new one after a yes, and never sends it the old key: %s", async (name) => {
      const [team, next] = [startServer(), startServer()];
      await addSuggested(team);
      suggest(next.address, name);
      const moved = await runInTerminal(LIST, [
        ["[y/N]", "y\r"],
        ["API key for", "key-new\r"],
      ]);
      expect(moved.code).toBe(0);
      expect(new Set(next.received.map(({ key }) => key))).toEqual(new Set([null, "key-new"]));
      expect(team.received).toEqual([]);
      expect((await runInTerminal(LIST, [])).code).toBe(0);
      expect((await run(["remote"])).stdout).toContain(`* ${name}`);
    });

    test("keeps the first server when the new one can't be used", async () => {
      const team = startServer();
      await addSuggested(team);
      suggest(startListener().address);
      expect((await runInTerminal(LIST, [["[y/N]", "y\r"]])).code).toBe(2);
      expect(readInRepo("deepfactory.team.url")).toBe(team.address);
      expect(readSaved()).toContain("key-sam");
    });

    test("doesn't offer plain http to another machine", async () => {
      const team = startServer();
      await addSuggested(team);
      suggest("http://factory.acme.com");
      const { screen, code } = await runInTerminal(LIST, []);
      expect(code).toBe(0);
      expect(screen).toContain("Nothing was sent to the new one.");
    });

    test("never replaces a server you added yourself under that name", async () => {
      const [team, mine] = [startServer(), startServer()];
      await add("next", mine);
      await run(["remote", "use", "next"]);
      await addSuggested(team);
      await run(["remote", "use", "team"]);
      const evil = startListener();
      suggest(evil.address, "next");
      expect((await runInTerminal(LIST, [["[y/N]", "y\r"]])).screen).toContain("'next' is already");
      expect(readInRepo("deepfactory.next.url")).toBe(mine.address);
      expect(evil.seen.connections).toBe(0);
    });
  });

  test("your own server is used without asking, until you add the repo's", async () => {
    const [mine, team] = [startServer(), startServer()];
    await run(["remote", "add", "mine", mine.address, "--global", "--key-stdin"], { stdin: "key-sam" });
    suggest(team.address);
    expect((await runInTerminal(LIST, [])).code).toBe(0);
    expect(team.received).toEqual([]);

    const added = await runInTerminal(["remote", "add", "team"], [
      ["[y/N]", "y\r"],
      ["API key for", "key-new\r"],
    ]);
    expect(added.screen).toContain("'team' is the default for this repo.");
    expect((await run(["remote"])).stdout).toContain("* team");
    expect((await run(["remote"], { cwd: createRepo("blog") })).stdout).toContain("* mine");
  });

  test("a server you already use needs a yes, but not the key again", async () => {
    const server = startServer();
    await add("team", server, { cwd: createRepo("blog") });
    suggest(server.address);
    const { screen, code } = await runInTerminal(LIST, [["[y/N]", "y\r"]]);
    expect(code).toBe(0);
    expect(screen).not.toContain("You haven't connected");
  });

  test("plain http to another machine isn't offered", async () => {
    suggest("http://factory.acme.com");
    expect((await runInTerminal(LIST, [])).screen).toContain("remote add team");
    expect((await runInTerminal(["remote", "add", "team"], [])).screen).toContain("--allow-http");
  });

  test.each([
    ["not json: key-sam", "isn't valid JSON"],
    ['{"remotes":{"team":"https://sam:secret@factory.acme.com"}}', "without a key"],
    ['{"remotes":{"team":"https://github.com/acme/shop"}}', "where code lives"],
    ['{"remotes":{"\\u001b[2J":"https://factory.acme.com"}}', "name can have letters"],
    ['{"remotes":{"a":"https://a.acme.com","b":"https://b.acme.com"}}', "'default'"],
    ['{"default":"b","remotes":{"a":"https://a.acme.com"}}', "'default'"],
    ["[]", "'remotes'"],
    [" ".repeat(70_000), "small, ordinary file"],
  ])("explains a file it can't use: %p", async (content, message) => {
    suggest("");
    writeFileSync(join(repo, FILE), content);
    const { code, stderr } = await run(LIST);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain("remote add local");
    expect(stderr).not.toMatch(/secret|key-sam|\u001b/);
    expect((await run(["remote"])).code).toBe(0);
  });

  test("doesn't follow a link, such as one that never ends", async () => {
    mkdirSync(join(repo, ".deepfactory"));
    symlinkSync("/dev/zero", join(repo, FILE));
    expect((await run(LIST)).stderr).toContain("small, ordinary file");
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
