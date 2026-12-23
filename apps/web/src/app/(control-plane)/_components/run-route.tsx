"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo } from "react";
import { useControlPlane } from "@/app/provider";
import { ChangesView } from "@/features/changes/components/changes-view";
import { useMarkOpened } from "@/features/requests/hooks/use-opened-requests";
import { buildRequests } from "@/features/requests/utils/requests";
import { CloudRunDetailView } from "@/features/runs/components/cloud-run-detail-view";
import { isRunActive } from "@/features/runs/utils/run-utils";
import { HOME_ROUTE, resolveLegacyRoute, runRoute } from "@/lib/control-plane-routes";
import { useLiveClock } from "@/lib/use-live-clock";

export function RunPageClient() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { isSampleMode, cloudRuns, tasks, gates, refreshCloudRuns, inspectTask } =
    useControlPlane();
  const runId = searchParams.get("run") || searchParams.get("runId");

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

  const request = useMemo(
    () =>
      buildRequests({ runs: cloudRuns, tasks, openGates: gates }).find(
        (r) => runId !== null && r.runIds.includes(runId),
      ),
    [cloudRuns, tasks, gates, runId],
  );
  useMarkOpened(request, isSampleMode);

  const nowMs = useLiveClock(cloudRuns.some((r) => isRunActive(r.status)));

  if (legacyTarget || !runId) return null;

  return (
    <CloudRunDetailView
      runId={runId}
      runs={cloudRuns}
      nowMs={nowMs}
      isSampleMode={isSampleMode}
      onBack={() => router.push(HOME_ROUTE)}
      onSelectRun={(id) => router.replace(runRoute(id), { scroll: false })}
      onRefreshRuns={refreshCloudRuns}
      onInspectTask={inspectTask}
      renderChanges={(changes) => <ChangesView {...changes} />}
    />
  );
}
