import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SecretProvider, SecretScope } from "@deepagentsdk/factory-protocol";
import {
  getProvider,
  isProviderId,
  MODEL_PROVIDER_IDS_LIST,
  PROVIDER_CATALOGUE,
  PROVIDER_IDS,
  type ProviderId,
} from "./provider-catalogue.ts";
import type { RuntimeProfileConfig } from "./runtime-config.ts";

/**
 * Global provider credentials, encrypted at rest in one JSON file beside the per-repo secrets.
 *
 * There is no database table: resolution has to be synchronous (`resolveEnvironmentAuth` and
 * `resolveRunAgent` run inside a launch) and `deepfactory run` has to see the same file without a
 * server. Access is `0600` in a `0700` folder, writes are atomic, and every value is sealed with
 * AES-256-GCM (`node:crypto`) under a key from `DEEPFACTORY_CREDENTIALS_KEY` or an auto-generated
 * `provider-credentials.key` in the same folder.
 *
 * Precedence everywhere: a usable stored credential beats the environment (`process.env`, then the
 * profile's `.env.secrets`). With nothing stored, resolution is exactly what it was before.
 */

export type CredentialStatus = "untested" | "ok" | "error";
export type CredentialSource = "stored" | "env" | "none";
export type OnboardingStatus = "pending" | "in_progress" | "done" | "skipped";
export type OnboardingStep = "add-key" | "choose-default" | "done";

/** Safe to show: no ciphertext, no plaintext — only what a UI needs. */
export interface ProviderCredentialRecord {
  provider: ProviderId;
  /** Last 4 characters of the plaintext (never the rest). */
  maskLast4: string;
  addedBy: string;
  addedAt: string;
  updatedAt: string;
  status: CredentialStatus;
  lastTestedAt: string | null;
  lastError: string | null;
  defaultModel: string | null;
  isDefault: boolean;
}

export interface ProviderDefaults {
  harness: string;
  provider: ProviderId | null;
  model: string | null;
}

export interface OnboardingState {
  status: OnboardingStatus;
  step: OnboardingStep | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export class ProviderCredentialError extends Error {
  /** `validation` messages are the user's to fix (400); `storage` ones are the server's (500). */
  readonly kind: "validation" | "storage";

  constructor(message: string, kind: "validation" | "storage" = "validation") {
    super(message);
    this.name = "ProviderCredentialError";
    this.kind = kind;
  }
}

export interface ProviderCredentialStoreOptions {
  filePath: string;
  /** Default: `provider-credentials.key` in the same folder as `filePath`. */
  keyFilePath?: string;
  /** Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** The profile's secrets dotenv file, when the secrets provider is `env`. */
  dotenvPath?: string;
  now?: () => Date;
}

interface StoredRecord {
  provider: string;
  ciphertext: string;
  maskLast4: string;
  addedBy: string;
  addedAt: string;
  updatedAt: string;
  status: CredentialStatus;
  lastTestedAt: string | null;
  lastError: string | null;
  defaultModel: string | null;
  /** Mirrored from `defaults`; `isDefault` is always derived when a record is read. */
  isDefault?: boolean;
}

interface StoreDocument {
  version: 1;
  everConfigured: boolean;
  providers: Record<string, StoredRecord>;
  /** Per-provider default models for providers with no stored key (a preference without a key). */
  defaultModels?: Record<string, string>;
  defaults: ProviderDefaults | null;
  onboarding: OnboardingState;
}

interface Keyring {
  keys: Map<string, Buffer>;
  activeKid?: string;
  source: "env" | "file";
}

const DOCUMENT_VERSION = 1;
const ENVELOPE_VERSION = "v1";
const AAD_PREFIX = "deepfactory:provider-credential:";
const MIN_SECRET_LENGTH = 8;
const MAX_SECRET_LENGTH = 4096;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CREDENTIALS_ENV = "DEEPFACTORY_CREDENTIALS_KEY";
const MALFORMED_ENV_KEY_MESSAGE =
  "DEEPFACTORY_CREDENTIALS_KEY must be comma-separated <kid>:<base64 of 32 bytes>.";

function defaultOnboarding(): OnboardingState {
  return { status: "pending", step: null, updatedAt: null, updatedBy: null };
}

function emptyDocument(): StoreDocument {
  return {
    version: DOCUMENT_VERSION,
    everConfigured: false,
    providers: {},
    defaults: null,
    onboarding: defaultOnboarding(),
  };
}

type FileSignature = string;
const SIGNATURE_MISSING = "missing";
const SIGNATURE_UNREADABLE = "unreadable";

function fileSignature(path: string): FileSignature {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}:${stat.ino}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return SIGNATURE_MISSING;
    return SIGNATURE_UNREADABLE;
  }
}

function resolveMaybeRelative(baseDir: string, p: string): string {
  return isAbsolute(p) ? p : resolve(baseDir, p);
}

/** Same rules as `EnvSecretProvider` / `parseDotenvFile` in `@deepagentsdk/factory-adapter-secrets-env`. */
function readDotenvSecrets(path: string): Record<string, string> {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

function keyIdFor(key: Buffer): string {
  return `k${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

function aadFor(provider: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}${provider}`, "utf8");
}

/** `v1.<kid>.<iv>.<tag>.<ciphertext>`, base64url parts. A fresh IV every time. */
function encryptValue(provider: string, kid: string, key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadFor(provider));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    ENVELOPE_VERSION,
    kid,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

type DecryptOutcome =
  | { ok: true; value: string }
  | { ok: false; message: string };

function envelopeKid(envelope: string): string | undefined {
  const parts = envelope.split(".");
  return parts.length === 5 && parts[0] === ENVELOPE_VERSION ? parts[1] : undefined;
}

function decryptEnvelope(provider: string, envelope: string, keys: Map<string, Buffer>): DecryptOutcome {
  const parts = envelope.split(".");
  if (parts.length !== 5 || parts[0] !== ENVELOPE_VERSION) {
    return { ok: false, message: "Stored credential could not be decrypted (authentication failed)." };
  }
  const [, kid, ivPart, tagPart, ctPart] = parts as [string, string, string, string, string];
  const key = keys.get(kid);
  if (!key) {
    return {
      ok: false,
      message: `Stored credential could not be decrypted (key ${kid} is not available).`,
    };
  }
  try {
    const iv = Buffer.from(ivPart, "base64url");
    const tag = Buffer.from(tagPart, "base64url");
    const ciphertext = Buffer.from(ctPart, "base64url");
    if (iv.length !== 12 || tag.length !== 16) {
      return { ok: false, message: "Stored credential could not be decrypted (authentication failed)." };
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aadFor(provider));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { ok: true, value: plaintext.toString("utf8") };
  } catch {
    return { ok: false, message: "Stored credential could not be decrypted (authentication failed)." };
  }
}

// ---------------------------------------------------------------------------
// Keyring
// ---------------------------------------------------------------------------

function parseEnvKeyring(raw: string): Keyring {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new ProviderCredentialError(MALFORMED_ENV_KEY_MESSAGE);
  const keys = new Map<string, Buffer>();
  let activeKid: string | undefined;
  for (const entry of entries) {
    const colon = entry.indexOf(":");
    if (colon <= 0) throw new ProviderCredentialError(MALFORMED_ENV_KEY_MESSAGE);
    const kid = entry.slice(0, colon).trim();
    const encoded = entry.slice(colon + 1).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new ProviderCredentialError(MALFORMED_ENV_KEY_MESSAGE);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new ProviderCredentialError(MALFORMED_ENV_KEY_MESSAGE);
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32) throw new ProviderCredentialError(MALFORMED_ENV_KEY_MESSAGE);
    keys.set(kid, key);
    if (!activeKid) activeKid = kid;
  }
  return { keys, activeKid, source: "env" };
}

interface KeyFileState {
  signature: FileSignature;
  keys: Map<string, Buffer>;
  activeKid?: string;
  /** Set when the file exists but could not be read or parsed. */
  problem?: string;
}

function decodeKeyFile(text: string): KeyFileState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as { active?: unknown; keys?: unknown };
  const keys = new Map<string, Buffer>();
  if (record.keys && typeof record.keys === "object" && !Array.isArray(record.keys)) {
    for (const [kid, encoded] of Object.entries(record.keys as Record<string, unknown>)) {
      if (typeof encoded !== "string") continue;
      const key = Buffer.from(encoded, "base64");
      if (key.length === 32) keys.set(kid, key);
    }
  }
  const activeKid =
    typeof record.active === "string" && keys.has(record.active) ? record.active : undefined;
  return { signature: "", keys, activeKid };
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export class ProviderCredentialStore {
  readonly filePath: string;
  readonly keyFilePath: string;
  private readonly env: Record<string, string | undefined>;
  private readonly dotenvPath?: string;
  private readonly now: () => Date;
  private readonly envKeyring: Keyring | undefined;

  private document?: StoreDocument;
  private loaded = false;
  private fileSig: FileSignature = "";
  /** Set when the file could not be read at all; a write moves it aside first. */
  private setAsideOnWrite = false;
  /** Message shown for a file that could not be read (if any). */
  private fileProblem: string | undefined;

  private keyFileSig: FileSignature | undefined;
  private keyFileState: KeyFileState | undefined;
  private dotenvSig: FileSignature | undefined;
  private dotenvValues: Record<string, string> = {};

  constructor(options: ProviderCredentialStoreOptions) {
    this.filePath = options.filePath;
    this.keyFilePath = options.keyFilePath ?? join(dirname(options.filePath), "provider-credentials.key");
    this.env = options.env ?? process.env;
    this.dotenvPath = options.dotenvPath;
    this.now = options.now ?? (() => new Date());
    // A malformed DEEPFACTORY_CREDENTIALS_KEY fails fast; the message never carries key material.
    const rawKey = this.env[CREDENTIALS_ENV];
    this.envKeyring =
      typeof rawKey === "string" && rawKey.trim().length > 0 ? parseEnvKeyring(rawKey) : undefined;
  }

  /** Why the credential file could not be read, when it could not be. */
  get fileWarning(): string | undefined {
    this.reloadIfChanged();
    return this.fileProblem;
  }

  get everConfigured(): boolean {
    this.reloadIfChanged();
    return this.document!.everConfigured === true;
  }

  /** Re-reads the file when (mtimeNs, size, inode) changed; own writes update the cache directly. */
  reloadIfChanged(): void {
    const sig = fileSignature(this.filePath);
    if (this.loaded && sig === this.fileSig) return;
    this.loaded = true;
    this.fileSig = sig;
    this.fileProblem = undefined;
    this.setAsideOnWrite = false;

    if (sig === SIGNATURE_MISSING) {
      this.document = emptyDocument();
      return;
    }
    if (sig === SIGNATURE_UNREADABLE) {
      this.document = emptyDocument();
      this.fileProblem = "provider-credentials.json could not be read and was set aside.";
      this.setAsideOnWrite = true;
      return;
    }
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf8");
    } catch {
      this.document = emptyDocument();
      this.fileProblem = "provider-credentials.json could not be read and was set aside.";
      this.setAsideOnWrite = true;
      return;
    }
    const parsed = this.parseDocument(text);
    if (!parsed) {
      this.document = emptyDocument();
      this.fileProblem = "provider-credentials.json could not be read and was set aside.";
      this.setAsideOnWrite = true;
      return;
    }
    this.document = parsed;
  }

  private parseDocument(text: string): StoreDocument | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    if (record.version !== DOCUMENT_VERSION) return undefined;

    const document = emptyDocument();
    document.everConfigured = record.everConfigured === true;

    if (record.providers && typeof record.providers === "object" && !Array.isArray(record.providers)) {
      for (const [key, value] of Object.entries(record.providers as Record<string, unknown>)) {
        const stored = this.parseStoredRecord(key, value);
        if (stored) document.providers[key] = stored;
      }
    }
    if (record.defaultModels && typeof record.defaultModels === "object" && !Array.isArray(record.defaultModels)) {
      for (const [key, value] of Object.entries(record.defaultModels as Record<string, unknown>)) {
        if (typeof value === "string" && value) {
          document.defaultModels = { ...(document.defaultModels ?? {}), [key]: value };
        }
      }
    }
    if (record.defaults && typeof record.defaults === "object" && !Array.isArray(record.defaults)) {
      const defaults = record.defaults as Record<string, unknown>;
      if (typeof defaults.harness === "string" && defaults.harness) {
        document.defaults = {
          harness: defaults.harness,
          provider:
            typeof defaults.provider === "string" && isProviderId(defaults.provider)
              ? defaults.provider
              : null,
          model: typeof defaults.model === "string" && defaults.model ? defaults.model : null,
        };
      }
    }
    if (record.onboarding && typeof record.onboarding === "object" && !Array.isArray(record.onboarding)) {
      const onboarding = record.onboarding as Record<string, unknown>;
      const status = onboarding.status;
      if (status === "pending" || status === "in_progress" || status === "done" || status === "skipped") {
        const step =
          onboarding.step === "add-key" || onboarding.step === "choose-default" || onboarding.step === "done"
            ? onboarding.step
            : null;
        document.onboarding = {
          status,
          step,
          updatedAt: typeof onboarding.updatedAt === "string" ? onboarding.updatedAt : null,
          updatedBy: typeof onboarding.updatedBy === "string" ? onboarding.updatedBy : null,
        };
      }
    }
    return document;
  }

  private parseStoredRecord(
    key: string,
    value: unknown,
  ): StoredRecord | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const raw = value as Record<string, unknown>;
    if (typeof raw.ciphertext !== "string" || !raw.ciphertext) return undefined;
    const status: CredentialStatus =
      raw.status === "ok" || raw.status === "error" ? raw.status : "untested";
    return {
      provider: key,
      ciphertext: raw.ciphertext,
      maskLast4: typeof raw.maskLast4 === "string" ? raw.maskLast4 : "",
      addedBy: typeof raw.addedBy === "string" ? raw.addedBy : "local",
      addedAt: typeof raw.addedAt === "string" ? raw.addedAt : "",
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      status,
      lastTestedAt: typeof raw.lastTestedAt === "string" ? raw.lastTestedAt : null,
      lastError: typeof raw.lastError === "string" ? raw.lastError : null,
      defaultModel: typeof raw.defaultModel === "string" && raw.defaultModel ? raw.defaultModel : null,
      ...(typeof raw.isDefault === "boolean" ? { isDefault: raw.isDefault } : {}),
    };
  }

  // -- key handling -------------------------------------------------------

  private readKeyFileState(): KeyFileState {
    const sig = fileSignature(this.keyFilePath);
    if (this.keyFileSig === sig && this.keyFileState) return this.keyFileState;
    this.keyFileSig = sig;
    if (sig === SIGNATURE_MISSING) {
      this.keyFileState = { signature: sig, keys: new Map() };
      return this.keyFileState;
    }
    if (sig === SIGNATURE_UNREADABLE) {
      this.keyFileState = { signature: sig, keys: new Map(), problem: "unreadable" };
      return this.keyFileState;
    }
    let text: string;
    try {
      text = readFileSync(this.keyFilePath, "utf8");
    } catch {
      this.keyFileState = { signature: sig, keys: new Map(), problem: "unreadable" };
      return this.keyFileState;
    }
    const decoded = decodeKeyFile(text);
    if (!decoded) {
      this.keyFileState = { signature: sig, keys: new Map(), problem: "invalid" };
      return this.keyFileState;
    }
    this.keyFileState = { ...decoded, signature: sig };
    return this.keyFileState;
  }

  /** The keys that can decrypt stored records right now, or undefined when there are none. */
  private keyring(): Keyring | undefined {
    if (this.envKeyring) return this.envKeyring;
    const state = this.readKeyFileState();
    if (state.keys.size === 0) return undefined;
    return { keys: state.keys, activeKid: state.activeKid, source: "file" };
  }

  private keyringKeys(): Map<string, Buffer> {
    return this.keyring()?.keys ?? new Map();
  }

  /**
   * The active key for a write, creating a key (in the key file) when there is none yet. Throws
   * ProviderCredentialError without key material when the key file cannot be written.
   */
  private ensureWritingKey(): { keys: Map<string, Buffer>; activeKid: string } {
    if (this.envKeyring) {
      return { keys: this.envKeyring.keys, activeKid: this.envKeyring.activeKid! };
    }
    const state = this.readKeyFileState();
    if (state.problem) {
      throw new ProviderCredentialError(
        `The credential key file ${this.keyFilePath} could not be read or created.`,
        "storage",
      );
    }
    if (state.activeKid && state.keys.has(state.activeKid)) {
      return { keys: state.keys, activeKid: state.activeKid };
    }
    const key = randomBytes(32);
    const kid = keyIdFor(key);
    const keys = new Map(state.keys);
    keys.set(kid, key);
    this.writeKeyFile(kid, keys);
    return { keys, activeKid: kid };
  }

  private writeKeyFile(activeKid: string, keys: Map<string, Buffer>): void {
    const payload = {
      active: activeKid,
      keys: Object.fromEntries([...keys.entries()].map(([kid, key]) => [kid, key.toString("base64")])),
    };
    try {
      mkdirSync(dirname(this.keyFilePath), { recursive: true, mode: 0o700 });
      const draft = `${this.keyFilePath}.${randomUUID()}`;
      writeFileSync(draft, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(draft, this.keyFilePath);
    } catch {
      throw new ProviderCredentialError(
        `The credential key file ${this.keyFilePath} could not be read or created.`,
        "storage",
      );
    }
    this.keyFileSig = undefined;
    this.keyFileState = { signature: fileSignature(this.keyFilePath), keys, activeKid };
    this.keyFileSig = this.keyFileState.signature;
  }

  /** Never throws on a bad key: undefined when no key is available. */
  activeKid(): string | undefined {
    try {
      return this.keyring()?.activeKid;
    } catch {
      return undefined;
    }
  }

  // -- persistence --------------------------------------------------------

  private persist(): void {
    if (!this.document) this.document = emptyDocument();
    if (this.setAsideOnWrite) {
      try {
        renameSync(this.filePath, `${this.filePath}.corrupt-${this.now().getTime()}`);
      } catch {
        // Nothing to move aside.
      }
      this.setAsideOnWrite = false;
      this.fileProblem = undefined;
    }
    const payload: StoreDocument = {
      version: DOCUMENT_VERSION,
      everConfigured: this.document.everConfigured === true,
      providers: this.document.providers,
      ...(this.document.defaultModels && Object.keys(this.document.defaultModels).length > 0
        ? { defaultModels: this.document.defaultModels }
        : {}),
      defaults: this.document.defaults,
      onboarding: this.document.onboarding,
    };
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      // A reader gets the old file or the new one, never half of it.
      const draft = `${this.filePath}.${randomUUID()}`;
      writeFileSync(draft, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(draft, this.filePath);
    } catch {
      throw new ProviderCredentialError(`The credential file ${this.filePath} could not be written.`, "storage");
    }
    this.loaded = true;
    this.fileSig = fileSignature(this.filePath);
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private syncDefaultFlags(): void {
    const defaultProvider = this.document!.defaults?.provider ?? null;
    for (const record of Object.values(this.document!.providers)) {
      record.isDefault = defaultProvider !== null && record.provider === defaultProvider;
    }
  }

  // -- reading ------------------------------------------------------------

  private toPublic(provider: string, record: StoredRecord, keys: Map<string, Buffer>): ProviderCredentialRecord {
    const outcome = decryptEnvelope(provider, record.ciphertext, keys);
    const defaults = this.document!.defaults;
    return {
      provider: provider as ProviderId,
      maskLast4: record.maskLast4,
      addedBy: record.addedBy,
      addedAt: record.addedAt,
      updatedAt: record.updatedAt,
      status: outcome.ok ? record.status : "error",
      lastTestedAt: record.lastTestedAt,
      lastError: outcome.ok ? record.lastError : outcome.message,
      defaultModel: this.defaultModelOf(provider),
      isDefault: defaults?.provider === provider,
    };
  }

  /** Public metadata for every stored record, in catalogue order. Never includes ciphertext. */
  list(): ProviderCredentialRecord[] {
    this.reloadIfChanged();
    const keys = this.keyringKeys();
    const providers = this.document!.providers;
    const ordered = [
      ...PROVIDER_IDS.filter((id) => Object.hasOwn(providers, id)),
      ...Object.keys(providers).filter((id) => !isProviderId(id)),
    ];
    return ordered.map((provider) => this.toPublic(provider, providers[provider]!, keys));
  }

  get(provider: ProviderId): ProviderCredentialRecord | undefined {
    this.reloadIfChanged();
    const record = this.document!.providers[provider];
    if (!record) return undefined;
    return this.toPublic(provider, record, this.keyringKeys());
  }

  /** The decrypted value of a stored credential, or undefined when there is none or it cannot be read. */
  resolveSecret(provider: ProviderId): string | undefined {
    this.reloadIfChanged();
    const record = this.document!.providers[provider];
    if (!record) return undefined;
    const outcome = decryptEnvelope(provider, record.ciphertext, this.keyringKeys());
    return outcome.ok ? outcome.value : undefined;
  }

  private dotenvValue(name: string): string | undefined {
    if (!this.dotenvPath) return undefined;
    const sig = fileSignature(this.dotenvPath);
    if (sig !== this.dotenvSig) {
      this.dotenvSig = sig;
      this.dotenvValues = sig === SIGNATURE_MISSING ? {} : readDotenvSecrets(this.dotenvPath);
    }
    const value = this.dotenvValues[name];
    return value !== undefined && value.length > 0 ? value : undefined;
  }

  private envValue(provider: string): string | undefined {
    const name = getProvider(provider)?.envVar;
    if (!name) return undefined;
    const fromEnv = this.env[name];
    if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
    return this.dotenvValue(name);
  }

  /** Where a provider's key comes from right now: a usable stored record, then the environment. */
  sourceOf(provider: ProviderId): CredentialSource {
    if (this.resolveSecret(provider) !== undefined) return "stored";
    return this.envValue(provider) !== undefined ? "env" : "none";
  }

  /** The environment's value for this provider (`process.env`, then the profile's dotenv file). */
  envSecret(provider: ProviderId): string | undefined {
    return this.envValue(provider);
  }

  /** The env-var overlay for usable stored credentials: `{ DEEPSEEK_API_KEY: "…" }`. */
  providerEnv(): Record<string, string> {
    const overlay: Record<string, string> = {};
    for (const entry of PROVIDER_CATALOGUE) {
      const value = this.resolveSecret(entry.id);
      if (value !== undefined) overlay[entry.envVar] = value;
    }
    return overlay;
  }

  /** Any of the five model providers has a usable stored key or env value. */
  hasModelProviderCredential(): boolean {
    return MODEL_PROVIDER_IDS_LIST.some((provider) => this.sourceOf(provider) !== "none");
  }

  /** Any of the seven providers has a usable stored key or env value. */
  anyCredential(): boolean {
    return PROVIDER_IDS.some((provider) => this.sourceOf(provider) !== "none");
  }

  /** Count of providers with a credential (stored or env). */
  configuredCount(): number {
    return PROVIDER_IDS.filter((provider) => this.sourceOf(provider) !== "none").length;
  }

  defaultModelOf(provider: string): string | null {
    this.reloadIfChanged();
    const record = this.document!.providers[provider];
    if (record?.defaultModel) return record.defaultModel;
    return this.document!.defaultModels?.[provider] ?? null;
  }

  defaults(): ProviderDefaults | null {
    this.reloadIfChanged();
    const defaults = this.document!.defaults;
    return defaults ? { ...defaults } : null;
  }

  // -- writing ------------------------------------------------------------

  set(provider: ProviderId, value: string, actor: string): ProviderCredentialRecord {
    if (!isProviderId(provider)) throw new ProviderCredentialError(`Unknown provider '${provider}'.`);
    const secret = typeof value === "string" ? value.trim() : "";
    if (!secret) throw new ProviderCredentialError("The API key can't be empty.");
    if (secret.length < MIN_SECRET_LENGTH) throw new ProviderCredentialError("The API key is too short.");
    if (secret.length > MAX_SECRET_LENGTH) throw new ProviderCredentialError("The API key is too long.");
    if (CONTROL_CHARS.test(secret)) {
      throw new ProviderCredentialError("The API key contains characters that aren't allowed.");
    }

    this.reloadIfChanged();
    const { keys, activeKid } = this.ensureWritingKey();
    const key = keys.get(activeKid)!;
    const ciphertext = encryptValue(provider, activeKid, key, secret);
    const nowIso = this.nowIso();
    const existing = this.document!.providers[provider];
    const preferredModel = this.document!.defaultModels?.[provider];
    const record: StoredRecord = {
      provider,
      ciphertext,
      maskLast4: secret.length >= MIN_SECRET_LENGTH ? secret.slice(-4) : "",
      addedBy: existing?.addedBy ?? actor,
      addedAt: existing?.addedAt ?? nowIso,
      updatedAt: nowIso,
      status: "untested",
      lastTestedAt: null,
      lastError: null,
      defaultModel: existing?.defaultModel ?? preferredModel ?? null,
      isDefault: this.document!.defaults?.provider === provider,
    };
    this.document!.providers[provider] = record;
    if (preferredModel !== undefined) {
      delete this.document!.defaultModels![provider];
      if (Object.keys(this.document!.defaultModels!).length === 0) delete this.document!.defaultModels;
    }
    this.document!.everConfigured = true;
    this.persist();
    return this.toPublic(provider, record, keys);
  }

  /** Returns false when nothing was stored for the provider. */
  remove(provider: ProviderId): boolean {
    this.reloadIfChanged();
    if (!Object.hasOwn(this.document!.providers, provider)) return false;
    delete this.document!.providers[provider];
    if (this.document!.defaults?.provider === provider) {
      this.document!.defaults = null;
      this.syncDefaultFlags();
    }
    this.persist();
    return true;
  }

  setStatus(provider: ProviderId, status: CredentialStatus, error: string | null = null): void {
    this.reloadIfChanged();
    const record = this.document!.providers[provider];
    if (!record) return;
    record.status = status;
    record.lastTestedAt = this.nowIso();
    record.lastError = status === "error" ? error : null;
    this.persist();
  }

  setDefaultModel(provider: ProviderId, model: string | null): void {
    if (!isProviderId(provider)) throw new ProviderCredentialError(`Unknown provider '${provider}'.`);
    this.reloadIfChanged();
    const record = this.document!.providers[provider];
    if (record) {
      record.defaultModel = model;
      if (this.document!.defaultModels) {
        delete this.document!.defaultModels[provider];
        if (Object.keys(this.document!.defaultModels).length === 0) delete this.document!.defaultModels;
      }
    } else if (model === null) {
      if (this.document!.defaultModels) {
        delete this.document!.defaultModels[provider];
        if (Object.keys(this.document!.defaultModels).length === 0) delete this.document!.defaultModels;
      }
    } else {
      this.document!.defaultModels = { ...(this.document!.defaultModels ?? {}), [provider]: model };
    }
    if (this.document!.defaults?.provider === provider) {
      if (model === null) {
        this.document!.defaults = null;
        this.syncDefaultFlags();
      } else {
        this.document!.defaults = { ...this.document!.defaults, model };
      }
    }
    this.persist();
  }

  setDefaults(defaults: ProviderDefaults | null): void {
    this.reloadIfChanged();
    if (defaults === null) {
      this.document!.defaults = null;
    } else {
      // A practice-agent default has no provider; a model provider is always one from the catalogue.
      if (defaults.provider !== null && !isProviderId(defaults.provider)) {
        throw new ProviderCredentialError(`Unknown provider '${defaults.provider}'.`);
      }
      this.document!.defaults = {
        harness: defaults.harness,
        provider: defaults.provider,
        model: defaults.model,
      };
    }
    this.syncDefaultFlags();
    this.persist();
  }

  /** Re-encrypts every decryptable record that is not under the active key. */
  rotate(): { rotated: number; activeKid: string } {
    this.reloadIfChanged();
    const { keys, activeKid } = this.ensureWritingKey();
    const key = keys.get(activeKid)!;
    let rotated = 0;
    for (const [provider, record] of Object.entries(this.document!.providers)) {
      if (envelopeKid(record.ciphertext) === activeKid) continue;
      const outcome = decryptEnvelope(provider, record.ciphertext, keys);
      if (!outcome.ok) continue;
      record.ciphertext = encryptValue(provider, activeKid, key, outcome.value);
      rotated++;
    }
    if (rotated > 0) this.persist();
    return { rotated, activeKid };
  }

  // -- onboarding ---------------------------------------------------------

  onboarding(): OnboardingState {
    this.reloadIfChanged();
    return { ...this.document!.onboarding };
  }

  setOnboarding(
    patch: { status: OnboardingStatus; step?: OnboardingStep | null },
    actor: string,
  ): OnboardingState {
    this.reloadIfChanged();
    const { status } = patch;
    const step: OnboardingStep | null =
      status === "in_progress"
        ? (patch.step ?? (this.document!.onboarding.status === "in_progress" ? this.document!.onboarding.step : "add-key"))
        : status === "done"
          ? "done"
          : null;
    this.document!.onboarding = { status, step, updatedAt: this.nowIso(), updatedBy: actor };
    this.persist();
    return { ...this.document!.onboarding };
  }
}

// ---------------------------------------------------------------------------
// Resolution: stored credentials win over the environment
// ---------------------------------------------------------------------------

let activeStore: ProviderCredentialStore | undefined;

/** Makes `store` the store that harness launches, the resolver and `providerAuthEnv` read. */
export function setActiveProviderCredentialStore(store: ProviderCredentialStore | undefined): void {
  activeStore = store;
}

export function getActiveProviderCredentialStore(): ProviderCredentialStore | undefined {
  return activeStore;
}

/**
 * `env` with every usable stored credential laid over it (stored wins). Without a store, or with
 * nothing stored, returns `env` itself — the environment-only path is untouched.
 */
export function providerAuthEnv(
  env: Record<string, string | undefined> = process.env,
  store: ProviderCredentialStore | undefined = activeStore,
): Record<string, string | undefined> {
  if (!store) return env;
  const stored = store.providerEnv();
  if (Object.keys(stored).length === 0) return env;
  return { ...env, ...stored };
}

/**
 * A `SecretProvider` that answers catalogue provider keys (`DEEPSEEK_API_KEY`, …) from stored
 * credentials first, passing only the remaining names to `inner` — so a missing name still gets the
 * inner provider's own error, naming only that name.
 */
export function withProviderCredentials(
  inner: SecretProvider,
  store: ProviderCredentialStore,
): SecretProvider {
  return {
    id: inner.id,
    async resolve(names: string[], scope: SecretScope): Promise<Record<string, string>> {
      if (names.length === 0) return {};
      const stored = store.providerEnv();
      const fromStore: Record<string, string> = {};
      const rest: string[] = [];
      for (const name of names) {
        const value = Object.hasOwn(stored, name) ? stored[name] : undefined;
        if (value !== undefined) fromStore[name] = value;
        else rest.push(name);
      }
      if (rest.length === 0) return fromStore;
      const fromInner = await inner.resolve(rest, scope);
      return { ...fromInner, ...fromStore };
    },
  };
}

/** Any of the five model providers has a key (stored or env), from `store` or the active store. */
export function hasModelProviderCredential(
  store: ProviderCredentialStore | undefined = activeStore,
): boolean {
  return store ? store.hasModelProviderCredential() : false;
}

/** Whether a credential store is active (it decides the zero-credential mock fallback). */
export function hasActiveProviderCredentialStore(): boolean {
  return activeStore !== undefined;
}

/**
 * Builds the store for a runtime profile. `providers.credentialsFile` defaults to
 * `<factoryDir>/.factory/provider-credentials.json`; the profile's `.env.secrets` is read for the
 * env fallback when the secrets provider is `env`.
 */
export function createProviderCredentialStore(
  profile: RuntimeProfileConfig,
  factoryDir: string,
  env: Record<string, string | undefined>,
): ProviderCredentialStore {
  const filePath = resolveMaybeRelative(
    factoryDir,
    profile.providers?.credentialsFile ?? join(".factory", "provider-credentials.json"),
  );
  const dotenvPath =
    profile.secrets?.provider === "env"
      ? resolveMaybeRelative(factoryDir, profile.secrets.dotenvPath ?? ".env.secrets")
      : undefined;
  return new ProviderCredentialStore({
    filePath,
    env,
    ...(dotenvPath ? { dotenvPath } : {}),
  });
}
