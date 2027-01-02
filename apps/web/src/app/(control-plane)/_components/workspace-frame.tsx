"use client";

import {
  BookOpen,
  ChevronDown,
  Layers,
  ListChecks,
  Menu,
  MessagesSquare,
  PanelLeftOpen,
  Search,
  Settings,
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
  MANAGER_PATH,
  type ManagerPanelLink,
  managerRoute,
  SETTINGS_ROUTE,
} from "@/lib/control-plane-routes";
import { buildRequests, type RequestItem } from "@/lib/requests";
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

function FactoryNavigation({ factoryId, drawer }: { factoryId?: string; drawer?: boolean }) {
  const manager = usePathname().startsWith(MANAGER_PATH);
  const { managerPanel: panel, showManagerPanel } = useWorkspace();
  const active = !manager
    ? "Runs"
    : panel === "tasks"
      ? "Tasks"
      : panel === "library"
        ? "Library"
        : "Manager";
  const links = [
    { label: "Runs", icon: Layers, href: HOME_ROUTE },
    { label: "Tasks", icon: ListChecks, href: managerRoute(factoryId, "tasks") },
    { label: "Manager", icon: MessagesSquare, href: managerRoute(factoryId) },
    { label: "Library", icon: BookOpen, href: managerRoute(factoryId, "library") },
  ];
  return (
    <nav
      aria-label="Factory"
      className={cn(
        drawer
          ? "grid grid-cols-2 gap-1 border-b border-border p-2"
          : "hidden h-full items-center gap-1 sm:flex",
      )}
    >
      {links.map(({ label, icon: Icon, href }) => (
        <Link
          key={label}
          href={href}
          onNavigate={panel === "active" ? () => showManagerPanel() : undefined}
          aria-current={label === active ? "page" : undefined}
          className={cn(
            "flex h-9 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal",
            active === label ? "bg-secondary text-foreground" : "text-muted-foreground",
          )}
        >
          <Icon className={cn("size-4", label === active && "text-signal-text")} aria-hidden />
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
  // Tasks and Library have shareable links. Opening a local tab or inspector keeps the Manager URL.
  const panel = query.get("panel");
  const linkedPanel = panel === "tasks" || panel === "library" ? panel : null;
  const [localPanelOpen, setLocalPanelOpen] = useState(false);
  useEffect(() => setLocalPanelOpen(false), [managerId]);
  useEffect(() => {
    if (linkedPanel) setLocalPanelOpen(false);
  }, [linkedPanel]);
  const showManagerPanel = useCallback(
    (kind?: string) => {
      const url = new URL(window.location.href);
      if (docked && !url.searchParams.has("panel")) return;
      const linked = kind === "tasks" || kind === "library";
      setLocalPanelOpen(!!kind && !linked);
      if (linked) url.searchParams.set("panel", kind);
      else url.searchParams.delete("panel");
      if (url.href !== window.location.href) window.history.replaceState(null, "", url);
    },
    [docked],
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
      navigation={!docked && factory && <FactoryNavigation factoryId={factory.id} drawer />}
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
      <div className="flex h-full flex-col" data-workspace-view={simple ? "simple" : "advanced"}>
        {!docked && (
          <header
            data-testid="control-plane-top-bar"
            className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 md:gap-3 md:px-4 [@media(max-height:30rem)]:h-9"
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
            {simple && factory && <FactoryNavigation factoryId={factory.id} />}
            <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
              <Button variant="ghost" size="icon" asChild className="text-muted-foreground">
                <Link href="/?q=" aria-label="Search runs" title="Search runs">
                  <Search />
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
