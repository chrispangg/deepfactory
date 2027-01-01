"use client";

import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  api,
  type AccountApiKey,
  type AccountSession,
  type AuthMeResponse,
} from "@/lib/api-client";
import { ACCESS_ROUTE, ADMIN_ROUTES } from "@/lib/control-plane-routes";
import type { FactoryResponse, FactorySummaryItem } from "@/types/api";

const ROLE_SUMMARIES: Record<string, string> = {
  admin: "Admin. You can run agents, approve gates, run benchmarks, manage users and invitations, providers, repo secrets and the server factory.",
  member: "Member. You can run agents, approve gates, use benchmarks and manage your own personal API keys.",
  operator: "Member. You can run agents, approve gates, use benchmarks and manage your own personal API keys.",
  viewer: "Viewer. You can see runs and reports, but not start work or change settings.",
  owner:
    "Factory owner. You can manage factory settings, message the Factory Manager, manage Tasks, Runs, and the Factory Library, and answer gates.",
  manager:
    "Factory manager. You can message the Factory Manager and manage Tasks, Runs, and the Factory Library, but not change factory settings or answer gates.",
  approver:
    "Factory approver. You can read this factory and answer human approval gates, but not start work or change settings.",
};

function roleSummary(role: string, scoped: boolean): string {
  if (scoped && role === "viewer") {
    return "Factory viewer. You can read this factory, but not start work or change settings.";
  }
  return ROLE_SUMMARIES[role] ?? `Role: ${role}.`;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 border-t border-border py-3 text-sm sm:flex-row sm:gap-6">
      <dt className="shrink-0 font-mono text-xs text-muted-foreground sm:w-44">{label}</dt>
      <dd className="min-w-0 break-words font-mono text-xs text-foreground">{children}</dd>
    </div>
  );
}

function formatDate(value?: string): string {
  if (!value) return "Never";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

export interface AccountViewProps {
  isSampleMode: boolean;
  authState: AuthMeResponse | null;
  loggingOut: boolean;
  handleLogout: () => Promise<void>;
  factoryData: FactoryResponse | null;
  workspaces?: FactorySummaryItem[];
  stateStoreName: string;
  sseConnected: boolean;
  onNotice: (message: string) => void;
}

export function AccountView({
  isSampleMode,
  authState,
  loggingOut,
  handleLogout,
  factoryData,
  workspaces = [],
  stateStoreName,
  sseConnected,
  onNotice,
}: AccountViewProps) {
  const authenticated = Boolean(authState?.authenticated && !isSampleMode);
  const user = authState?.authenticated ? authState : null;
  const displayName = user?.name || user?.email || user?.user || null;
  const scopedFactories = authState?.factories ?? [];

  const [apiKeys, setApiKeys] = useState<AccountApiKey[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [creatingKey, setCreatingKey] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<AccountSession[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const refreshKeys = useCallback(async () => {
    if (!authenticated) return;
    setLoadingKeys(true);
    try {
      const res = await api.listApiKeys();
      setApiKeys(res.apiKeys);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load personal API keys.");
    } finally {
      setLoadingKeys(false);
    }
  }, [authenticated]);

  const refreshSessions = useCallback(async () => {
    if (!authenticated) return;
    setLoadingSessions(true);
    try {
      const res = await api.listSessions();
      setSessions(res.sessions);
    } catch {
      // Sessions are optional; older servers may not expose the endpoint.
    } finally {
      setLoadingSessions(false);
    }
  }, [authenticated]);

  useEffect(() => {
    void refreshKeys();
    void refreshSessions();
  }, [refreshKeys, refreshSessions]);

  const createKey = async () => {
    const trimmed = keyName.trim();
    if (!trimmed) {
      setError("Give the key a name, such as CLI or CI.");
      return;
    }
    setCreatingKey(true);
    setError(null);
    setCopied(false);
    try {
      const created = await api.createApiKey(trimmed);
      setNewKey(created.key);
      setKeyName("");
      await refreshKeys();
      onNotice(`Created personal API key "${trimmed}". Copy it now; it won't be shown again.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the API key.");
    } finally {
      setCreatingKey(false);
    }
  };

  const revokeKey = async (id: string) => {
    setRevokingId(id);
    setError(null);
    try {
      await api.revokeApiKey(id);
      await refreshKeys();
      onNotice("Personal API key revoked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke the API key.");
    } finally {
      setRevokingId(null);
    }
  };

  const revokeSession = async (id: string) => {
    setRevokingSessionId(id);
    setError(null);
    try {
      await api.revokeSession(id);
      await refreshSessions();
      onNotice("Session revoked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke the session.");
    } finally {
      setRevokingSessionId(null);
    }
  };

  const copyNewKey = async () => {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy failed. Select the key and copy it manually.");
    }
  };

  const changePassword = async () => {
    if (!currentPassword || newPassword.length < 8) {
      setPasswordError("Enter your current password and a new password of at least 8 characters.");
      return;
    }
    setChangingPassword(true);
    setPasswordError(null);
    setPasswordNotice(null);
    try {
      await api.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      setCurrentPassword("");
      setNewPassword("");
      setPasswordNotice("Password updated.");
      await refreshSessions();
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : "Could not change the password.");
    } finally {
      setChangingPassword(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-10 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <section>
          <h1 className="font-display text-[32px] text-foreground">Account</h1>
          {user ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
              <div className="space-y-1">
                <p className="font-mono text-sm font-medium text-foreground">{displayName}</p>
                {user.email && user.email !== displayName && (
                  <p className="font-mono text-xs text-muted-foreground">{user.email}</p>
                )}
                {authState?.role && (
                  <div className="space-y-1">
                    <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
                      {roleSummary(authState.role, scopedFactories.length > 0)}
                    </p>
                    {scopedFactories.length > 0 && (
                      <p className="font-mono text-xs text-muted-foreground">
                        Factory scope: {scopedFactories.join(", ")}
                      </p>
                    )}
                  </div>
                )}
              </div>
              <Button variant="outline" disabled={loggingOut} onClick={() => void handleLogout()}>
                {loggingOut ? <Loader2 className="animate-spin" /> : <LogOut />}
                Sign out
              </Button>
            </div>
          ) : (
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">
              {isSampleMode
                ? "No account — you're browsing read-only sample data."
                : "Sign-in is off. Anyone who can reach this server can use everything on it."}{" "}
              <Link
                href="/docs/self-hosting/security-and-networking"
                className="text-signal-text underline underline-offset-4 hover:text-foreground"
              >
                {isSampleMode ? "Read about sign-in and roles" : "Turn on sign-in"}
              </Link>
            </p>
          )}
        </section>

        {authenticated && (
          <>
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  Access
                </h2>
                <Button asChild variant="outline" size="sm" className="h-7 font-mono text-[11px]">
                  <Link href={ACCESS_ROUTE}>Factories &amp; access</Link>
                </Button>
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded-md border border-border p-3">
                  <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                    Organizations
                  </p>
                  <p className="mt-1 font-mono text-sm text-foreground">
                    {Object.entries(authState?.organizationRoles ?? {}).length}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {Object.entries(authState?.organizationRoles ?? {}).map(([id, role]) => (
                      <Badge key={id} variant="outline" className="font-mono text-[10px]">
                        {id} · {role}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="rounded-md border border-border p-3">
                  <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                    Teams
                  </p>
                  <p className="mt-1 font-mono text-sm text-foreground">
                    {Object.entries(authState?.teamRoles ?? {}).length}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {Object.entries(authState?.teamRoles ?? {}).map(([id, role]) => (
                      <Badge key={id} variant="outline" className="font-mono text-[10px]">
                        {id} · {role}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="rounded-md border border-border p-3">
                  <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                    Factories
                  </p>
                  <p className="mt-1 font-mono text-sm text-foreground">
                    {(workspaces.length > 0
                      ? workspaces
                      : Object.keys(authState?.factoryRoles ?? {}).map((id) => ({ factory: { id } }))
                    ).length}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {workspaces.length > 0 ? (
                      workspaces.map(({ factory }) => {
                        const role =
                          authState?.factoryRoles?.[factory.id] ??
                          (factory.ownerUserId && factory.ownerUserId === authState?.userId
                            ? "owner"
                            : null);
                        return (
                          <Badge key={factory.id} variant="outline" className="font-mono text-[10px]">
                            {factory.name}
                            {factory.kind === "private" ? " · private" : ""}
                            {role ? ` · ${role}` : ""}
                          </Badge>
                        );
                      })
                    ) : Object.entries(authState?.factoryRoles ?? {}).length > 0 ? (
                      Object.entries(authState?.factoryRoles ?? {}).map(([id, role]) => (
                        <Badge key={id} variant="outline" className="font-mono text-[10px]">
                          {id} · {role}
                        </Badge>
                      ))
                    ) : (
                      <p className="font-mono text-[10px] text-muted-foreground">
                        No Factories yet — create a private Factory under Factories &amp; access.
                      </p>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="ghost" size="sm" className="h-7 font-mono text-[11px]">
                  <Link href={ADMIN_ROUTES.factory}>Server factory</Link>
                </Button>
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  Personal API keys
                </h2>
                <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                  For the <code className="font-mono">deepfactory</code> CLI or REST API
                  (<code className="font-mono">Authorization: Bearer &lt;key&gt;</code> or{" "}
                  <code className="font-mono">X-API-Key</code>).
                </p>
                <details className="mt-1 text-[11px] text-muted-foreground">
                  <summary className="w-fit cursor-pointer outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal">
                    Key details
                  </summary>
                  <p className="mt-1 max-w-2xl">
                    Keys act as your own account and permissions. They are hashed at rest and shown
                    only once when created.
                  </p>
                </details>
              </div>

              <Card className="border-border bg-card">
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 font-mono text-sm">
                    <Plus className="h-4 w-4 text-signal-text" />
                    Create a personal API key
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      aria-label="New API key name"
                      placeholder="CLI on laptop, CI pipeline, …"
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      disabled={creatingKey}
                      className="h-9 flex-1 text-sm"
                    />
                    <Button
                      type="button"
                      disabled={creatingKey}
                      onClick={() => void createKey()}
                      className="h-9 text-xs"
                    >
                      {creatingKey ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <KeyRound className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      Create key
                    </Button>
                  </div>

                  {newKey && (
                    <div
                      role="status"
                      className="space-y-2 rounded-md border border-status-ok/40 bg-status-ok-surface p-3"
                    >
                      <div className="flex items-start gap-2 text-xs text-foreground">
                        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-ok" />
                        <span>
                          Copy this key now; it won't be shown again.
                        </span>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <code
                          data-testid="new-api-key"
                          className="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground"
                        >
                          {newKey}
                        </code>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void copyNewKey()}
                          className="text-xs"
                        >
                          {copied ? (
                            <Check className="mr-1.5 h-3.5 w-3.5" />
                          ) : (
                            <Copy className="mr-1.5 h-3.5 w-3.5" />
                          )}
                          {copied ? "Copied" : "Copy"}
                        </Button>
                      </div>
                    </div>
                  )}

                  {error && (
                    <div className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{error}</span>
                    </div>
                  )}
                </CardContent>
              </Card>

              <div className="overflow-hidden rounded-md border border-border">
                <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-2">
                  <span className="font-mono text-xs font-medium text-foreground">Your keys</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void refreshKeys()}
                    disabled={loadingKeys}
                    className="h-7 text-[11px]"
                  >
                    {loadingKeys && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                    Refresh
                  </Button>
                </div>
                {apiKeys.length === 0 ? (
                  <p className="px-3 py-4 text-xs text-muted-foreground">
                    {loadingKeys ? "Loading keys…" : "No personal API keys yet."}
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {apiKeys.map((key) => (
                      <li
                        key={key.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-medium text-foreground">
                              {key.name}
                            </span>
                            <code className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {key.keyPrefix}…
                            </code>
                            {key.revokedAt && <Badge variant="outline">Revoked</Badge>}
                          </div>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            Created {formatDate(key.createdAt)} · Last used {formatDate(key.lastUsedAt)}
                          </p>
                        </div>
                        {!key.revokedAt && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={revokingId === key.id}
                            onClick={() => void revokeKey(key.id)}
                            className="h-7 text-[11px]"
                          >
                            {revokingId === key.id ? (
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="mr-1 h-3 w-3" />
                            )}
                            Revoke
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section className="space-y-3">
              <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                Active sessions
              </h2>
              <div className="overflow-hidden rounded-md border border-border">
                {sessions.length === 0 ? (
                  <p className="px-3 py-4 text-xs text-muted-foreground">
                    {loadingSessions ? "Loading sessions…" : "No active sessions listed."}
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {sessions.map((session) => (
                      <li
                        key={session.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs text-foreground">
                              {session.userAgent || "Unknown device"}
                            </span>
                            {session.current && <Badge variant="outline">This device</Badge>}
                          </div>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {session.ipAddress || "unknown IP"} · started {formatDate(session.createdAt)} ·
                            expires {formatDate(session.expiresAt)}
                          </p>
                        </div>
                        {!session.current && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={revokingSessionId === session.id}
                            onClick={() => void revokeSession(session.id)}
                            className="h-7 text-[11px]"
                          >
                            {revokingSessionId === session.id ? (
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="mr-1 h-3 w-3" />
                            )}
                            Revoke
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section className="space-y-3">
              <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                Change password
              </h2>
              <div className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-2">
                <Input
                  aria-label="Current password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Current password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  disabled={changingPassword}
                  className="h-9 text-sm"
                />
                <Input
                  aria-label="New password"
                  type="password"
                  autoComplete="new-password"
                  placeholder="New password (8+ characters)"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  disabled={changingPassword}
                  className="h-9 text-sm"
                />
                <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={changingPassword}
                    onClick={() => void changePassword()}
                    className="h-8 text-xs"
                  >
                    {changingPassword && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                    Update password
                  </Button>
                  {passwordNotice && (
                    <span className="font-mono text-xs text-status-ok">{passwordNotice}</span>
                  )}
                  {passwordError && (
                    <span className="font-mono text-xs text-status-fail">{passwordError}</span>
                  )}
                </div>
              </div>
            </section>
          </>
        )}

        <section>
          <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            This server
          </h2>
          <dl className="border-b border-border">
            <DetailRow label="Factory">{factoryData?.factory.name}</DetailRow>
            <DetailRow label="Open Factory Spec">v{factoryData?.factory.schemaVersion}</DetailRow>
            <DetailRow label="Database">{stateStoreName}</DetailRow>
            <DetailRow label="Live updates">
              {isSampleMode ? "Off for sample data" : sseConnected ? "Connected" : "Reconnecting"}
            </DetailRow>
          </dl>
        </section>
      </div>
    </div>
  );
}
