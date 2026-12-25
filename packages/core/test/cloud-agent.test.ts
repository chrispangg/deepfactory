import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { HarnessAdapter, HarnessCommandSpec, NormalizedEvent } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  GitHubCodeForgeAdapter,
  RunWorkerPool,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr).trim()}`,
    );
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function createSeededBareGitRepo(): { bareRepoPath: string; seedDir: string } {
  const root = createTempDir("deepfactory-git-fixture-");
  const bareRepoPath = join(root, "remote.git");
  const seedDir = join(root, "seed");
  mkdirSync(bareRepoPath, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  runGit(bareRepoPath, ["init", "--bare", "--initial-branch=main"]);
  runGit(seedDir, ["init", "--initial-branch=main"]);
  runGit(seedDir, ["config", "user.name", "Fixture"]);
  runGit(seedDir, ["config", "user.email", "fixture@example.com"]);
  writeFileSync(join(seedDir, "README.md"), "# Demo Repo\nInitial line\n", "utf8");
  runGit(seedDir, ["add", "README.md"]);
  runGit(seedDir, ["commit", "-m", "Initial commit"]);
  runGit(seedDir, ["remote", "add", "origin", bareRepoPath]);
  runGit(seedDir, ["push", "-u", "origin", "main"]);

  return { bareRepoPath, seedDir };
}

/**
 * Real-filesystem test harness that mutates workspace files & persists session state
 * so we can verify git diff capture, snapshot restoration, and --resume continuation.
 */
class WorkspaceMutatingHarness implements HarnessAdapter {
  readonly type = "git-mutator";
  readonly sessionStatePaths = [".mutator-session/state.json"];

  buildStagedFiles() {
    return {};
  }

  buildCommand(req: { prompt: string; resumeSessionId?: string }): HarnessCommandSpec {
    const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const prompt = process.env.TEST_PROMPT || "";
      const resumeId = process.env.TEST_RESUME_ID || "";
      fs.mkdirSync(".mutator-session", { recursive: true });
      const stateFile = ".mutator-session/state.json";
      const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { turns: 0, sessionId: "sess-git-1" };
      prev.turns += 1;
      if (resumeId) prev.resumedFrom = resumeId;
      fs.writeFileSync(stateFile, JSON.stringify(prev), "utf8");

      if (prev.turns === 1) {
        fs.appendFileSync("README.md", "Added by turn 1\\n", "utf8");
        fs.writeFileSync("feature.ts", "export const step = 1;\\n", "utf8");
      } else {
        const existing = fs.existsSync("feature.ts") ? fs.readFileSync("feature.ts", "utf8") : "MISSING";
        fs.writeFileSync("feature.ts", existing + "export const step2 = true;\\n", "utf8");
      }

      console.log(JSON.stringify({ kind: "session_init", harnessType: "git-mutator", sessionId: prev.sessionId }));
      console.log(JSON.stringify({ kind: "assistant_text", text: "Turn " + prev.turns + " done (resumed=" + Boolean(resumeId) + "): " + prompt }));
      console.log(JSON.stringify({ kind: "usage", usage: { inputTokens: 100, outputTokens: 50 } }));
      console.log(JSON.stringify({ kind: "run_completed", status: "succeeded", summary: "Turn " + prev.turns + " complete" }));
    `;
    return {
      cmd: [process.execPath, "-e", script],
      env: {
        TEST_PROMPT: req.prompt,
        ...(req.resumeSessionId ? { TEST_RESUME_ID: req.resumeSessionId } : {}),
      },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return JSON.parse(trimmed) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

class SleepingHarness implements HarnessAdapter {
  readonly type = "sleeper";
  readonly sessionStatePaths: string[] = [];
  buildStagedFiles() {
    return {};
  }
  buildCommand(): HarnessCommandSpec {
    return {
      cmd: [
        process.execPath,
        "-e",
        'console.log(JSON.stringify({kind:"session_init",harnessType:"sleeper",sessionId:"sess-sleep"})); setTimeout(() => {}, 30000);',
      ],
      env: {},
    };
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    try {
      return JSON.parse(line.trim()) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

/** Runs each prompt as a shell script in the workspace, so a test can script exactly what the agent does. */
class ShellScriptHarness implements HarnessAdapter {
  readonly type = "shell-script";
  readonly sessionStatePaths: string[] = [];
  buildStagedFiles() {
    return {};
  }
  buildCommand(req: { prompt: string }): HarnessCommandSpec {
    return { cmd: ["sh", "-ec", req.prompt], env: {} };
  }
  parseOutputLine(): NormalizedEvent | null {
    return null;
  }
}

async function waitForStatus(
  store: SqliteStateStore,
  runId: string,
  expected: string[],
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await store.getRun(runId);
    if (run && expected.includes(run.status)) return run;
    await Bun.sleep(25);
  }
  const latest = await store.getRun(runId);
  throw new Error(
    `Timed out waiting for run '${runId}' to reach [${expected.join(", ")}]; last status='${latest?.status}'`,
  );
}

describe("Cloud Agent Runs (Slices 7 & 8)", () => {
  test("async RunWorkerPool hydrates git repo, captures diff snapshot, and transparently resumes post-completion follow-up", async () => {
    const dir = createTempDir("deepfactory-cloud-run-");
    const { bareRepoPath } = createSeededBareGitRepo();
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });

    const engine = new CloudAgentRunEngine({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses: { "git-mutator": new WorkspaceMutatingHarness() },
      concurrency: 2,
    });
    const pool = new RunWorkerPool({
      engine,
      stateStore,
      pollIntervalMs: 40,
    });
    pool.start();

    try {
      // Turn 1: enqueue async run targeting local git repo (autoCreatePr defaults to false)
      const { run } = await engine.enqueueRun({
        prompt: "Add feature module",
        harness: "git-mutator",
        repo: {
          cloneUrl: bareRepoPath,
          baseBranch: "main",
        },
      });
      expect(run.status).toBe("queued");
      expect(run.repoSpec?.autoCreatePr).toBe(false);

      const done1 = await waitForStatus(stateStore, run.id, ["succeeded", "failed"]);
      expect(done1.status).toBe("succeeded");
      expect(done1.harnessSessionId).toBe("sess-git-1");
      expect(done1.workspaceSnapshotKey).toBeDefined();
      expect(done1.gitOutcome?.pushed).toBe(false);
      expect(done1.gitOutcome?.filesChanged).toBeGreaterThanOrEqual(2);
      expect(done1.usage?.inputTokens).toBe(100);

      const diff1 = await engine.getRunDiff(run.id);
      expect(diff1).not.toBeNull();
      expect(diff1!.unifiedDiff).toContain("Added by turn 1");
      expect(diff1!.untrackedFiles).toContain("feature.ts");

      // Turn 2: submit follow-up AFTER Turn 1 completed & sandbox was released
      await engine.submitFollowUp(run.id, { content: "Extend feature with step2" });
      const done2 = await waitForStatus(stateStore, run.id, ["succeeded", "failed"]);
      expect(done2.status).toBe("succeeded");
      expect(done2.usage?.inputTokens).toBe(200);

      const events = await stateStore.listEvents({ runId: run.id });
      const assistantTexts = events
        .filter((e) => e.event.kind === "assistant_text")
        .map((e) => (e.event.kind === "assistant_text" ? e.event.text : ""));
      expect(assistantTexts).toContain("Turn 1 done (resumed=false): Add feature module");
      expect(assistantTexts).toContain("Turn 2 done (resumed=true): Extend feature with step2");

      // Verify snapshot restored feature.ts from Turn 1 before Turn 2 appended to it
      const snapBytes = await artifactStore.get(done2.workspaceSnapshotKey!);
      const snap = JSON.parse(new TextDecoder().decode(snapBytes!)) as {
        git: { untrackedFiles: Record<string, string> };
      };
      const featureContent = Buffer.from(snap.git.untrackedFiles["feature.ts"]!, "base64").toString(
        "utf8",
      );
      expect(featureContent).toContain("export const step = 1;");
      expect(featureContent).toContain("export const step2 = true;");
    } finally {
      pool.stop();
      stateStore.close();
    }
  });

  test("cancelRun aborts an active long-running sandbox execution promptly", async () => {
    const dir = createTempDir("deepfactory-cloud-cancel-");
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });

    const engine = new CloudAgentRunEngine({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses: { sleeper: new SleepingHarness() },
      concurrency: 1,
    });
    const pool = new RunWorkerPool({ engine, stateStore, pollIntervalMs: 30 });
    pool.start();

    try {
      const { run } = await engine.enqueueRun({
        prompt: "Sleep forever",
        harness: "sleeper",
      });

      await waitForStatus(stateStore, run.id, ["running"]);
      // Give the child process a brief moment to emit session_init
      await Bun.sleep(100);

      const startedCancel = Date.now();
      await engine.cancelRun(run.id);
      const final = await waitForStatus(stateStore, run.id, ["cancelled"]);
      expect(final.status).toBe("cancelled");
      expect(Date.now() - startedCancel).toBeLessThan(3_000);
    } finally {
      pool.stop();
      stateStore.close();
    }
  });

  test("opt-in autoCreatePr pushes branch to remote and creates/updates PR via GitHubCodeForgeAdapter", async () => {
    const dir = createTempDir("deepfactory-cloud-pr-");
    const { bareRepoPath } = createSeededBareGitRepo();
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: { GITHUB_TOKEN: "ghp_test_token" } });

    const githubCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const githubForge = new GitHubCodeForgeAdapter({
      secretProvider,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        githubCalls.push({ method, url, body });

        if (method === "GET" && url.includes("/pulls?")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/pulls")) {
          return new Response(
            JSON.stringify({
              number: 42,
              html_url: "https://github.com/acme/demo/pull/42",
              draft: true,
            }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const engine = new CloudAgentRunEngine({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses: { "git-mutator": new WorkspaceMutatingHarness() },
      codeForges: { github: githubForge },
    });

    try {
      const { run } = await engine.enqueueRun(
        {
          prompt: "Ship feature PR",
          title: "Add feature module",
          harness: "git-mutator",
          repo: {
            codeForge: "github",
            owner: "acme",
            name: "demo",
            cloneUrl: bareRepoPath,
            baseBranch: "main",
            autoCreatePr: true,
            prDraft: true,
          },
        },
        { deferWake: true },
      );

      const final = await engine.executeRun(run.id);
      expect(final.status).toBe("succeeded");
      expect(final.gitOutcome?.pushed).toBe(true);
      expect(final.gitOutcome?.prNumber).toBe(42);
      expect(final.gitOutcome?.prUrl).toBe("https://github.com/acme/demo/pull/42");

      // Verify branch was actually pushed to the bare git remote
      const remoteHeads = runGit(bareRepoPath, ["branch", "--list"]);
      expect(remoteHeads).toContain(`deepfactory/${run.id}`);

      // Verify GitHub PR API call included draft: true
      const postCall = githubCalls.find((c) => c.method === "POST");
      expect(postCall?.body).toMatchObject({
        title: "Add feature module",
        base: "main",
        head: `deepfactory/${run.id}`,
        draft: true,
      });
    } finally {
      stateStore.close();
    }
  });

  describe("when main moves on before a reply", () => {
    async function runThenMoveMainThenReply(reply: string) {
      const dir = createTempDir("deepfactory-cloud-base-");
      const { bareRepoPath, seedDir } = createSeededBareGitRepo();
      const baseSha = runGit(seedDir, ["rev-parse", "HEAD"]);
      const stateStore = new SqliteStateStore(join(dir, "state.db"));
      const engine = new CloudAgentRunEngine({
        stateStore,
        artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
        sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
        secretProvider: new EnvSecretProvider({ env: {} }),
        harnesses: { "shell-script": new ShellScriptHarness() },
      });

      try {
        const { run } = await engine.enqueueRun(
          {
            prompt: "echo 'Added by the run' >> README.md; echo 'export {};' > feature.ts",
            harness: "shell-script",
            repo: { cloneUrl: bareRepoPath, baseBranch: "main", autoCreatePr: true },
          },
          { deferWake: true },
        );
        expect((await engine.executeRun(run.id)).gitOutcome?.pushed).toBe(true);

        writeFileSync(join(seedDir, "teammate.ts"), "export const teammate = true;\n", "utf8");
        runGit(seedDir, ["add", "teammate.ts"]);
        runGit(seedDir, ["commit", "-m", "Teammate change"]);
        runGit(seedDir, ["push", "origin", "main"]);
        const movedMainSha = runGit(seedDir, ["rev-parse", "HEAD"]);

        await engine.submitFollowUp(run.id, { content: reply });
        const done = await engine.executeRun(run.id);
        expect(done.status).toBe("succeeded");

        const diff = (await engine.getRunDiff(run.id))!;
        const changedPaths = [...diff.unifiedDiff.matchAll(/^diff --git a\/(.+) b\/.+$/gm)].map(
          (m) => m[1],
        );
        return { baseSha, movedMainSha, done, diff, changedPaths };
      } finally {
        stateStore.close();
      }
    }

    test("the diff leaves out a teammate's work", async () => {
      const { baseSha, done, diff, changedPaths } = await runThenMoveMainThenReply(
        "echo 'export const step2 = true;' >> feature.ts",
      );

      expect(changedPaths).toEqual(["README.md", "feature.ts"]);
      expect(diff.untrackedFiles).toEqual([]);
      expect(diff.stats).toEqual({ filesChanged: 2, insertions: 3, deletions: 0 });
      expect(diff.baseSha).toBe(baseSha);
      expect(done.gitOutcome).toMatchObject({ baseSha, filesChanged: 2, deletions: 0 });
    });

    test("the diff still leaves it out after the reply merges main into the branch", async () => {
      const { movedMainSha, diff, changedPaths } = await runThenMoveMainThenReply(
        "git -c user.name=Agent -c user.email=agent@example.com merge --no-edit origin/main",
      );

      expect(changedPaths).toEqual(["README.md", "feature.ts"]);
      expect(diff.baseSha).toBe(movedMainSha);
    });
  });

  test("Control Plane /api/v1/runs HTTP & SSE endpoints create, stream, diff, follow-up, and cancel runs", async () => {
    const dir = createTempDir("deepfactory-api-runs-");
    const compiled = compileFactory(SAMPLE_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });
    const eventBus = new ControlPlaneEventBus();
    const harnesses = { mock: new MockHarnessAdapter() };

    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
    });

    const runEngine = new CloudAgentRunEngine({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
      onRunEvent: (runId, event, meta) => {
        eventBus.publish({ type: "event", runId, seq: meta.seq, payload: event });
      },
      onRunUpdated: (run) => {
        eventBus.publish({ type: "run_updated", runId: run.id, payload: run });
      },
    });

    const handler = createControlPlaneHandler({
      factory: compiled.factory,
      stateStore,
      orchestrator,
      runEngine,
      secretProvider,
      eventBus,
    });

    try {
      // 1. POST /api/v1/runs?sync=true executes immediately
      const createRes = await handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Audit error handling", harness: "mock" }),
        }),
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { run: { id: string; status: string } };
      expect(created.run.status).toBe("succeeded");

      // 2. GET /api/v1/runs lists standalone runs
      const listRes = await handler(new Request("http://localhost/api/v1/runs?standalone=true"));
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { runs: Array<{ id: string }> };
      expect(listed.runs.map((r) => r.id)).toContain(created.run.id);

      // 3. GET /api/v1/runs/:id returns run + messages + eventsCount
      const detailRes = await handler(
        new Request(`http://localhost/api/v1/runs/${created.run.id}`),
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        run: { id: string };
        messages: Array<{ seq: number }>;
        eventsCount: number;
      };
      expect(detail.messages).toHaveLength(1);
      expect(detail.eventsCount).toBeGreaterThan(0);

      // 4. GET /api/v1/runs/:id/stream replays persisted events via SSE
      const streamRes = await handler(
        new Request(`http://localhost/api/v1/runs/${created.run.id}/stream`),
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      expect(firstChunk).toContain("event: connected");
      await reader.cancel();

      // 5. POST /api/v1/runs/:id/followups?sync=true transparently resumes
      const followRes = await handler(
        new Request(`http://localhost/api/v1/runs/${created.run.id}/followups?sync=true`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "Also check retries" }),
        }),
      );
      expect(followRes.status).toBe(200);
      const followPayload = (await followRes.json()) as {
        run: { status: string };
        messages: Array<{ seq: number }>;
      };
      expect(followPayload.run.status).toBe("succeeded");
      expect(followPayload.messages).toHaveLength(2);

      // 6. POST /api/v1/runs/:id/cancel on an async queued run transitions it to cancelled
      const queuedRes = await handler(
        new Request("http://localhost/api/v1/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Queued run to cancel", harness: "mock" }),
        }),
      );
      expect(queuedRes.status).toBe(202);
      const queued = (await queuedRes.json()) as { run: { id: string; status: string } };
      expect(queued.run.status).toBe("queued");

      const cancelRes = await handler(
        new Request(`http://localhost/api/v1/runs/${queued.run.id}/cancel`, { method: "POST" }),
      );
      expect(cancelRes.status).toBe(202);
      const cancelled = (await cancelRes.json()) as { run: { status: string } };
      expect(cancelled.run.status).toBe("cancelled");
    } finally {
      stateStore.close();
    }
  });
});
