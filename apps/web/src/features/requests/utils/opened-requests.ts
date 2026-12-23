import { needsOpening, type RequestItem } from "@/lib/requests";

export interface OpenedRequests {
  /** Anything that finished by this time was already there on first use, so it starts in Done. */
  baseline: string | null;
  /** Request ID to the finish time that was seen. A later finish needs opening again. */
  opened: Record<string, string>;
}

export const NOTHING_OPENED: OpenedRequests = { baseline: null, opened: {} };

const MAX_REMEMBERED = 500;

export function parseOpenedRequests(raw: string | null): OpenedRequests {
  try {
    const parsed = JSON.parse(raw ?? "null") as Partial<OpenedRequests> | null;
    if (!parsed || typeof parsed !== "object") return NOTHING_OPENED;
    return {
      baseline: typeof parsed.baseline === "string" ? parsed.baseline : null,
      opened: parsed.opened && typeof parsed.opened === "object" ? parsed.opened : {},
    };
  } catch {
    return NOTHING_OPENED;
  }
}

/** Uses server timestamps only, so a wrong clock in the browser can't hide new results. */
export function baselineFrom(requests: RequestItem[]): string {
  return requests
    .filter(needsOpening)
    .map((r) => r.since)
    .reduce(
      (latest, since) => (Date.parse(since) > Date.parse(latest) ? since : latest),
      new Date(0).toISOString(),
    );
}

export function isOpened(state: OpenedRequests, request: RequestItem): boolean {
  const finished = Date.parse(request.since);
  const seen = state.opened[request.id];
  return (
    (state.baseline !== null && finished <= Date.parse(state.baseline)) ||
    (seen !== undefined && finished <= Date.parse(seen))
  );
}

export function withOpened(
  state: OpenedRequests,
  request: Pick<RequestItem, "id" | "since">,
): OpenedRequests {
  const { [request.id]: _previous, ...others } = state.opened;
  const kept = Object.entries(others).slice(-(MAX_REMEMBERED - 1));
  return { ...state, opened: { ...Object.fromEntries(kept), [request.id]: request.since } };
}
