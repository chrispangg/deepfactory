"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { CloudRunsView } from "@/features/runs/components/cloud-runs-view";
import type { RunsViewMode } from "@/features/runs/utils/run-utils";
import { resolveLegacyRoute } from "@/lib/control-plane-routes";

const VALID_VIEWS: RunsViewMode[] = ["list", "kanban", "detail"];

export function CloudRunsPageClient() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    isSampleMode,
    cloudRuns,
    selectedRunId,
    setSelectedRunId,
    setLaunchAgentOpen,
    refreshCloudRuns,
    inspectTask,
  } = useControlPlane();

  const legacyTarget = resolveLegacyRoute(pathname, searchParams.toString());
  useEffect(() => {
    if (legacyTarget) router.replace(legacyTarget);
  }, [legacyTarget, router]);

  const rawView = searchParams.get("view");
  const runParam = searchParams.get("run") || searchParams.get("runId");

  const viewMode: RunsViewMode =
    rawView && VALID_VIEWS.includes(rawView as RunsViewMode)
      ? (rawView as RunsViewMode)
      : runParam
        ? "detail"
        : "list";

  useEffect(() => {
    if (runParam && runParam !== selectedRunId) {
      setSelectedRunId(runParam);
    }
  }, [runParam, selectedRunId, setSelectedRunId]);

  const updateUrl = useCallback(
    (nextView: RunsViewMode, nextRunId: string | null) => {
      const targetBase = pathname === "/" ? "/runs" : pathname;
      const params = new URLSearchParams();
      params.set("view", nextView);
      if (nextView === "detail" && nextRunId) {
        params.set("run", nextRunId);
      }
      router.replace(`${targetBase}?${params.toString()}`, { scroll: false });
    },
    [pathname, router],
  );

  const handleChangeViewMode = useCallback(
    (nextMode: RunsViewMode) => {
      const effectiveRunId = runParam ?? selectedRunId ?? cloudRuns[0]?.id ?? null;
      updateUrl(nextMode, effectiveRunId);
    },
    [cloudRuns, runParam, selectedRunId, updateUrl],
  );

  const handleSelectRun = useCallback(
    (runId: string) => {
      setSelectedRunId(runId);
      if (viewMode === "detail") {
        updateUrl("detail", runId);
      }
    },
    [setSelectedRunId, updateUrl, viewMode],
  );

  if (legacyTarget) return null;

  return (
    <CloudRunsView
      runs={cloudRuns}
      viewMode={viewMode}
      selectedRunId={runParam ?? selectedRunId}
      isSampleMode={isSampleMode}
      onChangeViewMode={handleChangeViewMode}
      onSelectRun={handleSelectRun}
      onOpenLaunch={() => setLaunchAgentOpen(true)}
      onRefreshRuns={() => refreshCloudRuns()}
      onInspectTask={inspectTask}
    />
  );
}
