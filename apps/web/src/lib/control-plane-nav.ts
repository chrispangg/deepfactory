import { ADMIN_ROUTES, HOME_ROUTE, MANAGER_PATH, SETTINGS_ROUTE } from "./control-plane-routes";

export type NavGroupId = "work" | "factory" | "measure" | "settings";

export interface NavLinkItem {
  id: string;
  href: string;
  label: string;
  hint: string;
  /** Shown in the compact work sidebar; the rest live on the section page. */
  primary?: boolean;
  adminOnly?: boolean;
  requiresCoordinator?: boolean;
}

export interface NavGroup {
  id: NavGroupId;
  title: string;
  hint: string;
  items: NavLinkItem[];
}

export const CONTROL_PLANE_NAV: NavGroup[] = [
  {
    id: "work",
    title: "Work",
    hint: "Start, follow and approve runs",
    items: [
      {
        id: "home",
        href: HOME_ROUTE,
        label: "Work inbox",
        hint: "New run, needs you, working and done",
        primary: true,
      },
      {
        id: "workspaces",
        href: MANAGER_PATH,
        label: "Workspaces",
        hint: "Coordinate ongoing work",
        primary: true,
        requiresCoordinator: true,
      },
    ],
  },
  {
    id: "factory",
    title: "Factory",
    hint: "What your agents run",
    items: [
      {
        id: "server-factory",
        href: ADMIN_ROUTES.factory,
        label: "Server factory",
        hint: "Health, runtime, Blueprint and files",
        primary: true,
      },
      {
        id: "blueprint",
        href: `${ADMIN_ROUTES.factory}?view=blueprint`,
        label: "Blueprint",
        hint: "Stages and human gates",
      },
      {
        id: "factory-files",
        href: `${ADMIN_ROUTES.factory}?view=files`,
        label: "Factory files",
        hint: "Read-only server factory source",
      },
    ],
  },
  {
    id: "measure",
    title: "Measure",
    hint: "Quality and spend",
    items: [
      {
        id: "quality",
        href: ADMIN_ROUTES.quality,
        label: "Quality",
        hint: "Scores, benchmarks and spend",
        primary: true,
      },
      {
        id: "scores",
        href: ADMIN_ROUTES.scores,
        label: "Scores",
        hint: "Scorer evaluations and pass rates",
      },
      {
        id: "benchmarks",
        href: ADMIN_ROUTES.benchmarks,
        label: "Benchmarks",
        hint: "Compare configurations and models",
      },
      {
        id: "analytics",
        href: ADMIN_ROUTES.analytics,
        label: "Analytics",
        hint: "Tokens, USD spend and webhooks",
      },
    ],
  },
  {
    id: "settings",
    title: "Settings & admin",
    hint: "Account and server configuration",
    items: [
      {
        id: "account",
        href: SETTINGS_ROUTE,
        label: "Account",
        hint: "Your role and server summary",
      },
      {
        id: "providers",
        href: ADMIN_ROUTES.providers,
        label: "Providers",
        hint: "Model API keys and defaults",
        adminOnly: true,
      },
      {
        id: "secrets",
        href: ADMIN_ROUTES.secrets,
        label: "Repo secrets",
        hint: "Per-repository credentials",
        adminOnly: true,
      },
    ],
  },
];

/** Filters nav by role and enabled features, dropping empty groups. */
export function filterControlPlaneNav({
  showAdminOnly,
  showWorkspaces = true,
}: {
  showAdminOnly: boolean;
  showWorkspaces?: boolean;
}): NavGroup[] {
  return CONTROL_PLANE_NAV.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) =>
        (!item.adminOnly || showAdminOnly) && (!item.requiresCoordinator || showWorkspaces),
    ),
  })).filter((group) => group.items.length > 0);
}

/** Matches a nav href, including `?view=` tab links on the server factory route. */
export function isNavItemActive(itemHref: string, pathname: string, search: string): boolean {
  const [hrefPath, hrefQuery = ""] = itemHref.split("?");
  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const normalizedHrefPath =
    hrefPath.length > 1 ? hrefPath.replace(/\/+$/, "") : hrefPath;
  if (normalizedPath !== normalizedHrefPath) return false;

  const target = new URLSearchParams(hrefQuery);
  const current = new URLSearchParams(search);
  const targetView = target.get("view");
  const currentView = current.get("view");
  if (targetView) return currentView === targetView;
  // `/settings/admin/factory` is the overview; its Blueprint and Files views are separate links.
  if (normalizedHrefPath === ADMIN_ROUTES.factory) return currentView === null;
  return true;
}
