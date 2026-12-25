"use client";

import { useControlPlane } from "@/app/provider";
import { BenchmarksView } from "@/features/benchmarks/components/benchmarks-view";
import { useBenchmarks } from "@/features/benchmarks/hooks/use-benchmarks";
import { AdminDataState } from "../../../_components/admin-data-state";

export default function BenchmarksPage() {
  const {
    isSampleMode,
    authState,
    snapshotRevision,
    loadSnapshot,
    runningBenchmarkSlug,
    handleRunBenchmarkSuite,
    openRunDetail,
  } = useControlPlane();
  const { data, error } = useBenchmarks({ isSampleMode, revision: snapshotRevision });
  const canWrite = isSampleMode || !authState?.authEnabled || authState.role !== "viewer";

  return (
    <div className="h-full overflow-y-auto">
      {data ? (
        <BenchmarksView
          data={data}
          runningSuiteSlug={runningBenchmarkSlug}
          canWrite={canWrite}
          onRunSuite={handleRunBenchmarkSuite}
          onInspectRun={openRunDetail}
        />
      ) : (
        <AdminDataState error={error} onRetry={() => void loadSnapshot()} />
      )}
    </div>
  );
}
