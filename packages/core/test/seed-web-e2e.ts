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
  { name: "sam", email: "sam@example.com", role: "member", key: "e2e-sam-key" },
  // Start with zero Factories for the private-by-default / no Personal Factory tests.
  { name: "nora", email: "nora@example.com", role: "member", key: "e2e-nora-key" },
  { name: "nina", email: "nina@example.com", role: "member", key: "e2e-nina-key" },
];
// Shared Factory used by signed-in browser tests so the viewer reads work the operator starts
// through an explicit Factory viewer membership. Keep in sync with SHARED_FACTORY_ID in
// apps/web/e2e/servers.ts.
const SHARED_FACTORY_ID = "ws-e2e-shared";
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
// Sign-in tests need a shared Factory with explicit memberships for vera/sam (nora stays at zero
// Factories, and ada has no implicit global content access).
const shared = await store.getFactory(SHARED_FACTORY_ID);
if (!shared) {
  const { organization, team } = await store.tenancy!.ensureDefaultOrganization({
    ownerUserId: "usr_ada",
    ownerName: "ada",
  });
  const timestamp = new Date(now).toISOString();
  await store.createFactory({
    id: SHARED_FACTORY_ID,
    name: "E2E Shared Factory",
    definitionMode: "auto",
    repos: [],
    status: "active",
    kind: "shared",
    organizationId: organization.id,
    teamId: team.id,
    ownerUserId: "usr_omar",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}
await store.tenancy!.upsertFactoryMember(SHARED_FACTORY_ID, "usr_omar", "owner");
await store.tenancy!.upsertFactoryMember(SHARED_FACTORY_ID, "usr_vera", "viewer");
await store.tenancy!.upsertFactoryMember(SHARED_FACTORY_ID, "usr_sam", "manager");
store.close();
