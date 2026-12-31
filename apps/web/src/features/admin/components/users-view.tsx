"use client";

import {
  AlertCircle,
  Building2,
  Check,
  Copy,
  Loader2,
  MailPlus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  api,
  type AdminInvitationRecord,
  type AdminUserRecord,
} from "@/lib/api-client";
import { ACCESS_ROUTE } from "@/lib/control-plane-routes";

interface UsersViewProps {
  isSampleMode: boolean;
  isAdmin: boolean;
  currentUserId?: string | null;
  onNotice: (message: string) => void;
}

function formatDate(value?: string): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function statusBadge(status: AdminInvitationRecord["status"]) {
  switch (status) {
    case "accepted":
      return <Badge variant="outline">Accepted</Badge>;
    case "revoked":
      return <Badge variant="outline">Revoked</Badge>;
    case "expired":
      return <Badge variant="outline">Expired</Badge>;
    default:
      return <Badge variant="outline">Pending</Badge>;
  }
}

export function UsersView({ isSampleMode, isAdmin, currentUserId, onNotice }: UsersViewProps) {
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [invitations, setInvitations] = useState<AdminInvitationRecord[]>([]);
  const [scopedInvitations, setScopedInvitations] = useState<AdminInvitationRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [inviteExpiry, setInviteExpiry] = useState("168");
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [freshInvite, setFreshInvite] = useState<{ url: string; email: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (isSampleMode || !isAdmin) return;
    setLoading(true);
    setError(null);
    try {
      const [usersRes, invitesRes, scopedRes] = await Promise.all([
        api.listUsers(),
        api.listInvitations(),
        api.listScopedInvitations().catch(() => ({ invitations: [] })),
      ]);
      setUsers(usersRes.users);
      setInvitations(invitesRes.invitations);
      setScopedInvitations(scopedRes.invitations);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load users.");
    } finally {
      setLoading(false);
    }
  }, [isAdmin, isSampleMode]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy failed. Select the link and copy it manually.");
    }
  };

  const createInvite = async () => {
    const email = inviteEmail.trim();
    if (!email) {
      setError("Enter the email address to invite.");
      return;
    }
    setCreatingInvite(true);
    setError(null);
    try {
      const expiry = Number(inviteExpiry);
      const res = await api.createInvitation({
        email,
        role: inviteRole,
        ...(Number.isFinite(expiry) && expiry > 0 ? { expiresInHours: expiry } : {}),
      });
      const url = `${window.location.origin}${res.inviteUrl}`;
      setFreshInvite({ url, email });
      setCopied(false);
      setInviteEmail("");
      await refresh();
      onNotice(`Invitation created for ${email}. Copy the link and send it to them.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the invitation.");
    } finally {
      setCreatingInvite(false);
    }
  };

  const regenerate = async (id: string, email: string) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await api.regenerateInvitation(id);
      const url = `${window.location.origin}${res.inviteUrl}`;
      setFreshInvite({ url, email });
      setCopied(false);
      await refresh();
      onNotice(`New invite link generated for ${email}. Previous link no longer works.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not regenerate the invite.");
    } finally {
      setBusyId(null);
    }
  };

  const revokeInvite = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await api.revokeInvitation(id);
      await refresh();
      onNotice("Invitation revoked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke the invitation.");
    } finally {
      setBusyId(null);
    }
  };

  const updateUser = async (
    id: string,
    patch: { role?: "admin" | "member"; disabled?: boolean },
  ) => {
    setBusyId(id);
    setError(null);
    try {
      await api.updateUser(id, patch);
      await refresh();
      onNotice("User updated.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the user.");
    } finally {
      setBusyId(null);
    }
  };

  const removeUser = async (id: string, email: string) => {
    if (!window.confirm(`Remove ${email}? Their sessions and personal API keys will stop working.`)) {
      return;
    }
    setBusyId(id);
    setError(null);
    try {
      await api.deleteUser(id);
      await refresh();
      onNotice(`Removed ${email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the user.");
    } finally {
      setBusyId(null);
    }
  };

  if (isSampleMode) {
    return (
      <div className="mx-auto max-w-3xl p-4 sm:p-6">
        <h1 className="font-display text-[32px] text-foreground">Users</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          User and invitation management is available on a live server.
        </p>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="mx-auto max-w-3xl p-4 sm:p-6">
        <h1 className="font-display text-[32px] text-foreground">Users</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Only instance admins can manage users and invitations.
        </p>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-8 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <section className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-[32px] text-foreground">Users</h1>
            <p className="mt-1 font-mono text-[11px] text-muted-foreground">
              Accounts · instance roles · Factories &amp; access
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm" className="h-8 text-xs">
              <Link href={ACCESS_ROUTE}>
                <Building2 className="mr-1.5 h-3.5 w-3.5" />
                Factories &amp; access
              </Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void refresh()}
              disabled={loading}
              className="h-8 text-xs"
            >
              {loading ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Refresh
            </Button>
          </div>
        </section>

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <section>
          <Card className="border-border bg-card">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 font-mono text-sm">
                <UserPlus className="h-4 w-4 text-signal-text" />
                Invite a user
              </CardTitle>
              <CardDescription className="text-xs">
                Create a one-time link. The invitee signs up with email/password or OAuth using
                exactly this email address.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-[1fr_140px_160px_auto]">
                <Input
                  aria-label="Invite email"
                  type="email"
                  placeholder="teammate@company.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  disabled={creatingInvite}
                  className="h-9 text-sm"
                />
                <select
                  aria-label="Invite role"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as "member" | "admin")}
                  disabled={creatingInvite}
                  className="h-9 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground"
                >
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
                <select
                  aria-label="Invite expiry"
                  value={inviteExpiry}
                  onChange={(e) => setInviteExpiry(e.target.value)}
                  disabled={creatingInvite}
                  className="h-9 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground"
                >
                  <option value="24">Expires in 24 hours</option>
                  <option value="168">Expires in 7 days</option>
                  <option value="720">Expires in 30 days</option>
                  <option value="">Never expires</option>
                </select>
                <Button
                  type="button"
                  onClick={() => void createInvite()}
                  disabled={creatingInvite}
                  className="h-9 text-xs"
                >
                  {creatingInvite ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <MailPlus className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  Create invite link
                </Button>
              </div>

              {freshInvite && (
                <div
                  role="status"
                  className="space-y-2 rounded-md border border-status-ok/40 bg-status-ok-surface p-3"
                >
                  <div className="flex items-start gap-2 text-xs text-foreground">
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-ok" />
                    <span>
                      One-time invite link for <strong>{freshInvite.email}</strong>. Send it to them;
                      it works until accepted, revoked or expired.
                    </span>
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <code
                      data-testid="invite-link"
                      className="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground"
                    >
                      {freshInvite.url}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void copyLink(freshInvite.url)}
                      className="text-xs"
                    >
                      {copied ? (
                        <Check className="mr-1.5 h-3.5 w-3.5" />
                      ) : (
                        <Copy className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {copied ? "Copied" : "Copy link"}
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </section>

        <section className="space-y-3">
          <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Users ({users.length})
          </h2>
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="border-b border-border bg-muted/30 font-mono text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">User</th>
                  <th className="px-3 py-2 font-medium">Role</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Joined</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {users.map((user) => {
                  const self = user.id === currentUserId;
                  return (
                    <tr key={user.id} className="align-middle">
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-foreground">{user.name}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{user.email}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <select
                          aria-label={`Role for ${user.email}`}
                          value={user.role}
                          disabled={busyId === user.id || self}
                          onChange={(e) =>
                            void updateUser(user.id, {
                              role: e.target.value as "admin" | "member",
                            })
                          }
                          className="h-8 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground disabled:opacity-60"
                        >
                          {user.role === "viewer" && <option value="viewer" disabled>Viewer (legacy)</option>}
                          {user.role === "operator" && <option value="operator" disabled>Operator (legacy)</option>}
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                      </td>
                      <td className="px-3 py-2.5">
                        {user.disabled ? (
                          <Badge variant="outline">Disabled</Badge>
                        ) : (
                          <Badge variant="outline">Active</Badge>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {formatDate(user.createdAt)}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === user.id || self}
                            onClick={() =>
                              void updateUser(user.id, { disabled: !user.disabled })
                            }
                            className="h-7 text-[11px]"
                          >
                            {user.disabled ? (
                              <UserPlus className="mr-1 h-3 w-3" />
                            ) : (
                              <UserMinus className="mr-1 h-3 w-3" />
                            )}
                            {user.disabled ? "Enable" : "Disable"}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === user.id || self}
                            onClick={() => void removeUser(user.id, user.email)}
                            className="h-7 text-[11px]"
                          >
                            <Trash2 className="mr-1 h-3 w-3" />
                            Remove
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {users.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-5 text-muted-foreground">
                      {loading ? "Loading users…" : "No users yet."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Invitations ({invitations.length})
          </h2>
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="border-b border-border bg-muted/30 font-mono text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Email</th>
                  <th className="px-3 py-2 font-medium">Role</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Expires</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {invitations.map((invite) => (
                  <tr key={invite.id}>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-foreground">
                      {invite.email}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] capitalize text-muted-foreground">
                      {invite.role}
                    </td>
                    <td className="px-3 py-2.5">{statusBadge(invite.status)}</td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
                      {invite.status === "accepted"
                        ? `accepted ${formatDate(invite.acceptedAt)}`
                        : invite.expiresAt
                          ? formatDate(invite.expiresAt)
                          : "never"}
                    </td>
                    <td className="px-3 py-2.5">
                      {invite.status === "pending" && (
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === invite.id}
                            onClick={() => void regenerate(invite.id, invite.email)}
                            className="h-7 text-[11px]"
                          >
                            <Copy className="mr-1 h-3 w-3" />
                            New link
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === invite.id}
                            onClick={() => void revokeInvite(invite.id)}
                            className="h-7 text-[11px]"
                          >
                            <Trash2 className="mr-1 h-3 w-3" />
                            Revoke
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
                {invitations.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-5 text-muted-foreground">
                      {loading ? "Loading invitations…" : "No invitations yet."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2">
          <h2 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Scoped invitations ({scopedInvitations.length})
          </h2>
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/30 font-mono text-[10px] text-muted-foreground uppercase">
                <tr>
                  <th className="px-3 py-2 font-medium">Email</th>
                  <th className="px-3 py-2 font-medium">Scope</th>
                  <th className="px-3 py-2 font-medium">Role</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {scopedInvitations.map((invite) => (
                  <tr key={invite.id}>
                    <td className="px-3 py-2 font-mono text-[11px]">{invite.email}</td>
                    <td className="px-3 py-2 font-mono text-[11px] capitalize">
                      {invite.targetType ?? invite.scope ?? "—"} · {invite.targetId ?? "—"}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] capitalize">{invite.role}</td>
                    <td className="px-3 py-2">{statusBadge(invite.status)}</td>
                  </tr>
                ))}
                {scopedInvitations.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-3 py-4 text-muted-foreground">
                      No scoped invitations.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
