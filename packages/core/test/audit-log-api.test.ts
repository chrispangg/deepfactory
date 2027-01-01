import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { seedTestAccount } from "./auth-helpers.ts";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  sanitizeAuditMetadata,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const OWNER_A = "sk-audit-owner-a";
const APPROVER_A = "sk-audit-approver-a";
const MANAGER_A = "sk-audit-manager-a";
const VIEWER_A = "sk-audit-viewer-a";
const OWNER_B = "sk-audit-owner-b";
const ADMIN_GLOBAL = "sk-audit-admin-global";
const ORG_OWNER = "sk-audit-org-owner";
const ORG_ADMIN = "sk-audit-org-admin";
const ORG_MEMBER = "sk-audit-org-member";
const ACCOUNT_USER_KEY = "sk-audit-account-user";

function authConfig(): ControlPlaneAuthConfig {
  return {
    enabled: true,
    sessionSecret: "audit-api-test-secret",
    apiKeys: [
      { key: OWNER_A, user: "owner-a", role: "owner", factories: ["ws-audit-a"] },
      { key: APPROVER_A, user: "approver-a", role: "approver", factories: ["ws-audit-a"] },
      { key: MANAGER_A, user: "manager-a", role: "manager", factories: ["ws-audit-a"] },
      { key: VIEWER_A, user: "viewer-a", role: "viewer", factories: ["ws-audit-a"] },
      { key: OWNER_B, user: "owner-b", role: "owner", factories: ["ws-audit-b"] },
      { key: ADMIN_GLOBAL, user: "global-admin", role: "admin" },
      { key: ORG_OWNER, user: "org-owner", role: "member" },
      { key: ORG_ADMIN, user: "org-admin", role: "member" },
      { key: ORG_MEMBER, user: "org-member", role: "member" },
    ],
  };
}

async function buildServer() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-audit-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const tenancy = stateStore.tenancy!;
  const now = "2026-12-31T00:00:00.000Z";
  const org = await tenancy.createOrganization({ id: "org-audit", name: "Audit Org", createdBy: "usr_bootstrap" });
  const team = await tenancy.createTeam({ id: "team-audit", organizationId: org.id, name: "Audit Team" });
  await tenancy.upsertOrganizationMember(org.id, "static-key:org-owner", "owner");
  await tenancy.upsertOrganizationMember(org.id, "static-key:org-admin", "admin");
  await tenancy.upsertOrganizationMember(org.id, "static-key:org-member", "member");
  for (const [id, name, factoryId, owner] of [
    ["ws-audit-a", "Audit A", "ws-audit-a", "static-key:owner-a"],
    ["ws-audit-b", "Audit B", "ws-audit-b", "static-key:owner-b"],
  ] as const) {
    await stateStore.createFactory({
      id,
      name,
      definitionMode: "auto",
      repos: [],
      status: "active",
      organizationId: org.id,
      teamId: team.id,
      ownerUserId: owner,
      kind: "shared",
      createdAt: now,
      updatedAt: now,
    });
  }
  await tenancy.upsertFactoryMember("ws-audit-a", "static-key:owner-a", "owner");
  await tenancy.upsertFactoryMember("ws-audit-a", "static-key:approver-a", "approver");
  await tenancy.upsertFactoryMember("ws-audit-a", "static-key:manager-a", "manager");
  await tenancy.upsertFactoryMember("ws-audit-a", "static-key:viewer-a", "viewer");
  await tenancy.upsertFactoryMember("ws-audit-b", "static-key:owner-b", "owner");
  const accountUser = seedTestAccount(stateStore, {
    name: "audit-account-user",
    email: "audit-account-user@example.com",
    role: "member",
    key: ACCOUNT_USER_KEY,
  });
  await tenancy.upsertFactoryMember("ws-audit-a", accountUser.userId, "owner");
  // Record a factory creation event through the API-visible audit store to cover scoping.
  await stateStore.appendAuditEvent({
    id: "aud_factory_a",
    timestamp: "2026-12-31T00:00:00.000Z",
    actorUserId: "static-key:owner-a",
    actorName: "owner-a",
    actorRole: "owner",
    action: "factory.created",
    targetType: "factory",
    targetId: "ws-audit-a",
    factoryId: "ws-audit-a",
    organizationId: org.id,
    teamId: team.id,
    metadata: { name: "Audit A" },
  });
  await stateStore.appendAuditEvent({
    id: "aud_factory_b",
    timestamp: "2026-12-31T00:00:00.500Z",
    actorUserId: "static-key:owner-b",
    actorName: "owner-b",
    actorRole: "owner",
    action: "factory.created",
    targetType: "factory",
    targetId: "ws-audit-b",
    factoryId: "ws-audit-b",
    organizationId: org.id,
    metadata: { name: "Audit B" },
  });

  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: {} });
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const eventBus = new ControlPlaneEventBus();
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses: { mock: new MockHarnessAdapter() },
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    eventBus,
    auth: authConfig(),
    notifications: { secretsDir: join(dir, "notification-secrets") },
  });
  const call = async (
    path: string,
    request: { method?: string; key?: string; body?: unknown } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (request.key) headers.authorization = `Bearer ${request.key}`;
    let body: string | undefined;
    if (request.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(request.body);
    }
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: request.method ?? "GET",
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
    return { status: res.status, json, text };
  };
  return { dir, stateStore, tenancy, org, team, handler, call };
}

describe("audit log REST API & scoping", () => {
  test("factory audit role matrix: owner/approver read; manager/viewer/non-member/cross-factory denied", async () => {
    const ctx = await buildServer();
    expect((await ctx.call("/api/v1/factories/ws-audit-a/audit")).status).toBe(401);

    for (const key of [OWNER_A, APPROVER_A]) {
      const res = await ctx.call("/api/v1/factories/ws-audit-a/audit", { key });
      expect(res.status, res.text).toBe(200);
      expect(res.json.events.map((event: any) => event.id)).toEqual(["aud_factory_a"]);
    }

    for (const key of [MANAGER_A, VIEWER_A]) {
      const res = await ctx.call("/api/v1/factories/ws-audit-a/audit", { key });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe("FORBIDDEN_ROLE");
    }

    // Cross-factory scoped key is denied and never leaks events.
    const cross = await ctx.call("/api/v1/factories/ws-audit-a/audit", { key: OWNER_B });
    expect(cross.status).toBe(403);
    expect(cross.json.code).toBe("FORBIDDEN_SCOPE");

    // Global instance admin gets no implicit Factory audit access.
    const adminDenied = await ctx.call("/api/v1/factories/ws-audit-a/audit", { key: ADMIN_GLOBAL });
    expect(adminDenied.status).toBe(403);
    expect(adminDenied.json.code).toBe("FORBIDDEN_SCOPE");

    // Explicit Factory membership grants the audit read to an instance admin.
    await ctx.tenancy.upsertFactoryMember("ws-audit-a", "static-key:global-admin", "owner");
    const adminMember = await ctx.call("/api/v1/factories/ws-audit-a/audit", { key: ADMIN_GLOBAL });
    expect(adminMember.status, adminMember.text).toBe(200);
    expect(adminMember.json.events.map((event: any) => event.id)).toEqual(["aud_factory_a"]);

    // Matching factoryId query is accepted; a different one is rejected.
    const same = await ctx.call("/api/v1/factories/ws-audit-a/audit?factoryId=ws-audit-a", { key: OWNER_A });
    expect(same.status).toBe(200);
    const mismatch = await ctx.call("/api/v1/factories/ws-audit-a/audit?factoryId=ws-audit-b", { key: OWNER_A });
    expect(mismatch.status).toBe(403);
    expect(mismatch.json.code).toBe("FORBIDDEN_SCOPE");
  });

  test("records notification, invitation, API key and gate-adjacent security events without secrets", async () => {
    const ctx = await buildServer();
    const secret = "whsec_super_secret_value_1234567890";
    const created = await ctx.call("/api/v1/factories/ws-audit-a/notifications", {
      method: "POST",
      key: OWNER_A,
      body: { kind: "t3code", name: "Audit destination", url: "https://hooks.example.com/audit", secret },
    });
    expect(created.status, created.text).toBe(201);
    const sid = created.json.subscription.id as string;

    const rotated = await ctx.call(`/api/v1/factories/ws-audit-a/notifications/${sid}`, {
      method: "PATCH",
      key: OWNER_A,
      body: { rotateSecret: true, name: "Audit destination edited" },
    });
    expect(rotated.status, rotated.text).toBe(200);
    const deleted = await ctx.call(`/api/v1/factories/ws-audit-a/notifications/${sid}`, {
      method: "DELETE",
      key: OWNER_A,
    });
    expect(deleted.status, deleted.text).toBe(200);

    const invite = await ctx.call("/api/v1/factories/ws-audit-a/invitations", {
      method: "POST",
      key: OWNER_A,
      body: { email: "invitee@example.com", role: "viewer" },
    });
    expect(invite.status, invite.text).toBe(201);
    const inviteId = invite.json.invitation.id as string;
    const revoked = await ctx.call(`/api/v1/factories/ws-audit-a/invitations/${inviteId}/revoke`, {
      method: "POST",
      key: OWNER_A,
    });
    expect(revoked.status, revoked.text).toBe(200);

    const keyCreated = await ctx.call("/api/v1/account/api-keys", {
      method: "POST",
      key: ACCOUNT_USER_KEY,
      body: { name: "audit-test-key" },
    });
    expect(keyCreated.status, keyCreated.text).toBe(201);
    const apiKeyId = keyCreated.json.apiKeyRecord.id as string;
    const keyRevoked = await ctx.call(`/api/v1/account/api-keys/${apiKeyId}`, {
      method: "DELETE",
      key: ACCOUNT_USER_KEY,
    });
    expect(keyRevoked.status, keyRevoked.text).toBe(200);

    const listed = await ctx.call("/api/v1/factories/ws-audit-a/audit?limit=50", { key: OWNER_A });
    expect(listed.status, listed.text).toBe(200);
    const actions = (listed.json.events as Array<{ action: string }>).map((event) => event.action);
    expect(actions).toContain("notification.subscription_created");
    expect(actions).toContain("notification.subscription_updated");
    expect(actions).toContain("notification.secret_rotated");
    expect(actions).toContain("notification.subscription_deleted");
    expect(actions).toContain("invitation.created");
    expect(actions).toContain("invitation.revoked");
    expect(listed.text).not.toContain(secret);
    expect(listed.text).not.toContain("df_pat_");
    for (const event of listed.json.events as Array<{ factoryId?: string }>) {
      expect(event.factoryId).toBe("ws-audit-a");
    }

    // Personal API key events are instance-level (no Factory scope) and visible on admin audit.
    const adminAudit = await ctx.call("/api/v1/admin/audit?limit=50", { key: ADMIN_GLOBAL });
    expect(adminAudit.status, adminAudit.text).toBe(200);
    const adminActions = (adminAudit.json.events as Array<{ action: string }>).map((event) => event.action);
    expect(adminActions).toContain("api_key.created");
    expect(adminActions).toContain("api_key.revoked");
    expect(adminAudit.text).not.toContain("df_pat_");
    const createdKeyEvent = (adminAudit.json.events as Array<{ action: string; metadata: Record<string, unknown> }>).find(
      (event) => event.action === "api_key.created",
    );
    expect(createdKeyEvent?.metadata.keyPrefix).toBe("[REDACTED]");

    // Server-side filter + query string safety.
    const filtered = await ctx.call("/api/v1/factories/ws-audit-a/audit?action=invitation.created&actor=owner-a", {
      key: OWNER_A,
    });
    expect(filtered.status).toBe(200);
    expect(filtered.json.events.length).toBeGreaterThanOrEqual(1);
    expect(filtered.json.events.every((event: any) => event.action === "invitation.created")).toBe(true);

    const badCursor = await ctx.call("/api/v1/factories/ws-audit-a/audit?cursor=not-a-cursor", { key: OWNER_A });
    expect(badCursor.status).toBe(400);
    const badSince = await ctx.call("/api/v1/factories/ws-audit-a/audit?since=yesterday", { key: OWNER_A });
    expect(badSince.status).toBe(400);
  });

  test("paginates with an opaque cursor and applies filters without duplicates", async () => {
    const ctx = await buildServer();
    for (let i = 0; i < 5; i++) {
      await ctx.stateStore.appendAuditEvent({
        id: `aud_page_${i}`,
        timestamp: `2026-12-31T00:01:0${i}.000Z`,
        actorUserId: "usr_page",
        actorName: "Page Tester",
        actorEmail: "page@example.com",
        actorRole: "member",
        action: i % 2 === 0 ? "team.updated" : "team.created",
        targetType: "team",
        targetId: "team-audit",
        organizationId: ctx.org.id,
        teamId: ctx.team.id,
        metadata: { index: i },
      });
    }

    const first = await ctx.call("/api/v1/organizations/org-audit/audit?limit=2", { key: ORG_OWNER });
    expect(first.status, first.text).toBe(200);
    expect(first.json.events).toHaveLength(2);
    expect(first.json.nextCursor).toBeTruthy();
    const seen = new Set(first.json.events.map((event: any) => event.id));

    let cursor = first.json.nextCursor as string;
    while (cursor) {
      const next = await ctx.call(
        `/api/v1/organizations/org-audit/audit?limit=2&cursor=${encodeURIComponent(cursor)}`,
        { key: ORG_OWNER },
      );
      expect(next.status, next.text).toBe(200);
      for (const event of next.json.events as Array<{ id: string }>) {
        expect(seen.has(event.id)).toBe(false);
        seen.add(event.id);
      }
      cursor = next.json.nextCursor;
    }
    expect(seen.size).toBeGreaterThanOrEqual(5);

    const onlyCreated = await ctx.call(
      "/api/v1/organizations/org-audit/audit?action=team.created&actor=page@example.com&targetType=team",
      { key: ORG_OWNER },
    );
    expect(onlyCreated.status, onlyCreated.text).toBe(200);
    expect(onlyCreated.json.events.length).toBeGreaterThanOrEqual(2);
    expect(onlyCreated.json.events.every((event: any) => event.action === "team.created")).toBe(true);
  });

  test("organization and instance audit scopes enforce roles and never leak Factory-scoped events", async () => {
    const ctx = await buildServer();
    const updated = await ctx.call("/api/v1/organizations/org-audit", {
      method: "PATCH",
      key: ORG_ADMIN,
      body: { name: "Audit Org Renamed" },
    });
    expect(updated.status, updated.text).toBe(200);

    for (const key of [ORG_OWNER, ORG_ADMIN, ADMIN_GLOBAL]) {
      const res = await ctx.call("/api/v1/organizations/org-audit/audit", { key });
      expect(res.status, res.text).toBe(200);
      expect(res.json.events.some((event: any) => event.action === "organization.updated")).toBe(true);
      expect(res.json.events.some((event: any) => event.factoryId)).toBe(false);
    }
    const memberDenied = await ctx.call("/api/v1/organizations/org-audit/audit", { key: ORG_MEMBER });
    expect(memberDenied.status).toBe(403);
    expect(memberDenied.json.code).toBe("FORBIDDEN_ROLE");
    const nonMemberDenied = await ctx.call("/api/v1/organizations/org-audit/audit", { key: OWNER_A });
    expect(nonMemberDenied.status).toBe(403);

    // Instance audit is global-admin only and excludes Factory-scoped events.
    for (const path of ["/api/v1/admin/audit", "/api/v1/audit"]) {
      const res = await ctx.call(path, { key: ADMIN_GLOBAL });
      expect(res.status, res.text).toBe(200);
      expect(res.json.events.some((event: any) => event.action === "organization.updated")).toBe(true);
      expect(res.json.events.some((event: any) => event.factoryId)).toBe(false);
    }
    for (const key of [ORG_OWNER, OWNER_A]) {
      expect((await ctx.call("/api/v1/admin/audit", { key })).status).toBe(403);
    }
    const factoryFilterDenied = await ctx.call("/api/v1/admin/audit?factoryId=ws-audit-a", {
      key: ADMIN_GLOBAL,
    });
    expect(factoryFilterDenied.status).toBe(403);
    expect(factoryFilterDenied.json.code).toBe("FORBIDDEN_SCOPE");
  });

  test("sanitizeAuditMetadata redacts sensitive keys and token strings", () => {
    const cleaned = sanitizeAuditMetadata({
      name: "webhook",
      password: "p@ss",
      secret: "whsec_123",
      apiKey: "sk-123",
      nested: { token: "abc", list: ["Bearer sk-raw-12345", "ok"] },
    });
    expect(cleaned.name).toBe("webhook");
    expect(cleaned.password).toBe("[REDACTED]");
    expect(cleaned.secret).toBe("[REDACTED]");
    expect(cleaned.apiKey).toBe("[REDACTED]");
    expect((cleaned.nested as any).token).toBe("[REDACTED]");
    expect(JSON.stringify(cleaned)).not.toContain("sk-raw-12345");
    expect(JSON.stringify(cleaned)).not.toContain("p@ss");
  });
});
