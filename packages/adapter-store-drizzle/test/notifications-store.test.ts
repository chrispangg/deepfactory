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
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-notify-store-parity-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `notifywebhooks_${randomUUID().replaceAll("-", "")}`;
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

describe.each(DATABASES)("outbound notification storage (%s)", (database) => {
  test("subscriptions: create, list newest-first, get, update and delete", async () => {
    const store = await openStore(database);
    const now = "2026-12-31T00:00:00.000Z";
    const factory = await store.createFactory({
      id: `ws-notify-${database}`,
      name: "Notify",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await store.createNotificationSubscription({
      id: "nsub_1",
      factoryId: factory.id,
      kind: "t3code",
      name: "First",
      url: "https://hooks.example.com/1",
      secretCiphertext: "cipher-1",
      secretLast4: "1234",
      events: ["run_updated", "gate_opened"],
      format: "t3code",
      enabled: true,
      createdBy: "user-1",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    await store.createNotificationSubscription({
      id: "nsub_2",
      factoryId: factory.id,
      kind: "teams",
      name: "Second",
      url: "https://teams.example.com/hook",
      events: ["*"],
      format: "teams",
      enabled: false,
      createdAt: "2026-12-31T01:00:00.000Z",
    });

    const listed = await store.listNotificationSubscriptions(factory.id);
    expect(listed.map((s) => s.id)).toEqual(["nsub_2", "nsub_1"]);
    expect(listed[1]).toMatchObject({
      kind: "t3code",
      name: "First",
      secretCiphertext: "cipher-1",
      secretLast4: "1234",
      events: ["run_updated", "gate_opened"],
      format: "t3code",
      enabled: true,
      createdBy: "user-1",
    });
    expect(listed[0]).toMatchObject({ enabled: false, events: ["*"], secretCiphertext: null });

    const fetched = await store.getNotificationSubscription("nsub_1");
    expect(fetched?.name).toBe("First");

    const updated = await store.updateNotificationSubscription("nsub_1", {
      name: "Renamed",
      url: "https://hooks.example.com/updated",
      events: ["gate_opened"],
      enabled: false,
      secretCiphertext: "cipher-2",
      secretLast4: "5678",
      updatedAt: "2026-12-31T02:00:00.000Z",
    });
    expect(updated).toMatchObject({
      name: "Renamed",
      url: "https://hooks.example.com/updated",
      events: ["gate_opened"],
      enabled: false,
      secretCiphertext: "cipher-2",
      secretLast4: "5678",
      updatedAt: "2026-12-31T02:00:00.000Z",
    });
    expect(await store.updateNotificationSubscription("nsub_missing", { name: "x" })).toBeNull();

    expect(await store.deleteNotificationSubscription("nsub_2")).toBe(true);
    expect(await store.deleteNotificationSubscription("nsub_2")).toBe(false);
    expect((await store.listNotificationSubscriptions(factory.id)).map((s) => s.id)).toEqual([
      "nsub_1",
    ]);
  });

  test("deliveries: idempotent enqueue, claim due, complete, fail, replay, list and cascade", async () => {
    const store = await openStore(database);
    const now = "2026-12-31T00:00:00.000Z";
    const factory = await store.createFactory({
      id: `ws-notify-deliv-${database}`,
      name: "Notify",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await store.createNotificationSubscription({
      id: "nsub_deliv",
      factoryId: factory.id,
      kind: "generic",
      name: "Generic",
      url: "https://hooks.example.com/g",
      events: ["*"],
      format: "generic",
      createdAt: now,
    });

    const first = await store.enqueueNotificationDelivery({
      id: "ndlv_1",
      subscriptionId: "nsub_deliv",
      factoryId: factory.id,
      eventId: "evt_1",
      eventType: "run_updated",
      payloadJson: "{}",
      createdAt: now,
    });
    expect(first.id).toBe("ndlv_1");
    expect(first.status).toBe("pending");
    // Duplicate (subscription_id, event_id) is ignored and returns the existing row.
    const duplicate = await store.enqueueNotificationDelivery({
      id: "ndlv_other",
      subscriptionId: "nsub_deliv",
      factoryId: factory.id,
      eventId: "evt_1",
      eventType: "run_updated",
      payloadJson: "{}",
      createdAt: now,
    });
    expect(duplicate.id).toBe("ndlv_1");

    // Future-scheduled failed row is not due yet.
    await store.enqueueNotificationDelivery({
      id: "ndlv_future",
      subscriptionId: "nsub_deliv",
      factoryId: factory.id,
      eventId: "evt_2",
      eventType: "run_updated",
      payloadJson: "{}",
      status: "failed",
      attempt: 1,
      nextAttemptAt: "2026-12-31T01:00:00.000Z",
      createdAt: now,
    });

    const due = await store.claimDueNotificationDeliveries("2026-12-31T00:00:00.000Z", 10);
    expect(due.map((d) => d.id)).toEqual(["ndlv_1"]);
    expect(due[0]!.status).toBe("delivering");
    // Claiming again does not hand the same row to another worker.
    expect(await store.claimDueNotificationDeliveries("2026-12-31T00:00:00.000Z", 10)).toEqual([]);

    const completed = await store.completeNotificationDelivery("ndlv_1", {
      httpStatus: 204,
      responseMs: 42,
      deliveredAt: "2026-12-31T00:00:01.000Z",
    });
    expect(completed).toMatchObject({
      status: "delivered",
      httpStatus: 204,
      responseMs: 42,
      deliveredAt: "2026-12-31T00:00:01.000Z",
      error: null,
    });

    // The scheduled row becomes due and fails into retry scheduling.
    const dueFuture = await store.claimDueNotificationDeliveries("2026-12-31T01:00:00.000Z", 10);
    expect(dueFuture.map((d) => d.id)).toEqual(["ndlv_future"]);
    const failed = await store.failNotificationDelivery("ndlv_future", {
      attempt: 2,
      status: "failed",
      httpStatus: 500,
      error: "HTTP 500",
      responseMs: 15,
      nextAttemptAt: "2026-12-31T01:00:10.000Z",
    });
    expect(failed).toMatchObject({
      status: "failed",
      attempt: 2,
      httpStatus: 500,
      error: "HTTP 500",
      responseMs: 15,
      nextAttemptAt: "2026-12-31T01:00:10.000Z",
    });

    const replayed = await store.replayNotificationDelivery(
      "ndlv_future",
      "2026-12-31T02:00:00.000Z",
    );
    expect(replayed).toMatchObject({
      status: "pending",
      attempt: 0,
      httpStatus: null,
      error: null,
      responseMs: null,
      nextAttemptAt: "2026-12-31T02:00:00.000Z",
      deliveredAt: null,
    });
    expect(
      await store.replayNotificationDelivery("ndlv_1", "2026-12-31T02:00:00.000Z"),
    ).toBeNull();

    const listed = await store.listNotificationDeliveries("nsub_deliv", 10);
    expect(listed.map((d) => d.id)).toEqual(["ndlv_future", "ndlv_1"]);
    expect((await store.getNotificationDelivery("ndlv_1"))?.status).toBe("delivered");

    // Deleting the subscription cascades its delivery rows.
    await store.deleteNotificationSubscription("nsub_deliv");
    expect(await store.getNotificationDelivery("ndlv_1")).toBeNull();
    expect(await store.listNotificationDeliveries("nsub_deliv", 10)).toEqual([]);
  });

  test("per-Factory event sequence is monotonic and independent", async () => {
    const store = await openStore(database);
    expect(await store.nextNotificationSequence!("ws-a")).toBe(1);
    expect(await store.nextNotificationSequence!("ws-a")).toBe(2);
    expect(await store.nextNotificationSequence!("ws-b")).toBe(1);
    expect(await store.nextNotificationSequence!("ws-a")).toBe(3);
  });
});
