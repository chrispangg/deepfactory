import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  CodeForgeAdapter,
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  NormalizedEvent,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  captureWorkspaceSnapshot,
  CloudAgentRunEngine,
  execInSandbox,
  hydrateWorkspaceRepo,
  MAX_COMMIT_BUNDLE_BYTES,
  restoreWorkspaceSnapshot,
  SecretRedactor,
  type WorkspaceSnapshotBundle,
} from "../src/index.ts";
import { serveGit } from "../../../test/git-http.ts";

const SCOPE = { factoryName: "demo", workerName: "implementer", purpose: "worker" as const };
const TARGET = { providerId: "local", runnerName: "default", runnerHash: "x", targetRef: "local:linux" };
const ROOT_FACTORY = resolve(import.meta.dir, "../../../factory");

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function createRepo(root: string): { remote: string; seed: string; baseSha: string } {
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed, { recursive: true });
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(seed, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(seed, "README.md"), "one\ntwo\nthree\n");
  writeFileSync(join(seed, ".gitignore"), ".env\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Initial commit");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "--quiet", "-u", "origin", "main");
  return { remote, seed, baseSha: git(seed, "rev-parse", "HEAD") };
}

interface Workspace {
  sandbox: LocalSandboxProvider;
  handle: SandboxHandle;
  repoMeta: Awaited<ReturnType<typeof hydrateWorkspaceRepo>>;
}

async function openWorkspace(
  sandbox: LocalSandboxProvider,
  cloneUrl: string,
  runId: string,
  workingBranch = "deepfactory/stage",
): Promise<Workspace> {
  const handle = await sandbox.allocate({ runId, target: TARGET, env: {} });
  cleanups.push(() => sandbox.release(handle));
  const repoMeta = await hydrateWorkspaceRepo({
    sandbox,
    handle,
    runId,
    repoSpec: { cloneUrl, baseBranch: "main", workingBranch },
    secretScope: SCOPE,
  });
  return { sandbox, handle, repoMeta };
}

async function run(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  cmd: string[],
  env?: Record<string, string>,
): Promise<string> {
  const res = await execInSandbox(sandbox, handle, cmd, {
    cwd: handle.workspaceDir,
    ...(env ? { env } : {}),
  });
  if (res.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout.trim();
}

async function commitAll(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  message: string,
  author = { name: "Implementer", email: "implementer@example.com" },
): Promise<string> {
  await run(sandbox, handle, ["git", "add", "-A"]);
  await run(
    sandbox,
    handle,
    [
      "git",
      "-c",
      `user.name=${author.name}`,
      "-c",
      `user.email=${author.email}`,
      "commit",
      "-s",
      "-m",
      message,
    ],
  );
  return run(sandbox, handle, ["git", "rev-parse", "HEAD"]);
}

async function writeFile(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  path: string,
  content: string | Uint8Array,
) {
  await sandbox.putFiles(handle, { [path]: content });
}

describe("WorkspaceSnapshotBundle v3 commit handoff", () => {
  test("commits, DCO, branch and clean status survive restore into a fresh sandbox; v2 still restores", async () => {
    const root = tempDir("deepfactory-v3-text-");
    const { remote, baseSha } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });

    const first = await openWorkspace(sandbox, remote, "run-stage1");
    await writeFile(sandbox, first.handle, "feature.txt", "hello from implement\n");
    const headSha = await commitAll(sandbox, first.handle, "feat: add feature");
    const committedDiff = await run(sandbox, first.handle, ["git", "diff", `${baseSha}..HEAD`]);
    const captured = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-1",
      messageId: "msg-1",
      harnessType: "stage",
      sessionStatePaths: [],
      repoMeta: first.repoMeta,
    });

    expect(captured.bundle.version).toBe(3);
    expect(captured.bundle.git?.commitBundleKey).toBe("snapshots/run-1/msg-1.bundle");
    expect(captured.bundle.git?.commitBundleBytes).toBeGreaterThan(0);
    expect(captured.bundle.git?.worktreePatch).toBeString();
    const rawBundle = await artifacts.get(captured.bundle.git!.commitBundleKey!);
    expect(rawBundle).toBeInstanceOf(Uint8Array);
    expect(rawBundle!.byteLength).toBe(captured.bundle.git!.commitBundleBytes!);
    expect(new TextDecoder().decode(rawBundle!.subarray(0, 20))).toContain("# v2 git bundle");
    const snapshotRaw = await artifacts.get(captured.snapshotKey);
    expect(JSON.parse(new TextDecoder().decode(snapshotRaw!)).version).toBe(3);

    const second = await openWorkspace(sandbox, remote, "run-stage2");
    const restored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: second.handle,
      snapshotKey: captured.snapshotKey,
    });
    expect(restored).toMatchObject({ commitRestore: "bundle", warnings: [], missingFiles: [], hasSession: false });
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD"])).toBe(headSha);
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "--abbrev-ref", "HEAD"])).toBe(
      "deepfactory/stage",
    );
    expect(await run(sandbox, second.handle, ["git", "status", "--porcelain"])).toBe("");
    const log = await run(sandbox, second.handle, ["git", "log", "-1", "--format=%s%n%b"]);
    expect(log).toContain("feat: add feature");
    expect(log).toContain("Signed-off-by: Implementer <implementer@example.com>");
    expect(await run(sandbox, second.handle, ["git", "rev-list", "--count", "origin/main..HEAD"])).toBe("1");
    expect(await run(sandbox, second.handle, ["git", "diff", `${baseSha}..HEAD`])).toBe(committedDiff);
    expect(await run(sandbox, second.handle, ["git", "show", "HEAD:feature.txt"])).toBe(
      "hello from implement",
    );

    // A v2 snapshot with the same worktree patch still restores the files, flattened as before.
    const v2 = { ...captured.bundle, version: 2 as const, git: { ...captured.bundle.git! } };
    delete v2.git.commitBundleKey;
    delete v2.git.commitBundleBytes;
    delete v2.git.worktreePatch;
    const legacyKey = "snapshots/run-1/legacy-v2.json";
    await artifacts.put(legacyKey, new TextEncoder().encode(JSON.stringify(v2)));
    const third = await openWorkspace(sandbox, remote, "run-stage3");
    const legacyRestored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: third.handle,
      snapshotKey: legacyKey,
    });
    expect(legacyRestored).toMatchObject({ commitRestore: "none", warnings: [] });
    expect(await run(sandbox, third.handle, ["git", "rev-parse", "HEAD"])).toBe(baseSha);
    expect(await run(sandbox, third.handle, ["git", "rev-list", "--count", "origin/main..HEAD"])).toBe("0");
    expect(await run(sandbox, third.handle, ["git", "show", "HEAD:feature.txt"]).catch(() => "")).toBe("");
    expect(await run(sandbox, third.handle, ["git", "status", "--porcelain"])).toContain("?? feature.txt");
    expect(readFileSync(join(third.handle.workspaceDir, "feature.txt"), "utf8")).toBe(
      "hello from implement\n",
    );
  }, 60_000);

  test("committed PNG and random binary blobs keep identical object SHAs", async () => {
    const root = tempDir("deepfactory-v3-binary-");
    const { remote } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });
    const png = new Uint8Array(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        randomBytes(70_000),
      ]),
    );
    const bin = new Uint8Array(randomBytes(70_000));

    const first = await openWorkspace(sandbox, remote, "run-bin1");
    await writeFile(sandbox, first.handle, "assets/logo.png", png);
    await writeFile(sandbox, first.handle, "data/random.bin", bin);
    const headSha = await commitAll(sandbox, first.handle, "feat: add binary assets");
    const beforePng = await run(sandbox, first.handle, ["git", "rev-parse", "HEAD:assets/logo.png"]);
    const beforeBin = await run(sandbox, first.handle, ["git", "rev-parse", "HEAD:data/random.bin"]);

    const captured = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-bin",
      messageId: "msg-bin",
      harnessType: "stage",
      sessionStatePaths: [],
      repoMeta: first.repoMeta,
    });

    const second = await openWorkspace(sandbox, remote, "run-bin2");
    const restored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: second.handle,
      snapshotKey: captured.snapshotKey,
    });
    expect(restored.commitRestore).toBe("bundle");
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD"])).toBe(headSha);
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD:assets/logo.png"])).toBe(beforePng);
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD:data/random.bin"])).toBe(beforeBin);
    const stat = await run(sandbox, second.handle, ["git", "show", "--stat", "--oneline", "HEAD"]);
    expect(stat).toContain("assets/logo.png");
    expect(stat).toContain("data/random.bin");
    expect(await run(sandbox, second.handle, ["git", "cat-file", "-s", "HEAD:assets/logo.png"])).toBe(
      String(png.byteLength),
    );
    expect(await run(sandbox, second.handle, ["git", "cat-file", "-s", "HEAD:data/random.bin"])).toBe(
      String(bin.byteLength),
    );
    const restoredPng = (await sandbox.getFiles(second.handle, ["assets/logo.png"]))["assets/logo.png"]!;
    const restoredBin = (await sandbox.getFiles(second.handle, ["data/random.bin"]))["data/random.bin"]!;
    expect(Buffer.from(restoredPng).equals(Buffer.from(png))).toBe(true);
    expect(Buffer.from(restoredBin).equals(Buffer.from(bin))).toBe(true);
  }, 60_000);

  test("keeps a commit plus tracked edits and untracked binary files", async () => {
    const root = tempDir("deepfactory-v3-mix-");
    const { remote } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });
    const untrackedBinary = new Uint8Array(randomBytes(68_000));

    const first = await openWorkspace(sandbox, remote, "run-mix1");
    await writeFile(sandbox, first.handle, "committed.txt", "committed A\n");
    const commitA = await commitAll(sandbox, first.handle, "feat: commit A");
    await writeFile(sandbox, first.handle, "README.md", "one\ntwo\nEDITED\n");
    await writeFile(sandbox, first.handle, "untracked.txt", "not committed\n");
    await writeFile(sandbox, first.handle, "untracked.bin", untrackedBinary);
    const captured = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-mix",
      messageId: "msg-mix",
      harnessType: "stage",
      sessionStatePaths: [],
      repoMeta: first.repoMeta,
    });

    const second = await openWorkspace(sandbox, remote, "run-mix2");
    const restored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: second.handle,
      snapshotKey: captured.snapshotKey,
    });
    expect(restored.commitRestore).toBe("bundle");
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD"])).toBe(commitA);
    expect(await run(sandbox, second.handle, ["git", "rev-list", "--count", "origin/main..HEAD"])).toBe("1");
    expect(await run(sandbox, second.handle, ["git", "log", "-1", "--format=%s%n%b"])).toContain(
      "feat: commit A",
    );
    const status = await run(sandbox, second.handle, ["git", "status", "--porcelain"]);
    expect(status).toContain("M README.md");
    expect(status).toContain("?? untracked.txt");
    expect(status).toContain("?? untracked.bin");
    expect(await run(sandbox, second.handle, ["git", "diff", "--cached", "--name-only"])).toBe("");
    expect(await run(sandbox, second.handle, ["git", "diff", "HEAD", "--", "README.md"])).toContain(
      "+EDITED",
    );
    expect(await run(sandbox, second.handle, ["git", "show", "HEAD:committed.txt"])).toBe("committed A");
    expect(readFileSync(join(second.handle.workspaceDir, "untracked.txt"), "utf8")).toBe("not committed\n");
    const restoredBinary = (await sandbox.getFiles(second.handle, ["untracked.bin"]))["untracked.bin"]!;
    expect(Buffer.from(restoredBinary).equals(Buffer.from(untrackedBinary))).toBe(true);
  }, 60_000);

  test("refuses an over-limit commit bundle before reading its bytes", async () => {
    const root = tempDir("deepfactory-v3-cap-");
    const { remote } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    class SpySandbox extends LocalSandboxProvider {
      readonly fetched: string[] = [];
      override async getFiles(handle: SandboxHandle, paths: string[]) {
        this.fetched.push(...paths);
        return super.getFiles(handle, paths);
      }
    }
    const sandbox = new SpySandbox({ baseTempDir: join(root, "sandboxes") });
    const first = await openWorkspace(sandbox, remote, "run-cap");
    await writeFile(sandbox, first.handle, "large.bin", new Uint8Array(randomBytes(8_000)));
    await commitAll(sandbox, first.handle, "feat: add large binary");

    expect(MAX_COMMIT_BUNDLE_BYTES).toBe(25 * 1024 * 1024);
    await expect(
      captureWorkspaceSnapshot({
        artifacts,
        sandbox,
        handle: first.handle,
        runId: "run-cap",
        messageId: "too-big",
        harnessType: "stage",
        sessionStatePaths: [],
        repoMeta: first.repoMeta,
        maxCommitBundleBytes: 1024,
      }),
    ).rejects.toThrow(/COMMIT_BUNDLE_TOO_LARGE.*1024.*next stage/);
    expect(sandbox.fetched.filter((path) => path.includes(".bundle"))).toEqual([]);
    expect(await artifacts.exists("snapshots/run-cap/too-big.json")).toBe(false);
    expect(await artifacts.exists("snapshots/run-cap/too-big.bundle")).toBe(false);

    const ok = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-cap",
      messageId: "ok",
      harnessType: "stage",
      sessionStatePaths: [],
      repoMeta: first.repoMeta,
      maxCommitBundleBytes: 1024 * 1024,
    });
    expect(ok.bundle.git?.commitBundleBytes).toBeGreaterThan(0);
    expect(sandbox.fetched.some((path) => path.includes(".specfoundry-push.bundle"))).toBe(true);
    expect(await artifacts.exists(ok.bundle.git!.commitBundleKey!)).toBe(true);
  }, 60_000);

  test("falls back to the patch with a warning when the bundle prerequisite is missing", async () => {
    const root = tempDir("deepfactory-v3-prereq-");
    const { remote, seed, baseSha } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });

    const first = await openWorkspace(sandbox, remote, "run-prereq1");
    await writeFile(sandbox, first.handle, "feature.txt", "still here\n");
    await commitAll(sandbox, first.handle, "feat: commit with old base");
    const captured = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-prereq",
      messageId: "msg-prereq",
      harnessType: "stage",
      sessionStatePaths: [],
      repoMeta: first.repoMeta,
    });
    expect(captured.bundle.git?.commitBundleKey).toBeTruthy();

    // Force-push a rewritten base with the same tree contents but a different commit SHA.
    git(seed, "commit", "--amend", "--quiet", "-m", "Initial commit (rebased)");
    const newBase = git(seed, "rev-parse", "HEAD");
    expect(newBase).not.toBe(baseSha);
    const freshRemote = join(root, "fresh-remote.git");
    mkdirSync(freshRemote, { recursive: true });
    git(root, "init", "--quiet", "--bare", "--initial-branch=main", freshRemote);
    git(seed, "push", "--quiet", freshRemote, "main");

    const second = await openWorkspace(sandbox, freshRemote, "run-prereq2");
    const restored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: second.handle,
      snapshotKey: captured.snapshotKey,
    });
    expect(restored.commitRestore).toBe("patch-fallback");
    expect(restored.warnings.join("\n")).toContain("saved commits");
    expect(restored.warnings.length).toBeGreaterThanOrEqual(1);
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD"])).toBe(newBase);
    expect(await run(sandbox, second.handle, ["git", "log", "--format=%s"])).not.toContain(
      "feat: commit with old base",
    );
    expect(readFileSync(join(second.handle.workspaceDir, "feature.txt"), "utf8")).toBe("still here\n");
    expect(await run(sandbox, second.handle, ["git", "status", "--porcelain"])).toContain("?? feature.txt");
  }, 60_000);
  test("same-task Blueprint restore keeps a committed file that holds a secret", async () => {
    const root = tempDir("deepfactory-v3-secret-");
    const { remote } = createRepo(root);
    const artifacts = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandbox = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });
    const secret = "npm-secret-value-1234";
    const redactor = new SecretRedactor({ NPM_READ_TOKEN: secret });

    const first = await openWorkspace(sandbox, remote, "run-secret1");
    await writeFile(sandbox, first.handle, "secret.txt", `token ${secret}\n`);
    const headSha = await commitAll(sandbox, first.handle, "feat: commit a secret");
    const captured = await captureWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: first.handle,
      runId: "run-secret",
      messageId: "msg-secret",
      harnessType: "stage",
      sessionStatePaths: [],
      redactor,
      repoMeta: first.repoMeta,
    });
    expect(captured.bundle.git?.secretFiles).toContain("secret.txt");
    expect(captured.bundle.git?.commitBundleKey).toBeTruthy();

    const second = await openWorkspace(sandbox, remote, "run-secret2");
    const restored = await restoreWorkspaceSnapshot({
      artifacts,
      sandbox,
      handle: second.handle,
      snapshotKey: captured.snapshotKey,
    });
    expect(restored.commitRestore).toBe("bundle");
    expect(await run(sandbox, second.handle, ["git", "rev-parse", "HEAD"])).toBe(headSha);
    expect(await run(sandbox, second.handle, ["git", "log", "-1", "--format=%s"])).toBe(
      "feat: commit a secret",
    );
    expect(await run(sandbox, second.handle, ["git", "show", "HEAD:secret.txt"])).toContain(secret);
    expect(await run(sandbox, second.handle, ["git", "status", "--porcelain"])).toBe("");
  }, 60_000);
});

const STAGE_SCRIPT = `
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const git = (...args) => execFileSync("git", args, { encoding: "utf8", cwd: process.cwd() }).trim();
const prompt = process.env.STAGE_PROMPT || "";
const stage = /^Blueprint Stage: (\\w+)/m.exec(prompt)?.[1] || "";
const count = () => Number(git("rev-list", "--count", "origin/main..HEAD"));
const evidence = () => ({
  stage,
  head: git("rev-parse", "HEAD"),
  count: count(),
  subjects: git("log", "--format=%s", "origin/main..HEAD").split("\\n").filter(Boolean),
  last: git("log", "-1", "--format=%s%n%b"),
  status: git("status", "--porcelain"),
  binarySha: (() => {
    try { return git("rev-parse", "HEAD:assets/binary.bin"); } catch { return null; }
  })(),
});
const emit = (value) => console.log(JSON.stringify({ kind: "assistant_text", text: JSON.stringify(value) }));
const commit = (file, body, message) => {
  fs.mkdirSync(file.split("/").slice(0, -1).join("/") || ".", { recursive: true });
  fs.writeFileSync(file, body);
  git("add", "-A");
  git("-c", "user.name=Alice", "-c", "user.email=alice@example.com", "commit", "-s", "-m", message);
};
const before = evidence();
let summary = "";
if (stage === "implement") {
  if (count() === 0) {
    commit("feature-a.txt", "A\\n", "feat: implement A");
  } else if (!git("log", "--format=%s").includes("feat: implement B")) {
    fs.mkdirSync("assets", { recursive: true });
    const binary = Buffer.alloc(70000);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 37 + 11) % 256;
    fs.writeFileSync("assets/binary.bin", binary);
    commit("feature-b.txt", "B\\n", "feat: implement B");
  }
  summary = "implemented";
  emit({ ...evidence(), before });
} else if (stage === "review") {
  const after = evidence();
  summary =
    after.count >= 2
      ? "The reviewer returned Verdict: approved and required checks pass."
      : "The reviewer returned Verdict: revise: required check failed. Add feature B.";
  emit({ ...after, before });
  console.log(JSON.stringify({ kind: "assistant_text", text: summary }));
} else {
  summary = "handoff";
  emit({ ...evidence(), before });
}
console.log(JSON.stringify({ kind: "run_completed", status: "succeeded", summary }));
`;

class StageCommitHarness implements HarnessAdapter {
  readonly type = "stage-commits";
  readonly callsNoModel = true;
  readonly sessionStatePaths: string[] = [];

  buildStagedFiles() {
    return {};
  }
  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    return { cmd: [process.execPath, "-e", STAGE_SCRIPT], env: { STAGE_PROMPT: req.prompt } };
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    const text = line.trim();
    if (!text.startsWith("{")) return null;
    try {
      return JSON.parse(text) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

async function stageEvidence(stateStore: SqliteStateStore, runId: string): Promise<Record<string, unknown>> {
  const events = await stateStore.listEvents({ runId });
  for (const { event } of events) {
    if (event.kind !== "assistant_text") continue;
    try {
      const parsed = JSON.parse(event.text) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && "head" in parsed) return parsed;
    } catch {
      // Verdict text is not JSON.
    }
  }
  throw new Error(`No evidence emitted by ${runId}`);
}

describe("Blueprint implement -> review -> handoff commits", () => {
  test("review sees real commits/DCO across a revise loop and the PR preserves them", async () => {
    const root = tempDir("deepfactory-bp-commits-");
    const forgeRoot = join(root, "forge");
    const bare = join(forgeRoot, "acme", "app.git");
    mkdirSync(bare, { recursive: true });
    git(root, "init", "--quiet", "--bare", "--initial-branch=main", bare);
    const seed = join(root, "seed");
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(seed, "README.md"), "# Demo\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Initial commit");
    git(seed, "push", "--quiet", bare, "main");
    git(bare, "config", "http.receivepack", "true");

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => serveGit(forgeRoot, req),
    });
    cleanups.push(() => server.stop(true));
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const prs: Array<{ branch: string; title: string }> = [];
    const codeForge = {
      forge: "github",
      webBaseUrl: baseUrl,
      getCloneUrl: (owner: string, name: string) => `${baseUrl}/${owner}/${name}.git`,
      resolveGitAuthHeaders: async () => ({}),
      createOrUpdatePullRequest: async (req: { headBranch: string; title: string }) => {
        prs.push({ branch: req.headBranch, title: req.title });
        return { number: 1, url: `${baseUrl}/acme/app/pull/1`, created: true };
      },
    } as unknown as CodeForgeAdapter;

    const compiled = compileFactory(ROOT_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const factory = {
      ...compiled.factory,
      workers: Object.fromEntries(
        Object.entries(compiled.factory.workers).map(([name, worker]) => [
          name,
          { ...worker, networkPolicy: null },
        ]),
      ),
    };

    const stateStore = new SqliteStateStore(join(root, "state.db"));
    cleanups.push(() => stateStore.close());
    const artifactStore = new LocalFsArtifactStore(join(root, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(root, "sandboxes") });
    const harnesses = { "stage-commits": new StageCommitHarness() };
    const secretProvider = new EnvSecretProvider({ env: {} });
    const runEngine = new CloudAgentRunEngine({
      factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      codeForges: { github: codeForge },
      forceHarnessType: "stage-commits",
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      runEngine,
      forceHarnessType: "stage-commits",
      blueprintForeman: "rules",
    });

    const task = await orchestrator.startTask(factory, {
      prompt: "Add feature A and B across two review visits",
      triggerSource: "test",
      repo: {
        codeForge: "github",
        owner: "acme",
        name: "app",
        baseBranch: "main",
        autoCreatePr: true,
      },
    });
    const outcome = await orchestrator.runUntilBlocked(task.id);
    expect(outcome.task.status).toBe("completed");

    const runs = await stateStore.listRunsForBlueprintRun(task.id);
    expect(runs.map((run) => run.stageName)).toEqual([
      "implement",
      "review",
      "implement",
      "review",
      "handoff",
    ]);

    const review1 = await stageEvidence(stateStore, runs[1]!.id);
    expect(review1).toMatchObject({ count: 1, subjects: ["feat: implement A"] });
    expect(String(review1.last)).toContain("Signed-off-by: Alice <alice@example.com>");
    expect(review1.status).toBe("");

    const implement2 = await stageEvidence(stateStore, runs[2]!.id);
    expect(implement2.before).toMatchObject({ count: 1, subjects: ["feat: implement A"] });

    const review2 = await stageEvidence(stateStore, runs[3]!.id);
    expect(review2).toMatchObject({
      count: 2,
      subjects: ["feat: implement B", "feat: implement A"],
    });
    expect(String(review2.last)).toContain("Signed-off-by: Alice <alice@example.com>");
    expect(review2.status).toBe("");
    expect(String(review2.binarySha)).toMatch(/^[0-9a-f]{40}$/);

    const handoff = await stageEvidence(stateStore, runs[4]!.id);
    expect(handoff).toMatchObject({
      count: 2,
      subjects: ["feat: implement B", "feat: implement A"],
      status: "",
    });

    for (const run of runs) {
      const raw = await artifactStore.get(run.workspaceSnapshotKey!);
      const bundle = JSON.parse(new TextDecoder().decode(raw!)) as WorkspaceSnapshotBundle;
      expect(bundle.version).toBe(3);
    }

    expect(prs).toHaveLength(1);
    const branch = `deepfactory/${task.id}`;
    expect(prs[0]!.branch).toBe(branch);
    expect(git(bare, "rev-list", "--count", `main..${branch}`)).toBe("2");
    const log = git(bare, "log", "--format=%an|%s|%b", `main..${branch}`);
    expect(log).toContain("feat: implement A");
    expect(log).toContain("feat: implement B");
    expect(log).toContain("Signed-off-by: Alice <alice@example.com>");
    expect(log).not.toContain("DeepFactory Agent");
    expect(git(bare, "rev-parse", `${branch}:assets/binary.bin`)).toBe(String(review2.binarySha));
    expect(git(bare, "cat-file", "-s", `${branch}:assets/binary.bin`)).toBe("70000");
  }, 90_000);
});
