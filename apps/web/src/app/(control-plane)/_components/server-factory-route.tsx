"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";
import { useControlPlane } from "@/app/provider";
import {
  ServerFactoryView,
  type ServerFactoryViewTab,
} from "@/features/admin/components/server-factory-view";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { ADMIN_ROUTES } from "@/lib/control-plane-routes";

function parseView(raw: string | null): ServerFactoryViewTab {
  if (raw === "blueprint" || raw === "files") return raw;
  return "overview";
}

export function ServerFactoryRoute() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    factoryData,
    healthData,
    authState,
    stateStoreName,
    sseConnected,
    isSampleMode,
    snapshotRevision,
  } = useControlPlane();

  const view = parseView(searchParams.get("view"));
  const selectedStageId = searchParams.get("stage");

  const handleViewChange = useCallback(
    (nextView: ServerFactoryViewTab) => {
      const params = new URLSearchParams(searchParams.toString());
      if (nextView === "overview") {
        params.delete("view");
        params.delete("stage");
      } else {
        params.set("view", nextView);
        if (nextView !== "blueprint") params.delete("stage");
      }
      const query = params.toString();
      router.replace(query ? `${ADMIN_ROUTES.factory}?${query}` : ADMIN_ROUTES.factory, {
        scroll: false,
      });
    },
    [router, searchParams],
  );

  const handleSelectStage = useCallback(
    (stageId: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("view", "blueprint");
      params.set("stage", stageId);
      router.replace(`${ADMIN_ROUTES.factory}?${params.toString()}`, { scroll: false });
    },
    [router, searchParams],
  );

  return (
    <ServerFactoryView
      factoryData={factoryData}
      healthData={healthData}
      authState={authState}
      stateStoreName={stateStoreName}
      sseConnected={sseConnected}
      isSampleMode={isSampleMode}
      snapshotRevision={snapshotRevision}
      view={view}
      onViewChange={handleViewChange}
      selectedStageId={selectedStageId}
      onSelectStage={handleSelectStage}
      renderGraph={(props) => <BlueprintGraph {...props} />}
    />
  );
}
