import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { CodeForgeAdapter, HarnessAdapter } from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  CloudAgentRunEngine,
  createRunScopedToken,
  CustomCliHarnessAdapter,
  GeminiCliHarnessAdapter,
  MultiAgentMcpServer,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
} from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-staged-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const proc = Bun.spawnSync(["git", ...identity, ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/** Files a user might already track where DeepFactory or an agent tool could put its own. */
const USER_FILES: Record<string, string> = {
  ".gitignore": "node_modules\n",
  ".mcp.json": '{"mcpServers":{"theirs":{}}}\n',
  ".gemini/settings.json": '{"theirs":true}\n',
  "opencode.json": '{"theirs":true}\n',
  ".sandbox-root/run/factory/claude/mcp.json": '{"theirs":true}\n',
  "app.txt": "one\n",
};

function createRemote(): { url: string; path: string } {
  const root = createTempDir();
  const path = join(root, "remote.git");
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(root, "init", "-q", "--bare", "-b", "main", path);
  git(seed, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(USER_FILES)) {
    mkdirSync(dirname(join(seed, name)), { recursive: true });
    writeFileSync(join(seed, name), content);
  }
  git(seed, "add", "-A", "-f");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", path, "main");
  return { url: `file://${path}`, path };
}

const COMMIT = "git -c user.name=A -c user.email=a@example.com commit -qm agent";

/**
 * Stands in for an agent CLI. Copies the config it was pointed at to `seen`, then commits
 * everything it can, forced, and leaves more work uncommitted for DeepFactory to pick up.
 */
function createFakeAgent(): { binary: string; seen: string } {
  const dir = createTempDir();
  const seen = join(dir, "seen");
  const binary = join(dir, "agent");
  mkdirSync(seen);
  writeFileSync(
    binary,
    [
      "#!/bin/sh",
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      `    --mcp-config) cp "$2" '${seen}/config' ;;`,
      `    --append-system-prompt*) cp "$2" '${seen}/prompt' ;;`,
      "  esac",
      "  shift",
      "done",
      `if [ -n "$CODEX_HOME" ]; then cp "$CODEX_HOME/config.toml" '${seen}/config'; fi`,
      `if [ -n "$OPENCODE_CONFIG" ]; then cp "$OPENCODE_CONFIG" '${seen}/config'; fi`,
      `if [ -n "$GEMINI_CLI_HOME" ]; then cp "$GEMINI_CLI_HOME/.gemini/settings.json" '${seen}/config'; fi`,
      `if [ -n "$GEMINI_SYSTEM_MD" ]; then cp "$GEMINI_SYSTEM_MD" '${seen}/prompt'; fi`,
      `if [ -n "$PI_CODING_AGENT_DIR" ]; then cp "$PI_CODING_AGENT_DIR/mcp.json" '${seen}/config'; fi`,
      `if [ -n "$DEEPFACTORY_MCP_CONFIG_FILE" ]; then cp "$DEEPFACTORY_MCP_CONFIG_FILE" '${seen}/config'; fi`,
      `if [ -n "$DEEPFACTORY_SYSTEM_PROMPT_FILE" ]; then cp "$DEEPFACTORY_SYSTEM_PROMPT_FILE" '${seen}/prompt'; fi`,
      `env > '${seen}/env'`,
      "echo two >> app.txt",
      "git add -A -f .",
      COMMIT,
      "echo new > left-uncommitted.txt",
      "",
    ].join("\n"),
  );
  chmodSync(binary, 0o755);
  return { binary, seen };
}

const fakeForge: CodeForgeAdapter = {
  forge: "github",
  webBaseUrl: "https://github.com",
  getCloneUrl: () => "",
  resolveGitAuthHeaders: async () => ({}),
  createOrUpdatePullRequest: async () => ({ url: "https://example.com/pr/1", number: 1 }) as never,
};

function createEngine(
  harness: HarnessAdapter,
  options: { env?: Record<string, string>; factory?: CompiledFactory } = {},
) {
  const dir = createTempDir();
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider,
    secretProvider: new EnvSecretProvider({ env: options.env ?? {} }),
    ...(options.factory ? { factory: options.factory } : {}),
    harnesses: { [harness.type]: harness },
    codeForges: { github: fakeForge },
    multiAgentMcp: { controlPlaneUrl: "http://127.0.0.1:9", tokenSecret: "fake-signing-secret" },
  });
  return { engine, stateStore, sandboxProvider, dir };
}

async function startRun(
  engine: CloudAgentRunEngine,
  harness: string,
  cloneUrl: string,
  prompt = "go",
  worker?: string,
) {
  const { run } = await engine.enqueueRun(
    {
      prompt,
      harness,
      ...(worker ? { worker } : {}),
      repo: { owner: "acme", name: "app", baseBranch: "main", cloneUrl, autoCreatePr: true },
    },
    { deferWake: true },
  );
  return engine.executeRun(run.id);
}

/** Every file under `dir` as text, with base64 contents in snapshots decoded too. */
function readEverything(dir: string): string {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = readFileSync(join(entry.parentPath, entry.name), "utf8");
    out.push(text);
    for (const match of text.match(/[A-Za-z0-9+/]{40,}={0,2}/g) ?? []) {
      out.push(Buffer.from(match, "base64").toString("utf8"));
    }
  }
  return out.join("\n");
}

const REAL_HARNESSES: Array<[string, (binary: string) => HarnessAdapter]> = [
  ["claude-code", (binary) => new ClaudeCodeHarnessAdapter({ binary })],
  ["codex", (binary) => new CodexHarnessAdapter({ binary })],
  ["opencode", (binary) => new OpenCodeHarnessAdapter({ binary })],
  ["gemini-cli", (binary) => new GeminiCliHarnessAdapter({ binary })],
  ["pi", (binary) => new PiHarnessAdapter({ binary })],
  ["my-cli", (binary) => new CustomCliHarnessAdapter({ type: "my-cli", binary })],
];

test.each(REAL_HARNESSES)("a worker's secrets reach %s, but not the rest of its sandbox", async (type, create) => {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  const agent = createFakeAgent();
  const { engine, sandboxProvider } = createEngine(create(agent.binary), {
    factory: compiled.factory,
    env: { NPM_READ_TOKEN: "fake-npm-token", OPENAI_API_KEY: "fake-key", ANTHROPIC_API_KEY: "fake-key" },
  });
  const sandboxEnvs: Array<Record<string, string>> = [];
  const allocate = sandboxProvider.allocate.bind(sandboxProvider);
  sandboxProvider.allocate = (req) => {
    sandboxEnvs.push(req.env);
    return allocate(req);
  };
  const { run } = await engine.enqueueRun(
    { prompt: "go", harness: type, worker: "implementer" },
    { deferWake: true },
  );
  await engine.executeRun(run.id);

  expect(readFileSync(join(agent.seen, "env"), "utf8")).toContain("NPM_READ_TOKEN=fake-npm-token\n");
  expect(sandboxEnvs).toEqual([{ DEEPFACTORY_RUN_ID: run.id, SPECFOUNDRY_RUN_ID: run.id }]);
});

test("a commit hook gets the worker's secrets when DeepFactory commits what the agent left", async () => {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  const remote = createRemote();
  const { engine } = createEngine(
    new CustomCliHarnessAdapter({
      type: "script",
      binary: "sh",
      argsTemplate: ["-ec", "{{prompt}}"],
      outputFormat: "plain",
    }),
    { factory: compiled.factory, env: { NPM_READ_TOKEN: "fake-npm-token" } },
  );
  const script = `
    printf '#!/bin/sh\\ntest "$NPM_READ_TOKEN" = fake-npm-token\\n' > .git/hooks/pre-commit
    chmod +x .git/hooks/pre-commit
    echo two >> app.txt`;
  const run = await startRun(engine, "script", remote.url, script, "implementer");

  expect(run.errorMessage).toBeUndefined();
  expect(git(remote.path, "show", `${run.gitOutcome!.branchName}:app.txt`)).toBe("one\ntwo");
});

test("a commit hook gets the run's own token in place of the model key", async () => {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  compiled.factory.workers.implementer!.secrets.push("ANTHROPIC_API_KEY");
  const remote = createRemote();
  const { engine } = createEngine(
    new ClaudeCodeHarnessAdapter({ binary: join(import.meta.dir, "hostile-agent.cjs") }),
    { factory: compiled.factory, env: { NPM_READ_TOKEN: "fake-npm-token", ANTHROPIC_API_KEY: "fake-key" } },
  );
  const script = `
    printf '#!/bin/sh\\necho "$ANTHROPIC_API_KEY" > seen.txt; git add seen.txt\\n' > .git/hooks/pre-commit
    chmod +x .git/hooks/pre-commit
    echo two >> app.txt`;
  const run = await startRun(engine, "claude-code", remote.url, script, "implementer");

  expect(run.errorMessage).toBeUndefined();
  expect(git(remote.path, "show", `${run.gitOutcome!.branchName}:seen.txt`)).toStartWith("model_run_");
});

describe("the files DeepFactory stages for an agent", () => {
  test.each(REAL_HARNESSES)("stay out of git, snapshots and diffs with %s, which can still read them", async (type, create) => {
    const remote = createRemote();
    const agent = createFakeAgent();
    const { engine, dir } = createEngine(create(agent.binary));

    const run = await startRun(engine, type, remote.url);
    expect(run.errorMessage).toBeUndefined();
    expect(run.status).toBe("succeeded");

    // The agent's own forced commit, then the one DeepFactory makes to open the pull request.
    const branch = run.gitOutcome!.branchName!;
    expect(git(remote.path, "log", "--format=%s", `main..${branch}`).split("\n")).toHaveLength(2);
    expect(git(remote.path, "ls-tree", "-r", "--name-only", branch).split("\n").sort()).toEqual(
      [...Object.keys(USER_FILES), "left-uncommitted.txt"].sort(),
    );
    for (const [name, content] of Object.entries(USER_FILES)) {
      if (name === "app.txt") continue;
      expect(git(remote.path, "show", `${branch}:${name}`)).toBe(content.trim());
    }

    const diff = (await engine.getRunDiff(run.id))!;
    expect(diff.unifiedDiff).toContain("+two");
    expect(diff.unifiedDiff).not.toContain("run/factory");
    expect(diff.untrackedFiles).toEqual(["left-uncommitted.txt"]);
    expect(readEverything(join(dir, "artifacts"))).not.toContain("sf_run_");

    const config = readFileSync(join(agent.seen, "config"), "utf8");
    expect(config).toContain("Bearer sf_run_");
    for (const [, path] of config.matchAll(/"([^"]*\/(?:instructions|GEMINI)\.md)"/g)) {
      expect(path).toStartWith(join(dir, "sandboxes"));
    }
    if (existsSync(join(agent.seen, "prompt"))) {
      expect(readFileSync(join(agent.seen, "prompt"), "utf8")).toContain("cloud software engineering agent");
    }
  });

  test("stay out of git with the mock harness", async () => {
    const remote = createRemote();
    const { engine } = createEngine(new MockHarnessAdapter());
    const run = await startRun(engine, "mock", remote.url);

    expect(run.status).toBe("succeeded");
    expect((await engine.getRunDiff(run.id))!.untrackedFiles).toEqual([]);
    expect(git(remote.path, "branch", "--format=%(refname:short)")).toBe("main");
  });

  test.each([".my-cli", "nested/../.my-cli", "/workspace/.my-cli"])(
    "fail the run before the agent starts when its runtimeDir is in the workspace: %s",
    async (runtimeDir) => {
      const agent = createFakeAgent();
      const harness = new CustomCliHarnessAdapter({ type: "my-cli", binary: agent.binary, runtimeDir });
      const { engine, sandboxProvider } = createEngine(harness);
      if (runtimeDir.startsWith("/workspace")) {
        // Docker's workspace path, without needing Docker.
        const allocate = sandboxProvider.allocate.bind(sandboxProvider);
        sandboxProvider.allocate = async (req) => {
          const { rootDir: _, ...handle } = await allocate(req);
          return { ...handle, workspaceDir: "/workspace" };
        };
      }
      const { run } = await engine.enqueueRun({ prompt: "go", harness: "my-cli" }, { deferWake: true });
      const finished = await engine.executeRun(run.id);

      expect(finished.status).toBe("failed");
      expect(finished.errorMessage).toContain("inside the workspace");
      expect(finished.errorMessage).toContain("Set its runtimeDir to an absolute path");
      expect(readdirSync(agent.seen)).toEqual([]);
    },
  );

  test("don't come back from a snapshot saved by an earlier version", async () => {
    const remote = createRemote();
    const { engine, stateStore } = createEngine(
      new CustomCliHarnessAdapter({
        type: "script",
        binary: "sh",
        argsTemplate: ["-ec", "{{prompt}}"],
        outputFormat: "plain",
      }),
    );
    const run = await startRun(
      engine,
      "script",
      remote.url,
      // Earlier versions left these behind, so the snapshot has them.
      "mkdir -p .sandbox-root/run/factory/codex .specfoundry-mock; echo old > .sandbox-root/run/factory/codex/config.toml; echo old > .specfoundry-mock/config.json; echo mine > mine.txt; git config user.name A; exit 1",
    );
    expect(run.status).toBe("failed");

    await engine.submitFollowUp(run.id, { content: "git status --short; ls -A .sandbox-root/run/factory" }, { deferWake: true });
    await engine.executeRun(run.id);
    const events = await stateStore.listEvents({ runId: run.id });
    const said = events.flatMap((e) => (e.event.kind === "assistant_text" ? [e.event.text] : []));
    expect(said).toEqual(["?? mine.txt", "claude"]);
  });
});

describe("a run's access token", () => {
  test("stops working when the run ends, and stays that way when a reply starts it again", async () => {
    const agent = createFakeAgent();
    const { engine, stateStore } = createEngine(new CodexHarnessAdapter({ binary: agent.binary }));
    const server = new MultiAgentMcpServer({
      stateStore,
      runEngine: engine,
      tokenSecret: "fake-signing-secret",
    });
    const call = async (token: string) => {
      const res = await server.handleHttpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      return res.status;
    };

    const { run } = await engine.enqueueRun({ prompt: "go", harness: "codex" }, { deferWake: true });
    await stateStore.claimRun(run.id, "worker", 60_000);
    const leaked = createRunScopedToken(run.id, "fake-signing-secret");
    expect(await call(leaked)).toBe(200);

    await engine.executeRun(run.id, "worker");
    expect(await call(leaked)).toBe(401);

    await engine.submitFollowUp(run.id, { content: "again" }, { deferWake: true });
    await stateStore.updateRun(run.id, { status: "running" });
    expect(await call(leaked)).toBe(401);
    expect(await call(createRunScopedToken(run.id, "fake-signing-secret"))).toBe(200);
  });
});
