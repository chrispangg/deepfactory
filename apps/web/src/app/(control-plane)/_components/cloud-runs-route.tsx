"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { CloudRunsView } from "@/features/runs/components/cloud-runs-view";
import type { RunsViewMode } from "@/features/runs/utils/run-utils";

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

  // Redirect legacy ?tab=... deep links seamlessly to their dedicated routes
  const legacyTab = searchParams.get("tab");
  useEffect(() => {
    if (!legacyTab || legacyTab === "runs") return;
    if (legacyTab === "blueprint" || legacyTab === "blueprints") {
      router.replace("/blueprints");
    } else if (legacyTab === "gates") {
      router.replace("/gates");
    } else if (legacyTab === "scores") {
      router.replace("/scores");
    } else if (legacyTab === "benchmarks") {
      router.replace("/benchmarks");
    } else if (legacyTab === "analytics") {
      router.replace("/analytics");
    } else if (legacyTab === "studio") {
      router.replace("/studio");
    }
  }, [legacyTab, router]);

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
