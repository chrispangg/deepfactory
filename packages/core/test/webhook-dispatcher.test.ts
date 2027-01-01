import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalOutboundEvent, StateStore } from "@deepagentsdk/factory-protocol";
import { SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  buildOutboundEventData,
  computeWebhookSignature,
  DEFAULT_T3CODE_EVENTS,
  isKnownNotificationFormat,
  isPrivateAddress,
  isRunUpdatedTransition,
  NotificationSecretStore,
  redactWebhookUrl,
  renderNotificationBody,
  renderTeamsAdaptiveCard,
  validateNotificationUrl,
  verifyWebhookSignature,
  WebhookEventDispatcher,
  WEBHOOK_MAX_ATTEMPTS,
  type WebhookFetchLike,
} from "../src/index.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makeStore(): Promise<SqliteStateStore> {
  const dir = tempDir("deepfactory-notify-store-");
  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  return store;
}

let factorySeq = 0;
async function makeFactory(store: StateStore, id = `ws-notify-${++factorySeq}`): Promise<string> {
  const now = "2026-12-31T00:00:00.000Z";
  await store.createFactory({
    id,
    name: "Notify Factory",
    definitionMode: "auto",
    repos: [],
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

const publicResolver = async () => ["93.184.216.34"];

function event(
  factoryId: string,
  overrides: Partial<CanonicalOutboundEvent> = {},
): CanonicalOutboundEvent {
  return {
    id: "evt_test_1",
    type: "run_updated",
    occurredAt: "2026-12-31T21:55:26.000Z",
    factoryId,
    sequence: 421,
    data: { runId: "run-1", status: "succeeded", title: "Fix build" },
    ...overrides,
  };
}

function secretStore(): NotificationSecretStore {
  return new NotificationSecretStore({ dir: tempDir("deepfactory-notify-secrets-") });
}

describe("signature scheme and envelope", () => {
  test("HMAC-SHA256 hex over raw body with sha256= prefix matches T3 Code verification", () => {
    const body = JSON.stringify({ id: "evt_1", type: "run_updated" });
    const sig = computeWebhookSignature("whsec_test_secret", body);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature("whsec_test_secret", body, sig)).toBe(true);
    expect(verifyWebhookSignature("whsec_test_secret", `${body} `, sig)).toBe(false);
    expect(verifyWebhookSignature("other_secret", body, sig)).toBe(false);
  });

  test("t3code and generic render the canonical signed envelope; teams renders an Adaptive Card", () => {
    const sample = event("ws-1");
    const t3body = JSON.parse(
      renderNotificationBody({ format: "t3code" }, sample),
    ) as Record<string, unknown>;
    expect(t3body).toEqual({
      id: "evt_test_1",
      type: "run_updated",
      occurredAt: "2026-12-31T21:55:26.000Z",
      factoryId: "ws-1",
      sequence: 421,
      data: { runId: "run-1", status: "succeeded", title: "Fix build" },
    });
    expect(JSON.parse(renderNotificationBody({ format: "generic" }, sample))).toEqual(t3body);

    const card = renderTeamsAdaptiveCard({
      ...sample,
      data: {
        runId: "run-1",
        title: "Fix build",
        status: "failed",
        costUsd: 0.1234,
        url: "https://factory.example.com/chat?id=run-1",
      },
    });
    expect(card.type).toBe("message");
    const attachments = card.attachments as Array<Record<string, unknown>>;
    expect(attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
    const content = attachments[0]!.content as Record<string, unknown>;
    expect(content.type).toBe("AdaptiveCard");
    expect(Array.isArray(content.body)).toBe(true);
    const actions = content.actions as Array<Record<string, unknown>>;
    expect(actions[0]).toEqual({
      type: "Action.OpenUrl",
      title: "Open in DeepFactory",
      url: "https://factory.example.com/chat?id=run-1",
    });
    expect(JSON.stringify(content)).toContain("$0.1234");
  });

  test("default T3 preset and formats", () => {
    expect([...DEFAULT_T3CODE_EVENTS]).toEqual([
      "run_updated",
      "gate_opened",
      "question_opened",
      "task_updated",
    ]);
    expect(isKnownNotificationFormat("teams")).toBe(true);
    expect(isKnownNotificationFormat("slack")).toBe(false);
  });
});

describe("event summaries and redaction", () => {
  test("compact data excludes prompts, outputs and raw token text, and redacts errors", () => {
    const data = buildOutboundEventData(
      "run_updated",
      {
        id: "run-1",
        status: "failed",
        title: "Fix build",
        inputs: { prompt: "SECRET PROMPT TEXT" },
        outputs: { text: "SECRET OUTPUT TEXT" },
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
        errorCode: "AGENT_FAILED",
        errorMessage: "failed with SECRETKEY in log",
        blueprintRunId: "task-1",
      },
      { redactText: (text) => text.replaceAll("SECRETKEY", "[REDACTED]") },
    );
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("SECRET PROMPT TEXT");
    expect(serialized).not.toContain("SECRET OUTPUT TEXT");
    expect(serialized).not.toContain("SECRETKEY");
    expect(data).toMatchObject({
      runId: "run-1",
      status: "failed",
      title: "Fix build",
      tokens: 15,
      costUsd: 0.01,
      errorSummary: "AGENT_FAILED: failed with [REDACTED] in log",
    });
  });

  test("run_updated only fires on status transitions", () => {
    expect(isRunUpdatedTransition(undefined, "queued")).toBe(false);
    expect(isRunUpdatedTransition("queued", "running")).toBe(true);
    expect(isRunUpdatedTransition("running", "running")).toBe(false);
    expect(isRunUpdatedTransition("running", "succeeded")).toBe(true);
    expect(isRunUpdatedTransition("running", "failed")).toBe(true);
    expect(isRunUpdatedTransition("running", "cancelled")).toBe(true);
    expect(isRunUpdatedTransition("running", "paused_on_gate")).toBe(true);
    expect(isRunUpdatedTransition("paused_on_gate", "running")).toBe(true);
  });
});

describe("SSRF policy", () => {
  test("blocks loopback, RFC1918, link-local and IPv6 ULA/loopback by default", async () => {
    for (const addr of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fc00::1", "fe80::1"]) {
      expect(isPrivateAddress(addr)).toBe(true);
    }
    expect(isPrivateAddress("93.184.216.34")).toBe(false);

    const blocked = [
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://192.168.1.5/hook",
      "https://169.254.169.254/latest",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://localhost/hook",
    ];
    for (const url of blocked) {
      await expect(validateNotificationUrl(url, { resolveHost: publicResolver })).rejects.toThrow();
    }
  });

  test("requires https unless allowPrivateTargets is set, and rejects userinfo and long URLs", async () => {
    await expect(
      validateNotificationUrl("http://93.184.216.34/hook", { resolveHost: publicResolver }),
    ).rejects.toThrow(/https/);
    await expect(
      validateNotificationUrl("http://127.0.0.1:9999/hook", {
        allowPrivateTargets: true,
        resolveHost: publicResolver,
      }),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      validateNotificationUrl("http://example.com/hook", {
        allowPrivateTargets: true,
        resolveHost: publicResolver,
      }),
    ).rejects.toThrow(/private local targets/);
    await expect(
      validateNotificationUrl("https://user:pass@example.com/hook", { resolveHost: publicResolver }),
    ).rejects.toThrow(/credentials/);
    await expect(
      validateNotificationUrl(`https://example.com/${"a".repeat(2100)}`, {
        resolveHost: publicResolver,
      }),
    ).rejects.toThrow(/2048/);
    await expect(
      validateNotificationUrl("ftp://example.com/hook", { resolveHost: publicResolver }),
    ).rejects.toThrow();
  });

  test("allows private targets only with the admin opt-in", async () => {
    await expect(
      validateNotificationUrl("https://127.0.0.1/hook", {
        allowPrivateTargets: true,
        resolveHost: publicResolver,
      }),
    ).resolves.toBeInstanceOf(URL);
  });
});

describe("delivery engine", () => {
  test("captures matching subscriptions by factory, event type and wildcard, and dedupes", async () => {
    const store = await makeStore();
    const factoryA = await makeFactory(store, "ws-a");
    const factoryB = await makeFactory(store, "ws-b");
    const now = "2026-12-31T00:00:00.000Z";
    await store.createNotificationSubscription({
      id: "nsub_a_selected",
      factoryId: factoryA,
      kind: "t3code",
      name: "A selected",
      url: "https://hooks.example.com/a",
      events: ["gate_opened"],
      format: "t3code",
      createdAt: now,
    });
    await store.createNotificationSubscription({
      id: "nsub_a_disabled",
      factoryId: factoryA,
      kind: "t3code",
      name: "A disabled",
      url: "https://hooks.example.com/disabled",
      events: ["*"],
      format: "t3code",
      enabled: false,
      createdAt: now,
    });
    await store.createNotificationSubscription({
      id: "nsub_a_wild",
      factoryId: factoryA,
      kind: "generic",
      name: "A wild",
      url: "https://hooks.example.com/wild",
      events: ["*"],
      format: "generic",
      createdAt: now,
    });
    await store.createNotificationSubscription({
      id: "nsub_b",
      factoryId: factoryB,
      kind: "teams",
      name: "B",
      url: "https://hooks.example.com/b",
      events: ["*"],
      format: "teams",
      createdAt: now,
    });

    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      resolveHost: publicResolver,
      fetchImpl: (async () => new Response("ok")) as WebhookFetchLike,
    });
    const gateEvent = event(factoryA, { id: "evt_gate", type: "gate_opened" });
    await dispatcher.enqueue([gateEvent]);
    await dispatcher.enqueue([gateEvent]); // duplicate eventId is ignored per subscription

    const selected = await store.listNotificationDeliveries("nsub_a_selected");
    expect(selected).toHaveLength(1);
    expect(selected[0]!.eventType).toBe("gate_opened");
    expect(await store.listNotificationDeliveries("nsub_a_disabled")).toHaveLength(0);
    expect(await store.listNotificationDeliveries("nsub_a_wild")).toHaveLength(1);
    expect(await store.listNotificationDeliveries("nsub_b")).toHaveLength(0);

    await dispatcher.enqueue([event(factoryA, { id: "evt_task", type: "task_updated" })]);
    expect(await store.listNotificationDeliveries("nsub_a_selected")).toHaveLength(1);
    expect(await store.listNotificationDeliveries("nsub_a_wild")).toHaveLength(2);
  });

  test("delivers a signed POST, records status/response time, and never follows redirects", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const secrets = secretStore();
    const secret = "whsec_super_secret_signing_value";
    const id = "nsub_delivery_ok";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "t3code",
      name: "T3",
      url: "https://hooks.example.com/t3?token=querysecret",
      secretCiphertext: secrets.encryptSecret(id, secret),
      secretLast4: secret.slice(-4),
      events: ["*"],
      format: "t3code",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchImpl: WebhookFetchLike = async (input, init) => {
      calls.push({ input, init });
      return new Response("ok", { status: 204 });
    };
    const now = new Date("2026-12-31T21:55:26.000Z");
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      secretStore: secrets,
      fetchImpl,
      resolveHost: publicResolver,
      now: () => now,
    });
    await dispatcher.enqueue([event(factoryId)]);
    const pending = (await store.listNotificationDeliveries(id))[0]!;
    expect(pending.status).toBe("pending");
    expect(await dispatcher.deliverDue(now)).toBe(1);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.input).toBe("https://hooks.example.com/t3?token=querysecret");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.redirect).toBe("error");
    expect(call.init?.signal).toBeDefined();
    const headers = call.init?.headers as Record<string, string>;
    expect(headers["user-agent"]).toBe("DeepFactory-Webhook/1");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-deepfactory-event"]).toBe("run_updated");
    expect(headers["x-deepfactory-delivery"]).toBe(pending.id);
    expect(headers["x-deepfactory-timestamp"]).toBe("1798754126");
    const rawBody = String(call.init?.body);
    expect(headers["x-deepfactory-signature"]).toBe(computeWebhookSignature(secret, rawBody));
    expect(verifyWebhookSignature(secret, rawBody, headers["x-deepfactory-signature"])).toBe(true);
    expect(JSON.parse(rawBody)).toMatchObject({
      id: "evt_test_1",
      type: "run_updated",
      factoryId,
      sequence: 421,
    });

    const delivered = await store.getNotificationDelivery(pending.id);
    expect(delivered?.status).toBe("delivered");
    expect(delivered?.httpStatus).toBe(204);
    expect(delivered?.responseMs).toBeGreaterThanOrEqual(0);
    expect(delivered?.deliveredAt).toBe(now.toISOString());
  });

  test("non-2xx retries with backoff 10s/30s/2m/10m/1h and then marks dead after 6 attempts", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const secrets = secretStore();
    const secret = "whsec_retry_secret";
    const id = "nsub_retry";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "generic",
      name: "Generic",
      url: "https://hooks.example.com/retry?api_key=supersecret",
      secretCiphertext: secrets.encryptSecret(id, secret),
      events: ["*"],
      format: "generic",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    const fetchImpl: WebhookFetchLike = async () =>
      new Response(`upstream failed with ${secret} at https://hooks.example.com/retry?api_key=supersecret`, {
        status: 500,
      });
    let now = new Date("2026-12-31T00:00:00.000Z");
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      secretStore: secrets,
      fetchImpl,
      resolveHost: publicResolver,
      now: () => now,
    });
    await dispatcher.enqueue([event(factoryId, { id: `evt_${Math.random()}` })]);
    const [pending] = await store.listNotificationDeliveries(id);
    const expectedBackoffs = [10_000, 30_000, 120_000, 600_000, 3_600_000];
    let current = pending!;
    for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
      expect(await dispatcher.deliverDue(now)).toBe(1);
      current = (await store.getNotificationDelivery(pending!.id))!;
      expect(current.attempt).toBe(attempt);
      expect(current.httpStatus).toBe(500);
      expect(current.error).toContain("HTTP 500");
      expect(current.error).not.toContain(secret);
      expect(current.error).not.toContain("supersecret");
      if (attempt < WEBHOOK_MAX_ATTEMPTS) {
        expect(current.status).toBe("failed");
        expect(current.nextAttemptAt).toBe(
          new Date(now.getTime() + expectedBackoffs[attempt - 1]!).toISOString(),
        );
        // Not due a millisecond early.
        expect(await dispatcher.deliverDue(new Date(now.getTime() + expectedBackoffs[attempt - 1]! - 1))).toBe(0);
        now = new Date(current.nextAttemptAt!);
      } else {
        expect(current.status).toBe("dead");
        expect(current.nextAttemptAt).toBeNull();
      }
    }
  });

  test("timeouts are recorded as retryable failures without leaking URLs or secrets", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_timeout";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "teams",
      name: "Teams",
      url: "https://teams.example.com/webhook/abc?secret=teamsecret",
      events: ["*"],
      format: "teams",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    const fetchImpl: WebhookFetchLike = async () => {
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    };
    const now = new Date("2026-12-31T00:00:00.000Z");
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      fetchImpl,
      resolveHost: publicResolver,
      now: () => now,
    });
    await dispatcher.enqueue([event(factoryId)]);
    await dispatcher.deliverDue(now);
    const delivery = (await store.listNotificationDeliveries(id))[0]!;
    expect(delivery.status).toBe("failed");
    expect(delivery.attempt).toBe(1);
    expect(delivery.error).toMatch(/timed out/i);
    expect(delivery.error).not.toContain("teamsecret");
    expect(delivery.error).not.toContain("secret=");
  });

  test("teams deliveries omit the signature header and never expose the URL in logs", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_teams";
    const teamsUrl = "https://teams.example.com/webhook/abc?secret=do-not-leak";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "teams",
      name: "Teams",
      url: teamsUrl,
      events: ["*"],
      format: "teams",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    const calls: Array<{ init?: RequestInit }> = [];
    const fetchImpl: WebhookFetchLike = async (_input, init) => {
      calls.push({ init });
      return new Response("bad", { status: 400 });
    };
    const now = new Date("2026-12-31T00:00:00.000Z");
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      fetchImpl,
      resolveHost: publicResolver,
      now: () => now,
    });
    await dispatcher.enqueue([event(factoryId)]);
    await dispatcher.deliverDue(now);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["x-deepfactory-signature"]).toBeUndefined();
    const body = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
    expect(body.type).toBe("message");
    const delivery = (await store.listNotificationDeliveries(id))[0]!;
    expect(delivery.error).not.toContain("do-not-leak");
    expect(delivery.error).not.toContain("secret=");
  });

  test("blocks private destinations again at delivery time (DNS rebinding / edited URL)", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_ssrf";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "generic",
      name: "SSRF",
      url: "https://rebind.example.com/hook",
      events: ["*"],
      format: "generic",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    let fetched = 0;
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      resolveHost: async () => ["127.0.0.1"],
      fetchImpl: async () => {
        fetched += 1;
        return new Response("ok");
      },
      now: () => new Date("2026-12-31T00:00:00.000Z"),
    });
    await dispatcher.enqueue([event(factoryId)]);
    await dispatcher.deliverDue(new Date("2026-12-31T00:00:00.000Z"));
    expect(fetched).toBe(0);
    const delivery = (await store.listNotificationDeliveries(id))[0]!;
    expect(delivery.status).toBe("dead");
    expect(delivery.error).toMatch(/private|loopback/i);
  });

  test("two workers never deliver the same due row twice", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_claim";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "generic",
      name: "Claim",
      url: "https://hooks.example.com/claim",
      events: ["*"],
      format: "generic",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    let fetched = 0;
    const fetchImpl: WebhookFetchLike = async () => {
      fetched += 1;
      await new Promise((r) => setTimeout(r, 10));
      return new Response("ok");
    };
    const now = new Date("2026-12-31T00:00:00.000Z");
    const makeDispatcher = () =>
      new WebhookEventDispatcher({
        stateStore: store,
        fetchImpl,
        resolveHost: publicResolver,
        now: () => now,
      });
    const dispatcher = makeDispatcher();
    await dispatcher.enqueue([event(factoryId)]);
    const [a, b] = await Promise.all([
      makeDispatcher().deliverDue(now),
      makeDispatcher().deliverDue(now),
    ]);
    expect(a + b).toBe(1);
    expect(fetched).toBe(1);
    expect((await store.listNotificationDeliveries(id))[0]!.status).toBe("delivered");
  });

  test("replay resets only failed/dead deliveries to pending", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_replay";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "generic",
      name: "Replay",
      url: "https://hooks.example.com/replay",
      events: ["*"],
      format: "generic",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    let status = 503;
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      fetchImpl: async () => new Response("down", { status }),
      resolveHost: publicResolver,
      now: () => new Date("2026-12-31T00:00:00.000Z"),
    });
    await dispatcher.enqueue([event(factoryId)]);
    await dispatcher.deliverDue(new Date("2026-12-31T00:00:00.000Z"));
    const failed = (await store.listNotificationDeliveries(id))[0]!;
    expect(failed.status).toBe("failed");
    const replayed = await store.replayNotificationDelivery(failed.id, "2026-12-31T01:00:00.000Z");
    expect(replayed?.status).toBe("pending");
    expect(replayed?.attempt).toBe(0);
    expect(replayed?.error).toBeNull();
    expect(await store.replayNotificationDelivery(failed.id, "2026-12-31T01:00:00.000Z")).toBeNull();
  });

  test("test send bypasses event matching and delivers immediately", async () => {
    const store = await makeStore();
    const factoryId = await makeFactory(store);
    const id = "nsub_test";
    await store.createNotificationSubscription({
      id,
      factoryId,
      kind: "t3code",
      name: "Test",
      url: "https://hooks.example.com/test",
      events: ["gate_opened"],
      format: "t3code",
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    let calls = 0;
    const dispatcher = new WebhookEventDispatcher({
      stateStore: store,
      fetchImpl: async () => {
        calls += 1;
        return new Response("ok", { status: 200 });
      },
      resolveHost: publicResolver,
      now: () => new Date("2026-12-31T00:00:00.000Z"),
    });
    const delivery = await dispatcher.sendTest(id);
    expect(calls).toBe(1);
    expect(delivery.eventType).toBe("notification.test");
    expect(delivery.status).toBe("delivered");
    expect(JSON.parse(delivery.payloadJson)).toMatchObject({
      type: "notification.test",
      data: { message: "Test notification from DeepFactory" },
    });
  });
});

describe("url redaction helper", () => {
  test("strips query strings and userinfo", () => {
    expect(redactWebhookUrl("https://user:pass@teams.example.com/hook?secret=abc")).toBe(
      "https://teams.example.com/hook?[REDACTED]",
    );
    expect(redactWebhookUrl("https://hooks.example.com/path")).toBe(
      "https://hooks.example.com/path",
    );
  });
});
