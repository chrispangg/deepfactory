import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const KEY = "GITHUB_SYNC_KEY";

let dir: string;
let origin: string;
let github: string;
let key: string;

function sh(cmd: string[], cwd = dir, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env } });
  return { code: proc.exitCode, output: `${proc.stdout}${proc.stderr}`.trim() };
}

function git(cwd: string, ...args: string[]) {
  const { code, output } = sh(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], cwd);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${output}`);
  return output;
}

function commit(message: string, cwd = origin) {
  git(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

const githubRefs = () => git(github, "for-each-ref", "--format=%(refname) %(objectname)");

/** Runs the script on a commit, as CI does, with a local repository in place of github.com. */
function sync(at = "HEAD", options: { key?: string; status?: string; address?: string; allowPublic?: boolean } = {}) {
  git(origin, "checkout", "--quiet", "--detach", at);
  const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const args = ["sh", join(REPO, "scripts/github-sync.sh")];
  if (options.allowPublic) args.push("--allow-public");
  args.push("owner/name");
  const result = sh(args, origin, {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    GITHUB_STATUS: options.status ?? "401",
    GITHUB_ADDRESS: options.address ?? "192.0.2.1 ssh-ed25519 AAAA",
    [KEY]: options.key ?? key,
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `url.${github}.insteadOf`,
    [`GIT_CONFIG_VALUE_${index}`]: "git@github.com:owner/name.git",
  });
  git(origin, "checkout", "--quiet", "main");
  for (const line of key.split("\n").filter(Boolean)) expect(result.output).not.toContain(line);
  return result;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "github-sync-"));
  origin = join(dir, "origin");
  github = join(dir, "github.git");
  git(dir, "init", "--quiet", "-b", "main", origin);
  git(dir, "init", "--quiet", "--bare", "-b", "main", github);
  sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(dir, "key")]);
  key = readFileSync(join(dir, "key"), "utf8");
  mkdirSync(join(dir, "bin"));
  const commands = { curl: 'printf %s "$GITHUB_STATUS"', "ssh-keyscan": 'echo "$GITHUB_ADDRESS"', sleep: "" };
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  commit("one");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("github-sync.sh", () => {
  test("fills an empty repository, then adds later merges, and only copies main", () => {
    git(origin, "branch", "feature");
    git(origin, "tag", "v1");
    const two = commit("two");
    expect(sync()).toMatchObject({ code: 0, output: `Copied ${two} to main in owner/name.` });
    expect(githubRefs()).toBe(`refs/heads/main ${two}`);
    expect(git(github, "rev-list", "--count", "main")).toBe("2");

    commit("three");
    const four = commit("four");
    expect(sync()).toMatchObject({ code: 0, output: `Copied ${four} to main in owner/name.` });
    expect(githubRefs()).toBe(`refs/heads/main ${four}`);
  });

  test("does nothing when GitHub is up to date", () => {
    sync();
    const { code, output } = sync();
    expect(output).toStartWith("Nothing to copy");
    expect(code).toBe(0);
  });

  test("passes when a later merge was copied first", () => {
    const newer = commit("two");
    sync(newer);
    const { code, output } = sync("HEAD~1");
    expect(output).toStartWith("Nothing to copy");
    expect(code).toBe(0);
    expect(githubRefs()).toBe(`refs/heads/main ${newer}`);
  });

  test("passes when a later merge is copied between its check and its push", () => {
    sync();
    const older = commit("two");
    const newer = commit("three");
    git(origin, "push", "--quiet", github, `${newer}:refs/heads/waiting`);
    const hook = join(github, "hooks/pre-receive");
    mkdirSync(join(github, "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nrm "$0"\nenv -u GIT_QUARANTINE_PATH git update-ref refs/heads/main ${newer}\nexit 1\n`);
    chmodSync(hook, 0o755);
    const { code, output } = sync(older);
    expect(output).toContain("rejected");
    expect(output).toContain(`Nothing to copy: main on GitHub is at ${newer}`);
    expect(code).toBe(0);
    expect(git(github, "rev-parse", "main")).toBe(newer);
  });

  test("fails and changes nothing when GitHub has other commits", () => {
    sync();
    const clone = join(dir, "clone");
    git(dir, "clone", "--quiet", github, clone);
    const other = commit("made on GitHub", clone);
    git(clone, "push", "--quiet", "origin", "main");
    commit("two");
    const { code, output } = sync();
    expect(output).toContain(`main on GitHub is at ${other}, which isn't in this repository's main`);
    expect(code).toBe(1);
    expect(githubRefs()).toBe(`refs/heads/main ${other}`);
  });

  test("skips without a key", () => {
    const { code, output } = sync("HEAD", { key: "" });
    expect(output).toStartWith("GitHub sync skipped: there is no key yet.");
    expect(code).toBe(0);
    expect(githubRefs()).toBe("");
  });

  test("copies to a public repository when --allow-public is passed", () => {
    const one = git(origin, "rev-parse", "HEAD");
    const { code, output } = sync("HEAD", { status: "200", allowPublic: true });
    expect(code).toBe(0);
    expect(output).toBe(`Copied ${one} to main in owner/name.`);
    expect(githubRefs()).toBe(`refs/heads/main ${one}`);
  });

  test.each([
    ["a public repository", { status: "200" }, "owner/name is public"],
    ["a renamed repository", { status: "301" }, "GitHub answered 301"],
    ["a renamed repository with --allow-public", { status: "301", allowPublic: true }, "GitHub answered 301"],
    ["no answer from GitHub", { status: "000" }, "GitHub answered 000"],
    ["no address that answers", { address: "" }, "couldn't reach GitHub over SSH"],
    ["a key that was cut short", { key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc" }, "isn't a private SSH key"],
  ])("pushes nothing with %s", (_name, options, message) => {
    const { code, output } = sync("HEAD", options);
    expect(output).toContain(message);
    expect(code).toBe(1);
    expect(githubRefs()).toBe("");
  });

  test("accepts a key pasted with Windows line endings and no final newline", () => {
    expect(sync("HEAD", { key: key.trim().replaceAll("\n", "\r\n") })).toMatchObject({ code: 0 });
  });
});

test("only a push to main runs the sync job, and no other job gets a secret", async () => {
  type Jobs = Record<string, { secrets?: string[]; allowFailure?: boolean; egress?: { mode?: string }; steps?: string[] }>;
  let config: ((ctx: { event: string; branch: string }) => { jobs: Jobs }) | undefined;
  mock.module("@origin/ci", () => ({ origin: (fn: typeof config) => (config = fn) }));
  // A path in a variable, because TypeScript can't find Origin's package.
  const path = join(REPO, "origin.ci.ts");
  await import(path);
  const jobs = (event: string, branch: string) => config!({ event, branch }).jobs;

  const syncJob = jobs("push", "main")["github-sync"]!;
  expect(syncJob.allowFailure ?? false).toBe(false);
  expect(syncJob).toMatchObject({
    // Without this, Origin refuses a job that has secrets.
    egress: { mode: "block" },
    steps: ["sh scripts/github-sync.sh --allow-public chrispangg/deepfactory"],
  });
  expect(jobs("pull_request", "main")).not.toHaveProperty("github-sync");
  expect(jobs("push", "feature")).not.toHaveProperty("github-sync");
  const { "github-sync": _sync, ...checks } = jobs("push", "main");
  for (const job of Object.values({ ...checks, ...jobs("pull_request", "feature") })) {
    expect(job.secrets).toBeUndefined();
  }
});
