import type { FactoryRole, OrganizationRole, TeamRole } from "@/types/api";

export function factoryRoleLabel(role: FactoryRole | string | null | undefined): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "manager":
      return "Manager";
    case "approver":
      return "Approver";
    case "viewer":
      return "Viewer";
    default:
      return "No access";
  }
}

export function organizationRoleLabel(role: OrganizationRole | null | undefined): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "admin":
      return "Admin";
    case "member":
      return "Member";
    default:
      return "";
  }
}

export function teamRoleLabel(role: TeamRole | null | undefined): string {
  switch (role) {
    case "admin":
      return "Admin";
    case "member":
      return "Member";
    default:
      return "";
  }
}

export function factoryRoleCanManageMembers(role: FactoryRole | string | null | undefined): boolean {
  return role === "owner";
}
