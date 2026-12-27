"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo } from "react";
import { useControlPlane } from "@/app/provider";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { RequestsHome } from "@/features/requests/components/requests-home";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { buildRequests } from "@/lib/requests";
import { resolveLegacyRoute } from "@/lib/control-plane-routes";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import type { GateRecord } from "@/types/api";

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
    loadSnapshot,
    handleCreateCloudRun,
    handleStartBlueprint,
    setBanner,
    setError,
  } = useControlPlane();

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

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

  return (
    <RequestsHome
      requests={requests}
      factoryData={factoryData}
      renderGraph={(graph) => (
        <BlueprintGraph graph={graph} canSelect={() => false} onSelect={() => {}} />
      )}
      runtime={healthData?.runtime}
      providerDefaults={providerDefaults}
      isSampleMode={isSampleMode}
      canWrite={authState?.role !== "viewer"}
      approvingGateIds={answering}
      search={searchParams.get("q")}
      onSearchChange={handleSearchChange}
      onStart={handleCreateCloudRun}
      onStartBlueprint={handleStartBlueprint}
      onApprove={handleApprove}
    />
  );
}
