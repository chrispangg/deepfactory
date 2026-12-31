import { randomUUID } from "node:crypto";
import { sha256Hex } from "../src/auth-guardrails.ts";
import type { StateStore } from "@deepagentsdk/factory-protocol";

/**
 * Seeds a test account and a personal API key directly in a SQLite StateStore so synchronous
 * test harness builders can keep authenticating requests without the removed old key flow.
 */
export function seedTestAccount(
  store: StateStore,
  options: { name: string; email?: string; role?: "admin" | "member" | "viewer" | "operator"; key: string },
): { userId: string; key: string; email: string } {
  const sqlite = (store as unknown as { sqlite?: { query: (sql: string) => { get: (...p: unknown[]) => any; run: (...p: unknown[]) => any } } }).sqlite;
  if (!sqlite) throw new Error("seedTestAccount only supports SqliteStateStore.");
  const email = (options.email ?? `${options.name}@example.com`).toLowerCase();
  const role = options.role === "admin" ? "admin" : options.role === "viewer" ? "viewer" : options.role === "operator" ? "operator" : "member";
  const now = Date.now();
  let userId: string;
  const existing = sqlite.query("SELECT id FROM auth_users WHERE email = ?").get(email) as { id: string } | undefined;
  if (existing) {
    userId = existing.id;
    sqlite
      .query("UPDATE auth_users SET name = ?, role = ? WHERE id = ?")
      .run(options.name, role, userId);
  } else {
    userId = `usr_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    sqlite
      .query(
        `INSERT INTO auth_users (id, name, email, email_verified, image, role, disabled, created_at, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?, 0, ?, ?)`,
      )
      .run(userId, options.name, email, role, now, now);
  }
  const keyHash = sha256Hex(options.key);
  const existingKey = sqlite.query("SELECT id FROM personal_api_keys WHERE key_hash = ?").get(keyHash) as { id: string } | undefined;
  if (!existingKey) {
    sqlite
      .query(
        `INSERT INTO personal_api_keys (id, user_id, name, key_hash, key_prefix, created_at, last_used_at, revoked_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        `pak_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        userId,
        "test-key",
        keyHash,
        options.key.slice(0, 14),
        new Date().toISOString(),
      );
  }
  return { userId, key: options.key, email };
}

export function seedTestAccounts(
  store: StateStore,
  entries: Array<{ name: string; email?: string; role?: "admin" | "member" | "viewer" | "operator"; key: string }>,
): Array<{ userId: string; key: string; email: string }> {
  return entries.map((entry) => seedTestAccount(store, entry));
}

/** Seeds a shared Factory with explicit Factory memberships on the SQLite test store. */
export function seedSharedFactory(
  store: StateStore,
  options: {
    id?: string;
    name?: string;
    ownerUserId: string;
    members?: Array<{ userId: string; role: "owner" | "manager" | "approver" | "viewer" }>;
  },
): string {
  const sqlite = (store as unknown as { sqlite?: { query: (sql: string) => { run: (...p: unknown[]) => any; get: (...p: unknown[]) => any } } }).sqlite;
  if (!sqlite) throw new Error("seedSharedFactory only supports SqliteStateStore.");
  const id = options.id ?? "ws-test-shared";
  const now = new Date().toISOString();
  const existing = sqlite.query("SELECT id FROM factories WHERE id = ?").get(id) as { id: string } | undefined;
  if (!existing) {
    sqlite
      .query(
        `INSERT INTO factories (id, name, definition_mode, repos_json, status, version, wake_count_window, next_task_seq, owner_user_id, kind, created_at, updated_at)
         VALUES (?, ?, 'auto', '[]', 'active', 0, 0, 1, ?, 'shared', ?, ?)`,
      )
      .run(id, options.name ?? "Test Factory", options.ownerUserId, now, now);
  }
  const upsert = (userId: string, role: string) => {
    sqlite
      .query(
        `INSERT INTO factory_members (factory_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(factory_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(id, userId, role, now);
  };
  upsert(options.ownerUserId, "owner");
  for (const member of options.members ?? []) upsert(member.userId, member.role);
  return id;
}
