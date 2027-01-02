"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { Button } from "@/components/ui/button";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { RequestsHome } from "@/features/requests/components/requests-home";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { authCapabilities } from "@/lib/auth-roles";
import { resolveLegacyRoute } from "@/lib/control-plane-routes";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import type { GateRecord } from "@/types/api";
import { useWorkspace } from "./workspace-frame";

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
    workspaces,
    coordinatorEnabled,
    loadSnapshot,
    handleCreateCloudRun,
    handleStartBlueprint,
    setBanner,
    setError,
  } = useControlPlane();
  const { requests, headerStart, openNewFactory } = useWorkspace();

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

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

  const toggleLaunch = (open: boolean) => {
    const url = new URL(window.location.href);
    if (open) url.searchParams.set("new", "1");
    else url.searchParams.delete("new");
    window.history.replaceState(null, "", url);
  };

  if (legacyTarget || !factoryData) return null;

  const capabilities = authCapabilities(authState);
  const canWrite = capabilities.canWrite;
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {headerStart && <div className="flex h-12 shrink-0 items-center gap-1 px-2">{headerStart}</div>}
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
                <p className="text-xs text-muted-foreground">
                  Create a private Factory to organize runs, tasks, and the Library.
                </p>
                <Button type="button" size="sm" onClick={openNewFactory}>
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
          launchOpen={searchParams.has("new")}
          onLaunchChange={toggleLaunch}
          onStart={handleCreateCloudRun}
          onStartBlueprint={handleStartBlueprint}
          onApprove={handleApprove}
        />
      </div>
    </div>
  );
}
