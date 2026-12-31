import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import type {
  FactoryDefinitionConfig,
  FactoryResolution,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import {
  connectPgStateStore,
  SqliteStateStore,
} from "../src/index.ts";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-org-factory-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `orgfactory_${randomUUID().replaceAll("-", "")}`;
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

function definition(name: string): FactoryDefinitionConfig {
  return {
    factoryName: name,
    files: { "factory.yaml": `schemaVersion: "0.2.0"\nname: ${name}\n` },
    snapshotId: `snap-${name}`,
    updatedAt: "2026-12-31T00:00:00.000Z",
    updatedByUserId: "user-1",
  };
}

describe.each(DATABASES)("organization/team Factory definition storage (%s)", (database) => {
  test("defaults off, saves/clears org definitions, toggles team overrides and preserves stored overrides", async () => {
    const store = await openStore(database);
    const now = "2026-12-31T00:00:00.000Z";
    const org = await store.tenancy!.createOrganization({ name: "Org", createdBy: "user-1" });
    const team = await store.tenancy!.createTeam({ organizationId: org.id, name: "Team" });

    const initial = await store.tenancy!.getOrganizationFactorySettings(org.id);
    expect(initial.allowTeamDefinitionOverride).toBe(false);
    expect(initial.defaultFactoryDefinition).toBeNull();
    expect(initial.allowTeamFactoryOverride).toBe(false);
    expect(initial.defaultFactory).toBeNull();

    const orgDefinition = definition("org-default");
    const saved = await store.tenancy!.saveOrganizationFactorySettings(org.id, {
      allowTeamDefinitionOverride: true,
      defaultFactoryDefinition: orgDefinition,
      updatedAt: now,
    });
    expect(saved.allowTeamDefinitionOverride).toBe(true);
    expect(saved.defaultFactoryDefinition).toEqual(orgDefinition);

    const toggled = await store.tenancy!.saveOrganizationFactorySettings(org.id, {
      allowTeamDefinitionOverride: false,
      updatedAt: now,
    });
    expect(toggled.allowTeamDefinitionOverride).toBe(false);
    expect(toggled.defaultFactoryDefinition).toEqual(orgDefinition);

    const cleared = await store.tenancy!.saveOrganizationFactorySettings(org.id, {
      defaultFactoryDefinition: null,
      updatedAt: now,
    });
    expect(cleared.defaultFactoryDefinition).toBeNull();

    expect(await store.tenancy!.getTeamFactoryOverride(team.id)).toBeNull();
    const teamDefinition = definition("team-override");
    const savedOverride = await store.tenancy!.saveTeamFactoryOverride(team.id, org.id, {
      factoryDefinition: teamDefinition,
      updatedAt: now,
    });
    expect(savedOverride.teamId).toBe(team.id);
    expect(savedOverride.organizationId).toBe(org.id);
    expect(savedOverride.factoryDefinition).toEqual(teamDefinition);
    expect(savedOverride.factory).toEqual(teamDefinition);

    const readOverride = await store.tenancy!.getTeamFactoryOverride(team.id);
    expect(readOverride?.factoryDefinition).toEqual(teamDefinition);

    const clearedOverride = await store.tenancy!.saveTeamFactoryOverride(team.id, org.id, {
      factoryDefinition: null,
      updatedAt: now,
    });
    expect(clearedOverride.factoryDefinition).toBeNull();
  });

  test("persists pinned Factory resolution on Tasks, Blueprint Runs and Runs", async () => {
    const store = await openStore(database);
    const now = "2026-12-31T00:00:00.000Z";
    const factory = await store.createFactory({
      id: `ws-org-factory-${database}`,
      name: "Resolution Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const resolution: FactoryResolution = {
      source: "team",
      reason: "Using team Factory definition override 'team-override' for team 'Team'.",
      factoryName: "team-override",
      factorySnapshotId: "snap-team-override",
      organizationId: "org-1",
      teamId: "team-1",
      factoryId: factory.id,
    };

    const task = await store.createTask({
      factoryId: factory.id,
      title: "Pinned task",
      createdAt: now,
      factoryResolution: resolution,
    });
    expect(task.factoryResolution).toEqual(resolution);
    expect((await store.getTask(factory.id, task.id))?.factoryResolution).toEqual(resolution);
    const updatedTask = await store.updateTask(factory.id, task.id, {
      factoryResolution: null,
    });
    expect(updatedTask?.factoryResolution).toBeUndefined();

    await store.saveSnapshot({
      id: "snap-bp",
      factoryName: "team-override",
      compiledIr: { name: "team-override" } as Parameters<StateStore["saveSnapshot"]>[0]["compiledIr"],
      createdAt: now,
    });
    const blueprintRunId = `task-${randomUUID().slice(0, 8)}`;
    await store.createBlueprintRun({
      id: blueprintRunId,
      snapshotId: "snap-bp",
      factoryId: factory.id,
      triggerSource: "api",
      prompt: "Pinned blueprint run",
      status: "queued",
      scopeStack: [],
      factoryResolution: resolution,
      createdAt: now,
      updatedAt: now,
    });
    expect((await store.getBlueprintRun(blueprintRunId))?.factoryResolution).toEqual(resolution);
    expect(
      (await store.listBlueprintRuns(10)).some(
        (run) => run.id === blueprintRunId && run.factoryResolution?.factorySnapshotId === "snap-team-override",
      ),
    ).toBe(true);

    const runId = `run-${randomUUID().slice(0, 8)}`;
    await store.createRun({
      id: runId,
      factoryId: factory.id,
      scopePath: [],
      factoryResolution: resolution,
      workerName: "foreman",
      harnessType: "mock",
      status: "queued",
      createdAt: now,
      startedAt: now,
      updatedAt: now,
    });
    expect((await store.getRun(runId))?.factoryResolution).toEqual(resolution);
    expect(
      (await store.listRuns({ factoryId: factory.id })).find((run) => run.id === runId)
        ?.factoryResolution,
    ).toEqual(resolution);
    const updatedRunResolution: FactoryResolution = {
      ...resolution,
      source: "organization",
      factoryName: "org-default",
      factorySnapshotId: "snap-org-default",
    };
    await store.updateRun(runId, { factoryResolution: updatedRunResolution });
    expect((await store.getRun(runId))?.factoryResolution).toEqual(updatedRunResolution);
  });
});
