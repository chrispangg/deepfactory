export const HOME_ROUTE = "/";

export const SETTINGS_ROUTE = "/settings";

export const ACCESS_ROUTE = "/settings/factories";

export const NOTIFICATIONS_ROUTE = "/settings/notifications";

export const AUDIT_ROUTE = "/settings/audit";

/** Settings → Notifications scoped to one Factory (static-export safe query parameter). */
export function notificationsRoute(factoryId?: string | null): string {
  if (!factoryId) return NOTIFICATIONS_ROUTE;
  return `${NOTIFICATIONS_ROUTE}?${new URLSearchParams({ factory: factoryId }).toString()}`;
}

/** Settings → Audit scoped to one Factory (static-export safe query parameter). */
export function auditRoute(factoryId?: string | null): string {
  if (!factoryId) return AUDIT_ROUTE;
  return `${AUDIT_ROUTE}?${new URLSearchParams({ factory: factoryId }).toString()}`;
}

export const ADMIN_ROUTES = {
  factory: "/settings/admin/factory",
  users: "/settings/admin/users",
  providers: "/settings/admin/providers",
  budgets: "/settings/admin/budgets",
  secrets: "/settings/admin/secrets",
  scores: "/settings/admin/scores",
  benchmarks: "/settings/admin/benchmarks",
  analytics: "/settings/admin/analytics",
} as const;

/** The first-run setup wizard (admin-only, full-screen). */
export const ONBOARDING_ROUTE = "/onboarding";

export const CHAT_PATH = "/chat";

/** The chat for a task or a run. A run that belongs to a task opens the whole task. */
export function chatRoute(id: string): string {
  return `${CHAT_PATH}?${new URLSearchParams({ id }).toString()}`;
}

export const MANAGER_PATH = "/manager";
const MANAGER_PANEL_LINKS = ["tasks", "library", "schedules", "settings"] as const;
export type ManagerPanelLink = (typeof MANAGER_PANEL_LINKS)[number];

/** A Simple-view Manager panel deep link (query parameter `panel`). */
export function isManagerPanelLink(value: string | null | undefined): value is ManagerPanelLink {
  return value != null && (MANAGER_PANEL_LINKS as readonly string[]).includes(value);
}

/** A Factory Manager workspace route (static-export compatible query parameter). */
export function managerRoute(id?: string, panel?: ManagerPanelLink): string {
  if (!id) return MANAGER_PATH;
  const params = new URLSearchParams({ id });
  if (panel) params.set("panel", panel);
  return `${MANAGER_PATH}?${params}`;
}

interface LegacyTarget {
  path: string;
  view?: "blueprint" | "files";
  redirectTaskToChat?: boolean;
}

const BLUEPRINT_TARGET: LegacyTarget = {
  path: ADMIN_ROUTES.factory,
  view: "blueprint",
  redirectTaskToChat: true,
};

const STUDIO_TARGET: LegacyTarget = {
  path: ADMIN_ROUTES.factory,
  view: "files",
};

const LEGACY_PATHS: Record<string, LegacyTarget> = {
  "/settings/workspaces": { path: ACCESS_ROUTE },
  "/foreman": { path: MANAGER_PATH },
  "/gates": { path: HOME_ROUTE },
  "/blueprints": BLUEPRINT_TARGET,
  "/settings/admin/blueprint": BLUEPRINT_TARGET,
  "/studio": STUDIO_TARGET,
  "/settings/admin/studio": STUDIO_TARGET,
  "/scores": { path: ADMIN_ROUTES.scores },
  "/benchmarks": { path: ADMIN_ROUTES.benchmarks },
  "/analytics": { path: ADMIN_ROUTES.analytics },
};

const LEGACY_TABS: Record<string, LegacyTarget> = {
  runs: { path: HOME_ROUTE },
  gates: { path: HOME_ROUTE },
  blueprint: BLUEPRINT_TARGET,
  blueprints: BLUEPRINT_TARGET,
  studio: STUDIO_TARGET,
  scores: { path: ADMIN_ROUTES.scores },
  benchmarks: { path: ADMIN_ROUTES.benchmarks },
  analytics: { path: ADMIN_ROUTES.analytics },
};

/**
 * Maps an old Control Plane URL to its current one, keeping the rest of the query string.
 * Returns null when the URL is not an old one. Static export has no server redirects, so
 * callers apply the result in the browser.
 */
export function resolveLegacyRoute(pathname: string, search: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const params = new URLSearchParams(search);
  const runId = params.get("run") || params.get("runId");
  const blueprintRunId =
    params.get("task") || params.get("blueprintRunId") || params.get("taskId");

  let target = Object.hasOwn(LEGACY_PATHS, path) ? LEGACY_PATHS[path] : undefined;
  if (!target && (path === "/" || path === "/runs")) {
    const tab = params.get("tab");
    if (tab && Object.hasOwn(LEGACY_TABS, tab)) {
      target = LEGACY_TABS[tab];
      params.delete("tab");
    }
  }
  // The run list, board and run page used to live at /runs, and / used to accept run links.
  if (!target && (path === "/runs" || (path === HOME_ROUTE && runId))) {
    if (runId) return chatRoute(runId);
    target = { path: HOME_ROUTE };
    params.delete("view");
  }
  if (!target) return null;
  if (target.redirectTaskToChat && blueprintRunId) return chatRoute(blueprintRunId);
  if (target.view && !params.has("view")) params.set("view", target.view);

  const query = params.toString();
  return query ? `${target.path}?${query}` : target.path;
}
