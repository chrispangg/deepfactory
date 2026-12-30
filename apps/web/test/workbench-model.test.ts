import { describe, expect, test } from "bun:test";
import {
  countScenarioChanges,
  isScenarioKey,
  SCENARIO_KEYS,
  SCENARIOS,
} from "../src/features/workbench/utils/workbench-model";

describe("run workbench prototype model", () => {
  test("covers every key state with a timeline, activity and logs", () => {
    for (const key of SCENARIO_KEYS) {
      const scenario = SCENARIOS[key];
      expect(scenario.key).toBe(key);
      expect(scenario.timeline.length).toBeGreaterThan(0);
      expect(scenario.activity.length).toBeGreaterThan(0);
      expect(scenario.logs.length).toBeGreaterThan(0);
      expect(scenario.changes.length).toBeGreaterThan(0);
    }
  });

  test("keeps approvals, pull requests and errors on their own states", () => {
    expect(SCENARIOS.running.gate).toBeUndefined();
    expect(SCENARIOS.running.pullRequest).toBeUndefined();
    expect(SCENARIOS.gate.gate?.approveLabel).toBeTruthy();
    expect(SCENARIOS.done.pullRequest?.number).toBe(142);
    expect(SCENARIOS.failed.error?.message).toBeTruthy();
  });

  test("derives change totals from diff lines", () => {
    expect(countScenarioChanges(SCENARIOS.gate.changes)).toEqual({
      files: 3,
      additions: 25,
      deletions: 3,
    });
    expect(countScenarioChanges([])).toEqual({ files: 0, additions: 0, deletions: 0 });
  });

  test("only accepts known state query values", () => {
    expect(isScenarioKey("gate")).toBe(true);
    expect(isScenarioKey("running")).toBe(true);
    expect(isScenarioKey("unknown")).toBe(false);
    expect(isScenarioKey(null)).toBe(false);
  });
});
