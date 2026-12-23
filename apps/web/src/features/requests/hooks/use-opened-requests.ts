import { useCallback, useEffect, useMemo, useState } from "react";
import { browserStorage } from "@/lib/browser-storage";
import { SAMPLE_OPENED_BASELINE } from "@/lib/sample-data";
import {
  baselineFrom,
  isOpened,
  type OpenedRequests,
  parseOpenedRequests,
  withOpened,
} from "../utils/opened-requests";
import { needsOpening, type RequestItem } from "../utils/requests";

const STORAGE_KEY = "specfoundry:opened-requests";

function storageKey(isSampleMode: boolean) {
  return isSampleMode ? `${STORAGE_KEY}:sample` : STORAGE_KEY;
}

function read(isSampleMode: boolean): OpenedRequests {
  const stored = parseOpenedRequests(browserStorage.get(storageKey(isSampleMode)));
  return isSampleMode ? { ...stored, baseline: SAMPLE_OPENED_BASELINE } : stored;
}

/** Tells the home which finished requests this browser has already opened. */
export function useOpenedRequests(requests: RequestItem[], isSampleMode: boolean) {
  const [stored] = useState(() => read(isSampleMode));
  const [firstBaseline] = useState(() => baselineFrom(requests));

  useEffect(() => {
    if (stored.baseline !== null) return;
    browserStorage.set(
      storageKey(isSampleMode),
      JSON.stringify({ ...stored, baseline: firstBaseline }),
    );
  }, [stored, firstBaseline, isSampleMode]);

  const state = useMemo(
    () => ({ ...stored, baseline: stored.baseline ?? firstBaseline }),
    [stored, firstBaseline],
  );
  return useCallback((request: RequestItem) => isOpened(state, request), [state]);
}

/** Marks a finished request as opened, including one that finishes while it is on screen. */
export function useMarkOpened(request: RequestItem | undefined, isSampleMode: boolean) {
  const id = request && needsOpening(request) ? request.id : undefined;
  const since = request?.since;

  useEffect(() => {
    if (!id || !since) return;
    browserStorage.set(
      storageKey(isSampleMode),
      JSON.stringify(withOpened(read(isSampleMode), { id, since })),
    );
  }, [id, since, isSampleMode]);
}
