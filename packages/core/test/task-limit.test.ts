import { describe, expect, test } from "bun:test";
import type { RunRecord } from "@deepagentsdk/factory-protocol";
import {
  describeReachedLimit,
  parseTaskBudget,
  resolveTaskLimit,
  sumTaskUsage,
} from "../src/task-limit.ts";

describe("a task's limit", () => {
  test("counts input and output tokens of runs that reported any", () => {
    const run = (usage?: RunRecord["usage"]) => ({ usage }) as RunRecord;
    const runs = [
      run({ inputTokens: 100, outputTokens: 20, costUsd: 0.25 }),
      run({ inputTokens: 5, outputTokens: 0 }),
      run(),
    ];
    expect(sumTaskUsage(runs)).toEqual({ tokens: 125, costUsd: 0.25 });
  });

  test("a task's own limit goes before the server's, and 0 lifts it", () => {
    const server = { maxTaskTokens: 100, maxTaskCostUsd: 5 };
    expect(resolveTaskLimit(server)).toEqual(server);
    expect(resolveTaskLimit(server, { maxTaskTokens: 200 })).toEqual({ ...server, maxTaskTokens: 200 });
    expect(resolveTaskLimit(server, { maxTaskTokens: 0 })).toEqual({ maxTaskCostUsd: 5 });
    expect(resolveTaskLimit()).toEqual({});
  });

  test("is reached once the task has used all of it", () => {
    const usage = { tokens: 1_000, costUsd: 5 };
    expect(describeReachedLimit(usage, {})).toBeUndefined();
    expect(describeReachedLimit(usage, { maxTaskTokens: 1_001, maxTaskCostUsd: 5.01 })).toBeUndefined();
    expect(describeReachedLimit(usage, { maxTaskTokens: 1_000 })).toBe(
      "This task reached its limit of 1,000 tokens: with its child runs, it has used 1,000.",
    );
    expect(describeReachedLimit(usage, { maxTaskCostUsd: 4.5 })).toBe(
      "This task reached its limit of $4.50: with its child runs, it has used $5.00.",
    );
  });

  test("reads only numbers from 0 up", () => {
    expect(parseTaskBudget(undefined)).toBeUndefined();
    expect(parseTaskBudget({})).toBeUndefined();
    expect(parseTaskBudget({ maxTaskTokens: 0, other: "x" })).toEqual({ maxTaskTokens: 0 });
    for (const maxTaskTokens of ["5", -1, Number.NaN]) {
      expect(() => parseTaskBudget({ maxTaskTokens })).toThrow("0 or higher");
    }
    expect(() => parseTaskBudget("5")).toThrow("must be an object");
  });
});
