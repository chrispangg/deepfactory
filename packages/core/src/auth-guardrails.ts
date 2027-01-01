import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NormalizedEvent, UsageMetrics } from "@deepagentsdk/factory-protocol";

// ---------------------------------------------------------------------------
// 1. Control Plane Authentication & RBAC
// ---------------------------------------------------------------------------

/**
 * Instance admins manage users, invitations, roles, server settings and tenancy metadata, but have
 * no implicit Factory content access. Members are standard signed-in users scoped to their personal
 * Factory plus explicit Factory memberships (owner/manager/approver/viewer). `operator` and `viewer`
 * remain accepted for older runtime configs/tests with the same membership rule (`viewer` read-only).
 * Static factory-scoped keys use `owner`, `manager`, `approver`, or `viewer`.
 */
export type AuthRole = "admin" | "member" | "operator" | "viewer";
export type FactoryRole = "owner" | "manager" | "approver" | "viewer";
export type OrganizationRole = "owner" | "admin" | "member";
export type TeamRole = "admin" | "member";
export type PrincipalRole = AuthRole | FactoryRole;

export interface PrincipalFactoryMembership {
  factoryId: string;
  role: FactoryRole;
}

export interface OAuthProviderConfig {
  clientId?: string;
  clientSecret?: string;
}

export interface ControlPlaneApiKeyEntry {
  key: string;
  user: string;
  role: PrincipalRole;
  /** Undefined = all factories (global key); non-empty = only these factory IDs. */
  factories?: string[];
}

export interface ControlPlaneAuthConfig {
  enabled?: boolean;
  /** Static API keys (legacy/global or factory-scoped). Personal keys live in Better Auth accounts. */
  apiKeys?: ControlPlaneApiKeyEntry[];
  /** Shared secret for signing Better Auth sessions and static sf_session cookies. Use DEEPFACTORY_SESSION_SECRET across replicas. */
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
  apiKeys: ControlPlaneApiKeyEntry[];
  sessionSecret?: string;
  sessionTtlSec: number;
  secureCookie?: boolean;
  trustedOrigins: string[];
  publicUrl?: string;
  google?: OAuthProviderConfig;
  github?: OAuthProviderConfig;
}

export interface AuthenticatedPrincipal {
  /** Display identity kept for older API payloads (the user's email or key user). */
  user: string;
  userId: string;
  name: string;
  email: string;
  role: PrincipalRole;
  /** True only for instance admins. */
  isAdmin: boolean;
  method: "bearer" | "api-key" | "query-token" | "session-cookie";
  /** Undefined = all factories (global key); non-empty = only these factory IDs. */
  factories?: string[];
  /** Explicit Factory memberships (including private Factory ownership) for the user. */
  factoryRoles?: Record<string, FactoryRole>;
  /** Explicit organization memberships for the user. */
  organizationRoles?: Record<string, OrganizationRole>;
  /** Explicit team memberships for the user. */
  teamRoles?: Record<string, TeamRole>;
}

export type AuthCheckResult =
  | { ok: true; authEnabled: false; principal: null }
  | { ok: true; authEnabled: true; principal: AuthenticatedPrincipal }
  | { ok: false; status: 401 | 403; error: string; code?: string };

export const SESSION_COOKIE_NAME = "sf_session";
const SESSION_TOKEN_PREFIX = "sf_sess_";
const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isAuthRole(value: unknown): value is AuthRole {
  return value === "admin" || value === "member" || value === "operator" || value === "viewer";
}

export function isFactoryRole(value: unknown): value is FactoryRole {
  return value === "owner" || value === "manager" || value === "approver" || value === "viewer";
}

function isValidRole(value: string): value is AuthRole {
  return isAuthRole(value);
}

export function isFactoryScopedPrincipal(
  principal: Pick<AuthenticatedPrincipal, "factories"> | null | undefined,
): boolean {
  return Array.isArray(principal?.factories);
}

/** Whether a principal may read a resource owned by `factoryId`. Global keys and auth-off allow all. */
export function isFactoryInScope(
  principal: AuthenticatedPrincipal | null | undefined,
  factoryId: string | undefined,
): boolean {
  if (!principal) return true;
  if (!factoryId) return false;
  if (principal.factories !== undefined) return principal.factories.includes(factoryId);
  return Boolean(principal.factoryRoles && principal.factoryRoles[factoryId]);
}

/** Normalizes a factory scope list, rejecting empty/invalid IDs. */
export function normalizeFactoryIds(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} must be a non-empty list of factory IDs.`);
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error(`${label} entries must be non-empty strings.`);
    }
    const id = item.trim();
    if (!id) {
      throw new Error(`${label} entries must be non-empty strings.`);
    }
    if (/[+\s,@]/.test(id)) {
      throw new Error(`${label} contains an invalid factory ID '${id}'.`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = sha256Buffer(a);
  const hashB = sha256Buffer(b);
  return timingSafeEqual(hashA, hashB);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function constantTimeStringEquals(a: string, b: string): boolean {
  return constantTimeEquals(a, b);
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

function parseRoleSegment(
  raw: string,
  context: string,
  opts?: { requireScope?: boolean },
): { role: PrincipalRole; factories?: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${context}: role is required.`);
  const at = trimmed.indexOf("@");
  if (at !== -1) {
    if (trimmed.indexOf("@", at + 1) !== -1) {
      throw new Error(`${context}: role segment '${trimmed}' has more than one '@'.`);
    }
    const rolePart = trimmed.slice(0, at).trim();
    const factoriesPart = trimmed.slice(at + 1).trim();
    if (!isFactoryRole(rolePart)) {
      throw new Error(
        `${context}: role '${rolePart || "(empty)"}' cannot be scoped to factories. Use owner, manager, approver, or viewer.`,
      );
    }
    if (!factoriesPart) {
      throw new Error(`${context}: expected at least one factory ID after '@' in role '${trimmed}'.`);
    }
    const factories = normalizeFactoryIds(factoriesPart.split("+"), `${context} factories`);
    return { role: rolePart, factories };
  }
  if (isAuthRole(trimmed)) {
    if (opts?.requireScope) {
      throw new Error(
        `${context}: role '${trimmed}' is global; factory-scoped keys need <owner|manager|approver|viewer>@<factoryId>[+<factoryId>...].`,
      );
    }
    return { role: trimmed };
  }
  if (isFactoryRole(trimmed)) {
    throw new Error(
      `${context}: factory role '${trimmed}' requires '@<factoryId>[+<factoryId>...].`,
    );
  }
  throw new Error(
    `${context}: unknown role '${trimmed}'. Expected admin, member, operator, viewer, or a factory role (owner, manager, approver, viewer) with '@<factoryId>'.`,
  );
}

function parseApiKeyEntriesEnv(
  raw: string | undefined,
  opts: { envName: string; requireFactoryScope?: boolean },
): ControlPlaneApiKeyEntry[] {
  if (!raw || !raw.trim()) return [];
  const entries: ControlPlaneApiKeyEntry[] = [];
  let bareCount = 0;
  const formatError = `${opts.envName} entries must look like <user>:<owner|manager|approver|viewer>@<factoryId>[+<factoryId>...]:<key>.`;

  for (const [index, part] of raw.split(",").entries()) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const context = `${opts.envName} entry ${index + 1}`;

    const firstColon = trimmed.indexOf(":");
    const secondColon = firstColon >= 0 ? trimmed.indexOf(":", firstColon + 1) : -1;
    if (firstColon > 0 && secondColon > firstColon + 1) {
      const user = trimmed.slice(0, firstColon).trim();
      const roleSegment = trimmed.slice(firstColon + 1, secondColon).trim();
      const key = trimmed.slice(secondColon + 1).trim();
      if (user && key) {
        const looksLikeRole =
          opts.requireFactoryScope ||
          roleSegment.includes("@") ||
          isAuthRole(roleSegment) ||
          isFactoryRole(roleSegment);
        if (looksLikeRole) {
          const parsed = parseRoleSegment(roleSegment, context, {
            requireScope: opts.requireFactoryScope,
          });
          entries.push({
            user,
            role: parsed.role,
            key,
            ...(parsed.factories ? { factories: parsed.factories } : {}),
          });
          continue;
        }
      }
    }

    if (opts.requireFactoryScope) {
      throw new Error(`${context}: ${formatError}`);
    }

    // Keep the legacy bare-key behavior for DEEPFACTORY_API_KEYS.
    bareCount += 1;
    entries.push({
      user: bareCount === 1 ? "admin" : `api-user-${bareCount}`,
      role: "admin",
      key: trimmed,
    });
  }

  return entries;
}

/**
 * Parses comma-separated `DEEPFACTORY_API_KEYS` entries.
 * Supports bare `<key>` (defaults to user `admin`, role `admin`), `<user>:<role>:<key>`
 * where role is `admin` | `member` | `operator` | `viewer`, or an optional factory scope
 * `<user>:<role>@<factoryId>[+<factoryId>...]:<key>`.
 */
export function parseApiKeysEnv(raw: string | undefined): ControlPlaneApiKeyEntry[] {
  return parseApiKeyEntriesEnv(raw, { envName: "DEEPFACTORY_API_KEYS" });
}

/** Parses comma-separated factory-scoped `DEEPFACTORY_FACTORY_KEYS` entries. */
export function parseFactoryKeysEnv(raw: string | undefined): ControlPlaneApiKeyEntry[] {
  return parseApiKeyEntriesEnv(raw, {
    envName: "DEEPFACTORY_FACTORY_KEYS",
    requireFactoryScope: true,
  });
}

/** Validates and normalizes one runtime.yaml or programmatic API key entry. */
export function normalizeControlPlaneApiKeyEntry(
  entry:
    | {
        key?: unknown;
        user?: unknown;
        role?: unknown;
        factories?: unknown;
      }
    | null
    | undefined,
  label: string,
  opts?: { defaultUser?: string; defaultRole?: PrincipalRole },
): ControlPlaneApiKeyEntry | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${label} must be an object with 'key' and 'role'.`);
  }
  const rawKey = entry.key;
  if (typeof rawKey !== "string") return null;
  const key = rawKey.trim();
  if (!key) return null;

  const user =
    typeof entry.user === "string" && entry.user.trim()
      ? entry.user.trim()
      : (opts?.defaultUser ?? "api-user");

  const rawRole = entry.role;
  if (rawRole !== undefined && typeof rawRole !== "string") {
    throw new Error(`${label}.role must be a string.`);
  }
  const roleText = typeof rawRole === "string" ? rawRole.trim() : "";

  if (entry.factories !== undefined) {
    if (!isFactoryRole(roleText)) {
      throw new Error(
        `${label}: role '${roleText || "(missing)"}' cannot be limited to factories. Use owner, manager, approver, or viewer.`,
      );
    }
    const factories = normalizeFactoryIds(entry.factories, `${label}.factories`);
    return { key, user, role: roleText, factories };
  }

  const role = roleText || opts?.defaultRole || "operator";
  if (isAuthRole(role)) {
    return { key, user, role };
  }
  if (isFactoryRole(role)) {
    throw new Error(`${label}: factory role '${role}' requires a non-empty 'factories' list.`);
  }
  throw new Error(
    `${label}: unknown role '${role}'. Expected admin, member, operator, viewer, or a factory role with 'factories'.`,
  );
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

export function resolveControlPlaneAuthConfig(
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedControlPlaneAuthConfig {
  if (isResolvedConfig(config)) return config;

  const normalizedConfigKeys: ControlPlaneApiKeyEntry[] = [];
  const configKeys = config?.apiKeys ?? [];
  for (let index = 0; index < configKeys.length; index += 1) {
    const normalized = normalizeControlPlaneApiKeyEntry(
      configKeys[index],
      `auth.apiKeys[${index}]`,
      { defaultRole: "operator" },
    );
    if (normalized) normalizedConfigKeys.push(normalized);
  }

  const envKeys = [
    ...parseApiKeysEnv(env.DEEPFACTORY_API_KEYS),
    ...parseFactoryKeysEnv(env.DEEPFACTORY_FACTORY_KEYS),
  ];
  const mergedKeys: ControlPlaneApiKeyEntry[] = [...normalizedConfigKeys];
  for (const envEntry of envKeys) {
    if (!mergedKeys.some((existing) => constantTimeEquals(existing.key, envEntry.key))) {
      mergedKeys.push(envEntry);
    }
  }

  const enabled = readAuthChoice(config, env) ?? mergedKeys.length > 0;
  const explicitSecret = config?.sessionSecret?.trim() || env.DEEPFACTORY_SESSION_SECRET?.trim();
  // Static keys need a stable signing secret even when no explicit secret is configured.
  // With only Better Auth accounts we leave it unset so the accounts service persists one.
  const sessionSecret =
    explicitSecret ||
    (mergedKeys.length > 0
      ? createHash("sha256")
          .update(`sf_session_secret:${mergedKeys.map((k) => k.key).sort().join("\n")}`)
          .digest("hex")
      : undefined);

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
    apiKeys: mergedKeys,
    ...(sessionSecret ? { sessionSecret } : {}),
    sessionTtlSec,
    ...(config?.secureCookie !== undefined ? { secureCookie: config.secureCookie } : {}),
    trustedOrigins: parseTrustedOrigins(config, env),
    ...(publicUrlRaw ? { publicUrl: publicUrlRaw } : {}),
    ...(google ? { google } : {}),
    ...(github ? { github } : {}),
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
  role: PrincipalRole;
  exp: number;
  /** Present only for factory-scoped sessions; absence means a global session. */
  factories?: string[];
}

export function createSessionCookieValue(
  principal: { user: string; role: PrincipalRole; factories?: string[] },
  secret: string,
  ttlSec = DEFAULT_SESSION_TTL_SEC,
): string {
  let factories: string[] | undefined;
  if (principal.factories !== undefined) {
    if (!isFactoryRole(principal.role)) {
      throw new Error(`Role '${principal.role}' cannot be scoped to factories in a session cookie.`);
    }
    factories = normalizeFactoryIds(principal.factories, "session factories");
  } else if (!isAuthRole(principal.role)) {
    throw new Error(`Factory role '${principal.role}' requires a factories scope in a session cookie.`);
  }
  const payload: SessionCookiePayload = {
    user: principal.user,
    role: principal.role,
    exp: Math.floor(Date.now() / 1000) + ttlSec,
    ...(factories ? { factories } : {}),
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
    if (typeof parsed.role !== "string") return null;
    if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp)) return null;
    if (parsed.exp < nowSec) return null;
    let factories: string[] | undefined;
    if (parsed.factories !== undefined) {
      if (!isFactoryRole(parsed.role)) return null;
      factories = normalizeFactoryIds(parsed.factories, "session factories");
    } else if (!isAuthRole(parsed.role)) {
      return null;
    }
    return {
      user: parsed.user,
      role: parsed.role as PrincipalRole,
      exp: parsed.exp,
      ...(factories ? { factories } : {}),
    };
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

export function buildSetSessionCookieHeader(
  value: string,
  options?: { maxAgeSec?: number; secure?: boolean },
): string {
  return buildSetCookieHeader(SESSION_COOKIE_NAME, value, options);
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

function principalFromEntry(
  entry: ControlPlaneApiKeyEntry,
  method: AuthenticatedPrincipal["method"],
): AuthenticatedPrincipal {
  return {
    user: entry.user,
    userId: `static-key:${entry.user}`,
    name: entry.user,
    email: entry.user,
    role: entry.role,
    isAdmin: entry.role === "admin" && !entry.factories,
    method,
    ...(entry.factories ? { factories: [...entry.factories] } : {}),
  };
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
    if (matched) return principalFromEntry(matched, "bearer");
  }

  // 2. X-API-Key: <key>
  const apiKeyHeader = req.headers.get("x-api-key");
  if (apiKeyHeader) {
    const matched = verifyApiKey(apiKeyHeader, resolved);
    if (matched) return principalFromEntry(matched, "api-key");
  }

  // 3. ?token=<key> for SSE EventSource endpoints
  const url = new URL(req.url);
  if (isSseStreamRequest(req, url)) {
    const queryToken = url.searchParams.get("token");
    if (queryToken) {
      const matched = verifyApiKey(queryToken, resolved);
      if (matched) return principalFromEntry(matched, "query-token");
    }
  }

  // 4. Signed session cookie (sf_session)
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const sessionCookie = cookies[SESSION_COOKIE_NAME];
  if (sessionCookie && resolved.sessionSecret) {
    const verified = verifySessionCookieValue(sessionCookie, resolved.sessionSecret);
    if (verified) {
      return {
        user: verified.user,
        userId: `static-session:${verified.user}`,
        name: verified.user,
        email: verified.user,
        role: verified.role,
        isAdmin: verified.role === "admin" && !verified.factories,
        method: "session-cookie",
        ...(verified.factories ? { factories: [...verified.factories] } : {}),
      };
    }
  }

  return null;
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
    const pathname = new URL(req.url).pathname;
    if (pathname === "/api/v1/invitations/accept") {
      return { ok: true, authEnabled: true, principal };
    }
    if (/^\/api\/gates\/[^/]+\/respond$/.test(pathname)) {
      return {
        ok: false,
        status: 403,
        code: "GATE_APPROVAL_REQUIRES_HUMAN",
        error: `Forbidden: role '${principal.role}' cannot answer approval gates. Use an owner, approver, or global operator/admin key, or answer in the web app.`,
      };
    }
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ROLE",
      error: `Forbidden: role '${principal.role}' has read-only access and cannot perform ${req.method.toUpperCase()} requests.`,
    };
  }
  return { ok: true, authEnabled: true, principal };
}

/**
 * Kept as a compatibility wrapper for callers that only need the role check. Full request
 * authentication (Better Auth session + personal API key + static key lookup) lives in `accounts.ts`.
 */
export function authenticateRequest(
  req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  principal?: AuthenticatedPrincipal | null,
): AuthCheckResult {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) {
    return { ok: true, authEnabled: false, principal: null };
  }
  if (principal !== undefined) {
    return checkAuthenticatedRequest(req, true, principal);
  }
  return checkAuthenticatedRequest(req, true, authenticateCredentials(req, resolved));
}

export function authenticateCredentialsSync(
  req: Request,
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig,
  principal?: AuthenticatedPrincipal | null,
): AuthenticatedPrincipal | null {
  const resolved = resolveControlPlaneAuthConfig(config);
  if (!resolved.enabled) return null;
  return principal ?? authenticateCredentials(req, resolved);
}

/**
 * Enforces the `admin` role for server-level administrative operations (such as managing
 * per-repository secrets or writing server factory files) whenever Control Plane auth is on.
 */
export function requireAdminRole(
  authEnabled: boolean,
  principal: AuthenticatedPrincipal | null,
): { ok: true } | { ok: false; status: 403; error: string; code: "FORBIDDEN_ROLE" } {
  if (!authEnabled) return { ok: true };
  if (principal?.role === "admin" && principal.factories === undefined) return { ok: true };
  const role = principal?.role ?? "unauthenticated";
  return {
    ok: false,
    status: 403,
    error: `Forbidden: role '${role}' does not have admin access.`,
    code: "FORBIDDEN_ROLE",
  };
}

export type FactoryCapability =
  | "read"
  | "manageFactory"
  | "manageMembers"
  | "manageTasks"
  | "manageRuns"
  | "manageLibrary"
  | "messageManager"
  | "manageNotifications"
  | "answerGate"
  | "createFactory";

export type AuthorizationDenied = {
  ok: false;
  status: 401 | 403;
  error: string;
  code: "FORBIDDEN_SCOPE" | "FORBIDDEN_ROLE" | "GATE_APPROVAL_REQUIRES_HUMAN";
};

export type AuthorizationResult = { ok: true } | AuthorizationDenied;

const FACTORY_ROLE_CAPABILITIES: Record<FactoryRole, ReadonlySet<FactoryCapability>> = {
  owner: new Set([
    "read",
    "manageFactory",
    "manageMembers",
    "manageTasks",
    "manageRuns",
    "manageLibrary",
    "messageManager",
    "manageNotifications",
    "answerGate",
  ]),
  manager: new Set([
    "read",
    "manageTasks",
    "manageRuns",
    "manageLibrary",
    "messageManager",
    "manageNotifications",
  ]),
  approver: new Set(["read", "answerGate"]),
  viewer: new Set(["read"]),
};

function roleAllowsCapability(
  role: PrincipalRole,
  scoped: boolean,
  capability: FactoryCapability,
): boolean {
  if (!scoped) {
    if (role === "admin" || role === "operator" || role === "member") return true;
    if (role === "viewer") return capability === "read";
    return false;
  }
  if (!isFactoryRole(role)) return false;
  if (capability === "createFactory") return false;
  return FACTORY_ROLE_CAPABILITIES[role].has(capability);
}

function deniedAuthorization(
  role: string,
  capability: FactoryCapability,
  detail?: string,
): AuthorizationDenied {
  if (capability === "answerGate") {
    return {
      ok: false,
      status: 403,
      code: "GATE_APPROVAL_REQUIRES_HUMAN",
      error: `Forbidden: role '${role}' cannot answer approval gates. Use a Factory owner or approver (or an explicit member with that role), or answer in the web app.`,
    };
  }
  if (capability === "createFactory") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ROLE",
      error: detail ?? `Forbidden: role '${role}' cannot create factories.`,
    };
  }
  return {
    ok: false,
    status: 403,
    code: "FORBIDDEN_ROLE",
    error: detail ?? `Forbidden: role '${role}' cannot perform this action.`,
  };
}

/**
 * Central factory authorization helper. Auth-off allows everything. Factory-scoped static keys
 * must include the factory ID and satisfy their factory role capability matrix. Unscoped
 * principals (instance admin, member, legacy operator/viewer, personal API keys and sessions)
 * only access factories where they have an explicit Factory membership; instance admins get no
 * implicit content access. Creating a Factory is allowed for standard unscoped users and
 * instance admins, never for factory-scoped keys.
 */
export function authorizeFactory(
  _req: Request | null | undefined,
  principal: AuthenticatedPrincipal | null,
  authEnabled: boolean,
  factoryId: string | null | undefined,
  capability: FactoryCapability,
): AuthorizationResult {
  if (!authEnabled) return { ok: true };
  if (!principal) {
    return {
      ok: false,
      status: 401,
      code: "FORBIDDEN_ROLE",
      error: "Authentication required.",
    };
  }

  const scoped = principal.factories !== undefined;
  if (scoped) {
    if (!isFactoryRole(principal.role)) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ROLE",
        error: `Forbidden: role '${principal.role}' cannot have a factory scope.`,
      };
    }
    if (capability === "createFactory") {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ROLE",
        error: "Forbidden: factory-scoped keys cannot create factories.",
      };
    }
    const allowedFactories = principal.factories ?? [];
    if (!factoryId || !allowedFactories.includes(factoryId)) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_SCOPE",
        error: factoryId
          ? `Forbidden: key is not scoped to factory '${factoryId}'.`
          : "Forbidden: a factory ID is required for this factory-scoped key.",
      };
    }
    if (roleAllowsCapability(principal.role, true, capability)) return { ok: true };
    return deniedAuthorization(
      principal.role,
      capability,
      `Forbidden: factory role '${principal.role}' cannot perform this action on factory '${factoryId}'.`,
    );
  }

  if (!isAuthRole(principal.role)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ROLE",
      error: `Forbidden: role '${principal.role}' requires a factories scope.`,
    };
  }
  if (capability === "createFactory") {
    if (roleAllowsCapability(principal.role, false, capability)) return { ok: true };
    return deniedAuthorization(principal.role, capability);
  }
  if (!factoryId) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_SCOPE",
      error: "Forbidden: a factory ID is required to access Factory content.",
    };
  }
  const memberRole = principal.factoryRoles?.[factoryId];
  if (!memberRole) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_SCOPE",
      error: `Forbidden: you are not a member of factory '${factoryId}'.`,
    };
  }
  if (principal.role === "viewer" && capability !== "read") {
    return deniedAuthorization(principal.role, capability);
  }
  if (!FACTORY_ROLE_CAPABILITIES[memberRole].has(capability)) {
    return deniedAuthorization(
      memberRole,
      capability,
      `Forbidden: factory role '${memberRole}' cannot perform this action on factory '${factoryId}'.`,
    );
  }
  return { ok: true };
}

/**
 * Role-only check for server-level actions that are not tied to one factory (for example a repo
 * check before starting work). Scoped roles keep their factory-role capabilities, but no factory
 * membership check is made here.
 */
export function authorizeFactoryCapability(
  _req: Request | null | undefined,
  principal: AuthenticatedPrincipal | null,
  authEnabled: boolean,
  capability: FactoryCapability,
): AuthorizationResult {
  if (!authEnabled) return { ok: true };
  if (!principal) {
    return {
      ok: false,
      status: 401,
      code: "FORBIDDEN_ROLE",
      error: "Authentication required.",
    };
  }
  const scoped = principal.factories !== undefined;
  if (scoped ? !isFactoryRole(principal.role) : !isAuthRole(principal.role)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ROLE",
      error: `Forbidden: role '${principal.role}' has an invalid scope.`,
    };
  }
  if (roleAllowsCapability(principal.role, scoped, capability)) return { ok: true };
  return deniedAuthorization(principal.role, capability);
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
      case "workflow_phase":
        return { ...event, title: this.redactString(event.title) };
      case "workflow_log":
        return { ...event, message: this.redactString(event.message) };
      case "workflow_step_started":
        return {
          ...event,
          worker: this.redactString(event.worker),
          ...(event.title !== undefined ? { title: this.redactString(event.title) } : {}),
        };
      case "workflow_step_completed":
        return {
          ...event,
          worker: this.redactString(event.worker),
          ...(event.error !== undefined ? { error: this.redactString(event.error) } : {}),
        };
      case "workflow_job_completed":
        return {
          ...event,
          ...(event.error !== undefined ? { error: this.redactString(event.error) } : {}),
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
