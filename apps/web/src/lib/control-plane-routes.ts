export const HOME_ROUTE = "/";

export const SETTINGS_ROUTE = "/settings";

export const ADMIN_ROUTES = {
  blueprint: "/settings/admin/blueprint",
  studio: "/settings/admin/studio",
  scores: "/settings/admin/scores",
  benchmarks: "/settings/admin/benchmarks",
  analytics: "/settings/admin/analytics",
} as const;

export function runRoute(runId: string): string {
  return `/runs?${new URLSearchParams({ run: runId }).toString()}`;
}

const LEGACY_PATHS: Record<string, string> = {
  "/gates": HOME_ROUTE,
  "/blueprints": ADMIN_ROUTES.blueprint,
  "/studio": ADMIN_ROUTES.studio,
  "/scores": ADMIN_ROUTES.scores,
  "/benchmarks": ADMIN_ROUTES.benchmarks,
  "/analytics": ADMIN_ROUTES.analytics,
};

const LEGACY_TABS: Record<string, string> = {
  runs: HOME_ROUTE,
  gates: HOME_ROUTE,
  blueprint: ADMIN_ROUTES.blueprint,
  blueprints: ADMIN_ROUTES.blueprint,
  studio: ADMIN_ROUTES.studio,
  scores: ADMIN_ROUTES.scores,
  benchmarks: ADMIN_ROUTES.benchmarks,
  analytics: ADMIN_ROUTES.analytics,
};

/**
 * Maps an old Control Plane URL to its current one, keeping the rest of the query string.
 * Returns null when the URL is not an old one. Static export has no server redirects, so
 * callers apply the result in the browser.
 */
export function resolveLegacyRoute(pathname: string, search: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const params = new URLSearchParams(search);

  let target = Object.hasOwn(LEGACY_PATHS, path) ? LEGACY_PATHS[path] : undefined;
  if (!target && (path === "/" || path === "/runs")) {
    const tab = params.get("tab");
    if (tab && Object.hasOwn(LEGACY_TABS, tab)) {
      target = LEGACY_TABS[tab];
      params.delete("tab");
    }
  }
  // The run list and board used to live at /runs, and / used to accept run links.
  if (!target) {
    const hasRun = Boolean(params.get("run") || params.get("runId"));
    if (path === "/runs" && !hasRun) target = HOME_ROUTE;
    if (path === HOME_ROUTE && hasRun) target = "/runs";
    if (target) params.delete("view");
  }
  if (!target) return null;

  const query = params.toString();
  return query ? `${target}?${query}` : target;
}
