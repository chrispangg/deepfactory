import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { SAMPLE_BENCHMARKS } from "@/lib/sample-data";
import type { BenchmarksResponse } from "@/types/api";

/** Fetches again whenever `revision` changes, keeping the current data on screen meanwhile. */
export function useBenchmarks({ isSampleMode, revision }: { isSampleMode: boolean; revision: number }) {
  const [data, setData] = useState<BenchmarksResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isSampleMode) {
      setData(SAMPLE_BENCHMARKS);
      setError(null);
      return;
    }
    let active = true;
    api
      .listBenchmarks()
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [isSampleMode, revision]);

  return { data, error };
}
