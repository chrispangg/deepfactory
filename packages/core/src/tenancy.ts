import type {
  AuthInvitationRecord,
  AuthStore,
  OrganizationMemberRecord,
  OrganizationRecord,
  OrganizationRole,
  StateStore,
  TeamMemberRecord,
  TeamRecord,
  TeamRole,
  TenancyStore,
  WorkspaceListFilter,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from "@deepagentsdk/factory-protocol";
import type { AuthenticatedPrincipal } from "./auth-guardrails.ts";

export const DEFAULT_ORGANIZATION_ID = "org_default";
export const DEFAULT_ORGANIZATION_SLUG = "default";
export const DEFAULT_TEAM_ID = "team_default";
export const DEFAULT_WORKSPACE_ID = "ws-default";
export const PERSONAL_WORKSPACE_PREFIX = "personal-";

export interface TenancyMemberships {
  organizations: OrganizationMemberRecord[];
  teams: TeamMemberRecord[];
  workspaces: WorkspaceMemberRecord[];
}

export interface TenancyService {
  ensureReady(): Promise<void>;
  ensurePersonalWorkspace(userId: string): Promise<WorkspaceRecord>;
  personalWorkspaceId(userId: string): string;
  applyInvitation(invite: AuthInvitationRecord, userId: string): Promise<void>;
  getMemberships(userId: string): Promise<TenancyMemberships>;
  workspaceRole(userId: string, workspace: WorkspaceRecord): Promise<WorkspaceRole | null>;
  workspaceRoleFromMemberships(
    userId: string,
    workspace: WorkspaceRecord,
    memberships: TenancyMemberships,
  ): WorkspaceRole | null;
  canReadWorkspace(userId: string, workspace: WorkspaceRecord, memberships?: TenancyMemberships): Promise<boolean>;
  canWriteWorkspace(userId: string, workspace: WorkspaceRecord, memberships?: TenancyMemberships): Promise<boolean>;
  canManageWorkspace(userId: string, workspace: WorkspaceRecord): Promise<boolean>;
  canReadRun(userId: string, run: { workspaceId?: string; ownerUserId?: string }, memberships?: TenancyMemberships): Promise<boolean>;
  canWriteRun(userId: string, run: { workspaceId?: string; ownerUserId?: string }, memberships?: TenancyMemberships): Promise<boolean>;
  canReadTask(userId: string, task: { workspaceId?: string; ownerUserId?: string }, memberships?: TenancyMemberships): Promise<boolean>;
  canWriteTask(userId: string, task: { workspaceId?: string; ownerUserId?: string }, memberships?: TenancyMemberships): Promise<boolean>;
  listAccessibleWorkspaces(userId: string, filter?: WorkspaceListFilter, admin?: boolean): Promise<WorkspaceRecord[]>;
}

export function isOrganizationRole(value: unknown): value is OrganizationRole {
  return value === "owner" || value === "admin" || value === "member";
}

export function isTeamRole(value: unknown): value is TeamRole {
  return value === "admin" || value === "member";
}

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return value === "owner" || value === "editor" || value === "viewer";
}

export function workspaceRoleCanWrite(role: WorkspaceRole | null | undefined): boolean {
  return role === "owner" || role === "editor";
}

export function workspaceRoleCanManage(role: WorkspaceRole | null | undefined): boolean {
  return role === "owner";
}

export function organizationRoleCanManage(role: OrganizationRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function organizationRoleCanOwn(role: OrganizationRole | null | undefined): boolean {
  return role === "owner";
}

export function teamRoleCanManage(role: TeamRole | null | undefined): boolean {
  return role === "admin";
}

export function slugifyOrganizationName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "organization";
}

export function createTenancyService(options: { stateStore: StateStore }): TenancyService {
  const { stateStore } = options;
  const store = (): TenancyStore => {
    if (!stateStore.tenancy) {
      throw new Error("StateStore does not implement TenancyStore; use SqliteStateStore or PgStateStore.");
    }
    return stateStore.tenancy;
  };
  const authStore = (): AuthStore => {
    if (!stateStore.auth) {
      throw new Error("StateStore does not implement AuthStore; use SqliteStateStore or PgStateStore.");
    }
    return stateStore.auth;
  };

  let readyPromise: Promise<void> | null = null;

  const personalWorkspaceId = (userId: string) => `${PERSONAL_WORKSPACE_PREFIX}${userId}`;

  const ensureOwnerMembership = async (workspaceId: string, ownerUserId: string) => {
    const existing = await store().getWorkspaceMember(workspaceId, ownerUserId);
    if (!existing) {
      await store().addWorkspaceMember(workspaceId, ownerUserId, "owner");
    } else if (existing.role !== "owner") {
      await store().updateWorkspaceMember(workspaceId, ownerUserId, "owner");
    }
  };

  const ensurePersonalWorkspace = async (userId: string): Promise<WorkspaceRecord> => {
    const tenancy = store();
    const auth = authStore();
    const existing = (await stateStore.listWorkspaces({ kind: "personal", ownerUserId: userId, limit: 200 }))
      .find((workspace) => workspace.ownerUserId === userId && workspace.kind === "personal");
    if (existing) {
      await ensureOwnerMembership(existing.id, userId);
      return existing;
    }
    const user = await auth.getUser(userId);
    const now = new Date().toISOString();
    const id = personalWorkspaceId(userId);
    const byId = await stateStore.getWorkspace(id);
    if (byId) {
      const updated = await stateStore.updateWorkspace(id, {
        organizationId: null,
        teamId: null,
        ownerUserId: userId,
        kind: "personal",
      });
      await ensureOwnerMembership(id, userId);
      return updated ?? byId;
    }
    const workspace = await stateStore.createWorkspace({
      id,
      name: `${user?.name?.trim() || user?.email || "User"}'s Personal Space`,
      ownerUserId: userId,
      kind: "personal",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await tenancy.addWorkspaceMember(workspace.id, userId, "owner");
    return workspace;
  };

  const ensureReadyUncached = async () => {
    const auth = authStore();
    const tenancy = store();
    const users = await auth.listUsers();
    if (users.length === 0) return;
    const admin = users.find((user) => user.role === "admin" && !user.disabled) ??
      users.find((user) => user.role === "admin") ??
      users[0]!;

    // 1. Default organization + team owned by the first instance admin (or earliest user in tests).
    let defaultOrg = await tenancy.getOrganization(DEFAULT_ORGANIZATION_ID) ??
      await tenancy.getOrganizationBySlug(DEFAULT_ORGANIZATION_SLUG);
    if (!defaultOrg) {
      defaultOrg = await tenancy.createOrganization({
        id: DEFAULT_ORGANIZATION_ID,
        name: "Default Organization",
        slug: DEFAULT_ORGANIZATION_SLUG,
      });
    }
    const orgMembers = await tenancy.listOrganizationMembers(defaultOrg.id);
    const adminOrgMembership = orgMembers.find((member) => member.userId === admin.id);
    if (!adminOrgMembership) {
      await tenancy.addOrganizationMember(defaultOrg.id, admin.id, "owner");
    } else if (orgMembers.length === 1 && adminOrgMembership.role !== "owner") {
      await tenancy.updateOrganizationMember(defaultOrg.id, admin.id, "owner");
    }
    await tenancy.getOrganizationSettings(defaultOrg.id);

    const orgTeams = await tenancy.listTeams(defaultOrg.id);
    let defaultTeam = orgTeams.find((team) => team.id === DEFAULT_TEAM_ID) ??
      orgTeams.find((team) => team.name.toLowerCase() === "default");
    if (!defaultTeam) {
      defaultTeam = await tenancy.createTeam({
        id: DEFAULT_TEAM_ID,
        name: "Default",
        organizationId: defaultOrg.id,
      });
    }
    const adminTeamMembership = await tenancy.getTeamMember(defaultTeam.id, admin.id);
    if (!adminTeamMembership) {
      await tenancy.addTeamMember(defaultTeam.id, admin.id, "admin");
    }

    // 2. Existing workspaces without tenancy metadata move to the default org/team and admin owner.
    const allWorkspaces = await stateStore.listWorkspaces({ limit: 200 });
    for (const workspace of allWorkspaces) {
      if (workspace.kind === "personal") {
        const personalOwner = workspace.ownerUserId ?? admin.id;
        if (!workspace.ownerUserId) {
          await stateStore.updateWorkspace(workspace.id, {
            ownerUserId: personalOwner,
            kind: "personal",
            organizationId: null,
            teamId: null,
          });
        }
        await ensureOwnerMembership(workspace.id, personalOwner);
        await stateStore.assignWorkspacePrivateDataToUser?.(workspace.id, personalOwner);
        continue;
      }
      const ownerUserId = workspace.ownerUserId ?? admin.id;
      const needsOwnershipUpdate =
        !workspace.organizationId ||
        !workspace.teamId ||
        !workspace.ownerUserId ||
        !workspace.kind;
      if (needsOwnershipUpdate) {
        await stateStore.updateWorkspace(workspace.id, {
          organizationId: workspace.organizationId ?? defaultOrg.id,
          teamId: workspace.teamId ?? defaultTeam.id,
          ownerUserId,
          kind: "shared",
        });
      }
      const members = await tenancy.listWorkspaceMembers(workspace.id);
      if (members.length === 0 || !members.some((member) => member.userId === ownerUserId && member.role === "owner")) {
        await ensureOwnerMembership(workspace.id, ownerUserId);
      }
      await stateStore.assignWorkspacePrivateDataToUser?.(workspace.id, ownerUserId);
    }

    // 3. Default shared workspace for legacy standalone content.
    let defaultWorkspace = await stateStore.getWorkspace(DEFAULT_WORKSPACE_ID);
    if (!defaultWorkspace) {
      const existingDefault = (await stateStore.listWorkspaces({ limit: 200 })).find(
        (workspace) =>
          workspace.kind === "shared" &&
          workspace.organizationId === defaultOrg.id &&
          workspace.name === "Default Workspace",
      );
      if (existingDefault) {
        defaultWorkspace = existingDefault;
      } else {
        const now = new Date().toISOString();
        defaultWorkspace = await stateStore.createWorkspace({
          id: DEFAULT_WORKSPACE_ID,
          name: "Default Workspace",
          organizationId: defaultOrg.id,
          teamId: defaultTeam.id,
          ownerUserId: admin.id,
          kind: "shared",
          factoryChoice: "auto",
          repos: [],
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        await tenancy.addWorkspaceMember(defaultWorkspace.id, admin.id, "owner");
      }
    }
    const defaultOwner = defaultWorkspace.ownerUserId ?? admin.id;
    await ensureOwnerMembership(defaultWorkspace.id, defaultOwner);
    await stateStore.assignWorkspacePrivateDataToUser?.(defaultWorkspace.id, defaultOwner);

    // 4. Private personal spaces for every user.
    for (const user of users) {
      if (!user.disabled) await ensurePersonalWorkspace(user.id);
    }

    // 5. Legacy standalone runs/tasks are assigned to the default shared workspace owned by admin.
    await tenancy.assignUnownedRuns(defaultWorkspace.id, admin.id);
    await tenancy.assignUnownedTasks(defaultWorkspace.id, admin.id);
  };

  const ensureReady = async () => {
    if (!stateStore.tenancy || !stateStore.auth) return;
    // Always re-check after users change; the work is idempotent and uses a quick SELECT per table.
    if (!readyPromise) {
      readyPromise = ensureReadyUncached().catch((err) => {
        readyPromise = null;
        throw err;
      });
    }
    await readyPromise;
  };

  const applyInvitation = async (invite: AuthInvitationRecord, userId: string) => {
    const tenancy = store();
    const auth = authStore();
    const scope = invite.scope ?? "instance";
    if (scope === "instance") {
      const role = invite.role === "admin" ? "admin" : "member";
      await auth.updateAuthUser(userId, { role });
      return;
    }
    if (scope === "organization") {
      const organizationId = invite.organizationId;
      if (!organizationId) return;
      if (!(await tenancy.getOrganization(organizationId))) return;
      const role = isOrganizationRole(invite.role) ? invite.role : "member";
      await tenancy.addOrganizationMember(organizationId, userId, role);
      return;
    }
    if (scope === "team") {
      const teamId = invite.teamId;
      if (!teamId) return;
      const team = await tenancy.getTeam(teamId);
      if (!team) return;
      const role = isTeamRole(invite.role) ? invite.role : "member";
      await tenancy.addTeamMember(teamId, userId, role);
      const existingOrg = await tenancy.getOrganizationMember(team.organizationId, userId);
      if (!existingOrg) {
        await tenancy.addOrganizationMember(team.organizationId, userId, "member");
      }
      return;
    }
    if (scope === "workspace") {
      const workspaceId = invite.workspaceId;
      if (!workspaceId) return;
      const workspace = await stateStore.getWorkspace(workspaceId);
      if (!workspace) return;
      const role = isWorkspaceRole(invite.role) ? invite.role : "viewer";
      // Personal spaces stay owner-only; invitations may only add members to shared workspaces.
      if (workspace.kind === "personal") return;
      const existing = await tenancy.getWorkspaceMember(workspaceId, userId);
      if (existing?.role === "owner" && role !== "owner") return;
      await tenancy.addWorkspaceMember(workspaceId, userId, role);
    }
  };

  const getMemberships = async (userId: string): Promise<TenancyMemberships> => {
    const tenancy = store();
    const [organizations, teams, workspaces] = await Promise.all([
      tenancy.listOrganizationMembershipsForUser(userId),
      tenancy.listTeamMembershipsForUser(userId),
      tenancy.listWorkspaceMembershipsForUser(userId),
    ]);
    return { organizations, teams, workspaces };
  };

  const workspaceRoleFromMemberships = (
    userId: string,
    workspace: WorkspaceRecord,
    memberships: TenancyMemberships,
  ): WorkspaceRole | null => {
    if (workspace.kind === "personal") {
      return workspace.ownerUserId === userId ? "owner" : null;
    }
    const member = memberships.workspaces.find((m) => m.workspaceId === workspace.id && m.userId === userId);
    if (member) return member.role;
    // A legacy shared workspace with no owner/member row still belongs to its recorded owner.
    if (workspace.ownerUserId === userId && memberships.workspaces.every((m) => m.workspaceId !== workspace.id)) {
      return "owner";
    }
    return null;
  };

  const workspaceRole = async (userId: string, workspace: WorkspaceRecord): Promise<WorkspaceRole | null> => {
    if (workspace.kind === "personal") {
      return workspace.ownerUserId === userId ? "owner" : null;
    }
    if (workspace.ownerUserId === userId) {
      const member = await store().getWorkspaceMember(workspace.id, userId);
      return member?.role ?? "owner";
    }
    const member = await store().getWorkspaceMember(workspace.id, userId);
    return member?.role ?? null;
  };

  const canReadWorkspace = async (userId: string, workspace: WorkspaceRecord, memberships?: TenancyMemberships) => {
    if (memberships) return workspaceRoleFromMemberships(userId, workspace, memberships) !== null;
    if (workspace.kind === "personal") return workspace.ownerUserId === userId;
    if (workspace.ownerUserId === userId) return true;
    return (await store().getWorkspaceMember(workspace.id, userId)) !== null;
  };

  const canWriteWorkspace = async (userId: string, workspace: WorkspaceRecord, memberships?: TenancyMemberships) => {
    const role = memberships
      ? workspaceRoleFromMemberships(userId, workspace, memberships)
      : await workspaceRole(userId, workspace);
    return workspaceRoleCanWrite(role);
  };

  const canManageWorkspace = async (userId: string, workspace: WorkspaceRecord) => {
    const role = await workspaceRole(userId, workspace);
    return workspaceRoleCanManage(role);
  };

  const canAccessResource = async (
    userId: string,
    resource: { workspaceId?: string; ownerUserId?: string },
    write: boolean,
    memberships?: TenancyMemberships,
  ) => {
    if (resource.workspaceId) {
      const workspace = await stateStore.getWorkspace(resource.workspaceId);
      if (!workspace) return false;
      const role = memberships
        ? workspaceRoleFromMemberships(userId, workspace, memberships)
        : await workspaceRole(userId, workspace);
      return write ? workspaceRoleCanWrite(role) : role !== null;
    }
    if (resource.ownerUserId) {
      // Standalone content lives in the creator's private personal space: owner only.
      return resource.ownerUserId === userId;
    }
    return false;
  };

  const listAccessibleWorkspaces = async (userId: string, filter: WorkspaceListFilter = {}, admin = false) => {
    const workspaces = await stateStore.listWorkspaces(filter);
    const memberships = await getMemberships(userId);
    return workspaces.filter((workspace) => {
      if (workspace.kind === "personal") return workspace.ownerUserId === userId;
      if (admin) {
        // Instance admins can manage memberships but cannot read workspace content without membership.
        return workspaceRoleFromMemberships(userId, workspace, memberships) !== null;
      }
      return workspaceRoleFromMemberships(userId, workspace, memberships) !== null;
    });
  };

  return {
    ensureReady,
    ensurePersonalWorkspace,
    personalWorkspaceId,
    applyInvitation,
    getMemberships,
    workspaceRole,
    workspaceRoleFromMemberships,
    canReadWorkspace,
    canWriteWorkspace,
    canManageWorkspace,
    canReadRun: (userId, run, memberships) => canAccessResource(userId, run, false, memberships),
    canWriteRun: (userId, run, memberships) => canAccessResource(userId, run, true, memberships),
    canReadTask: (userId, task, memberships) => canAccessResource(userId, task, false, memberships),
    canWriteTask: (userId, task, memberships) => canAccessResource(userId, task, true, memberships),
    listAccessibleWorkspaces,
  };
}

/** Convenience helper for callers that only need the public principal id list. */
export function principalIsInstanceAdmin(principal: AuthenticatedPrincipal | null): boolean {
  return principal?.isAdmin === true || principal?.role === "admin";
}

export function principalCanManageWorkspaceMembers(
  principal: AuthenticatedPrincipal | null,
  workspaceOwner: string | undefined,
): boolean {
  if (!principal) return false;
  if (principalIsInstanceAdmin(principal)) return true;
  return workspaceOwner !== undefined && workspaceOwner === principal.userId;
}

export function organizationRoleFromPrincipal(
  principal: AuthenticatedPrincipal | null,
  organizationId: string,
): OrganizationRole | null {
  const membership = principal?.orgMemberships?.find((m) => m.organizationId === organizationId);
  return membership?.role ?? null;
}

export function teamRoleFromPrincipal(
  principal: AuthenticatedPrincipal | null,
  teamId: string,
): TeamRole | null {
  const membership = principal?.teamMemberships?.find((m) => m.teamId === teamId);
  return membership?.role ?? null;
}

export type { OrganizationRecord, TeamRecord };
