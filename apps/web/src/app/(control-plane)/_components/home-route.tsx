"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo } from "react";
import { useControlPlane } from "@/app/provider";
import { RequestsHome } from "@/features/requests/components/requests-home";
import { useApproveRequest } from "@/features/requests/hooks/use-approve-request";
import { buildRequests } from "@/features/requests/utils/requests";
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
    factoryData,
    tasks,
    cloudRuns,
    gates,
    loadSnapshot,
    handleCreateCloudRun,
    setBanner,
    setError,
  } = useControlPlane();

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

  const requests = useMemo(
    () => buildRequests({ runs: cloudRuns, tasks, openGates: gates }),
    [cloudRuns, tasks, gates],
  );
  const refresh = useCallback(() => loadSnapshot(), [loadSnapshot]);
  const { approvingIds, approve } = useApproveRequest({ onChanged: refresh, onError: setError });

  const handleApprove = (gate: GateRecord) => {
    if (isSampleMode) {
      setBanner(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    void approve(gate);
  };

  const handleSearchChange = (search: string | null) => {
    const url = search === null ? "/" : `/?${new URLSearchParams({ q: search }).toString()}`;
    window.history.replaceState(null, "", url);
  };

  if (legacyTarget || !factoryData) return null;

  return (
    <RequestsHome
      requests={requests}
      factory={factoryData.factory}
      isSampleMode={isSampleMode}
      canWrite={authState?.role !== "viewer"}
      approvingGateIds={approvingIds}
      search={searchParams.get("q")}
      onSearchChange={handleSearchChange}
      onStart={handleCreateCloudRun}
      onApprove={handleApprove}
    />
  );
}
