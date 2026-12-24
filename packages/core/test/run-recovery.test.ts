import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type {
  HarnessAdapter,
  HarnessCommandSpec,
  NormalizedEvent,
  RunRecord,
  SandboxAllocateRequest,
  SandboxExecRequest,
  SandboxHandle,
} from "@specfoundry/protocol";
import { DEFAULT_SANDBOX_IMAGE } from "@specfoundry/protocol";
import { type CompiledFactory, compileFactory } from "@specfoundry/spec";
import {
  CloudAgentRunEngine,
  type CloudAgentRunEngineOptions,
  RunWorkerPool,
  ScorerEngine,
  type WorkspaceSnapshotBundle,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-recovery-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Teammate",
      "-c",
      "user.email=teammate@example.com",
      ...args,
    ],
    { cwd },
  );
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/** Runs each prompt as a shell script in the workspace, so a test can script exactly what the agent does. */
class ShellScriptHarness implements HarnessAdapter {
  readonly type = "shell-script";
  readonly sessionStatePaths = [".session/state"];
  buildStagedFiles() {
    return {};
  }
  buildCommand(req: { prompt: string }): HarnessCommandSpec {
    return { cmd: ["sh", "-ec", req.prompt], env: {} };
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    return line ? { kind: "assistant_text", text: line } : null;
  }
}

function createEngine(overrides: Partial<CloudAgentRunEngineOptions> = {}) {
  const dir = createTempDir();
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { "shell-script": new ShellScriptHarness() },
    ...overrides,
  });
  return { engine, stateStore, artifactStore };
}

function loadSampleFactory(): CompiledFactory {
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("The sample factory doesn't compile");
  return compiled.factory;
}

describe("a run that fails before its sandbox starts", () => {
  async function runInPool(engine: CloudAgentRunEngine, stateStore: SqliteStateStore) {
    const pool = new RunWorkerPool({ engine, stateStore, pollIntervalMs: 20 });
    pool.start();
    try {
      const { run } = await engine.enqueueRun({
        prompt: "echo hi",
        worker: "implementer",
        harness: "shell-script",
      });
      const deadline = Date.now() + 3_000;
      let latest: RunRecord = run;
      while (Date.now() < deadline && ["queued", "running"].includes(latest.status)) {
        await Bun.sleep(20);
        latest = (await stateStore.getRun(run.id))!;
      }
      return { run: latest, events: await stateStore.listEvents({ runId: run.id }) };
    } finally {
      pool.stop();
    }
  }

  test("names the missing secret and never shows the ones that resolved", async () => {
    const factory = loadSampleFactory();
    factory.workers.implementer!.secrets = ["PRESENT_TOKEN", "MISSING_TOKEN"];
    const { engine, stateStore } = createEngine({
      factory,
      secretProvider: new EnvSecretProvider({ env: { PRESENT_TOKEN: "s3cret-value-123" } }),
    });

    const { run, events } = await runInPool(engine, stateStore);

    expect(run.status).toBe("failed");
    expect(run.errorMessage).toContain("MISSING_TOKEN");
    expect(run.finishedAt).toBeDefined();
    expect(events.map((e) => e.event)).toContainEqual(
      expect.objectContaining({ kind: "run_status", status: "failed" }),
    );
    expect(events.map((e) => e.event)).toContainEqual(
      expect.objectContaining({
        kind: "error",
        fatal: true,
        message: expect.stringContaining("MISSING_TOKEN"),
      }),
    );
    expect(JSON.stringify({ run, events })).not.toContain("s3cret-value-123");
  });

  test("tells the parent run", async () => {
    const factory = loadSampleFactory();
    factory.workers.implementer!.secrets = ["MISSING_TOKEN"];
    const { engine, stateStore } = createEngine({ factory });
    const { run: parent } = await engine.enqueueRun({ prompt: "echo hi", harness: "shell-script" });
    const { run: child } = await engine.enqueueRun({
      prompt: "echo hi",
      worker: "implementer",
      harness: "shell-script",
      parentRunId: parent.id,
    });

    await engine.executeRun(child.id);

    const [message] = await stateStore.listMailboxMessages(parent.id);
    expect(message).toMatchObject({ kind: "result", fromRunId: child.id });
    expect(message!.body).toContain("MISSING_TOKEN");
  });

  test("fails on any other error thrown while it starts", async () => {
    let updates = 0;
    const { engine, stateStore } = createEngine({
      onRunUpdated: () => {
        // The first update is the enqueue and the second is the move to "running".
        updates += 1;
        if (updates === 2) throw new Error("subscriber broke");
      },
    });

    const { run } = await runInPool(engine, stateStore);

    expect(run).toMatchObject({ status: "failed", errorMessage: "subscriber broke" });
  });
});

test("a run whose agent CLI isn't in the image says which image has it", async () => {
  const { engine, stateStore } = createEngine();
  const { run } = await engine.enqueueRun({ prompt: "exit 127", harness: "shell-script" });
  await engine.executeRun(run.id);

  const finished = await stateStore.getRun(run.id);
  expect(finished?.status).toBe("failed");
  expect(finished?.errorMessage).toContain("is not installed");
  expect(finished?.errorMessage).toContain(DEFAULT_SANDBOX_IMAGE);
});

test("a sandbox's warnings show once, and don't lower the run's score", async () => {
  const warning = { code: "SANDBOX_SIZE_LOWERED", message: "This sandbox gets 2 CPUs instead of 4." };
  class SmallSandboxProvider extends LocalSandboxProvider {
    override async allocate(req: SandboxAllocateRequest) {
      return { ...(await super.allocate(req)), warnings: [warning] };
    }
  }
  const factory = loadSampleFactory();
  const { engine, stateStore } = createEngine({
    factory,
    sandboxProvider: new SmallSandboxProvider({ baseTempDir: createTempDir() }),
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: "unused" } }),
  });
  const { run } = await engine.enqueueRun({ prompt: "echo one", harness: "shell-script" });
  await engine.executeRun(run.id);
  await engine.submitFollowUp(run.id, { content: "echo two" });
  expect(await engine.executeRun(run.id)).toMatchObject({ status: "succeeded" });

  const errors = (await stateStore.listEvents({ runId: run.id }))
    .map((e) => e.event)
    .filter((event) => event.kind === "error" && event.code === warning.code);
  expect(errors).toEqual([{ kind: "error", ...warning, fatal: false }]);

  const [score] = await new ScorerEngine({ stateStore }).scoreRun(factory, run.id);
  expect(score).toMatchObject({ passed: true });
});

describe("the reply after a failed one", () => {
  function createRemote() {
    const root = createTempDir();
    const remote = join(root, "remote.git");
    const teammate = join(root, "teammate");
    mkdirSync(teammate);
    git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
    git(teammate, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(teammate, "app.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n");
    writeFileSync(join(teammate, "old.txt"), "old\n");
    writeFileSync(join(teammate, "logo.bin"), new Uint8Array([0, 1, 2, 3]));
    git(teammate, "add", ".");
    git(teammate, "commit", "--quiet", "-m", "Initial commit");
    git(teammate, "remote", "add", "origin", remote);
    git(teammate, "push", "--quiet", "origin", "main");

    return {
      remote,
      teammate,
      commit(branch: string, script: string) {
        git(teammate, "fetch", "--quiet", "origin");
        git(teammate, "checkout", "--quiet", "-B", branch, `origin/${branch}`);
        const proc = Bun.spawnSync(["sh", "-ec", script], { cwd: teammate });
        if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
        git(teammate, "add", "--all");
        git(teammate, "commit", "--quiet", "-m", "Teammate change");
        git(teammate, "push", "--quiet", "origin", branch);
      },
    };
  }

  /** Starts a run whose first turn changes app.txt, and returns a way to send it replies. */
  async function startRun(options: { push: boolean; firstTurn?: string }) {
    const repo = createRemote();
    const context = createEngine();
    const { engine, stateStore } = context;
    const { run } = await engine.enqueueRun({
      prompt: options.firstTurn ?? "sed -i 's/^two$/two, first turn/' app.txt",
      harness: "shell-script",
      repo: { cloneUrl: repo.remote, baseBranch: "main", autoCreatePr: options.push },
    });
    const first = await engine.executeRun(run.id);
    expect(first.status).toBe("succeeded");
    expect(Boolean(first.gitOutcome?.pushed)).toBe(options.push);

    return {
      ...context,
      repo,
      runId: run.id,
      branch: `specfoundry/${run.id}`,
      async reply(script: string) {
        const before = (await stateStore.listEvents({ runId: run.id })).length;
        await engine.submitFollowUp(run.id, { content: script });
        const finished = await engine.executeRun(run.id);
        const events = (await stateStore.listEvents({ runId: run.id })).slice(before);
        const output = events
          .flatMap((e) => (e.event.kind === "assistant_text" ? [e.event.text] : []))
          .join("\n");
        return { run: finished, events: events.map((e) => e.event), output };
      },
    };
  }

  test("starts with the failed reply's work after an earlier turn was pushed", async () => {
    const { reply, repo, branch } = await startRun({ push: true });

    const failed = await reply("sed -i 's/^seven$/seven, second turn/' app.txt; exit 1");
    expect(failed.run.status).toBe("failed");

    const next = await reply("cat app.txt; git status --porcelain -- app.txt");
    expect(next.run.status).toBe("succeeded");
    expect(next.output).toContain("two, first turn");
    expect(next.output).toContain("seven, second turn");
    expect(next.output).toContain(" M app.txt");
    expect(git(repo.remote, "show", `${branch}:app.txt`)).toContain("seven, second turn");
  });

  test("keeps every kind of change", async () => {
    const { reply } = await startRun({ push: true });

    await reply(
      [
        "sed -i 's/^two, first turn$/two, second turn/' app.txt",
        "rm old.txt",
        "printf '\\000\\011\\011' > logo.bin",
        "printf 'caf\\351\\n' > latin1.txt",
        "printf 'new\\n' > 'café notes.txt'",
        "printf '#!/bin/sh\\necho ran\\n' > run.sh; chmod +x run.sh",
        "git add latin1.txt",
        "exit 1",
      ].join("\n"),
    );

    const next = await reply(
      [
        "sed -n 2p app.txt",
        "test ! -e old.txt && echo deleted",
        "od -An -tx1 logo.bin",
        "od -An -tx1 latin1.txt",
        "cat 'café notes.txt'",
        "./run.sh",
      ].join("\n"),
    );
    expect(next.run.status).toBe("succeeded");
    expect(next.output.split("\n").map((l) => l.trim())).toEqual([
      "two, second turn",
      "deleted",
      "00 09 09",
      "63 61 66 e9 0a",
      "new",
      "ran",
    ]);
  });

  test("keeps work the agent committed but didn't push", async () => {
    const { reply } = await startRun({ push: true });

    await reply(
      [
        "sed -i 's/^two, first turn$/two, committed/' app.txt",
        "git -c user.name=A -c user.email=a@example.com -c commit.gpgsign=false commit -qam wip",
        "sed -i 's/^seven$/seven, uncommitted/' app.txt",
        "exit 1",
      ].join("\n"),
    );

    const next = await reply("cat app.txt");
    expect(next.output).toContain("two, committed");
    expect(next.output).toContain("seven, uncommitted");
  });

  test("keeps a teammate's commit to the same branch", async () => {
    const { reply, repo, branch } = await startRun({
      push: true,
      firstTurn: "sed -i 's/^two$/two, first turn/' app.txt; echo draft > notes.txt",
    });

    await reply("sed -i 's/^seven$/seven, second turn/' app.txt; exit 1");
    repo.commit(branch, "echo reviewed > notes.txt; echo teammate > teammate.txt");

    const next = await reply("cat app.txt notes.txt teammate.txt");
    expect(next.run.status).toBe("succeeded");
    expect(next.output).toContain("seven, second turn");
    expect(next.output).toContain("reviewed\nteammate");
  });

  test("picks up new work on main when nothing was pushed", async () => {
    const { reply, repo } = await startRun({ push: false });

    await reply("sed -i 's/^two, first turn$/two, second turn/' app.txt; exit 1");
    repo.commit("main", "sed -i 's/^eight$/eight, teammate/' app.txt");

    const next = await reply("cat app.txt");
    expect(next.output).toContain("two, second turn");
    expect(next.output).toContain("eight, teammate");
  });

  test("goes back to where the agent left off when main conflicts with its work", async () => {
    const { reply, repo, engine, runId } = await startRun({ push: false });

    await reply("sed -i 's/^two, first turn$/two, second turn/' app.txt; exit 1");
    repo.commit("main", "sed -i 's/^two$/two, teammate/' app.txt; echo more > teammate.txt");

    const next = await reply("cat app.txt");
    expect(next.run.status).toBe("succeeded");
    expect(next.output).toContain("two, second turn");
    expect(next.output).not.toContain("<<<<");

    const again = await reply("cat app.txt; ls");
    expect(again.output).toContain("two, second turn");
    expect((await engine.getRunDiff(runId))!.unifiedDiff).not.toContain("teammate.txt");
  });

  test("works after the pull request was merged and its branch deleted", async () => {
    const { reply, repo, branch } = await startRun({ push: true });

    await reply("sed -i 's/^seven$/seven, second turn/' app.txt");
    await reply("sed -i 's/^four$/four, third turn/' app.txt; exit 1");
    repo.commit("main", `git merge --squash origin/${branch}`);
    git(repo.teammate, "push", "--quiet", "origin", "--delete", branch);
    git(repo.remote, "reflog", "expire", "--expire=now", "--all");
    git(repo.remote, "gc", "--quiet", "--prune=now");

    const next = await reply("cat app.txt");
    expect(next.run.status).toBe("succeeded");
    expect(next.output).toContain("two, first turn");
    expect(next.output).toContain("four, third turn");
    expect(next.output).toContain("seven, second turn");
  });

  test("leaves no trace of the restore in the agent's repository", async () => {
    const { reply } = await startRun({ push: true });
    await reply("sed -i 's/^seven$/seven, second turn/' app.txt; echo new > new.txt; exit 1");

    const next = await reply(
      "git status --porcelain; git log --format=%s; ls .git | grep -c MSG || true; ls -A | grep specfoundry || true",
    );
    expect(next.output.split("\n")).toEqual([
      " M app.txt",
      "?? new.txt",
      expect.stringContaining("first turn"),
      "Initial commit",
      "0",
    ]);
  });

  test("keeps files in a repository the agent created itself", async () => {
    const { engine } = createEngine();
    const { run } = await engine.enqueueRun({
      prompt: [
        "git init --quiet; echo one > tracked.txt; git add tracked.txt",
        "git -c user.name=A -c user.email=a@example.com -c commit.gpgsign=false commit -qm first",
        "echo two >> tracked.txt; echo new > new.txt; exit 1",
      ].join("\n"),
      harness: "shell-script",
    });
    expect((await engine.executeRun(run.id)).errorCode).toBe("HARNESS_EXIT_NONZERO");

    await engine.submitFollowUp(run.id, { content: "cat tracked.txt new.txt | tr '\\n' ' '" });
    const next = await engine.executeRun(run.id);
    expect(next).toMatchObject({ status: "succeeded", outputs: { summary: "one two new " } });
  });

  test("keeps the work when the reply fails without exiting", async () => {
    const provider = new (class extends LocalSandboxProvider {
      override async *execStream(handle: SandboxHandle, req: SandboxExecRequest) {
        yield* super.execStream(handle, req);
        if (req.cmd.at(-1)?.includes("#disconnect")) throw new Error("sandbox disconnected");
      }
    })({ baseTempDir: createTempDir() });
    const repo = createRemote();
    const { engine, stateStore } = createEngine({ sandboxProvider: provider });
    const { run } = await engine.enqueueRun({
      prompt: "echo 'from the lost turn' > notes.txt #disconnect",
      harness: "shell-script",
      repo: { cloneUrl: repo.remote, baseBranch: "main" },
    });

    const failed = await engine.executeRun(run.id);
    expect(failed).toMatchObject({ status: "failed", errorMessage: "sandbox disconnected" });
    expect((await stateStore.listRunMessages(run.id))[0]!.status).toBe("failed");

    await engine.submitFollowUp(run.id, { content: "cat notes.txt" });
    const next = await engine.executeRun(run.id);
    expect(next).toMatchObject({
      status: "succeeded",
      outputs: { summary: "from the lost turn" },
    });
  });

  describe("when the work can't be restored", () => {
    async function editSnapshot(
      context: Awaited<ReturnType<typeof startRun>>,
      edit: (bundle: WorkspaceSnapshotBundle) => void,
    ) {
      const { snapshotKey, bundle } = (await context.engine.getSnapshotBundle(context.runId))!;
      edit(bundle);
      await context.artifactStore.put(
        snapshotKey,
        new TextEncoder().encode(JSON.stringify(bundle)),
      );
      return snapshotKey;
    }

    test("fails with an error, and keeps the snapshot for another try", async () => {
      const context = await startRun({ push: false });
      await context.reply("echo more >> app.txt; exit 1");
      const snapshotKey = await editSnapshot(context, (bundle) => {
        bundle.git!.baseSha = "0123456789012345678901234567890123456789";
        bundle.git!.startSha = undefined;
      });

      const next = await context.reply("echo ran");
      expect(next.run.status).toBe("failed");
      expect(next.run.errorMessage).toContain("Couldn't restore");
      expect(next.output).toBe("");
      expect(next.run.workspaceSnapshotKey).toBe(snapshotKey);
    });

    test("fails when the snapshot is gone", async () => {
      const context = await startRun({ push: false });
      const { snapshotKey } = (await context.engine.getSnapshotBundle(context.runId))!;
      await context.artifactStore.delete(snapshotKey);

      const next = await context.reply("echo ran");
      expect(next.run.status).toBe("failed");
      expect(next.run.errorMessage).toContain("Couldn't restore");
    });

    test("names files that were too large to save", async () => {
      const { reply } = await startRun({
        push: false,
        firstTurn: "head -c 27000000 /dev/zero > big.bin; echo small > small.txt",
      });

      const next = await reply("cat small.txt; test ! -e big.bin");
      expect(next.run.status).toBe("succeeded");
      expect(next.output).toBe("small");
      expect(next.events).toContainEqual(
        expect.objectContaining({
          kind: "error",
          fatal: false,
          message: expect.stringContaining("big.bin"),
        }),
      );
    });
  });

  test("restores snapshots saved by earlier versions", async () => {
    const context = await startRun({ push: true });
    await context.reply(
      "sed -i 's/^two, first turn$/two, second turn/' app.txt; echo new > new.txt; exit 1",
    );
    const { snapshotKey, bundle } = (await context.engine.getSnapshotBundle(context.runId))!;
    const { startSha: _s, restorePatch: _r, unsavedFiles: _u, ...olderGit } = bundle.git!;
    await context.artifactStore.put(
      snapshotKey,
      new TextEncoder().encode(JSON.stringify({ ...bundle, git: olderGit })),
    );

    const next = await context.reply("sed -n 2p app.txt; cat new.txt");
    expect(next.run.status).toBe("succeeded");
    expect(next.output).toBe("two, second turn\nnew");
  });
});
