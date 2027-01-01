import { describe, expect, test } from "bun:test";
import { parseRuntimeYaml } from "../src/index.ts";

const BASE = `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: computesdk }
`;

describe("runtime.yaml repoFactories config", () => {
  test("parses allowUnenforcedNetwork true/false and defaults to unset", () => {
    const unset = parseRuntimeYaml(BASE, { env: {}, strictEnv: false });
    expect(unset.repoFactories).toBeUndefined();

    const allowed = parseRuntimeYaml(`${BASE}\nrepoFactories:\n  allowUnenforcedNetwork: true\n`, {
      env: {},
      strictEnv: false,
    });
    expect(allowed.repoFactories).toEqual({ allowUnenforcedNetwork: true });

    const denied = parseRuntimeYaml(`${BASE}\nrepoFactories:\n  allowUnenforcedNetwork: false\n`, {
      env: {},
      strictEnv: false,
    });
    expect(denied.repoFactories).toEqual({ allowUnenforcedNetwork: false });

    const both = parseRuntimeYaml(
      `${BASE}\nrepoFactories:\n  enabled: false\n  allowUnenforcedNetwork: true\n`,
      { env: {}, strictEnv: false },
    );
    expect(both.repoFactories).toEqual({ enabled: false, allowUnenforcedNetwork: true });
  });

  test("rejects invalid allowUnenforcedNetwork values and unknown keys", () => {
    for (const value of ["maybe", "1.5", "", "[]"]) {
      expect(() =>
        parseRuntimeYaml(`${BASE}\nrepoFactories:\n  allowUnenforcedNetwork: ${value}\n`, {
          env: {},
          strictEnv: false,
        }),
      ).toThrow(/repoFactories\.allowUnenforcedNetwork/);
    }
    expect(() =>
      parseRuntimeYaml(`${BASE}\nrepoFactories:\n  allowUnenforcedNetworks: true\n`, {
        env: {},
        strictEnv: false,
      }),
    ).toThrow(/unknown setting: 'repoFactories\.allowUnenforcedNetworks'/);
  });
});
