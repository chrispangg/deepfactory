import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/**
 * Encrypted-at-rest store for outbound notification signing secrets.
 *
 * The secrets themselves live in the StateStore (`notification_subscriptions.secret_ciphertext`)
 * sealed with AES-256-GCM. Only the key file lives on disk, beside the other `.factory/`
 * credentials, mode `0600` in a `0700` directory, and writes are atomic. The key can be provided
 * through `DEEPFACTORY_NOTIFICATION_SECRETS_KEY` (base64 of 32 bytes or 64 hex characters).
 */

export class NotificationSecretError extends Error {
  readonly kind: "validation" | "storage";

  constructor(message: string, kind: "validation" | "storage" = "storage") {
    super(message);
    this.name = "NotificationSecretError";
    this.kind = kind;
  }
}

export interface NotificationSecretStoreOptions {
  /** Directory that holds the key file (default `.factory/notification-secrets`). */
  dir?: string;
  /** Override the key file path (default `<dir>/notification-subscriptions.key`). */
  keyFilePath?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

const KEY_FILE_NAME = "notification-subscriptions.key";
const ENV_KEY = "DEEPFACTORY_NOTIFICATION_SECRETS_KEY";
const ENVELOPE_VERSION = "v1";
const AAD_PREFIX = "deepfactory:notification-subscription:";
const MIN_SECRET_LENGTH = 8;
const MAX_SECRET_LENGTH = 4096;

function parseEnvKey(raw: string): Buffer {
  const value = raw.trim();
  if (!value) throw new NotificationSecretError(`${ENV_KEY} is empty.`, "validation");
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else {
    key = Buffer.from(value, "base64");
  }
  if (key.length !== 32) {
    throw new NotificationSecretError(
      `${ENV_KEY} must be 32 bytes encoded as base64 or 64 hex characters.`,
      "validation",
    );
  }
  return key;
}

function aadFor(subscriptionId: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}${subscriptionId}`, "utf8");
}

function writeAtomic(path: string, data: Buffer | string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  renameSync(tmp, path);
}

export function generateNotificationSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function notificationSecretLast4(secret: string): string {
  return secret.length <= 4 ? secret : secret.slice(-4);
}

export function validateNotificationSecret(secret: string): void {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new NotificationSecretError(
      `Signing secret must be at least ${MIN_SECRET_LENGTH} characters.`,
      "validation",
    );
  }
  if (secret.length > MAX_SECRET_LENGTH) {
    throw new NotificationSecretError(
      `Signing secret must be at most ${MAX_SECRET_LENGTH} characters.`,
      "validation",
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(secret)) {
    throw new NotificationSecretError("Signing secret contains control characters.", "validation");
  }
}

export class NotificationSecretStore {
  readonly id = "notification-secrets";
  private readonly keyFilePath: string;
  private readonly env: Record<string, string | undefined>;
  private cachedKey: Buffer | null = null;

  constructor(options: NotificationSecretStoreOptions = {}) {
    const dir = resolve(options.dir ?? join(".factory", "notification-secrets"));
    this.keyFilePath = options.keyFilePath ? resolve(options.keyFilePath) : join(dir, KEY_FILE_NAME);
    this.env = options.env ?? process.env;
  }

  private loadKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    const envRaw = this.env[ENV_KEY];
    if (envRaw && envRaw.trim()) {
      this.cachedKey = parseEnvKey(envRaw);
      return this.cachedKey;
    }
    if (existsSync(this.keyFilePath)) {
      const raw = readFileSync(this.keyFilePath, "utf8").trim();
      const key = parseEnvKey(raw);
      this.cachedKey = key;
      return key;
    }
    const key = randomBytes(32);
    const dir = resolve(this.keyFilePath, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
    writeAtomic(this.keyFilePath, `${key.toString("base64")}\n`);
    this.cachedKey = key;
    return key;
  }

  /** Seals a signing secret for one subscription id. */
  encryptSecret(subscriptionId: string, plaintext: string): string {
    validateNotificationSecret(plaintext);
    const key = this.loadKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aadFor(subscriptionId));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_VERSION,
      iv.toString("base64url"),
      tag.toString("base64url"),
      encrypted.toString("base64url"),
    ].join(".");
  }

  /** Opens a sealed subscription secret, or returns null when it cannot be decrypted. */
  decryptSecret(subscriptionId: string, ciphertext: string | null | undefined): string | null {
    if (!ciphertext) return null;
    try {
      const parts = ciphertext.split(".");
      if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) return null;
      const iv = Buffer.from(parts[1]!, "base64url");
      const tag = Buffer.from(parts[2]!, "base64url");
      const encrypted = Buffer.from(parts[3]!, "base64url");
      const key = this.loadKey();
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aadFor(subscriptionId));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }
}

/** Constant-time check used by tests and signature verification. */
export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
