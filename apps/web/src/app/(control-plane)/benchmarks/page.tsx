"use client";

import { useControlPlane } from "@/app/provider";
import { BenchmarksView } from "@/features/benchmarks/components/benchmarks-view";

export default function BenchmarksPage() {
  const { benchmarksData, runningBenchmarkSlug, handleRunBenchmarkSuite, openRunDetail } =
    useControlPlane();

  return (
    <div className="h-full overflow-y-auto">
      <BenchmarksView
        data={benchmarksData}
        runningSuiteSlug={runningBenchmarkSlug}
        onRunSuite={handleRunBenchmarkSuite}
        onInspectRun={openRunDetail}
      />
    </div>
  );
}
