import { browserStorage } from "@/lib/browser-storage";

export interface ActiveWorkspaceContext {
  workspaceId?: string;
  organizationId?: string;
  teamId?: string;
}

const ACTIVE_CONTEXT_KEY = "deepfactory:active-context";

export function getActiveWorkspaceContext(): ActiveWorkspaceContext {
  const raw = browserStorage.get(ACTIVE_CONTEXT_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(typeof parsed.workspaceId === "string" && parsed.workspaceId
        ? { workspaceId: parsed.workspaceId }
        : {}),
      ...(typeof parsed.organizationId === "string" && parsed.organizationId
        ? { organizationId: parsed.organizationId }
        : {}),
      ...(typeof parsed.teamId === "string" && parsed.teamId ? { teamId: parsed.teamId } : {}),
    };
  } catch {
    return {};
  }
}

export function setActiveWorkspaceContext(context: ActiveWorkspaceContext): void {
  browserStorage.set(ACTIVE_CONTEXT_KEY, JSON.stringify(context));
}
