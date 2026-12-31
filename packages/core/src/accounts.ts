import { randomBytes, randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import type { InvitationScope, StateStore } from "@deepagentsdk/factory-protocol";
import {
  type AuthenticatedPrincipal,
  type AuthRole,
  type ControlPlaneAuthConfig,
  type ResolvedControlPlaneAuthConfig,
  resolveControlPlaneAuthConfig,
  sha256Hex,
} from "./auth-guardrails.ts";
import { createTenancyService, isOrganizationRole, isTeamRole, isWorkspaceRole, type TenancyService } from "./tenancy.ts";

export const INVITE_COOKIE_NAME = "df_invite";
export const ACCOUNT_ROLE_ADMIN = "admin" as const;
export const ACCOUNT_ROLE_MEMBER = "member" as const;
export type AccountRole = "admin" | "member";

export interface AccountsUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
  role: AccountRole | "operator" | "viewer";
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PublicInvitation {
  id: string;
  email: string;
  /** Target role in the invited scope. */
  role: string;
  scope: InvitationScope;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  invitedBy?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  revokedAt?: string;
  createdAt: string;
  status: "pending" | "accepted" | "revoked" | "expired";
}

export interface PublicPersonalApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  expiresAt?: string;
}

export interface CreatedInvitation extends PublicInvitation {
  token: string;
  inviteUrl: string;
}

export interface CreatedPersonalApiKey extends PublicPersonalApiKey {
  /** Shown once at creation and never stored in plaintext. */
  key: string;
}

export interface AccountsService {
  readonly enabled: boolean;
  readonly config: ResolvedControlPlaneAuthConfig;
  readonly tenancy: TenancyService;
  /** Available sign-in methods, for the login/setup UI. */
  providers(): { emailPassword: boolean; google: boolean; github: boolean };
  bootstrapRequired(): Promise<boolean>;
  getAuth(): Promise<Awaited<ReturnType<typeof betterAuth>>>;
  handleAuthRequest(req: Request): Promise<Response>;
  resolvePrincipal(req: Request): Promise<AuthenticatedPrincipal | null>;
  getSession(req: Request): Promise<{ user: AccountsUser; sessionId: string } | null>;
  listSessions(req: Request): Promise<Array<{ id: string; createdAt: string; expiresAt: string; ipAddress?: string; userAgent?: string; current: boolean }>>;
  revokeSession(req: Request, sessionId: string): Promise<boolean>;

  listUsers(): Promise<AccountsUser[]>;
  updateUser(
    id: string,
    patch: { role?: AccountRole; disabled?: boolean; name?: string },
    actorId?: string,
  ): Promise<AccountsUser>;
  deleteUser(id: string, actorId?: string): Promise<void>;

  listInvitations(): Promise<PublicInvitation[]>;
  createInvitation(
    input: {
      email: string;
      role?: string;
      scope?: InvitationScope;
      organizationId?: string;
      teamId?: string;
      workspaceId?: string;
      expiresInHours?: number;
    },
    invitedBy?: string,
  ): Promise<CreatedInvitation>;
  revokeInvitation(id: string): Promise<boolean>;
  regenerateInvitation(
    id: string,
    expiresInHours?: number,
  ): Promise<CreatedInvitation | null>;
  inspectInvitation(token: string): Promise<{
    valid: boolean;
    email?: string;
    role?: string;
    scope?: InvitationScope;
    organizationId?: string;
    teamId?: string;
    workspaceId?: string;
    reason?: string;
  }>;
  claimInvitationToken(token: string): Promise<{
    valid: boolean;
    email?: string;
    role?: string;
    scope?: InvitationScope;
    organizationId?: string;
    teamId?: string;
    workspaceId?: string;
    reason?: string;
  }>;

  listPersonalApiKeys(userId: string): Promise<PublicPersonalApiKey[]>;
  createPersonalApiKey(userId: string, name: string): Promise<CreatedPersonalApiKey>;
  revokePersonalApiKey(userId: string, id: string): Promise<boolean>;
}

function newInviteToken(): string {
  return `df_inv_${randomBytes(24).toString("base64url")}`;
}

function newPersonalKey(): string {
  return `df_pat_${randomBytes(24).toString("base64url")}`;
}

function publicInvitation(inv: {
  id: string;
  email: string;
  role: string;
  scope?: InvitationScope;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
  invitedBy?: string;
  expiresAt?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  revokedAt?: string;
  createdAt: string;
}): PublicInvitation {
  const now = Date.now();
  const expired = inv.expiresAt ? Date.parse(inv.expiresAt) <= now : false;
  const status: PublicInvitation["status"] = inv.acceptedAt
    ? "accepted"
    : inv.revokedAt
      ? "revoked"
      : expired
        ? "expired"
        : "pending";
  const scope = inv.scope ?? "instance";
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    scope,
    ...(inv.organizationId ? { organizationId: inv.organizationId } : {}),
    ...(inv.teamId ? { teamId: inv.teamId } : {}),
    ...(inv.workspaceId ? { workspaceId: inv.workspaceId } : {}),
    ...(inv.invitedBy ? { invitedBy: inv.invitedBy } : {}),
    ...(inv.expiresAt ? { expiresAt: inv.expiresAt } : {}),
    ...(inv.acceptedAt ? { acceptedAt: inv.acceptedAt } : {}),
    ...(inv.acceptedBy ? { acceptedBy: inv.acceptedBy } : {}),
    ...(inv.revokedAt ? { revokedAt: inv.revokedAt } : {}),
    createdAt: inv.createdAt,
    status,
  };
}

function publicPersonalKey(key: {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  expiresAt?: string;
}): PublicPersonalApiKey {
  return {
    id: key.id,
    name: key.name,
    keyPrefix: key.keyPrefix,
    createdAt: key.createdAt,
    ...(key.lastUsedAt ? { lastUsedAt: key.lastUsedAt } : {}),
    ...(key.revokedAt ? { revokedAt: key.revokedAt } : {}),
    ...(key.expiresAt ? { expiresAt: key.expiresAt } : {}),
  };
}

function headersFromContext(ctx: unknown): Headers {
  if (!ctx || typeof ctx !== "object") return new Headers();
  const maybe = ctx as {
    headers?: Headers | { get?: (name: string) => string | null };
    request?: { headers?: Headers };
  };
  if (maybe.headers instanceof Headers) return maybe.headers;
  if (maybe.headers && typeof maybe.headers.get === "function") {
    const out = new Headers();
    for (const name of ["cookie", "origin", "host", "x-forwarded-proto"]) {
      const value = maybe.headers.get(name);
      if (value) out.set(name, value);
    }
    return out;
  }
  if (maybe.request?.headers instanceof Headers) return maybe.request.headers;
  return new Headers();
}

function readCookieCookieHeader(headers: Headers, name: string): string | undefined {
  const raw = headers.get("cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

function inviteTokenFromContext(ctx: unknown, email?: string): string | undefined {
  const headers = headersFromContext(ctx);
  const fromCookie = readCookieCookieHeader(headers, INVITE_COOKIE_NAME);
  if (fromCookie) return fromCookie;
  if (ctx && typeof ctx === "object") {
    const body = (ctx as { body?: Record<string, unknown> }).body;
    const fromBody = body?.inviteToken ?? body?.invite;
    if (typeof fromBody === "string" && fromBody.trim()) return fromBody.trim();
  }
  void email;
  return undefined;
}

function mapAuthUserRow(row: {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
  role?: string;
  disabled?: boolean;
  createdAt: string;
  updatedAt: string;
}): AccountsUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: Boolean(row.emailVerified),
    ...(row.image ? { image: row.image } : {}),
    role:
      row.role === "admin"
        ? "admin"
        : row.role === "viewer"
          ? "viewer"
          : row.role === "operator"
            ? "operator"
            : "member",
    disabled: Boolean(row.disabled),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function normalizeBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).origin + new URL(trimmed).pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function createAccountsService(options: {
  stateStore: StateStore;
  config?: ControlPlaneAuthConfig | ResolvedControlPlaneAuthConfig;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
}): AccountsService {
  const { stateStore, env = process.env } = options;
  const authStore = stateStore.auth;
  if (!authStore) {
    throw new Error("StateStore does not implement AuthStore; use SqliteStateStore or PgStateStore.");
  }
  const resolved = resolveControlPlaneAuthConfig(options.config, env);
  const tenancy = createTenancyService({ stateStore });

  let authPromise: Promise<Awaited<ReturnType<typeof betterAuth>>> | null = null;

  const initAuth = async () => {
    let secret = resolved.sessionSecret;
    if (!secret) {
      const saved = await stateStore.getSetting("auth-secret");
      secret = saved ?? (await stateStore.saveSettingOnce("auth-secret", randomBytes(32).toString("hex")));
    }
    const handle = authStore.getBetterAuthDatabase();
    const baseURL = normalizeBaseUrl(options.baseUrl ?? resolved.publicUrl);
    const trustedOrigins = [
      ...resolved.trustedOrigins,
      ...(baseURL ? [new URL(baseURL).origin] : []),
    ].filter((origin, index, list) => Boolean(origin) && list.indexOf(origin) === index);

    const validateInviteForEmail = async (
      token: string | undefined,
      email: string | undefined,
    ) => {
      if (!token || !email) return { ok: false as const, reason: "invitation_required" };
      const invite = await authStore.getInvitationByTokenHash(sha256Hex(token));
      if (!invite) return { ok: false as const, reason: "invitation_invalid" };
      if (invite.acceptedAt) return { ok: false as const, reason: "invitation_used" };
      if (invite.revokedAt) return { ok: false as const, reason: "invitation_revoked" };
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
        return { ok: false as const, reason: "invitation_expired" };
      }
      if (invite.email.toLowerCase() !== email.toLowerCase()) {
        return { ok: false as const, reason: "invitation_email_mismatch" };
      }
      return { ok: true as const, invite };
    };

    const pendingInvites = new Map<string, string>();
    const inviteForContext = async (ctx: unknown, email?: string) => {
      if (email) {
        const remembered = pendingInvites.get(email.toLowerCase());
        if (remembered) {
          const result = await validateInviteForEmail(remembered, email);
          if (result.ok) return result;
        }
      }
      const token = inviteTokenFromContext(ctx, email);
      return validateInviteForEmail(token, email);
    };

    const auth = betterAuth({
      appName: "DeepFactory",
      ...(baseURL ? { baseURL } : {}),
      basePath: "/api/auth",
      secret,
      ...(trustedOrigins.length > 0 ? { trustedOrigins } : {}),
      plugins: [
        organization({
          teams: { enabled: true },
          invitationExpiresIn: 48 * 60 * 60,
        }),
      ],
      database: drizzleAdapter(handle.db as never, {
        provider: handle.provider,
        schema: handle.schema,
        transaction: false,
      }),
      emailAndPassword: {
        enabled: true,
        minPasswordLength: 8,
        maxPasswordLength: 256,
      },
      socialProviders: {
        ...(resolved.google?.clientId && resolved.google.clientSecret
          ? {
              google: {
                clientId: resolved.google.clientId,
                clientSecret: resolved.google.clientSecret,
              },
            }
          : {}),
        ...(resolved.github?.clientId && resolved.github.clientSecret
          ? {
              github: {
                clientId: resolved.github.clientId,
                clientSecret: resolved.github.clientSecret,
              },
            }
          : {}),
      },
      session: {
        expiresIn: resolved.sessionTtlSec,
        updateAge: 24 * 60 * 60,
      },
      user: {
        additionalFields: {
          role: {
            type: "string",
            required: false,
            defaultValue: "member",
            input: false,
          },
          disabled: {
            type: "boolean",
            required: false,
            defaultValue: false,
            input: false,
          },
        },
        validateUserInfo: async ({ user, source }, ctx) => {
          const email = typeof user.email === "string" ? user.email.toLowerCase() : undefined;
          if (source.action === "sign-in") {
            if (email) {
              const existing = await authStore.getUserByEmail(email);
              if (existing?.disabled) {
                return { error: "account_disabled", errorDescription: "This account has been disabled." };
              }
            }
            return;
          }
          if (source.action === "link-account") return;
          const users = await authStore.countUsers();
          if (users === 0) return;
          const invite = await inviteForContext(ctx, email);
          if (!invite.ok) {
            return {
              error: invite.reason,
              errorDescription:
                invite.reason === "invitation_email_mismatch"
                  ? "This invitation is for a different email address."
                  : invite.reason === "invitation_expired"
                    ? "This invitation has expired."
                    : invite.reason === "invitation_used"
                      ? "This invitation has already been used."
                      : invite.reason === "invitation_revoked"
                        ? "This invitation was revoked."
                        : "Registration is invitation-only. Ask an instance admin for an invite link.",
            };
          }
        },
      },
      databaseHooks: {
        user: {
          create: {
            before: async (user, ctx) => {
              const email = typeof user.email === "string" ? user.email.toLowerCase() : "";
              const users = await authStore.countUsers();
              let role: AccountRole = "admin";
              if (users > 0) {
                const invite = await inviteForContext(ctx, email);
                if (!invite.ok) return false;
                role = invite.invite.scope === "instance" && invite.invite.role === "admin"
                  ? "admin"
                  : "member";
                const token = inviteTokenFromContext(ctx, email);
                if (token) pendingInvites.set(email, token);
              }
              return {
                data: {
                  ...user,
                  role,
                  disabled: false,
                },
              };
            },
            after: async (user, ctx) => {
              const email = typeof user.email === "string" ? user.email.toLowerCase() : "";
              const token = inviteTokenFromContext(ctx, email) ?? pendingInvites.get(email);
              pendingInvites.delete(email);
              let acceptedInvite = null as Awaited<ReturnType<typeof authStore.getInvitationByTokenHash>>;
              if (token) {
                const invite = await authStore.getInvitationByTokenHash(sha256Hex(token));
                if (
                  invite &&
                  invite.email.toLowerCase() === email &&
                  (!invite.expiresAt || Date.parse(invite.expiresAt) > Date.now())
                ) {
                  const accepted = await authStore.acceptInvitation(invite.id, user.id, new Date().toISOString());
                  if (accepted) acceptedInvite = invite;
                }
              }
              try {
                if (acceptedInvite) await tenancy.applyInvitation(acceptedInvite, user.id);
              } catch (err) {
                console.warn(`[tenancy] failed to apply invitation ${acceptedInvite?.id}: ${err instanceof Error ? err.message : String(err)}`);
              }
              try {
                await tenancy.ensurePersonalWorkspace(user.id);
                await tenancy.ensureReady();
              } catch (err) {
                console.warn(`[tenancy] failed to bootstrap tenancy for ${user.id}: ${err instanceof Error ? err.message : String(err)}`);
              }
            },
          },
        },
        session: {
          create: {
            before: async (session) => {
              const userId = (session as { userId?: string }).userId;
              if (!userId) return false;
              const user = await authStore.getUser(userId);
              if (!user || user.disabled) return false;
              return;
            },
          },
        },
      },
      advanced: {
        ...(resolved.secureCookie !== undefined ? { useSecureCookies: resolved.secureCookie } : {}),
        trustedProxyHeaders: true,
        defaultCookieAttributes: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
        },
      },
    });

    return auth as unknown as Awaited<ReturnType<typeof betterAuth>>;
  };

  const getAuth = () => {
    authPromise ??= initAuth();
    return authPromise;
  };

  const principalMemberships = async (userId: string) => {
    try {
      await tenancy.ensureReady();
      await tenancy.ensurePersonalWorkspace(userId);
      const memberships = await tenancy.getMemberships(userId);
      return {
        orgMemberships: memberships.organizations,
        teamMemberships: memberships.teams,
        workspaceMemberships: memberships.workspaces,
      };
    } catch {
      return { orgMemberships: [], teamMemberships: [], workspaceMemberships: [] };
    }
  };

  const service: AccountsService = {
    tenancy,
    enabled: resolved.enabled,
    config: resolved,
    providers() {
      return {
        emailPassword: true,
        google: Boolean(resolved.google?.clientId && resolved.google.clientSecret),
        github: Boolean(resolved.github?.clientId && resolved.github.clientSecret),
      };
    },
    async bootstrapRequired() {
      return (await authStore.countUsers()) === 0;
    },
    getAuth,
    async handleAuthRequest(req) {
      return (await getAuth()).handler(req);
    },
    async getSession(req) {
      try {
        const auth = await getAuth();
        const result = await auth.api.getSession({ headers: req.headers });
        if (!result?.user) return null;
        const raw = result.user as Record<string, unknown>;
        if (raw.disabled === true) return null;
        const user = mapAuthUserRow({
          id: String(raw.id),
          name: String(raw.name ?? ""),
          email: String(raw.email ?? ""),
          emailVerified: Boolean(raw.emailVerified),
          ...(raw.image ? { image: String(raw.image) } : {}),
          role:
            raw.role === "admin"
              ? "admin"
              : raw.role === "viewer"
                ? "viewer"
                : raw.role === "operator"
                  ? "operator"
                  : "member",
          disabled: Boolean(raw.disabled),
          createdAt: new Date(raw.createdAt as string | number | Date).toISOString(),
          updatedAt: new Date(raw.updatedAt as string | number | Date).toISOString(),
        });
        if (user.disabled) return null;
        return { user, sessionId: String(result.session.id) };
      } catch {
        return null;
      }
    },
    async resolvePrincipal(req) {
      const authHeader = req.headers.get("authorization") ?? "";
      const candidates: Array<{ key: string; method: AuthenticatedPrincipal["method"] }> = [];
      if (authHeader.toLowerCase().startsWith("bearer ")) {
        candidates.push({ key: authHeader.slice(7).trim(), method: "bearer" });
      }
      const apiKeyHeader = req.headers.get("x-api-key")?.trim();
      if (apiKeyHeader) candidates.push({ key: apiKeyHeader, method: "api-key" });
      const url = new URL(req.url);
      const isSse = req.method.toUpperCase() === "GET" &&
        (url.pathname.endsWith("/stream") || (req.headers.get("accept") ?? "").includes("text/event-stream"));
      if (isSse) {
        const queryToken = url.searchParams.get("token")?.trim();
        if (queryToken) candidates.push({ key: queryToken, method: "query-token" });
      }
      for (const candidate of candidates) {
        if (!candidate.key) continue;
        const record = await authStore.findPersonalApiKeyByHash(sha256Hex(candidate.key));
        if (!record) continue;
        if (record.revokedAt) continue;
        if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) continue;
        const user = await authStore.getUser(record.userId);
        if (!user || user.disabled) continue;
        await authStore.touchPersonalApiKey(record.id, new Date().toISOString()).catch(() => {});
        const role: AuthRole = user.role;
        const memberships = await principalMemberships(user.id);
        return {
          user: user.name || user.email,
          userId: user.id,
          name: user.name,
          email: user.email,
          role,
          isAdmin: role === "admin",
          method: candidate.method,
          ...memberships,
        };
      }
      const session = await service.getSession(req);
      if (session) {
        const role: AuthRole = session.user.role;
        const memberships = await principalMemberships(session.user.id);
        return {
          user: session.user.name || session.user.email,
          userId: session.user.id,
          name: session.user.name,
          email: session.user.email,
          role,
          isAdmin: role === "admin",
          method: "session-cookie",
          ...memberships,
        };
      }
      return null;
    },
    async listSessions(req) {
      const session = await service.getSession(req);
      if (!session) return [];
      const auth = await getAuth();
      const result = await auth.api.listSessions({ headers: req.headers });
      const rows = Array.isArray(result) ? result : [];
      return rows.map((row) => {
        const rec = row as unknown as {
          id: string;
          createdAt: string | Date;
          expiresAt: string | Date;
          ipAddress?: string | null;
          userAgent?: string | null;
        };
        return {
          id: String(rec.id),
          createdAt: new Date(rec.createdAt).toISOString(),
          expiresAt: new Date(rec.expiresAt).toISOString(),
          ...(rec.ipAddress ? { ipAddress: rec.ipAddress } : {}),
          ...(rec.userAgent ? { userAgent: rec.userAgent } : {}),
          current: String(rec.id) === session.sessionId,
        };
      });
    },
    async revokeSession(req, sessionId) {
      const session = await service.getSession(req);
      if (!session) return false;
      const auth = await getAuth();
      try {
        const listed = await auth.api.listSessions({ headers: req.headers });
        const rows = Array.isArray(listed) ? listed : [];
        const match = rows.find((row) => String((row as { id?: unknown }).id) === sessionId) as
          | { token?: string }
          | undefined;
        if (!match?.token) return false;
        await auth.api.revokeSession({ headers: req.headers, body: { token: match.token } });
        return true;
      } catch {
        return false;
      }
    },
    async listUsers() {
      return (await authStore.listUsers()).map((user) => mapAuthUserRow(user));
    },
    async updateUser(id, patch, actorId) {
      const existing = await authStore.getUser(id);
      if (!existing) throw new Error("User not found.");
      if (actorId && id === actorId && (patch.disabled === true || (patch.role !== undefined && patch.role !== "admin"))) {
        throw new Error("You cannot disable or demote your own account.");
      }
      if (existing.role === "admin" && (patch.role === "member" || patch.disabled === true)) {
        const admins = (await authStore.listUsers()).filter((u) => u.role === "admin" && !u.disabled);
        if (admins.length <= 1) throw new Error("At least one active instance admin is required.");
      }
      const updated = await authStore.updateAuthUser(id, patch);
      if (!updated) throw new Error("User not found.");
      return mapAuthUserRow(updated);
    },
    async deleteUser(id, actorId) {
      const existing = await authStore.getUser(id);
      if (!existing) throw new Error("User not found.");
      if (actorId && id === actorId) throw new Error("You cannot remove your own account.");
      if (existing.role === "admin" && !existing.disabled) {
        const admins = (await authStore.listUsers()).filter((u) => u.role === "admin" && !u.disabled);
        if (admins.length <= 1) throw new Error("At least one active instance admin is required.");
      }
      const removed = await authStore.deleteAuthUser(id);
      if (!removed) throw new Error("User not found.");
    },
    async listInvitations() {
      return (await authStore.listInvitations()).map(publicInvitation);
    },
    async createInvitation(input, invitedBy) {
      const email = input.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error("A valid email address is required.");
      }
      const scope: InvitationScope = input.scope ?? "instance";
      let role: string;
      if (scope === "instance") {
        role = input.role === "admin" ? "admin" : input.role === undefined ? "member" : input.role === "member" ? "member" : "";
        if (!role) throw new Error("Instance invitation role must be 'admin' or 'member'.");
      } else if (scope === "organization") {
        role = input.role ?? "member";
        if (!isOrganizationRole(role)) throw new Error("Organization invitation role must be 'owner', 'admin' or 'member'.");
        if (!input.organizationId) throw new Error("Field 'organizationId' is required for organization invitations.");
      } else if (scope === "team") {
        role = input.role ?? "member";
        if (!isTeamRole(role)) throw new Error("Team invitation role must be 'admin' or 'member'.");
        if (!input.teamId) throw new Error("Field 'teamId' is required for team invitations.");
      } else if (scope === "workspace") {
        role = input.role ?? "viewer";
        if (!isWorkspaceRole(role)) throw new Error("Workspace invitation role must be 'owner', 'editor' or 'viewer'.");
        if (!input.workspaceId) throw new Error("Field 'workspaceId' is required for workspace invitations.");
      } else {
        throw new Error("Invitation scope must be 'instance', 'organization', 'team' or 'workspace'.");
      }
      let expiresAt: string | undefined;
      if (typeof input.expiresInHours === "number" && Number.isFinite(input.expiresInHours) && input.expiresInHours > 0) {
        expiresAt = new Date(Date.now() + input.expiresInHours * 60 * 60 * 1000).toISOString();
      }
      const token = newInviteToken();
      const inv = await authStore.createInvitation({
        email,
        role,
        scope,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        ...(input.teamId ? { teamId: input.teamId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        tokenHash: sha256Hex(token),
        ...(invitedBy ? { invitedBy } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      return {
        ...publicInvitation(inv),
        token,
        inviteUrl: `/invite/${encodeURIComponent(token)}`,
      };
    },
    async revokeInvitation(id) {
      return authStore.revokeInvitation(id, new Date().toISOString());
    },
    async regenerateInvitation(id, expiresInHours) {
      const existing = await authStore.getInvitation(id);
      if (!existing || existing.acceptedAt || existing.revokedAt) return null;
      const token = newInviteToken();
      let expiresAt = existing.expiresAt;
      if (typeof expiresInHours === "number" && Number.isFinite(expiresInHours) && expiresInHours > 0) {
        expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();
      }
      const updated = await authStore.updateInvitationToken(id, sha256Hex(token), expiresAt);
      if (!updated) return null;
      return {
        ...publicInvitation(updated),
        token,
        inviteUrl: `/invite/${encodeURIComponent(token)}`,
      };
    },
    async inspectInvitation(token) {
      const raw = token.trim();
      if (!raw) return { valid: false, reason: "invitation_invalid" };
      const invite = await authStore.getInvitationByTokenHash(sha256Hex(raw));
      if (!invite) return { valid: false, reason: "invitation_invalid" };
      if (invite.acceptedAt) return { valid: false, reason: "invitation_used" };
      if (invite.revokedAt) return { valid: false, reason: "invitation_revoked" };
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
        return { valid: false, reason: "invitation_expired" };
      }
      return {
        valid: true,
        email: invite.email,
        role: invite.role,
        scope: invite.scope ?? "instance",
        ...(invite.organizationId ? { organizationId: invite.organizationId } : {}),
        ...(invite.teamId ? { teamId: invite.teamId } : {}),
        ...(invite.workspaceId ? { workspaceId: invite.workspaceId } : {}),
      };
    },
    async claimInvitationToken(token) {
      return service.inspectInvitation(token);
    },
    async listPersonalApiKeys(userId) {
      return (await authStore.listPersonalApiKeys(userId)).map(publicPersonalKey);
    },
    async createPersonalApiKey(userId, name) {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("A key name is required.");
      if (trimmed.length > 100) throw new Error("Key name is too long.");
      const key = newPersonalKey();
      const record = await authStore.createPersonalApiKey({
        userId,
        name: trimmed,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 14),
      });
      return { ...publicPersonalKey(record), key };
    },
    async revokePersonalApiKey(userId, id) {
      return authStore.revokePersonalApiKey(id, userId, new Date().toISOString());
    },
  };
  return service;
}
