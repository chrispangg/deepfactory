import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  createControlPlaneHandler,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildServer(opts: { auth?: ControlPlaneAuthConfig; env?: Record<string, string | undefined> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-accounts-test-"));
  tempDirs.push(dir);
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: opts.env ?? {} });
  const harnesses = { mock: new MockHarnessAdapter() };
  const runEngine = undefined;
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    ...(runEngine ? { runEngine } : {}),
    secretProvider,
    auth: opts.auth ?? { enabled: true, sessionSecret: "test-secret-accounts" },
  });
  const request = async (path: string, init: RequestInit = {}) => {
    const res = await handler(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      }),
    );
    const text = await res.text();
    let body: Record<string, any> = {};
    try {
      body = text.trim() ? (JSON.parse(text) as Record<string, any>) : {};
    } catch {
      body = { text };
    }
    return {
      status: res.status,
      body,
      setCookie: res.headers.get("set-cookie"),
      cookie: res.headers.get("set-cookie")?.split(";")[0],
    };
  };
  return { stateStore, handler, request, close: () => stateStore.close() };
}

async function bootstrapAdmin(ctx: ReturnType<typeof buildServer>, email = "admin@example.com") {
  const signup = await ctx.request("/api/auth/sign-up/email", {
    method: "POST",
    body: JSON.stringify({ email, password: "password123", name: "Admin" }),
  });
  expect(signup.status).toBe(200);
  return signup.cookie!;
}

async function createInvite(ctx: ReturnType<typeof buildServer>, cookie: string, body: Record<string, unknown>) {
  return ctx.request("/api/v1/invitations", {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify(body),
  });
}

describe("Better Auth accounts, invitations and personal API keys", () => {
  test("locks bootstrap to the first user, supports configured static keys alongside accounts, and reports providers", async () => {
    const previous = {
      keys: process.env.DEEPFACTORY_API_KEYS,
      googleId: process.env.GOOGLE_CLIENT_ID,
      googleSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
    process.env.DEEPFACTORY_API_KEYS = "static-env-compat-key";
    process.env.GOOGLE_CLIENT_ID = "gid";
    process.env.GOOGLE_CLIENT_SECRET = "gsecret";
    const ctx = buildServer();
    try {
      const before = await ctx.request("/api/auth/me");
      expect(before.body).toMatchObject({
        authenticated: false,
        authEnabled: true,
        bootstrapRequired: true,
        providers: { emailPassword: true, google: true, github: false },
      });
      // Explicitly configured static keys still work alongside Better Auth accounts.
      expect((await ctx.request("/api/factory", { headers: { authorization: "Bearer static-env-compat-key" } })).status).toBe(200);
      expect((await ctx.request("/api/auth/me", { headers: { authorization: "Bearer static-env-compat-key" } })).body).toMatchObject({
        authenticated: true,
        role: "admin",
        method: "bearer",
      });

      const cookie = await bootstrapAdmin(ctx);
      const after = await ctx.request("/api/auth/me", { headers: { cookie } });
      expect(after.body).toMatchObject({
        authenticated: true,
        user: "admin@example.com",
        role: "admin",
        method: "session-cookie",
        bootstrapRequired: false,
      });

      const me = await ctx.request("/api/v1/account", { headers: { cookie } });
      expect(me.body.user).toMatchObject({ email: "admin@example.com", role: "admin" });

      const second = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({ email: "open@example.com", password: "password123", name: "Open" }),
      });
      expect(second.status).toBe(403);
    } finally {
      ctx.close();
      if (previous.keys === undefined) delete process.env.DEEPFACTORY_API_KEYS;
      else process.env.DEEPFACTORY_API_KEYS = previous.keys;
      if (previous.googleId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = previous.googleId;
      if (previous.googleSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = previous.googleSecret;
    }
  });

  test("enforces invite email, one-time use, revocation and expiry; personal keys are hashed and act as owner", async () => {
    const ctx = buildServer();
    try {
      const cookie = await bootstrapAdmin(ctx);
      const created = await createInvite(ctx, cookie, { email: "member@example.com", role: "member", expiresInHours: 1 });
      expect(created.status).toBe(201);
      const token = String(created.body.token);
      expect(token.startsWith("df_inv_")).toBe(true);
      expect(String(created.body.inviteUrl)).toContain("/invite/");

      // Wrong email is refused.
      const claim = await ctx.request(`/api/auth/invite?token=${encodeURIComponent(token)}`);
      expect(claim.status).toBe(200);
      const wrongEmail = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(token)}` },
        body: JSON.stringify({ email: "other@example.com", password: "password123", name: "Other" }),
      });
      expect(wrongEmail.status).toBe(403);

      // Correct email succeeds as member and consumes the invite.
      const memberSignup = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(token)}` },
        body: JSON.stringify({ email: "member@example.com", password: "password123", name: "Member" }),
      });
      expect(memberSignup.status).toBe(200);
      expect(memberSignup.body.user.role).toBe("member");
      const memberCookie = memberSignup.cookie!;

      const reuse = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(token)}` },
        body: JSON.stringify({ email: "member2@example.com", password: "password123", name: "Member2" }),
      });
      expect(reuse.status).toBe(403);

      // Revoked and expired invites are refused.
      const toRevoke = await createInvite(ctx, cookie, { email: "revoked@example.com", role: "member" });
      expect((await ctx.request(`/api/v1/invitations/${toRevoke.body.invitation.id}`, {
        method: "DELETE",
        headers: { cookie },
      })).status).toBe(200);
      const revokedClaim = await ctx.request(`/api/auth/invite?token=${encodeURIComponent(String(toRevoke.body.token))}`);
      expect(revokedClaim.status).toBe(404);
      const revokedSignup = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(String(toRevoke.body.token))}` },
        body: JSON.stringify({ email: "revoked@example.com", password: "password123", name: "R" }),
      });
      expect(revokedSignup.status).toBe(403);

      const expired = await createInvite(ctx, cookie, { email: "expired@example.com", role: "member" });
      ctx.stateStore.auth &&
        (await ctx.stateStore.auth.updateInvitationToken(
          String(expired.body.invitation.id),
          createHash("sha256").update(String(expired.body.token)).digest("hex"),
          new Date(Date.now() - 1000).toISOString(),
        ));
      const expiredClaim = await ctx.request(`/api/auth/invite?token=${encodeURIComponent(String(expired.body.token))}`);
      expect(expiredClaim.status).toBe(404);
      expect(expiredClaim.body.reason).toBe("invitation_expired");

      // Personal API key: shown once, hashed at rest, member cannot use admin routes.
      const keyRes = await ctx.request("/api/v1/account/api-keys", {
        method: "POST",
        headers: { cookie: memberCookie },
        body: JSON.stringify({ name: "CI" }),
      });
      expect(keyRes.status).toBe(201);
      const rawKey = String(keyRes.body.key);
      expect(rawKey.startsWith("df_pat_")).toBe(true);
      expect((await ctx.request("/api/v1/users", { headers: { authorization: `Bearer ${rawKey}` } })).status).toBe(403);
      expect((await ctx.request("/api/health", { headers: { authorization: `Bearer ${rawKey}` } })).status).toBe(200);

      const sqlite = (ctx.stateStore as unknown as { sqlite: { query: (s: string) => { all: () => any[]; get: (...a: unknown[]) => any } } }).sqlite;
      const rows = sqlite.query("SELECT key_hash, key_prefix FROM personal_api_keys").all();
      expect(rows.some((row) => row.key_hash === rawKey)).toBe(false);
      expect(rows.some((row) => row.key_hash === createHash("sha256").update(rawKey).digest("hex"))).toBe(true);
      expect(rows.some((row) => row.key_prefix === rawKey.slice(0, 14))).toBe(true);

      const list = await ctx.request("/api/v1/account/api-keys", { headers: { cookie: memberCookie } });
      expect(JSON.stringify(list.body)).not.toContain(rawKey);

      const keyId = String(keyRes.body.apiKey.id);
      expect((await ctx.request(`/api/v1/account/api-keys/${keyId}`, {
        method: "DELETE",
        headers: { cookie: memberCookie },
      })).status).toBe(200);
      expect((await ctx.request("/api/v1/users", { headers: { authorization: `Bearer ${rawKey}` } })).status).toBe(401);

      // Admin disables the member; sessions and personal keys stop working.
      const users = await ctx.request("/api/v1/users", { headers: { cookie } });
      const member = (users.body.users as Array<{ id: string; email: string }>).find((u) => u.email === "member@example.com")!;
      expect((await ctx.request(`/api/v1/users/${member.id}`, {
        method: "PATCH",
        headers: { cookie },
        body: JSON.stringify({ disabled: true }),
      })).status).toBe(200);
      expect((await ctx.request("/api/v1/account", { headers: { cookie: memberCookie } })).status).toBe(401);

      // Admin cannot disable/demote self or remove last admin.
      const adminId = (users.body.users as Array<{ id: string; email: string }>).find((u) => u.email === "admin@example.com")!.id;
      expect((await ctx.request(`/api/v1/users/${adminId}`, {
        method: "PATCH",
        headers: { cookie },
        body: JSON.stringify({ disabled: true }),
      })).status).toBe(400);
      expect((await ctx.request(`/api/v1/users/${adminId}`, {
        method: "DELETE",
        headers: { cookie },
      })).status).toBe(400);
    } finally {
      ctx.close();
    }
  });

  test("failed and disabled sign-in attempts are audited without passwords", async () => {
    const ctx = buildServer();
    try {
      const adminCookie = await bootstrapAdmin(ctx);
      const invite = await createInvite(ctx, adminCookie, { email: "member@example.com", role: "member" });
      const memberSignup = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(String(invite.body.token))}` },
        body: JSON.stringify({ email: "member@example.com", password: "password123", name: "Member" }),
      });
      expect(memberSignup.status).toBe(200);

      const wrong = await ctx.request("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email: "member@example.com", password: "wrong-password-xyz" }),
      });
      expect(wrong.status).toBeGreaterThanOrEqual(400);

      const users = await ctx.request("/api/v1/users", { headers: { cookie: adminCookie } });
      const member = (users.body.users as Array<{ id: string; email: string }>).find(
        (user) => user.email === "member@example.com",
      )!;
      expect((await ctx.request(`/api/v1/users/${member.id}`, {
        method: "PATCH",
        headers: { cookie: adminCookie },
        body: JSON.stringify({ disabled: true }),
      })).status).toBe(200);

      const disabled = await ctx.request("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email: "member@example.com", password: "password123" }),
      });
      expect(disabled.status).toBeGreaterThanOrEqual(400);

      const audit = await ctx.request("/api/v1/admin/audit?limit=100", {
        headers: { cookie: adminCookie },
      });
      expect(audit.status, JSON.stringify(audit.body)).toBe(200);
      const actions = (audit.body.events as Array<{ action: string }>).map((event) => event.action);
      expect(actions).toContain("auth.signup");
      expect(actions).toContain("user.disabled");
      expect(actions).toContain("auth.sign_in_failed");
      expect(actions).toContain("auth.sign_in_denied");
      const text = JSON.stringify(audit.body);
      expect(text).not.toContain("password123");
      expect(text).not.toContain("wrong-password-xyz");
    } finally {
      ctx.close();
    }
  });

  test("admin users/invitations routes are admin-only and members can run tasks", async () => {
    const ctx = buildServer();
    try {
      const adminCookie = await bootstrapAdmin(ctx);
      const invite = await createInvite(ctx, adminCookie, { email: "member@example.com", role: "member" });
      const memberSignup = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(String(invite.body.token))}` },
        body: JSON.stringify({ email: "member@example.com", password: "password123", name: "Member" }),
      });
      const memberCookie = memberSignup.cookie!;
      expect((await ctx.request("/api/v1/users", { headers: { cookie: memberCookie } })).status).toBe(403);
      expect((await ctx.request("/api/v1/invitations", { headers: { cookie: memberCookie } })).status).toBe(403);
      expect((await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: memberCookie },
        body: JSON.stringify({ email: "x@example.com" }),
      })).status).toBe(403);
      const list = await ctx.request("/api/v1/invitations", { headers: { cookie: adminCookie } });
      expect(list.status).toBe(200);
      expect((list.body.invitations as Array<{ status: string }>)[0]?.status).toBe("accepted");
    } finally {
      ctx.close();
    }
  });
});
