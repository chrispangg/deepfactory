import { useCallback, useMemo, useSyncExternalStore } from "react";
import { browserStorage } from "./browser-storage";
import type { RequestItem } from "./requests";
import {
  isSettled as isRequestSettled,
  NOTHING_SETTLED,
  parseSettledRequests,
  SETTLED_STORAGE_KEY,
  settledStorageKey,
  type SettledRequests,
  withoutSettled,
  withSettled,
} from "./settled-requests";

const CHANGE_EVENT = "deepfactory:settled-requests-changed";
const SHOW_SETTLED_KEY = "deepfactory:show-settled";

const snapshots = new Map<string, { raw: string | null; value: SettledRequests }>();

function readSnapshot(key: string): SettledRequests {
  const raw = browserStorage.get(key);
  const cached = snapshots.get(key);
  if (cached && cached.raw === raw) return cached.value;
  const value = parseSettledRequests(raw);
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

function writeSettled(key: string, state: SettledRequests): void {
  browserStorage.set(key, JSON.stringify(state));
  notify();
}

/**
 * Shared settled state for every request list in the browser. Changes made in the home list reach
 * the sidebar immediately, and other tabs follow through the `storage` event.
 */
export function useSettledRequests(isSampleMode: boolean) {
  const key = settledStorageKey(isSampleMode);
  const state = useSyncExternalStore(
    subscribe,
    useCallback(() => readSnapshot(key), [key]),
    () => NOTHING_SETTLED,
  );

  const settle = useCallback(
    (request: Pick<RequestItem, "id" | "since">) => {
      writeSettled(key, withSettled(readSnapshot(key), request));
    },
    [key],
  );

  const unsettle = useCallback(
    (id: string) => {
      writeSettled(key, withoutSettled(readSnapshot(key), id));
    },
    [key],
  );

  const isSettled = useCallback(
    (request: Pick<RequestItem, "id" | "since">) => isRequestSettled(state, request),
    [state],
  );

  return useMemo(
    () => ({ state, isSettled, settle, unsettle }),
    [state, isSettled, settle, unsettle],
  );
}

/** Whether settled rows are shown, shared by the lists in this browser. */
export function useShowSettled() {
  const show = useSyncExternalStore(
    subscribe,
    () => browserStorage.get(SHOW_SETTLED_KEY) === "true",
    () => false,
  );
  const setShow = useCallback((next: boolean) => {
    browserStorage.set(SHOW_SETTLED_KEY, next ? "true" : "false");
    notify();
  }, []);
  return [show, setShow] as const;
}

export { SETTLED_STORAGE_KEY };
