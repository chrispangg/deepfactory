import { describe, expect, test } from "bun:test";
import {
  isPinned,
  NOTHING_PINNED,
  parsePinnedRequests,
  partitionPinned,
  PINNED_STORAGE_KEY,
  pinnedStorageKey,
  togglePinned,
  withPinned,
  withoutPinned,
} from "../src/lib/pinned-requests";

const request = (id: string) => ({ id, title: `Request ${id}` });

describe("pinned requests", () => {
  test("pinning remembers the request and unpinning removes only it", () => {
    const once = withPinned(NOTHING_PINNED, "r1");
    expect(once).toEqual({ pinned: ["r1"] });
    expect(isPinned(once, "r1")).toBe(true);
    expect(isPinned(once, "r2")).toBe(false);

    const both = withPinned(once, "r2");
    expect(withoutPinned(both, "r1")).toEqual({ pinned: ["r2"] });
    expect(withoutPinned(both, "missing")).toBe(both);
    expect(withPinned(both, "r1")).toBe(both);
  });

  test("toggling switches a request between pinned and unpinned", () => {
    const pinned = togglePinned(NOTHING_PINNED, "r1");
    expect(pinned).toEqual({ pinned: ["r1"] });
    expect(togglePinned(pinned, "r1")).toEqual(NOTHING_PINNED);
    expect(togglePinned(togglePinned(pinned, "r1"), "r1")).toEqual({ pinned: ["r1"] });
  });

  test("ignores damaged storage and bad entries", () => {
    for (const raw of [
      null,
      "",
      "{",
      "3",
      "[]",
      '{"pinned":null}',
      '{"pinned":{}}',
      '{"pinned":"r1"}',
    ]) {
      expect(parsePinnedRequests(raw)).toEqual(NOTHING_PINNED);
    }
    expect(
      parsePinnedRequests('{"pinned":["a","","b",3,null,"a","c"]}'),
    ).toEqual({ pinned: ["a", "b", "c"] });
  });

  test("sample mode uses isolated storage", () => {
    expect(pinnedStorageKey(false)).toBe(PINNED_STORAGE_KEY);
    expect(pinnedStorageKey(true)).toBe(`${PINNED_STORAGE_KEY}:sample`);
    expect(pinnedStorageKey(true)).not.toBe(pinnedStorageKey(false));
  });

  test("caps how many pinned requests are remembered", () => {
    let state = NOTHING_PINNED;
    for (let i = 0; i < 220; i += 1) state = withPinned(state, `r${i}`);
    expect(state.pinned).toHaveLength(200);
    expect(state.pinned[0]).toBe("r20");
    expect(state.pinned.at(-1)).toBe("r219");

    const oversized = parsePinnedRequests(
      JSON.stringify({ pinned: Array.from({ length: 220 }, (_, i) => `r${i}`) }),
    );
    expect(oversized.pinned).toHaveLength(200);
    expect(oversized.pinned[0]).toBe("r20");
  });

  test("pinned rows are split from the rest without duplicating or reordering them", () => {
    const state = withPinned(withPinned(NOTHING_PINNED, "r2"), "r4");
    const list = [request("r1"), request("r2"), request("r3"), request("r4"), request("r5")];
    expect(partitionPinned(list, state)).toEqual({
      pinned: [request("r2"), request("r4")],
      others: [request("r1"), request("r3"), request("r5")],
    });

    const missing = withPinned(state, "gone");
    expect(partitionPinned(list, missing)).toEqual({
      pinned: [request("r2"), request("r4")],
      others: [request("r1"), request("r3"), request("r5")],
    });
  });

  test("a pinned request stays pinned when its state timestamp changes", () => {
    const state = withPinned(NOTHING_PINNED, "r1");
    const before = { id: "r1", since: "2026-12-22T10:00:00.000Z" };
    const after = { id: "r1", since: "2026-12-22T11:00:00.000Z" };
    expect(partitionPinned([before], state).pinned).toEqual([before]);
    expect(partitionPinned([after], state).pinned).toEqual([after]);
  });
});
