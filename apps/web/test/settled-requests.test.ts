import { describe, expect, test } from "bun:test";
import {
  isSettled,
  NOTHING_SETTLED,
  parseSettledRequests,
  partitionSettled,
  SETTLED_STORAGE_KEY,
  settledStorageKey,
  withSettled,
  withoutSettled,
} from "../src/lib/settled-requests";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();
const request = (id: string, minute: number) => ({ id, since: at(minute) });

describe("settled requests", () => {
  test("settling remembers the request and its current state timestamp", () => {
    const state = withSettled(NOTHING_SETTLED, request("r1", 5));
    expect(state).toEqual({ settled: { r1: at(5) } });
    expect(isSettled(state, request("r1", 5))).toBe(true);
    expect(isSettled(state, request("r1", 6))).toBe(false);
    expect(isSettled(state, request("r2", 5))).toBe(false);
  });

  test("un-settling removes only that request", () => {
    const both = withSettled(withSettled(NOTHING_SETTLED, request("r1", 5)), request("r2", 7));
    expect(withoutSettled(both, "r1")).toEqual({ settled: { r2: at(7) } });
    expect(withoutSettled(both, "missing")).toBe(both);
  });

  test("a changed request resurfaces instead of staying settled", () => {
    const state = withSettled(NOTHING_SETTLED, request("r1", 5));
    const list = [request("r1", 5), request("r2", 8)];
    expect(partitionSettled(list, state)).toEqual({
      active: [request("r2", 8)],
      settled: [request("r1", 5)],
    });

    // The same request got a new approval or state transition, so its `since` moved on.
    const resurfaced = [request("r1", 9), request("r2", 8)];
    expect(partitionSettled(resurfaced, state)).toEqual({
      active: resurfaced,
      settled: [],
    });
    expect(isSettled(state, request("r1", 9))).toBe(false);
  });

  test("re-settling a resurfaced request stores its newer timestamp", () => {
    const once = withSettled(NOTHING_SETTLED, request("r1", 5));
    const again = withSettled(once, request("r1", 9));
    expect(again).toEqual({ settled: { r1: at(9) } });
    expect(isSettled(again, request("r1", 5))).toBe(false);
    expect(isSettled(again, request("r1", 9))).toBe(true);
  });

  test("ignores damaged storage and bad entries", () => {
    for (const raw of [null, "", "{", "3", "[]", '{"settled":null}', '{"settled":[]}']) {
      expect(parseSettledRequests(raw)).toEqual(NOTHING_SETTLED);
    }
    expect(
      parseSettledRequests('{"settled":{"a":"2026-12-22T10:05:00.000Z","b":3,"c":null}}'),
    ).toEqual({ settled: { a: at(5) } });
  });

  test("settling done work hides it from the Done partition and un-settle restores it", () => {
    const done = { ...request("run-done", 5), state: "done" as const };
    const donePr = { ...request("task-done-pr", 7), state: "pr" as const };
    const doneList = [done, donePr];

    const state = withSettled(NOTHING_SETTLED, done);
    expect(partitionSettled(doneList, state)).toEqual({
      active: [donePr],
      settled: [done],
    });

    const restored = withoutSettled(state, done.id);
    expect(partitionSettled(doneList, restored)).toEqual({
      active: doneList,
      settled: [],
    });
  });

  test("settled done work resurfaces automatically when its timestamp changes", () => {
    const done = { ...request("run-done", 5), state: "done" as const };
    const state = withSettled(NOTHING_SETTLED, done);
    const updated = { ...done, since: at(9) };

    expect(partitionSettled([updated], state)).toEqual({
      active: [updated],
      settled: [],
    });
    expect(isSettled(state, updated)).toBe(false);
  });

  test("sample mode uses isolated storage", () => {
    expect(settledStorageKey(false)).toBe(SETTLED_STORAGE_KEY);
    expect(settledStorageKey(true)).toBe(`${SETTLED_STORAGE_KEY}:sample`);
    expect(settledStorageKey(true)).not.toBe(settledStorageKey(false));
  });

  test("caps how many settled requests are remembered", () => {
    let state = NOTHING_SETTLED;
    for (let i = 0; i < 520; i += 1) {
      state = withSettled(state, { id: `r${i}`, since: at(i) });
    }
    expect(Object.keys(state.settled)).toHaveLength(500);
    expect(state.settled.r0).toBeUndefined();
    expect(state.settled.r519).toBe(at(519));
  });
});
