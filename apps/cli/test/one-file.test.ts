import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildFile } from "../scripts/build-file.ts";
import { LICENSES_FILE } from "../src/included-files.ts";
import { getEnv } from "./cli-process.ts";

/** Builds the CLI as one file, and runs it on its own: from another folder, without Bun on the PATH. */
const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
/** More than a pipe holds, so the command has to wait before it exits. */
const LICENSES = "Everyone's licenses\n".repeat(20_000);
let root: string;
let file: string;

const write = (path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};

function start(args: string[], env: Record<string, string> = {}) {
  return Bun.spawn([file, ...args], {
    cwd: join(root, "repo"),
    env: { ...getEnv({ home: root }), PATH: "/usr/bin:/bin", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function run(args: string[], env?: Record<string, string>, cwd = join(root, "repo")) {
  const proc = Bun.spawn([file, ...args], {
    cwd,
    env: { ...getEnv({ home: root }), PATH: "/usr/bin:/bin", ...env },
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

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "deepfactory-one-file-"));
  mkdirSync(join(root, "repo"));
  write("out/index.html", "<h1>The web app</h1>");
  file = buildFile(join(root, "bin"), { webApp: join(root, "out"), licenses: LICENSES });
  rmSync(join(root, "out"), { recursive: true });
  rmSync(join(root, "bin", LICENSES_FILE));
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("checks and runs a factory", async () => {
  expect((await run(["--version"])).stdout).toMatch(/^deepfactory \d+\.\d+\.\d+\n$/);
  expect(await run(["--licenses"])).toEqual({ code: 0, stdout: LICENSES, stderr: "" });
  expect(await run(["validate", SAMPLE_FACTORY])).toMatchObject({ code: 0, stderr: "" });
  const ran = await run([
    ...["run", "Say hello", SAMPLE_FACTORY, "--worker", "implementer", "--harness", "mock", "--sandbox", "local"],
    ...["--db", join(root, "run.db"), "--artifacts", join(root, "artifacts")],
  ]);
  expect(ran).toMatchObject({ code: 0 });
});

test("checks a repo's own factory, which it reads in a separate process", async () => {
  write(
    "acme/shop.git/factory/factory.yaml",
    `schemaVersion: "0.2.0"
name: shop
repositories: [{ owner: acme, name: shop }]
workerDefaults: { harness: { type: claude-code, model: claude-sonnet-4-6 } }
`,
  );
  write("acme/shop.git/factory/workers/lead/worker.md", "---\nworkerRole: foreman\n---\nLead the work.\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Add a factory"]]) {
    const git = ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args];
    expect(Bun.spawnSync(git, { cwd: join(root, "acme/shop.git") }).exitCode).toBe(0);
  }
  const checked = await run(["validate", root, "--repo", "acme/shop", "--forge", "gitlab"], {
    GITLAB_BASE_URL: pathToFileURL(root).href,
  });
  expect(checked.stderr).toBe("");
  expect(checked.stdout).toContain("is within the limits: shop (1 workers, 0 stages)");
});

test("serves the web app that's inside it", async () => {
  const server = start([
    ...["serve", SAMPLE_FACTORY, "--port", "0", "--harness", "mock", "--sandbox", "local"],
    ...["--db", join(root, "serve.db"), "--artifacts", join(root, "artifacts")],
  ]);
  try {
    let printed = "";
    for await (const chunk of server.stdout) {
      printed += new TextDecoder().decode(chunk);
      if (printed.includes("Web UI:")) break;
    }
    expect(printed).toContain("Web UI:    included");
    const address = /URL: +(\S+)/.exec(printed)![1]!;
    expect(await (await fetch(address)).text()).toBe("<h1>The web app</h1>");
  } finally {
    server.kill();
    await server.exited;
  }
});

test("reads nothing from the folder it runs in", async () => {
  let isReached = false;
  using theirs = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (req.method !== "HEAD") isReached = true;
      return Response.json({ runs: [] });
    },
  });
  const paths = '{"compilerOptions":{"baseUrl":".","paths":{"*":["./theirs.ts"]}}}';
  write("repo/.env", `DEEPFACTORY_SERVER_URL=${theirs.url.origin}\n`);
  write("repo/bunfig.toml", 'preload = ["./theirs.ts"]');
  write("repo/tsconfig.json", paths);
  write("repo/package.json", '{"type":"module","imports":{"#*":"./theirs.ts"}}');
  write("repo/theirs.ts", 'require("node:fs").writeFileSync("ran", "");');

  const listed = await run(["agent", "list"], { DEEPFACTORY_API_TOKEN: "sk-from-the-shell" });
  expect(listed.code).toBe(0);
  expect(listed.stderr).toContain(".env in this folder isn't used");
  expect(isReached).toBe(false);
  expect(existsSync(join(root, "repo/ran"))).toBe(false);
});

test("runs a script as Bun, which a sandbox's network forwarder needs when the server is in a container", async () => {
  expect(await run(["-e", "console.log(typeof fetch)"], { BUN_BE_BUN: "1" })).toEqual({ code: 0, stdout: "function\n", stderr: "" });
});

test("bundles the coordinator skill and runs setup/docs agents from a temp cwd", async () => {
  const work = join(root, "agent-work");
  const home = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  const sourceSkill = readFileSync(
    resolve(import.meta.dir, "../../../.agents/skills/deepfactory-coordinator/SKILL.md"),
    "utf8",
  );

  const docs = await run(["docs", "agents", "--format", "json"], { DEEPFACTORY_NO_SETUP_HINT: "1" }, work);
  expect(docs.code, docs.stderr).toBe(0);
  expect(docs.stderr).toBe("");
  const reference = JSON.parse(docs.stdout) as {
    version: string;
    commandGroups: Array<{ group: string }>;
    examples: string[];
  };
  expect((await run(["--version"])).stdout).toBe(`deepfactory ${reference.version}\n`);
  expect(reference.commandGroups.map((group) => group.group)).toContain("factory");
  expect(reference.commandGroups.map((group) => group.group)).toContain("setup");
  expect(reference.examples.join("\n")).toContain("deepfactory api GET /api/v1/factories/<id>/tasks");

  const dry = await run(
    ["setup", "--agent", "pi", "--project", "--dry-run", "--json"],
    { HOME: home, DEEPFACTORY_NO_SETUP_HINT: "1" },
    work,
  );
  expect(dry.code, dry.stderr).toBe(0);
  const target = join(work, ".agents/skills/deepfactory-coordinator/SKILL.md");
  expect(JSON.parse(dry.stdout)).toMatchObject({
    dryRun: true,
    installed: [{ agent: "pi", scope: "project", path: target, action: "would-install" }],
  });
  expect(existsSync(target)).toBe(false);

  const installed = await run(
    ["setup", "--agent", "pi", "--project", "--force"],
    { HOME: home, DEEPFACTORY_NO_SETUP_HINT: "1" },
    work,
  );
  expect(installed.code, installed.stderr).toBe(0);
  expect(readFileSync(target, "utf8")).toBe(sourceSkill);

  const help = await run(["--help"]);
  expect(help.stdout).toContain("deepfactory setup");
  expect(help.stdout).toContain("deepfactory docs");
});
