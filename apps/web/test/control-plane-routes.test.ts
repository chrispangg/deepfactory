import { describe, expect, test } from "bun:test";
import {
  isManagerPanelLink,
  managerRoute,
  resolveLegacyRoute,
} from "../src/lib/control-plane-routes";

test("Manager panel links keep the factory ID intact and use a static route", () => {
  expect(managerRoute()).toBe("/manager");
  expect(managerRoute("shop & cart")).toBe("/manager?id=shop+%26+cart");
  expect(managerRoute("shop & cart", "tasks")).toBe("/manager?id=shop+%26+cart&panel=tasks");
  expect(managerRoute("shop & cart", "library")).toBe("/manager?id=shop+%26+cart&panel=library");
  expect(managerRoute("shop & cart", "schedules")).toBe(
    "/manager?id=shop+%26+cart&panel=schedules",
  );
  expect(managerRoute("shop & cart", "settings")).toBe(
    "/manager?id=shop+%26+cart&panel=settings",
  );
});

test("Manager panel deep links include every top-bar destination", () => {
  for (const panel of ["tasks", "library", "schedules", "settings"] as const) {
    expect(isManagerPanelLink(panel)).toBe(true);
  }
  for (const panel of [null, undefined, "", "active", "inspector"]) {
    expect(isManagerPanelLink(panel)).toBe(false);
  }
});

describe("resolveLegacyRoute", () => {
  test.each([
    ["/blueprints", "", "/settings/admin/factory?view=blueprint"],
    ["/settings/admin/blueprint", "", "/settings/admin/factory?view=blueprint"],
    ["/studio", "", "/settings/admin/factory?view=files"],
    ["/settings/admin/studio", "", "/settings/admin/factory?view=files"],
    ["/scores", "", "/settings/admin/scores"],
    ["/benchmarks", "", "/settings/admin/benchmarks"],
    ["/analytics", "", "/settings/admin/analytics"],
    ["/studio/", "", "/settings/admin/factory?view=files"],
    ["/", "tab=blueprint", "/settings/admin/factory?view=blueprint"],
    ["/", "tab=blueprints", "/settings/admin/factory?view=blueprint"],
    ["/", "tab=studio", "/settings/admin/factory?view=files"],
    ["/", "tab=scores", "/settings/admin/scores"],
    ["/", "tab=benchmarks", "/settings/admin/benchmarks"],
    ["/", "tab=analytics", "/settings/admin/analytics"],
    ["/gates", "", "/"],
    ["/", "tab=gates", "/"],
    ["/", "tab=runs", "/"],
    ["/runs", "", "/"],
    ["/runs", "view=kanban", "/"],
    ["/", "run=r1", "/chat?id=r1"],
    ["/", "view=detail&runId=r1", "/chat?id=r1"],
    ["/runs", "run=r1", "/chat?id=r1"],
    ["/runs", "runId=r1", "/chat?id=r1"],
    ["/blueprints", "task=t1&stage=spec", "/chat?id=t1"],
    ["/blueprints", "blueprintRunId=t1", "/chat?id=t1"],
    ["/blueprints", "taskId=t1", "/chat?id=t1"],
    ["/settings/admin/blueprint", "task=t1&stage=build", "/chat?id=t1"],
    ["/", "tab=blueprint&task=t1", "/chat?id=t1"],
    ["/runs", "tab=scores", "/settings/admin/scores"],
  ])("%s?%s goes to %s", (path, search, expected) => {
    expect(resolveLegacyRoute(path, search)).toBe(expected);
  });

  test("keeps the rest of the query string", () => {
    expect(resolveLegacyRoute("/blueprints", "stage=spec")).toBe(
      "/settings/admin/factory?stage=spec&view=blueprint",
    );
    expect(resolveLegacyRoute("/settings/admin/blueprint", "stage=triage")).toBe(
      "/settings/admin/factory?stage=triage&view=blueprint",
    );
  });

  test.each([
    ["/", ""],
    ["/", "q=oauth"],
    ["/", "tab=constructor"],
    ["/chat", "id=r1"],
    ["/settings/admin/factory", ""],
    ["/settings/admin/factory", "view=files"],
    ["/settings/admin/secrets", ""],
    ["/constructor", ""],
  ])("leaves %s?%s alone", (path, search) => {
    expect(resolveLegacyRoute(path, search)).toBeNull();
  });
});
