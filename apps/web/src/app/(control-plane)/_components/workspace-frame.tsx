"use client";

import {
  BookOpen,
  CalendarClock,
  ChevronDown,
  Layers,
  ListChecks,
  Menu,
  MessagesSquare,
  PanelLeftOpen,
  Search,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useControlPlane } from "@/app/provider";
import { BrandMark } from "@/components/brand-mark";
import { NewFactoryDialog } from "@/components/new-factory-dialog";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useWorkspaceView, WorkspaceViewMenu } from "@/components/workspace-view";
import { RequestSidebar } from "@/features/requests/components/request-sidebar";
import { authCapabilities } from "@/lib/auth-roles";
import { browserStorage } from "@/lib/browser-storage";
import {
  CHAT_PATH,
  HOME_ROUTE,
  isManagerPanelLink,
  MANAGER_PATH,
  type ManagerPanelLink,
  managerRoute,
  SETTINGS_ROUTE,
} from "@/lib/control-plane-routes";
import { buildRequests, type RequestItem } from "@/lib/requests";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";

const SIDEBAR_KEY = "deepfactory:chat-sidebar";

const WorkspaceContext = createContext<{
  requests: RequestItem[];
  headerStart: ReactNode;
  openNewFactory: () => void;
  creatingFactory: boolean;
  managerPanel: ManagerPanelLink | "active" | null;
  showManagerPanel: (kind?: string) => void;
} | null>(null);

export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("WorkspaceFrame is missing");
  return workspace;
}

function FactoryNavigation({
  factoryId,
  location,
}: {
  factoryId: string;
  location: "drawer" | "header" | "footer";
}) {
  const manager = usePathname().startsWith(MANAGER_PATH);
  const { managerPanel: panel, showManagerPanel } = useWorkspace();
  const active = !manager
    ? "Runs"
    : panel === "tasks"
      ? "Tasks"
      : panel === "library"
        ? "Library"
        : panel === "schedules"
          ? "Schedules"
          : panel === "settings"
            ? "Factory Settings"
            : "Manager";
  const links = [
    { label: "Runs", icon: Layers, href: HOME_ROUTE },
    { label: "Tasks", icon: ListChecks, href: managerRoute(factoryId, "tasks") },
    { label: "Manager", icon: MessagesSquare, href: managerRoute(factoryId) },
    { label: "Library", icon: BookOpen, href: managerRoute(factoryId, "library") },
    { label: "Schedules", icon: CalendarClock, href: managerRoute(factoryId, "schedules") },
    {
      label: "Factory Settings",
      icon: SlidersHorizontal,
      href: managerRoute(factoryId, "settings"),
    },
  ];
  return (
    <nav
      aria-label="Factory"
      className={cn(
        location === "drawer" && "grid grid-cols-2 gap-1 border-b border-border p-2",
        location === "header" && "hidden h-full shrink-0 items-stretch gap-3 sm:flex lg:gap-6",
        location === "footer" &&
          "grid shrink-0 grid-cols-6 border-t border-border bg-card px-1 pb-[env(safe-area-inset-bottom)]",
      )}
    >
      {links.map(({ label, icon: Icon, href }) => (
        <Link
          key={label}
          href={href}
          onNavigate={panel === "active" ? () => showManagerPanel() : undefined}
          aria-current={label === active ? "page" : undefined}
          className={cn(
            "flex items-center gap-1.5 text-[13px] font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal focus-visible:ring-inset",
            location === "drawer" && "h-10 rounded-md px-2 hover:bg-muted",
            location === "header" && "-mb-px border-b-2 border-transparent",
            location === "footer" &&
              "h-14 flex-col justify-center gap-1 px-0.5 text-center text-[10px] leading-tight",
            active === label ? "text-foreground" : "text-muted-foreground",
            active === label && location === "header" && "border-signal",
            active === label && location === "drawer" && "bg-secondary",
          )}
        >
          <Icon
            className={cn(
              "size-4",
              location === "footer" && "size-[18px]",
              label === active && location !== "header" && "text-signal-text",
            )}
            aria-hidden
          />
          {label}
        </Link>
      ))}
    </nav>
  );
}

/** Home, run chat and Manager share a single request list and Factory actions in both views. */
export function WorkspaceFrame({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const query = useSearchParams();
  const id = query.get("id");
  const currentId = path.startsWith(CHAT_PATH) ? id : null;
  const managerId = path.startsWith(MANAGER_PATH) ? id : null;
  const {
    cloudRuns,
    tasks,
    taskBlueprints,
    gates,
    runsLoadedAt,
    factoryData,
    authState,
    isSampleMode,
    workspaces,
    organizations,
    teams,
    activeFactoryId,
    setActiveFactory,
    coordinatorEnabled,
    handleCreateWorkspace,
  } = useControlPlane();
  const requests = useMemo(
    () =>
      buildRequests({
        runs: cloudRuns,
        tasks,
        openGates: gates,
        graph: factoryData?.blueprintGraph,
        blueprints: taskBlueprints,
        loadedAt: runsLoadedAt,
      }),
    [cloudRuns, runsLoadedAt, tasks, taskBlueprints, gates, factoryData],
  );

  const { simple, docked } = useWorkspaceView();
  // Use viewport height so blurring the composer never moves an action under a tap.
  const phone = useMediaQuery("(max-width: 39.999rem) and (min-height: 40rem)");
  const bottomNavigation = simple && phone && !path.startsWith(CHAT_PATH);
  // Top-bar links have shareable URLs. Opening a local tab or inspector keeps the Manager URL.
  const panel = query.get("panel");
  const linkedPanel = isManagerPanelLink(panel) ? panel : null;
  const [localPanelOpen, setLocalPanelOpen] = useState(false);
  useEffect(() => setLocalPanelOpen(false), [managerId]);
  useEffect(() => {
    if (linkedPanel) setLocalPanelOpen(false);
  }, [linkedPanel]);
  const showManagerPanel = useCallback(
    (kind?: string) => {
      const url = new URL(window.location.href);
      if (docked && !url.searchParams.has("panel")) return;
      // In Simple the main navigation owns deep links. Local tabs and inspectors stay in tab mode.
      const linked = !simple && isManagerPanelLink(kind);
      setLocalPanelOpen(!!kind && !linked);
      if (linked) url.searchParams.set("panel", kind);
      else url.searchParams.delete("panel");
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [docked, simple],
  );
  const [sidebarOpen, setSidebarOpen] = useState(() => browserStorage.get(SIDEBAR_KEY) !== "closed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [newFactoryOpen, setNewFactoryOpen] = useState(false);
  const [createdId, setCreatedId] = useState<string>();
  useEffect(() => {
    setDrawerOpen(false);
    setCreatedId(undefined);
  }, [path, id, docked]);
  const toggleSidebar = (open: boolean) => {
    setSidebarOpen(open);
    browserStorage.set(SIDEBAR_KEY, open ? "open" : "closed");
  };
  const openNewFactory = () => {
    setDrawerOpen(false);
    setNewFactoryOpen(true);
  };
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;
  const linkedId =
    currentId &&
    (tasks.find(({ task }) => task.id === currentId)?.task.factoryId ??
      cloudRuns.find((run) => run.id === currentId)?.factoryId);
  const factoryId = managerId ?? linkedId ?? activeFactoryId;
  const factory = showWorkspaces
    ? workspaces.find((item) => item.factory.id === factoryId && item.factory.status !== "archived")
        ?.factory
    : undefined;
  const user = authState?.authenticated ? authState.user : null;
  const sidebar = (
    <RequestSidebar
      requests={requests}
      currentId={currentId}
      workspaces={workspaces}
      currentWorkspaceId={factoryId}
      showWorkspaces={showWorkspaces}
      canCreateWorkspace={showWorkspaces && authCapabilities(authState).canCreateFactory}
      onNewWorkspace={openNewFactory}
      isSampleMode={isSampleMode}
      user={user}
      variant={docked ? "sidebar" : "drawer"}
      onCollapse={() => (docked ? toggleSidebar(false) : setDrawerOpen(false))}
      navigation={!docked && factory && <FactoryNavigation factoryId={factory.id} location="drawer" />}
    />
  );
  const headerStart = docked && !sidebarOpen && (
    <>
      <Button
        size="icon"
        variant="ghost"
        className="text-muted-foreground"
        aria-label="Show sidebar"
        title="Show sidebar"
        onClick={() => toggleSidebar(true)}
      >
        <PanelLeftOpen />
      </Button>
      <WorkspaceViewMenu />
    </>
  );
  return (
    <WorkspaceContext.Provider
      value={{
        requests,
        headerStart,
        openNewFactory,
        creatingFactory: newFactoryOpen || !!createdId,
        managerPanel: linkedPanel ?? (localPanelOpen ? "active" : null),
        showManagerPanel,
      }}
    >
      <div
        className="flex h-full flex-col"
        data-workspace-view={simple ? "simple" : "advanced"}
      >
        {!docked && (
          <header
            data-testid="control-plane-top-bar"
            className={cn(
              "flex h-12 shrink-0 items-center gap-1.5 border-b border-border px-2 md:gap-3 md:px-4 [@media(max-height:30rem)]:h-9",
              simple ? "bg-card sm:h-14 sm:gap-4 lg:gap-8 lg:px-8" : "bg-background",
            )}
          >
            <Dialog open={drawerOpen} onOpenChange={setDrawerOpen}>
              <DialogTrigger asChild>
                <button
                  type="button"
                  aria-label="Show runs sidebar"
                  title="Runs and factories"
                  className="flex h-9 min-w-0 items-center gap-2 rounded-md px-1 text-[13px] font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal"
                >
                  <Menu className="size-4 shrink-0 text-muted-foreground sm:hidden" aria-hidden />
                  <BrandMark />
                  <span
                    className={cn("truncate font-display text-[22px]", factory && "hidden lg:inline")}
                  >
                    DeepFactory
                  </span>
                  {factory && (
                    <span className="flex min-w-0 items-center gap-1 text-foreground lg:ml-1 lg:border-l lg:border-border lg:pl-3">
                      <span className="max-w-44 truncate">{factory.name}</span>
                      <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    </span>
                  )}
                </button>
              </DialogTrigger>
              <DialogContent
                showCloseButton={false}
                className="top-0 left-0 block h-dvh w-[min(20rem,90vw)] translate-x-0 translate-y-0 rounded-none border-0 border-r p-0 shadow-2xl"
                onClickCapture={(event) => {
                  if ((event.target as Element).closest("a")) setDrawerOpen(false);
                }}
              >
                <DialogTitle className="sr-only">Runs and factories</DialogTitle>
                <DialogDescription className="sr-only">
                  Switch factories or open a run.
                </DialogDescription>
                {sidebar}
              </DialogContent>
            </Dialog>
            {simple && factory && !bottomNavigation && (
              <FactoryNavigation factoryId={factory.id} location="header" />
            )}
            <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
              <Button
                variant="ghost"
                size="icon"
                asChild
                className={cn(
                  "text-muted-foreground",
                  simple && "lg:w-auto lg:gap-2 lg:px-2 lg:font-sans lg:text-xs",
                )}
              >
                <Link href="/?q=" aria-label="Search runs" title="Search runs">
                  <Search />
                  {simple && <span className="hidden lg:inline">Search</span>}
                </Link>
              </Button>
              <WorkspaceViewMenu />
              <ThemeToggle className="max-[360px]:hidden" />
              <Link
                href={SETTINGS_ROUTE}
                title={user ?? "Settings"}
                aria-label={user ? `Account: ${user}` : "Settings"}
                className="ml-1 hidden size-7 items-center justify-center rounded-md border border-border bg-secondary text-xs font-medium uppercase hover:border-foreground md:flex"
              >
                {user ? user.slice(0, 2) : <Settings className="size-4" aria-hidden />}
              </Link>
            </div>
          </header>
        )}
        <div className="flex min-h-0 flex-1">
          {docked && sidebarOpen && sidebar}
          {children}
        </div>
        {bottomNavigation && factory && <FactoryNavigation factoryId={factory.id} location="footer" />}
        <NewFactoryDialog
          open={newFactoryOpen}
          onOpenChange={setNewFactoryOpen}
          factory={factoryData?.factory}
          organizations={organizations}
          teams={teams}
          onCreate={async (payload) => {
            const created = await handleCreateWorkspace(payload);
            if (!created) return false;
            // Prevent /manager from redirecting to the previously active Factory mid-navigation.
            setCreatedId(created.id);
            setActiveFactory(created.id);
            router.push(managerRoute(created.id));
            return true;
          }}
        />
      </div>
    </WorkspaceContext.Provider>
  );
}
