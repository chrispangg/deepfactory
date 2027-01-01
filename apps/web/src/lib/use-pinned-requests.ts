import { useCallback, useMemo, useSyncExternalStore } from "react";
import { browserStorage } from "./browser-storage";
import {
  isPinned as isRequestPinned,
  NOTHING_PINNED,
  PINNED_STORAGE_KEY,
  parsePinnedRequests,
  pinnedStorageKey,
  type PinnedRequests,
  togglePinned,
  withPinned,
  withoutPinned,
} from "./pinned-requests";

const CHANGE_EVENT = "deepfactory:pinned-requests-changed";

const snapshots = new Map<string, { raw: string | null; value: PinnedRequests }>();

function readSnapshot(key: string): PinnedRequests {
  const raw = browserStorage.get(key);
  const cached = snapshots.get(key);
  if (cached && cached.raw === raw) return cached.value;
  const value = parsePinnedRequests(raw);
  snapshots.set(key, { raw, value });
  return value;
}

function notify(): void {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

function writePinned(key: string, state: PinnedRequests): void {
  browserStorage.set(key, JSON.stringify(state));
  notify();
}

/**
 * Shared pinned state for the request sidebar. Changes made in one sidebar reach every other
 * sidebar immediately, and other tabs follow through the `storage` event.
 */
export function usePinnedRequests(isSampleMode: boolean) {
  const key = pinnedStorageKey(isSampleMode);
  const state = useSyncExternalStore(
    subscribe,
    useCallback(() => readSnapshot(key), [key]),
    () => NOTHING_PINNED,
  );

  const pin = useCallback(
    (id: string) => {
      writePinned(key, withPinned(readSnapshot(key), id));
    },
    [key],
  );

  const unpin = useCallback(
    (id: string) => {
      writePinned(key, withoutPinned(readSnapshot(key), id));
    },
    [key],
  );

  const toggle = useCallback(
    (id: string) => {
      writePinned(key, togglePinned(readSnapshot(key), id));
    },
    [key],
  );

  const isPinned = useCallback((id: string) => isRequestPinned(state, id), [state]);

  return useMemo(
    () => ({ state, isPinned, pin, unpin, toggle }),
    [state, isPinned, pin, unpin, toggle],
  );
}

export { PINNED_STORAGE_KEY };
