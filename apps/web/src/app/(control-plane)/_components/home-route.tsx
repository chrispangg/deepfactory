"use client";

import { PanelLeftOpen } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { NewFactoryDialog } from "@/components/new-factory-dialog";
import { Button } from "@/components/ui/button";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { RequestSidebar } from "@/features/requests/components/request-sidebar";
import { RequestsHome } from "@/features/requests/components/requests-home";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { authCapabilities } from "@/lib/auth-roles";
import { browserStorage } from "@/lib/browser-storage";
import { buildRequests } from "@/lib/requests";
import { managerRoute, resolveLegacyRoute } from "@/lib/control-plane-routes";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import type { GateRecord } from "@/types/api";

const SIDEBAR_KEY = "deepfactory:chat-sidebar";
const OPEN_MOBILE_SIDEBAR_EVENT = "deepfactory:open-mobile-sidebar";

export function HomePageClient() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    isSampleMode,
    authState,
    healthData,
    factoryData,
    providerDefaults,
    tasks,
    taskBlueprints,
    cloudRuns,
    runsLoadedAt,
    gates,
    workspaces,
    organizations,
    teams,
    activeFactoryId,
    setActiveFactory,
    coordinatorEnabled,
    loadSnapshot,
    handleCreateCloudRun,
    handleStartBlueprint,
    handleCreateWorkspace,
    setBanner,
    setError,
  } = useControlPlane();
  const [isSidebarOpen, setIsSidebarOpen] = useState(
    () => browserStorage.get(SIDEBAR_KEY) !== "closed",
  );
  const [newWorkspaceOpen, setNewWorkspaceOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  const search = searchParams.toString();
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

  useEffect(() => {
    const open = () => setMobileSidebarOpen(true);
    window.addEventListener(OPEN_MOBILE_SIDEBAR_EVENT, open);
    return () => window.removeEventListener(OPEN_MOBILE_SIDEBAR_EVENT, open);
  }, []);

  // Following a link in the phone drawer changes the route or search; close it so the result shows.
  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [pathname, search]);

  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileSidebarOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [mobileSidebarOpen]);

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
  const refresh = useCallback(() => loadSnapshot(), [loadSnapshot]);
  const { answering, answerGate } = useAnswerGate({ onChanged: refresh, onError: setError });

  const handleApprove = (gate: GateRecord) => {
    if (isSampleMode) {
      setBanner(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setError(null);
    void answerGate(gate, { answer: "approved" });
  };

  const handleSearchChange = (search: string | null) => {
    // Unlike the router, this doesn't add the base path of an app that isn't served from "/".
    const url =
      search === null ? window.location.pathname : `?${new URLSearchParams({ q: search }).toString()}`;
    window.history.replaceState(null, "", url);
  };

  if (legacyTarget || !factoryData) return null;

  const capabilities = authCapabilities(authState);
  const canWrite = capabilities.canWrite;
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;
  const toggleSidebar = (open: boolean) => {
    setIsSidebarOpen(open);
    browserStorage.set(SIDEBAR_KEY, open ? "open" : "closed");
  };

  return (
    <div className="flex h-full">
      {isSidebarOpen && (
        <RequestSidebar
          requests={requests}
          currentId={null}
          workspaces={workspaces}
          currentWorkspaceId={activeFactoryId}
          showWorkspaces={showWorkspaces}
          canCreateWorkspace={capabilities.canCreateFactory && showWorkspaces}
          onNewWorkspace={() => setNewWorkspaceOpen(true)}
          isSampleMode={isSampleMode}
          user={authState?.authenticated ? authState.user : null}
          onCollapse={() => toggleSidebar(false)}
        />
      )}
      {mobileSidebarOpen && (
        <div className="lg:hidden">
          <button
            type="button"
            aria-label="Close sidebar"
            className="fixed inset-0 z-40 bg-background/80 backdrop-blur-sm"
            onClick={() => setMobileSidebarOpen(false)}
          />
          <RequestSidebar
            variant="drawer"
            requests={requests}
            currentId={null}
            workspaces={workspaces}
            currentWorkspaceId={activeFactoryId}
            showWorkspaces={showWorkspaces}
            canCreateWorkspace={capabilities.canCreateFactory && showWorkspaces}
            onNewWorkspace={() => setNewWorkspaceOpen(true)}
            isSampleMode={isSampleMode}
            user={authState?.authenticated ? authState.user : null}
            onCollapse={() => setMobileSidebarOpen(false)}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {!isSidebarOpen && (
          <div className="hidden h-12 shrink-0 items-center px-2 lg:flex">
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
          </div>
        )}
        <div className="min-h-0 flex-1" data-home-content>
          <RequestsHome
            requests={requests}
            factoryData={factoryData}
            emptyFactories={
              showWorkspaces && workspaces.length === 0 && capabilities.canCreateFactory ? (
                <section
                  aria-label="No factories yet"
                  className="space-y-2 rounded-md border border-border bg-card p-4"
                >
                  <h2 className="font-display text-[24px] text-foreground">No factories yet</h2>
                  <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
                    Create a Factory to organize runs, tasks, and the Factory Library. New Factories
                    are private to you — only you can see one until you add members, invite people,
                    or attach it to an organization or team.
                  </p>
                  <Button type="button" size="sm" onClick={() => setNewWorkspaceOpen(true)}>
                    Create factory
                  </Button>
                </section>
              ) : undefined
            }
            renderGraph={(graph) => (
              <BlueprintGraph graph={graph} canSelect={() => false} onSelect={() => {}} />
            )}
            runtime={healthData?.runtime}
            providerDefaults={providerDefaults}
            isSampleMode={isSampleMode}
            canWrite={canWrite}
            canApprove={capabilities.canApproveGate}
            approvingGateIds={answering}
            search={searchParams.get("q")}
            onSearchChange={handleSearchChange}
            onStart={handleCreateCloudRun}
            onStartBlueprint={handleStartBlueprint}
            onApprove={handleApprove}
          />
        </div>
      </div>
      <NewFactoryDialog
        open={newWorkspaceOpen}
        onOpenChange={setNewWorkspaceOpen}
        factory={factoryData.factory}
        organizations={organizations}
        teams={teams}
        onCreate={async (payload) => {
          const created = await handleCreateWorkspace(payload);
          if (!created) return false;
          setActiveFactory(created.id);
          router.push(managerRoute(created.id));
          return true;
        }}
      />
    </div>
  );
}
