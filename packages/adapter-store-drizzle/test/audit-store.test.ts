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
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-audit-store-parity-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `auditlog_${randomUUID().replaceAll("-", "")}`;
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

describe.each(DATABASES)("audit event storage (%s)", (database) => {
  test("appends newest-first, filters, paginates with a cursor and keeps metadata", async () => {
    const store = await openStore(database);
    const base = "2026-12-31T00:00:00.000Z";
    const first = await store.appendAuditEvent({
      id: "aud_1",
      timestamp: "2026-12-31T00:00:01.000Z",
      actorUserId: "usr_ada",
      actorName: "Ada Lovelace",
      actorEmail: "Ada@Example.com",
      actorRole: "admin",
      action: "factory.created",
      targetType: "factory",
      targetId: "ws-a",
      factoryId: "ws-a",
      organizationId: "org-1",
      teamId: "team-1",
      metadata: { name: "Alpha", repoCount: 2, nested: { flag: true } },
      userAgent: "test-agent/1.0",
    });
    expect(first).toMatchObject({
      id: "aud_1",
      actorUserId: "usr_ada",
      action: "factory.created",
      targetType: "factory",
      targetId: "ws-a",
      factoryId: "ws-a",
      organizationId: "org-1",
      teamId: "team-1",
      metadata: { name: "Alpha", repoCount: 2, nested: { flag: true } },
      userAgent: "test-agent/1.0",
    });

    await store.appendAuditEvent({
      id: "aud_2",
      timestamp: "2026-12-31T00:00:02.000Z",
      actorUserId: "usr_bob",
      actorName: "Bob",
      actorEmail: "bob@example.com",
      actorRole: "member",
      action: "notification.subscription_created",
      targetType: "notification_subscription",
      targetId: "nsub_1",
      factoryId: "ws-a",
      organizationId: "org-1",
      metadata: { kind: "t3code" },
    });
    await store.appendAuditEvent({
      id: "aud_3",
      timestamp: "2026-12-31T00:00:03.000Z",
      actorUserId: "usr_ada",
      actorName: "Ada Lovelace",
      actorEmail: "ada@example.com",
      actorRole: "admin",
      action: "user.role_changed",
      targetType: "user",
      targetId: "usr_bob",
      metadata: { fromRole: "member", toRole: "admin" },
    });
    await store.appendAuditEvent({
      id: "aud_4",
      timestamp: "2026-12-31T00:00:04.000Z",
      actorUserId: "usr_bob",
      actorName: "Bob",
      actorEmail: "bob@example.com",
      actorRole: "member",
      action: "organization.updated",
      targetType: "organization",
      targetId: "org-2",
      organizationId: "org-2",
      metadata: { fromName: "Old", toName: "New" },
    });

    const all = await store.listAuditEvents({ limit: 10 });
    expect(all.map((event) => event.id)).toEqual(["aud_4", "aud_3", "aud_2", "aud_1"]);

    const page1 = await store.listAuditEvents({ limit: 2 });
    expect(page1.map((event) => event.id)).toEqual(["aud_4", "aud_3"]);
    const page2 = await store.listAuditEvents({
      limit: 2,
      cursor: { id: "aud_3", timestamp: "2026-12-31T00:00:03.000Z" },
    });
    expect(page2.map((event) => event.id)).toEqual(["aud_2", "aud_1"]);

    expect((await store.listAuditEvents({ action: "gate.answered" }))).toEqual([]);
    expect((await store.listAuditEvents({ action: "notification.subscription_created" })).map((e) => e.id)).toEqual(["aud_2"]);
    expect((await store.listAuditEvents({ actor: "ada@example" })).map((e) => e.id)).toEqual(["aud_3", "aud_1"]);
    expect((await store.listAuditEvents({ actorUserId: "usr_bob" })).map((e) => e.id)).toEqual(["aud_4", "aud_2"]);
    expect((await store.listAuditEvents({ targetType: "user" })).map((e) => e.id)).toEqual(["aud_3"]);
    expect((await store.listAuditEvents({ targetType: "user", targetId: "usr_bob" })).map((e) => e.id)).toEqual(["aud_3"]);
    expect((await store.listAuditEvents({ factoryId: "ws-a" })).map((e) => e.id)).toEqual(["aud_2", "aud_1"]);
    expect((await store.listAuditEvents({ organizationId: "org-1" })).map((e) => e.id)).toEqual(["aud_2", "aud_1"]);
    expect((await store.listAuditEvents({ teamId: "team-1" })).map((e) => e.id)).toEqual(["aud_1"]);
    expect((await store.listAuditEvents({ organizationId: "org-1", excludeFactoryScoped: true }))).toEqual([]);
    expect((await store.listAuditEvents({ excludeFactoryScoped: true })).map((e) => e.id)).toEqual(["aud_4", "aud_3"]);
    expect((await store.listAuditEvents({ since: "2026-12-31T00:00:02.000Z", until: "2026-12-31T00:00:03.000Z" })).map((e) => e.id)).toEqual(["aud_3", "aud_2"]);
    expect(base).toBe("2026-12-31T00:00:00.000Z");
  });
});
