import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  type ControlPlaneAuthConfig,
} from "@deepagentsdk/factory-core";
import { runCli, type CliIo } from "../src/cli.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createTestServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  secrets?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-factory-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: opts?.secrets ?? {} });
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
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
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    onEvent: (blueprintRunId, event, meta) => {
      eventBus.publish({
        type: "event",
        blueprintRunId,
        ...(meta.runId ? { runId: meta.runId } : {}),
        payload: event,
      });
    },
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
    auth: opts?.auth,
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handler(req),
  });
  cleanups.push(() => server.stop(true));
  return {
    dir,
    url: `http://127.0.0.1:${server.port}`,
    stateStore,
    artifactStore,
    factory: compiled.factory,
  };
}

async function captureCli(
  argv: string[],
  options: { env?: Record<string, string | undefined>; io?: Partial<CliIo> } = {},
) {
  let stdout = "";
  let stderr = "";
  const bytes: number[] = [];
  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(options.env ?? {})) {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const code = await runCli(argv, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      ...options.io,
    });
    return { code, stdout, stderr, bytes };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

async function spawnCliWithStdin(
  argv: string[],
  stdin: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = resolve(import.meta.dir, "../src/index.ts");
  const proc = Bun.spawn([process.execPath, cli, ...argv], {
    cwd: SAMPLE_FACTORY,
    env: {
      ...process.env,
      DEEPFACTORY_SERVER_URL: "",
      DEEPFACTORY_API_TOKEN: "",
      DEEPFACTORY_FACTORY: "",
      HOME: join(tmpdir(), "deepfactory-no-home"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function serverArgs(url: string, token?: string): string[] {
  return ["--server", url, ...(token ? ["--token", token] : [])];
}

function errorJson(result: { stderr: string }): Record<string, unknown> {
  const lines = result.stderr.trim().split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

describe("Ticket 5: Factory commands", () => {
  test("factory create/list/show/update/message/status, --if-not-exists, resolution, and next commands", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url), "--format", "json"];

    const empty = await captureCli(["factory", "list", ...base]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual([]);

    const created = await captureCli([
      "factory",
      "create",
      "--name",
      "Alpha",
      "--goal",
      "Ship safely",
      "--repo",
      "acme/shop",
      "--repo",
      "gitlab:team/svc",
      "--idempotency-key",
      "factory-create-1",
      ...base,
    ]);
    expect(created.code).toBe(0);
    const createdJson = JSON.parse(created.stdout) as {
      factory: { id: string; name: string; repos: Array<Record<string, unknown>> };
      existing: boolean;
      nextCommands: string[];
    };
    expect(createdJson.existing).toBe(false);
    expect(createdJson.factory.repos).toEqual([
      { codeForge: "github", owner: "acme", name: "shop" },
      { codeForge: "gitlab", owner: "team", name: "svc" },
    ]);
    expect(createdJson.nextCommands).toContain(`deepfactory factory show ${createdJson.factory.id}`);
    const alphaId = createdJson.factory.id;

    const replay = await captureCli([
      "factory",
      "create",
      "--name",
      "Alpha",
      "--goal",
      "Ship safely",
      "--repo",
      "acme/shop",
      "--repo",
      "gitlab:team/svc",
      "--idempotency-key",
      "factory-create-1",
      ...base,
    ]);
    expect(replay.code).toBe(0);
    expect((JSON.parse(replay.stdout) as { factory: { id: string } }).factory.id).toBe(alphaId);

    const ifNotExists = await captureCli([
      "factory",
      "create",
      "--name",
      "Alpha",
      "--if-not-exists",
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(ifNotExists.code).toBe(0);
    expect(JSON.parse(ifNotExists.stdout)).toMatchObject({
      factory: { id: alphaId },
      existing: true,
    });

    const second = await captureCli(["factory", "create", "--name", "Beta", ...base]);
    expect(second.code).toBe(0);
    const betaId = (JSON.parse(second.stdout) as { factory: { id: string } }).factory.id;

    const list = await captureCli(["factory", "list", ...serverArgs(server.url), "--format", "json"]);
    expect(list.code).toBe(0);
    const factories = JSON.parse(list.stdout) as Array<{ id: string; name: string; repoCount: number }>;
    expect(factories.map((f) => f.name).sort()).toEqual(["Alpha", "Beta"]);
    expect(factories.find((f) => f.id === alphaId)?.repoCount).toBe(2);
    const listText = await captureCli(["factory", "list", ...serverArgs(server.url)]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("Alpha");
    expect(listText.stdout).toContain(alphaId);

    const ambiguous = await captureCli(["task", "list", ...serverArgs(server.url), "--exit-codes=agent"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("Multiple factories are accessible");
    expect(ambiguous.stderr).toContain(alphaId);
    expect(ambiguous.stderr).toContain("factory list");

    const envResolved = await captureCli(
      ["factory", "show", "--format", "json", "--server", server.url],
      { env: { DEEPFACTORY_FACTORY: "Alpha" } },
    );
    expect(envResolved.code).toBe(0);
    expect(JSON.parse(envResolved.stdout)).toMatchObject({
      factory: { id: alphaId, name: "Alpha" },
      counts: { repoCount: 2 },
    });

    const updated = await captureCli([
      "factory",
      "update",
      alphaId,
      "--goal",
      "Ship even safer",
      "--add-repo",
      "github:acme/extra",
      "--remove-repo",
      "acme/shop",
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(updated.code).toBe(0);
    const updatedJson = JSON.parse(updated.stdout) as {
      factory: { version: number; goal: string; repos: Array<{ owner?: string; name?: string }> };
    };
    expect(updatedJson.factory.goal).toBe("Ship even safer");
    expect(updatedJson.factory.repos.map((r) => r.name)).toEqual(["svc", "extra"]);

    // Stale expected-version conflict in agent mode shows the current version and retry command.
    const conflict = await captureCli([
      "factory",
      "update",
      alphaId,
      "--name",
      "Alpha Renamed",
      "--expected-version",
      "0",
      ...serverArgs(server.url),
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(conflict.code).toBe(4);
    const conflictError = errorJson(conflict);
    expect(String(conflictError.error)).toContain("Current version: 1");
    expect(String(conflictError.nextCommand)).toContain("--expected-version 1");

    const message = await captureCli([
      "factory",
      "message",
      alphaId,
      "Please focus on retries",
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(message.code).toBe(0);
    expect(JSON.parse(message.stdout)).toMatchObject({
      message: { seq: 1, content: "Please focus on retries" },
      event: { kind: "user_message" },
    });

    const shown = await captureCli([
      "factory",
      "show",
      alphaId,
      "--messages",
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      factory: { id: alphaId },
      counts: { repoCount: 2 },
      messages: [expect.objectContaining({ content: "Please focus on retries" })],
    });

    const archived = await captureCli([
      "factory",
      "update",
      alphaId,
      "--status",
      "archived",
      "--expected-version",
      "1",
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(archived.code).toBe(0);
    expect((JSON.parse(archived.stdout) as { factory: { status: string } }).factory.status).toBe("archived");

    const status = await captureCli(["factory", "status", alphaId, ...serverArgs(server.url), "--format", "json"]);
    expect(status.code).toBe(0);
    const statusJson = JSON.parse(status.stdout) as {
      factory: { id: string };
      counts: { tasks: Record<string, number> };
      nextCommands: string[];
      library: { available: boolean; documentCount?: number };
    };
    expect(statusJson.factory.id).toBe(alphaId);
    expect(statusJson.counts.tasks).toMatchObject({ total: expect.anything() });
    expect(statusJson.library).toEqual({ available: true, documentCount: 0 });
    expect(statusJson.nextCommands).toContain(`deepfactory inbox --factory ${alphaId}`);

    // Exact-name ambiguity lists IDs and asks for an ID.
    const now = new Date().toISOString();
    await server.stateStore.createFactory({
      id: "ws-dup-1",
      name: "Duplicate",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await server.stateStore.createFactory({
      id: "ws-dup-2",
      name: "Duplicate",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const duplicate = await captureCli([
      "factory",
      "show",
      "Duplicate",
      "--server",
      server.url,
      "--exit-codes=agent",
    ]);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain("ws-dup-1");
    expect(duplicate.stderr).toContain("ws-dup-2");
    expect(duplicate.stderr).toContain("--factory <id>");

    const explicitId = await captureCli([
      "factory",
      "show",
      "--factory",
      "ws-dup-1",
      "--server",
      server.url,
      "--format",
      "json",
    ]);
    expect(explicitId.code).toBe(0);
    expect((JSON.parse(explicitId.stdout) as { factory: { id: string } }).factory.id).toBe("ws-dup-1");

    // The beta factory is still listed independently.
    expect(betaId).toStartWith("ws-");
  }, 30_000);
});

describe("Ticket 5: Task commands and default non-triggering creation", () => {
  test("task CRUD, --start kind inference/incompatibility, links/PRs, filters, conflict/delete", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url), "--format", "json"];
    const createdFactory = await captureCli(["factory", "create", "--name", "Docs", ...base]);
    const factoryId = (JSON.parse(createdFactory.stdout) as { factory: { id: string } }).factory.id;
    const factoryArgs = ["--factory", factoryId];

    const empty = await captureCli(["task", "list", ...factoryArgs, ...base]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual([]);

    // No --start: creates only the Task; no Run or Blueprint is triggered.
    const plain = await captureCli([
      "task",
      "create",
      "Plain task",
      "--description",
      "A board-only task",
      "--priority",
      "high",
      "--tag",
      "backend",
      "--tag",
      "v1",
      "--pr-url",
      "https://github.com/acme/shop/pull/1",
      ...factoryArgs,
      ...base,
    ]);
    expect(plain.code).toBe(0);
    const plainJson = JSON.parse(plain.stdout) as {
      task: { id: string; taskKey: string; linkedRunIds: string[]; prRefs: Array<{ url: string }> };
      nextCommands: string[];
    };
    expect(plainJson.task.taskKey).toBe("DF-1");
    expect(plainJson.task.linkedRunIds).toEqual([]);
    expect(plainJson.task.prRefs).toEqual([{ url: "https://github.com/acme/shop/pull/1" }]);
    expect(await server.stateStore.listRuns({ factoryId })).toHaveLength(0);
    expect(await server.stateStore.listBlueprintRunsForFactory(factoryId)).toHaveLength(0);

    // Start-only flags without --start are rejected clearly.
    const rejected = await captureCli([
      "task",
      "create",
      "Should not start",
      "--worker",
      "implementer",
      ...factoryArgs,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("--start");
    expect(rejected.stderr).toContain("task start");

    // Incompatible flags for an agent start are rejected.
    const incompatible = await captureCli([
      "task",
      "create",
      "Bad combo",
      "--start",
      "--kind",
      "agent",
      "--start-stage",
      "spec",
      ...factoryArgs,
      ...base,
    ]);
    expect(incompatible.code).toBe(1);
    expect(incompatible.stderr).toContain("--start-stage");

    // Default --start kind is blueprint.
    const bpStarted = await captureCli([
      "task",
      "create",
      "Blueprint task",
      "--start",
      "--prompt",
      "Add database schema migration for preferences",
      ...factoryArgs,
      ...base,
    ]);
    expect(bpStarted.code).toBe(0);
    const bpJson = JSON.parse(bpStarted.stdout) as {
      task: { id: string; taskKey: string; status: string; linkedRunIds: string[] };
      run: { id: string; kind: string; status: string };
      nextCommands: string[];
    };
    expect(bpJson.run.kind).toBe("blueprint");
    expect(bpJson.task.linkedRunIds).toContain(bpJson.run.id);
    expect(bpJson.nextCommands).toContain(`deepfactory runs follow ${bpJson.run.id}`);
    await waitUntil(async () => {
      const run = await server.stateStore.getBlueprintRun(bpJson.run.id);
      return run?.status === "waiting_on_gate";
    });

    // --worker implies agent kind.
    const agentStarted = await captureCli([
      "task",
      "create",
      "Agent task",
      "--start",
      "--worker",
      "implementer",
      "--harness",
      "mock",
      ...factoryArgs,
      ...base,
    ]);
    expect(agentStarted.code).toBe(0);
    const agentJson = JSON.parse(agentStarted.stdout) as {
      task: { id: string; linkedRunIds: string[] };
      run: { id: string; kind: string; status: string };
    };
    expect(agentJson.run.kind).toBe("agent");
    expect(agentJson.task.linkedRunIds).toContain(agentJson.run.id);

    // Task show --with-runs includes both kinds; list filters work.
    const shown = await captureCli([
      "task",
      "show",
      bpJson.task.taskKey,
      "--with-runs",
      ...factoryArgs,
      ...base,
    ]);
    expect(shown.code).toBe(0);
    const shownJson = JSON.parse(shown.stdout) as {
      task: { taskKey: string };
      runs: Array<{ id: string; kind: string }>;
    };
    expect(shownJson.task.taskKey).toBe(bpJson.task.taskKey);
    expect(shownJson.runs[0]).toMatchObject({ id: bpJson.run.id, kind: "blueprint" });

    const taskText = await captureCli(["task", "list", ...factoryArgs, ...serverArgs(server.url)]);
    expect(taskText.code).toBe(0);
    expect(taskText.stdout).toContain("DF-1");
    expect(taskText.stdout).toContain("Plain task");
    const showText = await captureCli([
      "task",
      "show",
      plainJson.task.taskKey,
      ...factoryArgs,
      ...serverArgs(server.url),
    ]);
    expect(showText.code).toBe(0);
    expect(showText.stdout).toContain(`Task ${plainJson.task.taskKey}`);

    const highPriority = await captureCli([
      "task",
      "list",
      "--priority",
      "high",
      "--tag",
      "backend",
      ...factoryArgs,
      ...base,
    ]);
    expect(highPriority.code).toBe(0);
    expect((JSON.parse(highPriority.stdout) as Array<{ taskKey: string }>).map((t) => t.taskKey)).toEqual(["DF-1"]);

    const noMatch = await captureCli([
      "task",
      "list",
      "--status",
      "done",
      ...factoryArgs,
      ...base,
    ]);
    expect(noMatch.code).toBe(0);
    expect(JSON.parse(noMatch.stdout)).toEqual([]);

    // Cursor pagination and notice on task list.
    const page1 = await captureCli(["task", "list", "--limit", "1", ...factoryArgs, ...serverArgs(server.url), "--format", "json"]);
    expect(page1.code).toBe(0);
    expect(JSON.parse(page1.stdout)).toHaveLength(1);
    const noticeLines = page1.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const notice = noticeLines.at(-1)!;
    expect(notice).toMatchObject({ notice: "more_results" });
    const page2 = await captureCli([
      "task",
      "list",
      "--limit",
      "1",
      "--cursor",
      String(notice.nextCursor),
      ...factoryArgs,
      ...base,
    ]);
    expect(page2.code).toBe(0);
    expect(JSON.parse(page2.stdout)).toHaveLength(1);

    // Update with expectedVersion and conflict retry hint.
    const updated = await captureCli([
      "task",
      "update",
      plainJson.task.taskKey,
      "--status",
      "needs_you",
      "--notes",
      "Waiting on human",
      "--clear-tags",
      "--expected-version",
      "0",
      ...factoryArgs,
      ...base,
    ]);
    expect(updated.code).toBe(0);
    const updatedJson = JSON.parse(updated.stdout) as { task: { status: string; tags: string[] } };
    expect(updatedJson.task).toMatchObject({ status: "needs_you", tags: [] });

    const conflict = await captureCli([
      "task",
      "update",
      plainJson.task.taskKey,
      "--priority",
      "urgent",
      "--expected-version",
      "0",
      ...factoryArgs,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(conflict.code).toBe(4);
    const conflictError = errorJson(conflict);
    expect(String(conflictError.error)).toContain("Current version: 1");
    expect(String(conflictError.nextCommand)).toContain("--expected-version 1");

    // Link multiple runs and PRs, dedupe PRs, then unlink/remove.
    const linked = await captureCli([
      "task",
      "link-run",
      plainJson.task.taskKey,
      agentJson.run.id,
      ...factoryArgs,
      ...base,
    ]);
    expect(linked.code).toBe(0);
    const linkedJson = JSON.parse(linked.stdout) as {
      task: { linkedRunIds: string[] };
      changed: boolean;
    };
    expect(linkedJson.changed).toBe(true);
    expect(linkedJson.task.linkedRunIds).toContain(agentJson.run.id);

    const linkedBp = await captureCli([
      "task",
      "link-run",
      plainJson.task.id,
      bpJson.run.id,
      ...factoryArgs,
      ...base,
    ]);
    expect(linkedBp.code).toBe(0);
    expect((JSON.parse(linkedBp.stdout) as { task: { linkedRunIds: string[] } }).task.linkedRunIds).toEqual([
      agentJson.run.id,
      bpJson.run.id,
    ]);

    const taskRuns = await captureCli(["task", "runs", plainJson.task.taskKey, ...factoryArgs, ...base]);
    expect(taskRuns.code).toBe(0);
    const taskRunsJson = JSON.parse(taskRuns.stdout) as Array<{ id: string; kind: string }>;
    expect(taskRunsJson.map((r) => r.kind).sort()).toEqual(["agent", "blueprint"]);

    const addedPr = await captureCli([
      "task",
      "add-pr",
      plainJson.task.taskKey,
      "https://github.com/acme/shop/pull/2",
      "--number",
      "2",
      "--state",
      "open",
      ...factoryArgs,
      ...base,
    ]);
    expect(addedPr.code).toBe(0);
    const addedPrJson = JSON.parse(addedPr.stdout) as { task: { prRefs: Array<{ url: string; number?: number }> } };
    expect(addedPrJson.task.prRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: "https://github.com/acme/shop/pull/2", number: 2 }),
      ]),
    );
    const dupPr = await captureCli([
      "task",
      "add-pr",
      plainJson.task.taskKey,
      "https://github.com/acme/shop/pull/2",
      "--state",
      "draft",
      ...factoryArgs,
      ...base,
    ]);
    expect(dupPr.code).toBe(0);
    const dupPrJson = JSON.parse(dupPr.stdout) as {
      task: { prRefs: Array<{ url: string }> };
      changed: boolean;
    };
    expect(dupPrJson.task.prRefs.filter((pr) => pr.url.endsWith("/pull/2"))).toHaveLength(1);
    expect(dupPrJson.changed).toBe(true);

    const removedPr = await captureCli([
      "task",
      "remove-pr",
      plainJson.task.taskKey,
      "https://github.com/acme/shop/pull/1",
      ...factoryArgs,
      ...base,
    ]);
    expect(removedPr.code).toBe(0);
    expect((JSON.parse(removedPr.stdout) as { task: { prRefs: Array<{ url: string }> } }).task.prRefs.map((p) => p.url)).not.toContain(
      "https://github.com/acme/shop/pull/1",
    );

    const unlinked = await captureCli([
      "task",
      "unlink-run",
      plainJson.task.taskKey,
      bpJson.run.id,
      ...factoryArgs,
      ...base,
    ]);
    expect(unlinked.code).toBe(0);
    expect((JSON.parse(unlinked.stdout) as { task: { linkedRunIds: string[] } }).task.linkedRunIds).not.toContain(bpJson.run.id);

    // task start on an existing Task, and refusal for a cancelled Task.
    const fresh = await captureCli(["task", "create", "Fresh task", ...factoryArgs, ...base]);
    const freshKey = (JSON.parse(fresh.stdout) as { task: { taskKey: string } }).task.taskKey;
    const started = await captureCli([
      "task",
      "start",
      freshKey,
      "--kind",
      "blueprint",
      "--prompt",
      "Start from an existing task",
      ...factoryArgs,
      ...base,
    ]);
    expect(started.code).toBe(0);
    const startedJson = JSON.parse(started.stdout) as { run: { id: string; kind: string; status: string } };
    expect(startedJson.run.kind).toBe("blueprint");
    expect(startedJson.run.status).toBe("queued");
    await captureCli([
      "task",
      "update",
      freshKey,
      "--status",
      "cancelled",
      ...factoryArgs,
      ...base,
    ]);
    const refused = await captureCli([
      "task",
      "start",
      freshKey,
      ...factoryArgs,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain("cancelled");
    expect(refused.stderr).toContain("TASK_CANCELLED");

    // Destructive delete refuses without --yes on a non-TTY and leaves the Task intact.
    const noYes = await captureCli([
      "task",
      "delete",
      plainJson.task.taskKey,
      ...factoryArgs,
      ...base,
    ]);
    expect(noYes.code).toBe(1);
    expect(noYes.stderr).toContain("Refusing to delete task");
    expect(noYes.stderr).toContain("--yes");
    expect(await server.stateStore.getTask(factoryId, plainJson.task.id)).not.toBeNull();

    const deleted = await captureCli([
      "task",
      "delete",
      plainJson.task.taskKey,
      "--yes",
      ...factoryArgs,
      ...base,
    ]);
    expect(deleted.code).toBe(0);
    expect(JSON.parse(deleted.stdout)).toMatchObject({ deleted: true, runsRemain: true });
    expect(await server.stateStore.getTask(factoryId, plainJson.task.id)).toBeNull();
    expect(await server.stateStore.getBlueprintRun(bpJson.run.id)).not.toBeNull();
  }, 30_000);
});

describe("Ticket 5: Unified runs, Blueprint wrappers, and legacy shims", () => {
  test("runs list/show/start/follow/events/diff/followup/cancel/retry/score and blueprint wrappers", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url), "--format", "json"];
    const createdFactory = await captureCli(["factory", "create", "--name", "Runs", ...base]);
    const factoryId = (JSON.parse(createdFactory.stdout) as { factory: { id: string } }).factory.id;
    const factoryArgs = ["--factory", factoryId];

    const emptyList = await captureCli(["runs", "list", ...factoryArgs, ...base]);
    expect(emptyList.code).toBe(0);
    expect(JSON.parse(emptyList.stdout)).toEqual([]);

    // Start a standalone agent run (default kind agent).
    const startedAgent = await captureCli([
      "runs",
      "start",
      "--prompt",
      "Standalone audit",
      "--harness",
      "mock",
      ...factoryArgs,
      ...base,
    ]);
    expect(startedAgent.code).toBe(0);
    const startedAgentJson = JSON.parse(startedAgent.stdout) as {
      run: { id: string; status: string };
      kind: string;
      nextCommands: string[];
    };
    expect(startedAgentJson.kind).toBe("agent");
    expect(startedAgentJson.nextCommands).toContain(`deepfactory runs follow ${startedAgentJson.run.id}`);

    // Start a Blueprint run via runs start + task.
    const bpStarted = await captureCli([
      "runs",
      "start",
      "--kind",
      "blueprint",
      "--prompt",
      "Add database schema migration for preferences",
      ...factoryArgs,
      ...base,
    ]);
    expect(bpStarted.code).toBe(0);
    const bpJson = JSON.parse(bpStarted.stdout) as { run: { id: string; status: string }; kind: string };
    expect(bpJson.kind).toBe("blueprint");
    await waitUntil(async () => {
      const run = await server.stateStore.getBlueprintRun(bpJson.run.id);
      return run?.status === "waiting_on_gate";
    });

    // runs start with --task uses the task description/title when --prompt is omitted.
    const taskCreated = await captureCli([
      "task",
      "create",
      "Task-backed run",
      "--description",
      "Run from task prompt",
      ...factoryArgs,
      ...base,
    ]);
    const taskKey = (JSON.parse(taskCreated.stdout) as { task: { taskKey: string } }).task.taskKey;
    const taskStart = await captureCli([
      "runs",
      "start",
      "--task",
      taskKey,
      "--kind",
      "agent",
      "--harness",
      "mock",
      ...factoryArgs,
      ...base,
    ]);
    expect(taskStart.code).toBe(0);
    const taskStartJson = JSON.parse(taskStart.stdout) as { run: { id: string; kind?: string } };
    const storedTask = await server.stateStore.getTask(factoryId, taskKey);
    expect(storedTask?.linkedRunIds).toContain(taskStartJson.run.id);

    const listed = await captureCli(["runs", "list", ...factoryArgs, ...base]);
    expect(listed.code).toBe(0);
    const listedJson = JSON.parse(listed.stdout) as Array<{ id: string; kind: string; status: string }>;
    expect(listedJson.map((r) => r.kind).sort()).toEqual(["agent", "agent", "blueprint"]);
    const listedText = await captureCli(["runs", "list", ...factoryArgs, ...serverArgs(server.url)]);
    expect(listedText.code).toBe(0);
    expect(listedText.stdout).toContain("[agent:");
    const runsPage1 = await captureCli([
      "runs",
      "list",
      "--limit",
      "2",
      ...factoryArgs,
      ...base,
    ]);
    expect(runsPage1.code).toBe(0);
    expect(JSON.parse(runsPage1.stdout)).toHaveLength(2);
    const runsNotice = JSON.parse(runsPage1.stderr.trim().split("\n").at(-1)!) as {
      notice: string;
      nextCursor: string;
    };
    expect(runsNotice.notice).toBe("more_results");
    const runsPage2 = await captureCli([
      "runs",
      "list",
      "--limit",
      "2",
      "--cursor",
      runsNotice.nextCursor,
      ...factoryArgs,
      ...base,
    ]);
    expect(runsPage2.code).toBe(0);
    expect(JSON.parse(runsPage2.stdout)).toHaveLength(1);
    const runsJq = await captureCli([
      "runs",
      "list",
      ...factoryArgs,
      ...serverArgs(server.url),
      "--jq",
      ".[].id",
    ]);
    expect(runsJq.code).toBe(0);
    expect(runsJq.stdout).toContain(listedJson[0]!.id);

    const blueprints = await captureCli(["blueprint", "list", ...factoryArgs, ...base]);
    expect(blueprints.code).toBe(0);
    const blueprintList = JSON.parse(blueprints.stdout) as Array<{ id: string; kind: string }>;
    expect(blueprintList.map((r) => r.id)).toEqual([bpJson.run.id]);

    const blueprintOnly = await captureCli(["runs", "list", "--kind", "blueprint", ...factoryArgs, ...base]);
    expect(blueprintOnly.code).toBe(0);
    expect((JSON.parse(blueprintOnly.stdout) as Array<{ id: string }>).map((r) => r.id)).toEqual([bpJson.run.id]);

    const taskLinked = await captureCli(["runs", "list", "--task", taskKey, ...factoryArgs, ...base]);
    expect(taskLinked.code).toBe(0);
    expect((JSON.parse(taskLinked.stdout) as Array<{ id: string }>).map((r) => r.id)).toEqual([taskStartJson.run.id]);

    const showAgentText = await captureCli(["runs", "show", startedAgentJson.run.id, ...serverArgs(server.url)]);
    expect(showAgentText.code).toBe(0);
    expect(showAgentText.stdout).toContain(`Run ${startedAgentJson.run.id} [agent]`);
    const showAgent = await captureCli(["runs", "show", startedAgentJson.run.id, ...base]);
    expect(showAgent.code).toBe(0);
    expect(JSON.parse(showAgent.stdout)).toMatchObject({
      kind: "agent",
      run: { id: startedAgentJson.run.id, kind: "agent" },
      nextCommands: expect.arrayContaining([`deepfactory runs follow ${startedAgentJson.run.id}`]),
    });

    const showBp = await captureCli(["runs", "show", bpJson.run.id, ...base]);
    expect(showBp.code).toBe(0);
    expect(JSON.parse(showBp.stdout)).toMatchObject({
      kind: "blueprint",
      run: { id: bpJson.run.id, kind: "blueprint" },
    });
    const blueprintShow = await captureCli(["blueprint", "show", bpJson.run.id, ...base]);
    expect(blueprintShow.code).toBe(0);
    const wrongBlueprint = await captureCli(["blueprint", "show", startedAgentJson.run.id, ...base]);
    expect(wrongBlueprint.code).toBe(1);
    expect(wrongBlueprint.stderr).toContain("agent run");

    const events = await captureCli(["runs", "events", bpJson.run.id, ...base]);
    expect(events.code).toBe(0);
    expect(Array.isArray(JSON.parse(events.stdout))).toBe(true);

    const diff = await captureCli(["runs", "diff", bpJson.run.id, ...base]);
    expect(diff.code).toBe(0);
    expect(JSON.parse(diff.stdout)).toHaveProperty("unifiedDiff");

    // Follow a Blueprint waiting on a gate with agent exit codes and no TTY -> exit 8 with gate info.
    const followBp = await captureCli([
      "runs",
      "follow",
      bpJson.run.id,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(followBp.code).toBe(8);
    const followJson = JSON.parse(followBp.stdout) as {
      id: string;
      kind: string;
      state: string;
      approvals?: Array<{ stage: string; question: string }>;
    };
    expect(followJson.kind).toBe("blueprint");
    expect(followJson.id).toBe(bpJson.run.id);
    expect(followJson.approvals?.length).toBeGreaterThan(0);

    const blueprintFollow = await captureCli(["blueprint", "follow", bpJson.run.id, ...base, "--exit-codes=agent"]);
    expect(blueprintFollow.code).toBe(8);

    // Followup on a Blueprint with no active stage run returns clear guidance/conflict.
    const followupBlocked = await captureCli([
      "runs",
      "followup",
      bpJson.run.id,
      "Please continue",
      ...base,
      "--exit-codes=agent",
    ]);
    expect(followupBlocked.code).toBe(4);
    expect(followupBlocked.stderr).toContain("NO_ACTIVE_STAGE_RUN");

    // Followup on an agent run is accepted (non-blocking).
    const followup = await captureCli([
      "runs",
      "followup",
      startedAgentJson.run.id,
      "Add tests",
      ...base,
    ]);
    expect(followup.code).toBe(0);
    expect(JSON.parse(followup.stdout)).toMatchObject({
      message: { content: "Add tests" },
      nextCommands: expect.arrayContaining([`deepfactory runs follow ${startedAgentJson.run.id}`]),
    });

    // Score both kinds.
    const scoreAgent = await captureCli(["runs", "score", startedAgentJson.run.id, ...base]);
    expect(scoreAgent.code).toBe(0);
    expect(JSON.parse(scoreAgent.stdout)).toHaveProperty("scores");
    const scoreBp = await captureCli(["runs", "score", bpJson.run.id, ...base]);
    expect(scoreBp.code).toBe(0);
    expect(JSON.parse(scoreBp.stdout)).toHaveProperty("scores");

    // Cancel agent run (idempotent reports status).
    const cancelAgent = await captureCli(["runs", "cancel", startedAgentJson.run.id, ...base]);
    expect(cancelAgent.code).toBe(0);
    expect(JSON.parse(cancelAgent.stdout)).toMatchObject({ kind: "agent", run: { status: "cancelled" } });

    // Blueprint retry rejects agent runs with a followup next command.
    const retryAgent = await captureCli([
      "runs",
      "retry",
      startedAgentJson.run.id,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(retryAgent.code).toBe(1);
    expect(retryAgent.stderr).toContain("followups");
    expect(retryAgent.stderr).toContain(`runs followup ${startedAgentJson.run.id}`);

    // Cancel then retry the Blueprint run.
    const cancelBp = await captureCli(["blueprint", "cancel", bpJson.run.id, ...base]);
    expect(cancelBp.code).toBe(0);
    expect(JSON.parse(cancelBp.stdout)).toMatchObject({ kind: "blueprint" });
    const retryBp = await captureCli(["blueprint", "retry", bpJson.run.id, ...base]);
    expect(retryBp.code).toBe(0);
    expect(JSON.parse(retryBp.stdout)).toMatchObject({ kind: "blueprint" });

    // Legacy local runs keeps working with a warning; explicit --local works too.
    const legacyLocal = await captureCli([
      "runs",
      "--local",
      "--db",
      join(server.dir, "legacy.db"),
      "--artifacts",
      join(server.dir, "legacy-artifacts"),
      SAMPLE_FACTORY,
    ]);
    expect(legacyLocal.code).toBe(0);
    expect(legacyLocal.stderr).toContain("deepfactory runs --local");
    expect(legacyLocal.stderr).toContain("runs list");
    const legacyServerRefused = await captureCli([
      "runs",
      "--server",
      server.url,
    ]);
    expect(legacyServerRefused.code).toBe(1);
    expect(legacyServerRefused.stderr).toContain("runs list");

    // Deprecated agent aliases still work and warn on stderr.
    const legacyAgentList = await captureCli(["agent", "list", ...base]);
    expect(legacyAgentList.code).toBe(0);
    expect(legacyAgentList.stderr).toContain("deepfactory agent list");
    expect(legacyAgentList.stderr).toContain("deepfactory runs list");

    // Legacy task cancel shim warns and still stops a Blueprint Run.
    const legacyCancel = await captureCli([
      "task",
      "cancel",
      bpJson.run.id,
      ...serverArgs(server.url),
      "--format",
      "json",
    ]);
    expect(["running", "cancelled"].includes(String((JSON.parse(legacyCancel.stdout) as { task?: { status?: string } }).task?.status ?? "")) || legacyCancel.code === 0).toBe(true);
    expect(legacyCancel.stderr).toContain("deepfactory task cancel");
    expect(legacyCancel.stderr).toContain("deepfactory runs cancel");
  }, 30_000);
});

describe("Ticket 5: Library commands", () => {
  test("library CRUD, binary/raw, revisions/rollback, optimistic concurrency, if-not-exists, delete safeguards, redaction", async () => {
    const secretValue = "super-secret-library-token";
    const server = await createTestServer({ secrets: { ANTHROPIC_API_KEY: secretValue } });
    const base = [...serverArgs(server.url), "--format", "json"];
    const createdFactory = await captureCli(["factory", "create", "--name", "Library", ...base]);
    const factoryId = (JSON.parse(createdFactory.stdout) as { factory: { id: string } }).factory.id;
    const factoryArgs = ["--factory", factoryId];

    const empty = await captureCli(["library", "list", ...factoryArgs, ...base]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual([]);

    const put1 = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "hello memory",
      "--summary",
      "initial",
      ...factoryArgs,
      ...base,
    ]);
    expect(put1.code).toBe(0);
    const put1Json = JSON.parse(put1.stdout) as {
      document: { id: string; version: number; etag: string };
      created: boolean;
      existing: boolean;
      nextCommands: string[];
    };
    expect(put1Json.created).toBe(true);
    expect(put1Json.document.version).toBe(1);
    expect(put1Json.nextCommands).toContain(`deepfactory library get MEMORY.md --factory ${factoryId}`);

    const getText = await captureCli(["library", "get", "MEMORY.md", ...factoryArgs, ...serverArgs(server.url)]);
    expect(getText.code).toBe(0);
    expect(getText.stdout).toBe("hello memory\n");

    const listText = await captureCli(["library", "list", ...factoryArgs, ...serverArgs(server.url)]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("MEMORY.md");
    const getJson = await captureCli(["library", "get", "MEMORY.md", ...factoryArgs, ...base]);
    expect(getJson.code).toBe(0);
    const getJsonObj = JSON.parse(getJson.stdout) as Record<string, unknown>;
    expect(Object.keys(getJsonObj).sort()).toEqual(["content", "document", "encoding"]);
    expect(getJsonObj).toMatchObject({ content: "hello memory", encoding: "utf-8" });

    const ifNotExists = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "replacement must not land",
      "--if-not-exists",
      ...factoryArgs,
      ...base,
    ]);
    expect(ifNotExists.code).toBe(0);
    expect(JSON.parse(ifNotExists.stdout)).toMatchObject({
      existing: true,
      document: { version: 1 },
    });
    const afterIfNotExists = await captureCli(["library", "get", "MEMORY.md", ...factoryArgs, ...base]);
    expect((JSON.parse(afterIfNotExists.stdout) as { content: string }).content).toBe("hello memory");

    const put2 = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "hello memory v2",
      "--expected-version",
      "1",
      ...factoryArgs,
      ...base,
    ]);
    expect(put2.code).toBe(0);
    const put2Json = JSON.parse(put2.stdout) as { document: { version: number; etag: string } };
    expect(put2Json.document.version).toBe(2);

    const conflict = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "stale",
      "--expected-version",
      "1",
      ...factoryArgs,
      ...base,
      "--exit-codes=agent",
    ]);
    expect(conflict.code).toBe(4);
    const conflictError = errorJson(conflict);
    expect(String(conflictError.error)).toContain("Current version: 2");
    expect(String(conflictError.nextCommand)).toContain("--expected-version 2");

    const put3 = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "hello memory v3",
      "--if-match",
      put2Json.document.etag,
      ...factoryArgs,
      ...base,
    ]);
    expect(put3.code).toBe(0);
    expect((JSON.parse(put3.stdout) as { document: { version: number } }).document.version).toBe(3);

    // Text secret is redacted by the server and never echoed by the CLI.
    const secretPut = await captureCli([
      "library",
      "put",
      "docs/notes.md",
      "--content",
      `token is ${secretValue}`,
      ...factoryArgs,
      ...base,
    ]);
    expect(secretPut.code).toBe(0);
    expect(secretPut.stdout).not.toContain(secretValue);
    expect(secretPut.stderr).not.toContain(secretValue);
    const secretGet = await captureCli(["library", "get", "docs/notes.md", ...factoryArgs, ...base]);
    expect(secretGet.code).toBe(0);
    expect((JSON.parse(secretGet.stdout) as { content: string }).content).not.toContain(secretValue);

    // Invalid taxonomy path names the allowed paths.
    const invalidPath = await captureCli([
      "library",
      "put",
      "../escape.md",
      "--content",
      "nope",
      ...factoryArgs,
      ...base,
    ]);
    expect(invalidPath.code).toBe(1);
    expect(invalidPath.stderr).toContain("docs/");
    expect(invalidPath.stderr).toContain("plans/");

    // Library list cursor pagination.
    const libraryPage1 = await captureCli([
      "library",
      "list",
      "--limit",
      "1",
      ...factoryArgs,
      ...base,
    ]);
    expect(libraryPage1.code).toBe(0);
    expect(JSON.parse(libraryPage1.stdout)).toHaveLength(1);
    const libraryNotice = JSON.parse(libraryPage1.stderr.trim().split("\n").at(-1)!) as {
      notice: string;
      nextCursor: string;
    };
    expect(libraryNotice.notice).toBe("more_results");
    const libraryPage2 = await captureCli([
      "library",
      "list",
      "--limit",
      "1",
      "--cursor",
      libraryNotice.nextCursor,
      ...factoryArgs,
      ...base,
    ]);
    expect(libraryPage2.code).toBe(0);
    expect(JSON.parse(libraryPage2.stdout)).toHaveLength(1);

    // Binary media put/get --out/raw.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const binarySource = join(server.dir, "source.png");
    writeFileSync(binarySource, png);
    const putBinary = await captureCli([
      "library",
      "put",
      "media/run-1/shot.png",
      "--file",
      binarySource,
      ...factoryArgs,
      ...base,
    ]);
    expect(putBinary.code).toBe(0);
    const putBinaryJson = JSON.parse(putBinary.stdout) as { document: { contentType: string } };
    expect(putBinaryJson.document.contentType).toBe("image/png");

    const binaryDefault = await captureCli([
      "library",
      "get",
      "media/run-1/shot.png",
      ...factoryArgs,
      ...serverArgs(server.url),
    ]);
    expect(binaryDefault.code).toBe(1);
    expect(binaryDefault.stderr).toContain("--out");

    const outPath = join(server.dir, "downloaded.png");
    const binaryOut = await captureCli([
      "library",
      "get",
      "media/run-1/shot.png",
      "--out",
      outPath,
      ...factoryArgs,
      ...base,
    ]);
    expect(binaryOut.code).toBe(0);
    const outJson = JSON.parse(binaryOut.stdout) as { document: { path: string }; savedTo: string };
    expect(outJson.document.path).toBe("media/run-1/shot.png");
    expect(outJson.savedTo).toBe(outPath);
    expect(new Uint8Array(await Bun.file(outPath).arrayBuffer())).toEqual(png);

    const rawOut = join(server.dir, "raw.png");
    const rawResult = await captureCli([
      "library",
      "get",
      "media/run-1/shot.png",
      "--raw",
      "--out",
      rawOut,
      ...factoryArgs,
      ...serverArgs(server.url),
    ]);
    expect(rawResult.code).toBe(0);
    expect(new Uint8Array(await Bun.file(rawOut).arrayBuffer())).toEqual(png);

    // History and rollback append a new revision.
    const history = await captureCli(["library", "history", "MEMORY.md", ...factoryArgs, ...base]);
    expect(history.code).toBe(0);
    const historyJson = JSON.parse(history.stdout) as Array<{ version: number }>;
    expect(historyJson.map((r) => r.version)).toEqual([3, 2, 1]);

    const rollback = await captureCli([
      "library",
      "rollback",
      "MEMORY.md",
      "--to",
      "1",
      "--summary",
      "restore v1",
      ...factoryArgs,
      ...base,
    ]);
    expect(rollback.code).toBe(0);
    const rollbackJson = JSON.parse(rollback.stdout) as { document: { version: number } };
    expect(rollbackJson.document.version).toBe(4);
    const rolledBack = await captureCli(["library", "get", "MEMORY.md", ...factoryArgs, ...base]);
    expect((JSON.parse(rolledBack.stdout) as { content: string }).content).toBe("hello memory");

    const historyAgain = await captureCli(["library", "history", "MEMORY.md", ...factoryArgs, ...base]);
    expect((JSON.parse(historyAgain.stdout) as Array<{ version: number }>).map((r) => r.version)).toEqual([4, 3, 2, 1]);

    // Delete requires --yes on a non-TTY and keeps the document.
    const deleteRefused = await captureCli([
      "library",
      "delete",
      "docs/notes.md",
      ...factoryArgs,
      ...base,
    ]);
    expect(deleteRefused.code).toBe(1);
    expect(deleteRefused.stderr).toContain("Refusing to delete Library document");
    expect(deleteRefused.stderr).toContain("--yes");
    const stillThere = await captureCli(["library", "get", "docs/notes.md", ...factoryArgs, ...base]);
    expect(stillThere.code).toBe(0);

    const deleted = await captureCli([
      "library",
      "delete",
      "docs/notes.md",
      "--yes",
      ...factoryArgs,
      ...base,
    ]);
    expect(deleted.code).toBe(0);
    expect(JSON.parse(deleted.stdout)).toMatchObject({ deleted: true });
    const gone = await captureCli(["library", "get", "docs/notes.md", ...factoryArgs, ...base]);
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain("not found");
  }, 30_000);
});

describe("Ticket 5: stdin file inputs, jq, and streaming aliases", () => {
  test("task description-file/prompt-file and library file accept stdin (-)", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url), "--format", "json"];
    const createdFactory = await captureCli(["factory", "create", "--name", "Stdin", ...base]);
    const factoryId = (JSON.parse(createdFactory.stdout) as { factory: { id: string } }).factory.id;

    const task = await spawnCliWithStdin(
      [
        "task",
        "create",
        "From stdin description",
        "--description-file",
        "-",
        "--factory",
        factoryId,
        ...base,
      ],
      "Description from stdin\n",
    );
    expect(task.code, task.stderr).toBe(0);
    expect(JSON.parse(task.stdout)).toMatchObject({
      task: { title: "From stdin description", description: "Description from stdin\n" },
    });

    const startedTask = await spawnCliWithStdin(
      [
        "task",
        "create",
        "Prompt from stdin",
        "--start",
        "--kind",
        "agent",
        "--prompt-file",
        "-",
        "--worker",
        "implementer",
        "--harness",
        "mock",
        "--factory",
        factoryId,
        ...base,
      ],
      "Prompt read from stdin\n",
    );
    expect(startedTask.code, startedTask.stderr).toBe(0);
    expect(JSON.parse(startedTask.stdout)).toMatchObject({ run: { kind: "agent" } });

    const libraryPut = await spawnCliWithStdin(
      [
        "library",
        "put",
        "docs/stdin.md",
        "--file",
        "-",
        "--factory",
        factoryId,
        ...base,
      ],
      "stdin library content\n",
    );
    expect(libraryPut.code, libraryPut.stderr).toBe(0);
    const libraryGet = await captureCli(["library", "get", "docs/stdin.md", "--factory", factoryId, ...base]);
    expect((JSON.parse(libraryGet.stdout) as { content: string }).content).toBe("stdin library content\n");
  }, 30_000);
});

describe("Ticket 5: Remote gates, inbox, scoped auth, and machine contract", () => {
  const ADMIN = "sk-adm-1-admin-secret";
  const OWNER_A = "sk-owner-a-secret";
  const MANAGER_A = "sk-manager-a-secret";
  const APPROVER_A = "sk-approver-a-secret";
  const VIEWER_A = "sk-viewer-a-secret";
  const MANAGER_B = "sk-manager-b-secret";

  function scopedAuth(): ControlPlaneAuthConfig {
    return {
      enabled: true,
      sessionSecret: "test-factory-cli-session-secret",
      apiKeys: [
        { key: ADMIN, user: "admin", role: "admin" },
        { key: OWNER_A, user: "owner-a", role: "owner", factories: ["ws-a"] },
        { key: MANAGER_A, user: "manager-a", role: "manager", factories: ["ws-a"] },
        { key: APPROVER_A, user: "approver-a", role: "approver", factories: ["ws-a"] },
        { key: VIEWER_A, user: "viewer-a", role: "viewer", factories: ["ws-a"] },
        { key: MANAGER_B, user: "manager-b", role: "manager", factories: ["ws-b"] },
      ],
    };
  }

  test("remote gate list filters/respond permissions, inbox, scoped factory filtering, and key safety", async () => {
    const server = await createTestServer({ auth: scopedAuth() });
    const now = new Date().toISOString();
    for (const [id, name] of [
      ["ws-a", "Factory A"],
      ["ws-b", "Factory B"],
    ] as const) {
      await server.stateStore.createFactory({
        id,
        name,
        definitionMode: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
    const managerA = [...serverArgs(server.url, MANAGER_A)];
    const approverA = [...serverArgs(server.url, APPROVER_A)];
    const viewerA = [...serverArgs(server.url, VIEWER_A)];
    const managerB = [...serverArgs(server.url, MANAGER_B)];

    // Scoped list only shows A; factory resolution with sole accessible factory works without --factory.
    const list = await captureCli(["factory", "list", ...managerA, "--format", "json"]);
    expect(list.code).toBe(0);
    expect((JSON.parse(list.stdout) as Array<{ id: string }>).map((f) => f.id)).toEqual(["ws-a"]);
    expect(list.stdout + list.stderr).not.toContain(MANAGER_A);

    const scopeDenied = await captureCli([
      "task",
      "create",
      "Out of scope",
      "--factory",
      "ws-b",
      ...managerA,
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(scopeDenied.code).toBe(2);
    expect(scopeDenied.stdout).toBe("");
    expect(scopeDenied.stderr).toContain("FORBIDDEN_SCOPE");
    expect(scopeDenied.stderr).toContain("owner/manager/approver/viewer");
    expect(scopeDenied.stderr).not.toContain(MANAGER_A);

    // Viewer mutations are denied with a role hint; reads work.
    const viewerCreate = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--content",
      "no",
      "--factory",
      "ws-a",
      ...viewerA,
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(viewerCreate.code).toBe(2);
    expect(viewerCreate.stderr).toContain("required role");
    expect(viewerCreate.stderr).not.toContain(VIEWER_A);

    // Manager can create Tasks and start a Blueprint gate in A.
    const task = await captureCli([
      "task",
      "create",
      "Gate task",
      "--start",
      "--kind",
      "blueprint",
      "--prompt",
      "Add database schema migration for preferences",
      ...managerA,
      "--format",
      "json",
    ]);
    expect(task.code).toBe(0);
    const taskJson = JSON.parse(task.stdout) as { run: { id: string } };
    await waitUntil(async () => {
      const run = await server.stateStore.getBlueprintRun(taskJson.run.id);
      return run?.status === "waiting_on_gate";
    });

    const gatesA = await captureCli([
      "gate",
      "list",
      "--status",
      "open",
      "--task",
      taskJson.run.id,
      ...managerA,
      "--format",
      "json",
    ]);
    expect(gatesA.code).toBe(0);
    const gateRows = JSON.parse(gatesA.stdout) as Array<{ id: string; blueprintRunId: string; gateName: string }>;
    expect(gateRows).toHaveLength(1);
    expect(gateRows[0]).toMatchObject({ blueprintRunId: taskJson.run.id, gateName: "schema_signoff" });
    const gateId = gateRows[0]!.id;

    const managerRespond = await captureCli([
      "gate",
      "respond",
      gateId,
      "--answer",
      "approved",
      ...managerA,
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(managerRespond.code).toBe(2);
    expect(managerRespond.stderr).toContain("GATE_APPROVAL_REQUIRES_HUMAN");
    expect(managerRespond.stderr).toContain("owner/approver");
    expect(managerRespond.stderr).not.toContain(MANAGER_A);

    const managerBList = await captureCli(["gate", "list", ...managerB, "--format", "json"]);
    expect(managerBList.code).toBe(0);
    expect(JSON.parse(managerBList.stdout)).toEqual([]);

    // Seed a failed run so inbox and factory status report recent failures too.
    await server.stateStore.createRun({
      id: "run-failed-inbox",
      factoryId: "ws-a",
      scopePath: [],
      workerName: "implementer",
      harnessType: "mock",
      status: "failed",
      inputs: { prompt: "Failed run for inbox" },
      errorMessage: "boom",
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // Inbox shows the needs-you task, open gate, and failed run with next commands.
    const inbox = await captureCli(["inbox", ...approverA, "--format", "json"]);
    expect(inbox.code).toBe(0);
    const inboxItems = JSON.parse(inbox.stdout) as Array<{ kind: string; id: string; nextCommand: string }>;
    expect(inboxItems.some((item) => item.kind === "gate" && item.id === gateId && item.nextCommand.includes("gate respond"))).toBe(true);
    expect(inboxItems.some((item) => item.kind === "task" && item.nextCommand.includes("task show"))).toBe(true);
    expect(inboxItems.some((item) => item.kind === "run" && item.id === "run-failed-inbox")).toBe(true);
    expect(inbox.stdout).not.toContain(APPROVER_A);
    const inboxText = await captureCli(["inbox", ...approverA]);
    expect(inboxText.code).toBe(0);
    expect(inboxText.stdout).toContain("[gate]");
    expect(inboxText.stdout).toContain("Next: deepfactory gate respond");

    const gateText = await captureCli(["gate", "list", ...managerA]);
    expect(gateText.code).toBe(0);
    expect(gateText.stdout).toContain(gateId);

    const status = await captureCli(["factory", "status", ...managerA, "--format", "json"]);
    expect(status.code).toBe(0);
    const statusJson = JSON.parse(status.stdout) as {
      counts: { tasks: Record<string, number>; openGatesCount: number };
      needsYouTasks: Array<{ taskKey: string }>;
      openGates: Array<{ id: string; nextCommand: string }>;
      activeBlueprintRuns: Array<{ id: string }>;
      recentFailures: Array<{ id: string }>;
      nextCommands: string[];
    };
    expect(statusJson.counts.tasks.needs_you).toBeGreaterThan(0);
    expect(statusJson.needsYouTasks.length).toBeGreaterThan(0);
    expect(statusJson.openGates.some((g) => g.id === gateId && g.nextCommand.includes("gate respond"))).toBe(true);
    expect(statusJson.activeBlueprintRuns.some((r) => r.id === taskJson.run.id)).toBe(true);
    expect(statusJson.recentFailures.some((r) => r.id === "run-failed-inbox")).toBe(true);
    expect(statusJson.nextCommands).toContain(`deepfactory inbox --factory ws-a`);

    const inboxFiltered = await captureCli([
      "inbox",
      "--factory",
      "ws-a",
      ...managerA,
      "--format",
      "json",
    ]);
    expect(inboxFiltered.code).toBe(0);
    expect((JSON.parse(inboxFiltered.stdout) as Array<{ kind: string }>).length).toBeGreaterThan(0);
    const inboxB = await captureCli(["inbox", ...managerB, "--format", "json"]);
    expect(inboxB.code).toBe(0);
    expect(JSON.parse(inboxB.stdout)).toEqual([]);

    // Approver answers the gate; JSON is the server response.
    const answered = await captureCli([
      "gate",
      "respond",
      gateId,
      "--answer",
      "approved",
      "--note",
      "Looks good",
      ...approverA,
      "--format",
      "json",
    ]);
    expect(answered.code).toBe(0);
    expect(JSON.parse(answered.stdout)).toMatchObject({
      gate: { id: gateId, status: "answered", responseAnswer: "approved", responseNote: "Looks good" },
    });
    expect(answered.stdout + answered.stderr).not.toContain(APPROVER_A);

    const answeredList = await captureCli([
      "gate",
      "list",
      "--status",
      "answered",
      "--factory",
      "ws-a",
      ...approverA,
      "--format",
      "json",
    ]);
    expect(answeredList.code).toBe(0);
    expect((JSON.parse(answeredList.stdout) as Array<{ id: string }>).some((g) => g.id === gateId)).toBe(true);

    // A manager cannot create factories (global operator/admin only) and the error never prints the key.
    const createDenied = await captureCli([
      "factory",
      "create",
      "--name",
      "Forbidden",
      ...managerA,
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(createDenied.code).toBe(2);
    expect(createDenied.stderr).toContain("operator/admin");
    expect(createDenied.stdout + createDenied.stderr).not.toContain(MANAGER_A);

    // Empty lists are arrays; 404 maps to agent exit 3.
    const emptyRuns = await captureCli(["runs", "list", "--factory", "ws-b", ...managerB, "--format", "json"]);
    expect(emptyRuns.code).toBe(0);
    expect(JSON.parse(emptyRuns.stdout)).toEqual([]);
    const missing = await captureCli(["runs", "show", "run-missing", ...managerA, "--format", "json", "--exit-codes=agent"]);
    expect(missing.code).toBe(3);
    expect(missing.stdout).toBe("");
    expect(errorJson(missing)).toMatchObject({ exitCode: 3, code: "NOT_FOUND" });
  }, 30_000);

  test("destructive refusal, invalid input exit codes, ambiguous idempotency hints, and key redaction", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url, "sk-secret-token-12345"), "--format", "json"];

    const bad = await captureCli(["factory", "create", ...base, "--exit-codes=agent"]);
    expect(bad.code).toBe(1);
    expect(errorJson(bad)).toMatchObject({ exitCode: 1, code: "BAD_INPUT" });
    expect(bad.stderr).not.toContain("sk-secret-token-12345");
    expect(bad.stderr).toContain("--name");

    const created = await captureCli(["factory", "create", "--name", "Keys", ...base]);
    const factoryId = (JSON.parse(created.stdout) as { factory: { id: string } }).factory.id;

    // Library delete refuses without --yes and does not contact the server.
    const before = await captureCli(["library", "put", "MEMORY.md", "--content", "keep", "--factory", factoryId, ...base]);
    expect(before.code).toBe(0);
    const refused = await captureCli(["library", "delete", "MEMORY.md", "--factory", factoryId, ...base]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Refusing to delete Library document");
    const still = await captureCli(["library", "get", "MEMORY.md", "--factory", factoryId, ...base]);
    expect(still.code).toBe(0);

    // Generated idempotency key appears only on ambiguous failures; tokens never leak.
    const failing = Bun.serve({
      port: 0,
      fetch: () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
    });
    cleanups.push(() => failing.stop(true));
    const ambiguous = await captureCli([
      "factory",
      "create",
      "--name",
      "Unclear",
      "--server",
      `http://127.0.0.1:${failing.port}`,
      "--token",
      "sk-another-secret",
      "--format",
      "json",
    ]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr).toContain("--idempotency-key cli-");
    expect(ambiguous.stderr).toContain("factory list");
    expect(ambiguous.stderr).not.toContain("sk-another-secret");

    const failing2 = Bun.serve({
      port: 0,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/api/v1/factories") {
          return Response.json({
            factories: [
              {
                factory: {
                  id: factoryId,
                  name: "Keys",
                  definitionMode: "auto",
                  repos: [],
                  status: "active",
                  version: 1,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              },
            ],
          });
        }
        return new Response(JSON.stringify({ error: "down" }), { status: 503 });
      },
    });
    cleanups.push(() => failing2.stop(true));
    const putFail = await captureCli([
      "library",
      "put",
      "docs/secret.md",
      "--content",
      "contains top-secret-value",
      "--factory",
      factoryId,
      "--server",
      `http://127.0.0.1:${failing2.port}`,
      "--format",
      "json",
    ]);
    expect(putFail.code).toBe(1);
    expect(putFail.stderr).not.toContain("contains top-secret-value");
    expect(putFail.stderr).toContain("--idempotency-key cli-");
  }, 30_000);
});

describe("Ticket 7: coordinator skill examples", () => {
  test("canonical skill workflow works against a local mock server", async () => {
    const server = await createTestServer();
    const base = [...serverArgs(server.url), "--format", "json"];
    const createdFactory = await captureCli(["factory", "create", "--name", "docs", ...base]);
    expect(createdFactory.code, createdFactory.stderr).toBe(0);
    const factoryId = (JSON.parse(createdFactory.stdout) as { factory: { id: string } }).factory.id;

    // Task creation with a stdin brief does not start work.
    const plain = await spawnCliWithStdin(
      [
        "task",
        "create",
        "Fix retries",
        "--factory",
        "docs",
        "--description-file",
        "-",
        ...base,
      ],
      "Reproduce the retry failure, add regression tests, and update mapped docs.\n",
    );
    expect(plain.code, plain.stderr).toBe(0);
    const plainJson = JSON.parse(plain.stdout) as {
      task: { taskKey: string; linkedRunIds: string[] };
      run?: { id: string };
      nextCommands: string[];
    };
    expect(plainJson.task.taskKey).toBe("DF-1");
    expect(plainJson.task.linkedRunIds).toEqual([]);
    expect(plainJson.run).toBeUndefined();
    const emptyRuns = await captureCli(["runs", "list", "--factory", "docs", ...base]);
    expect(emptyRuns.code).toBe(0);
    expect(JSON.parse(emptyRuns.stdout)).toEqual([]);

    // Explicit Blueprint start on the existing Task.
    const startedBp = await captureCli([
      "task",
      "start",
      "DF-1",
      "--factory",
      "docs",
      "--kind",
      "blueprint",
      ...base,
    ]);
    expect(startedBp.code, startedBp.stderr).toBe(0);
    const bpJson = JSON.parse(startedBp.stdout) as {
      run: { id: string; kind: string; status: string };
      nextCommands: string[];
    };
    expect(bpJson.run.kind).toBe("blueprint");
    expect(bpJson.nextCommands).toContain(`deepfactory runs follow ${bpJson.run.id}`);

    // Create and start a linked Agent Run.
    const startedAgent = await captureCli([
      "task",
      "create",
      "Audit retry handling",
      "--factory",
      "docs",
      "--start",
      "--kind",
      "agent",
      "--worker",
      "implementer",
      "--harness",
      "mock",
      "--prompt",
      "Audit retry handling and report findings",
      ...base,
    ]);
    expect(startedAgent.code, startedAgent.stderr).toBe(0);
    const agentJson = JSON.parse(startedAgent.stdout) as {
      task: { taskKey: string; linkedRunIds: string[] };
      run: { id: string; kind: string; status: string };
    };
    expect(agentJson.run.kind).toBe("agent");
    expect(agentJson.task.linkedRunIds).toContain(agentJson.run.id);

    const shown = await captureCli(["runs", "show", agentJson.run.id, ...base]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      kind: "agent",
      run: { id: agentJson.run.id },
    });
    const taskRuns = await captureCli(["runs", "list", "--factory", "docs", "--task", "DF-1", ...base]);
    expect(taskRuns.code).toBe(0);
    expect((JSON.parse(taskRuns.stdout) as Array<{ id: string }>).map((run) => run.id)).toContain(bpJson.run.id);
    const events = await captureCli(["runs", "events", bpJson.run.id, ...base]);
    expect(events.code, events.stderr).toBe(0);
    expect(Array.isArray(JSON.parse(events.stdout))).toBe(true);

    // Library put/get/rollback.
    const put1 = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--factory",
      "docs",
      "--content",
      "# Memory v1",
      "--summary",
      "initial",
      ...base,
    ]);
    expect(put1.code, put1.stderr).toBe(0);
    const put2 = await captureCli([
      "library",
      "put",
      "MEMORY.md",
      "--factory",
      "docs",
      "--content",
      "# Memory v2",
      "--summary",
      "update",
      ...base,
    ]);
    expect(put2.code, put2.stderr).toBe(0);
    const got2 = await captureCli(["library", "get", "MEMORY.md", "--factory", "docs", ...base]);
    expect(got2.code, got2.stderr).toBe(0);
    expect((JSON.parse(got2.stdout) as { content: string }).content).toBe("# Memory v2");
    const rolledBack = await captureCli([
      "library",
      "rollback",
      "MEMORY.md",
      "--factory",
      "docs",
      "--to",
      "1",
      "--summary",
      "restore v1",
      ...base,
    ]);
    expect(rolledBack.code, rolledBack.stderr).toBe(0);
    const got1 = await captureCli(["library", "get", "MEMORY.md", "--factory", "docs", ...base]);
    expect((JSON.parse(got1.stdout) as { content: string }).content).toBe("# Memory v1");

    // Factory status, inbox, and hosted manager message.
    const status = await captureCli(["factory", "status", "--factory", "docs", ...base]);
    expect(status.code, status.stderr).toBe(0);
    const statusJson = JSON.parse(status.stdout) as {
      factory: { id: string; name: string };
      counts: { tasks: { total: number } };
    };
    expect(statusJson.factory).toMatchObject({ id: factoryId, name: "docs" });
    expect(statusJson.counts.tasks.total).toBe(2);
    const inbox = await captureCli(["inbox", "--factory", "docs", ...base]);
    expect(inbox.code, inbox.stderr).toBe(0);
    expect(Array.isArray(JSON.parse(inbox.stdout))).toBe(true);
    const message = await captureCli([
      "factory",
      "message",
      "--factory",
      "docs",
      "Focus on the retry work first",
      ...base,
    ]);
    expect(message.code, message.stderr).toBe(0);

    // A Blueprint Run pausing on a human gate: list, follow exit 8, and respond.
    const gateTask = await captureCli([
      "task",
      "create",
      "Schema migration",
      "--factory",
      "docs",
      "--start",
      "--kind",
      "blueprint",
      "--prompt",
      "Add database schema migration for preferences",
      ...base,
    ]);
    expect(gateTask.code, gateTask.stderr).toBe(0);
    const gateRunId = (JSON.parse(gateTask.stdout) as { run: { id: string } }).run.id;
    await waitUntil(async () => {
      const run = await server.stateStore.getBlueprintRun(gateRunId);
      return run?.status === "waiting_on_gate";
    });
    const gates = await captureCli([
      "gate",
      "list",
      "--factory",
      "docs",
      "--status",
      "open",
      ...base,
    ]);
    expect(gates.code, gates.stderr).toBe(0);
    const gateRows = JSON.parse(gates.stdout) as Array<{
      id: string;
      gateName: string;
      prompt: string;
      expectedOutputs: string;
    }>;
    const gate = gateRows.find((entry) => entry.gateName === "schema_signoff");
    expect(gate).toBeDefined();
    expect(gate!.prompt.length).toBeGreaterThan(0);
    expect(typeof gate!.expectedOutputs).toBe("string");
    const followGate = await captureCli([
      "runs",
      "follow",
      gateRunId,
      "--exit-codes=agent",
      ...base,
    ]);
    expect(followGate.code).toBe(8);
    const followGateJson = JSON.parse(followGate.stdout) as {
      kind: string;
      approvals?: Array<{ stage: string; question: string }>;
    };
    expect(followGateJson.kind).toBe("blueprint");
    expect(followGateJson.approvals?.length).toBeGreaterThan(0);
    const diff = await captureCli(["runs", "diff", gateRunId, ...base]);
    expect(diff.code, diff.stderr).toBe(0);
    expect(JSON.parse(diff.stdout)).toHaveProperty("unifiedDiff");
    const responded = await captureCli([
      "gate",
      "respond",
      gate!.id,
      "--factory",
      "docs",
      "--answer",
      "approved",
      "--note",
      "Looks good",
      ...base,
    ]);
    expect(responded.code, responded.stderr).toBe(0);

    // REST fallback example.
    const apiTasks = await captureCli([
      "api",
      "GET",
      `/api/v1/factories/${factoryId}/tasks`,
      ...base,
    ]);
    expect(apiTasks.code, apiTasks.stderr).toBe(0);
    const apiTasksJson = JSON.parse(apiTasks.stdout) as {
      tasks: Array<{ title: string }>;
    };
    expect(apiTasksJson.tasks.map((task) => task.title)).toEqual(
      expect.arrayContaining(["Fix retries", "Audit retry handling"]),
    );
  }, 30_000);
});
