import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateNotificationSecret,
  NotificationSecretError,
  NotificationSecretStore,
  notificationSecretLast4,
  validateNotificationSecret,
} from "../src/index.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-notify-secret-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("notification secrets store", () => {
  test("AEAD round-trips per subscription and rejects ciphertext moved to another subscription", () => {
    const dir = tempDir();
    const store = new NotificationSecretStore({ dir, env: {} });
    const secret = "whsec_round_trip_secret";
    const sealed = store.encryptSecret("nsub_one", secret);
    expect(sealed).not.toContain(secret);
    expect(sealed).toMatch(/^v1\./);
    expect(store.decryptSecret("nsub_one", sealed)).toBe(secret);
    expect(store.decryptSecret("nsub_two", sealed)).toBeNull();
    expect(store.decryptSecret("nsub_one", "not-a-ciphertext")).toBeNull();
    const keyStat = statSync(join(dir, "notification-subscriptions.key"));
    expect(keyStat.mode & 0o777).toBe(0o600);
  });

  test("uses DEEPFACTORY_NOTIFICATION_SECRETS_KEY when provided", () => {
    const dir = tempDir();
    const env = { DEEPFACTORY_NOTIFICATION_SECRETS_KEY: Buffer.alloc(32, 7).toString("base64") };
    const a = new NotificationSecretStore({ dir, env });
    const b = new NotificationSecretStore({ dir: join(dir, "other"), env });
    const sealed = a.encryptSecret("nsub_env", "whsec_env_secret");
    expect(b.decryptSecret("nsub_env", sealed)).toBe("whsec_env_secret");
  });

  test("generates secrets, masks only the last four characters and validates input", () => {
    const generated = generateNotificationSecret();
    expect(generated.startsWith("whsec_")).toBe(true);
    expect(generated.length).toBeGreaterThan(20);
    expect(notificationSecretLast4(generated)).toBe(generated.slice(-4));
    expect(() => validateNotificationSecret("short")).toThrow(NotificationSecretError);
    expect(() => validateNotificationSecret("has\u0000control")).toThrow(NotificationSecretError);
    expect(() => validateNotificationSecret(generated)).not.toThrow();
    expect(() => validateNotificationSecret("x".repeat(4097))).toThrow(NotificationSecretError);
  });
});
