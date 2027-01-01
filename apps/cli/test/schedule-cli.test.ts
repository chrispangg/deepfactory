import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
} from "@deepagentsdk/factory-core";
import { runCli, type CliIo } from "../src/cli.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createTestServer() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-schedule-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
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
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handler(req),
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}` };
}

async function captureCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  } satisfies CliIo);
  return { code, stdout, stderr };
}

const REPO = "acme-eng/storefront";

describe("deepfactory schedule CLI", () => {
  test("creates, lists, shows, updates, runs and deletes cron schedules", async () => {
    const { url } = await createTestServer();
    const base = ["--server", url, "--format", "json"];
    const createFactory = await captureCli([
      "factory",
      "create",
      "--name",
      "Schedule CLI",
      "--repo",
      REPO,
      ...base,
    ]);
    expect(createFactory.code).toBe(0);
    const factoryId = JSON.parse(createFactory.stdout).factory.id;

    const created = await captureCli([
      "schedule",
      "create",
      "--factory",
      factoryId,
      "--name",
      "nightly-audit",
      "--cron",
      "0 2 * * *",
      "--kind",
      "agent",
      "--worker",
      "implementer",
      "--prompt",
      "Audit docs links",
      "--description",
      "Nightly audit job",
      ...base,
    ]);
    expect(created.code).toBe(0);
    const createdJson = JSON.parse(created.stdout);
    const schedule = createdJson.schedule;
    expect(schedule).toMatchObject({
      factoryId,
      name: "nightly-audit",
      cron: "0 2 * * *",
      enabled: true,
      kind: "agent",
      description: "Nightly audit job",
      launch: { prompt: "Audit docs links", worker: "implementer" },
    });
    expect(schedule.nextRunAt).toBeString();

    const listed = await captureCli(["schedule", "list", "--factory", factoryId, ...base]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toHaveLength(1);

    const shown = await captureCli([
      "schedule",
      "show",
      "nightly-audit",
      "--factory",
      factoryId,
      ...base,
    ]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout).schedule.id).toBe(schedule.id);

    const updated = await captureCli([
      "schedule",
      "update",
      schedule.id,
      "--factory",
      factoryId,
      "--cron",
      "*/30 * * * *",
      "--disabled",
      ...base,
    ]);
    expect(updated.code).toBe(0);
    expect(JSON.parse(updated.stdout).schedule).toMatchObject({
      enabled: false,
      cron: "*/30 * * * *",
      kind: "agent",
    });

    const blueprint = await captureCli([
      "schedule",
      "create",
      "--factory",
      factoryId,
      "--name",
      "weekly-release",
      "--cron",
      "0 9 * * 1",
      "--kind",
      "blueprint",
      "--prompt",
      "Prepare release notes",
      ...base,
    ]);
    expect(blueprint.code).toBe(0);
    const bpSchedule = JSON.parse(blueprint.stdout).schedule;
    expect(bpSchedule.kind).toBe("blueprint");

    const run = await captureCli([
      "schedule",
      "run",
      bpSchedule.id,
      "--factory",
      factoryId,
      ...base,
    ]);
    expect(run.code).toBe(0);
    const runJson = JSON.parse(run.stdout);
    expect(runJson.kind).toBe("blueprint");
    expect(runJson.run.id).toStartWith("task-");
    expect(runJson.schedule.lastRunId).toBe(runJson.run.id);

    const deleted = await captureCli([
      "schedule",
      "delete",
      bpSchedule.id,
      "--factory",
      factoryId,
      "--yes",
      ...base,
    ]);
    expect(deleted.code).toBe(0);
    expect(JSON.parse(deleted.stdout).deleted).toBe(true);

    const after = await captureCli(["schedule", "list", "--factory", factoryId, ...base]);
    expect(JSON.parse(after.stdout)).toHaveLength(1);
  });
});
