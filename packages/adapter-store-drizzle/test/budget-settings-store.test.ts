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
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-budget-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `budgetsettings_${randomUUID().replaceAll("-", "")}`;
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

describe.each(DATABASES)("budget settings storage (%s)", (database) => {
  test("only one writer can commit at each version", async () => {
    const store = await openStore(database);
    for (const expectedVersion of [null, 1]) {
      const results = await Promise.all(
        [10, 15].map((maxDayCostUsd) =>
          store.saveBudgetSettings({
            expectedVersion,
            overrides: { repos: { maxDayCostUsd } },
            updatedAt: new Date().toISOString(),
          }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.getBudgetSettings()).toEqual(results.find(Boolean)!);
    }
  });

  test("stores overrides with optimistic versioning, reset and conflict safety", async () => {
    const store = await openStore(database);
    expect(await store.getBudgetSettings()).toBeNull();

    const first = await store.saveBudgetSettings({
      expectedVersion: null,
      overrides: {
        agentRun: { maxRunTokens: 2_000_000 },
        blueprintRun: { maxTaskCostUsd: 15 },
        repos: { maxTaskTokens: 7_000_000, maxDayCostUsd: 25 },
      },
      updatedAt: "2026-12-31T00:00:00.000Z",
      updatedBy: "ada",
    });
    expect(first).toEqual({
      version: 1,
      agentRun: { maxRunTokens: 2_000_000 },
      blueprintRun: { maxTaskCostUsd: 15 },
      repos: { maxTaskTokens: 7_000_000, maxDayCostUsd: 25 },
      updatedAt: "2026-12-31T00:00:00.000Z",
      updatedBy: "ada",
    });
    expect(await store.getBudgetSettings()).toEqual(first);

    // A second create or a stale expectedVersion returns null without changing the row.
    expect(
      await store.saveBudgetSettings({
        expectedVersion: null,
        overrides: { agentRun: { maxRunTokens: 1 } },
        updatedAt: "2026-12-31T00:01:00.000Z",
      }),
    ).toBeNull();
    expect(
      await store.saveBudgetSettings({
        expectedVersion: 0,
        overrides: { agentRun: { maxRunTokens: 1 } },
        updatedAt: "2026-12-31T00:01:00.000Z",
      }),
    ).toBeNull();
    expect(
      await store.saveBudgetSettings({
        expectedVersion: 2,
        overrides: { agentRun: { maxRunTokens: 1 } },
        updatedAt: "2026-12-31T00:01:00.000Z",
      }),
    ).toBeNull();
    expect(await store.getBudgetSettings()).toEqual(first);

    const second = await store.saveBudgetSettings({
      expectedVersion: 1,
      overrides: { agentRun: { maxRunTokens: 1_500_000 }, repos: { maxDayCostUsd: 40 } },
      updatedAt: "2026-12-31T00:02:00.000Z",
      updatedBy: "omar",
    });
    expect(second).toEqual({
      version: 2,
      agentRun: { maxRunTokens: 1_500_000 },
      repos: { maxDayCostUsd: 40 },
      updatedAt: "2026-12-31T00:02:00.000Z",
      updatedBy: "omar",
    });
    expect(await store.getBudgetSettings()).toEqual(second);

    const reset = await store.saveBudgetSettings({
      expectedVersion: 2,
      overrides: {},
      updatedAt: "2026-12-31T00:03:00.000Z",
      updatedBy: "ada",
    });
    expect(reset).toEqual({
      version: 3,
      updatedAt: "2026-12-31T00:03:00.000Z",
      updatedBy: "ada",
    });
    expect(await store.getBudgetSettings()).toEqual(reset);
  });
});
