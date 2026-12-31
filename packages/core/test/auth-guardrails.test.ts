import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { HarnessAdapter, HarnessCommandSpec, NormalizedEvent } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  checkRunBudget,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  parseRuntimeYaml,
  redactEvent,
  redactString,
  SecretRedactor,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";
import { findSecretFiles } from "../src/git-patch.ts";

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
  const dir = createTempDir("deepfactory-auth-test-");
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

  /** `splitBy` goes in the middle of every secret it prints. */
  constructor(private readonly splitBy = "") {}

  buildStagedFiles() {
    return {};
  }

  buildCommand(req: { authEnv: Record<string, string> }): HarnessCommandSpec {
    const script = `
      const token = process.env.NPM_READ_TOKEN || "";
      if (!token) throw new Error("Expected NPM_READ_TOKEN to be resolved and injected");
      const split = (text) => text.slice(0, 8) + ${JSON.stringify(this.splitBy)} + text.slice(8);
      const secret = split(token);
      const b64 = split(Buffer.from(token, "utf8").toString("base64"));
      const emit = (ev) => {
        // Two writes, so the server can get a line in pieces that end inside a secret.
        const line = JSON.stringify(ev) + "\\n";
        const middle = line.indexOf(secret) + 4;
        require("node:fs").writeSync(1, line.slice(0, middle));
        Bun.sleepSync(15);
        require("node:fs").writeSync(1, line.slice(middle));
      };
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

  test("parses runtime.yaml auth + budgets blocks", () => {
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
  sessionTtlSec: "3600"
  secureCookie: "true"
  publicUrl: "https://foundry.example.com/"
budgets:
  maxRunCostUsd: "2.5"
  maxRunTokens: "50000"
  maxTaskTokens: "\${TASK_TOKENS}"
  maxTaskCostUsd: "\${TASK_COST:-}"
`,
      { env: { TASK_TOKENS: "200000" } },
    );

    expect(profile.auth?.enabled).toBe(true);
    expect(profile.auth?.sessionTtlSec).toBe(3600);
    expect(profile.auth?.secureCookie).toBe(true);
    expect(profile.auth?.publicUrl).toBe("https://foundry.example.com");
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

  test("enforces personal API keys, SSE ?token=, member/viewer RBAC, and exempt routes", async () => {
    const ctx = buildTestServer({ auth: { enabled: true } });
    seedTestAccounts(ctx.stateStore, [
      { name: "alice", role: "admin", key: "sk-admin-key-1" },
      { name: "bob", role: "member", key: "sk-op-key-2" },
      { name: "carol", role: "viewer", key: "sk-view-key-3" },
    ]);

    try {
      const alice = await ctx.stateStore.auth!.getUserByEmail("alice@example.com");
      const bob = await ctx.stateStore.auth!.getUserByEmail("bob@example.com");
      const carol = await ctx.stateStore.auth!.getUserByEmail("carol@example.com");
      const seededFactory = await ctx.stateStore.createFactory({
        id: "ws-auth-test",
        name: "Auth Test Factory",
        definitionMode: "auto",
        repos: [],
        status: "active",
        ownerUserId: bob!.id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await ctx.stateStore.tenancy!.upsertFactoryMember(seededFactory.id, bob!.id, "manager");
      await ctx.stateStore.tenancy!.upsertFactoryMember(seededFactory.id, alice!.id, "owner");
      await ctx.stateStore.tenancy!.upsertFactoryMember(seededFactory.id, carol!.id, "viewer");
      const factoryId = seededFactory.id;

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

      // RBAC: member/operator succeeds on mutations and auto-populates author from authenticated principal
      const opCreate = await ctx.handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-op-key-2",
          },
          body: JSON.stringify({ prompt: "Member run", harness: "mock", factoryId }),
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
            authorization: "Bearer sk-admin-key-1",
            "content-type": "application/json",
          },
          body: JSON.stringify({ content: "Admin follow-up" }),
        }),
      );
      expect(opFollowUp.status).toBe(200);
      const followData = (await opFollowUp.json()) as { message: { author?: string } };
      expect(followData.message.author).toBe("alice");

      // Gate response auto-populates answeredBy from authenticated principal when omitted
      const taskRes = await ctx.handler(
        new Request("http://localhost/api/tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sk-op-key-2",
          },
          body: JSON.stringify({ prompt: "Add database schema migration for auth test", factoryId }),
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

  test("Better Auth first-admin bootstrap, session cookie, invitation-only signup, and old login removal", async () => {
    const ctx = buildTestServer({
      auth: { enabled: true, sessionSecret: "test-signing-secret-xyz" },
    });

    try {
      const authPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        ctx.handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          }),
        );

      // Before setup: /api/auth/me reports bootstrapRequired
      const meBefore = await ctx.handler(new Request("http://localhost/api/auth/me"));
      expect(meBefore.status).toBe(200);
      const before = (await meBefore.json()) as Record<string, unknown>;
      expect(before).toMatchObject({
        authenticated: false,
        user: null,
        role: null,
        authEnabled: true,
        bootstrapRequired: true,
      });

      // Old API-key login endpoint is gone.
      const oldLogin = await authPost("/api/auth/login", { apiKey: "anything" });
      expect(oldLogin.status).toBe(404);

      // First account becomes instance admin.
      const signup = await authPost("/api/auth/sign-up/email", {
        email: "dana@example.com",
        password: "password123",
        name: "Dana",
      });
      expect(signup.status).toBe(200);
      const setCookie = signup.headers.get("set-cookie");
      expect(setCookie).toContain("better-auth.session_token=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      const cookieHeader = extractCookiePair(setCookie);

      // Open registration is now rejected.
      const secondSignup = await authPost("/api/auth/sign-up/email", {
        email: "stranger@example.com",
        password: "password123",
        name: "Stranger",
      });
      expect(secondSignup.status).toBe(403);

      // Invite creates a member; invitee signs up with email/password.
      const invite = await ctx.handler(
        new Request("http://localhost/api/v1/invitations", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookieHeader },
          body: JSON.stringify({ email: "erin@example.com", role: "member" }),
        }),
      );
      expect(invite.status).toBe(201);
      const inviteBody = (await invite.json()) as { token: string; inviteUrl: string };
      expect(inviteBody.inviteUrl).toContain("/invite/");

      const inviteClaim = await ctx.handler(
        new Request(`http://localhost/api/auth/invite?token=${encodeURIComponent(inviteBody.token)}`),
      );
      expect(inviteClaim.status).toBe(200);
      expect(inviteClaim.headers.get("set-cookie")).toContain("df_invite=");

      const invitedSignup = await authPost(
        "/api/auth/sign-up/email",
        { email: "erin@example.com", password: "password123", name: "Erin" },
        { cookie: `df_invite=${encodeURIComponent(inviteBody.token)}` },
      );
      expect(invitedSignup.status).toBe(200);
      const invitedUser = (await invitedSignup.json()) as { user: { role: string } };
      expect(invitedUser.user.role).toBe("member");

      // Signing in with the admin session works on /me and protected routes.
      const meAfter = await ctx.handler(
        new Request("http://localhost/api/auth/me", { headers: { cookie: cookieHeader } }),
      );
      expect(await meAfter.json()).toMatchObject({
        authenticated: true,
        user: "dana@example.com",
        role: "admin",
        authEnabled: true,
      });

      const runsRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", { headers: { cookie: cookieHeader } }),
      );
      expect(runsRes.status).toBe(200);

      // Tampered cookie is rejected with 401
      const tamperedRes = await ctx.handler(
        new Request("http://localhost/api/v1/runs", {
          headers: { cookie: `${cookieHeader}tampered` },
        }),
      );
      expect(tamperedRes.status).toBe(401);

      // Better Auth sign-out clears the session; the old logout endpoint is gone.
      const signOut = await authPost("/api/auth/sign-out", {}, { cookie: cookieHeader });
      expect(signOut.status).toBe(200);
      expect(signOut.headers.get("set-cookie")).toContain("better-auth.session_token=;");
      const oldLogout = await authPost("/api/auth/logout", {}, { cookie: cookieHeader });
      expect(oldLogout.status).toBe(404);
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

  const KEY = "sk-abcdefghijklmnop1234";

  test.each([
    ["a colour", "\x1b[31m"],
    ["a colour written with colons", "\x1b[38:2::255:0:0m"],
    ["a one-byte colour code", "\x9b31m"],
    ["cursor and screen commands", "\x1b[2K\x1b[1;1H\x1b[?25l"],
    ["a window title", "\x1b]0;build\x07"],
    ["a link", "\x1b]8;;https://example.com\x1b\\"],
    ["a title that never ends", "\x1b]0;title\x1b[0m"],
    ["a device string", "\x1bPq#0\x1b\\"],
    ["a character set, as tput prints it", "\x1b(B\x1b[m"],
    ["a two-character escape", "\x1b7"],
    ["a lone escape character", "\x1b"],
    ["a lone escape character and a colour", "\x1b\x1b[1m"],
    ["control characters", "\x00\x07\b\r\x7f\x85"],
    ["zero-width characters", "\u200b\u200d\u2060\ufeff\u00ad\ufe0f"],
    ["marks that change the direction of text", "\u202e\u2066"],
  ])("redacts a secret split by %s", (_name, splitBy) => {
    const redactor = new SecretRedactor({ KEY });
    const plain = "[REDACTED]" + (splitBy.match(/\x1b\[[\d;:]*m/g) ?? []).join("");

    for (const secret of [KEY, Buffer.from(KEY).toString("base64")]) {
      for (const at of [1, 3, secret.length - 1]) {
        const text = `a ${secret.slice(0, at)}${splitBy}${secret.slice(at)} b`;
        expect(redactor.redactString(text)).toBe(`a ${plain} b`);
        expect(redactor.hasSecretIn(Buffer.from(text))).toBe(true);
      }
      // The placeholder keeps the colours, so only look for what's left of the secret.
      expect(redactor.redactString([...secret].join(splitBy))).toStartWith("[REDACTED]");
      expect(redactor.redactString([...secret].join(splitBy)).replace(/\x1b\[[\d;:]*m/g, "")).toBe("[REDACTED]");
    }

    // Session files hold the same output as JSON, sometimes JSON inside JSON.
    let json = `a ${KEY.slice(0, 5)}${splitBy}${KEY.slice(5)} b`;
    for (let depth = 0; depth < 3; depth++) {
      json = JSON.stringify(json).slice(1, -1);
      expect(new TextDecoder().decode(redactor.redactBytes(Buffer.from(json))!)).toBe("a [REDACTED] b");
    }
  });

  test("redacts a secret split by a mix of codes, and one inside a title", () => {
    const redactor = new SecretRedactor({ KEY });
    expect(redactor.redactString("\x1b[31msk-\x1b[mabcdefghijklmnop1234 done")).toBe(
      "\x1b[31m[REDACTED]\x1b[m done",
    );
    expect(redactor.redactString("sk-\x1babcd\x1b[1mefgh\u200bijkl\x1b[0mmnop1234!")).toBe(
      "[REDACTED]\x1b[1m\x1b[0m!",
    );
    expect(redactor.redactString(`\x1b]0;${KEY}\x07ok`)).toBe("\x1b]0;[REDACTED]\x07ok");
    expect(redactor.redactString("\x1b]0;sk-abcdefgh\u200bijklmnop1234\x07ok")).toBe(
      "\x1b]0;[REDACTED]\x07ok",
    );
  });

  test("redacts split secrets that hold line breaks or invisible characters themselves", () => {
    const pem = "-----BEGIN KEY-----\r\nMIIabc\r\n-----END KEY-----";
    const marked = "\ufeffsk-with-a-byte-order-mark";
    const redactor = new SecretRedactor({ PEM: pem, MARKED: marked });
    for (const secret of [pem, marked]) {
      expect(redactor.redactString(secret)).toBe("[REDACTED]");
      expect(redactor.redactString(`${secret.slice(0, 9)}\x1b[1m${secret.slice(9)}`)).toEndWith("[REDACTED]\x1b[1m");
    }
  });

  test("leaves colours, invisible characters and text alone when there's no secret", () => {
    const redactor = new SecretRedactor({ KEY, PIN: "123456" });
    for (const text of [
      "\x1b[1;32m✓\x1b[0m 12 passed\r\n\x1b[2K\x1b]0;title\x07 👩‍💻 \u200bend\x1b(B\x1b[m",
      "\x1b[31msk-\x1b[mabcdefghijklmnop123",
      "column 12\t3456 and row 12\n3456",
      String.raw`C:\users\x1b\033 "\u001b[31mred\u001b[0m"`,
      "\x1b]unfinished \x1b[",
    ]) {
      expect(redactor.redactString(text)).toBe(text);
      expect(redactor.redactBytes(Buffer.from(text))).toEqual(new Uint8Array(Buffer.from(text)));
      expect(redactor.hasSecretIn(Buffer.from(text))).toBe(false);
    }
  });

  test("finds a split secret in a changed file", async () => {
    const patch = [
      "diff --git a/log.txt b/log.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/log.txt",
      "@@ -0,0 +1 @@",
      `+${KEY.slice(0, 6)}\x1b[0m${KEY.slice(6)}`,
      "",
    ].join("\n");
    expect(
      await findSecretFiles({
        patch: Buffer.from(patch),
        redactor: new SecretRedactor({ KEY }),
        readFiles: async () => ({}),
      }),
    ).toEqual(["log.txt"]);
  });

  test("stays fast on large output made to slow it down", () => {
    const redactor = new SecretRedactor({ KEY });
    for (const part of ["\x1b", "\x1b[", "\x1b]", "\x9d", "\x1b[31ms", "\\", "\\u001b]", "s\x1b]k", "\x1b[0"]) {
      const text = part.repeat(Math.ceil(1_000_000 / part.length));
      const started = performance.now();
      expect(redactor.redactString(text) === text).toBe(true);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  test.each([
    ["whole", ""],
    ["split by a colour", "\x1b[31m"],
  ])("CloudAgentRunEngine never persists raw or base64 secrets to StateStore or SSE callbacks, %s", async (_name, splitBy) => {
    const rawSecret = "sk-ant-production-secret-token-424242";
    const secretB64 = Buffer.from(rawSecret, "utf8").toString("base64");

    const dir = createTempDir("deepfactory-redact-e2e-");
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
      harnesses: { "leaky-harness": new SecretLeakingHarness(splitBy) },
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
      const toReadableJson = (value: unknown) =>
        JSON.stringify(value).replaceAll(JSON.stringify(splitBy).slice(1, -1), "");
      const persistedJson = toReadableJson(persistedEvents);
      expect(persistedJson).not.toContain(rawSecret);
      expect(persistedJson).not.toContain(secretB64);
      expect(persistedJson).toContain("[REDACTED]");

      // Streamed SSE payloads must NEVER contain raw or base64 secret
      const streamedJson = toReadableJson(streamedPayloads);
      expect(streamedJson).not.toContain(rawSecret);
      expect(streamedJson).not.toContain(secretB64);
      expect(streamedJson).toContain("[REDACTED]");

      // Persisted RunRecord summary must also be redacted
      const summary = toReadableJson(finalRun.outputs?.summary ?? "");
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
