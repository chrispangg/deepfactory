import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { SqliteStateStore } from "../../adapter-store-drizzle/src/index.ts";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("Usage: bun seed-web-e2e.ts <sqlite-db-path>");
const store = new SqliteStateStore(dbPath);
const sqlite = (store as unknown as { sqlite: { query: (sql: string) => { get: (...args: unknown[]) => any; run: (...args: unknown[]) => any } } }).sqlite;

const accounts = [
  { name: "ada", email: "ada@example.com", role: "admin", key: "e2e-admin-key" },
  { name: "omar", email: "omar@example.com", role: "member", key: "e2e-operator-key" },
  { name: "vera", email: "vera@example.com", role: "viewer", key: "e2e-viewer-key" },
];
const now = Date.now();
const hash = await hashPassword("password123");
for (const account of accounts) {
  const userId = `usr_${account.name}`;
  const existing = sqlite.query("SELECT id FROM auth_users WHERE email = ?").get(account.email);
  if (!existing) {
    sqlite
      .query(
        `INSERT INTO auth_users (id, name, email, email_verified, image, role, disabled, created_at, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?, 0, ?, ?)`,
      )
      .run(userId, account.name, account.email, account.role, now, now);
    sqlite
      .query(
        `INSERT INTO auth_accounts (id, account_id, provider_id, user_id, password, created_at, updated_at)
         VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
      )
      .run(`acc_${account.name}`, userId, userId, hash, now, now);
  }
  const keyHash = createHash("sha256").update(account.key, "utf8").digest("hex");
  if (!sqlite.query("SELECT id FROM personal_api_keys WHERE key_hash = ?").get(keyHash)) {
    sqlite
      .query(
        `INSERT INTO personal_api_keys (id, user_id, name, key_hash, key_prefix, created_at, last_used_at, revoked_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        `pak_${account.name}`,
        userId,
        `e2e ${account.name}`,
        keyHash,
        account.key.slice(0, 14),
        new Date().toISOString(),
      );
  }
}
store.close();
