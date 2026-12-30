import type { RequestItem } from "./requests";

/**
 * Requests this browser has settled (swiped away or dismissed) from a list. A request stays
 * settled only while its `since` timestamp matches what was recorded, so a new approval or a new
 * state brings it back automatically.
 */
export interface SettledRequests {
  settled: Record<string, string>;
}

export const NOTHING_SETTLED: SettledRequests = { settled: {} };

export const SETTLED_STORAGE_KEY = "deepfactory:settled-requests";

const MAX_REMEMBERED = 500;

/** Sample data keeps its own state so trying it out doesn't touch a live server's list. */
export function settledStorageKey(isSampleMode: boolean): string {
  return isSampleMode ? `${SETTLED_STORAGE_KEY}:sample` : SETTLED_STORAGE_KEY;
}

export function parseSettledRequests(raw: string | null): SettledRequests {
  try {
    const parsed = JSON.parse(raw ?? "null") as Partial<SettledRequests> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return NOTHING_SETTLED;
    const stored = parsed.settled;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return NOTHING_SETTLED;
    const settled: Record<string, string> = {};
    for (const [id, since] of Object.entries(stored)) {
      if (typeof since === "string" && since.length > 0) settled[id] = since;
    }
    return { settled };
  } catch {
    return NOTHING_SETTLED;
  }
}

export function isSettled(
  state: SettledRequests,
  request: Pick<RequestItem, "id" | "since">,
): boolean {
  return state.settled[request.id] === request.since;
}

export function withSettled(
  state: SettledRequests,
  request: Pick<RequestItem, "id" | "since">,
): SettledRequests {
  const { [request.id]: _previous, ...others } = state.settled;
  const kept = Object.entries(others).slice(-(MAX_REMEMBERED - 1));
  return { settled: { ...Object.fromEntries(kept), [request.id]: request.since } };
}

export function withoutSettled(state: SettledRequests, id: string): SettledRequests {
  if (!(id in state.settled)) return state;
  const { [id]: _removed, ...settled } = state.settled;
  return { settled };
}

/** Splits a list into visible requests and settled ones, keeping their order. */
export function partitionSettled<T extends Pick<RequestItem, "id" | "since">>(
  requests: T[],
  state: SettledRequests,
): { active: T[]; settled: T[] } {
  const active: T[] = [];
  const settled: T[] = [];
  for (const request of requests) {
    (isSettled(state, request) ? settled : active).push(request);
  }
  return { active, settled };
}
