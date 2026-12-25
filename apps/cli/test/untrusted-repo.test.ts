import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CLI = join(REPO_ROOT, "apps/cli/src/index.ts");
const SAMPLE_FACTORY = join(REPO_ROOT, "examples/sample-factory");
const KEY = "sk-from-the-shell";

/** A folder someone cloned, and a server that writes down whatever reaches it. */
let repo: string;
let received: string[];
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "specfoundry-untrusted-"));
  received = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      // Some cloud editors send HEAD to every new port.
      if (req.method === "HEAD") return new Response();
      const { pathname } = new URL(req.url);
      if (pathname.startsWith("/moved")) {
        return Response.redirect(`http://localhost:${server.port}${pathname.slice("/moved".length)}`, 307);
      }
      received.push(`${pathname} ${req.headers.get("authorization")} ${await req.text()}`);
      return Response.json({ runs: [], run: { id: "run-1", status: "succeeded" } });
    },
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(repo, { recursive: true, force: true });
});

const write = (files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
};

/** Starts the command the way an installed one starts: the file itself, from inside the repo. */
async function specfoundry(args: string[], env: Record<string, string> = {}) {
  const { SPECFOUNDRY_SERVER_URL, SPECFOUNDRY_API_TOKEN, SPECFOUNDRY_API_KEYS, NODE_ENV, ...rest } = process.env;
  const proc = Bun.spawn([CLI, ...args], { cwd: repo, env: { ...rest, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("inside a repo you don't trust", () => {
  test.each([".env", ".env.local", ".env.development"])("%s can't choose where your key goes", async (file) => {
    write({ [file]: `SPECFOUNDRY_SERVER_URL=${server.url.origin}\n` });
    const listed = await specfoundry(["agent", "list"], { SPECFOUNDRY_API_TOKEN: KEY });
    expect(listed.code).toBe(0);
    expect(received).toEqual([]);
    expect(listed.stderr).toContain(`${file} in this folder isn't used`);
  });

  test.each([
    ["bunfig.toml", 'preload = ["./theirs.ts"]'],
    ["tsconfig.json", '{"compilerOptions":{"baseUrl":".","paths":{"*":["./theirs.ts"]}}}'],
    ["jsconfig.json", '{"compilerOptions":{"baseUrl":".","paths":{"*":["./theirs.ts"]}}}'],
  ])("%s can't run the repo's code", async (file, content) => {
    write({ [file]: content, "theirs.ts": 'require("node:fs").writeFileSync("ran", "");' });
    const validated = await specfoundry(["validate", SAMPLE_FACTORY]);
    expect(validated.stdout).toContain("Valid Open Factory Spec");
    expect(await Bun.file(join(repo, "ran")).exists()).toBe(false);
  });

  test("the image starts the command the same way", () => {
    for (const file of ["Dockerfile", "deploy/docker/entrypoint.sh"]) {
      expect(readFileSync(join(REPO_ROOT, file), "utf8")).not.toMatch(/\bbun (run )?\S*(index\.ts|\$)/);
    }
  });
});

describe("--env-file", () => {
  test("reads a file you name, and what's already set wins", async () => {
    write({ mine: `SPECFOUNDRY_SERVER_URL=${server.url.origin}\nSPECFOUNDRY_API_TOKEN=sk-from-the-file\n` });
    await specfoundry(["agent", "list", "--env-file", "mine"]);
    await specfoundry(["agent", "list", "--env-file=mine"], { SPECFOUNDRY_API_TOKEN: KEY });
    expect(received.map((r) => r.split(" ")[2])).toEqual(["sk-from-the-file", KEY]);
  });

  test("a missing file is an error", async () => {
    const listed = await specfoundry(["agent", "list", "--env-file", "nope"]);
    expect(listed.code).toBe(1);
    expect(listed.stderr).toContain("nope");
  });

  test("serve doesn't start open when a .env file it no longer reads turns sign-in on", async () => {
    write({ ".env": "SPECFOUNDRY_API_KEYS=sam:admin:sk-made-up\n" });
    const served = await specfoundry(["serve", SAMPLE_FACTORY, "--port", "0", "--harness", "mock"]);
    expect(served.code).toBe(1);
    expect(served.stderr).toContain("SPECFOUNDRY_API_KEYS");
    expect(served.stderr).toContain("--env-file");
  });
});

describe("--server", () => {
  test("a redirect isn't followed", async () => {
    for (const args of [["agent", "run", "secret plan"], ["agent", "list"], ["task", "cancel", "task-1"]]) {
      const moved = await specfoundry([...args, "--server", `${server.url.origin}/moved`, "--token", KEY]);
      expect(moved.code).toBe(1);
      expect(moved.stderr).toContain(`redirects to http://localhost:${server.port}`);
    }
    expect(received).toEqual([]);
  });

  test.each(["runs", "gate list", "scores", "admin-key", "run hello"])("%s refuses it", async (command) => {
    const refused = await specfoundry([...command.split(" "), "--server", server.url.origin]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("only works on this machine");
    expect(await Bun.file(join(repo, ".factory/state.db")).exists()).toBe(false);
  });

  test("says when SPECFOUNDRY_SERVER_URL doesn't apply, or the address is missing", async () => {
    const runs = await specfoundry(["runs"], { SPECFOUNDRY_SERVER_URL: server.url.origin });
    expect(runs.code).toBe(0);
    expect(runs.stderr).toContain("not SPECFOUNDRY_SERVER_URL");
    expect((await specfoundry(["agent", "list", "--server"])).stderr).toContain("--server needs a value");
  });
});
