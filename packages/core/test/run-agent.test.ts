import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { HarnessAdapter, NormalizedEvent, RunRecord } from "@deepagentsdk/factory-protocol";
import { CloudAgentRunEngine } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** Says it uses each model its prompt names, one after another. */
class TalkativeAgent implements HarnessAdapter {
  readonly sessionStatePaths = [];
  constructor(readonly type: string) {}
  buildStagedFiles() {
    return {};
  }
  buildCommand({ prompt }: { prompt: string }) {
    return { cmd: ["sh", "-c", `printf '%s\\n' ${prompt}`], env: {} };
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    const model = line === "silent" ? undefined : line;
    return { kind: "session_init", sessionId: "s1", harnessType: this.type, model };
  }
}

function createServer() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-agent-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const updates: RunRecord[] = [];
  /** Starts the server again on the same database, with this override. */
  const start = (forceHarnessType?: string) =>
    new CloudAgentRunEngine({
      stateStore,
      artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
      sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
      secretProvider: new EnvSecretProvider({ env: { TOKEN: "s3cret-value-123" } }),
      harnesses: { one: new TalkativeAgent("one"), two: new TalkativeAgent("two") },
      forceHarnessType,
      onRunUpdated: (run) => updates.push(run),
    });
  return { start, stateStore, updates };
}

describe("the agent a run records", () => {
  test("keeps the model asked for apart from the one the agent says it uses", async () => {
    const { start, stateStore, updates } = createServer();
    const engine = start("one");
    const { run } = await engine.enqueueRun({ prompt: "model-a-2026", model: "model-a" });
    expect(run).toMatchObject({ harnessType: "one", model: "model-a" });
    expect(run.reportedModel).toBeUndefined();

    await engine.executeRun(run.id);
    expect(await stateStore.getRun(run.id)).toMatchObject({
      status: "succeeded",
      model: "model-a",
      reportedModel: "model-a-2026",
    });
    // Whoever watches the run hears about it while it works.
    expect(updates.some((u) => u.status === "running" && u.reportedModel === "model-a-2026")).toBe(true);
  });

  test("follows an agent that changes its model, and keeps the last one it named", async () => {
    const { start, stateStore } = createServer();
    const engine = start("one");
    const { run } = await engine.enqueueRun({ prompt: "model-a model-b silent" });
    await engine.executeRun(run.id);
    expect((await stateStore.getRun(run.id))!.reportedModel).toBe("model-b");
  });

  test("stays unknown when the agent doesn't say", async () => {
    const { start, stateStore } = createServer();
    const engine = start("one");
    const { run } = await engine.enqueueRun({ prompt: "silent" });
    await engine.executeRun(run.id);
    const saved = (await stateStore.getRun(run.id))!;
    expect(saved.status).toBe("succeeded");
    expect(saved.model).toBeUndefined();
    expect(saved.reportedModel).toBeUndefined();
  });

  test("answers a reply after a restart, though new runs get another one", async () => {
    const { start, stateStore } = createServer();
    const before = start("one");
    const { run } = await before.enqueueRun({ prompt: "model-a", model: "model-a" });
    await before.executeRun(run.id);

    const after = start("two");
    await after.submitFollowUp(run.id, { content: "silent" });
    await after.executeRun(run.id);
    expect(await stateStore.getRun(run.id)).toMatchObject({
      harnessType: "one",
      model: "model-a",
      reportedModel: "model-a",
    });
    const events = await stateStore.listEvents({ runId: run.id });
    const sessions = events.filter(({ event }) => event.kind === "session_init");
    expect(sessions.map(({ event }) => (event as { harnessType?: string }).harnessType)).toEqual([
      "one",
      "one",
    ]);
    expect((await after.enqueueRun({ prompt: "silent" })).run.harnessType).toBe("two");
  });
});
