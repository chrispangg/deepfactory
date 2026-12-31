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
import { NewFactoryDialog } from "@/components/new-factory-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  api,
  type AdminInvitationRecord,
  type AuthMeResponse,
} from "@/lib/api-client";
import { managerRoute, ADMIN_ROUTES } from "@/lib/control-plane-routes";
import { SAMPLE_ORGANIZATIONS, SAMPLE_TEAMS } from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type {
  OrganizationDetailResponse,
  OrganizationMemberRecord,
  OrganizationRecord,
  OrganizationFactoryMetadata,
  TeamDetailResponse,
  TeamMemberRecord,
  TeamRecord,
  FactoryMemberRecord,
  FactorySummaryItem,
} from "@/types/api";
import { MembersInvitePanel, type AccessMemberRow } from "./members-invite-panel";
import { organizationRoleLabel, teamRoleLabel, factoryRoleLabel } from "../utils/roles";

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

const SAMPLE_FACTORY_MEMBERS: FactoryMemberRecord[] = [
  {
    id: "fm_sample_ada",
    factoryId: "ws-sample-storefront",
    userId: "usr_sample_ada",
    role: "owner",
    name: "Ada Lovelace",
    email: "ada@example.com",
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-20T08:00:00.000Z",
  },
  {
    id: "fm_sample_omar",
    factoryId: "ws-sample-storefront",
    userId: "usr_sample_omar",
    role: "manager",
    name: "Omar Hassan",
    email: "omar@example.com",
    createdAt: "2026-12-20T08:05:00.000Z",
    updatedAt: "2026-12-20T08:05:00.000Z",
  },
  {
    id: "fm_sample_vera",
    factoryId: "ws-sample-storefront",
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
    scope: "factory",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    factoryId: "ws-sample-storefront",
    status: "pending",
    expiresAt: "2027-01-01T00:00:00.000Z",
    createdAt: "2026-12-23T00:00:00.000Z",
  },
  {
    id: "inv_sample_expired",
    email: "former-contractor@example.com",
    role: "manager",
    scope: "factory",
    organizationId: "org-sample-acme",
    teamId: "team-sample-platform",
    factoryId: "ws-sample-storefront",
    status: "expired",
    expiresAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-11-20T00:00:00.000Z",
  },
];

export interface FactoryAccessViewProps {
  isSampleMode: boolean;
  authState: AuthMeResponse | null;
  organizations: OrganizationRecord[];
  teams: TeamRecord[];
  factories: FactorySummaryItem[];
  activeFactoryId: string | null;
  onRefresh: () => Promise<void>;
  onNotice: (message: string) => void;
}

function scopeRoleOptions(scope: "organization" | "team" | "factory") {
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
    { value: "manager", label: "Manager" },
    { value: "approver", label: "Approver" },
    { value: "viewer", label: "Viewer" },
  ];
}

export function FactoryAccessView({
  isSampleMode,
  authState,
  organizations,
  teams,
  factories,
  activeFactoryId,
  onRefresh,
  onNotice,
}: FactoryAccessViewProps) {
  const searchParams = useSearchParams();
  const queryFactoryId = searchParams.get("factory") ?? searchParams.get("workspace");
  const queryOrgId = searchParams.get("org");
  const queryTeamId = searchParams.get("team");
  const queryFactory = factories.find((item) => item.factory.id === queryFactoryId)?.factory;
  const initialAdmin = Boolean(
    isSampleMode || authState?.isAdmin || authState?.role === "admin",
  );
  const myOrgs = useMemo(
    () =>
      Object.entries(authState?.organizationRoles ?? {}).map(([organizationId, role]) => ({
        organizationId,
        role,
      })),
    [authState?.organizationRoles],
  );
  const myTeams = useMemo(
    () =>
      Object.entries(authState?.teamRoles ?? {}).map(([teamId, role]) => ({ teamId, role })),
    [authState?.teamRoles],
  );
  const myFactories = useMemo(
    () =>
      Object.entries(authState?.factoryRoles ?? {}).map(([factoryId, role]) => ({
        factoryId,
        role,
      })),
    [authState?.factoryRoles],
  );
  const orgMemberIds = useMemo(
    () => new Set(myOrgs.map((member) => member.organizationId)),
    [myOrgs],
  );
  const teamMemberIds = useMemo(
    () => new Set(myTeams.map((member) => member.teamId)),
    [myTeams],
  );
  const orgAdminIds = useMemo(
    () =>
      new Set(
        myOrgs
          .filter((member) => member.role === "owner" || member.role === "admin")
          .map((member) => member.organizationId),
      ),
    [myOrgs],
  );
  const canViewOrg = (id?: string) =>
    Boolean(id && (initialAdmin || orgMemberIds.has(id)));
  const initialOrgCandidate =
    queryOrgId ??
    queryFactory?.organizationId ??
    factories.find((item) => item.factory.id === activeFactoryId)?.factory.organizationId ??
    organizations[0]?.id ??
    "";
  const initialOrgId = canViewOrg(initialOrgCandidate) ? initialOrgCandidate : "";
  const initialTeamCandidate =
    queryTeamId ??
    (queryFactory?.teamId && queryFactory.organizationId === initialOrgId
      ? queryFactory.teamId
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
  const [selectedFactoryId, setSelectedFactoryId] = useState(queryFactoryId ?? "");
  const [orgDetail, setOrgDetail] = useState<OrganizationDetailResponse | null>(null);
  const [teamDetail, setTeamDetail] = useState<TeamDetailResponse | null>(null);
  const [factoryMembers, setFactoryMembers] = useState<FactoryMemberRecord[]>([]);
  const [factoryCandidates, setFactoryCandidates] = useState<
    Array<{ userId: string; name: string; email: string; sourceRole?: string }>
  >([]);
  const [invitations, setInvitations] = useState<AdminInvitationRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [factoryDialogOpen, setFactoryDialogOpen] = useState(false);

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
    if (queryFactoryId && !selectedFactoryId) setSelectedFactoryId(queryFactoryId);
  }, [queryFactoryId, selectedFactoryId]);

  useEffect(() => {
    if (selectedOrgId) return;
    const queryWs = factories.find(
      (item) => item.factory.id === (queryFactoryId ?? selectedFactoryId),
    )?.factory;
    const candidate =
      queryOrgId ??
      queryWs?.organizationId ??
      factories.find((item) => item.factory.id === activeFactoryId)?.factory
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
    activeFactoryId,
    effectiveOrgs,
    isInstanceAdmin,
    queryOrgId,
    queryFactoryId,
    selectedOrgId,
    selectedFactoryId,
    factories,
  ]);

  const reloadOrg = useCallback(async () => {
    if (
      !selectedOrgId ||
      (!isSampleMode && !isInstanceAdmin && !effectiveOrgs.some((org) => org.id === selectedOrgId))
    ) {
      setOrgDetail(null);
      return;
    }
    if (isSampleMode) {
      const org = effectiveOrgs.find((item) => item.id === selectedOrgId) ?? effectiveOrgs[0]!;
      const sampleFactoryMeta: OrganizationFactoryMetadata[] = factories
        .filter((item) => item.factory.kind !== "personal" && item.factory.organizationId === org.id)
        .map((item) => ({
          id: item.factory.id,
          name: item.factory.name,
          organizationId: item.factory.organizationId,
          teamId: item.factory.teamId,
          ownerUserId: item.factory.ownerUserId,
          kind: item.factory.kind ?? "shared",
          status: item.factory.status,
          version: item.factory.version,
          memberCount: 3,
          createdAt: item.factory.createdAt,
          updatedAt: item.factory.updatedAt,
        }));
      setOrgDetail({
        organization: org,
        members: SAMPLE_ORG_MEMBERS.filter((member) => member.organizationId === org.id),
        teams: effectiveTeams.filter((team) => team.organizationId === org.id),
        factories: sampleFactoryMeta,
        settings: {},
        role: "owner",
      });
      return;
    }
    try {
      const detail = await api.getOrganization(selectedOrgId);
      setOrgDetail(detail);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load organization.");
    }
  }, [effectiveOrgs, effectiveTeams, isInstanceAdmin, isSampleMode, selectedOrgId, factories]);

  const reloadTeam = useCallback(async () => {
    if (!selectedTeamId) {
      setTeamDetail(null);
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
      setTeamDetail(
        team
          ? {
              team,
              members: SAMPLE_TEAM_MEMBERS.filter((member) => member.teamId === team.id),
              organizationId: team.organizationId,
            }
          : null,
      );
      return;
    }
    try {
      const detail = await api.getTeam(selectedTeamId);
      setTeamDetail(detail);
    } catch (err) {
      setTeamDetail(null);
      setError(err instanceof Error ? err.message : "Could not load team.");
    }
  }, [effectiveTeams, isInstanceAdmin, isSampleMode, orgAdminIds, orgDetail?.role, selectedOrgId, selectedTeamId, teamMemberIds]);

  const reloadFactory = useCallback(async () => {
    if (!selectedFactoryId) {
      setFactoryMembers([]);
      setFactoryCandidates([]);
      return;
    }
    if (isSampleMode) {
      setFactoryMembers(
        selectedFactoryId === "ws-sample-storefront"
          ? SAMPLE_FACTORY_MEMBERS
          : [],
      );
      setFactoryCandidates([]);
      return;
    }
    try {
      const [membersRes, candidatesRes] = await Promise.all([
        api.getFactoryMembers(selectedFactoryId).catch(() => null),
        api.getFactoryInviteCandidates(selectedFactoryId).catch(() => null),
      ]);
      setFactoryMembers(membersRes?.members ?? []);
      setFactoryCandidates(candidatesRes?.candidates ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load factory members.");
    }
  }, [isSampleMode, selectedFactoryId]);

  const reloadInvites = useCallback(async () => {
    if (isSampleMode) return;
    const targets: Array<{ scope: "organization" | "team" | "factory"; id: string }> = [];
    if (selectedOrgId) targets.push({ scope: "organization", id: selectedOrgId });
    if (selectedTeamId) targets.push({ scope: "team", id: selectedTeamId });
    const meta =
      orgDetail?.factories?.find((item) => item.id === selectedFactoryId) ??
      factories.find((item) => item.factory.id === selectedFactoryId)?.factory;
    if (selectedFactoryId && meta?.kind !== "personal") {
      targets.push({ scope: "factory", id: selectedFactoryId });
    }
    const results = await Promise.all(
      targets.map((target) =>
        api
          .listTargetInvitations(target.scope, target.id)
          .then((res) =>
            res.invitations.map((invite) => ({
              ...invite,
              scope: target.scope,
              targetType: target.scope,
              targetId: target.id,
              ...(target.scope === "organization" ? { organizationId: target.id } : {}),
              ...(target.scope === "team" ? { teamId: target.id } : {}),
              ...(target.scope === "factory" ? { factoryId: target.id } : {}),
            })),
          )
          .catch(() => [] as AdminInvitationRecord[]),
      ),
    );
    setInvitations(results.flat());
  }, [factories, isSampleMode, orgDetail?.factories, selectedFactoryId, selectedOrgId, selectedTeamId]);

  useEffect(() => {
    void reloadOrg();
  }, [reloadOrg]);
  useEffect(() => {
    void reloadTeam();
  }, [reloadTeam]);
  useEffect(() => {
    void reloadFactory();
  }, [reloadFactory]);
  useEffect(() => {
    void reloadInvites();
  }, [reloadInvites]);

  const reloadAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([onRefresh(), reloadOrg(), reloadTeam(), reloadFactory(), reloadInvites()]);
    } finally {
      setLoading(false);
    }
  }, [onRefresh, reloadInvites, reloadOrg, reloadTeam, reloadFactory]);

  const org = orgDetail?.organization ?? effectiveOrgs.find((item) => item.id === selectedOrgId) ?? null;
  const orgTeams = useMemo(() => {
    const source = orgDetail?.teams ?? effectiveTeams.filter((team) => team.organizationId === selectedOrgId);
    return source;
  }, [effectiveTeams, orgDetail?.teams, selectedOrgId]);
  const providerSharedMetas = useMemo<OrganizationFactoryMetadata[]>(
    () =>
      factories
        .filter((item) => item.factory.kind !== "personal")
        .map((item) => ({
          id: item.factory.id,
          name: item.factory.name,
          organizationId: item.factory.organizationId,
          teamId: item.factory.teamId,
          ownerUserId: item.factory.ownerUserId,
          kind: item.factory.kind ?? "shared",
          status: item.factory.status,
          version: item.factory.version,
          memberCount: undefined,
          createdAt: item.factory.createdAt,
          updatedAt: item.factory.updatedAt,
        })),
    [factories],
  );
  const orgFactories = useMemo<OrganizationFactoryMetadata[]>(() => {
    if (!selectedOrgId) return providerSharedMetas;
    if (orgDetail?.factories) return orgDetail.factories;
    return providerSharedMetas.filter(
      (factory) => factory.organizationId === selectedOrgId,
    );
  }, [orgDetail?.factories, providerSharedMetas, selectedOrgId]);
  const selectedFactoryMeta = useMemo(
    () =>
      orgFactories.find((item) => item.id === selectedFactoryId) ??
      providerSharedMetas.find((item) => item.id === selectedFactoryId) ??
      null,
    [orgFactories, providerSharedMetas, selectedFactoryId],
  );
  const personalFactory = factories.find((item) => item.factory.kind === "personal");

  const orgRole = orgDetail?.role ?? null;
  const canManageOrg = isInstanceAdmin || orgRole === "owner" || orgRole === "admin";
  const currentUserId = authState?.userId ?? null;
  const teamRole =
    teamDetail?.members?.find((member) => member.userId === currentUserId)?.role ??
    myTeams.find((member) => member.teamId === selectedTeamId)?.role ??
    null;
  const canManageTeam = isInstanceAdmin || canManageOrg || teamRole === "admin";
  const factoryRole =
    factoryMembers.find((member) => member.userId === currentUserId)?.role ??
    myFactories.find((member) => member.factoryId === selectedFactoryId)?.role ??
    (selectedFactoryMeta?.ownerUserId && selectedFactoryMeta.ownerUserId === currentUserId
      ? "owner"
      : null);
  const canManageFactory = isInstanceAdmin || factoryRole === "owner";

  const invitesFor = useCallback(
    (scope: "organization" | "team" | "factory", targetId: string) => {
      if (isSampleMode) {
        return SAMPLE_INVITATIONS.filter((invite) => {
          if (invite.scope !== scope) return false;
          if (scope === "organization") return invite.organizationId === targetId || invite.targetId === targetId;
          if (scope === "team") return invite.teamId === targetId || invite.targetId === targetId;
          return invite.factoryId === targetId || invite.targetId === targetId;
        });
      }
      return invitations.filter((invite) => {
        if (invite.scope !== scope) return false;
        if (scope === "organization") return invite.organizationId === targetId || invite.targetId === targetId;
        if (scope === "team") return invite.teamId === targetId || invite.targetId === targetId;
        return invite.factoryId === targetId || invite.targetId === targetId;
      });
    },
    [invitations, isSampleMode],
  );

  const orgMembers: AccessMemberRow[] =
    orgDetail?.members ?? (isSampleMode ? SAMPLE_ORG_MEMBERS : []);
  const teamMembers: AccessMemberRow[] = teamDetail?.members ?? [];
  const wsMembers: AccessMemberRow[] = factoryMembers;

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
      setSelectedFactoryId("");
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

  const handleDeleteFactory = async (factoryId: string, factoryName: string) => {
    if (isSampleMode) return;
    if (
      !window.confirm(
        `Delete factory "${factoryName}"? Its shared tasks, documents, and private chats will be removed. This cannot be undone.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      await api.deleteFactory(factoryId);
      setSelectedFactoryId("");
      await onRefresh();
      await reloadOrg();
      onNotice(`Deleted factory ${factoryName}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete factory.");
    }
  };

  const factoryPanel =
    selectedFactoryId && selectedFactoryMeta ? (
                <section
                  aria-label="Factory settings and members"
                  className="space-y-4 rounded-md border border-border bg-card p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h2 className="font-display text-2xl text-foreground">
                        {selectedFactoryMeta.name}
                      </h2>
                      <p className="font-mono text-[11px] text-muted-foreground">
                        {selectedFactoryMeta.kind === "personal" ? "Personal Factory" : "Shared Factory"}
                        {selectedFactoryMeta.teamId
                          ? ` · ${effectiveTeams.find((team) => team.id === selectedFactoryMeta.teamId)?.name ?? selectedFactoryMeta.teamId}`
                          : ""}
                        {" · "}
                        {selectedFactoryMeta.status}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {factoryRoleLabel(
                          factoryRole ??
                            (selectedFactoryMeta.ownerUserId === currentUserId ? "owner" : null),
                        )}
                      </Badge>
                      <Button asChild size="sm" variant="outline" className="font-mono text-xs">
                        <Link href={managerRoute(selectedFactoryMeta.id)}>
                          <ExternalLink className="mr-1.5 size-3.5" aria-hidden />
                          Open factory
                        </Link>
                      </Button>
                      {canManageFactory && selectedFactoryMeta.kind !== "personal" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isSampleMode}
                          onClick={() =>
                            void handleDeleteFactory(selectedFactoryMeta.id, selectedFactoryMeta.name)
                          }
                          className="font-mono text-xs"
                        >
                          Delete
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 font-mono text-[11px] text-muted-foreground">
                    <span>
                      Shared: <strong className="text-foreground">Tasks · Library · Repos · Runs</strong>
                      {" · "}Private: <strong className="text-foreground">Manager chat</strong>
                    </span>
                    <Link
                      href={managerRoute(selectedFactoryMeta.id)}
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-signal-text underline-offset-4 hover:underline"
                    >
                      <Settings2 className="size-3" aria-hidden />
                      Factory factory settings
                    </Link>
                  </div>

                  {selectedFactoryMeta.kind === "personal" ? (
                    <p className="rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-[10px] text-muted-foreground">
                      Owner-only · no members · no invitations
                    </p>
                  ) : (
                    <MembersInvitePanel
                      scope="factory"
                      targetId={selectedFactoryMeta.id}
                      targetName={selectedFactoryMeta.name}
                      members={wsMembers}
                      invitations={invitesFor("factory", selectedFactoryMeta.id)}
                      roleOptions={scopeRoleOptions("factory")}
                      currentUserId={currentUserId}
                      canManage={canManageFactory}
                      canLeave={Boolean(factoryRole)}
                      protectedUserId={selectedFactoryMeta.ownerUserId}
                      inviteCandidates={factoryCandidates}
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
              Factories &amp; access
            </h1>
            <p className="mt-1 font-mono text-[11px] text-muted-foreground">
              Organizations → Teams → Factories · one-time invite links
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
              onClick={() => setFactoryDialogOpen(true)}
              className="text-xs"
            >
              <Plus className="mr-1.5 size-3.5" aria-hidden />
              New factory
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

        {personalFactory && (
          <section
            aria-label="Personal Factory"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-signal/35 bg-signal-surface/20 p-3.5"
          >
            <div className="flex items-start gap-2.5">
              <Lock className="mt-0.5 size-4 shrink-0 text-signal-text" aria-hidden />
              <div>
                <h2 className="font-mono text-xs font-semibold text-foreground">
                  {personalFactory.factory.name}
                  <Badge variant="outline" className="ml-2 align-middle text-[10px]">
                    Personal Factory
                  </Badge>
                </h2>
                <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                  Owner-only · not shareable · not invitable
                </p>
              </div>
            </div>
            <Button asChild size="sm" variant="outline" className="font-mono text-xs">
              <Link href={managerRoute(personalFactory.factory.id)}>Open Personal Factory</Link>
            </Button>
          </section>
        )}

        {effectiveOrgs.length === 0 ? (
          <div className="space-y-4">
            {providerSharedMetas.length > 0 && (
              <section className="space-y-3 rounded-md border border-border bg-card p-4">
                <div>
                  <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                    Shared Factories you belong to
                  </h2>
                  <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                    Direct Factory memberships
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {providerSharedMetas.map((factory) => (
                    <button
                      key={factory.id}
                      type="button"
                      onClick={() => setSelectedFactoryId(factory.id)}
                      className={cn(
                        "rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-signal",
                        selectedFactoryId === factory.id
                          ? "border-signal bg-secondary text-foreground"
                          : "border-border text-muted-foreground hover:border-signal hover:text-foreground",
                      )}
                    >
                      {factory.name}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {factoryPanel}
            <section className="rounded-md border border-border bg-card p-5">
              <h2 className="font-display text-xl text-foreground">Create an organization</h2>
              <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                Organizations group teams and shared Factories.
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
                    setSelectedFactoryId("");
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
                        setSelectedFactoryId("");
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
                    <p className="px-1 py-1 font-mono text-[10px] text-muted-foreground">None</p>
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
                    Shared Factories
                  </h2>
                  <span className="font-mono text-[10px] text-muted-foreground">{orgFactories.length}</span>
                </div>
                <div className="space-y-1">
                  {orgFactories.map((factory) => (
                    <button
                      key={factory.id}
                      type="button"
                      onClick={() => {
                        setSelectedFactoryId(factory.id);
                        if (factory.teamId) setSelectedTeamId("");
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal",
                        selectedFactoryId === factory.id
                          ? "bg-secondary text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="truncate">{factory.name}</span>
                      <span className="shrink-0 text-[10px]">{factory.status}</span>
                    </button>
                  ))}
                  {orgFactories.length === 0 && (
                    <p className="px-1 py-1 font-mono text-[11px] text-muted-foreground">
                      No shared Factories in this organization yet.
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

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2">
                    <span className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                      Default factory · next release
                    </span>
                    <Button asChild size="sm" variant="outline" className="h-7 font-mono text-[11px]">
                      <Link href={ADMIN_ROUTES.factory}>Server factory</Link>
                    </Button>
                  </div>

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
                            setSelectedFactoryId("");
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
                        {teamRoleLabel(teamRole as "admin" | "member" | null) || (canManageTeam ? "Admin" : "Member")}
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
                  <p className="font-mono text-[10px] text-muted-foreground">
                    Team membership does not grant Factory access by itself.
                  </p>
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

              {factoryPanel}

              {!selectedFactoryId && !selectedTeamId && org && (
                <section className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                  Select a team or shared Factory on the left to manage its members and
                  invitation links, or create a new factory for this organization.
                </section>
              )}
            </div>
          </div>
        )}
      </div>

      <NewFactoryDialog
        open={factoryDialogOpen}
        onOpenChange={setFactoryDialogOpen}
        factory={undefined}
        organizations={effectiveOrgs}
        teams={effectiveTeams}
        defaultOrganizationId={selectedOrgId}
        onCreate={async (payload) => {
          if (isSampleMode) return false;
          try {
            const res = await api.createFactory(payload);
            await onRefresh();
            await reloadOrg();
            await reloadInvites();
            setSelectedFactoryId(res.factory.id);
            if (res.factory.teamId) setSelectedTeamId(res.factory.teamId);
            onNotice(`Created factory ${res.factory.name}.`);
            return true;
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not create factory.");
            return false;
          }
        }}
      />
    </div>
  );
}
