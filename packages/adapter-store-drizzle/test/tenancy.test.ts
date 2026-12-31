import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
  BunPgQueryExecutor,
  migratePgStateStore,
  PgStateStore,
  SqliteStateStore,
} from "../src/index.ts";
import type { StateStore } from "@deepagentsdk/factory-protocol";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(database: (typeof DATABASES)[number]): Promise<{
  store: StateStore;
  query: (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;
}> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-tenancy-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const sqlite = (store as unknown as { sqlite: { query: (s: string) => { all: (...p: unknown[]) => Array<Record<string, unknown>>; run: (...p: unknown[]) => unknown; get: (...p: unknown[]) => Record<string, unknown> | null } } }).sqlite;
    return {
      store,
      async query(text, params = []) {
        // Bun sqlite named query with positional params.
        if (text.trim().toLowerCase().startsWith("select") || text.trim().toLowerCase().startsWith("pragma") || text.trim().toLowerCase().startsWith("with")) {
          return sqlite.query(text).all(...params);
        }
        sqlite.query(text).run(...params);
        return [];
      },
    };
  }
  const dbName = `tenancy_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${dbName}`;
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.close();
  });
  const executor = new BunPgQueryExecutor({ url: url.toString() });
  cleanups.push(() => executor.close());
  await migratePgStateStore(executor);
  const store = new PgStateStore(executor);
  return {
    store,
    async query(text, params = []) {
      const res = await executor.query<Record<string, unknown>>(text, params);
      return res.rows;
    },
  };
}

describe("Phase 2 tenancy store parity (SQLite + PostgreSQL)", () => {
  test.each(DATABASES)("CRUD, workspace membership, ownership and scoped invitations work on %s", async (database) => {
    const { store, query } = await openStore(database);
    const tenancy = store.tenancy!;
    const auth = store.auth!;

    // Seed two users directly (Better Auth writes these outside the tenancy store).
    if (database === "sqlite") {
      const now = Date.now();
      for (const id of ["usr_tenancy_1", "usr_tenancy_2"]) {
        await query(
          `INSERT INTO auth_users (id, name, email, email_verified, image, role, disabled, created_at, updated_at)
           VALUES (?, ?, ?, 1, NULL, 'member', 0, ?, ?)`,
          [id, id, `${id}@example.com`, now, now],
        );
      }
    } else {
      for (const id of ["usr_tenancy_1", "usr_tenancy_2"]) {
        await query(
          `INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at)
           VALUES ($1, $2, $3, TRUE, 'member', FALSE, NOW(), NOW())`,
          [id, id, `${id}@example.com`],
        );
      }
    }

    const org = await tenancy.createOrganization({ name: "Acme", slug: "acme" });
    expect((await tenancy.getOrganization(org.id))?.slug).toBe("acme");
    expect((await tenancy.getOrganizationBySlug("acme"))?.id).toBe(org.id);
    const updatedOrg = await tenancy.updateOrganization(org.id, { name: "Acme Labs" });
    expect(updatedOrg?.name).toBe("Acme Labs");
    const settings = await tenancy.saveOrganizationSettings(org.id, { defaultFactory: "later-ticket" });
    expect((await tenancy.getOrganizationSettings(org.id)).settings).toEqual(settings.settings);

    const ownerMember = await tenancy.addOrganizationMember(org.id, "usr_tenancy_1", "owner");
    expect(ownerMember.role).toBe("owner");
    await tenancy.addOrganizationMember(org.id, "usr_tenancy_2", "member");
    expect((await tenancy.listOrganizationMembers(org.id)).length).toBe(2);
    expect((await tenancy.updateOrganizationMember(org.id, "usr_tenancy_2", "admin"))?.role).toBe("admin");
    expect((await tenancy.listOrganizationMembershipsForUser("usr_tenancy_1"))[0]?.organizationId).toBe(org.id);

    const team = await tenancy.createTeam({ name: "Platform", organizationId: org.id });
    expect((await tenancy.getTeam(team.id))?.organizationId).toBe(org.id);
    const teamAdmin = await tenancy.addTeamMember(team.id, "usr_tenancy_1", "admin");
    expect(teamAdmin.role).toBe("admin");
    await tenancy.addTeamMember(team.id, "usr_tenancy_2", "member");
    expect((await tenancy.listTeamMembers(team.id)).length).toBe(2);
    expect((await tenancy.getTeam(team.id))?.memberCount).toBe(2);
    expect((await tenancy.updateTeamMember(team.id, "usr_tenancy_2", "admin"))?.role).toBe("admin");
    expect((await tenancy.listTeamMembershipsForUser("usr_tenancy_1"))[0]?.organizationId).toBe(org.id);
    expect(await tenancy.removeTeamMember(team.id, "usr_tenancy_2")).toBe(true);
    expect((await tenancy.getTeam(team.id))?.memberCount).toBe(1);
    expect((await tenancy.updateTeam(team.id, { name: "Core" }))?.name).toBe("Core");
    expect(await tenancy.deleteTeam(team.id)).toBe(true);

    const now = new Date().toISOString();
    const workspace = await store.createWorkspace({
      id: "ws-tenancy-1",
      name: "Tenancy Workspace",
      organizationId: org.id,
      ownerUserId: "usr_tenancy_1",
      kind: "shared",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    expect(workspace.organizationId).toBe(org.id);
    expect(workspace.ownerUserId).toBe("usr_tenancy_1");
    expect(workspace.kind).toBe("shared");
    const fetchedWorkspace = await store.getWorkspace(workspace.id);
    expect(fetchedWorkspace?.kind).toBe("shared");
    expect((await store.listWorkspaces({ organizationId: org.id, kind: "shared" })).map((w) => w.id)).toEqual([workspace.id]);

    const wsOwner = await tenancy.addWorkspaceMember(workspace.id, "usr_tenancy_1", "owner");
    expect(wsOwner.role).toBe("owner");
    await tenancy.addWorkspaceMember(workspace.id, "usr_tenancy_2", "viewer");
    expect((await tenancy.getWorkspaceMember(workspace.id, "usr_tenancy_2"))?.role).toBe("viewer");
    expect((await tenancy.updateWorkspaceMember(workspace.id, "usr_tenancy_2", "editor"))?.role).toBe("editor");
    expect((await tenancy.listWorkspaceMembers(workspace.id)).length).toBe(2);
    expect((await tenancy.listWorkspaceMembershipsForUser("usr_tenancy_2"))[0]?.role).toBe("editor");
    expect(await tenancy.removeWorkspaceMember(workspace.id, "usr_tenancy_2")).toBe(true);

    // Legacy ownership and scoped invitation storage.
    await store.createRun({
      id: "run-tenancy-1",
      scopePath: [],
      workerName: "implementer",
      harnessType: "mock",
      status: "queued",
      startedAt: now,
    });
    await tenancy.setRunOwner("run-tenancy-1", "usr_tenancy_1");
    expect((await store.getRun("run-tenancy-1"))?.ownerUserId).toBe("usr_tenancy_1");
    await tenancy.setTaskOwner("task-none", "usr_tenancy_1");

    const invitation = await auth.createInvitation({
      email: "invitee@example.com",
      role: "editor",
      scope: "workspace",
      organizationId: org.id,
      workspaceId: workspace.id,
      tokenHash: `hash-${database}-tenancy`,
      invitedBy: "usr_tenancy_1",
    });
    expect(invitation.scope).toBe("workspace");
    expect(invitation.workspaceId).toBe(workspace.id);
    const fetchedInvite = await auth.getInvitation(invitation.id);
    expect(fetchedInvite).toMatchObject({
      role: "editor",
      scope: "workspace",
      organizationId: org.id,
      workspaceId: workspace.id,
    });

    // Private per-(user, workspace) Factory Manager context and legacy private data migration.
    const legacyMsg = await store.appendWorkspaceMessage({
      workspaceId: workspace.id,
      role: "user",
      content: "legacy unscoped",
      createdAt: now,
    });
    expect(legacyMsg.userId).toBeUndefined();
    expect(await store.listWorkspaceMessages(workspace.id, { userId: "usr_tenancy_1" })).toHaveLength(0);
    await store.assignWorkspacePrivateDataToUser?.(workspace.id, "usr_tenancy_1");
    expect((await store.listWorkspaceMessages(workspace.id, { userId: "usr_tenancy_1" }))[0]?.id).toBe(legacyMsg.id);
    expect(await store.listWorkspaceMessages(workspace.id, { userId: "usr_tenancy_2" })).toHaveLength(0);
    const savedContext = await store.saveWorkspaceUserContext?.(workspace.id, "usr_tenancy_1", {
      preferences: { privateInstructions: "only mine" },
      sessionSummary: "private summary",
    });
    expect(savedContext?.preferences.privateInstructions).toBe("only mine");
    expect((await store.getWorkspaceUserContext?.(workspace.id, "usr_tenancy_1"))?.sessionSummary).toBe("private summary");
    expect(await store.getWorkspaceUserContext?.(workspace.id, "usr_tenancy_2")).toBeNull();

    expect(await tenancy.deleteOrganization(org.id)).toBe(true);
    expect(await tenancy.getOrganization(org.id)).toBeNull();
  });

  test.each(DATABASES)("stores org default factories, team override toggles and pinned resolution on %s", async (database) => {
    const { store } = await openStore(database);
    const tenancy = store.tenancy!;
    const org = await tenancy.createOrganization({ name: "Factory Org", slug: "factory-org" });
    const team = await tenancy.createTeam({ name: "Platform", organizationId: org.id });

    const initial = await tenancy.getOrganizationFactorySettings(org.id);
    expect(initial.allowTeamFactoryOverride).toBe(false);
    expect(initial.defaultFactory).toBeNull();

    const factory = {
      factoryName: "org-factory",
      files: { "factory.yaml": "schemaVersion: \"0.2.0\"\nname: org-factory\n" },
      snapshotId: `snap-org-${database}`,
      updatedAt: "2026-01-01T00:00:00.000Z",
      updatedByUserId: "usr_1",
    };
    const savedOrg = await tenancy.saveOrganizationFactorySettings(org.id, {
      defaultFactory: factory,
      allowTeamFactoryOverride: true,
    });
    expect(savedOrg.allowTeamFactoryOverride).toBe(true);
    expect(savedOrg.defaultFactory).toEqual(factory);
    expect((await tenancy.getOrganizationFactorySettings(org.id)).defaultFactory?.snapshotId).toBe(
      `snap-org-${database}`,
    );

    // Toggle update keeps the stored factory; clearing removes it.
    const toggled = await tenancy.saveOrganizationFactorySettings(org.id, {
      allowTeamFactoryOverride: false,
    });
    expect(toggled.allowTeamFactoryOverride).toBe(false);
    expect(toggled.defaultFactory?.files).toEqual(factory.files);
    const cleared = await tenancy.saveOrganizationFactorySettings(org.id, { defaultFactory: null });
    expect(cleared.defaultFactory).toBeNull();

    expect(await tenancy.getTeamFactoryOverride(team.id)).toBeNull();
    const teamFactory = {
      factoryName: "team-factory",
      files: { "factory.yaml": "schemaVersion: \"0.2.0\"\nname: team-factory\n" },
      snapshotId: `snap-team-${database}`,
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const savedTeam = await tenancy.saveTeamFactoryOverride(team.id, org.id, {
      factory: teamFactory,
    });
    expect(savedTeam.organizationId).toBe(org.id);
    expect(savedTeam.factory).toEqual(teamFactory);
    expect((await tenancy.getTeamFactoryOverride(team.id))?.factory?.factoryName).toBe(
      "team-factory",
    );
    const clearedTeam = await tenancy.saveTeamFactoryOverride(team.id, org.id, { factory: null });
    expect(clearedTeam.factory).toBeNull();

    const now = new Date().toISOString();
    await store.saveSnapshot({
      id: `snap-pin-${database}`,
      factoryName: "team-factory",
      compiledIr: {
        schemaVersion: "0.2.0",
        rootDir: "",
        name: "team-factory",
        codeForges: [],
        repositories: [],
        secrets: [],
        mcpServers: {},
        networkPolicy: null,
        integrations: [],
        foreman: "lead",
        workers: {},
        runners: {},
        skills: [],
        automations: {},
        webhooks: {},
        scorers: {},
        benchmarks: {},
      },
      createdAt: now,
    });
    const resolution = {
      source: "team" as const,
      reason: "team override",
      factoryName: "team-factory",
      factorySnapshotId: `snap-pin-${database}`,
    };
    await store.createTask({
      id: `task-pin-${database}`,
      snapshotId: `snap-pin-${database}`,
      triggerSource: "api",
      prompt: "pinned task",
      status: "queued",
      scopeStack: [],
      factoryResolution: resolution,
      createdAt: now,
      updatedAt: now,
    });
    expect((await store.getTask(`task-pin-${database}`))?.factoryResolution).toEqual(resolution);
    await store.createRun({
      id: `run-pin-${database}`,
      scopePath: [],
      workerName: "lead",
      harnessType: "mock",
      status: "queued",
      startedAt: now,
      factorySnapshotId: `snap-pin-${database}`,
      factoryResolution: resolution,
    });
    expect((await store.getRun(`run-pin-${database}`))?.factoryResolution).toEqual(resolution);
  });

  test.each(DATABASES)("schema parity includes the tenancy tables and columns on %s", async (database) => {
    const { query } = await openStore(database);
    const resolutionColumn =
      database === "sqlite" ? "factory_resolution_json" : "factory_resolution";
    const expected: Record<string, string[]> = {
      organizations: ["id", "name", "slug", "logo", "metadata", "created_at", "updated_at"],
      organization_settings: ["organization_id", "settings_json", "created_at", "updated_at"],
      organization_factory_settings: ["organization_id", "allow_team_factory_override", "default_factory_json", "created_at", "updated_at"],
      team_factory_overrides: ["team_id", "organization_id", "factory_json", "created_at", "updated_at"],
      organization_members: ["id", "organization_id", "user_id", "role", "created_at"],
      teams: ["id", "name", "organization_id", "member_count", "created_at", "updated_at"],
      team_members: ["id", "team_id", "user_id", "role", "membership_key", "created_at"],
      organization_invitations: ["id", "organization_id", "email", "role", "team_id", "status", "expires_at", "created_at", "inviter_id"],
      workspace_members: ["id", "workspace_id", "user_id", "role", "created_at", "updated_at"],
      workspace_messages: ["id", "workspace_id", "seq", "role", "content", "user_id", "created_at"],
      coordinator_events: ["id", "workspace_id", "kind", "dedupe_key", "user_id", "payload_json", "status"],
      workspace_user_context: ["workspace_id", "user_id", "preferences_json", "session_summary", "created_at", "updated_at"],
      user_questions: ["id", "run_id", "task_id", "workspace_id", "user_id", "questions_json", "status"],
      workspaces: ["id", "organization_id", "team_id", "owner_user_id", "kind"],
      runs: ["id", "owner_user_id", "workspace_id", resolutionColumn],
      tasks: ["id", "owner_user_id", "workspace_id", resolutionColumn],
      auth_sessions: ["id", "active_organization_id", "active_team_id"],
      auth_invitations: ["id", "scope", "organization_id", "team_id", "workspace_id"],
    };
    for (const [table, columns] of Object.entries(expected)) {
      const rows = database === "sqlite"
        ? await query(`PRAGMA table_info(${table})`)
        : await query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = $1`,
            [table],
          );
      const names = new Set(
        rows.map((row) => String(database === "sqlite" ? row.name : row.column_name)),
      );
      for (const column of columns) {
        expect(names.has(column), `${database} ${table}.${column}`).toBe(true);
      }
    }
  });
});
