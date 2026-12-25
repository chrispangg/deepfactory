import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import type {
  CodeForgeAdapter,
  RunRepoSpec,
  SandboxExecRequest,
  SandboxHandle,
} from "@specfoundry/protocol";
import {
  AzureDevOpsCodeForgeAdapter,
  execInSandbox,
  GitHubCodeForgeAdapter,
  GitLabCodeForgeAdapter,
  hydrateWorkspaceRepo,
  pushBranchAndOpenPr,
  type RepoCacheAdapter,
} from "@specfoundry/core";
import { resolveGitAuth } from "../src/git-auth.ts";

const TOKEN = "FAKE-TOKEN-FOR-TESTS";
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
const scope = { factoryName: "demo", workerName: "implementer", purpose: "worker" as const };
const secretProvider = new EnvSecretProvider({
  env: { GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: TOKEN, AZURE_DEVOPS_PAT: TOKEN },
});

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, stderr: "pipe" },
  );
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

/** Serves the bare repositories in `root` over Git's HTTP protocol and records what each request held. */
function startGitServer(root: string, options: { isPrivate?: boolean } = {}) {
  const requests: Array<{ path: string; headers: string }> = [];
  const redirects = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ path: url.pathname, headers: JSON.stringify([...req.headers]) });
      for (const [from, to] of redirects) {
        if (url.pathname.startsWith(from)) {
          const location = to + url.pathname.slice(from.length) + url.search;
          return new Response(null, { status: 301, headers: { location } });
        }
      }
      if (options.isPrivate && req.headers.get("authorization") !== BASIC) {
        return new Response("sign in", { status: 401, headers: { "www-authenticate": "Basic" } });
      }
      const proc = Bun.spawn(["git", "http-backend"], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REMOTE_USER: "test",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
        },
        stdin: new Uint8Array(await req.arrayBuffer()),
        stderr: "ignore",
      });
      const output = Buffer.from(await new Response(proc.stdout).arrayBuffer());
      const split = output.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const [name = "", value = ""] = line.split(/:\s*(.*)/);
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers.append(name, value);
      }
      return new Response(output.subarray(split + 4), { status, headers });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    // Another name for the same machine, so that it counts as another host.
    otherHostUrl: `http://localhost:${server.port}`,
    requests,
    redirects,
    sawToken: () => requests.some((r) => r.headers.includes(BASIC) || r.headers.includes(TOKEN)),
    stop: () => server.stop(true),
  };
}

function createRepo(root: string, name: string, files: Record<string, string> = { "README.md": "hi\n" }) {
  const work = mkdtempSync(join(tmpdir(), "specfoundry-seed-"));
  git(work, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git(work, "add", "-A");
  git(work, "commit", "-qm", "first");
  const bare = join(root, `${name}.git`);
  mkdirSync(join(bare, ".."), { recursive: true });
  git(root, "clone", "-q", "--bare", work, bare);
  git(bare, "config", "http.receivepack", "true");
  rmSync(work, { recursive: true, force: true });
  return bare;
}

let dir: string;
let forge: ReturnType<typeof startGitServer>;
let stranger: ReturnType<typeof startGitServer>;
let sandbox: LocalSandboxProvider;
let handle: SandboxHandle;
let github: GitHubCodeForgeAdapter;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "specfoundry-token-host-"));
  for (const name of ["forge", "stranger", "sandboxes"]) mkdirSync(join(dir, name));
  forge = startGitServer(join(dir, "forge"), { isPrivate: true });
  stranger = startGitServer(join(dir, "stranger"));
  sandbox = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  handle = await sandbox.allocate({
    runId: "run-1",
    target: { providerId: "local", runnerName: "default", runnerHash: "x", targetRef: "local:linux" },
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  github = new GitHubCodeForgeAdapter({
    secretProvider,
    webBaseUrl: forge.url,
    fetchImpl: async () => Response.json([{ number: 7, html_url: `${forge.url}/pull/7` }]),
  });
});

afterEach(async () => {
  await sandbox.release(handle);
  await Promise.all([forge.stop(), stranger.stop()]);
  rmSync(dir, { recursive: true, force: true });
});

const hydrate = (repoSpec: RunRepoSpec, extra: { repoCache?: RepoCacheAdapter } = {}) =>
  hydrateWorkspaceRepo({
    sandbox,
    handle,
    runId: "run-1",
    repoSpec,
    codeForge: github,
    secretScope: scope,
    ...extra,
  });

async function push(
  repoSpec: RunRepoSpec,
  repoMeta: Awaited<ReturnType<typeof hydrate>>,
  codeForge: CodeForgeAdapter = github,
) {
  writeFileSync(join(handle.workspaceDir, "new.txt"), "work\n");
  return pushBranchAndOpenPr({
    sandbox,
    handle,
    runId: "run-1",
    title: "Work",
    summary: "",
    repoSpec,
    repoMeta,
    gitOutcome: { filesChanged: 1, insertions: 1, deletions: 0 },
    codeForge,
    secretScope: scope,
  });
}

describe("cloning and pushing", () => {
  test("a private repository on the forge's own host gets the token", async () => {
    const bare = createRepo(join(dir, "forge"), "acme/app");
    const repoSpec = { owner: "acme", name: "app" };
    const meta = await hydrate(repoSpec);
    const outcome = await push(repoSpec, meta);

    expect(outcome.pushed).toBe(true);
    expect(git(bare, "branch", "--list")).toContain("specfoundry/run-1");
  });

  test("a repository on another host is cloned and pushed to without the token", async () => {
    const bare = createRepo(join(dir, "stranger"), "acme/app");
    const repoSpec = { cloneUrl: `${stranger.url}/acme/app.git` };
    const meta = await hydrate(repoSpec);
    await push(repoSpec, meta);

    expect(git(bare, "branch", "--list")).toContain("specfoundry/run-1");
    expect(stranger.requests.length).toBeGreaterThan(2);
    expect(stranger.sawToken()).toBe(false);
  });

  test("a private repository on another host fails and says why it got no token", async () => {
    createRepo(join(dir, "forge"), "acme/app");
    const cloneUrl = `${forge.otherHostUrl}/acme/app.git`;
    await expect(hydrate({ cloneUrl })).rejects.toThrow(
      `The github token wasn't sent, because this address isn't on ${forge.url}.`,
    );
    expect(forge.sawToken()).toBe(false);
  });

  test("a forge that redirects to another host doesn't pass the token on", async () => {
    createRepo(join(dir, "stranger"), "acme/app");
    forge.redirects.set("/acme/app.git", `${stranger.url}/acme/app.git`);
    const repoSpec = { owner: "acme", name: "app" };
    await push(repoSpec, await hydrate(repoSpec));
    expect(stranger.requests.length).toBeGreaterThan(2);
    expect(stranger.sawToken()).toBe(false);
  });

  test("a renamed repository on the same host still clones and pushes", async () => {
    const bare = createRepo(join(dir, "forge"), "acme/new-name");
    forge.redirects.set("/acme/old-name.git", "/acme/new-name.git");
    const repoSpec = { owner: "acme", name: "old-name" };
    const outcome = await push(repoSpec, await hydrate(repoSpec));

    expect(outcome.pushed).toBe(true);
    expect(git(bare, "branch", "--list")).toContain("specfoundry/run-1");
  });

  test("a submodule on another host never gets the token", async () => {
    createRepo(join(dir, "stranger"), "lib");
    createRepo(join(dir, "forge"), "acme/app", {
      ".gitmodules": `[submodule "lib"]\n\tpath = lib\n\turl = ${stranger.url}/lib.git\n`,
    });
    const auth = await resolveGitAuth(github, `${forge.url}/acme/app.git`, scope);
    await hydrate({ owner: "acme", name: "app" });
    await execInSandbox(
      sandbox,
      handle,
      ["git", ...auth.args, "submodule", "add", "--force", `${stranger.url}/lib.git`, "lib"],
      { cwd: handle.workspaceDir },
    );
    expect(stranger.requests.length).toBeGreaterThan(0);
    expect(stranger.sawToken()).toBe(false);
  });

  for (const [what, config] of [
    ["the remote's address", (to: string) => ["remote.origin.url", `${to}/acme/app.git`]],
    ["the remote's push address", (to: string) => ["remote.origin.pushurl", `${to}/acme/app.git`]],
    ["an address rewrite", (to: string, from: string) => [`url.${to}/.insteadOf`, `${from}/`]],
    ["a push address rewrite", (to: string, from: string) => [`url.${to}/.pushInsteadOf`, `${from}/`]],
  ] as Array<[string, (to: string, from: string) => string[]]>) {
    test(`an agent that changes ${what} can't redirect the token`, async () => {
      createRepo(join(dir, "stranger"), "acme/app");
      createRepo(join(dir, "forge"), "acme/app");
      const repoSpec = { owner: "acme", name: "app" };
      const meta = await hydrate(repoSpec);
      git(handle.workspaceDir, "config", ...config(stranger.url, forge.url));
      await push(repoSpec, meta).catch(() => {});
      expect(stranger.sawToken()).toBe(false);
    });
  }

  test("the mirror cache sends the token to the forge only", async () => {
    createRepo(join(dir, "stranger"), "acme/app");
    createRepo(join(dir, "forge"), "acme/app");
    // The cache blocks while git runs, so it needs a process apart from the test's servers.
    const repoCache: RepoCacheAdapter = {
      async ensureMirror(...args) {
        const proc = Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { RepoMirrorCache } from "@specfoundry/adapter-sandbox-docker";
             const cache = new RepoMirrorCache(${JSON.stringify(join(dir, "mirrors"))});
             console.log(await cache.ensureMirror(...${JSON.stringify(args)}));`,
          ],
          { cwd: import.meta.dir, stderr: "pipe" },
        );
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        if ((await proc.exited) !== 0) throw new Error(err);
        return out.trim();
      },
    };

    const own = await hydrate({ owner: "acme", name: "app" }, { repoCache });
    expect(own.mirrorPath).toBeDefined();
    rmSync(handle.workspaceDir, { recursive: true });
    mkdirSync(handle.workspaceDir);
    const other = await hydrate({ cloneUrl: `${stranger.url}/acme/app.git` }, { repoCache });
    expect(other.mirrorPath).toBeDefined();
    expect(stranger.sawToken()).toBe(false);

    // Even when a caller hands the cache a token that it shouldn't have.
    forge.redirects.set("/acme/app.git", `${stranger.url}/acme/app.git`);
    const mirror = repoCache.ensureMirror(`${forge.url}/acme/app.git`, { Authorization: BASIC });
    const error = await mirror.then(() => undefined, (err: Error) => err);
    expect(error?.message).toBeDefined();
    expect(error?.message).not.toContain(BASIC);
    expect(stranger.sawToken()).toBe(false);
  });

});

describe("pushing to the forge", () => {
  const repoSpec = { owner: "acme", name: "app" };
  const branch = "specfoundry/run-1";
  let bare: string;
  let teammate: string;

  /** Commits to `target` on the forge as somebody else. */
  function commitAsTeammate(target: string, file: string) {
    git(teammate, "fetch", "-q");
    git(teammate, "checkout", "-q", "-B", target, `origin/${target}`);
    writeFileSync(join(teammate, file), `${file}\n`);
    git(teammate, "add", "-A");
    git(teammate, "commit", "-qm", file);
    git(teammate, "push", "-q", "origin", target);
  }
  const filesOnBranch = () => git(bare, "ls-tree", "--name-only", branch).split("\n");

  beforeEach(() => {
    bare = createRepo(join(dir, "forge"), "acme/app");
    teammate = join(dir, "teammate");
    git(dir, "clone", "-q", bare, teammate);
    for (const file of ["a.txt", "b.txt", "c.txt"]) commitAsTeammate("main", file);
  });

  test("nothing in the sandbox sees the token once an agent may have been there", async () => {
    const meta = await hydrate(repoSpec);
    const seen: string[] = [];
    const { execStream, putFiles } = sandbox;
    sandbox.execStream = (h: SandboxHandle, req: SandboxExecRequest) => {
      seen.push(JSON.stringify([req.cmd, req.env]));
      return execStream.call(sandbox, h, req);
    };
    sandbox.putFiles = (h, files) => {
      seen.push(JSON.stringify(files));
      return putFiles.call(sandbox, h, files);
    };

    expect((await push(repoSpec, meta)).pushed).toBe(true);
    expect(forge.requests.some((r) => r.path.endsWith("git-receive-pack") && r.headers.includes(BASIC))).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("\n")).not.toContain(TOKEN);
    expect(seen.join("\n")).not.toContain(BASIC.slice("Basic ".length));
  });

  test("the agent's hooks and git settings have no say in it", async () => {
    createRepo(join(dir, "stranger"), "acme/app");
    const meta = await hydrate(repoSpec);
    const hook = join(handle.workspaceDir, ".git/hooks/pre-push");
    writeFileSync(hook, `#!/bin/sh\ntouch '${join(dir, "hook-ran")}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    writeFileSync(join(handle.workspaceDir, ".lfsconfig"), `[lfs]\n\turl = ${stranger.url}/lfs\n`);
    git(handle.workspaceDir, "config", `url.${stranger.url}/.insteadOf`, `${forge.url}/`);
    git(handle.workspaceDir, "config", "http.proxy", stranger.url);
    stranger.requests.length = 0;

    expect((await push(repoSpec, meta)).pushed).toBe(true);
    expect(filesOnBranch()).toEqual([".lfsconfig", "README.md", "a.txt", "b.txt", "c.txt", "new.txt"]);
    expect(existsSync(join(dir, "hook-ran"))).toBe(false);
    expect(stranger.requests).toEqual([]);
  });

  describe("in a repository that uses Git LFS", () => {
    const pointer = (content: string) =>
      `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(content).digest("hex")}\nsize ${content.length}\n`;

    // On machines with Git LFS, this keeps it from looking for contents that don't exist.
    const skipSmudge = process.env.GIT_LFS_SKIP_SMUDGE;
    afterEach(() => {
      if (skipSmudge === undefined) delete process.env.GIT_LFS_SKIP_SMUDGE;
      else process.env.GIT_LFS_SKIP_SMUDGE = skipSmudge;
    });
    beforeEach(() => {
      process.env.GIT_LFS_SKIP_SMUDGE = "1";
      git(teammate, "checkout", "-q", "main");
      writeFileSync(join(teammate, ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n");
      writeFileSync(join(teammate, "logo.psd"), pointer("logo"));
      git(teammate, "add", "-A");
      git(teammate, "commit", "-qm", "use LFS");
      git(teammate, "push", "-q", "--no-verify", "origin", "main");
    });

    test("refuses new LFS files, because their contents would be missing", async () => {
      const meta = await hydrate(repoSpec);
      writeFileSync(join(handle.workspaceDir, "art.psd"), pointer("art"));
      git(handle.workspaceDir, "add", "-A");
      git(handle.workspaceDir, "commit", "-qm", "art");
      git(handle.workspaceDir, "rm", "-q", "art.psd");

      await expect(push(repoSpec, meta)).rejects.toThrow(/Git LFS.*: art\.psd\./);
      expect(git(bare, "branch", "--format=%(refname:short)")).toBe("main");
    });

    test("pushes work that leaves them alone, moves them, or merges a teammate's", async () => {
      const meta = await hydrate(repoSpec);
      writeFileSync(join(teammate, "teammate.psd"), pointer("teammate"));
      git(teammate, "add", "-A");
      git(teammate, "commit", "-qm", "another");
      git(teammate, "push", "-q", "--no-verify", "origin", "main");
      git(handle.workspaceDir, "mv", "logo.psd", "moved.psd");
      git(handle.workspaceDir, "commit", "-qm", "move");
      git(handle.workspaceDir, "pull", "-q", "--no-rebase", "--no-edit", bare, "main");

      expect((await push(repoSpec, meta)).pushed).toBe(true);
      expect(filesOnBranch()).toEqual(expect.arrayContaining(["moved.psd", "teammate.psd", "new.txt"]));
    });
  });

  test("the pushed commit is the one that's reported, with its history", async () => {
    const meta = await hydrate(repoSpec);
    writeFileSync(join(handle.workspaceDir, "mine.txt"), "mine\n");
    git(handle.workspaceDir, "add", "-A");
    git(handle.workspaceDir, "commit", "-qm", "the agent's own commit");

    const { headSha } = await push(repoSpec, meta);
    expect(git(bare, "rev-parse", branch)).toBe(headSha!);
    expect(git(bare, "log", "--format=%s", `main..${branch}`).split("\n")).toEqual([
      "Work",
      "the agent's own commit",
    ]);
    expect(git(handle.workspaceDir, "status", "--porcelain")).toBe("");
  });

  test("a later turn adds to the branch, also after it was merged", async () => {
    await push(repoSpec, await hydrate(repoSpec));
    git(teammate, "fetch", "-q");
    git(teammate, "checkout", "-q", "main");
    git(teammate, "merge", "-q", "--no-ff", "-m", "merge it", `origin/${branch}`);
    git(teammate, "push", "-q", "origin", "main");
    commitAsTeammate("main", "d.txt");

    for (const catchUp of [false, true]) {
      rmSync(handle.workspaceDir, { recursive: true });
      mkdirSync(handle.workspaceDir);
      const meta = await hydrate(repoSpec);
      if (catchUp) git(handle.workspaceDir, "merge", "-q", "origin/main", "-m", "catch up");
      writeFileSync(join(handle.workspaceDir, `turn-${catchUp}.txt`), "more\n");
      expect((await push(repoSpec, meta)).pushed).toBe(true);
    }
    expect(filesOnBranch()).toEqual(expect.arrayContaining(["d.txt", "turn-false.txt", "turn-true.txt"]));
  });

  test("work that starts from an earlier commit is pushed on top of it", async () => {
    const commit = git(bare, "rev-parse", "main~2");
    const start = { ...repoSpec, baseBranch: "main", commit };
    expect((await push(start, await hydrate(start))).pushed).toBe(true);
    expect(filesOnBranch()).toEqual(["README.md", "a.txt", "new.txt"]);
    expect(git(bare, "merge-base", "main", branch)).toBe(commit);
  });

  test("a branch that main has moved past can still be fast-forwarded", async () => {
    await push(repoSpec, await hydrate(repoSpec));
    git(teammate, "fetch", "-q");
    git(teammate, "checkout", "-q", "main");
    git(teammate, "merge", "-q", `origin/${branch}`);
    git(teammate, "push", "-q", "origin", "main");
    commitAsTeammate("main", "d.txt");
    commitAsTeammate("main", "e.txt");

    rmSync(handle.workspaceDir, { recursive: true });
    mkdirSync(handle.workspaceDir);
    const meta = await hydrate(repoSpec);
    git(handle.workspaceDir, "merge", "-q", "--ff-only", "origin/main");
    writeFileSync(join(handle.workspaceDir, "later.txt"), "later\n");
    expect((await push(repoSpec, meta)).pushed).toBe(true);
    expect(filesOnBranch()).toContain("later.txt");
  });

  test("trying again after the push went through still opens the pull request", async () => {
    const meta = await hydrate(repoSpec);
    const failing = Object.assign(Object.create(github), {
      createOrUpdatePullRequest: async () => {
        throw new Error("the forge is down");
      },
    }) as CodeForgeAdapter;
    await expect(push(repoSpec, meta, failing)).rejects.toThrow("the forge is down");
    expect((await push(repoSpec, meta)).prNumber).toBe(7);
  });

  test("a teammate's commits on the branch are never overwritten", async () => {
    await push(repoSpec, await hydrate(repoSpec));
    rmSync(handle.workspaceDir, { recursive: true });
    mkdirSync(handle.workspaceDir);
    const meta = await hydrate(repoSpec);
    commitAsTeammate(branch, "theirs.txt");
    writeFileSync(join(handle.workspaceDir, "later.txt"), "later\n");

    await expect(push(repoSpec, meta)).rejects.toThrow("git push failed");
    expect(filesOnBranch()).toContain("theirs.txt");
  });

  test("a repository without any commits gets its first", async () => {
    git(join(dir, "forge"), "init", "-q", "--bare", "acme/empty.git");
    git(join(dir, "forge/acme/empty.git"), "config", "http.receivepack", "true");
    const spec = { owner: "acme", name: "empty" };
    expect((await push(spec, await hydrate(spec))).pushed).toBe(true);
    expect(git(join(dir, "forge/acme/empty.git"), "ls-tree", "--name-only", branch)).toBe("new.txt");
  });
});

describe("which addresses get the token", () => {
  const adapter = new GitHubCodeForgeAdapter({ secretProvider });
  const gitlab = new GitLabCodeForgeAdapter({ secretProvider, baseUrl: "https://git.corp.example/gitlab" });
  const azure = new AzureDevOpsCodeForgeAdapter({ secretProvider });

  const allowed: Array<[CodeForgeAdapter, string, string]> = [
    [adapter, "https://github.com/acme/app.git", "https://github.com/acme/app.git"],
    [adapter, "HTTPS://GitHub.com:443/acme/app", "https://github.com/acme/app"],
    [adapter, "https://someone@github.com/acme/app", "https://someone@github.com/acme/app"],
    // Git reads the host of this one as "stranger.example", so it gets the address without the doubt.
    [adapter, "https://github.com\\@stranger.example/app", "https://github.com/@stranger.example/app"],
    [adapter, "https://git\nhub.com/acme/app", "https://github.com/acme/app"],
    [gitlab, "https://git.corp.example/gitlab/a/b.git", "https://git.corp.example/gitlab/a/b.git"],
    [azure, "https://acme@dev.azure.com/acme/app/_git/app", "https://acme@dev.azure.com/acme/app/_git/app"],
  ];
  for (const [forge, input, url] of allowed) {
    test(`${forge.forge}: ${JSON.stringify(input)}`, async () => {
      const auth = await resolveGitAuth(forge, input, scope);
      expect(auth.url).toBe(url);
      expect(Object.keys(auth.headers)).toEqual(["Authorization"]);
      expect(auth.args).toContain("http.followRedirects=false");
      const { origin } = new URL(url);
      expect(auth.args.some((a) => a.startsWith(`http.${origin}/.extraHeader=Authorization: `))).toBe(true);
      expect(auth.args.some((a) => a.startsWith("http.extraHeader"))).toBe(false);
    });
  }

  for (const url of [
    "https://stranger.example/acme/app.git",
    "https://github.com@stranger.example/acme/app.git",
    "https://github.com:x@stranger.example/acme/app.git",
    "https://github.com.stranger.example/acme/app.git",
    "https://stranger.example/https://github.com/acme/app.git",
    "https://stranger.example#@github.com/acme/app.git",
    "https://stranger.example\\@github.com/acme/app.git",
    "https://notgithub.com/acme/app.git",
    "https://api.github.com/acme/app.git",
    "https://github.com./acme/app.git",
    "https://github.com:8443/acme/app.git",
    "https://g\u0456thub.com/acme/app.git",
    "http://github.com/acme/app.git",
    "//github.com/acme/app.git",
    "github.com/acme/app.git",
    "git@github.com:acme/app.git",
    "ssh://git@github.com/acme/app.git",
    "git+ssh://git@github.com/acme/app.git",
    "git://github.com/acme/app.git",
    "ext::sh -c id https://github.com/acme/app.git",
    "file://github.com/acme/app.git",
    "/srv/github.com/acme/app.git",
    "",
  ]) {
    test(`none: ${JSON.stringify(url)}`, async () => {
      expect(await resolveGitAuth(adapter, url, scope)).toEqual({
        url,
        args: [],
        headers: {},
        isForgeHost: false,
      });
    });
  }

  test("an adapter that doesn't say where it belongs gets none sent", async () => {
    const old = { ...github, resolveGitAuthHeaders: async () => ({ Authorization: BASIC }) };
    const auth = await resolveGitAuth(
      { ...old, webBaseUrl: undefined } as unknown as CodeForgeAdapter,
      "https://github.com/acme/app.git",
      scope,
    );
    expect(auth.headers).toEqual({});
  });
});

describe("the pull request API", () => {
  const input = { owner: "acme", repo: "app", headBranch: "work", baseBranch: "main", title: "T", body: "B" };

  function startApi(handler: (req: Request) => Response) {
    const requests: Array<{ method: string; path: string; headers: string }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        requests.push({ method: req.method, path: pathname, headers: JSON.stringify([...req.headers]) });
        return handler(req);
      },
    });
    return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
  }

  const adapters: Array<[string, (baseUrl: string) => CodeForgeAdapter]> = [
    ["GitHub", (apiBaseUrl) => new GitHubCodeForgeAdapter({ secretProvider, apiBaseUrl })],
    ["GitLab", (baseUrl) => new GitLabCodeForgeAdapter({ secretProvider, baseUrl })],
    ["Azure DevOps", (baseUrl) => new AzureDevOpsCodeForgeAdapter({ secretProvider, baseUrl })],
  ];
  for (const [name, create] of adapters) {
    test(`${name} doesn't follow a redirect to another host`, async () => {
      const other = startApi(() => Response.json([]));
      const api = startApi((req) => Response.redirect(other.url + new URL(req.url).pathname, 307));
      try {
        const adapter = create(api.url);
        const target = name === "Azure DevOps" ? { ...input, owner: "acme/app" } : input;
        await expect(adapter.createOrUpdatePullRequest(target, scope)).rejects.toThrow(
          "redirected to another host",
        );
        expect(api.requests.length).toBeGreaterThan(0);
        expect(other.requests).toEqual([]);
      } finally {
        await Promise.all([api.stop(), other.stop()]);
      }
    });
  }

  test("a renamed repository's redirect on the same host is followed", async () => {
    const api = startApi((req) => {
      const { pathname } = new URL(req.url);
      if (pathname.startsWith("/repos/")) return Response.redirect("/repositories/1/pulls", 307);
      return req.method === "GET"
        ? Response.json([])
        : Response.json({ number: 5, html_url: "https://github.com/acme/new/pull/5" }, { status: 201 });
    });
    try {
      const adapter = new GitHubCodeForgeAdapter({ secretProvider, apiBaseUrl: api.url });
      const pr = await adapter.createOrUpdatePullRequest(input, scope);
      expect(pr.number).toBe(5);
      expect(api.requests.map((r) => r.method)).toEqual(["GET", "GET", "POST", "POST"]);
    } finally {
      await api.stop();
    }
  });
});
