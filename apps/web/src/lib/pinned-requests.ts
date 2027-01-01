import type { RequestItem } from "./requests";

/**
 * Requests this browser has pinned to the top of the sidebar runs list. Pinning is a view
 * preference keyed by request ID, so a pinned request stays put while its state changes.
 */
export interface PinnedRequests {
  pinned: string[];
}

export const NOTHING_PINNED: PinnedRequests = { pinned: [] };

export const PINNED_STORAGE_KEY = "deepfactory:pinned-requests";

const MAX_REMEMBERED = 200;

/** Sample data keeps its own state so trying it out doesn't touch a live server's list. */
export function pinnedStorageKey(isSampleMode: boolean): string {
  return isSampleMode ? `${PINNED_STORAGE_KEY}:sample` : PINNED_STORAGE_KEY;
}

export function parsePinnedRequests(raw: string | null): PinnedRequests {
  try {
    const parsed = JSON.parse(raw ?? "null") as Partial<PinnedRequests> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return NOTHING_PINNED;
    const stored = parsed.pinned;
    if (!Array.isArray(stored)) return NOTHING_PINNED;
    const pinned: string[] = [];
    for (const id of stored) {
      if (typeof id === "string" && id.length > 0 && !pinned.includes(id)) pinned.push(id);
    }
    return { pinned: pinned.slice(-MAX_REMEMBERED) };
  } catch {
    return NOTHING_PINNED;
  }
}

export function isPinned(state: PinnedRequests, id: string): boolean {
  return state.pinned.includes(id);
}

export function withPinned(state: PinnedRequests, id: string): PinnedRequests {
  if (!id || state.pinned.includes(id)) return state;
  return { pinned: [...state.pinned, id].slice(-MAX_REMEMBERED) };
}

export function withoutPinned(state: PinnedRequests, id: string): PinnedRequests {
  if (!state.pinned.includes(id)) return state;
  return { pinned: state.pinned.filter((pinnedId) => pinnedId !== id) };
}

export function togglePinned(state: PinnedRequests, id: string): PinnedRequests {
  return isPinned(state, id) ? withoutPinned(state, id) : withPinned(state, id);
}

/** Splits a list into pinned requests and the rest, keeping their order. */
export function partitionPinned<T extends Pick<RequestItem, "id">>(
  requests: T[],
  state: PinnedRequests,
): { pinned: T[]; others: T[] } {
  const pinned: T[] = [];
  const others: T[] = [];
  for (const request of requests) {
    (isPinned(state, request.id) ? pinned : others).push(request);
  }
  return { pinned, others };
}
