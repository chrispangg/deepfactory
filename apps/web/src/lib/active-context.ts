import { browserStorage } from "./browser-storage";

const ACTIVE_CONTEXT_KEY = "deepfactory:active-context";

export interface ActiveFactoryContext {
  factoryId?: string;
  organizationId?: string;
  teamId?: string;
}

export function getActiveFactoryContext(): ActiveFactoryContext {
  const raw = browserStorage.get(ACTIVE_CONTEXT_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as ActiveFactoryContext;
    return {
      ...(typeof parsed.factoryId === "string" ? { factoryId: parsed.factoryId } : {}),
      ...(typeof parsed.organizationId === "string" ? { organizationId: parsed.organizationId } : {}),
      ...(typeof parsed.teamId === "string" ? { teamId: parsed.teamId } : {}),
    };
  } catch {
    return {};
  }
}

export function setActiveFactoryContext(context: ActiveFactoryContext): void {
  browserStorage.set(ACTIVE_CONTEXT_KEY, JSON.stringify(context));
}
