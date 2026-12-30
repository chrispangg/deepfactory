import { describe, expect, test } from "bun:test";
import type {
  CodeForgeAdapter,
  ExecStreamChunk,
  RunRepoSpec,
  SandboxExecRequest,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import {
  hydrateWorkspaceRepo,
  WorkspaceNotEmptyError,
  type RepoCacheAdapter,
} from "../src/index.ts";

const scope = { factoryName: "demo", workerName: "implementer", purpose: "worker" as const };
const handle: SandboxHandle = {
  sandboxId: "fake-1",
  providerId: "fake",
  runId: "run-1",
  workspaceDir: "/workspace",
};

interface CloneResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

function createFakeSandbox(options: {
  id?: string;
  entries?: string[];
  onClone: (state: { cmd: string[]; entries: Set<string>; call: number }) => CloneResult;
}) {
  const entries = new Set(options.entries ?? []);
  const commands: string[][] = [];
  let cloneCalls = 0;

  const sandbox: SandboxProvider = {
    id: options.id ?? "fake",
    capabilities: {
      supportedOs: ["linux"],
      networkPolicyEnforcement: "none",
      supportsLiveExec: true,
    },
    async resolveRunner(runner) {
      return {
        providerId: this.id,
        runnerName: runner.name,
        runnerHash: runner.runnerHash,
        targetRef: "fake",
      };
    },
    async allocate(req) {
      return { ...handle, providerId: this.id, runId: req.runId };
    },
    async putFiles() {},
    async getFiles() {
      return {};
    },
    async *execStream(_handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
      commands.push(req.cmd);
      const cmd = req.cmd;

      if (cmd[0] === "ls") {
        const output = [...entries].sort().map((entry) => `${entry}\n`).join("");
        if (output) yield { stream: "stdout", data: output };
        yield { stream: "exit", code: 0 };
        return;
      }
      if (cmd[0] === "rm") {
        const separator = cmd.indexOf("--");
        for (const target of cmd.slice(separator + 1)) entries.delete(target);
        yield { stream: "exit", code: 0 };
        return;
      }
      if (cmd.includes("clone")) {
        const res = options.onClone({ cmd, entries, call: ++cloneCalls });
        if (res.stdout) yield { stream: "stdout", data: res.stdout };
        if (res.stderr) yield { stream: "stderr", data: res.stderr };
        yield { stream: "exit", code: res.exitCode };
        return;
      }
      if (cmd[0] === "git" && cmd.includes("rev-parse")) {
        yield { stream: "stdout", data: "abc123\n" };
        yield { stream: "exit", code: 0 };
        return;
      }
      if (cmd[0] === "git" && cmd.includes("symbolic-ref")) {
        yield { stream: "stdout", data: "main\n" };
        yield { stream: "exit", code: 0 };
        return;
      }
      yield { stream: "exit", code: 0 };
    },
    async release() {},
  };

  return { sandbox, entries, commands, cloneCalls: () => cloneCalls };
}

const hydrate = (sandbox: SandboxProvider, repoSpec: RunRepoSpec = { cloneUrl: "https://github.com/acme/app.git" }, extra: {
  codeForge?: CodeForgeAdapter;
  repoCache?: RepoCacheAdapter;
} = {}) =>
  hydrateWorkspaceRepo({
    sandbox,
    handle,
    runId: "run-1",
    repoSpec,
    secretScope: scope,
    ...extra,
  });

describe("workspace hydration clone retries", () => {
  test("cleans partial clone files before the main-branch fallback and preserves the first failure", async () => {
    const firstError =
      "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com";
    const retryError =
      "fatal: unable to access 'https://github.com/acme/app.git/': Failed to connect to github.com port 443";
    const cloneWorkspaces: string[][] = [];
    const { sandbox, commands } = createFakeSandbox({
      onClone({ entries, call }) {
        cloneWorkspaces.push([...entries].sort());
        if (call === 1) {
          entries.add(".git");
          entries.add("README.tmp");
          return { exitCode: 1, stderr: `${firstError}\n` };
        }
        if (entries.size > 0) {
          return {
            exitCode: 1,
            stderr: "fatal: destination path '.' already exists and is not an empty directory.\n",
          };
        }
        return { exitCode: 1, stderr: `${retryError}\n` };
      },
    });

    const error = await hydrate(sandbox).then(
      () => undefined,
      (err: Error) => err,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(firstError);
    expect(error!.message).toContain(retryError);
    expect(error!.message).not.toContain("destination path '.' already exists");
    expect(error!.cause).toBeInstanceOf(Error);
    expect((error!.cause as Error).message).toBe(firstError);
    expect(cloneWorkspaces).toEqual([[], []]);
    expect(
      commands.some(
        (cmd) => cmd[0] === "rm" && cmd.includes(".git") && cmd.includes("README.tmp"),
      ),
    ).toBe(true);
  });

  test("cleans partial clone files so the fallback retry can succeed", async () => {
    const cloneWorkspaces: string[][] = [];
    const { sandbox } = createFakeSandbox({
      onClone({ entries, call }) {
        cloneWorkspaces.push([...entries].sort());
        if (call === 1) {
          entries.add(".git");
          entries.add("partial.pack");
          return { exitCode: 1, stderr: "fatal: early EOF\n" };
        }
        if (entries.size > 0) {
          return {
            exitCode: 1,
            stderr: "fatal: destination path '.' already exists and is not an empty directory.\n",
          };
        }
        entries.add(".git");
        return { exitCode: 0 };
      },
    });

    const result = await hydrate(sandbox);

    expect(result.workingBranch).toBe("deepfactory/run-1");
    expect(result.baseSha).toBe("abc123");
    expect(cloneWorkspaces).toEqual([[], []]);
  });

  test("cleans partial mirror-attempt files before falling back to a direct clone", async () => {
    const seen: Array<{ cmd: string[]; entries: string[] }> = [];
    const { sandbox } = createFakeSandbox({
      id: "local",
      onClone({ cmd, entries, call }) {
        seen.push({ cmd, entries: [...entries].sort() });
        if (call === 1) {
          entries.add(".git");
          return { exitCode: 1, stderr: "fatal: reference repository is corrupt\n" };
        }
        if (entries.size > 0) {
          return {
            exitCode: 1,
            stderr: "fatal: destination path '.' already exists and is not an empty directory.\n",
          };
        }
        return { exitCode: 0 };
      },
    });
    const repoCache: RepoCacheAdapter = {
      async ensureMirror() {
        return "/tmp/mirror.git";
      },
    };

    const result = await hydrate(
      sandbox,
      { cloneUrl: "https://github.com/acme/app.git", baseBranch: "feature/x" },
      { repoCache },
    );

    expect(result.mirrorPath).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen[0]!.cmd).toContain("--reference-if-able");
    expect(seen[1]!.cmd).not.toContain("--reference-if-able");
    expect(seen.map((attempt) => attempt.entries)).toEqual([[], []]);
  });

  test("cleans partial files before the moved-repository retry", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/acme/old.git/info/refs") {
          return new Response(null, {
            status: 301,
            headers: { location: `${url.origin}/acme/new.git/info/refs${url.search}` },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const codeForge: CodeForgeAdapter = {
      forge: "github",
      webBaseUrl: base,
      getCloneUrl: (owner, repo) => `${base}/${owner}/${repo}.git`,
      resolveGitAuthHeaders: async () => ({ Authorization: "Basic dGVzdA==" }),
      createOrUpdatePullRequest: async () => {
        throw new Error("not used");
      },
    };

    try {
      const seen: Array<{ cmd: string[]; entries: string[] }> = [];
      const { sandbox } = createFakeSandbox({
        onClone({ cmd, entries, call }) {
          seen.push({ cmd, entries: [...entries].sort() });
          if (call === 1) {
            entries.add(".git");
            entries.add("partial.txt");
            return { exitCode: 1, stderr: "fatal: repository not found\n" };
          }
          if (entries.size > 0) {
            return {
              exitCode: 1,
              stderr: "fatal: destination path '.' already exists and is not an empty directory.\n",
            };
          }
          return { exitCode: 0 };
        },
      });

      const result = await hydrate(
        sandbox,
        { cloneUrl: `${base}/acme/old.git`, baseBranch: "feature/x" },
        { codeForge },
      );

      expect(result.cloneUrl).toBe(`${base}/acme/new.git`);
      expect(seen).toHaveLength(2);
      expect(seen[0]!.cmd).toContain(`${base}/acme/old.git`);
      expect(seen[1]!.cmd).toContain(`${base}/acme/new.git`);
      expect(seen[0]!.cmd).toContain("-c");
      expect(seen.map((attempt) => attempt.entries)).toEqual([[], []]);
    } finally {
      server.stop(true);
    }
  });

  test("refuses a genuinely non-empty workspace before attempting any clone", async () => {
    const { sandbox, commands, entries } = createFakeSandbox({
      entries: [".git", "README.md"],
      onClone() {
        return { exitCode: 0 };
      },
    });

    const error = await hydrate(sandbox).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(WorkspaceNotEmptyError);
    const notEmpty = error as WorkspaceNotEmptyError;
    expect(notEmpty.code).toBe("WORKSPACE_NOT_EMPTY");
    expect(notEmpty.workspaceDir).toBe("/workspace");
    expect(notEmpty.entries).toEqual([".git", "README.md"]);
    expect(notEmpty.message).toContain("/workspace");
    expect(notEmpty.message).toContain(".git");
    expect(commands.some((cmd) => cmd.includes("clone"))).toBe(false);
    expect([...entries].sort()).toEqual([".git", "README.md"]);
  });
});
