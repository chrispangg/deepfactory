import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import { connectPgStateStore, SqliteStateStore } from "../src/index.ts";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-schedule-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `factoryschedules_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${dbName}`;
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.close();
  });
  const store = await connectPgStateStore(url.toString());
  cleanups.push(() => store.close());
  return store;
}

describe.each(DATABASES)("factory schedule storage (%s)", (database) => {
  test("creates, lists, updates, records runs, disables and deletes schedules", async () => {
    const store = await openStore(database);
    const now = "2026-12-31T00:00:00.000Z";
    const factory = await store.createFactory({
      id: `ws-sched-${database}`,
      name: "Schedules",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const launch = {
      prompt: "Nightly audit",
      repo: { codeForge: "github" as const, owner: "acme", name: "app" },
      worker: "implementer",
      budget: { maxRunTokens: 1000 },
    };
    const created = await store.createFactorySchedule({
      id: "sched_1",
      factoryId: factory.id,
      name: "Nightly",
      description: "Runs at 02:00 UTC",
      cron: "0 2 * * *",
      enabled: true,
      kind: "agent",
      launch,
      createdBy: "user-1",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    expect(created).toMatchObject({
      id: "sched_1",
      factoryId: factory.id,
      name: "Nightly",
      description: "Runs at 02:00 UTC",
      cron: "0 2 * * *",
      enabled: true,
      kind: "agent",
      launch,
      createdBy: "user-1",
    });

    await store.createFactorySchedule({
      id: "sched_2",
      factoryId: factory.id,
      name: "Paused",
      cron: "*/15 * * * *",
      enabled: false,
      kind: "blueprint",
      launch: { prompt: "Weekly release", startStage: "triage" },
      createdAt: "2026-12-31T01:00:00.000Z",
    });

    const listed = await store.listFactorySchedules(factory.id);
    expect(listed.map((item) => item.id)).toEqual(["sched_2", "sched_1"]);
    const enabled = await store.listEnabledFactorySchedules();
    expect(enabled.map((item) => item.id)).toEqual(["sched_1"]);

    const updated = await store.updateFactorySchedule("sched_1", {
      name: "Nightly audit",
      cron: "0 3 * * *",
      enabled: false,
      kind: "blueprint",
      launch: { prompt: "Updated prompt", startStage: "spec" },
      description: null,
      updatedAt: "2026-12-31T02:00:00.000Z",
    });
    expect(updated).toMatchObject({
      id: "sched_1",
      name: "Nightly audit",
      cron: "0 3 * * *",
      enabled: false,
      kind: "blueprint",
      launch: { prompt: "Updated prompt", startStage: "spec" },
      updatedAt: "2026-12-31T02:00:00.000Z",
    });
    expect(updated?.description).toBeUndefined();

    const ran = await store.updateFactorySchedule("sched_1", {
      lastRunAt: "2026-12-31T03:00:00.000Z",
      lastRunId: "task-123",
      lastError: null,
    });
    expect(ran).toMatchObject({
      lastRunAt: "2026-12-31T03:00:00.000Z",
      lastRunId: "task-123",
    });
    expect(ran?.lastError).toBeUndefined();

    const failed = await store.updateFactorySchedule("sched_1", {
      lastError: "worker missing",
    });
    expect(failed?.lastError).toBe("worker missing");

    expect(await store.deleteFactorySchedule("sched_1")).toBe(true);
    expect(await store.getFactorySchedule("sched_1")).toBeNull();
    expect(await store.deleteFactorySchedule("sched_1")).toBe(false);
    expect((await store.listFactorySchedules(factory.id)).map((item) => item.id)).toEqual([
      "sched_2",
    ]);
  });
});
