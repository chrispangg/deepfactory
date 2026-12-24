import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type { HarnessAdapter, HarnessCommandSpec, NormalizedEvent } from "@specfoundry/protocol";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  checkRunBudget,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  parseApiKeysEnv,
  parseRuntimeYaml,
  redactEvent,
  redactString,
  SecretRedactor,
  SESSION_COOKIE_NAME,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function extractCookiePair(setCookieHeader: string | null): string {
  if (!setCookieHeader) return "";
  return setCookieHeader.split(";")[0] ?? "";
}

function buildTestServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  budgets?: { maxRunCostUsd?: number; maxRunTokens?: number };
  harnesses?: Record<string, HarnessAdapter>;
  secretEnv?: Record<string, string>;
}) {
  const dir = createTempDir("specfoundry-auth-test-");
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: opts?.secretEnv ?? {} });
  const eventBus = new ControlPlaneEventBus();
  const harnesses: Record<string, HarnessAdapter> = {
    mock: new MockHarnessAdapter(),
    ...(opts?.harnesses ?? {}),
  };

  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: opts?.harnesses ? undefined : "mock",
    budgets: opts?.budgets,
    onRunEvent: (runId, event, meta) => {
      eventBus.publish({ type: "event", runId, seq: meta.seq, payload: event });
    },
    onRunUpdated: (run) => {
      eventBus.publish({ type: "run_updated", runId: run.id, payload: run });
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
  });

  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
    auth: opts?.auth,
  });

  return {
    dir,
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    runEngine,
    orchestrator,
    handler,
    close: () => stateStore.close(),
  };
}

/**
 * Custom harness that emits resolved worker secrets (both literal and base64)
 * across every event kind to verify redaction before persistence & SSE broadcast.
 */
class SecretLeakingHarness implements HarnessAdapter {
  readonly type = "leaky-harness";
  readonly sessionStatePaths: string[] = [];

  buildStagedFiles() {
    return {};
  }

  buildCommand(req: { authEnv: Record<string, string> }): HarnessCommandSpec {
    const script = `
      const secret = process.env.NPM_READ_TOKEN || "";
      if (!secret) throw new Error("Expected NPM_READ_TOKEN to be resolved and injected");
      const b64 = Buffer.from(secret, "utf8").toString("base64");
      const emit = (ev) => console.log(JSON.stringify(ev));
      emit({ kind: "session_init", harnessType: "leaky-harness", sessionId: "sess-leak-1" });
      emit({ kind: "assistant_text", text: "Using token " + secret + " (b64=" + b64 + ")" });
      emit({ kind: "tool_use", callId: "call-1", name: "http", input: { header: "Bearer " + secret, nested: [b64] } });
      emit({ kind: "tool_result", callId: "call-1", output: "Response echoed " + secret + " and " + b64, isError: false });
      emit({ kind: "error", code: "LEAK_TEST", message: "Failed with key " + secret, fatal: false });
      emit({ kind: "run_completed", status: "succeeded", summary: "Summary leaked " + secret, outputs: { raw: b64 } });
    `;
    return {
      cmd: [process.execPath, "-e", script],
      env: { ...req.authEnv },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return JSON.parse(trimmed) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

/**
 * Custom harness that streams multiple usage events with a long sleep afterward,
 * so budget cap enforcement must abort the active sandbox promptly.
 */
class UsageStreamingHarness implements HarnessAdapter {
  readonly type = "usage-streamer";
  readonly sessionStatePaths: string[] = [];

  constructor(
    private readonly steps: Array<{
      inputTokens: number;
      outputTokens: number;
      costUsd?: number;
      delayMs?: number;
    }>,
    private readonly hangAfterMs = 20_000,
  ) {}

  buildStagedFiles() {
    return {};
  }

  buildCommand(): HarnessCommandSpec {
    const stepsJson = JSON.stringify(this.steps);
    const hangMs = this.hangAfterMs;
    const script = `
      const steps = ${stepsJson};
      const emit = (ev) => console.log(JSON.stringify(ev));
      (async () => {
        emit({ kind: "session_init", harnessType: "usage-streamer", sessionId: "sess-budget-1" });
        for (const s of steps) {
          if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
          emit({ kind: "usage", usage: { inputTokens: s.inputTokens, outputTokens: s.outputTokens, ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}) } });
        }
        await new Promise((r) => setTimeout(r, ${hangMs}));
        emit({ kind: "run_completed", status: "succeeded", summary: "Should have been aborted" });
      })();
    `;
    return {
      cmd: [process.execPath, "-e", script],
      env: {},
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return JSON.parse(trimmed) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

describe("Control Plane Authentication & RBAC", () => {
  test("remains open by default when unconfigured (authEnabled: false)", async () => {
    const ctx = buildTestServer({ auth: { enabled: false } });
    try {
      const meRes = await ctx.handler(new Request("http://localhost/api/auth/me"));
      expect(meRes.status).toBe(200);
      expect(await meRes.json()).toEqual({
        authenticated: false,
        user: null,
        role: null,
        authEnabled: false,
      });

      const factoryRes = await ctx.handler(new Request("http://localhost/api/factory"));
      expect(factoryRes.status).toBe(200);

      const createRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Open local dev run", harness: "mock" }),
        }),
      );
      expect(createRes.status).toBe(201);
    } finally {
      ctx.close();
    }
  });

  test("parses SPECFOUNDRY_API_KEYS env var and runtime.yaml auth + budgets blocks", () => {
    const parsed = parseApiKeysEnv("alice:admin:sk-alice-123, bob:viewer:sk-bob-456, sk-bare-789");
    expect(parsed).toEqual([
      { user: "alice", role: "admin", key: "sk-alice-123" },
      { user: "bob", role: "viewer", key: "sk-bob-456" },
      { user: "admin", role: "admin", key: "sk-bare-789" },
    ]);

    const profile = parseRuntimeYaml(
      `
state:
  provider: sqlite
artifacts:
  provider: local-fs
secrets:
  provider: env
sandbox:
  provider: local
auth:
  enabled: "true"
  apiKeys:
    - key: \${ADMIN_KEY}
      user: alice
      role: admin
    - key: \${OPTIONAL_KEY:-}
      user: empty
      role: viewer
budgets:
  maxRunCostUsd: "2.5"
  maxRunTokens: "50000"
  maxTaskTokens: "\${TASK_TOKENS}"
  maxTaskCostUsd: "\${TASK_COST:-}"
`,
      { env: { ADMIN_KEY: "sk-runtime-admin", TASK_TOKENS: "200000" } },
    );

    expect(profile.auth?.enabled).toBe(true);
    expect(profile.auth?.apiKeys).toEqual([
      { key: "sk-runtime-admin", user: "alice", role: "admin" },
    ]);
    expect(profile.budgets).toEqual({
      maxRunCostUsd: 2.5,
      maxRunTokens: 50_000,
      maxTaskTokens: 200_000,
    });
  });

  test("refuses to start with a task limit or a model price that isn't a number", () => {
    const parse = (settings: string) =>
      parseRuntimeYaml(
        `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: local }
${settings}
`,
      );
    expect(() => parse("budgets: { maxTaskTokens: 200k }")).toThrow("'budgets.maxTaskTokens' must be a number");
    expect(() => parse("budgets: { maxTaskCostUsd: -1 }")).toThrow("'budgets.maxTaskCostUsd' must be a number");
    expect(parse("budgets: { maxTaskTokens: 0 }").budgets).toEqual({ maxTaskTokens: 0 });

    expect(() => parse("modelPrices: { my-model: { input: 1 } }")).toThrow("'modelPrices.my-model' must have");
    expect(() => parse("modelPrices: { my-model: { input: 1, output: cheap } }")).toThrow("as numbers from 0 up");
    const prices = parse("modelPrices: { my-model: { input: 1, output: 2.5 } }").modelPrices;
    expect(prices).toEqual({ "my-model": { input: 1, output: 2.5 } });
  });

  test("enforces Bearer, X-API-Key, SSE ?token=, viewer vs operator RBAC, and exempt routes", async () => {
    const ctx = buildTestServer({
      auth: {
        enabled: true,
        apiKeys: [
          { key: "sk-admin-key-1", user: "alice", role: "admin" },
          { key: "sk-op-key-2", user: "bob", role: "operator" },
          { key: "sk-view-key-3", user: "carol", role: "viewer" },
        ],
      },
    });

    try {
      // Exempt: /api/health works without auth
      const healthRes = await ctx.handler(new Request("http://localhost/api/health"));
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; authEnabled: boolean };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.authEnabled).toBe(true);

      // Exempt: /api/v1/mcp/multi-agent uses its own run-scoped HMAC auth (not Control Plane API key)
      const mcpRes = await ctx.handler(
        new Request("http://localhost/api/v1/mcp/multi-agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      );
      expect(mcpRes.status).toBe(401);
      const mcpJson = (await mcpRes.json()) as { error?: { message: string } };
      expect(mcpJson.error?.message).toContain("MCP Bearer token");

      // Protected endpoints reject missing/invalid keys with 401
      const unauthFactory = await ctx.handler(new Request("http://localhost/api/factory"));
      expect(unauthFactory.status).toBe(401);
      const badKeyRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", {
          headers: { authorization: "Bearer wrong-key" },
        }),
      );
      expect(badKeyRes.status).toBe(401);

      // Bearer auth works
      const bearerRes = await ctx.handler(
        new Request("http://localhost/api/factory", {
          headers: { authorization: "Bearer sk-view-key-3" },
        }),
      );
      expect(bearerRes.status).toBe(200);

      // X-API-Key auth works
      const apiKeyRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", {
          headers: { "x-api-key": "sk-op-key-2" },
        }),
      );
      expect(apiKeyRes.status).toBe(200);

      // SSE ?token= auth works for EventSource endpoints (and rejects missing/bad tokens)
      const sseUnauth = await ctx.handler(new Request("http://localhost/api/events/stream"));
      expect(sseUnauth.status).toBe(401);

      const sseAuth = await ctx.handler(
        new Request("http://localhost/api/events/stream?token=sk-view-key-3"),
      );
      expect(sseAuth.status).toBe(200);
      const reader = sseAuth.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      expect(firstChunk).toContain("event: connected");
      await reader.cancel();

      // RBAC: viewer gets 403 on mutations
      const viewerMutate = await ctx.handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "sk-view-key-3",
          },
          body: JSON.stringify({ prompt: "Viewer should be blocked", harness: "mock" }),
        }),
      );
      expect(viewerMutate.status).toBe(403);
      for (const action of ["cancel", "retry"]) {
        const request = (key: string) =>
          ctx.handler(
            new Request(`http://localhost/api/tasks/task-none/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${key}` },
            }),
          );
        expect((await request("sk-view-key-3")).status).toBe(403);
        expect((await request("sk-op-key-2")).status).toBe(404);
      }

      // RBAC: operator succeeds on mutations and auto-populates author from authenticated principal
      const opCreate = await ctx.handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-op-key-2",
          },
          body: JSON.stringify({ prompt: "Operator run", harness: "mock" }),
        }),
      );
      expect(opCreate.status).toBe(201);
      const opRunData = (await opCreate.json()) as {
        run: { id: string };
        messages: Array<{ author?: string }>;
      };
      expect(opRunData.messages[0]?.author).toBe("bob");

      // Follow-up also auto-populates author when omitted
      const opFollowUp = await ctx.handler(
        new Request(`http://localhost/api/v1/runs/${opRunData.run.id}/followups?sync=true`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-admin-key-1",
          },
          body: JSON.stringify({ content: "Admin follow-up" }),
        }),
      );
      expect(opFollowUp.status).toBe(200);
      const followData = (await opFollowUp.json()) as {
        message: { author?: string };
      };
      expect(followData.message.author).toBe("alice");

      // Gate response auto-populates answeredBy from authenticated principal when omitted
      const taskRes = await ctx.handler(
        new Request("http://localhost/api/tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-op-key-2",
          },
          body: JSON.stringify({ prompt: "Add database schema migration for auth test" }),
        }),
      );
      expect(taskRes.status).toBe(201);
      const taskPayload = (await taskRes.json()) as { openGate?: { id: string } };
      expect(taskPayload.openGate?.id).toBeDefined();

      const gateRes = await ctx.handler(
        new Request(`http://localhost/api/gates/${taskPayload.openGate!.id}/respond`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-admin-key-1",
          },
          body: JSON.stringify({ answer: "approved" }),
        }),
      );
      expect(gateRes.status).toBe(200);
      const gateData = (await gateRes.json()) as { gate: { answeredBy?: string } };
      expect(gateData.gate.answeredBy).toBe("alice");
    } finally {
      ctx.close();
    }
  });

  test("login/logout signed sf_session cookie flow and /api/auth/me", async () => {
    const ctx = buildTestServer({
      auth: {
        enabled: true,
        apiKeys: [{ key: "sk-session-secret-key", user: "dana", role: "operator" }],
        sessionSecret: "test-signing-secret-xyz",
      },
    });

    try {
      // Before login: /api/auth/me returns authEnabled: true, authenticated: false
      const meBefore = await ctx.handler(new Request("http://localhost/api/auth/me"));
      expect(meBefore.status).toBe(200);
      expect(await meBefore.json()).toEqual({
        authenticated: false,
        user: null,
        role: null,
        authEnabled: true,
      });

      // Invalid key rejected with 401
      const badLogin = await ctx.handler(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ apiKey: "invalid-key" }),
        }),
      );
      expect(badLogin.status).toBe(401);

      // Valid login sets HttpOnly sf_session cookie
      const goodLogin = await ctx.handler(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ apiKey: "sk-session-secret-key" }),
        }),
      );
      expect(goodLogin.status).toBe(200);
      const setCookie = goodLogin.headers.get("set-cookie");
      expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(await goodLogin.json()).toEqual({
        authenticated: true,
        user: "dana",
        role: "operator",
        authEnabled: true,
      });

      const cookieHeader = extractCookiePair(setCookie);

      // Authenticated /api/auth/me and protected API calls succeed with cookie
      const meAfter = await ctx.handler(
        new Request("http://localhost/api/auth/me", {
          headers: { cookie: cookieHeader },
        }),
      );
      expect(await meAfter.json()).toEqual({
        authenticated: true,
        user: "dana",
        role: "operator",
        authEnabled: true,
      });

      const runsRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", {
          headers: { cookie: cookieHeader },
        }),
      );
      expect(runsRes.status).toBe(200);

      // Tampered cookie is rejected with 401
      const tamperedRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", {
          headers: { cookie: `${cookieHeader}tampered` },
        }),
      );
      expect(tamperedRes.status).toBe(401);

      // Logout clears sf_session cookie
      const logoutRes = await ctx.handler(
        new Request("http://localhost/api/auth/logout", {
          method: "POST",
          headers: { cookie: cookieHeader },
        }),
      );
      expect(logoutRes.status).toBe(200);
      const clearedCookie = logoutRes.headers.get("set-cookie");
      expect(clearedCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
      expect(clearedCookie).toContain("Max-Age=0");
      expect(await logoutRes.json()).toEqual({ ok: true, authenticated: false });
    } finally {
      ctx.close();
    }
  });
});

describe("Secret Redaction", () => {
  test("redacts secrets in files, however many times JSON escaped them", () => {
    const secret = 'key-"a"\\b\nsecond-line';
    const redactor = new SecretRedactor({ KEY: secret });
    const redact = (bytes: Uint8Array) => redactor.redactBytes(bytes);

    let text = `before ${secret} after`;
    for (let depth = 0; depth < 4; depth++) {
      expect(new TextDecoder().decode(redact(Buffer.from(text))!)).toBe("before [REDACTED] after");
      text = JSON.stringify(text).slice(1, -1);
    }

    const binary = new Uint8Array([0xff, 0x00, 0xfe]);
    expect(redact(binary)).toEqual(binary);
    expect(redact(Buffer.concat([binary, Buffer.from(secret)]))).toBeNull();
  });

  test("redacts literal and base64 secrets across all NormalizedEvent types and ignores short strings", () => {
    const secret = "sk-live-supersecret-987654";
    const secretB64 = Buffer.from(secret, "utf8").toString("base64");
    const redactor = new SecretRedactor({
      API_KEY: secret,
      SHORT_VAL: "abc",
      EMPTY_VAL: "",
    });

    // Short values (< 6 chars) are ignored to prevent false positives
    expect(redactString("keep abc and hide " + secret + " + " + secretB64, redactor)).toBe(
      "keep abc and hide [REDACTED] + [REDACTED]",
    );

    const assistantEv = redactEvent(
      { kind: "assistant_text", text: `Token is ${secret} (${secretB64})` },
      redactor,
    );
    expect(assistantEv).toEqual({
      kind: "assistant_text",
      text: "Token is [REDACTED] ([REDACTED])",
    });

    const toolUseEv = redactEvent(
      {
        kind: "tool_use",
        callId: "c1",
        name: "curl",
        input: { headers: { Authorization: `Bearer ${secret}` }, raw: [secretB64] },
      },
      redactor,
    );
    expect(toolUseEv).toEqual({
      kind: "tool_use",
      callId: "c1",
      name: "curl",
      input: { headers: { Authorization: "Bearer [REDACTED]" }, raw: ["[REDACTED]"] },
    });

    const toolResEv = redactEvent(
      { kind: "tool_result", callId: "c1", output: `echo ${secret}`, isError: false },
      redactor,
    );
    expect(toolResEv).toEqual({
      kind: "tool_result",
      callId: "c1",
      output: "echo [REDACTED]",
      isError: false,
    });

    const errEv = redactEvent(
      { kind: "error", code: "ERR", message: `auth failed for ${secretB64}`, fatal: true },
      redactor,
    );
    expect(errEv).toEqual({
      kind: "error",
      code: "ERR",
      message: "auth failed for [REDACTED]",
      fatal: true,
    });

    const completedEv = redactEvent(
      {
        kind: "run_completed",
        status: "succeeded",
        summary: `Done using ${secret}`,
        outputs: { leaked: secretB64 },
      },
      redactor,
    );
    expect(completedEv).toEqual({
      kind: "run_completed",
      status: "succeeded",
      summary: "Done using [REDACTED]",
      outputs: { leaked: "[REDACTED]" },
    });
  });

  test("CloudAgentRunEngine never persists raw or base64 secrets to StateStore or SSE callbacks", async () => {
    const rawSecret = "sk-ant-production-secret-token-424242";
    const secretB64 = Buffer.from(rawSecret, "utf8").toString("base64");

    const dir = createTempDir("specfoundry-redact-e2e-");
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({
      env: {
        NPM_READ_TOKEN: rawSecret,
      },
    });

    const streamedPayloads: NormalizedEvent[] = [];
    const engine = new CloudAgentRunEngine({
      factory: compiled.factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses: { "leaky-harness": new SecretLeakingHarness() },
      onRunEvent: (_runId, event) => {
        streamedPayloads.push(event);
      },
    });

    try {
      const { run } = await engine.enqueueRun(
        {
          prompt: "Run leak check",
          worker: "implementer",
          harness: "leaky-harness",
        },
        { deferWake: true },
      );

      const finalRun = await engine.executeRun(run.id);
      expect(finalRun.status).toBe("succeeded");

      // Persisted events in StateStore must NEVER contain raw or base64 secret
      const persistedEvents = await stateStore.listEvents({ runId: run.id });
      const persistedJson = JSON.stringify(persistedEvents);
      expect(persistedJson).not.toContain(rawSecret);
      expect(persistedJson).not.toContain(secretB64);
      expect(persistedJson).toContain("[REDACTED]");

      // Streamed SSE payloads must NEVER contain raw or base64 secret
      const streamedJson = JSON.stringify(streamedPayloads);
      expect(streamedJson).not.toContain(rawSecret);
      expect(streamedJson).not.toContain(secretB64);
      expect(streamedJson).toContain("[REDACTED]");

      // Persisted RunRecord summary must also be redacted
      const summary = String(finalRun.outputs?.summary ?? "");
      expect(summary).not.toContain(rawSecret);
      expect(summary).not.toContain(secretB64);
      expect(summary).toContain("[REDACTED]");
    } finally {
      stateStore.close();
    }
  });
});

describe("Token & Cost Budget Caps", () => {
  test("checkRunBudget detects token and USD cost breaches accurately", () => {
    expect(checkRunBudget({ inputTokens: 100, outputTokens: 50, costUsd: 0.05 }, undefined)).toEqual({
      exceeded: false,
    });
    expect(
      checkRunBudget(
        { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
        { maxRunTokens: 200, maxRunCostUsd: 0.1 },
      ),
    ).toEqual({ exceeded: false });

    const tokBreach = checkRunBudget(
      { inputTokens: 150, outputTokens: 100, costUsd: 0.02 },
      { maxRunTokens: 200 },
    );
    expect(tokBreach.exceeded).toBe(true);
    if (tokBreach.exceeded) {
      expect(tokBreach.metric).toBe("tokens");
      expect(tokBreach.actual).toBe(250);
    }

    const costBreach = checkRunBudget(
      { inputTokens: 50, outputTokens: 50, costUsd: 1.25 },
      { maxRunCostUsd: 1.0 },
    );
    expect(costBreach.exceeded).toBe(true);
    if (costBreach.exceeded) {
      expect(costBreach.metric).toBe("cost");
      expect(costBreach.actual).toBe(1.25);
    }
  });

  test("maxRunTokens aborts active sandbox promptly and fails run with BUDGET_EXCEEDED", async () => {
    const ctx = buildTestServer({
      budgets: { maxRunTokens: 500 },
      secretEnv: {
        ANTHROPIC_API_KEY: "sk-budget-test-key",
        NPM_READ_TOKEN: "npm-budget-test-token",
      },
      harnesses: {
        "usage-streamer": new UsageStreamingHarness([
          { inputTokens: 200, outputTokens: 100 },
          { inputTokens: 250, outputTokens: 100, delayMs: 30 },
        ]),
      },
    });

    try {
      const started = Date.now();
      const { run } = await ctx.runEngine.enqueueRun(
        {
          prompt: "Exceed token cap",
          harness: "usage-streamer",
        },
        { deferWake: true },
      );

      const finalRun = await ctx.runEngine.executeRun(run.id);
      const elapsedMs = Date.now() - started;

      expect(finalRun.status).toBe("failed");
      expect(finalRun.errorCode).toBe("BUDGET_EXCEEDED");
      expect(finalRun.errorMessage).toContain("token budget exceeded");
      // Must abort the 20s hang promptly
      expect(elapsedMs).toBeLessThan(5_000);

      const events = await ctx.stateStore.listEvents({ runId: run.id });
      const budgetErrorEvent = events.find(
        (e) => e.event.kind === "error" && e.event.code === "BUDGET_EXCEEDED",
      );
      expect(budgetErrorEvent).toBeDefined();
    } finally {
      ctx.close();
    }
  });

  test("per-run maxRunCostUsd override aborts run and fails with BUDGET_EXCEEDED", async () => {
    const ctx = buildTestServer({
      secretEnv: {
        ANTHROPIC_API_KEY: "sk-budget-test-key",
        NPM_READ_TOKEN: "npm-budget-test-token",
      },
      harnesses: {
        "usage-streamer": new UsageStreamingHarness([
          { inputTokens: 100, outputTokens: 50, costUsd: 0.3 },
          { inputTokens: 100, outputTokens: 50, costUsd: 0.35, delayMs: 30 },
        ]),
      },
    });

    try {
      const started = Date.now();
      const { run } = await ctx.runEngine.enqueueRun(
        {
          prompt: "Exceed USD cost cap",
          harness: "usage-streamer",
          budget: { maxRunCostUsd: 0.5 },
        },
        { deferWake: true },
      );

      const finalRun = await ctx.runEngine.executeRun(run.id);
      const elapsedMs = Date.now() - started;

      expect(finalRun.status).toBe("failed");
      expect(finalRun.errorCode).toBe("BUDGET_EXCEEDED");
      expect(finalRun.errorMessage).toContain("cost budget exceeded");
      expect(elapsedMs).toBeLessThan(5_000);

      const events = await ctx.stateStore.listEvents({ runId: run.id });
      const budgetErrorEvent = events.find(
        (e) => e.event.kind === "error" && e.event.code === "BUDGET_EXCEEDED",
      );
      expect(budgetErrorEvent).toBeDefined();
    } finally {
      ctx.close();
    }
  });
});
