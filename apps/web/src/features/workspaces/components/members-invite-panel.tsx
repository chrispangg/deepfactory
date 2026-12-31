"use client";

import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  MailPlus,
  RefreshCw,
  Trash2,
  UserPlus,
} from "lucide-react";
import { useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, type AdminInvitationRecord } from "@/lib/api-client";
import type { WorkspaceInviteCandidate } from "@/types/api";

export type AccessScope = "organization" | "team" | "workspace";

export interface AccessMemberRow {
  userId: string;
  role: string;
  name?: string;
  email?: string;
}

const SELECT_CLASS =
  "h-8 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground outline-none focus-visible:border-signal disabled:opacity-60 [&>option]:bg-popover [&>option]:text-popover-foreground";

function formatDate(value?: string): string {
  if (!value) return "Never";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function statusBadge(status: AdminInvitationRecord["status"]) {
  if (status === "pending") return <Badge variant="outline">Pending</Badge>;
  if (status === "accepted") return <Badge variant="outline">Accepted</Badge>;
  if (status === "revoked") return <Badge variant="outline">Revoked</Badge>;
  return <Badge variant="outline">Expired</Badge>;
}

function scopeCopy(scope: AccessScope): { add: string; invite: string; manage: string; leave: string } {
  switch (scope) {
    case "organization":
      return {
        add: "Add existing user to organization",
        invite: "Invite to organization",
        manage: "Only organization owners and admins can manage organization members.",
        leave: "Leave organization",
      };
    case "team":
      return {
        add: "Add existing user to team",
        invite: "Invite to team",
        manage: "Only team admins and organization admins can manage team members.",
        leave: "Leave team",
      };
    default:
      return {
        add: "Add existing user to workspace",
        invite: "Invite to workspace",
        manage: "Only the workspace owner can manage workspace members and invitations.",
        leave: "Leave workspace",
      };
  }
}

export function MembersInvitePanel({
  scope,
  targetId,
  targetName,
  members,
  invitations,
  roleOptions,
  currentUserId,
  canManage,
  isSampleMode,
  canLeave = false,
  protectedUserId,
  inviteCandidates = [],
  onChanged,
  onNotice,
  onError,
}: {
  scope: AccessScope;
  targetId: string;
  targetName: string;
  members: AccessMemberRow[];
  invitations: AdminInvitationRecord[];
  roleOptions: Array<{ value: string; label: string }>;
  currentUserId?: string | null;
  canManage: boolean;
  isSampleMode: boolean;
  canLeave?: boolean;
  /** Workspace owner / last owner guard; this member cannot be removed from the row. */
  protectedUserId?: string;
  inviteCandidates?: WorkspaceInviteCandidate[];
  onChanged: () => Promise<void>;
  onNotice: (message: string) => void;
  onError: (message: string | null) => void;
}) {
  const copy = scopeCopy(scope);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(
    roleOptions.find((option) => option.value === "member")?.value ??
      roleOptions.find((option) => option.value === "viewer")?.value ??
      roleOptions[0]?.value ??
      "member",
  );
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState(
    roleOptions.find((option) => option.value === "viewer")?.value ??
      roleOptions.find((option) => option.value === "member")?.value ??
      roleOptions[0]?.value ??
      "member",
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [freshInvite, setFreshInvite] = useState<{ id: string; email: string; url: string } | null>(
    null,
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const addEmailId = useId();
  const addRoleId = useId();
  const inviteEmailId = useId();
  const inviteRoleId = useId();

  const reportError = (message: string | null) => {
    setLocalError(message);
    onError(message);
  };

  const copyLink = async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 2_000);
    } catch {
      reportError("Copy failed. Select the link and copy it manually.");
    }
  };

  const fullInviteUrl = (inviteUrl: string) =>
    typeof window === "undefined" ? inviteUrl : `${window.location.origin}${inviteUrl}`;

  const addMember = async () => {
    const trimmed = email.trim();
    if (!trimmed) {
      reportError("Enter the email address of an existing user.");
      return;
    }
    setAdding(true);
    reportError(null);
    try {
      if (scope === "organization") {
        await api.addOrganizationMember(targetId, { email: trimmed, role });
      } else if (scope === "team") {
        await api.addTeamMember(targetId, { email: trimmed, role });
      } else {
        await api.addWorkspaceMember(targetId, { email: trimmed, role: role as never });
      }
      setEmail("");
      onNotice(`Added ${trimmed} to ${targetName}.`);
      await onChanged();
    } catch (err) {
      reportError(
        err instanceof Error
          ? `${err.message} If they do not have an account yet, create an invite link below.`
          : "Could not add the member.",
      );
    } finally {
      setAdding(false);
    }
  };

  const invite = async () => {
    const trimmed = inviteEmail.trim();
    if (!trimmed) {
      reportError("Enter the email address to invite.");
      return;
    }
    setInviting(true);
    reportError(null);
    try {
      const res = await api.createInvitation({
        email: trimmed,
        role: inviteRole,
        scope,
        ...(scope === "organization" ? { organizationId: targetId } : {}),
        ...(scope === "team" ? { teamId: targetId } : {}),
        ...(scope === "workspace" ? { workspaceId: targetId } : {}),
        expiresInHours: 168,
      });
      setFreshInvite({
        id: res.invitation.id,
        email: trimmed,
        url: fullInviteUrl(res.inviteUrl),
      });
      setInviteEmail("");
      onNotice(`Invite link created for ${trimmed}. Copy it and send it to them.`);
      await onChanged();
    } catch (err) {
      reportError(err instanceof Error ? err.message : "Could not create the invitation.");
    } finally {
      setInviting(false);
    }
  };

  const regenerate = async (invite: AdminInvitationRecord) => {
    setBusyId(invite.id);
    reportError(null);
    try {
      const res = await api.regenerateInvitation(invite.id, 168);
      setFreshInvite({
        id: res.invitation.id,
        email: invite.email,
        url: fullInviteUrl(res.inviteUrl),
      });
      onNotice(`New invite link generated for ${invite.email}.`);
      await onChanged();
    } catch (err) {
      reportError(err instanceof Error ? err.message : "Could not regenerate the invite.");
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (invite: AdminInvitationRecord) => {
    setBusyId(invite.id);
    reportError(null);
    try {
      await api.revokeInvitation(invite.id);
      if (freshInvite?.id === invite.id) setFreshInvite(null);
      onNotice(`Revoked invitation for ${invite.email}.`);
      await onChanged();
    } catch (err) {
      reportError(err instanceof Error ? err.message : "Could not revoke the invitation.");
    } finally {
      setBusyId(null);
    }
  };

  const updateRole = async (member: AccessMemberRow, nextRole: string) => {
    setBusyId(member.userId);
    reportError(null);
    try {
      if (scope === "organization") {
        await api.updateOrganizationMember(targetId, member.userId, nextRole);
      } else if (scope === "team") {
        await api.updateTeamMember(targetId, member.userId, nextRole);
      } else {
        await api.updateWorkspaceMember(targetId, member.userId, nextRole as never);
      }
      onNotice(`Updated ${member.email ?? member.name ?? member.userId} to ${nextRole}.`);
      await onChanged();
    } catch (err) {
      reportError(err instanceof Error ? err.message : "Could not update the role.");
    } finally {
      setBusyId(null);
    }
  };

  const removeMember = async (member: AccessMemberRow) => {
    const self = Boolean(currentUserId && member.userId === currentUserId);
    const label = member.email ?? member.name ?? member.userId;
    if (self && !window.confirm(`${copy.leave}? You will lose access until re-added or invited again.`)) {
      return;
    }
    setBusyId(member.userId);
    reportError(null);
    try {
      if (scope === "organization") {
        await api.removeOrganizationMember(targetId, member.userId);
      } else if (scope === "team") {
        await api.removeTeamMember(targetId, member.userId);
      } else {
        await api.removeWorkspaceMember(targetId, member.userId);
      }
      onNotice(self ? `You left ${targetName}.` : `Removed ${label} from ${targetName}.`);
      if (self && scope === "workspace") {
        setLocalError(null);
      }
      await onChanged();
    } catch (err) {
      reportError(err instanceof Error ? err.message : "Could not remove the member.");
    } finally {
      setBusyId(null);
    }
  };

  const pendingCandidates = inviteCandidates.filter(
    (candidate) => !members.some((member) => member.userId === candidate.userId),
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
            Members ({members.length})
          </h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {canManage
              ? `Manage who can access this ${scope}. Roles are enforced by the API.`
              : copy.manage}
          </p>
        </div>
      </div>

      {localError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span>{localError}</span>
        </div>
      )}

      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full min-w-[30rem] text-left text-xs">
          <thead className="border-b border-border bg-muted/30 font-mono text-[10px] text-muted-foreground uppercase">
            <tr>
              <th className="px-3 py-2 font-medium">User</th>
              <th className="px-3 py-2 font-medium">Role</th>
              <th className="px-3 py-2 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {members.map((member) => {
              const self = Boolean(currentUserId && member.userId === currentUserId);
              const protectedRow = Boolean(protectedUserId && member.userId === protectedUserId);
              const disabledRow = isSampleMode || busyId === member.userId;
              return (
                <tr key={member.userId}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-foreground">
                      {member.name ?? member.email ?? member.userId}
                      {self && (
                        <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">(you)</span>
                      )}
                    </div>
                    {member.email && member.email !== member.name && (
                      <div className="font-mono text-[11px] text-muted-foreground">{member.email}</div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      aria-label={`Role for ${member.email ?? member.name ?? member.userId}`}
                      value={member.role}
                      disabled={!canManage || disabledRow}
                      onChange={(e) => void updateRole(member, e.target.value)}
                      className={SELECT_CLASS}
                    >
                      {roleOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                      {!roleOptions.some((option) => option.value === member.role) && (
                        <option value={member.role}>{member.role}</option>
                      )}
                    </select>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {protectedRow ? (
                      <span className="font-mono text-[10px] text-muted-foreground">Owner</span>
                    ) : canManage || (self && canLeave) ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={disabledRow}
                        onClick={() => void removeMember(member)}
                        className="h-7 text-[11px]"
                      >
                        <Trash2 className="mr-1 size-3" aria-hidden />
                        {self ? copy.leave : "Remove"}
                      </Button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {members.length === 0 && (
              <tr>
                <td colSpan={3} className="px-3 py-4 text-muted-foreground">
                  No members yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {canManage && (
        <div className="grid gap-3 rounded-md border border-border bg-muted/20 p-3 lg:grid-cols-2">
          <div className="space-y-2">
            <p className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-foreground">
              <UserPlus className="size-3.5 text-signal-text" aria-hidden />
              {copy.add}
            </p>
            <div className="flex flex-col gap-1.5 sm:flex-row">
              <label htmlFor={addEmailId} className="sr-only">
                Existing member email
              </label>
              <Input
                id={addEmailId}
                type="email"
                aria-label="Existing member email"
                placeholder="existing-user@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={adding || isSampleMode}
                className="h-8 flex-1 font-mono text-xs"
              />
              <label htmlFor={addRoleId} className="sr-only">
                New member role
              </label>
              <select
                id={addRoleId}
                aria-label="New member role"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                disabled={adding || isSampleMode}
                className={SELECT_CLASS}
              >
                {roleOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="sm"
                disabled={adding || isSampleMode}
                onClick={() => void addMember()}
                className="h-8 text-xs"
              >
                {adding && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
                Add
              </Button>
            </div>
            {pendingCandidates.length > 0 && !isSampleMode && (
              <p className="font-mono text-[10px] text-muted-foreground">
                Invite pool: {pendingCandidates.slice(0, 4).map((candidate) => candidate.email).join(", ")}
                {pendingCandidates.length > 4 ? ` +${pendingCandidates.length - 4} more` : ""}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <p className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-foreground">
              <MailPlus className="size-3.5 text-signal-text" aria-hidden />
              {copy.invite}
            </p>
            <div className="flex flex-col gap-1.5 sm:flex-row">
              <label htmlFor={inviteEmailId} className="sr-only">
                Invite email
              </label>
              <Input
                id={inviteEmailId}
                type="email"
                aria-label="Invite email"
                placeholder="new-teammate@company.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                disabled={inviting || isSampleMode}
                className="h-8 flex-1 font-mono text-xs"
              />
              <label htmlFor={inviteRoleId} className="sr-only">
                Invite role
              </label>
              <select
                id={inviteRoleId}
                aria-label="Invite role"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                disabled={inviting || isSampleMode}
                className={SELECT_CLASS}
              >
                {roleOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="sm"
                disabled={inviting || isSampleMode}
                onClick={() => void invite()}
                className="h-8 text-xs"
              >
                {inviting && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
                Create invite link
              </Button>
            </div>
            <p className="font-mono text-[10px] text-muted-foreground">
              One-time link, matched to the invited email and valid for 7 days.
            </p>
          </div>
        </div>
      )}

      {freshInvite && (
        <div
          role="status"
          className="space-y-2 rounded-md border border-status-ok/40 bg-status-ok-surface p-3"
        >
          <p className="text-xs text-foreground">
            One-time invite link for <strong>{freshInvite.email}</strong>. Copy it and send it to them.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <code
              data-testid="workspace-invite-link"
              className="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground"
            >
              {freshInvite.url}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copyLink(freshInvite.id, freshInvite.url)}
              className="text-xs"
            >
              {copiedId === freshInvite.id ? (
                <Check className="mr-1.5 size-3.5" aria-hidden />
              ) : (
                <Copy className="mr-1.5 size-3.5" aria-hidden />
              )}
              {copiedId === freshInvite.id ? "Copied" : "Copy link"}
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Invitations ({invitations.length})
          </h3>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSampleMode}
            onClick={() => void onChanged()}
            className="h-7 text-[11px]"
          >
            <RefreshCw className="mr-1 size-3" aria-hidden />
            Refresh
          </Button>
        </div>
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[34rem] text-left text-xs">
            <thead className="border-b border-border bg-muted/30 font-mono text-[10px] text-muted-foreground uppercase">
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
                  <td className="px-3 py-2 font-mono text-[11px] text-foreground">{invite.email}</td>
                  <td className="px-3 py-2 font-mono text-[11px] capitalize text-muted-foreground">
                    {invite.role}
                  </td>
                  <td className="px-3 py-2">{statusBadge(invite.status)}</td>
                  <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">
                    {invite.status === "pending" ? formatDate(invite.expiresAt) : invite.status === "accepted" ? `accepted ${formatDate(invite.acceptedAt)}` : formatDate(invite.expiresAt)}
                  </td>
                  <td className="px-3 py-2">
                    {canManage && invite.status === "pending" ? (
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyId === invite.id || isSampleMode}
                          onClick={() => void regenerate(invite)}
                          className="h-7 text-[11px]"
                        >
                          <Copy className="mr-1 size-3" aria-hidden />
                          New link
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyId === invite.id || isSampleMode}
                          onClick={() => void revoke(invite)}
                          className="h-7 text-[11px]"
                        >
                          <Trash2 className="mr-1 size-3" aria-hidden />
                          Revoke
                        </Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
              {invitations.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-4 text-muted-foreground">
                    No invitations for this {scope}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
