import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  AutomationDispatcher,
  BlueprintOrchestrator,
  CronScheduler,
  createControlPlaneHandler,
  matchesCron,
  matchesTriggerFilter,
  verifyCustomWebhook,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-ingress-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function hmacHex(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

describe("Slice 5: Webhooks, Filters, Cron & Automation Dispatch", () => {
  test("verifies token, url-token, sentry, stripe, and github signature auth modes with idempotency", async () => {
    const dir = makeTempDir();
    const store = new SqliteStateStore(join(dir, "state.db"));
    const secrets = new EnvSecretProvider({
      env: {
        TOKEN_SEC: "tok-123",
        URL_SEC: "url-456",
        SENTRY_SEC: "sentry-789",
        STRIPE_SEC: "whsec_test",
      },
    });

    try {
      // 1. token authMode
      const tokenBody = new TextEncoder().encode(JSON.stringify({ event: "deploy" }));
      const tokenBad = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: { name: "ci", authMode: "token", secretName: "TOKEN_SEC", enabled: true },
        req: { method: "POST", path: "/webhooks/ci", headers: { authorization: "Bearer wrong" }, rawBody: tokenBody },
        secretProvider: secrets,
        stateStore: store,
      });
      expect(tokenBad.ok).toBe(false);
      if (!tokenBad.ok) expect(tokenBad.status).toBe(401);

      const tokenOk = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: { name: "ci", authMode: "token", secretName: "TOKEN_SEC", enabled: true },
        req: {
          method: "POST",
          path: "/webhooks/ci",
          headers: { authorization: "Bearer tok-123", "x-delivery-id": "deliv-1" },
          rawBody: tokenBody,
        },
        secretProvider: secrets,
        stateStore: store,
      });
      expect(tokenOk.ok).toBe(true);
      if (tokenOk.ok) expect(tokenOk.duplicate).toBe(false);

      // Duplicate delivery ID returns duplicate: true
      const tokenDup = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: { name: "ci", authMode: "token", secretName: "TOKEN_SEC", enabled: true },
        req: {
          method: "POST",
          path: "/webhooks/ci",
          headers: { authorization: "Bearer tok-123", "x-delivery-id": "deliv-1" },
          rawBody: tokenBody,
        },
        secretProvider: secrets,
        stateStore: store,
      });
      expect(tokenDup.ok).toBe(true);
      if (tokenDup.ok) expect(tokenDup.duplicate).toBe(true);

      // 2. url-token authMode
      const urlOk = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: { name: "alert", authMode: "url-token", secretName: "URL_SEC", enabled: true },
        req: { method: "POST", path: "/webhooks/alert", headers: {}, rawBody: tokenBody },
        queryParams: new URLSearchParams({ token: "url-456" }),
        secretProvider: secrets,
        stateStore: store,
      });
      expect(urlOk.ok).toBe(true);

      // 3. Sentry signature
      const sentryPayload = JSON.stringify({ action: "created", data: { issue: { id: "42" } } });
      const sentrySig = hmacHex("sentry-789", sentryPayload);
      const sentryOk = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: {
          name: "sentry",
          authMode: "signature",
          signatureScheme: "sentry",
          secretName: "SENTRY_SEC",
          deliveryIdHeader: "Sentry-Hook-Resource",
          enabled: true,
        },
        req: {
          method: "POST",
          path: "/webhooks/sentry",
          headers: {
            "sentry-hook-signature": sentrySig,
            "sentry-hook-resource": "issue-42",
          },
          rawBody: new TextEncoder().encode(sentryPayload),
        },
        secretProvider: secrets,
        stateStore: store,
      });
      expect(sentryOk.ok).toBe(true);

      // 4. Stripe signature
      const stripeBody = JSON.stringify({ type: "invoice.payment_failed" });
      const ts = "1700000000";
      const stripeSig = hmacHex("whsec_test", `${ts}.${stripeBody}`);
      const stripeOk = await verifyCustomWebhook({
        factoryName: "acme",
        webhook: {
          name: "stripe",
          authMode: "signature",
          signatureScheme: "stripe",
          secretName: "STRIPE_SEC",
          enabled: true,
        },
        req: {
          method: "POST",
          path: "/webhooks/stripe",
          headers: { "stripe-signature": `t=${ts},v1=${stripeSig}` },
          rawBody: new TextEncoder().encode(stripeBody),
        },
        secretProvider: secrets,
        stateStore: store,
      });
      expect(stripeOk.ok).toBe(true);
    } finally {
      store.close();
    }
  });

  test("evaluates AND-combined trigger filters accurately", () => {
    const filter = {
      repos: ["acme-eng/storefront", "acme-eng/payments-api"],
      labels: { in: ["factory-ready"], notIn: ["do-not-run"] },
    };

    expect(
      matchesTriggerFilter(filter, {
        repos: "acme-eng/payments-api",
        labels: ["bug", "factory-ready"],
      }),
    ).toBe(true);

    // Wrong repo fails AND filter
    expect(
      matchesTriggerFilter(filter, {
        repos: "acme-eng/other",
        labels: ["factory-ready"],
      }),
    ).toBe(false);

    // Blocked label fails notIn
    expect(
      matchesTriggerFilter(filter, {
        repos: "acme-eng/payments-api",
        labels: ["factory-ready", "do-not-run"],
      }),
    ).toBe(false);
  });

  test("POST /webhooks/github verifies signature, deduplicates delivery ID, and dispatches issue-intake automation", async () => {
    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    const store = new SqliteStateStore(join(dir, "state.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
    const secrets = new EnvSecretProvider({
      env: {
        GITHUB_WEBHOOK_SECRET: "gh-secret-xyz",
        SENTRY_WEBHOOK_SECRET: "sentry-secret-xyz",
      },
    });
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: secrets,
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });

    const handler = createControlPlaneHandler({
      factory: compiled.factory,
      stateStore: store,
      orchestrator,
      secretProvider: secrets,
    });

    try {
      const ghPayload = JSON.stringify({
        action: "labeled",
        repository: { full_name: "acme-eng/payments-api" },
        label: { name: "factory-ready" },
        issue: {
          number: 108,
          title: "Fix retry idempotency in payment webhook",
          body: "Ensure duplicate Stripe deliveries do not double-charge.",
          html_url: "https://github.com/acme-eng/payments-api/issues/108",
          labels: [{ name: "factory-ready" }],
        },
      });
      const validSig = `sha256=${hmacHex("gh-secret-xyz", ghPayload)}`;

      // 1. Invalid signature -> 401
      const badRes = await handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "issues",
            "x-github-delivery": "gh-deliv-108",
            "x-hub-signature-256": "sha256=deadbeef",
          },
          body: ghPayload,
        }),
      );
      expect(badRes.status).toBe(401);

      // 2. Valid signed GitHub event -> matches issue-intake & dispatches Blueprint task
      const okRes = await handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "issues",
            "x-github-delivery": "gh-deliv-108",
            "x-hub-signature-256": validSig,
          },
          body: ghPayload,
        }),
      );
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as {
        accepted: boolean;
        duplicate: boolean;
        event: string;
        dispatched: Array<{ automation: string; blueprintRunId: string; status: string }>;
      };
      expect(okBody.accepted).toBe(true);
      expect(okBody.duplicate).toBe(false);
      expect(okBody.event).toBe("issue_labeled");
      expect(okBody.dispatched).toHaveLength(1);
      expect(okBody.dispatched[0]!.automation).toBe("issue-intake");

      // 3. Replaying identical X-GitHub-Delivery -> idempotent duplicate (no 2nd task)
      const dupRes = await handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "issues",
            "x-github-delivery": "gh-deliv-108",
            "x-hub-signature-256": validSig,
          },
          body: ghPayload,
        }),
      );
      expect(dupRes.status).toBe(200);
      const dupBody = (await dupRes.json()) as { duplicate: boolean; dispatched: unknown[] };
      expect(dupBody.duplicate).toBe(true);
      expect(dupBody.dispatched).toHaveLength(0);

      // 4. Non-matching repo -> accepted but 0 automations dispatched
      const nonMatchPayload = JSON.stringify({
        action: "labeled",
        repository: { full_name: "acme-eng/untracked-repo" },
        label: { name: "factory-ready" },
        issue: { number: 99, title: "Ignored", labels: [{ name: "factory-ready" }] },
      });
      const nonMatchRes = await handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "issues",
            "x-github-delivery": "gh-deliv-99",
            "x-hub-signature-256": `sha256=${hmacHex("gh-secret-xyz", nonMatchPayload)}`,
          },
          body: nonMatchPayload,
        }),
      );
      expect(nonMatchRes.status).toBe(200);
      const nonMatchBody = (await nonMatchRes.json()) as { dispatched: unknown[] };
      expect(nonMatchBody.dispatched).toHaveLength(0);

      // 5. GET /api/automations & POST /api/automations/issue-intake/trigger
      const listRes = await handler(new Request("http://127.0.0.1/api/automations"));
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        automations: Array<{ name: string }>;
        webhooks: Array<{ name: string }>;
      };
      expect(listBody.automations.map((a) => a.name)).toEqual(["issue-intake"]);
      expect(listBody.webhooks.map((w) => w.name)).toEqual(["sentry"]);

      const trigRes = await handler(
        new Request("http://127.0.0.1/api/automations/issue-intake/trigger", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ issue: { number: 5, title: "Manual smoke test" } }),
        }),
      );
      expect(trigRes.status).toBe(201);
    } finally {
      store.close();
    }
  });

  test("evaluates 5-field UTC cron expressions and deduplicates per minute in CronScheduler", async () => {
    expect(matchesCron("*/15 9 * * 1-5", new Date("2026-12-22T09:30:00Z"))).toBe(true); // Tuesday
    expect(matchesCron("*/15 9 * * 1-5", new Date("2026-12-22T09:31:00Z"))).toBe(false);
    expect(matchesCron("0 0 * * 7", new Date("2026-12-27T00:00:00Z"))).toBe(true); // Sunday = 7

    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    const factoryWithCron: CompiledFactory = {
      ...compiled.factory,
      automations: {
        ...compiled.factory.automations,
        "nightly-audit": {
          name: "nightly-audit",
          displayName: "Nightly Audit",
          enabled: true,
          prompt: "Run nightly dependency audit.",
          target: { kind: "stage", stage: "handoff" },
          triggers: [
            {
              provider: "schedule",
              event: "cron_fired",
              schedule: { name: "nightly", cron: "0 2 * * *" },
            },
          ],
        },
      },
    };

    const store = new SqliteStateStore(join(dir, "cron.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });
    const dispatcher = new AutomationDispatcher({
      getFactory: () => factoryWithCron,
      orchestrator,
      runSync: true,
    });
    const dispatchedTasks: string[] = [];
    const scheduler = new CronScheduler({
      getFactory: () => factoryWithCron,
      stateStore: store,
      onTrigger: async (event) => {
        const res = await dispatcher.dispatch(event);
        for (const r of res) {
          if (r.task) dispatchedTasks.push(r.task.id);
        }
      },
    });

    try {
      // Non-matching UTC minute -> 0 fired
      expect(await scheduler.tick(new Date("2026-12-22T02:01:00Z"))).toHaveLength(0);

      // Matching UTC minute -> fires once targeting stage 'handoff'
      const firstTick = await scheduler.tick(new Date("2026-12-22T02:00:00Z"));
      expect(firstTick).toHaveLength(1);
      expect(dispatchedTasks).toHaveLength(1);

      const runs = await store.listRunsForBlueprintRun(dispatchedTasks[0]!);
      expect(runs.map((r) => r.stageName)).toEqual(["handoff"]);

      // Second tick in same UTC minute -> deduplicated (0 fired!)
      const secondTick = await scheduler.tick(new Date("2026-12-22T02:00:45Z"));
      expect(secondTick).toHaveLength(0);
      expect(dispatchedTasks).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
