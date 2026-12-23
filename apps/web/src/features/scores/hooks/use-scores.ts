import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { SAMPLE_SCORES } from "@/lib/sample-data";
import type { ScoresResponse } from "@/types/api";

/** Fetches again whenever `revision` changes, keeping the current data on screen meanwhile. */
export function useScores({ isSampleMode, revision }: { isSampleMode: boolean; revision: number }) {
  const [data, setData] = useState<ScoresResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isSampleMode) {
      setData(SAMPLE_SCORES);
      setError(null);
      return;
    }
    let active = true;
    api
      .listScores()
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
