import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../src/cli.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const root = mkdtempSync(join(tmpdir(), "deepfactory-check-repo-"));
const repo = join(root, "acme", "shop.git");
const savedBaseUrl = process.env.GITLAB_BASE_URL;

function git(...args: string[]): void {
  const done = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd: repo },
  );
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

async function check(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["validate", root, "--repo", ...args], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

beforeAll(() => {
  // The one forge whose address is a setting, so the test needs no network.
  process.env.GITLAB_BASE_URL = pathToFileURL(root).href;
  mkdirSync(repo, { recursive: true });
  git("init", "--quiet", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "--message", "Start");
  git("checkout", "--quiet", "-b", "simple");
  mkdirSync(join(repo, "factory", "workers", "lead"), { recursive: true });
  writeFileSync(
    join(repo, "factory", "factory.yaml"),
    `schemaVersion: "0.2.0"
name: shop
repositories: [{ owner: acme, name: shop }]
workerDefaults: { harness: { type: claude-code, model: claude-sonnet-4-6 } }
`,
  );
  writeFileSync(
    join(repo, "factory", "workers", "lead", "worker.md"),
    "---\nworkerRole: foreman\n---\nLead the work.\n",
  );
  git("add", "--all");
  git("commit", "--quiet", "--message", "Add a factory");
  git("checkout", "--quiet", "-b", "sample", "main");
  cpSync(SAMPLE_FACTORY, join(repo, "factory"), { recursive: true });
  git("add", "--all");
  git("commit", "--quiet", "--message", "Use the sample factory");
  git("checkout", "--quiet", "main");
});

afterAll(() => {
  if (savedBaseUrl === undefined) delete process.env.GITLAB_BASE_URL;
  else process.env.GITLAB_BASE_URL = savedBaseUrl;
  rmSync(root, { recursive: true, force: true });
});

describe("validate --repo", () => {
  test("says when a branch's factory is within the limits", async () => {
    const human = await check("acme/shop", "--forge", "gitlab", "--branch", "simple");
    expect(human).toMatchObject({ code: 0, stderr: "" });
    expect(human.stdout).toMatch(
      /^The factory in acme\/shop \(simple, [0-9a-f]{7}\) is within the limits: shop \(1 workers, 0 stages\)\n$/,
    );

    const json = await check("acme/shop", "--forge", "gitlab", "--branch", "simple", "--json");
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      kind: "ok",
      branch: "simple",
      factoryName: "shop",
      notices: [],
    });
  });

  test("lists what to remove when it asks for too much", async () => {
    const human = await check("acme/shop", "--forge", "gitlab", "--branch", "sample");
    expect(human.code).toBe(1);
    expect(human.stderr).toContain("isn't allowed to run");
    expect(human.stderr).toContain('- The secret "NPM_READ_TOKEN" hasn\'t been given to this repo.');

    const json = await check("acme/shop", "--forge", "gitlab", "--branch", "sample", "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, kind: "invalid" });

    const set = ["secrets", "set", "acme/shop", "NPM_READ_TOKEN", "--forge", "gitlab", "--dir", root];
    await runCli(set, { stdout: () => {}, stderr: () => {}, readSecret: async () => "value" });
    const after = await check("acme/shop", "--forge", "gitlab", "--branch", "sample");
    expect(after.stderr).not.toContain("NPM_READ_TOKEN");
  });

  test("says when there's no factory, branch or repo", async () => {
    const none = await check("acme/shop", "--forge", "gitlab");
    expect(none).toMatchObject({ code: 0, stderr: "" });
    expect(none.stdout).toContain("has no factory/factory.yaml");

    const branch = await check("acme/shop", "--forge", "gitlab", "--branch", "nope");
    expect(branch).toMatchObject({ code: 1, stderr: "acme/shop has no branch called nope.\n" });

    const missing = await check("acme/missing", "--forge", "gitlab");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Couldn't read acme/missing");
  });

  test("explains a wrong --repo or --forge", async () => {
    for (const repoName of ["shop", "/shop", "acme/", "https://example.com/acme/shop"]) {
      expect(await check(repoName)).toMatchObject({
        code: 1,
        stderr: "--repo needs a repo as owner/name.\n",
      });
    }
    expect((await check("acme/shop", "--forge", "constructor")).stderr).toContain(
      "--forge must be one of: github, gitlab, azure-devops.",
    );
  });
});
