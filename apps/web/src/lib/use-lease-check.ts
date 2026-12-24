import { useEffect, useRef } from "react";
import type { RunRecord } from "@/types/api";
import { mayHaveStalled } from "./requests";

const CHECK_INTERVAL_MS = 30_000;

/**
 * The server announces neither a renewed lease nor a missed one, so this loads the runs again
 * whenever one of the leases on screen has run out. Pass no runs to turn it off.
 */
export function useLeaseCheck(runs: RunRecord[] | undefined, reload: () => Promise<void>) {
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const isOn = runs !== undefined;

  useEffect(() => {
    if (!isOn) return;
    const id = window.setInterval(() => {
      if (runsRef.current?.some(mayHaveStalled)) void reload();
    }, CHECK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [isOn, reload]);
}
