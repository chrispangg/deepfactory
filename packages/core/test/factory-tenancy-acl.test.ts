import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import type { StateStore, FactoryRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function buildServer(opts: { store?: StateStore } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-tenancy-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = opts.store ?? new SqliteStateStore(join(dir, "state.db"));
  if (!opts.store) cleanups.push(() => (stateStore as SqliteStateStore).close());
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
    onRunEvent: (runId, event, meta) => {
      eventBus.publish({
        type: "event",
        ...(meta.blueprintRunId ? { blueprintRunId: meta.blueprintRunId } : {}),
        runId,
        seq: meta.seq,
        payload: event,
      });
    },
    onRunUpdated: (run) => {
      eventBus.publish({
        type: "run_updated",
        runId: run.id,
        ...(run.factoryId ? { factoryId: run.factoryId } : {}),
        payload: run,
      });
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
        type: "blueprint_run_updated",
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
    auth: { enabled: true, sessionSecret: "tenancy-test-secret" },
  });
  const call = async (
    path: string,
    opts: {
      method?: string;
      cookie?: string;
      bearer?: string;
      body?: unknown;
    } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: opts.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
      }),
    );
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const setCookie = res.headers.get("set-cookie");
    return {
      status: res.status,
      json,
      text,
      setCookie,
      cookie: setCookie?.split(";")[0],
    };
  };
  return { dir, stateStore, handler, call };
}

async function signup(
  ctx: ReturnType<typeof buildServer>,
  email: string,
  name: string,
  inviteToken?: string,
) {
  const res = await ctx.call("/api/auth/sign-up/email", {
    method: "POST",
    ...(inviteToken ? { cookie: `df_invite=${encodeURIComponent(inviteToken)}` } : {}),
    body: { email, password: "password123", name },
  });
  return res;
}

async function bootstrapAdmin(ctx: ReturnType<typeof buildServer>, email = "admin@example.com") {
  const res = await signup(ctx, email, "Admin");
  expect(res.status, res.text).toBe(200);
  return res.cookie!;
}

async function inviteMember(
  ctx: ReturnType<typeof buildServer>,
  adminCookie: string,
  email: string,
) {
  const invite = await ctx.call("/api/v1/invitations", {
    method: "POST",
    cookie: adminCookie,
    body: { email, role: "member" },
  });
  expect(invite.status, invite.text).toBe(201);
  const member = await signup(ctx, email, email.split("@")[0]!, invite.json.token as string);
  expect(member.status, member.text).toBe(200);
  return member.cookie!;
}

describe("organization, team and Factory tenancy with membership ACLs", () => {
  test("personal Factories are private, auto-created per user, and global admins get no content bypass", async () => {
    const ctx = buildServer();
    const adminCookie = await bootstrapAdmin(ctx);
    const memberCookie = await inviteMember(ctx, adminCookie, "member@example.com");

    const adminMe = await ctx.call("/api/auth/me", { cookie: adminCookie });
    const memberMe = await ctx.call("/api/auth/me", { cookie: memberCookie });
    expect(adminMe.json.role).toBe("admin");
    expect(memberMe.json.role).toBe("member");

    const adminFactories = await ctx.call("/api/v1/me/factories", { cookie: adminCookie });
    expect(adminFactories.status).toBe(200);
    const adminPersonal = (adminFactories.json.factories as FactoryRecord[]).find(
      (f) => f.kind === "personal",
    );
    expect(adminPersonal).toBeTruthy();
    expect(adminPersonal!.organizationId).toBeUndefined();
    expect(adminPersonal!.teamId).toBeUndefined();
    expect(adminPersonal!.ownerUserId).toBe(adminMe.json.userId);

    const memberFactories = await ctx.call("/api/v1/me/factories", { cookie: memberCookie });
    const memberPersonal = (memberFactories.json.factories as FactoryRecord[]).find(
      (f) => f.kind === "personal",
    );
    expect(memberPersonal).toBeTruthy();
    expect(memberPersonal!.id).not.toBe(adminPersonal!.id);

    // Member cannot read another user's personal Factory; even instance admin only sees their own.
    expect((await ctx.call(`/api/v1/factories/${adminPersonal!.id}`, { cookie: memberCookie })).status).toBe(403);
    expect((await ctx.call(`/api/v1/factories/${adminPersonal!.id}/tasks`, { cookie: memberCookie })).status).toBe(403);
    expect((await ctx.call(`/api/v1/factories/${memberPersonal!.id}`, { cookie: adminCookie })).status).toBe(403);

    // Personal Factory is owner-only: cannot add members or invite.
    const memberUserId = memberMe.json.userId as string;
    expect(
      (
        await ctx.call(`/api/v1/factories/${adminPersonal!.id}/members`, {
          method: "POST",
          cookie: adminCookie,
          body: { userId: memberUserId, role: "viewer" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await ctx.call(`/api/v1/factories/${adminPersonal!.id}/invitations`, {
          method: "POST",
          cookie: adminCookie,
          body: { email: "member@example.com", role: "viewer" },
        })
      ).status,
    ).toBe(409);

    // Shared Factory created by admin is not readable by the member or by a non-member admin.
    const shared = await ctx.call("/api/v1/factories", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Shared Admin Factory" },
    });
    expect(shared.status).toBe(201);
    const sharedId = shared.json.factory.id as string;
    expect(shared.json.factory.organizationId).toBeTruthy();
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: adminCookie })).status).toBe(200);
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: memberCookie })).status).toBe(403);
    const memberList = await ctx.call("/api/v1/factories", { cookie: memberCookie });
    expect((memberList.json.factories as Array<{ factory: { id: string } }>).map((f) => f.factory.id)).not.toContain(sharedId);

    // Explicit membership unlocks capabilities and removing it revokes access.
    const added = await ctx.call(`/api/v1/factories/${sharedId}/members`, {
      method: "POST",
      cookie: adminCookie,
      body: { userId: memberUserId, role: "viewer" },
    });
    expect(added.status, added.text).toBe(201);
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: memberCookie })).status).toBe(200);
    expect(
      (
        await ctx.call(`/api/v1/factories/${sharedId}/tasks`, {
          method: "POST",
          cookie: memberCookie,
          body: { title: "Viewer cannot create" },
        })
      ).status,
    ).toBe(403);

    const promoted = await ctx.call(`/api/v1/factories/${sharedId}/members/${memberUserId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { role: "manager" },
    });
    expect(promoted.status).toBe(200);
    const task = await ctx.call(`/api/v1/factories/${sharedId}/tasks`, {
      method: "POST",
      cookie: memberCookie,
      body: { title: "Manager task" },
    });
    expect(task.status).toBe(201);
    expect(
      (
        await ctx.call(`/api/v1/factories/${sharedId}`, {
          method: "PATCH",
          cookie: memberCookie,
          body: { name: "Manager cannot rename" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await ctx.call(`/api/v1/factories/${sharedId}/members`, {
          method: "GET",
          cookie: memberCookie,
        })
      ).status,
    ).toBe(403);

    // Last owner guard on Factory and org.
    const removeOwner = await ctx.call(`/api/v1/factories/${sharedId}/members/${adminMe.json.userId}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(removeOwner.status).toBe(409);
    expect(removeOwner.json.code).toBe("LAST_OWNER");

    const removed = await ctx.call(`/api/v1/factories/${sharedId}/members/${memberUserId}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(removed.status).toBe(200);
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: memberCookie })).status).toBe(403);

    // A shared Factory created by the member is invisible to the instance admin until explicit membership.
    const memberShared = await ctx.call("/api/v1/factories", {
      method: "POST",
      cookie: memberCookie,
      body: { name: "Member Shared Factory" },
    });
    expect(memberShared.status).toBe(201);
    const memberSharedId = memberShared.json.factory.id as string;
    expect((await ctx.call(`/api/v1/factories/${memberSharedId}`, { cookie: adminCookie })).status).toBe(403);
    expect(
      (
        await ctx.call(`/api/v1/factories/${memberSharedId}/tasks`, {
          method: "GET",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(403);
    // Admin can still manage membership metadata for a Factory (explicitly joining unlocks content).
    const adminJoin = await ctx.call(`/api/v1/factories/${memberSharedId}/members`, {
      method: "POST",
      cookie: adminCookie,
      body: { userId: adminMe.json.userId, role: "approver" },
    });
    expect(adminJoin.status).toBe(201);
    expect((await ctx.call(`/api/v1/factories/${memberSharedId}`, { cookie: adminCookie })).status).toBe(200);
  });

  test("organization, team and Factory CRUD, invitations, email match, one-time use, expiry and leave guards", async () => {
    const ctx = buildServer();
    const adminCookie = await bootstrapAdmin(ctx);
    const adminMe = await ctx.call("/api/auth/me", { cookie: adminCookie });
    const adminId = adminMe.json.userId as string;
    const memberCookie = await inviteMember(ctx, adminCookie, "member@example.com");
    const memberMe = await ctx.call("/api/auth/me", { cookie: memberCookie });
    const memberId = memberMe.json.userId as string;

    const orgRes = await ctx.call("/api/v1/organizations", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Acme", slug: "acme" },
    });
    expect(orgRes.status, orgRes.text).toBe(201);
    const orgId = orgRes.json.organization.id as string;
    expect(orgRes.json.organization.role).toBe("owner");

    // Duplicate slug rejected.
    expect(
      (
        await ctx.call("/api/v1/organizations", {
          method: "POST",
          cookie: memberCookie,
          body: { name: "Other", slug: "acme" },
        })
      ).status,
    ).toBe(409);

    expect((await ctx.call(`/api/v1/organizations/${orgId}`, { cookie: memberCookie })).status).toBe(403);

    const teamRes = await ctx.call(`/api/v1/organizations/${orgId}/teams`, {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Platform" },
    });
    expect(teamRes.status, teamRes.text).toBe(201);
    const teamId = teamRes.json.team.id as string;

    // Org invite to an existing user, accepted with matching email.
    const orgInvite = await ctx.call(`/api/v1/organizations/${orgId}/invitations`, {
      method: "POST",
      cookie: adminCookie,
      body: { email: "MEMBER@example.com", role: "member", expiresInHours: 2 },
    });
    expect(orgInvite.status, orgInvite.text).toBe(201);
    expect(orgInvite.json.invitation.email).toBe("member@example.com");
    expect(orgInvite.json.token).toStartWith("df_inv_");
    expect(orgInvite.json.inviteUrl).toContain("/invite/");
    const orgToken = orgInvite.json.token as string;

    // Pending list for the invitee.
    const pending = await ctx.call("/api/v1/invitations/pending", { cookie: memberCookie });
    expect(pending.status).toBe(200);
    expect((pending.json.invitations as Array<{ token?: string; email: string }>)[0]?.email).toBe(
      "member@example.com",
    );
    expect(JSON.stringify(pending.json)).not.toContain(orgToken);

    // Wrong email cannot accept.
    const otherCookie = await inviteMember(ctx, adminCookie, "other@example.com");
    expect(
      (
        await ctx.call("/api/v1/invitations/accept", {
          method: "POST",
          cookie: otherCookie,
          body: { token: orgToken },
        })
      ).status,
    ).toBe(403);

    const accepted = await ctx.call("/api/v1/invitations/accept", {
      method: "POST",
      cookie: memberCookie,
      body: { token: orgToken },
    });
    expect(accepted.status, accepted.text).toBe(200);
    expect(accepted.json).toMatchObject({ accepted: true, targetType: "organization", targetId: orgId });
    expect((await ctx.call(`/api/v1/organizations/${orgId}`, { cookie: memberCookie })).status).toBe(200);
    // One-time use.
    expect(
      (
        await ctx.call("/api/v1/invitations/accept", {
          method: "POST",
          cookie: memberCookie,
          body: { token: orgToken },
        })
      ).status,
    ).toBe(409);

    // Revoke and expiry.
    const toRevoke = await ctx.call(`/api/v1/organizations/${orgId}/invitations`, {
      method: "POST",
      cookie: adminCookie,
      body: { email: "other@example.com", role: "member" },
    });
    expect(toRevoke.status).toBe(201);
    expect(
      (
        await ctx.call(
          `/api/v1/organizations/${orgId}/invitations/${toRevoke.json.invitation.id}/revoke`,
          { method: "POST", cookie: adminCookie },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await ctx.call("/api/v1/invitations/accept", {
          method: "POST",
          cookie: otherCookie,
          body: { token: toRevoke.json.token },
        })
      ).json.code,
    ).toBe("INVITATION_REVOKED");

    const expiring = await ctx.call(`/api/v1/organizations/${orgId}/invitations`, {
      method: "POST",
      cookie: adminCookie,
      body: { email: "other@example.com", role: "member", expiresInHours: 1 },
    });
    expect(expiring.status).toBe(201);
    const sqlite = (ctx.stateStore as unknown as {
      sqlite: { query: (sql: string) => { run: (...a: unknown[]) => unknown } };
    }).sqlite;
    sqlite
      .query("UPDATE scoped_invitations SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), String(expiring.json.invitation.id));
    expect(
      (
        await ctx.call("/api/v1/invitations/accept", {
          method: "POST",
          cookie: otherCookie,
          body: { token: expiring.json.token },
        })
      ).json.code,
    ).toBe("INVITATION_EXPIRED");

    // Team invitation accepted adds team membership and keeps org membership.
    const teamInvite = await ctx.call(`/api/v1/teams/${teamId}/invitations`, {
      method: "POST",
      cookie: adminCookie,
      body: { email: "other@example.com", role: "admin" },
    });
    expect(teamInvite.status, teamInvite.text).toBe(201);
    const teamAccept = await ctx.call("/api/v1/invitations/accept", {
      method: "POST",
      cookie: otherCookie,
      body: { token: teamInvite.json.token },
    });
    expect(teamAccept.status, teamAccept.text).toBe(200);
    const teams = await ctx.call(`/api/v1/organizations/${orgId}/teams`, { cookie: otherCookie });
    expect(teams.status).toBe(200);
    expect((teams.json.teams as Array<{ id: string }>).some((t) => t.id === teamId)).toBe(true);

    // Factory created in org/team by owner; membership grants role capabilities; owner guard.
    const factoryRes = await ctx.call("/api/v1/factories", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Platform Factory", organizationId: orgId, teamId },
    });
    expect(factoryRes.status, factoryRes.text).toBe(201);
    const factoryId = factoryRes.json.factory.id as string;
    expect(factoryRes.json.factory.organizationId).toBe(orgId);
    expect(factoryRes.json.factory.teamId).toBe(teamId);

    // Member of org (role member) can read org/teams but not manage metadata.
    expect(
      (
        await ctx.call(`/api/v1/factories/${factoryId}/members`, {
          method: "POST",
          cookie: memberCookie,
          body: { userId: memberId, role: "owner" },
        })
      ).status,
    ).toBe(403);

    const addManager = await ctx.call(`/api/v1/factories/${factoryId}/members`, {
      method: "POST",
      cookie: adminCookie,
      body: { userId: memberId, role: "manager" },
    });
    expect(addManager.status, addManager.text).toBe(201);
    expect((await ctx.call(`/api/v1/factories/${factoryId}/members`, { cookie: memberCookie })).status).toBe(403);
    expect((await ctx.call(`/api/v1/factories/${factoryId}`, { cookie: memberCookie })).status).toBe(200);

    // Manager cannot invite; owner can, and the invitee can sign up through the invite link.
    expect(
      (
        await ctx.call(`/api/v1/factories/${factoryId}/invitations`, {
          method: "POST",
          cookie: memberCookie,
          body: { email: "newbie@example.com", role: "approver" },
        })
      ).status,
    ).toBe(403);
    const factoryInvite = await ctx.call(`/api/v1/factories/${factoryId}/invitations`, {
      method: "POST",
      cookie: adminCookie,
      body: { email: "newbie@example.com", role: "approver", expiresInHours: 1 },
    });
    expect(factoryInvite.status, factoryInvite.text).toBe(201);
    const claim = await ctx.call(
      `/api/auth/invite?token=${encodeURIComponent(factoryInvite.json.token)}`,
    );
    expect(claim.status).toBe(200);
    expect(claim.setCookie).toContain("df_invite=");
    const newbie = await signup(
      ctx,
      "newbie@example.com",
      "Newbie",
      factoryInvite.json.token as string,
    );
    expect(newbie.status, newbie.text).toBe(200);
    const newbieList = await ctx.call("/api/v1/me/factories", { cookie: newbie.cookie! });
    expect(
      (newbieList.json.factories as FactoryRecord[]).some((f) => f.id === factoryId),
    ).toBe(true);

    // Factory owners: add another owner, then original owner can leave; last owner cannot leave.
    const addOwner = await ctx.call(`/api/v1/factories/${factoryId}/members/${memberId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { role: "manager" },
    });
    expect(addOwner.status).toBe(200);
    expect(
      (
        await ctx.call(`/api/v1/factories/${factoryId}/members/${adminId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(409);
    const promoteMemberOwner = await ctx.call(`/api/v1/factories/${factoryId}/members/${memberId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { role: "owner" },
    });
    expect(promoteMemberOwner.status).toBe(200);
    expect(
      (
        await ctx.call(`/api/v1/factories/${factoryId}/members/${adminId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(200);

    // Organization last-owner guard and team last-admin guard.
    expect(
      (
        await ctx.call(`/api/v1/organizations/${orgId}/members/${adminId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(409);
    const soloTeam = await ctx.call(`/api/v1/organizations/${orgId}/teams`, {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Solo Team" },
    });
    expect(soloTeam.status).toBe(201);
    expect(
      (
        await ctx.call(`/api/v1/teams/${soloTeam.json.team.id}/members/${adminId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(409);

    // Deleting a team/organization with Factories is guarded.
    expect(
      (
        await ctx.call(`/api/v1/teams/${teamId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await ctx.call(`/api/v1/organizations/${orgId}`, {
          method: "DELETE",
          cookie: adminCookie,
        })
      ).status,
    ).toBe(409);
  });

  test("legacy SQLite databases migrate Factories to the default org/team and create personal Factories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-tenancy-migrate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "state.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE auth_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        image TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE factories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        goal TEXT,
        instructions TEXT,
        definition_mode TEXT NOT NULL DEFAULT 'auto',
        definition_name TEXT,
        definition_source_json TEXT,
        repos_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at TEXT,
        last_wake_at TEXT,
        wake_count_window INTEGER NOT NULL DEFAULT 0,
        wake_window_started_at TEXT,
        session_summary TEXT,
        next_task_seq INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const now = Date.now();
    raw.query(
      "INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 0, ?, ?)",
    ).run("u-admin", "Admin", "admin@example.com", "admin", now - 1000, now - 1000);
    raw.query(
      "INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 0, ?, ?)",
    ).run("u-member", "Member", "member@example.com", "member", now, now);
    raw.query(
      "INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 0, ?, ?)",
    ).run("u-operator", "Operator", "operator@example.com", "operator", now + 1, now + 1);
    raw.query(
      "INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 0, ?, ?)",
    ).run("u-viewer", "Viewer", "viewer@example.com", "viewer", now + 2, now + 2);
    raw.query(
      "INSERT INTO factories (id, name, goal, definition_mode, repos_json, status, version, wake_count_window, next_task_seq, created_at, updated_at) VALUES (?, ?, ?, 'auto', '[]', 'active', 0, 0, 1, ?, ?)",
    ).run("ws-legacy", "Legacy Factory", "Keep me", new Date(now).toISOString(), new Date(now).toISOString());
    raw.close();

    const store = new SqliteStateStore(dbPath);
    cleanups.push(() => store.close());
    const legacy = await store.getFactory("ws-legacy");
    const members = await store.tenancy!.listFactoryMembers("ws-legacy");
    const orgs = await store.tenancy!.listOrganizations();
    const orgMembers = await store.tenancy!.listOrganizationMembers("org-default");
    const teams = await store.tenancy!.listTeams("org-default");
    const personals = await store.listFactories({ kind: "personal", limit: 10 });
    expect(legacy).toMatchObject({
      id: "ws-legacy",
      name: "Legacy Factory",
      goal: "Keep me",
      kind: "shared",
      organizationId: "org-default",
      teamId: "team-default",
      ownerUserId: "u-admin",
    });
    const memberRoles = Object.fromEntries(members.map((m) => [m.userId, m.role]));
    expect(memberRoles).toEqual({
      "u-admin": "owner",
      "u-member": "manager",
      "u-operator": "manager",
      "u-viewer": "viewer",
    });
    expect(orgs.some((o) => o.id === "org-default")).toBe(true);
    expect(orgMembers.some((m) => m.userId === "u-admin" && m.role === "owner")).toBe(true);
    expect(
      orgMembers.some((m) => m.userId === "u-viewer" && m.role === "member"),
    ).toBe(true);
    expect(teams.some((t) => t.id === "team-default" && t.organizationId === "org-default")).toBe(true);
    expect(personals.map((f) => f.ownerUserId).sort()).toEqual([
      "u-admin",
      "u-member",
      "u-operator",
      "u-viewer",
    ]);
    expect(personals.every((f) => f.kind === "personal" && !f.organizationId && !f.teamId)).toBe(true);
  });

  test("organization/team/factory tenancy store works with PostgreSQL", async () => {
    if (!POSTGRES_URL) return;
    const name = `factory_tenancy_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(POSTGRES_URL);
    url.pathname = `/${name}`;
    const store = await connectPgStateStore(url.toString());
    cleanups.push(async () => {
      await store.close();
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    });

    const now = new Date().toISOString();
    // Exercise the tenancy store methods directly with arbitrary user IDs (no auth user FK).
    const org = await store.tenancy!.createOrganization({ name: "PG Org", createdBy: "u1" });
    await store.tenancy!.upsertOrganizationMember(org.id, "u1", "owner");
    const team = await store.tenancy!.createTeam({ organizationId: org.id, name: "PG Team" });
    await store.tenancy!.upsertTeamMember(team.id, "u1", "admin");
    const orgMember = await store.tenancy!.getOrganizationMember(org.id, "u1");
    expect(orgMember?.role).toBe("owner");
    const teamMember = await store.tenancy!.getTeamMember(team.id, "u1");
    expect(teamMember?.role).toBe("admin");

    const factory = await store.createFactory({
      id: "ws-pg-tenancy",
      name: "PG Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      organizationId: org.id,
      teamId: team.id,
      ownerUserId: "u1",
      kind: "shared",
      createdAt: now,
      updatedAt: now,
    });
    expect(factory.organizationId).toBe(org.id);
    await store.tenancy!.upsertFactoryMember(factory.id, "u2", "approver");
    const memberships = await store.tenancy!.listFactoryMembershipsForUser("u2");
    expect(memberships).toEqual([
      expect.objectContaining({ factoryId: factory.id, role: "approver" }),
    ]);
    const invite = await store.tenancy!.createScopedInvitation({
      tokenHash: "hash-pg-1",
      email: "U2@example.com",
      targetType: "factory",
      targetId: factory.id,
      role: "viewer",
    });
    expect(invite.email).toBe("u2@example.com");
    expect(await store.tenancy!.acceptScopedInvitation(invite.id, "u2", now)).toBe(true);
    expect(await store.tenancy!.acceptScopedInvitation(invite.id, "u2", now)).toBe(false);
    const personal = await store.tenancy!.ensurePersonalFactory({ userId: "u1", userName: "PG" });
    expect(personal.kind).toBe("personal");
    expect(personal.organizationId).toBeUndefined();
    expect((await store.listFactories({ organizationId: org.id })).map((f) => f.id)).toEqual([
      factory.id,
    ]);
    await store.tenancy!.removeFactoryMember(factory.id, "u2");
    expect((await store.tenancy!.getFactoryMember(factory.id, "u2"))).toBeNull();
  });
});
