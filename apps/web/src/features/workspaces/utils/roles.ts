import type {
  OrganizationRole,
  TeamRole,
  WorkspaceRole,
} from "@/types/api";

export function workspaceRoleLabel(role: WorkspaceRole | null | undefined): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "editor":
      return "Editor";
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

export function workspaceRoleCanWrite(role: WorkspaceRole | null | undefined): boolean {
  return role === "owner" || role === "editor";
}

export function workspaceRoleCanManage(role: WorkspaceRole | null | undefined): boolean {
  return role === "owner";
}
