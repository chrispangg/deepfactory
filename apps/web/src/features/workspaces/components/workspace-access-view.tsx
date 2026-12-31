"use client";

import {
  AlertCircle,
  Building2,
  ExternalLink,
  FolderKanban,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Settings2,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { NewWorkspaceDialog } from "@/components/new-workspace-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  api,
  ApiError,
  type AdminInvitationRecord,
  type AuthMeResponse,
} from "@/lib/api-client";
import { ADMIN_ROUTES, managerRoute } from "@/lib/control-plane-routes";
import {
  SAMPLE_FACTORY_FILES,
  SAMPLE_ORGANIZATIONS,
  SAMPLE_TEAMS,
} from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type {
  FactoryConfigInfo,
  FactoryResolutionInfo,
  OrganizationDetailResponse,
  OrganizationFactoryMutationResponse,
  OrganizationFactoryPayload,
  OrganizationMemberRecord,
  OrganizationRecord,
  OrganizationWorkspaceMetadata,
  SpecDiagnostic,
  TeamDetailResponse,
  TeamFactoryMutationResponse,
  TeamFactoryPayload,
  TeamMemberRecord,
  TeamRecord,
  WorkspaceMemberRecord,
  WorkspaceSummaryItem,
} from "@/types/api";
import {
  FactoryConfigEditor,
  type FactoryConfigValidationOutcome,
} from "./factory-config-editor";
import { MembersInvitePanel, type AccessMemberRow } from "./members-invite-panel";
import { organizationRoleLabel, teamRoleLabel, workspaceRoleLabel } from "../utils/roles";

function sampleFactoryFilesMap(): Record<string, string> {
  return Object.fromEntries(
    SAMPLE_FACTORY_FILES.files.map((file) => [file.path, file.content]),
  );
}

function mutationFailure(err: unknown): FactoryConfigValidationOutcome {
  const data = err instanceof ApiError ? err.data : undefined;
  const diagnostics = Array.isArray(data?.diagnostics)
    ? (data.diagnostics as SpecDiagnostic[])
    : [];
  return {
    ok: false,
    diagnostics,
    error: err instanceof Error ? err.message : "Factory configuration request failed.",
  };
}

function organizationMutationOutcome(
  res: OrganizationFactoryMutationResponse,
): FactoryConfigValidationOutcome {
  return {
    ok: res.ok,
    saved: res.saved,
    diagnostics: res.diagnostics ?? [],
    summary: res.summary,
    config: res.defaultFactory,
    effectiveFactory: res.effectiveFactory,
    allowTeamFactoryOverride: res.allowTeamFactoryOverride,
  };
}

function teamMutationOutcome(res: TeamFactoryMutationResponse): FactoryConfigValidationOutcome {
  return {
    ok: res.ok,
    saved: res.saved,
    diagnostics: res.diagnostics ?? [],
    summary: res.summary,
    config: res.factoryOverride,
    effectiveFactory: res.effectiveFactory,
  };
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-signal disabled:opacity-60 [&>option]:bg-popover [&>option]:text-popover-foreground";

const SAMPLE_ORG_MEMBERS: OrganizationMemberRecord[] = [
  {
    id: "om_sample_ada",
    organizationId: "org-sample-acme",
    userId: "usr_sample_ada",
    role: "owner",
    name: "Ada Lovelace",
    email: "ada@example.com",
    createdAt: "2026-12-01T08:00:00.000Z",
  },
  {
    id: "om_sample_omar",
    organizationId: "org-sample-acme",
    userId: "usr_sample_omar",
    role: "admin",
    name: "Omar Hassan",
    email: "omar@example.com",
    createdAt: "2026-12-02T08:00:00.000Z",
  },
  {
    id: "om_sample_vera",
    organizationId: "org-sample-acme",
    userId: "usr_sample_vera",
    role: "member",
    name: "Vera Chen",
    email: "vera@example.com",
    createdAt: "2026-12-03T08:00:00.000Z",
  },
];

const SAMPLE_TEAM_MEMBERS: TeamMemberRecord[] = [
  {
    id: "tm_sample_ada",
    teamId: "team-sample-platform",
    organizationId: "org-sample-acme",
    userId: "usr_sample_ada",
    role: "admin",
    name: "Ada Lovelace",
    email: "ada@example.com",
    createdAt: "2026-12-01T08:05:00.000Z",
  },
  {
    id: "tm_sample_omar",
    teamId: "team-sample-platform",
    organizationId: "org-sample-acme",
    userId: "usr_sample_omar",
    role: "member",
    name: "Omar Hassan",
    email: "omar@example.com",
    createdAt: "2026-12-02T08:05:00.000Z",
  },
];

const SAMPLE_WORKSPACE_MEMBERS: WorkspaceMemberRecord[] = [
  {
    id: "wm_sample_ada",
    workspaceId: "ws-sample-storefront",
    userId: "usr_sample_ada",
    role: "owner",
    name: "Ada Lovelace",
    email: "ada@example.com",
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-20T08:00:00.000Z",
  },
  {
    id: "wm_sample_omar",
    workspaceId: "ws-sample-storefront",
    userId: "usr_sample_omar",
    role: "editor",
    name: "Omar Hassan",
    email: "omar@example.com",
    createdAt: "2026-12-20T08:05:00.000Z",
    updatedAt: "2026-12-20T08:05:00.000Z",
  },
  {
    id: "wm_sample_vera",
    workspaceId: "ws-sample-storefront",
    userId: "usr_sample_vera",
    role: "viewer",
    name: "Vera Chen",
    email: "vera@example.com",
    createdAt: "2026-12-20T08:10:00.000Z",
    updatedAt: "2026-12-20T08:10:00.000Z",
  },
];

const SAMPLE_INVITATIONS: AdminInvitationRecord[] = [
  {
    id: "inv_sample_pending",
    email: "new-teammate@example.com",
    role: "viewer",
    scope: "workspace",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    workspaceId: "ws-sample-storefront",
    status: "pending",
    expiresAt: "2027-01-01T00:00:00.000Z",
    createdAt: "2026-12-23T00:00:00.000Z",
  },
  {
    id: "inv_sample_expired",
    email: "former-contractor@example.com",
    role: "editor",
    scope: "workspace",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    workspaceId: "ws-sample-storefront",
    status: "expired",
    expiresAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-11-20T00:00:00.000Z",
  },
];

export interface WorkspaceAccessViewProps {
  isSampleMode: boolean;
  authState: AuthMeResponse | null;
  organizations: OrganizationRecord[];
  teams: TeamRecord[];
  workspaces: WorkspaceSummaryItem[];
  activeWorkspaceId: string | null;
  onRefresh: () => Promise<void>;
  onNotice: (message: string) => void;
}

function scopeRoleOptions(scope: "organization" | "team" | "workspace") {
  if (scope === "organization") {
    return [
      { value: "owner", label: "Owner" },
      { value: "admin", label: "Admin" },
      { value: "member", label: "Member" },
    ];
  }
  if (scope === "team") {
    return [
      { value: "admin", label: "Admin" },
      { value: "member", label: "Member" },
    ];
  }
  return [
    { value: "owner", label: "Owner" },
    { value: "editor", label: "Editor" },
    { value: "viewer", label: "Viewer" },
  ];
}

export function WorkspaceAccessView({
  isSampleMode,
  authState,
  organizations,
  teams,
  workspaces,
  activeWorkspaceId,
  onRefresh,
  onNotice,
}: WorkspaceAccessViewProps) {
  const searchParams = useSearchParams();
  const queryWorkspaceId = searchParams.get("workspace");
  const queryOrgId = searchParams.get("org");
  const queryTeamId = searchParams.get("team");
  const queryWorkspace = workspaces.find((item) => item.workspace.id === queryWorkspaceId)?.workspace;
  const initialAdmin = Boolean(
    isSampleMode || authState?.isAdmin || authState?.role === "admin",
  );
  const orgMemberIds = useMemo(
    () => new Set((authState?.organizations ?? []).map((member) => member.organizationId)),
    [authState?.organizations],
  );
  const teamMemberIds = useMemo(
    () => new Set((authState?.teams ?? []).map((member) => member.teamId)),
    [authState?.teams],
  );
  const orgAdminIds = useMemo(
    () =>
      new Set(
        (authState?.organizations ?? [])
          .filter((member) => member.role === "owner" || member.role === "admin")
          .map((member) => member.organizationId),
      ),
    [authState?.organizations],
  );
  const canViewOrg = (id?: string) =>
    Boolean(id && (initialAdmin || orgMemberIds.has(id)));
  const initialOrgCandidate =
    queryOrgId ??
    queryWorkspace?.organizationId ??
    workspaces.find((item) => item.workspace.id === activeWorkspaceId)?.workspace.organizationId ??
    organizations[0]?.id ??
    "";
  const initialOrgId = canViewOrg(initialOrgCandidate) ? initialOrgCandidate : "";
  const initialTeamCandidate =
    queryTeamId ??
    (queryWorkspace?.teamId && queryWorkspace.organizationId === initialOrgId
      ? queryWorkspace.teamId
      : "");
  const initialTeamId =
    initialTeamCandidate &&
    (initialAdmin ||
      teamMemberIds.has(initialTeamCandidate) ||
      (initialOrgId && orgAdminIds.has(initialOrgId)))
      ? initialTeamCandidate
      : "";

  const [selectedOrgId, setSelectedOrgId] = useState(initialOrgId);
  const [selectedTeamId, setSelectedTeamId] = useState(initialTeamId);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState(queryWorkspaceId ?? "");
  const [orgDetail, setOrgDetail] = useState<OrganizationDetailResponse | null>(null);
  const [orgFactory, setOrgFactory] = useState<OrganizationFactoryPayload | null>(null);
  const [teamDetail, setTeamDetail] = useState<TeamDetailResponse | null>(null);
  const [teamFactory, setTeamFactory] = useState<TeamFactoryPayload | null>(null);
  const [workspaceEffective, setWorkspaceEffective] = useState<FactoryResolutionInfo | null>(null);
  const [savingOverrideToggle, setSavingOverrideToggle] = useState(false);
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMemberRecord[]>([]);
  const [workspaceCandidates, setWorkspaceCandidates] = useState<
    Array<{ userId: string; name: string; email: string; sourceRole?: string }>
  >([]);
  const [invitations, setInvitations] = useState<AdminInvitationRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);

  const isInstanceAdmin = initialAdmin;
  const canCreateOrg =
    !isSampleMode && (!authState?.authEnabled || authState?.role !== "viewer");

  const effectiveOrgs = useMemo(
    () => (organizations.length > 0 ? organizations : isSampleMode ? SAMPLE_ORGANIZATIONS : []),
    [isSampleMode, organizations],
  );
  const effectiveTeams = useMemo(
    () => (teams.length > 0 ? teams : isSampleMode ? SAMPLE_TEAMS : []),
    [isSampleMode, teams],
  );

  useEffect(() => {
    if (queryWorkspaceId && !selectedWorkspaceId) setSelectedWorkspaceId(queryWorkspaceId);
  }, [queryWorkspaceId, selectedWorkspaceId]);

  useEffect(() => {
    if (selectedOrgId) return;
    const queryWs = workspaces.find(
      (item) => item.workspace.id === (queryWorkspaceId ?? selectedWorkspaceId),
    )?.workspace;
    const candidate =
      queryOrgId ??
      queryWs?.organizationId ??
      workspaces.find((item) => item.workspace.id === activeWorkspaceId)?.workspace
        .organizationId ??
      effectiveOrgs[0]?.id ??
      "";
    if (
      candidate &&
      (isInstanceAdmin || effectiveOrgs.some((org) => org.id === candidate))
    ) {
      setSelectedOrgId(candidate);
    }
  }, [
    activeWorkspaceId,
    effectiveOrgs,
    isInstanceAdmin,
    queryOrgId,
    queryWorkspaceId,
    selectedOrgId,
    selectedWorkspaceId,
    workspaces,
  ]);

  const reloadOrg = useCallback(async () => {
    if (
      !selectedOrgId ||
      (!isSampleMode && !isInstanceAdmin && !effectiveOrgs.some((org) => org.id === selectedOrgId))
    ) {
      setOrgDetail(null);
      setOrgFactory(null);
      return;
    }
    if (isSampleMode) {
      const org = effectiveOrgs.find((item) => item.id === selectedOrgId) ?? effectiveOrgs[0]!;
      const sampleConfig: FactoryConfigInfo = {
        factoryName: "acme-engineering",
        files: sampleFactoryFilesMap(),
        snapshotId: "snap-sample-org-default",
        updatedAt: "2026-12-23T09:15:00.000Z",
      };
      setOrgFactory({
        organizationId: org.id,
        allowTeamFactoryOverride: false,
        defaultFactory: sampleConfig,
        effectiveFactory: {
          source: "organization",
          reason: `Using the organization default factory '${sampleConfig.factoryName}' for '${org.name}'.`,
          factoryName: sampleConfig.factoryName,
          factorySnapshotId: sampleConfig.snapshotId,
          organizationId: org.id,
        },
        canManage: true,
      });
      const sampleWorkspaceMeta: OrganizationWorkspaceMetadata[] = workspaces
        .filter((item) => item.workspace.kind !== "personal" && item.workspace.organizationId === org.id)
        .map((item) => ({
          id: item.workspace.id,
          name: item.workspace.name,
          organizationId: item.workspace.organizationId,
          teamId: item.workspace.teamId,
          ownerUserId: item.workspace.ownerUserId,
          kind: item.workspace.kind ?? "shared",
          status: item.workspace.status,
          version: item.workspace.version,
          memberCount: 3,
          createdAt: item.workspace.createdAt,
          updatedAt: item.workspace.updatedAt,
        }));
      setOrgDetail({
        organization: org,
        members: SAMPLE_ORG_MEMBERS.filter((member) => member.organizationId === org.id),
        teams: effectiveTeams.filter((team) => team.organizationId === org.id),
        workspaces: sampleWorkspaceMeta,
        settings: {},
        role: "owner",
        factorySettings: {
          allowTeamFactoryOverride: false,
          defaultFactory: sampleConfig,
        },
      });
      return;
    }
    try {
      const [detail, factory] = await Promise.all([
        api.getOrganization(selectedOrgId),
        api.getOrganizationFactory(selectedOrgId).catch(() => null),
      ]);
      setOrgDetail(detail);
      setOrgFactory(factory);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load organization.");
    }
  }, [effectiveOrgs, effectiveTeams, isInstanceAdmin, isSampleMode, selectedOrgId, workspaces]);

  const reloadTeam = useCallback(async () => {
    if (!selectedTeamId) {
      setTeamDetail(null);
      setTeamFactory(null);
      return;
    }
    const canReadTeam =
      isSampleMode ||
      isInstanceAdmin ||
      teamMemberIds.has(selectedTeamId) ||
      (selectedOrgId ? orgAdminIds.has(selectedOrgId) : false) ||
      Boolean(orgDetail?.role === "owner" || orgDetail?.role === "admin");
    if (!canReadTeam) {
      setTeamDetail(null);
      return;
    }
    if (isSampleMode) {
      const team = effectiveTeams.find((item) => item.id === selectedTeamId);
      const org = effectiveOrgs.find((item) => item.id === team?.organizationId);
      setTeamDetail(
        team
          ? {
              team,
              members: SAMPLE_TEAM_MEMBERS.filter((member) => member.teamId === team.id),
              organizationId: team.organizationId,
              allowTeamFactoryOverride: false,
              factoryOverride: null,
              overrideIgnored: false,
            }
          : null,
      );
      setTeamFactory(
        team
          ? {
              teamId: team.id,
              teamName: team.name,
              organizationId: team.organizationId,
              allowTeamFactoryOverride: false,
              factoryOverride: null,
              overrideIgnored: false,
              canManage: true,
              canClear: false,
              effectiveFactory: {
                source: "organization",
                reason: `Using the organization default factory 'acme-engineering' for '${org?.name ?? "Acme Engineering"}'.`,
                factoryName: "acme-engineering",
                factorySnapshotId: "snap-sample-org-default",
                organizationId: team.organizationId,
                teamId: team.id,
              },
            }
          : null,
      );
      return;
    }
    try {
      const [detail, factory] = await Promise.all([
        api.getTeam(selectedTeamId),
        api.getTeamFactory(selectedTeamId).catch(() => null),
      ]);
      setTeamDetail(detail);
      setTeamFactory(factory);
    } catch (err) {
      setTeamDetail(null);
      setTeamFactory(null);
      setError(err instanceof Error ? err.message : "Could not load team.");
    }
  }, [
    effectiveOrgs,
    effectiveTeams,
    isInstanceAdmin,
    isSampleMode,
    orgAdminIds,
    orgDetail?.role,
    selectedOrgId,
    selectedTeamId,
    teamMemberIds,
  ]);

  const reloadWorkspace = useCallback(async () => {
    if (!selectedWorkspaceId) {
      setWorkspaceMembers([]);
      setWorkspaceCandidates([]);
      setWorkspaceEffective(null);
      return;
    }
    if (isSampleMode) {
      setWorkspaceMembers(
        selectedWorkspaceId === "ws-sample-storefront"
          ? SAMPLE_WORKSPACE_MEMBERS
          : [],
      );
      setWorkspaceCandidates([]);
      const item = workspaces.find((candidate) => candidate.workspace.id === selectedWorkspaceId);
      const workspace = item?.workspace;
      const org = effectiveOrgs.find((candidate) => candidate.id === workspace?.organizationId);
      setWorkspaceEffective(
        item?.effectiveFactory ??
          (workspace
            ? workspace.kind === "personal"
              ? {
                  source: "instance",
                  reason: "Personal spaces always use the instance default server factory 'acme-engineering'.",
                  factoryName: "acme-engineering",
                  workspaceId: workspace.id,
                }
              : workspace.factoryChoice === "repo"
                ? {
                    source: "workspace",
                    reason:
                      "Workspace factory choice is 'repo': runs must use the selected repository's factory/ folder.",
                    factoryName: "Repository factory",
                    workspaceId: workspace.id,
                    workspaceChoice: workspace.factoryChoice,
                  }
                : {
                    source: "organization",
                    reason: `Workspace factory choice is '${workspace.factoryChoice}'; using the organization default factory 'acme-engineering' for '${org?.name ?? "Acme Engineering"}'.`,
                    factoryName: "acme-engineering",
                    factorySnapshotId: "snap-sample-org-default",
                    workspaceId: workspace.id,
                    organizationId: workspace.organizationId,
                    teamId: workspace.teamId,
                    workspaceChoice: workspace.factoryChoice,
                  }
            : null),
      );
      return;
    }
    try {
      const [membersRes, candidatesRes, effectiveRes] = await Promise.all([
        api.getWorkspaceMembers(selectedWorkspaceId).catch(() => null),
        api.getWorkspaceInviteCandidates(selectedWorkspaceId).catch(() => null),
        api.getWorkspaceEffectiveFactory(selectedWorkspaceId).catch(() => null),
      ]);
      setWorkspaceMembers(membersRes?.members ?? []);
      setWorkspaceCandidates(candidatesRes?.candidates ?? []);
      setWorkspaceEffective(effectiveRes?.effectiveFactory ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load workspace members.");
    }
  }, [effectiveOrgs, isSampleMode, selectedWorkspaceId, workspaces]);

  const canListInvites = Boolean(
    isSampleMode ||
      isInstanceAdmin ||
      (authState?.organizations ?? []).some((member) => member.role !== "member") ||
      (authState?.teams ?? []).some((member) => member.role === "admin") ||
      workspaces.some(
        (item) =>
          item.workspace.kind !== "personal" &&
          (item.workspace.ownerUserId === authState?.userId ||
            (authState?.workspaces ?? []).some(
              (member) =>
                member.workspaceId === item.workspace.id && member.role === "owner",
            )),
      ) ||
      orgDetail?.role === "owner" ||
      orgDetail?.role === "admin" ||
      teamDetail?.members.some(
        (member) => member.userId === authState?.userId && member.role === "admin",
      ),
  );
  const reloadInvites = useCallback(async () => {
    if (isSampleMode) return;
    if (!canListInvites) {
      setInvitations([]);
      return;
    }
    try {
      const res = await api.listInvitations();
      setInvitations(res.invitations);
    } catch {
      setInvitations([]);
    }
  }, [canListInvites, isSampleMode]);

  useEffect(() => {
    void reloadOrg();
  }, [reloadOrg]);
  useEffect(() => {
    void reloadTeam();
  }, [reloadTeam]);
  useEffect(() => {
    void reloadWorkspace();
    void reloadInvites();
  }, [reloadInvites, reloadWorkspace]);

  const reloadAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([onRefresh(), reloadOrg(), reloadTeam(), reloadWorkspace(), reloadInvites()]);
    } finally {
      setLoading(false);
    }
  }, [onRefresh, reloadInvites, reloadOrg, reloadTeam, reloadWorkspace]);

  const org = orgDetail?.organization ?? effectiveOrgs.find((item) => item.id === selectedOrgId) ?? null;
  const orgTeams = useMemo(() => {
    const source = orgDetail?.teams ?? effectiveTeams.filter((team) => team.organizationId === selectedOrgId);
    return source;
  }, [effectiveTeams, orgDetail?.teams, selectedOrgId]);
  const providerSharedMetas = useMemo<OrganizationWorkspaceMetadata[]>(
    () =>
      workspaces
        .filter((item) => item.workspace.kind !== "personal")
        .map((item) => ({
          id: item.workspace.id,
          name: item.workspace.name,
          organizationId: item.workspace.organizationId,
          teamId: item.workspace.teamId,
          ownerUserId: item.workspace.ownerUserId,
          kind: item.workspace.kind ?? "shared",
          status: item.workspace.status,
          version: item.workspace.version,
          memberCount: undefined,
          createdAt: item.workspace.createdAt,
          updatedAt: item.workspace.updatedAt,
        })),
    [workspaces],
  );
  const orgWorkspaces = useMemo<OrganizationWorkspaceMetadata[]>(() => {
    if (!selectedOrgId) return providerSharedMetas;
    if (orgDetail?.workspaces) return orgDetail.workspaces;
    return providerSharedMetas.filter(
      (workspace) => workspace.organizationId === selectedOrgId,
    );
  }, [orgDetail?.workspaces, providerSharedMetas, selectedOrgId]);
  const selectedWorkspaceMeta = useMemo(
    () =>
      orgWorkspaces.find((item) => item.id === selectedWorkspaceId) ??
      providerSharedMetas.find((item) => item.id === selectedWorkspaceId) ??
      null,
    [orgWorkspaces, providerSharedMetas, selectedWorkspaceId],
  );
  const personalWorkspace = workspaces.find((item) => item.workspace.kind === "personal");

  const orgRole = orgDetail?.role ?? null;
  const canManageOrg = isInstanceAdmin || orgRole === "owner" || orgRole === "admin";
  const currentUserId = authState?.userId ?? null;
  const teamRole =
    teamDetail?.members.find((member) => member.userId === currentUserId)?.role ??
    authState?.teams?.find((member) => member.teamId === selectedTeamId)?.role ??
    null;
  const canManageTeam = isInstanceAdmin || canManageOrg || teamRole === "admin";
  const orgDefaultFactory =
    orgFactory?.defaultFactory ?? orgDetail?.factorySettings?.defaultFactory ?? null;
  const orgEffectiveFactory =
    orgFactory?.effectiveFactory ?? orgDetail?.effectiveFactory ?? null;
  const allowTeamOverride =
    orgFactory?.allowTeamFactoryOverride ??
    orgDetail?.factorySettings?.allowTeamFactoryOverride ??
    false;
  const teamOverrideAllowed =
    teamFactory?.allowTeamFactoryOverride ?? allowTeamOverride;
  const teamOverrideConfig =
    teamFactory?.factoryOverride ?? teamDetail?.factoryOverride ?? null;
  const teamEffectiveFactory =
    teamFactory?.effectiveFactory ?? teamDetail?.effectiveFactory ?? orgEffectiveFactory;

  const workspaceRole =
    workspaceMembers.find((member) => member.userId === currentUserId)?.role ??
    authState?.workspaces?.find((member) => member.workspaceId === selectedWorkspaceId)?.role ??
    (selectedWorkspaceMeta?.ownerUserId && selectedWorkspaceMeta.ownerUserId === currentUserId
      ? "owner"
      : null);
  const canManageWorkspace = isInstanceAdmin || workspaceRole === "owner";

  const invitesFor = useCallback(
    (scope: "organization" | "team" | "workspace", targetId: string) => {
      if (isSampleMode) {
        return SAMPLE_INVITATIONS.filter((invite) => {
          if (invite.scope !== scope) return false;
          if (scope === "organization") return invite.organizationId === targetId;
          if (scope === "team") return invite.teamId === targetId;
          return invite.workspaceId === targetId;
        });
      }
      return invitations.filter((invite) => {
        if (invite.scope !== scope) return false;
        if (scope === "organization") return invite.organizationId === targetId;
        if (scope === "team") return invite.teamId === targetId;
        return invite.workspaceId === targetId;
      });
    },
    [invitations, isSampleMode],
  );

  const orgMembers: AccessMemberRow[] =
    orgDetail?.members ?? (isSampleMode ? SAMPLE_ORG_MEMBERS : []);
  const teamMembers: AccessMemberRow[] = teamDetail?.members ?? [];
  const wsMembers: AccessMemberRow[] = workspaceMembers;

  const handleCreateOrg = async (event: FormEvent) => {
    event.preventDefault();
    const name = newOrgName.trim();
    if (!name || isSampleMode) return;
    setCreatingOrg(true);
    setError(null);
    try {
      const res = await api.createOrganization({ name });
      setNewOrgName("");
      await onRefresh();
      setSelectedOrgId(res.organization.id);
      setSelectedTeamId("");
      setSelectedWorkspaceId("");
      onNotice(`Created organization ${res.organization.name}.`);
      await reloadInvites();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create organization.");
    } finally {
      setCreatingOrg(false);
    }
  };

  const handleCreateTeam = async (event: FormEvent) => {
    event.preventDefault();
    const name = newTeamName.trim();
    if (!name || !selectedOrgId || isSampleMode) return;
    setCreatingTeam(true);
    setError(null);
    try {
      const res = await api.createTeam(selectedOrgId, name);
      setNewTeamName("");
      await onRefresh();
      await reloadOrg();
      setSelectedTeamId(res.team.id);
      onNotice(`Created team ${res.team.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create team.");
    } finally {
      setCreatingTeam(false);
    }
  };

  const handleDeleteWorkspace = async (workspaceId: string, workspaceName: string) => {
    if (isSampleMode) return;
    if (
      !window.confirm(
        `Delete workspace "${workspaceName}"? Its shared tasks, documents, and private chats will be removed. This cannot be undone.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      await api.deleteWorkspace(workspaceId);
      setSelectedWorkspaceId("");
      await onRefresh();
      await reloadOrg();
      onNotice(`Deleted workspace ${workspaceName}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete workspace.");
    }
  };

  const applyOrgFactoryResponse = (res: OrganizationFactoryMutationResponse) => {
    setOrgFactory({
      organizationId: res.organizationId,
      allowTeamFactoryOverride: res.allowTeamFactoryOverride,
      defaultFactory: res.defaultFactory,
      effectiveFactory: res.effectiveFactory,
      canManage: res.canManage,
    });
    setOrgDetail((current) =>
      current
        ? {
            ...current,
            factorySettings: {
              allowTeamFactoryOverride: res.allowTeamFactoryOverride,
              defaultFactory: res.defaultFactory,
            },
            effectiveFactory: res.effectiveFactory,
          }
        : current,
    );
  };

  const handleToggleTeamOverride = async (next: boolean) => {
    if (!selectedOrgId || isSampleMode) return;
    // Optimistic state so the controlled checkbox responds immediately.
    setOrgFactory((current) =>
      current ? { ...current, allowTeamFactoryOverride: next } : current,
    );
    setOrgDetail((current) =>
      current
        ? {
            ...current,
            factorySettings: {
              allowTeamFactoryOverride: next,
              defaultFactory:
                current.factorySettings?.defaultFactory ?? orgFactory?.defaultFactory ?? null,
            },
          }
        : current,
    );
    setSavingOverrideToggle(true);
    setError(null);
    try {
      const res = await api.updateOrganizationFactory(selectedOrgId, {
        allowTeamFactoryOverride: next,
      });
      applyOrgFactoryResponse(res);
      onNotice(
        next
          ? "Teams may now override the organization default factory."
          : "Team factory overrides disabled; teams fall back to the organization or instance default.",
      );
      await Promise.all([reloadOrg(), reloadTeam(), reloadWorkspace(), onRefresh()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update team override setting.");
      await reloadOrg();
    } finally {
      setSavingOverrideToggle(false);
    }
  };

  const loadInstanceFactoryFiles = async (): Promise<Record<string, string> | null> => {
    if (isSampleMode) return sampleFactoryFilesMap();
    try {
      const res = await api.listFactoryFiles();
      return Object.fromEntries(res.files.map((file) => [file.path, file.content]));
    } catch {
      return null;
    }
  };

  const validateOrgFactory = async (
    files: Record<string, string>,
  ): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedOrgId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      return organizationMutationOutcome(
        await api.updateOrganizationFactory(selectedOrgId, { files, validateOnly: true }),
      );
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const saveOrgFactory = async (
    files: Record<string, string>,
  ): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedOrgId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      const res = await api.updateOrganizationFactory(selectedOrgId, { files });
      applyOrgFactoryResponse(res);
      await Promise.all([reloadOrg(), reloadTeam(), reloadWorkspace(), onRefresh()]);
      return organizationMutationOutcome(res);
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const clearOrgFactory = async (): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedOrgId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      const res = await api.updateOrganizationFactory(selectedOrgId, { files: null });
      applyOrgFactoryResponse(res);
      await Promise.all([reloadOrg(), reloadTeam(), reloadWorkspace(), onRefresh()]);
      return organizationMutationOutcome(res);
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const applyTeamFactoryResponse = (res: TeamFactoryMutationResponse) => {
    setTeamFactory({
      teamId: res.teamId,
      teamName: res.teamName,
      organizationId: res.organizationId,
      allowTeamFactoryOverride: res.allowTeamFactoryOverride,
      factoryOverride: res.factoryOverride,
      overrideIgnored: res.overrideIgnored,
      effectiveFactory: res.effectiveFactory,
      canManage: res.canManage,
      canClear: res.canClear,
    });
  };

  const validateTeamFactory = async (
    files: Record<string, string>,
  ): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedTeamId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      return teamMutationOutcome(
        await api.updateTeamFactory(selectedTeamId, { files, validateOnly: true }),
      );
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const saveTeamFactory = async (
    files: Record<string, string>,
  ): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedTeamId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      const res = await api.updateTeamFactory(selectedTeamId, { files });
      applyTeamFactoryResponse(res);
      await Promise.all([reloadTeam(), reloadWorkspace()]);
      return teamMutationOutcome(res);
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const clearTeamFactory = async (): Promise<FactoryConfigValidationOutcome> => {
    if (!selectedTeamId || isSampleMode) {
      return { ok: false, diagnostics: [], error: "Sample Data Preview is read-only." };
    }
    try {
      const res = await api.updateTeamFactory(selectedTeamId, { files: null });
      applyTeamFactoryResponse(res);
      await Promise.all([reloadTeam(), reloadWorkspace()]);
      return teamMutationOutcome(res);
    } catch (err) {
      return mutationFailure(err);
    }
  };

  const workspacePanel =
    selectedWorkspaceId && selectedWorkspaceMeta ? (
                <section
                  aria-label="Workspace settings and members"
                  className="space-y-4 rounded-md border border-border bg-card p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h2 className="font-display text-2xl text-foreground">
                        {selectedWorkspaceMeta.name}
                      </h2>
                      <p className="font-mono text-[11px] text-muted-foreground">
                        {selectedWorkspaceMeta.kind === "personal" ? "Personal space" : "Shared workspace"}
                        {selectedWorkspaceMeta.teamId
                          ? ` · ${effectiveTeams.find((team) => team.id === selectedWorkspaceMeta.teamId)?.name ?? selectedWorkspaceMeta.teamId}`
                          : ""}
                        {" · "}
                        {selectedWorkspaceMeta.status}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {workspaceRoleLabel(
                          workspaceRole ??
                            (selectedWorkspaceMeta.ownerUserId === currentUserId ? "owner" : null),
                        )}
                      </Badge>
                      <Button asChild size="sm" variant="outline" className="font-mono text-xs">
                        <Link href={managerRoute(selectedWorkspaceMeta.id)}>
                          <ExternalLink className="mr-1.5 size-3.5" aria-hidden />
                          Open workspace
                        </Link>
                      </Button>
                      {canManageWorkspace && selectedWorkspaceMeta.kind !== "personal" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isSampleMode}
                          onClick={() =>
                            void handleDeleteWorkspace(selectedWorkspaceMeta.id, selectedWorkspaceMeta.name)
                          }
                          className="font-mono text-xs"
                        >
                          Delete
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      Shared content: <strong className="text-foreground">Tasks, Library/Files, Repositories, Runs</strong>.
                      Factory Manager chat is <strong className="text-foreground">private to each user</strong>.
                    </span>
                    <Link
                      href={managerRoute(selectedWorkspaceMeta.id)}
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-signal-text underline-offset-4 hover:underline"
                    >
                      <Settings2 className="size-3" aria-hidden />
                      Workspace factory settings
                    </Link>
                  </div>

                  {workspaceEffective && (
                    <div
                      data-testid="workspace-effective-factory"
                      className="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                    >
                      <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                        Effective factory for this workspace
                      </p>
                      <p className="mt-0.5 font-mono text-xs text-foreground">
                        {workspaceEffective.factoryName} · source: {workspaceEffective.source}
                        {workspaceEffective.workspaceChoice
                          ? ` · choice: ${workspaceEffective.workspaceChoice}`
                          : ""}
                      </p>
                      <p className="mt-0.5 leading-relaxed">{workspaceEffective.reason}</p>
                    </div>
                  )}

                  {selectedWorkspaceMeta.kind === "personal" ? (
                    <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                      Personal spaces are owner-only. They cannot be shared, invited to, or managed
                      by instance admins who are not the owner.
                    </p>
                  ) : (
                    <MembersInvitePanel
                      scope="workspace"
                      targetId={selectedWorkspaceMeta.id}
                      targetName={selectedWorkspaceMeta.name}
                      members={wsMembers}
                      invitations={invitesFor("workspace", selectedWorkspaceMeta.id)}
                      roleOptions={scopeRoleOptions("workspace")}
                      currentUserId={currentUserId}
                      canManage={canManageWorkspace}
                      canLeave={Boolean(workspaceRole)}
                      protectedUserId={selectedWorkspaceMeta.ownerUserId}
                      inviteCandidates={workspaceCandidates}
                      isSampleMode={isSampleMode}
                      onChanged={reloadAll}
                      onNotice={onNotice}
                      onError={setError}
                    />
                  )}
                </section>
    ) : null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-[32px] leading-tight text-foreground">
              Workspaces &amp; access
            </h1>
            <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted-foreground">
              Manage organizations, teams, shared workspaces, memberships, and one-time invitation
              links. Personal spaces and Factory Manager chats are private to each user; shared
              tasks, Library files, repositories, and runs follow workspace roles.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading || isSampleMode}
              onClick={() => void reloadAll()}
              className="text-xs"
            >
              {loading ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="mr-1.5 size-3.5" aria-hidden />
              )}
              Refresh
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isSampleMode}
              onClick={() => setWorkspaceDialogOpen(true)}
              className="text-xs"
            >
              <Plus className="mr-1.5 size-3.5" aria-hidden />
              New workspace
            </Button>
          </div>
        </header>

        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail"
          >
            <span className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              {error}
            </span>
            <button type="button" onClick={() => setError(null)} className="underline">
              dismiss
            </button>
          </div>
        )}

        {personalWorkspace && (
          <section
            aria-label="Personal space"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-signal/35 bg-signal-surface/20 p-3.5"
          >
            <div className="flex items-start gap-2.5">
              <Lock className="mt-0.5 size-4 shrink-0 text-signal-text" aria-hidden />
              <div>
                <h2 className="font-mono text-xs font-semibold text-foreground">
                  {personalWorkspace.workspace.name}
                  <Badge variant="outline" className="ml-2 align-middle text-[10px]">
                    Personal space
                  </Badge>
                </h2>
                <p className="mt-0.5 max-w-2xl text-xs text-muted-foreground">
                  Private to you and never shared, invited to, or readable by admins outside your
                  membership. Your private Factory Manager conversation lives here too.
                </p>
              </div>
            </div>
            <Button asChild size="sm" variant="outline" className="font-mono text-xs">
              <Link href={managerRoute(personalWorkspace.workspace.id)}>Open personal space</Link>
            </Button>
          </section>
        )}

        {effectiveOrgs.length === 0 ? (
          <div className="space-y-4">
            {providerSharedMetas.length > 0 && (
              <section className="space-y-3 rounded-md border border-border bg-card p-4">
                <div>
                  <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                    Shared workspaces you belong to
                  </h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    You are a member of these workspaces through a direct workspace invitation.
                    Organization membership is managed separately.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {providerSharedMetas.map((workspace) => (
                    <button
                      key={workspace.id}
                      type="button"
                      onClick={() => setSelectedWorkspaceId(workspace.id)}
                      className={cn(
                        "rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-signal",
                        selectedWorkspaceId === workspace.id
                          ? "border-signal bg-secondary text-foreground"
                          : "border-border text-muted-foreground hover:border-signal hover:text-foreground",
                      )}
                    >
                      {workspace.name}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {workspacePanel}
            <section className="rounded-md border border-border bg-card p-5">
              <h2 className="font-display text-xl text-foreground">Create an organization</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Organizations group teams and shared workspaces.
              </p>
              {canCreateOrg && (
                <form onSubmit={(e) => void handleCreateOrg(e)} className="mt-3 flex max-w-md gap-2">
                  <Input
                    aria-label="New organization name"
                    value={newOrgName}
                    onChange={(e) => setNewOrgName(e.target.value)}
                    placeholder="Acme Engineering"
                    disabled={creatingOrg}
                    className="h-9 font-mono text-xs"
                  />
                  <Button type="submit" size="sm" disabled={creatingOrg || !newOrgName.trim()}>
                    Create organization
                  </Button>
                </form>
              )}
            </section>
          </div>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,240px)_minmax(0,1fr)]">
            <aside className="space-y-4">
              <section className="space-y-2 rounded-md border border-border bg-card p-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold tracking-wider text-foreground uppercase">
                    <Building2 className="size-3.5 text-muted-foreground" aria-hidden />
                    Organization
                  </h2>
                  <Badge variant="outline" className="text-[10px]">
                    {isInstanceAdmin && !orgRole ? "Instance admin" : organizationRoleLabel(orgRole) || "—"}
                  </Badge>
                </div>
                <label htmlFor="access-org-select" className="sr-only">
                  Organization
                </label>
                <select
                  id="access-org-select"
                  aria-label="Organization"
                  value={selectedOrgId}
                  onChange={(e) => {
                    setSelectedOrgId(e.target.value);
                    setSelectedTeamId("");
                    setSelectedWorkspaceId("");
                  }}
                  className={SELECT_CLASS}
                >
                  {effectiveOrgs.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                {canCreateOrg && (
                  <form onSubmit={(e) => void handleCreateOrg(e)} className="space-y-1.5 border-t border-border pt-2">
                    <label htmlFor="new-org-inline" className="font-mono text-[10px] text-muted-foreground uppercase">
                      New organization
                    </label>
                    <div className="flex gap-1.5">
                      <Input
                        id="new-org-inline"
                        aria-label="New organization name"
                        value={newOrgName}
                        onChange={(e) => setNewOrgName(e.target.value)}
                        placeholder="Organization name"
                        disabled={creatingOrg}
                        className="h-8 font-mono text-xs"
                      />
                      <Button type="submit" size="sm" disabled={creatingOrg || !newOrgName.trim()} className="h-8 px-2">
                        <Plus className="size-3.5" aria-hidden />
                        <span className="sr-only">Create organization</span>
                      </Button>
                    </div>
                  </form>
                )}
              </section>

              <section className="space-y-2 rounded-md border border-border bg-card p-3">
                <div className="flex items-center justify-between">
                  <h2 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold tracking-wider text-foreground uppercase">
                    <Users className="size-3.5 text-muted-foreground" aria-hidden />
                    Teams
                  </h2>
                  <span className="font-mono text-[10px] text-muted-foreground">{orgTeams.length}</span>
                </div>
                <div className="space-y-1">
                  {orgTeams.map((team) => (
                    <button
                      key={team.id}
                      type="button"
                      onClick={() => {
                        setSelectedTeamId(team.id);
                        setSelectedWorkspaceId("");
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal",
                        selectedTeamId === team.id
                          ? "bg-secondary text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="truncate">{team.name}</span>
                      <span className="shrink-0 text-[10px]">{team.memberCount}</span>
                    </button>
                  ))}
                  {orgTeams.length === 0 && (
                    <p className="px-1 py-1 font-mono text-[11px] text-muted-foreground">
                      No teams yet.
                    </p>
                  )}
                </div>
                {canManageOrg && (
                  <form onSubmit={(e) => void handleCreateTeam(e)} className="flex gap-1.5 border-t border-border pt-2">
                    <label htmlFor="new-team-name" className="sr-only">
                      New team name
                    </label>
                    <Input
                      id="new-team-name"
                      aria-label="New team name"
                      value={newTeamName}
                      onChange={(e) => setNewTeamName(e.target.value)}
                      placeholder="Team name"
                      disabled={creatingTeam}
                      className="h-8 font-mono text-xs"
                    />
                    <Button type="submit" size="sm" disabled={creatingTeam || !newTeamName.trim()} className="h-8 px-2">
                      <Plus className="size-3.5" aria-hidden />
                      <span className="sr-only">Create team</span>
                    </Button>
                  </form>
                )}
              </section>

              <section className="space-y-2 rounded-md border border-border bg-card p-3">
                <div className="flex items-center justify-between">
                  <h2 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold tracking-wider text-foreground uppercase">
                    <FolderKanban className="size-3.5 text-muted-foreground" aria-hidden />
                    Shared workspaces
                  </h2>
                  <span className="font-mono text-[10px] text-muted-foreground">{orgWorkspaces.length}</span>
                </div>
                <div className="space-y-1">
                  {orgWorkspaces.map((workspace) => (
                    <button
                      key={workspace.id}
                      type="button"
                      onClick={() => {
                        setSelectedWorkspaceId(workspace.id);
                        if (workspace.teamId) setSelectedTeamId("");
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal",
                        selectedWorkspaceId === workspace.id
                          ? "bg-secondary text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="truncate">{workspace.name}</span>
                      <span className="shrink-0 text-[10px]">{workspace.status}</span>
                    </button>
                  ))}
                  {orgWorkspaces.length === 0 && (
                    <p className="px-1 py-1 font-mono text-[11px] text-muted-foreground">
                      No shared workspaces in this organization yet.
                    </p>
                  )}
                </div>
              </section>
            </aside>

            <div className="min-w-0 space-y-5">
              {org && (
                <section
                  aria-label="Organization settings and members"
                  className="space-y-4 rounded-md border border-border bg-card p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h2 className="font-display text-2xl text-foreground">{org.name}</h2>
                      <p className="font-mono text-[11px] text-muted-foreground">
                        slug: {org.slug}
                      </p>
                    </div>
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {organizationRoleLabel(orgRole) || (isInstanceAdmin ? "Instance admin" : "Member")}
                    </Badge>
                  </div>

                  <div
                    data-testid="org-team-override-toggle-block"
                    className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <label className="flex items-start gap-2 text-xs text-foreground">
                        <input
                          type="checkbox"
                          data-testid="org-allow-team-override"
                          aria-label="Allow teams to override the organization factory"
                          checked={allowTeamOverride}
                          disabled={!canManageOrg || isSampleMode || savingOverrideToggle}
                          onChange={(event) =>
                            void handleToggleTeamOverride(event.target.checked)
                          }
                          className="mt-0.5 size-3.5 accent-[var(--signal)]"
                        />
                        <span>
                          <strong className="font-mono text-xs">
                            Allow teams to override the organization default
                          </strong>
                          <span className="block text-[11px] leading-relaxed text-muted-foreground">
                            {allowTeamOverride
                              ? "Enabled: team admins can define a team default factory override. Team overrides take precedence over the organization default."
                              : "Disabled (default): every team uses the organization default (or the instance default when no organization default is set). Any saved team override is ignored until this is enabled."}
                          </span>
                        </span>
                      </label>
                      <Button asChild size="sm" variant="outline" className="font-mono text-xs">
                        <Link href={ADMIN_ROUTES.factory}>Server factory</Link>
                      </Button>
                    </div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      Instance admins manage provider keys and harness configuration. Organization
                      owners/admins edit the organization default factory; team admins can edit a
                      team override only while the toggle above is enabled. Personal spaces always
                      use the instance default server factory.
                    </p>
                  </div>

                  <FactoryConfigEditor
                    key={`org-default-factory-${org.id}`}
                    title="Organization default factory"
                    description="Open Factory Spec v0.2.0 files used as the default server factory for shared workspaces in this organization. Saving validates with the spec compiler and pins a factory snapshot."
                    testId="org-default-factory"
                    config={orgDefaultFactory}
                    effectiveFactory={orgEffectiveFactory}
                    canEdit={canManageOrg}
                    isSampleMode={isSampleMode}
                    onNotice={onNotice}
                    onValidate={validateOrgFactory}
                    onSave={saveOrgFactory}
                    onClear={clearOrgFactory}
                    onLoadInstanceDefault={loadInstanceFactoryFiles}
                  />

                  <MembersInvitePanel
                    scope="organization"
                    targetId={org.id}
                    targetName={org.name}
                    members={orgMembers}
                    invitations={invitesFor("organization", org.id)}
                    roleOptions={scopeRoleOptions("organization")}
                    currentUserId={currentUserId}
                    canManage={canManageOrg && Boolean(orgRole || isInstanceAdmin)}
                    canLeave={Boolean(orgRole)}
                    isSampleMode={isSampleMode}
                    onChanged={reloadAll}
                    onNotice={onNotice}
                    onError={setError}
                  />

                  {orgTeams.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 border-t border-border pt-3">
                      {orgTeams.map((team) => (
                        <button
                          key={team.id}
                          type="button"
                          onClick={() => {
                            setSelectedTeamId(team.id);
                            setSelectedWorkspaceId("");
                          }}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px] text-muted-foreground hover:border-signal hover:text-foreground"
                        >
                          <Users className="size-3" aria-hidden />
                          {team.name}
                          <span className="text-[10px]">{team.memberCount}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {selectedTeamId && teamDetail && (
                <section
                  aria-label="Team settings and members"
                  className="space-y-4 rounded-md border border-border bg-card p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h2 className="font-display text-2xl text-foreground">{teamDetail.team.name}</h2>
                      <p className="font-mono text-[11px] text-muted-foreground">
                        Team · {org?.name ?? teamDetail.team.organizationId}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {teamRoleLabel(teamRole) || (canManageTeam ? "Admin" : "Member")}
                      </Badge>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setSelectedTeamId("")}
                        className="h-7 font-mono text-[11px]"
                      >
                        Close
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Team members are the default invite pool for team-scoped workspaces. Being on a
                    team does not grant workspace access by itself.
                  </p>
                  <FactoryConfigEditor
                    key={`team-default-factory-${teamDetail.team.id}`}
                    title="Team default factory override"
                    description="Optional Open Factory Spec v0.2.0 files that override the organization default for workspaces assigned to this team. Only usable when the organization allows team overrides."
                    testId="team-default-factory"
                    config={teamOverrideConfig}
                    effectiveFactory={teamEffectiveFactory}
                    canEdit={canManageTeam}
                    disabled={!teamOverrideAllowed}
                    disabledReason={
                      !teamOverrideAllowed
                        ? "Team factory overrides are disabled by the organization. Enable 'Allow teams to override the organization default' in the organization settings above to let this team define its own factory. Any saved override is ignored while disabled."
                        : undefined
                    }
                    isSampleMode={isSampleMode}
                    onNotice={onNotice}
                    onValidate={validateTeamFactory}
                    onSave={saveTeamFactory}
                    onClear={clearTeamFactory}
                    onLoadInstanceDefault={loadInstanceFactoryFiles}
                  />
                  <MembersInvitePanel
                    scope="team"
                    targetId={teamDetail.team.id}
                    targetName={teamDetail.team.name}
                    members={teamMembers}
                    invitations={invitesFor("team", teamDetail.team.id)}
                    roleOptions={scopeRoleOptions("team")}
                    currentUserId={currentUserId}
                    canManage={canManageTeam}
                    canLeave={Boolean(teamRole)}
                    isSampleMode={isSampleMode}
                    onChanged={reloadAll}
                    onNotice={onNotice}
                    onError={setError}
                  />
                </section>
              )}

              {workspacePanel}

              {!selectedWorkspaceId && !selectedTeamId && org && (
                <section className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                  Select a team or shared workspace on the left to manage its members and
                  invitation links, or create a new workspace for this organization.
                </section>
              )}
            </div>
          </div>
        )}
      </div>

      <NewWorkspaceDialog
        open={workspaceDialogOpen}
        onOpenChange={setWorkspaceDialogOpen}
        factory={undefined}
        organizations={effectiveOrgs}
        teams={effectiveTeams}
        defaultOrganizationId={selectedOrgId}
        onCreate={async (payload) => {
          if (isSampleMode) return false;
          try {
            const res = await api.createWorkspace(payload);
            await onRefresh();
            await reloadOrg();
            await reloadInvites();
            setSelectedWorkspaceId(res.workspace.id);
            if (res.workspace.teamId) setSelectedTeamId(res.workspace.teamId);
            onNotice(`Created workspace ${res.workspace.name}.`);
            return true;
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not create workspace.");
            return false;
          }
        }}
      />
    </div>
  );
}
