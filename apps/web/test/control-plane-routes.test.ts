import { describe, expect, test } from "bun:test";
import { resolveLegacyRoute } from "../src/lib/control-plane-routes";

describe("resolveLegacyRoute", () => {
  test.each([
    ["/blueprints", "", "/settings/admin/blueprint"],
    ["/studio", "", "/settings/admin/studio"],
    ["/scores", "", "/settings/admin/scores"],
    ["/benchmarks", "", "/settings/admin/benchmarks"],
    ["/analytics", "", "/settings/admin/analytics"],
    ["/studio/", "", "/settings/admin/studio"],
    ["/", "tab=blueprint", "/settings/admin/blueprint"],
    ["/", "tab=blueprints", "/settings/admin/blueprint"],
    ["/", "tab=studio", "/settings/admin/studio"],
    ["/", "tab=scores", "/settings/admin/scores"],
    ["/", "tab=benchmarks", "/settings/admin/benchmarks"],
    ["/", "tab=analytics", "/settings/admin/analytics"],
    ["/", "tab=gates", "/gates"],
    ["/runs", "tab=scores", "/settings/admin/scores"],
  ])("%s?%s goes to %s", (path, search, expected) => {
    expect(resolveLegacyRoute(path, search)).toBe(expected);
  });

  test("keeps the rest of the query string", () => {
    expect(resolveLegacyRoute("/blueprints", "task=t1&stage=spec")).toBe(
      "/settings/admin/blueprint?task=t1&stage=spec",
    );
    expect(resolveLegacyRoute("/", "tab=blueprint&task=t1")).toBe(
      "/settings/admin/blueprint?task=t1",
    );
  });

  test.each([
    ["/", ""],
    ["/", "tab=runs"],
    ["/", "tab=constructor"],
    ["/runs", "run=r1"],
    ["/gates", ""],
    ["/settings/admin/studio", ""],
    ["/constructor", ""],
  ])("leaves %s?%s alone", (path, search) => {
    expect(resolveLegacyRoute(path, search)).toBeNull();
  });
});
