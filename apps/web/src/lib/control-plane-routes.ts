export const SETTINGS_ROUTE = "/settings";

export const ADMIN_ROUTES = {
  blueprint: "/settings/admin/blueprint",
  studio: "/settings/admin/studio",
  scores: "/settings/admin/scores",
  benchmarks: "/settings/admin/benchmarks",
  analytics: "/settings/admin/analytics",
} as const;

const LEGACY_PATHS: Record<string, string> = {
  "/blueprints": ADMIN_ROUTES.blueprint,
  "/studio": ADMIN_ROUTES.studio,
  "/scores": ADMIN_ROUTES.scores,
  "/benchmarks": ADMIN_ROUTES.benchmarks,
  "/analytics": ADMIN_ROUTES.analytics,
};

const LEGACY_TABS: Record<string, string> = {
  gates: "/gates",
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
  if (!target) return null;

  const query = params.toString();
  return query ? `${target}?${query}` : target;
}
