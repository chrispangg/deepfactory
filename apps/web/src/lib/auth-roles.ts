import type { AuthMeResponse } from "./api-client";

export type PrincipalRole = NonNullable<AuthMeResponse["role"]>;

/** What the signed-in account may do in the Control Plane. Auth-off and sample mode allow everything. */
export interface AuthCapabilities {
  canWrite: boolean;
  canMessage: boolean;
  canManageFactory: boolean;
  canManageTasks: boolean;
  canManageRuns: boolean;
  canManageLibrary: boolean;
  canApproveGate: boolean;
  canAnswerQuestion: boolean;
  canCreateFactory: boolean;
  isScoped: boolean;
}

const FULL_ACCESS: AuthCapabilities = {
  canWrite: true,
  canMessage: true,
  canManageFactory: true,
  canManageTasks: true,
  canManageRuns: true,
  canManageLibrary: true,
  canApproveGate: true,
  canAnswerQuestion: true,
  canCreateFactory: true,
  isScoped: false,
};

const READ_ONLY: AuthCapabilities = {
  canWrite: false,
  canMessage: false,
  canManageFactory: false,
  canManageTasks: false,
  canManageRuns: false,
  canManageLibrary: false,
  canApproveGate: false,
  canAnswerQuestion: false,
  canCreateFactory: false,
  isScoped: false,
};

const SCOPED_ROLE_CAPABILITIES: Record<
  Exclude<PrincipalRole, "admin" | "member" | "operator">,
  Omit<AuthCapabilities, "isScoped">
> = {
  owner: {
    canWrite: true,
    canMessage: true,
    canManageFactory: true,
    canManageTasks: true,
    canManageRuns: true,
    canManageLibrary: true,
    canApproveGate: true,
    canAnswerQuestion: true,
    canCreateFactory: false,
  },
  manager: {
    canWrite: true,
    canMessage: true,
    canManageFactory: false,
    canManageTasks: true,
    canManageRuns: true,
    canManageLibrary: true,
    canApproveGate: false,
    canAnswerQuestion: true,
    canCreateFactory: false,
  },
  approver: {
    canWrite: false,
    canMessage: false,
    canManageFactory: false,
    canManageTasks: false,
    canManageRuns: false,
    canManageLibrary: false,
    canApproveGate: true,
    canAnswerQuestion: false,
    canCreateFactory: false,
  },
  viewer: {
    canWrite: false,
    canMessage: false,
    canManageFactory: false,
    canManageTasks: false,
    canManageRuns: false,
    canManageLibrary: false,
    canApproveGate: false,
    canAnswerQuestion: false,
    canCreateFactory: false,
  },
};

function isScopedRole(role: string): role is keyof typeof SCOPED_ROLE_CAPABILITIES {
  return (
    role === "owner" || role === "manager" || role === "approver" || role === "viewer"
  );
}

/**
 * Resolves the UI capability set from `/api/auth/me`. Auth disabled (or sample data, where there
 * is no auth state) gets full access; global viewers are read-only; factory-scoped principals
 * follow the server's factory-role capability matrix.
 */
export function authCapabilities(auth: AuthMeResponse | null | undefined): AuthCapabilities {
  if (!auth || !auth.authEnabled || !auth.authenticated || !auth.role) return FULL_ACCESS;
  if (Array.isArray(auth.factories)) {
    if (!isScopedRole(auth.role)) return { ...READ_ONLY, isScoped: true };
    return { ...SCOPED_ROLE_CAPABILITIES[auth.role], isScoped: true };
  }
  if (auth.role === "admin" || auth.role === "member" || auth.role === "operator") return FULL_ACCESS;
  return READ_ONLY;
}
