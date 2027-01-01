import { describe, expect, test } from "bun:test";
import { parseRuntimeYaml } from "../src/index.ts";

const BASE = `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: local }
`;

describe("runtime.yaml notifications config", () => {
  test("parses enabled/allowPrivateTargets/secretsDir", () => {
    const profile = parseRuntimeYaml(
      `${BASE}
notifications:
  enabled: false
  allowPrivateTargets: true
  secretsDir: .factory/custom-notifications
`,
      { env: {}, strictEnv: false },
    );
    expect(profile.notifications).toEqual({
      enabled: false,
      allowPrivateTargets: true,
      secretsDir: ".factory/custom-notifications",
    });
  });

  test("omits notifications when absent and rejects unknown keys or bad types", () => {
    const profile = parseRuntimeYaml(BASE, { env: {}, strictEnv: false });
    expect(profile.notifications).toBeUndefined();
    expect(() =>
      parseRuntimeYaml(`${BASE}\nnotifications: { enabled: "maybe" }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/enabled/);
    expect(() =>
      parseRuntimeYaml(`${BASE}\nnotifications: { unknown: true }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/unknown setting/);
    expect(() =>
      parseRuntimeYaml(`${BASE}\nnotifications: { secretsDir: "" }\n`, {
        env: {},
        strictEnv: false,
      }),
    ).not.toThrow();
  });
});
