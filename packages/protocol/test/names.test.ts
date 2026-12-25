import { describe, expect, test } from "bun:test";
import { fillBothSettingNames, labelFormat, sandboxImageNames, withBothSettingNames } from "../src/index.ts";

/** The rename script skips this file, because it holds both of the app's names. */
describe("settings under both names", () => {
  const fill = (env: Record<string, string | undefined>) => {
    fillBothSettingNames(env);
    return env;
  };

  test("a setting under either name can be read under both", () => {
    const both = { DEEPFACTORY_PORT: "5000", SPECFOUNDRY_PORT: "5000" };
    expect(fill({ DEEPFACTORY_PORT: "5000" })).toEqual(both);
    expect(fill({ SPECFOUNDRY_PORT: "5000" })).toEqual(both);
  });

  test("the new name wins, unless it is empty", () => {
    expect(fill({ DEEPFACTORY_HARNESS: "auto", SPECFOUNDRY_HARNESS: "mock" }).SPECFOUNDRY_HARNESS).toBe("auto");
    expect(fill({ DEEPFACTORY_API_KEYS: "", SPECFOUNDRY_API_KEYS: "key" }).DEEPFACTORY_API_KEYS).toBe("key");
  });

  test("an empty setting stays empty, and one that isn't set stays unset", () => {
    expect(fill({ SPECFOUNDRY_SANDBOX: "" })).toEqual({ DEEPFACTORY_SANDBOX: "", SPECFOUNDRY_SANDBOX: "" });
    expect(fill({ SPECFOUNDRY_SANDBOX: undefined, PATH: "/bin" })).toEqual({
      SPECFOUNDRY_SANDBOX: undefined,
      PATH: "/bin",
    });
  });

  test("a sandbox gets both names, and the caller's variables stay as they were", () => {
    const env = { SPECFOUNDRY_RUN_ID: "run-1", TOKEN: "t" };
    expect(withBothSettingNames(env)).toEqual({ DEEPFACTORY_RUN_ID: "run-1", SPECFOUNDRY_RUN_ID: "run-1", TOKEN: "t" });
    expect(env).toEqual({ SPECFOUNDRY_RUN_ID: "run-1", TOKEN: "t" });
  });
});

test("only the default sandbox image has two names, and only with the same tag", () => {
  expect(sandboxImageNames("specfoundry-agents:1")).toEqual(["specfoundry-agents:1", "deepfactory-agents:1"]);
  expect(sandboxImageNames("deepfactory-agents:2")).toEqual(["deepfactory-agents:2", "specfoundry-agents:2"]);
  expect(sandboxImageNames("ghcr.io/acme/specfoundry-agents:1")).toEqual(["ghcr.io/acme/specfoundry-agents:1"]);
});

test("a label is read under either name", () => {
  const format = '{{or (index .Config.Labels "deepfactory.user") (index .Config.Labels "specfoundry.user")}}';
  expect(labelFormat("specfoundry.user")).toBe(format);
  expect(labelFormat("deepfactory.user")).toBe(format);
});
