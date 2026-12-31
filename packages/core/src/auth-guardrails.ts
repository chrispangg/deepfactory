import { createHash, timingSafeEqual } from "node:crypto";
import type {
  NormalizedEvent,
  OrganizationMemberRecord,
  TeamMemberRecord,
  UsageMetrics,
  WorkspaceMemberRecord,
} from "@deepagentsdk/factory-protocol";

// ---------------------------------------------------------------------------
// 1. Control Plane Authentication & RBAC
// ---------------------------------------------------------------------------

/**
 * Instance admins manage users, invitations, roles and server settings. Members are standard
 * signed-in users who can run tasks, answer gates and use benchmarks like the old operator role.
 * `operator` and `viewer` remain accepted for older runtime configs and tests.
 */
export type AuthRole = "admin" | "member" | "operator" | "viewer";

export interface OAuthProviderConfig {
  clientId?: string;
  clientSecret?: string;
}

export interface ControlPlaneAuthConfig {
  enabled?: boolean;
  /** Shared secret for signing Better Auth sessions. Use DEEPFACTORY_SESSION_SECRET across replicas. */
  sessionSecret?: string;
  /** Session lifetime in seconds (default 7 days). */
  sessionTtlSec?: number;
  /** Override Secure flag on cookies (defaults to auto-detect HTTPS). */
  secureCookie?: boolean;
  /** Extra browser origins allowed to call the auth endpoints. */
  trustedOrigins?: string[];
  /** Public Control Plane URL used for OAuth callbacks (defaults to the incoming request host). */
  publicUrl?: string;
  google?: OAuthProviderConfig;
  github?: OAuthProviderConfig;
}

export interface ResolvedControlPlaneAuthConfig {
  readonly __resolved: true;
  enabled: boolean;
  sessionSecret?: string;
  sessionTtlSec: number;
  secureCookie?: boolean;
  trustedOrigins: string[];
  publicUrl?: string;
  google?: OAuthProviderConfig;
  github?: OAuthProviderConfig;
}

export interface AuthenticatedPrincipal {
  /** Display identity kept for older API payloads (the user's email). */
  user: string;
  userId: string;
  name: string;
  email: string;
  role: AuthRole;
  /** True only for instance admins. */
  isAdmin: boolean;
  method: "bearer" | "api-key" | "query-token" | "session-cookie";
  /** Organizations the user belongs to, with their organization role (owner/admin/member). */
  orgMemberships?: OrganizationMemberRecord[];
  /** Teams the user belongs to, with their team role (admin/member). */
  teamMemberships?: TeamMemberRecord[];
  /** Shared workspaces the user explicitly belongs to, with their workspace role. */
  workspaceMemberships?: WorkspaceMemberRecord[];
}

export type AuthCheckResult =
  | { ok: true; authEnabled: false; principal: null }
  | { ok: true; authEnabled: true; principal: AuthenticatedPrincipal }
  | { ok: false; status: 401 | 403; error: string };

export const SESSION_COOKIE_NAME = "sf_session";
const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isValidRole(value: string): value is AuthRole {
  return value === "admin" || value === "member" || value === "operator" || value === "viewer";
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

function isResolvedConfig(
  config: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig | undefined,
): config is ResolvedControlPlaneAuthConfig {
  return Boolean(config && "__resolved" in config && config.__resolved === true);
}

function parseTrustedOrigins(config?: ControlPlaneAuthConfig, env: Record<string, string | undefined> = process.env): string[] {
  const fromEnv = (env.DEEPFACTORY_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const fromConfig = (config?.trustedOrigins ?? [])
    .map((origin) => String(origin).trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return [...new Set([...fromConfig, ...fromEnv])];
}

function normalizeProviderConfig(
  config: OAuthProviderConfig | undefined,
  envId: string,
  envSecret: string,
  env: Record<string, string | undefined>,
): OAuthProviderConfig | undefined {
  const clientId = (config?.clientId ?? env[envId] ?? "").trim();
  const clientSecret = (config?.clientSecret ?? env[envSecret] ?? "").trim();
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret };
}

/**
 * Resolves effective Control Plane auth settings from `runtime.yaml` and environment variables.
 * The old `DEEPFACTORY_API_KEYS` flow is gone: sign-in uses Better Auth sessions and personal API keys.
 */
export function resolveControlPlaneAuthConfig(
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedControlPlaneAuthConfig {
  if (isResolvedConfig(config)) return config;

  const enabled = readAuthChoice(config, env) ?? false;
  const explicitSecret = config?.sessionSecret?.trim() || env.DEEPFACTORY_SESSION_SECRET?.trim();
  const sessionTtlSec =
    typeof config?.sessionTtlSec === "number" &&
    Number.isFinite(config.sessionTtlSec) &&
    config.sessionTtlSec > 0
      ? Math.floor(config.sessionTtlSec)
      : DEFAULT_SESSION_TTL_SEC;
  const publicUrlRaw = (config?.publicUrl ?? env.DEEPFACTORY_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");

  const google = normalizeProviderConfig(config?.google, "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", env);
  const github = normalizeProviderConfig(config?.github, "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", env);

  return {
    __resolved: true,
    enabled,
    ...(explicitSecret ? { sessionSecret: explicitSecret } : {}),
    sessionTtlSec,
    ...(config?.secureCookie !== undefined ? { secureCookie: config.secureCookie } : {}),
    trustedOrigins: parseTrustedOrigins(config, env),
    ...(publicUrlRaw ? { publicUrl: publicUrlRaw } : {}),
    ...(google ? { google } : {}),
    ...(github ? { github } : {}),
  };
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

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function constantTimeStringEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

export function buildSetCookieHeader(
  name: string,
  value: string,
  options?: { maxAgeSec?: number; secure?: boolean; path?: string; sameSite?: string; httpOnly?: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options?.path ?? "/"}`,
    ...(options?.httpOnly === false ? [] : ["HttpOnly"]),
    `SameSite=${options?.sameSite ?? "Lax"}`,
    `Max-Age=${options?.maxAgeSec ?? DEFAULT_SESSION_TTL_SEC}`,
  ];
  if (options?.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookieHeader(
  name: string,
  options?: { secure?: boolean; path?: string; sameSite?: string; httpOnly?: boolean },
): string {
  const parts = [
    `${name}=`,
    `Path=${options?.path ?? "/"}`,
    ...(options?.httpOnly === false ? [] : ["HttpOnly"]),
    `SameSite=${options?.sameSite ?? "Lax"}`,
    "Max-Age=0",
  ];
  if (options?.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(options?: { secure?: boolean }): string {
  return buildClearCookieHeader(SESSION_COOKIE_NAME, options);
}

export function isSseStreamRequest(req: Request, url: URL): boolean {
  if (req.method.toUpperCase() !== "GET") return false;
  if (url.pathname.endsWith("/stream")) return true;
  const accept = req.headers.get("accept") ?? "";
  return accept.includes("text/event-stream");
}

/** Enforces the role rules for an authenticated Control Plane API request. */
export function checkAuthenticatedRequest(
  req: Request,
  authEnabled: boolean,
  principal: AuthenticatedPrincipal | null,
): AuthCheckResult {
  if (!authEnabled) {
    return { ok: true, authEnabled: false, principal: null };
  }
  if (!principal) {
    return {
      ok: false,
      status: 401,
      error:
        "Authentication required. Sign in or provide a personal API key via Authorization: Bearer <key>, X-API-Key, or ?token= on SSE streams.",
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
 * Kept as a compatibility wrapper for callers that only need the role check. Full request
 * authentication (Better Auth session + personal API key lookup) lives in `accounts.ts`.
 */
export function authenticateRequest(
  req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  principal?: AuthenticatedPrincipal | null,
): AuthCheckResult {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) return { ok: true, authEnabled: false, principal: null };
  return checkAuthenticatedRequest(req, true, principal ?? null);
}

export function authenticateCredentials(
  _req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  principal?: AuthenticatedPrincipal | null,
): AuthenticatedPrincipal | null {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) return null;
  return principal ?? null;
}

/**
 * Enforces the `admin` role for server-level administrative operations (such as managing
 * per-repository secrets, user accounts or server factory files) whenever Control Plane auth is on.
 */
export function requireAdminRole(
  authEnabled: boolean,
  principal: AuthenticatedPrincipal | null,
): { ok: true } | { ok: false; status: 403; error: string } {
  if (!authEnabled) return { ok: true };
  if (principal?.isAdmin === true || principal?.role === "admin") return { ok: true };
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
const BUILT_IN_TOKEN_PATTERNS = [
  String.raw`df_pat_[A-Za-z0-9_-]{12,}`,
  String.raw`df_inv_[A-Za-z0-9_-]{12,}`,
];

export class SecretRedactor {
  private readonly pattern: RegExp | null;

  constructor(secrets: Record<string, string> = {}) {
    const patterns = collectSecretPatterns(secrets);
    this.pattern = new RegExp(
      [...patterns.map(toSecretPattern), ...BUILT_IN_TOKEN_PATTERNS].join("|"),
      "g",
    );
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
