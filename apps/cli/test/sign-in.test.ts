import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { cleanUp, cleanups, DATABASES } from "./blueprint-host.ts";

const REPO = resolve(import.meta.dir, "../../..");
const CLI = join(REPO, "apps/cli/src/index.ts");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;

afterEach(cleanUp);

/** An install with a database of its own, whose server can be started more than once. */
async function createInstall(database: (typeof DATABASES)[number]) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-sign-in-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let state: Record<string, unknown> = { provider: "sqlite", path: join(dir, "state.db") };
  if (database === "postgres") {
    const name = `sf_test_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL!);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    cleanups.push(async () => {
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    });
    state = { provider: "postgres", url: Object.assign(new URL(POSTGRES_URL!), { pathname: `/${name}` }).href };
  }
  const runtime = join(dir, "runtime.yaml");
  writeFileSync(
    runtime,
    JSON.stringify({
      state,
      artifacts: { provider: "local-fs", root: join(dir, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: "local" },
    }),
  );

  const run = (args: string[], env: Record<string, string>) => {
    const { DEEPFACTORY_API_KEYS: _, DEEPFACTORY_AUTH_ENABLED: __, ...inherited } = process.env;
    return Bun.spawn(["bun", CLI, ...args, "--runtime", runtime], {
      cwd: REPO,
      env: { ...inherited, ...env },
      stdout: "pipe",
      stderr: "inherit",
    });
  };

  return {
    async start(host: string, env: Record<string, string> = {}) {
      const proc = run(
        ["serve", "examples/sample-factory", "--host", host, "--port", "0", "--harness", "mock"],
        env,
      );
      const stop = async () => {
        proc.kill();
        await proc.exited;
      };
      cleanups.push(stop);
      let log = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        log += decoder.decode(chunk);
        if (log.includes("Web UI:")) break;
      }
      const url = `http://127.0.0.1:${/URL: +http:\/\/[^\s]*:(\d+)/.exec(log)![1]}`;
      const getStatus = async (key?: string) =>
        (await fetch(`${url}/api/v1/runs`, { headers: key ? { authorization: `Bearer ${key}` } : {} })).status;
      return {
        log,
        url,
        stop,
        getStatus,
        getMe: async () => (await fetch(`${url}/api/auth/me`)).json() as Promise<Record<string, unknown>>,
      };
    },
  };
}

async function jsonRequest(url: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${url}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  const setCookie = res.headers.get("set-cookie");
  const cookie = setCookie?.split(";")[0] ?? undefined;
  return { res, body, setCookie, cookie };
}

describe.each([...DATABASES])("Better Auth accounts, invitations and personal API keys (%s)", (database) => {
  test(
    "first user becomes admin, signup is invite-only, personal keys work with user permissions",
    async () => {
      const install = await createInstall(database);
      const server = await install.start("0.0.0.0");

      // No session yet. The fresh install asks for the first admin, not a generated key.
      expect(server.log).not.toContain("admin key");
      expect(await server.getStatus()).toBe(401);
      expect(await server.getMe()).toMatchObject({
        authenticated: false,
        authEnabled: true,
        bootstrapRequired: true,
      });

      // Old DEEPFACTORY_API_KEYS style key does not work.
      expect(await server.getStatus("sk-old-style-key")).toBe(401);

      // First account via Better Auth becomes instance admin and gets a session cookie.
      const adminSignup = await jsonRequest(server.url, "/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          email: "admin@example.com",
          password: "password123",
          name: "Ada",
        }),
      });
      expect(adminSignup.res.status).toBe(200);
      expect(adminSignup.setCookie).toContain("HttpOnly");
      expect(adminSignup.setCookie).toContain("SameSite=Lax");
      expect(adminSignup.cookie).toBeDefined();

      expect(await server.getMe()).toMatchObject({
        authenticated: false,
        bootstrapRequired: false,
      });

      // Public sign-up is now closed.
      const openSignup = await jsonRequest(server.url, "/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          email: "stranger@example.com",
          password: "password123",
          name: "Stranger",
        }),
      });
      expect(openSignup.res.status).toBe(403);

      // Admin creates an invitation for a standard member.
      const invite = await jsonRequest(server.url, "/api/v1/invitations", {
        method: "POST",
        headers: { cookie: adminSignup.cookie! },
        body: JSON.stringify({ email: "member@example.com", role: "member" }),
      });
      expect(invite.res.status).toBe(201);
      const token = String(invite.body.token);
      expect(String(invite.body.inviteUrl)).toContain("/invite/");

      // Claiming the invite sets a short-lived cookie so OAuth/email signup can accept it.
      const claimed = await jsonRequest(
        server.url,
        `/api/auth/invite?token=${encodeURIComponent(token)}`,
      );
      expect(claimed.res.status).toBe(200);
      expect(claimed.cookie).toContain("df_invite=");

      const memberSignup = await jsonRequest(server.url, "/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: claimed.cookie! },
        body: JSON.stringify({
          email: "member@example.com",
          password: "password123",
          name: "Mina",
        }),
      });
      expect(memberSignup.res.status).toBe(200);
      expect((memberSignup.body.user as { role: string }).role).toBe("member");

      // Invitations are one-time.
      const reuse = await jsonRequest(server.url, "/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: claimed.cookie! },
        body: JSON.stringify({
          email: "member@example.com",
          password: "password123",
          name: "Mina Again",
        }),
      });
      expect(reuse.res.status).toBeGreaterThanOrEqual(400);

      // Admin generates a personal API key (shown once, hashed at rest).
      const adminKey = await jsonRequest(server.url, "/api/v1/account/api-keys", {
        method: "POST",
        headers: { cookie: adminSignup.cookie! },
        body: JSON.stringify({ name: "CLI admin" }),
      });
      expect(adminKey.res.status).toBe(201);
      const adminToken = String(adminKey.body.key);
      expect(adminToken.startsWith("df_pat_")).toBe(true);
      expect(JSON.stringify(await (await fetch(`${server.url}/api/v1/account/api-keys`, {
        headers: { cookie: adminSignup.cookie! },
      })).json())).not.toContain(adminToken);

      expect(await server.getStatus(adminToken)).toBe(200);
      const users = await jsonRequest(server.url, "/api/v1/users", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(users.res.status).toBe(200);
      expect((users.body.users as Array<{ email: string }>).map((u) => u.email).sort()).toEqual([
        "admin@example.com",
        "member@example.com",
      ]);

      // Member personal key maps to the member's own role: can run, cannot use admin routes.
      const memberKey = await jsonRequest(server.url, "/api/v1/account/api-keys", {
        method: "POST",
        headers: { cookie: memberSignup.cookie! },
        body: JSON.stringify({ name: "CLI member" }),
      });
      expect(memberKey.res.status).toBe(201);
      const memberToken = String(memberKey.body.key);
      expect(await server.getStatus(memberToken)).toBe(200);
      expect(
        (
          await jsonRequest(server.url, "/api/v1/users", {
            headers: { authorization: `Bearer ${memberToken}` },
          })
        ).res.status,
      ).toBe(403);
      expect(
        (
          await jsonRequest(server.url, "/api/v1/invitations", {
            method: "POST",
            headers: { authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ email: "nope@example.com", role: "member" }),
          })
        ).res.status,
      ).toBe(403);

      // Revoking a personal key stops it immediately, and the hash is not stored in plaintext.
      const keyId = ((adminKey.body.apiKey as { id: string }).id);
      const revoked = await jsonRequest(server.url, `/api/v1/account/api-keys/${keyId}`, {
        method: "DELETE",
        headers: { cookie: adminSignup.cookie! },
      });
      expect(revoked.res.status).toBe(200);
      expect(await server.getStatus(adminToken)).toBe(401);

      // Signing in with email/password gives a fresh session and sign-out clears it.
      const signIn = await jsonRequest(server.url, "/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email: "member@example.com", password: "password123" }),
      });
      expect(signIn.res.status).toBe(200);
      const me = await fetch(`${server.url}/api/auth/me`, {
        headers: { cookie: signIn.cookie! },
      }).then((r) => r.json());
      expect(me).toMatchObject({
        authenticated: true,
        email: "member@example.com",
        role: "member",
        authEnabled: true,
      });

      // The old API-key login endpoint is removed.
      const oldLogin = await jsonRequest(server.url, "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ apiKey: adminToken }),
      });
      expect(oldLogin.res.status).toBe(404);

      await server.stop();
    },
    60_000,
  );

  test(
    "DEEPFACTORY_AUTH_ENABLED=false keeps an explicitly open server without a warning",
    async () => {
      const install = await createInstall(database);
      const server = await install.start("0.0.0.0", { DEEPFACTORY_AUTH_ENABLED: "false" });
      expect(server.log).not.toContain("WARNING");
      expect(await server.getStatus()).toBe(200);
      expect(await server.getMe()).not.toHaveProperty("signInNotSetUp");
      await server.stop();
    },
    30_000,
  );
});
