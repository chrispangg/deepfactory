import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { buildChat } from "@deepagentsdk/factory-web/chat/build-chat";
import { loadChat } from "@deepagentsdk/factory-web/chat/chat-source";
import { toChatLines } from "../src/chat-lines.ts";
import { describeAddress } from "../src/repo.ts";
import { createServerApi } from "../src/server-api.ts";
import { cleanups, type Server, waitFor } from "./blueprint-host.ts";
import { useConnectedRepo, WITH_APPROVAL, withoutWarning } from "./connected-repo.ts";

/** Sends work with the real command, to real servers that can be killed. */
const work = useConnectedRepo();
const { run, start, runInTerminal, git, connect } = work;

function commit(file: string): string {
  writeFileSync(join(work.repo, file), `${file}\n`);
  git("add", file);
  git("commit", "--quiet", "-m", `Add ${file}`);
  return git("rev-parse", "HEAD");
}

const readId = (text: string) => /task-[\w-]+/.exec(text)![0];
const listBlueprintRuns = async (server: Server) => {
  const { tasks } = (await (await fetch(`${server.url}/api/tasks`)).json()) as {
    tasks: Array<{ task: { id: string; prompt: string; metadata?: unknown } }>;
  };
  return tasks.map(({ task }) => task);
};

/** What the web chat shows about a task, as lines. */
async function readWebChat(server: Server, id: string): Promise<string[]> {
  const api = createServerApi({
    serverUrl: server.url,
    serverHeaders: () => ({}),
    name: "local",
    isRemote: false,
    sameServer: "",
  });
  return toChatLines(buildChat(await loadChat(api, id, new Map()))).map((line) => line.text.trim());
}

describe("sending work", () => {
  test("starts it from what's checked out, and follows it to the end", async () => {
    const { host, server } = await connect();
    const sent = await run(["send", "Fix the login page"]);
    expect(sent).toMatchObject({ code: 0, stderr: expect.stringContaining("won't be a pull request") });
    const id = readId(sent.stdout);
    expect(withoutWarning(sent.stdout)).toBe(
      [
        `Sent to local: ${basename(host.remote, ".git")}, main at ${git("rev-parse", "--short=7", "HEAD")}`,
        `${id}  ${server.url}/chat?id=${id}`,
        "",
        "Code",
        "  code finished",
        "",
        "Ship",
        "  ship finished",
        "",
        `Done. 1 file changed: ${server.url}/chat?id=${id}`,
        "",
      ].join("\n"),
    );
  }, 30_000);

  test("without following it, prints only the id for a script", async () => {
    const { host, server } = await connect();
    host.hold("code");
    const sent = await run(["send", "Fix it", "--detach", "--json"]);
    expect(sent.code).toBe(0);
    const { id } = JSON.parse(sent.stdout) as { id: string };
    expect(JSON.parse(sent.stdout)).toEqual({ id, url: `${server.url}/chat?id=${id}`, state: "queued" });
  }, 30_000);

  test("goes to the server that the repo suggests, after a yes", async () => {
    const { server } = await connect();
    await run(["remote", "remove", "local"]);
    mkdirSync(join(work.repo, ".deepfactory"));
    writeFileSync(join(work.repo, ".deepfactory/remotes.json"), JSON.stringify({ remotes: { team: server.url } }));
    git("add", ".");
    git("commit", "-qm", "Suggest a server");
    git("push", "-q");
    const sent = await runInTerminal(["send", "Fix it", "--detach"], [["Use it for this repo? [y/N]", "y\r"]]);
    expect(sent.code).toBe(0);
    expect(sent.screen).toContain("Sent to team:");
  });

  test("offers to push first, and sends exactly that commit", async () => {
    const { host, server } = await connect();
    host.hold("code");
    const head = commit("new.txt");

    expect(await run(["send", "Fix it", "--detach"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("1 commit on 'main' isn't pushed. Push first, or use --pushed-only."),
    });
    const refused = await runInTerminal(["send", "Fix it", "--detach"], [["Push to origin? [Y/n]", "n\r"]]);
    expect(refused).toMatchObject({ code: 2, screen: expect.stringContaining("Nothing was sent.") });
    expect(git("ls-remote", "origin", "refs/heads/main")).not.toContain(head);
    expect(await listBlueprintRuns(server)).toEqual([]);

    const sent = await runInTerminal(["send", "Fix it", "--detach"], [["Push to origin? [Y/n]", "\r"]]);
    expect(sent).toMatchObject({ code: 0, screen: expect.stringContaining(`main at ${head.slice(0, 7)}`) });
    expect(git("ls-remote", "origin", "refs/heads/main")).toContain(head);
  }, 30_000);

  test("asks before it leaves out files that aren't committed", async () => {
    const { host, server } = await connect();
    host.hold("code");
    writeFileSync(join(work.repo, "draft.txt"), "draft\n");
    const problem = "1 changed file isn't committed, so the server won't see it.";
    expect(await run(["send", "Fix it", "--detach"])).toMatchObject({ code: 2, stderr: expect.stringContaining(problem) });
    expect(await runInTerminal(["send", "Fix it", "--detach"], [[problem, "\r"]])).toMatchObject({ code: 2 });
    expect(await listBlueprintRuns(server)).toEqual([]);
    expect(await run(["send", "Fix it", "--detach", "--pushed-only"])).toMatchObject({
      code: 0,
      stderr: expect.stringContaining("Leaving out 1 uncommitted file."),
    });
  }, 30_000);

  test("pushes a new branch, and says when both sides have changed", async () => {
    const { host } = await connect();
    host.hold("code");
    git("checkout", "--quiet", "-b", "feature");
    const head = commit("feature.txt");
    expect(await run(["send", "Fix it", "--pushed-only"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("'feature' isn't on origin yet"),
    });
    const sent = await runInTerminal(["send", "Fix it", "--detach"], [["'feature' isn't pushed yet.", "y\r"]]);
    expect(sent).toMatchObject({ code: 0, screen: expect.stringContaining(`feature at ${head.slice(0, 7)}`) });

    git("commit", "--quiet", "--amend", "-m", "Another way");
    expect(await run(["send", "Fix it"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Pull first") });
    expect(await run(["send", "Fix it", "--pushed-only", "--detach"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining(`feature at ${head.slice(0, 7)}`),
    });
  }, 30_000);

  test("refuses what it doesn't understand, before anything is sent", async () => {
    const { server } = await connect();
    for (const [args, message] of [
      [["send", "Fix it", "--no-pull-request"], "has no --no-pull-request"],
      [["send", "Fix", "it"], "in quotes"],
      [["send"], "Usage:"],
      [["send", "Fix it", "--branch"], "--branch needs a value"],
      [["send", "Fix it", "--branch", "nope"], "no branch called 'nope'"],
      [["follow", "../../api"], "isn't an id"],
      [["follow", "task-nope"], "There's no task-nope on local."],
      [["list", "--limit", "x"], "--limit needs a whole number"],
    ] as Array<[string[], string]>) {
      expect(await run(args)).toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
    }
    expect(await listBlueprintRuns(server)).toEqual([]);
  }, 30_000);
});

describe("a repo on a git host", () => {
  const GITHUB_REPO = { codeForge: "github", owner: "acme", name: "shop" };

  /** A server that answers the check with `check`, and a repo that Git reaches over a stand-in for SSH. */
  async function connectTo(check: object, features = ["repo-check", "repo-commit", "repo-filter"]) {
    const received: Array<{ path: string; body: unknown }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "HEAD") return new Response();
        const { pathname } = new URL(req.url);
        if (pathname === "/api/health") return Response.json({ ok: true, authEnabled: false, factoryName: "team" });
        if (pathname === "/api/version") return Response.json({ version: "0.1.0", features });
        received.push({ path: pathname, body: await req.json() });
        return pathname === "/api/v1/repos/check"
          ? Response.json(check)
          : Response.json({ task: { id: "task-1" } }, { status: 201 });
      },
    });
    cleanups.push(() => server.stop(true));
    const bare = join(work.root, "bare.git");
    Bun.spawnSync(["git", "init", "--quiet", "--bare", "--initial-branch=main", bare]);
    Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", work.repo]);
    commit("README.md");
    git("push", "--quiet", bare, "main");
    git("remote", "add", "origin", "git@github.com:acme/shop.git");
    const ssh = join(work.root, "ssh.sh");
    writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nexec \${last%% *} "${bare}"\n`);
    chmodSync(ssh, 0o755);
    await run(["remote", "add", "team", `http://127.0.0.1:${server.port}`]);
    return { received, env: { GIT_SSH_COMMAND: ssh } };
  }

  test("opens a draft pull request unless told not to", async () => {
    const { received, env } = await connectTo({ kind: "ok", repo: GITHUB_REPO, hasToken: true });
    expect(await run(["send", "Fix it", "--detach"], { env })).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Sent to team: acme/shop, main at "),
    });
    await run(["send", "Fix it", "--detach", "--no-pr"], { env });
    const spec = { ...GITHUB_REPO, baseBranch: "main", commit: git("rev-parse", "HEAD"), prDraft: true };
    expect(received.map(({ body }) => body)).toEqual([
      { address: "https://github.com/acme/shop.git", branch: "main" },
      { prompt: "Fix it", triggerSource: "cli", repo: { ...spec, autoCreatePr: true } },
      { address: "https://github.com/acme/shop.git", branch: "main" },
      { prompt: "Fix it", triggerSource: "cli", repo: { ...spec, autoCreatePr: false } },
    ]);
  }, 30_000);

  test.each([
    ["isn't set up for the host", { kind: "unknown-host" }, "team isn't set up for github.com"],
    ["can't read the repo", { kind: "unreadable", repo: GITHUB_REPO, reason: "No access." }, "can't read acme/shop"],
    ["can't open a pull request", { kind: "ok", repo: GITHUB_REPO, hasToken: false }, "or use --no-pr"],
  ])("starts and pushes nothing when the server %s", async (_name, check, message) => {
    const { received, env } = await connectTo(check);
    commit("new.txt");
    expect(await run(["send", "Fix it"], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
    expect(received.map(({ path }) => path)).toEqual(["/api/v1/repos/check"]);
  });

  test("an older server is asked for nothing", async () => {
    const { received, env } = await connectTo({}, ["repo-filter"]);
    expect(await run(["send", "Fix it"], { env })).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("team needs updating"),
    });
    expect(received).toEqual([]);
  });

  test.each([
    ["git@github.com:acme/shop.git", "https://github.com/acme/shop.git", "acme/shop"],
    ["https://sam:secret@github.com/acme/shop?token=secret#x", "https://github.com/acme/shop", "acme/shop"],
    ["ssh://git@git.acme.dev:2222/team/web/shop.git", "https://git.acme.dev/team/web/shop.git", "team/web/shop"],
    ["ssh://git@ssh.github.com:443/acme/shop.git", "https://github.com/acme/shop.git", "acme/shop"],
    ["git@ssh.dev.azure.com:v3/acme/Web%20Shop/api", "https://dev.azure.com/acme/Web%20Shop/_git/api", "acme/Web Shop/api"],
    ["http://git.acme.dev:8080/team/shop/", "http://git.acme.dev:8080/team/shop", "team/shop"],
  ])("sends %s without what belongs to this person", (raw, address, label) => {
    expect(describeAddress(raw, "/work")).toEqual({ address, label, isFolder: false });
  });

  test("knows a folder from an address", () => {
    expect(describeAddress("../shop.git", "/work/app")).toEqual({
      address: "file:///work/shop.git",
      label: "shop",
      isFolder: true,
    });
    expect(() => describeAddress("ftp://acme.dev/shop", "/work")).toThrow("can't use");
  });
});

describe("following work", () => {
  test("carries on after the server is killed, and shows what the web chat shows, once", async () => {
    const { host, server } = await connect();
    host.hold("ship");
    const watching = start(["send", "Fix the login page"]);
    await waitFor("the first stage", () => watching.output.stdout.includes("code finished"));
    const id = readId(watching.output.stdout);
    await host.waitForStage("ship");

    await server.crash();
    await waitFor("it to notice", () => watching.output.stderr.includes("Lost the connection"));
    host.release("ship");
    const second = await host.serve({ port: Number(new URL(server.url).port) });

    const { code, stdout, stderr } = await watching.ended;
    expect(code).toBe(0);
    expect(stderr).toContain("Connected again.");
    const web = await readWebChat(second, id);
    const [prompt, ...work] = web;
    expect(prompt).toBe("> Fix the login page");
    const lines = stdout.split("\n").map((line) => line.trim());
    expect(work.length).toBeGreaterThan(1);
    for (const line of work) expect(lines.filter((shown) => shown === line)).toHaveLength(web.filter((l) => l === line).length);
    expect((await run(["follow", id])).stdout).toContain("> Fix the login page");
  }, 60_000);

  test("without a terminal, stops at an approval and says where to answer", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const sent = await run(["send", "Fix it"]);
    const id = readId(sent.stdout);
    expect(sent.code).toBe(3);
    expect(sent.stdout).toContain("Needs approval: Is it good?");
    expect(sent.stdout).toContain(`deepfactory approve ${id}\n`);
    expect(sent.stdout).toContain(`${server.url}/chat?id=${id}`);

    const waiting = start(["follow", "--wait"]);
    await waitFor("the question", () => waiting.output.stdout.includes("Is it good?"));
    await server.answer(await server.waitForGate(id), "approved", "Nice");
    const { code, stdout } = await waiting.ended;
    expect(code).toBe(0);
    expect(stdout.match(/Is it good\?/g)).toHaveLength(1);
    expect(withoutWarning(stdout)).toContain("✓ Approved: Nice\n\nShip\n  ship finished");

    const again = await run(["follow", id, "--json"]);
    expect(JSON.parse(again.stdout)).toMatchObject({ id, state: "done", title: "Fix it" });
  }, 60_000);

  test("exits with 1 when it fails, and gives the reason once", async () => {
    const { host } = await connect();
    host.fail("code");
    const { code, stdout } = await run(["send", "Fix it"]);
    expect(code).toBe(1);
    expect(stdout).toContain("\nFailed");
  }, 30_000);

  test("agent exit mode maps an approval with no TTY to 8, from flag or env", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const sent = await run(["send", "Fix it", "--exit-codes=agent"]);
    expect(sent.code).toBe(8);
    expect(sent.stdout).toContain("Needs approval: Is it good?");
    const id = readId(sent.stdout);
    const followed = await run(["follow", id], { env: { DEEPFACTORY_EXIT_CODES: "agent" } });
    expect(followed.code).toBe(8);
    expect(followed.stdout).toContain(`deepfactory approve ${id}`);
    const asJson = await run(["follow", id, "--format", "json", "--exit-codes=agent"]);
    expect(asJson.code).toBe(8);
    expect(asJson.stderr).toBe("");
    expect(JSON.parse(asJson.stdout)).toMatchObject({ id, state: "approval" });
    expect(server.url).toContain("127.0.0.1");
  }, 60_000);

  test("agent exit mode maps failed or cancelled work to 9 while legacy stays 1", async () => {
    const { host } = await connect();
    host.fail("code");
    const legacy = await run(["send", "Fix it"]);
    expect(legacy.code).toBe(1);
    const agent = await run(["send", "Fix it", "--exit-codes=agent"]);
    expect(agent.code).toBe(9);
    expect(agent.stdout).toContain("Failed");
  }, 60_000);

  test.each([
    ["Ctrl-C", "SIGINT", 130],
    ["docker stop", "SIGTERM", 143],
  ] as const)("%s stops watching, not the work", async (_name, signal, exitCode) => {
    const { host, server } = await connect();
    host.hold("code");
    const watching = start(["send", "Fix it"]);
    await host.waitForStage("code");
    await Bun.sleep(300);
    watching.kill(signal);
    const { code, stdout, stderr } = await watching.ended;
    const id = readId(stdout);
    expect(code).toBe(exitCode);
    expect(stderr).toContain(`Watch again: deepfactory follow ${id}`);
    host.release("code");
    expect(await server.waitForEnd(id)).toMatchObject({ status: "completed" });
  }, 30_000);
});

test("lists this repo's work, and never guesses between several", async () => {
  const { host, server } = await connect();
  expect((await run(["list"])).stdout).toContain(`Nothing for ${basename(host.remote, ".git")} on local yet.`);
  expect(await run(["follow"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Nothing is going on") });
  host.hold("code");
  await run(["send", "First", "--detach"]);
  await run(["send", "Second", "--detach"]);
  await fetch(`${server.url}/api/v1/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "In no repo" }),
  });
  await waitFor("both to start", async () => (await run(["list"])).stdout.match(/ working /g)?.length === 2);

  const { stdout } = await run(["list"]);
  expect(stdout).toMatch(/^task-\S+ +working +now +(First|Second)$/m);
  const { requests } = JSON.parse((await run(["list", "--json"])).stdout) as { requests: Array<{ title: string }> };
  expect(requests.map(({ title }) => title).sort()).toEqual(["First", "Second"]);
  expect((await run(["list", "--all"])).stdout).toContain("In no repo");
  const asked = await run(["follow"]);
  expect(asked).toMatchObject({ code: 2, stderr: expect.stringContaining("Say which: deepfactory follow <id>") });
  expect(asked.stderr).toContain("First");
}, 30_000);

test("says why Git refuses a repo that another user owns", async () => {
  const { server } = await connect();
  // Without the repo's own settings, this one would be used instead.
  await run(["remote", "add", "other", server.url, "--global"]);
  const env = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  for (const args of [["send", "Fix it"], ["list"], ["open"], ["follow", "task-1"], ["remote", "use", "local"]]) {
    const { code, stderr } = await run(args, { env });
    expect(code).toBe(2);
    expect(stderr).toContain("detected dubious ownership");
    expect(stderr).toContain("git config --global --add safe.directory");
    expect(stderr).toContain('--user "$(id -u):$(id -g)"');
  }
  // As in a container, where the server comes from the environment.
  expect(await run(["list"], { env: { ...env, DEEPFACTORY_SERVER_URL: server.url } })).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("detected dubious ownership"),
  });
  expect(await run(["list"], { cwd: work.root })).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("This folder isn't a Git repo."),
  });
}, 30_000);
