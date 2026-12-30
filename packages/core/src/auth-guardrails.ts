import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NormalizedEvent, UsageMetrics } from "@deepagentsdk/factory-protocol";

// ---------------------------------------------------------------------------
// 1. Control Plane Authentication & RBAC
// ---------------------------------------------------------------------------

export type AuthRole = "admin" | "operator" | "viewer";

export interface ControlPlaneApiKeyEntry {
  key: string;
  user: string;
  role: AuthRole;
}

export interface ControlPlaneAuthConfig {
  enabled?: boolean;
  apiKeys?: ControlPlaneApiKeyEntry[];
  /** Shared HMAC secret for signing sf_session cookies. */
  sessionSecret?: string;
  /** Session cookie lifetime in seconds (default 7 days). */
  sessionTtlSec?: number;
  /** Override Secure flag on sf_session cookie (defaults to auto-detect HTTPS). */
  secureCookie?: boolean;
}

export interface ResolvedControlPlaneAuthConfig {
  readonly __resolved: true;
  enabled: boolean;
  apiKeys: ControlPlaneApiKeyEntry[];
  sessionSecret: string;
  sessionTtlSec: number;
  secureCookie?: boolean;
}

export interface AuthenticatedPrincipal {
  user: string;
  role: AuthRole;
  method: "bearer" | "api-key" | "query-token" | "session-cookie";
}

export type AuthCheckResult =
  | { ok: true; authEnabled: false; principal: null }
  | { ok: true; authEnabled: true; principal: AuthenticatedPrincipal }
  | { ok: false; status: 401 | 403; error: string };

export const SESSION_COOKIE_NAME = "sf_session";
const SESSION_TOKEN_PREFIX = "sf_sess_";
const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isValidRole(value: string): value is AuthRole {
  return value === "admin" || value === "operator" || value === "viewer";
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = sha256Buffer(a);
  const hashB = sha256Buffer(b);
  return timingSafeEqual(hashA, hashB);
}

function toBase64Url(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function signSessionPayload(encodedPayload: string, secret: string): string {
  return toBase64Url(createHmac("sha256", secret).update(encodedPayload).digest());
}

/**
 * Parses comma-separated `DEEPFACTORY_API_KEYS` entries.
 * Supports either bare `<key>` (defaults to user `admin`, role `admin`)
 * or `<user>:<role>:<key>` where role is `admin` | `operator` | `viewer`.
 */
export function parseApiKeysEnv(raw: string | undefined): ControlPlaneApiKeyEntry[] {
  if (!raw || !raw.trim()) return [];
  const entries: ControlPlaneApiKeyEntry[] = [];
  let bareCount = 0;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const firstColon = trimmed.indexOf(":");
    const secondColon = firstColon >= 0 ? trimmed.indexOf(":", firstColon + 1) : -1;
    if (firstColon > 0 && secondColon > firstColon + 1) {
      const user = trimmed.slice(0, firstColon).trim();
      const maybeRole = trimmed.slice(firstColon + 1, secondColon).trim();
      const key = trimmed.slice(secondColon + 1).trim();
      if (user && isValidRole(maybeRole) && key) {
        entries.push({ user, role: maybeRole, key });
        continue;
      }
    }

    bareCount += 1;
    entries.push({
      user: bareCount === 1 ? "admin" : `api-user-${bareCount}`,
      role: "admin",
      key: trimmed,
    });
  }

  return entries;
}

function isResolvedConfig(
  config: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig | undefined,
): config is ResolvedControlPlaneAuthConfig {
  return Boolean(config && "__resolved" in config && config.__resolved === true);
}

/** Whether the owner turned sign-in on or off, or left it to DeepFactory. */
export function readAuthChoice(
  config: ControlPlaneAuthConfig | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean | undefined {
  // `runtime.yaml` can fill this in from a variable, which leaves text when it isn't "true" or "false".
  const value = String(config?.enabled ?? env.DEEPFACTORY_AUTH_ENABLED ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  return undefined;
}

/**
 * Resolves effective Control Plane auth settings from `runtime.yaml` and environment variables.
 * Without keys or a choice, sign-in is off here. `setUpSignIn` decides that case when the server starts.
 */
export function resolveControlPlaneAuthConfig(
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedControlPlaneAuthConfig {
  if (isResolvedConfig(config)) return config;

  const normalizedConfigKeys: ControlPlaneApiKeyEntry[] = [];
  for (const entry of config?.apiKeys ?? []) {
    const key = typeof entry?.key === "string" ? entry.key.trim() : "";
    if (!key) continue;
    const user = typeof entry.user === "string" && entry.user.trim() ? entry.user.trim() : "api-user";
    const role: AuthRole = isValidRole(entry.role) ? entry.role : "operator";
    normalizedConfigKeys.push({ key, user, role });
  }

  const envKeys = parseApiKeysEnv(env.DEEPFACTORY_API_KEYS);
  const mergedKeys: ControlPlaneApiKeyEntry[] = [...normalizedConfigKeys];
  for (const envEntry of envKeys) {
    if (!mergedKeys.some((existing) => constantTimeEquals(existing.key, envEntry.key))) {
      mergedKeys.push(envEntry);
    }
  }

  const enabled = readAuthChoice(config, env) ?? mergedKeys.length > 0;

  const explicitSecret = config?.sessionSecret?.trim() || env.DEEPFACTORY_SESSION_SECRET?.trim();
  const sessionSecret =
    explicitSecret ||
    (mergedKeys.length > 0
      ? createHash("sha256")
          .update(`sf_session_secret:${mergedKeys.map((k) => k.key).sort().join("\n")}`)
          .digest("hex")
      : randomBytes(32).toString("hex"));

  const sessionTtlSec =
    typeof config?.sessionTtlSec === "number" &&
    Number.isFinite(config.sessionTtlSec) &&
    config.sessionTtlSec > 0
      ? Math.floor(config.sessionTtlSec)
      : DEFAULT_SESSION_TTL_SEC;

  return {
    __resolved: true,
    enabled,
    apiKeys: mergedKeys,
    sessionSecret,
    sessionTtlSec,
    ...(config?.secureCookie !== undefined ? { secureCookie: config.secureCookie } : {}),
  };
}

export function verifyApiKey(
  candidateKey: string,
  config: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
): ControlPlaneApiKeyEntry | null {
  const resolved = resolveControlPlaneAuthConfig(config);
  const trimmed = candidateKey.trim();
  if (!trimmed || resolved.apiKeys.length === 0) return null;

  let matched: ControlPlaneApiKeyEntry | null = null;
  for (const entry of resolved.apiKeys) {
    if (constantTimeEquals(trimmed, entry.key)) {
      matched = entry;
    }
  }
  return matched;
}

export interface SessionCookiePayload {
  user: string;
  role: AuthRole;
  exp: number;
}

export function createSessionCookieValue(
  principal: { user: string; role: AuthRole },
  secret: string,
  ttlSec = DEFAULT_SESSION_TTL_SEC,
): string {
  const payload: SessionCookiePayload = {
    user: principal.user,
    role: principal.role,
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  };
  const encoded = toBase64Url(JSON.stringify(payload));
  const sig = signSessionPayload(encoded, secret);
  return `${SESSION_TOKEN_PREFIX}${encoded}.${sig}`;
}

export function verifySessionCookieValue(
  cookieValue: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): SessionCookiePayload | null {
  if (!cookieValue.startsWith(SESSION_TOKEN_PREFIX)) return null;
  const body = cookieValue.slice(SESSION_TOKEN_PREFIX.length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0) return null;

  const encoded = body.slice(0, dotIdx);
  const providedSig = body.slice(dotIdx + 1);
  const expectedSig = signSessionPayload(encoded, secret);

  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(encoded).toString("utf8")) as Partial<SessionCookiePayload>;
    if (typeof parsed.user !== "string" || !parsed.user.trim()) return null;
    if (typeof parsed.role !== "string" || !isValidRole(parsed.role)) return null;
    if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp)) return null;
    if (parsed.exp < nowSec) return null;
    return { user: parsed.user, role: parsed.role, exp: parsed.exp };
  } catch {
    return null;
  }
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const segment of header.split(";")) {
    const idx = segment.indexOf("=");
    if (idx <= 0) continue;
    const name = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    if (name) {
      try {
        out[name] = decodeURIComponent(val);
      } catch {
        out[name] = val;
      }
    }
  }
  return out;
}

export function buildSetSessionCookieHeader(
  value: string,
  options?: { maxAgeSec?: number; secure?: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options?.maxAgeSec ?? DEFAULT_SESSION_TTL_SEC}`,
  ];
  if (options?.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(options?: { secure?: boolean }): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (options?.secure) parts.push("Secure");
  return parts.join("; ");
}

function isSseStreamRequest(req: Request, url: URL): boolean {
  if (req.method.toUpperCase() !== "GET") return false;
  if (url.pathname.endsWith("/stream")) return true;
  const accept = req.headers.get("accept") ?? "";
  return accept.includes("text/event-stream");
}

/**
 * Extracts and validates caller credentials without enforcing HTTP method RBAC.
 * Used by `GET /api/auth/me` and internally by `authenticateRequest`.
 */
export function authenticateCredentials(
  req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
): AuthenticatedPrincipal | null {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) return null;

  // 1. Authorization: Bearer <key>
  const authHeader = req.headers.get("authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    const matched = verifyApiKey(token, resolved);
    if (matched) {
      return { user: matched.user, role: matched.role, method: "bearer" };
    }
  }

  // 2. X-API-Key: <key>
  const apiKeyHeader = req.headers.get("x-api-key");
  if (apiKeyHeader) {
    const matched = verifyApiKey(apiKeyHeader, resolved);
    if (matched) {
      return { user: matched.user, role: matched.role, method: "api-key" };
    }
  }

  // 3. ?token=<key> for SSE EventSource endpoints
  const url = new URL(req.url);
  if (isSseStreamRequest(req, url)) {
    const queryToken = url.searchParams.get("token");
    if (queryToken) {
      const matched = verifyApiKey(queryToken, resolved);
      if (matched) {
        return { user: matched.user, role: matched.role, method: "query-token" };
      }
    }
  }

  // 4. Signed session cookie (sf_session)
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const sessionCookie = cookies[SESSION_COOKIE_NAME];
  if (sessionCookie) {
    const verified = verifySessionCookieValue(sessionCookie, resolved.sessionSecret);
    if (verified) {
      return { user: verified.user, role: verified.role, method: "session-cookie" };
    }
  }

  return null;
}

/**
 * Authenticates an incoming Control Plane API request and enforces RBAC
 * (`viewer` read-only vs `operator` / `admin` mutations).
 */
export function authenticateRequest(
  req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
): AuthCheckResult {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) {
    return { ok: true, authEnabled: false, principal: null };
  }

  const principal = authenticateCredentials(req, resolved);
  if (!principal) {
    return {
      ok: false,
      status: 401,
      error: "Authentication required. Provide Authorization: Bearer <key>, X-API-Key, or sign in.",
    };
  }

  if (MUTATING_METHODS.has(req.method.toUpperCase()) && principal.role === "viewer") {
    return {
      ok: false,
      status: 403,
      error: `Forbidden: role '${principal.role}' has read-only access and cannot perform ${req.method.toUpperCase()} requests.`,
    };
  }

  return { ok: true, authEnabled: true, principal };
}

/**
 * Enforces the `admin` role for server-level administrative operations (such as managing
 * per-repository secrets or writing server factory files) whenever Control Plane auth is on.
 */
export function requireAdminRole(
  authEnabled: boolean,
  principal: AuthenticatedPrincipal | null,
): { ok: true } | { ok: false; status: 403; error: string } {
  if (!authEnabled) return { ok: true };
  if (principal?.role === "admin") return { ok: true };
  const role = principal?.role ?? "unauthenticated";
  return {
    ok: false,
    status: 403,
    error: `Forbidden: role '${role}' does not have admin access.`,
  };
}

// ---------------------------------------------------------------------------
// 2. Secret Redaction
// ---------------------------------------------------------------------------

export const REDACTED_PLACEHOLDER = "[REDACTED]";
const MIN_SECRET_LENGTH = 6;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Session files hold output as JSON, sometimes JSON inside JSON, so each code also has an escaped form.
// The limit on backslashes covers five levels, and keeps a long run of them from being slow.
const BACKSLASHES = String.raw`\\{1,16}`;
const HEX = "[0-9a-fA-F]";
const ESCAPED_ESC = String.raw`${BACKSLASHES}(?:u001[bB]|x1[bB]|033|e(?=\[))`;
const ESC = String.raw`(?:\x1b|${ESCAPED_ESC})`;
const COLOUR_OR_CURSOR = String.raw`(?:${ESC}\[|\x9b)[0-?]*[ -/]*[@-~]`;
const CHARACTER_SET = String.raw`${ESC}[ -/]+[0-~]`;
/** Window titles, links and device strings, whose text a terminal doesn't print. */
const TITLE_START = String.raw`(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x80-\x9f\n]*`;
const TITLE_END = String.raw`(?:\x07|\x1b\\|\x9c)`;
const ESCAPED_TITLE_START = String.raw`${ESCAPED_ESC}[\]PX^_][^\\\x07\x1b\x80-\x9f\n]*`;
const ESCAPED_TITLE_END = String.raw`(?:${BACKSLASHES}u0007|${ESCAPED_ESC}${BACKSLASHES}(?!u${HEX}{4}))`;
/** Control and zero-width characters, except tabs and line breaks, which separate text. */
const INVISIBLE_CHARACTER = String.raw`(?![\t\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]`;
const INVISIBLE = new RegExp(INVISIBLE_CHARACTER, "gu");
const CONTROL = String.raw`${INVISIBLE_CHARACTER}|${ESCAPED_ESC}|${BACKSLASHES}u(?!000[9aA])(?:00[01]${HEX}|007[fF]|00[89]${HEX}|00[aA][dD]|200[b-fB-F]|202[a-eA-E]|206${HEX}|[fF][eE]0${HEX}|[fF][eE][fF]{2})`;

/**
 * What to take out of text to see what a reader sees. Readers differ on broken or unusual codes, such as
 * a lone escape character before a letter, so a secret counts if any of these reveals it.
 */
const HIDDEN_CODES = [
  // A terminal: a title that never ends hides its line, and an escape takes the next character with it.
  [
    `${TITLE_START}${TITLE_END}?`,
    `${ESCAPED_TITLE_START}${ESCAPED_TITLE_END}?`,
    COLOUR_OR_CURSOR,
    CHARACTER_SET,
    `${ESC}[0-~]`,
    CONTROL,
  ],
  // Something that removes only complete codes, and the bare control characters.
  [
    `${TITLE_START}${TITLE_END}`,
    `${ESCAPED_TITLE_START}${ESCAPED_TITLE_END}`,
    COLOUR_OR_CURSOR,
    CHARACTER_SET,
    CONTROL,
  ],
  // A web page, which only leaves out the characters themselves.
  [CONTROL, `${BACKSLASHES}[bfr]`],
].map((codes) => new RegExp(codes.join("|"), "gu"));

const COLOUR = /\x1b\[[\d;:]*m/g;

interface TextRange {
  start: number;
  end: number;
}

/** Finds matches in the text that's left without the hidden codes, as ranges of the original text. */
function findBetweenCodes(text: string, codes: RegExp, pattern: RegExp): TextRange[] {
  const parts: string[] = [];
  /** Where each part starts, in the text that's left and in the original. */
  const starts: { visible: number; original: number }[] = [];
  let visible = 0;
  let original = 0;
  const keepUntil = (end: number) => {
    if (end === original) return;
    parts.push(text.slice(original, end));
    starts.push({ visible, original });
    visible += end - original;
  };
  for (const { index, 0: code } of text.matchAll(codes)) {
    keepUntil(index);
    original = index + code.length;
  }
  if (original === 0) return [];
  keepUntil(text.length);

  let part = 0;
  const toOriginal = (position: number) => {
    while (part + 1 < starts.length && starts[part + 1]!.visible <= position) part += 1;
    return starts[part]!.original + position - starts[part]!.visible;
  };
  return Array.from(parts.join("").matchAll(pattern), ({ index, 0: match }) => ({
    start: toOriginal(index),
    end: toOriginal(index + match.length - 1) + 1,
  }));
}

function collectSecretPatterns(secrets: Record<string, string>): string[] {
  const unique = new Set<string>();
  for (const raw of Object.values(secrets)) {
    if (typeof raw !== "string") continue;
    if (raw.length < MIN_SECRET_LENGTH || raw.trim().length < MIN_SECRET_LENGTH) continue;

    unique.add(raw);
    const visible = raw.replace(INVISIBLE, "");
    if (visible.length >= MIN_SECRET_LENGTH) unique.add(visible);

    const b64 = Buffer.from(raw, "utf8").toString("base64");
    if (b64.length >= MIN_SECRET_LENGTH) {
      unique.add(b64);
      const b64Unpadded = b64.replace(/=+$/g, "");
      if (b64Unpadded.length >= 8 && b64Unpadded !== b64) {
        unique.add(b64Unpadded);
      }
      const b64Url = b64Unpadded.replace(/\+/g, "-").replace(/\//g, "_");
      if (b64Url.length >= 8 && b64Url !== b64Unpadded) {
        unique.add(b64Url);
      }
    }
  }

  return [...unique].sort((a, b) => b.length - a.length);
}

/** Also matches the secret inside JSON strings, however many times they were escaped. */
function toSecretPattern(secret: string): string {
  return secret.replace(/\\+|["\n\r\t]|[^\\"\n\r\t]+/g, (part) => {
    if (part.startsWith("\\")) return "\\\\+";
    if (part === '"') return '\\\\*"';
    if (part === "\n") return "(?:\\n|\\\\+n)";
    if (part === "\r") return "(?:\\r|\\\\+r)";
    if (part === "\t") return "(?:\\t|\\\\+t)";
    return escapeRegExp(part);
  });
}

/**
 * Redacts resolved secret values (both literal and base64-encoded forms) from strings,
 * nested objects, and NormalizedEvent payloads before persistence or SSE broadcast.
 * Colours, other terminal codes and invisible characters inside a secret don't hide it.
 */
export class SecretRedactor {
  private readonly pattern: RegExp | null;

  constructor(secrets: Record<string, string> = {}) {
    const patterns = collectSecretPatterns(secrets);
    this.pattern =
      patterns.length > 0 ? new RegExp(patterns.map(toSecretPattern).join("|"), "g") : null;
  }

  get hasSecrets(): boolean {
    return this.pattern !== null;
  }

  redactString(text: string): string {
    let redacted = "";
    let position = 0;
    for (const { start, end } of this.findSecrets(text)) {
      // Colours that changed inside the secret still apply to the text after it.
      const colours = text.slice(start, end).match(COLOUR) ?? [];
      redacted += text.slice(position, start) + REDACTED_PLACEHOLDER + colours.join("");
      position = end;
    }
    return position === 0 ? text : redacted + text.slice(position);
  }

  /** In order, without overlaps. */
  private findSecrets(text: string): TextRange[] {
    const { pattern } = this;
    if (!pattern || !text) return [];
    let found = Array.from(text.matchAll(pattern), ({ index, 0: match }) => ({
      start: index,
      end: index + match.length,
    }));
    if (text.search(HIDDEN_CODES.at(-1)!) !== -1) {
      for (const codes of HIDDEN_CODES) {
        found = found.concat(findBetweenCodes(text, codes, pattern));
      }
      found.sort((a, b) => a.start - b.start);
    }

    const merged: TextRange[] = [];
    for (const range of found) {
      const last = merged.at(-1);
      if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
      else merged.push(range);
    }
    return merged;
  }

  /** Redacts a file. Returns null for one that isn't text and holds a secret, since editing it could break it. */
  redactBytes(bytes: Uint8Array): Uint8Array | null {
    if (!this.pattern) return bytes;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return new TextEncoder().encode(this.redactString(text));
    } catch {
      return this.hasSecretIn(bytes) ? null : bytes;
    }
  }

  hasSecretIn(bytes: Uint8Array): boolean {
    return this.pattern !== null && this.findSecrets(new TextDecoder().decode(bytes)).length > 0;
  }

  redactUnknown(value: unknown, seen = new WeakSet<object>()): unknown {
    if (!this.pattern) return value;
    if (typeof value === "string") return this.redactString(value);
    if (value === null || typeof value !== "object") return value;

    if (seen.has(value)) return value;
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.redactUnknown(item, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = this.redactUnknown(v, seen);
    }
    return out;
  }

  redactEvent(event: NormalizedEvent): NormalizedEvent {
    if (!this.pattern) return event;

    switch (event.kind) {
      case "assistant_text":
        return { ...event, text: this.redactString(event.text) };
      case "tool_use":
        return { ...event, input: this.redactUnknown(event.input) };
      case "tool_result":
        return { ...event, output: this.redactString(event.output) };
      case "error":
        return {
          ...event,
          message: this.redactString(event.message),
          ...(event.metadata !== undefined
            ? { metadata: this.redactUnknown(event.metadata) as Record<string, unknown> }
            : {}),
        };
      case "run_completed":
        return {
          ...event,
          ...(event.summary !== undefined ? { summary: this.redactString(event.summary) } : {}),
          ...(event.outputs !== undefined
            ? { outputs: this.redactUnknown(event.outputs) as Record<string, unknown> }
            : {}),
        };
      case "run_status":
        return {
          ...event,
          ...(event.reason !== undefined ? { reason: this.redactString(event.reason) } : {}),
          ...(event.metadata !== undefined
            ? { metadata: this.redactUnknown(event.metadata) as Record<string, unknown> }
            : {}),
        };
      case "subagent_started":
        return {
          ...event,
          prompt: this.redactString(event.prompt),
          ...(event.title !== undefined ? { title: this.redactString(event.title) } : {}),
        };
      case "subagent_event":
        return {
          ...event,
          event: this.redactEvent(event.event),
        };
      case "subagent_completed":
        return {
          ...event,
          ...(event.summary !== undefined ? { summary: this.redactString(event.summary) } : {}),
          ...(event.errorMessage !== undefined
            ? { errorMessage: this.redactString(event.errorMessage) }
            : {}),
        };
      default:
        return event;
    }
  }
}

export function redactString(
  text: string,
  redactorOrSecrets: SecretRedactor | Record<string, string>,
): string {
  const redactor =
    redactorOrSecrets instanceof SecretRedactor
      ? redactorOrSecrets
      : new SecretRedactor(redactorOrSecrets);
  return redactor.redactString(text);
}

export function redactEvent(
  event: NormalizedEvent,
  redactorOrSecrets: SecretRedactor | Record<string, string>,
): NormalizedEvent {
  const redactor =
    redactorOrSecrets instanceof SecretRedactor
      ? redactorOrSecrets
      : new SecretRedactor(redactorOrSecrets);
  return redactor.redactEvent(event);
}

// ---------------------------------------------------------------------------
// 3. Token & Cost Budget Guardrails
// ---------------------------------------------------------------------------

export interface RunBudgetConfig {
  /** Maximum cumulative cost in USD permitted for a single run. */
  maxRunCostUsd?: number;
  /** Maximum cumulative tokens (inputTokens + outputTokens) permitted for a single run. */
  maxRunTokens?: number;
}

export type BudgetCheckResult =
  | { exceeded: false }
  | {
      exceeded: true;
      metric: "tokens" | "cost";
      limit: number;
      actual: number;
      reason: string;
    };

export function resolveEffectiveBudget(
  defaults?: RunBudgetConfig,
  override?: RunBudgetConfig,
): RunBudgetConfig | undefined {
  const maxRunCostUsd = override?.maxRunCostUsd ?? defaults?.maxRunCostUsd;
  const maxRunTokens = override?.maxRunTokens ?? defaults?.maxRunTokens;
  if (maxRunCostUsd === undefined && maxRunTokens === undefined) return undefined;
  return {
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    ...(maxRunTokens !== undefined ? { maxRunTokens } : {}),
  };
}

/**
 * Checks whether cumulative run usage has exceeded configured token or USD cost caps.
 */
export function checkRunBudget(
  usage: UsageMetrics | undefined,
  budget: RunBudgetConfig | undefined,
): BudgetCheckResult {
  if (!usage || !budget) return { exceeded: false };

  if (
    typeof budget.maxRunTokens === "number" &&
    Number.isFinite(budget.maxRunTokens) &&
    budget.maxRunTokens > 0
  ) {
    const totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    if (totalTokens > budget.maxRunTokens) {
      return {
        exceeded: true,
        metric: "tokens",
        limit: budget.maxRunTokens,
        actual: totalTokens,
        reason: `Run token budget exceeded: ${totalTokens} tokens > limit ${budget.maxRunTokens}.`,
      };
    }
  }

  if (
    typeof budget.maxRunCostUsd === "number" &&
    Number.isFinite(budget.maxRunCostUsd) &&
    budget.maxRunCostUsd > 0
  ) {
    const costUsd = usage.costUsd ?? 0;
    if (costUsd > budget.maxRunCostUsd) {
      return {
        exceeded: true,
        metric: "cost",
        limit: budget.maxRunCostUsd,
        actual: costUsd,
        reason: `Run cost budget exceeded: $${costUsd.toFixed(4)} > limit $${budget.maxRunCostUsd.toFixed(4)}.`,
      };
    }
  }

  return { exceeded: false };
}
