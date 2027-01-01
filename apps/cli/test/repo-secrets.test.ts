import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  setActiveProviderCredentialStore,
} from "@deepagentsdk/factory-core";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { runCli } from "../src/cli.ts";
import { bootstrapRuntime, resolveEffectiveRuntimeProfile } from "../src/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "deepfactory-repo-secrets-"));
const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
beforeAll(() => {});

afterAll(() => {
  // bootstrapRuntime sets the process-wide credential store; leave it clean for later test files.
  setActiveProviderCredentialStore(undefined);
  rmSync(root, { recursive: true, force: true });
});

async function secrets(args: string[], value = "") {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["secrets", ...args, "--dir", root], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    readSecret: async () => value,
  });
  return { code, stdout, stderr };
}

describe("deepfactory secrets", () => {
  test("gives a secret to one repo, lists names only, and takes it away", async () => {
    const set = await secrets(["set", "acme/shop", "NPM_TOKEN"], "hidden-value\n");
    expect(set).toEqual({
      code: 0,
      stdout: "The factory in acme/shop can use: NPM_TOKEN\n",
      stderr: "",
    });
    const folder = join(root, ".factory", "repo-secrets");
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(join(folder, readdirSync(folder)[0]!)).mode & 0o777).toBe(0o600);

    const listed = await secrets(["list", "ACME/shop", "--json"]);
    expect(JSON.parse(listed.stdout).secrets).toEqual(["NPM_TOKEN"]);
    expect(listed.stdout).not.toContain("hidden-value");
    expect((await secrets(["list", "acme/other"])).stdout).toBe("acme/other has no secrets.\n");
    expect((await secrets(["list", "acme/shop", "--forge", "gitlab"])).stdout).toContain("no secrets");

    expect((await secrets(["remove", "acme/shop", "NPM_TOKEN"])).stdout).toContain("no secrets");
    expect((await secrets(["remove", "acme/shop", "NPM_TOKEN"])).code).toBe(1);
  });

  test("explains what's missing", async () => {
    for (const args of [[], ["set", "acme/shop"], ["show", "acme/shop"]]) {
      expect((await secrets(args)).stderr).toContain("Usage: deepfactory secrets");
    }
    expect((await secrets(["list", "shop"])).stderr).toContain("owner/name");
    expect((await secrets(["list", "acme/shop", "--forge", "constructor"])).stderr).toContain("--forge");
  });
});

describe("factories from repos are only on where agents are cut off", () => {
  function writeRuntime(profile: { sandbox?: object; repoFactories?: object }): string {
    const runtimePath = join(root, `runtime-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(
      runtimePath,
      JSON.stringify({
        state: { provider: "sqlite", path: ":memory:" },
        artifacts: { provider: "local-fs", root: join(root, "artifacts") },
        secrets: { provider: "env" },
        sandbox: { provider: "docker" },
        ...profile,
      }),
    );
    return runtimePath;
  }

  async function offReason(
    profile: { sandbox?: object; repoFactories?: object },
    env: Record<string, string> = {},
  ) {
    const runtimePath = writeRuntime(profile);
    const rt = await bootstrapRuntime({ factoryDir: root, runtimePath, env });
    await rt.close();
    return rt.repoFactories.offReason;
  }

  async function healthRuntime(
    profile: { sandbox?: object; repoFactories?: object },
    env: Record<string, string> = {},
  ) {
    const runtimePath = writeRuntime(profile);
    const rt = await bootstrapRuntime({ factoryDir: root, runtimePath, env });
    try {
      const compiled = compileFactory(SAMPLE_FACTORY);
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
      const orchestrator = new BlueprintOrchestrator({
        stateStore: rt.stateStore,
        artifactStore: rt.artifactStore,
        sandboxProvider: rt.sandboxProvider,
        secretProvider: rt.secretProvider,
        repoFactories: rt.repoFactories,
        harnesses: rt.harnesses,
        codeForges: rt.codeForges,
      });
      const handler = createControlPlaneHandler({
        factory: compiled.factory,
        stateStore: rt.stateStore,
        artifactStore: rt.artifactStore,
        orchestrator,
        eventBus: new ControlPlaneEventBus(),
        repoFactories: rt.repoFactories,
        auth: { enabled: true },
        runtimeInfo: rt.runtimeInfo,
      });
      const res = await handler(new Request("http://127.0.0.1/api/health"));
      const body = (await res.json()) as { runtime?: Record<string, unknown> };
      return body.runtime;
    } finally {
      await rt.close();
    }
  }

  const nonStrictSandboxes = [
    { provider: "local" },
    { provider: "azure-aca-sessions", poolManagementEndpoint: "https://pool.example.com" },
    { provider: "computesdk" },
  ];

  test("on with Docker", async () => {
    expect(await offReason({})).toBeUndefined();
    expect(await offReason({}, { DOCKER_HOST: "unix:///var/run/docker.sock" })).toBeUndefined();
  });

  test("off by default on providers without strict network enforcement, with the reason and opt-in", async () => {
    for (const sandbox of nonStrictSandboxes) {
      const why = await offReason({ sandbox });
      expect(why).toContain(`The '${sandbox.provider}' provider`);
      expect(why).toContain("networkPolicyEnforcement");
      expect(why).toContain("arbitrary hosts and private network addresses");
      expect(why).toContain("repoFactories.allowUnenforcedNetwork: true");
      expect(why).toContain("DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK=true");
    }
    expect(await healthRuntime({ sandbox: { provider: "computesdk" } })).toMatchObject({
      repoFactories: false,
      repoFactoriesOffReason: expect.stringContaining("allowUnenforcedNetwork"),
    });
    expect(await offReason({}, { DOCKER_HOST: "tcp://dind:2375" })).toMatch(
      /same machine .*private network addresses/,
    );
    expect(await offReason({ repoFactories: { enabled: false } })).toContain("turned off");
  });

  test("explicit runtime.yaml opt-in allows providers without strict enforcement", async () => {
    for (const sandbox of nonStrictSandboxes) {
      expect(await offReason({ sandbox, repoFactories: { allowUnenforcedNetwork: true } })).toBeUndefined();
    }
    const runtime = await healthRuntime({
      sandbox: { provider: "computesdk" },
      repoFactories: { allowUnenforcedNetwork: true },
    });
    expect(runtime).toMatchObject({ repoFactories: true });
    expect(runtime).not.toHaveProperty("repoFactoriesOffReason");
  });

  test("env opt-in wins over runtime.yaml, exposes the resolved value, and rejects invalid values", async () => {
    const denied = {
      sandbox: { provider: "computesdk" },
      repoFactories: { allowUnenforcedNetwork: false },
    };
    expect(
      await offReason(denied, { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "true" }),
    ).toBeUndefined();
    const allowed = {
      sandbox: { provider: "computesdk" },
      repoFactories: { allowUnenforcedNetwork: true },
    };
    expect(
      await offReason(allowed, { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "false" }),
    ).toContain("allowUnenforcedNetwork");
    // Empty counts as unset and keeps the runtime.yaml setting.
    expect(
      await offReason(allowed, { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "   " }),
    ).toBeUndefined();

    const runtimePath = writeRuntime(denied);
    expect(
      resolveEffectiveRuntimeProfile({
        factoryDir: root,
        runtimePath,
        env: { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "true" },
      }).repoFactories?.allowUnenforcedNetwork,
    ).toBe(true);
    expect(
      resolveEffectiveRuntimeProfile({
        factoryDir: root,
        runtimePath,
        env: { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "false" },
      }).repoFactories?.allowUnenforcedNetwork,
    ).toBe(false);
    expect(
      resolveEffectiveRuntimeProfile({ factoryDir: root, runtimePath, env: {} }).repoFactories
        ?.allowUnenforcedNetwork,
    ).toBe(false);
    for (const invalid of ["maybe", "yes", "1"]) {
      expect(() =>
        resolveEffectiveRuntimeProfile({
          factoryDir: root,
          runtimePath,
          env: { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: invalid },
        }),
      ).toThrow(
        `DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK must be true or false, not '${invalid}'.`,
      );
    }
    expect(
      await healthRuntime(denied, { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "true" }),
    ).toMatchObject({ repoFactories: true });
  });

  test("enabled: false wins even when the network opt-in is on", async () => {
    expect(
      await offReason({
        sandbox: { provider: "computesdk" },
        repoFactories: { enabled: false, allowUnenforcedNetwork: true },
      }),
    ).toContain("turned off");
    expect(
      await offReason(
        { sandbox: { provider: "computesdk" }, repoFactories: { enabled: false } },
        { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "true" },
      ),
    ).toContain("turned off");
    expect(
      await healthRuntime(
        { sandbox: { provider: "computesdk" }, repoFactories: { enabled: false } },
        { DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK: "true" },
      ),
    ).toMatchObject({
      repoFactories: false,
      repoFactoriesOffReason: expect.stringContaining("turned off"),
    });
  });

  test("off when Docker sandboxes share its normal network, however that's set", async () => {
    const why = /private network addresses.*DEEPFACTORY_DOCKER_INTERNAL_NETWORK/;
    for (const useInternalNetwork of [false, "false", "no", 0, ""]) {
      expect(await offReason({ sandbox: { provider: "docker", useInternalNetwork } })).toMatch(why);
    }

    // As in `runtime.docker-compose.yaml`.
    const sandbox = {
      provider: "docker",
      useInternalNetwork: "${DEEPFACTORY_DOCKER_INTERNAL_NETWORK:-true}",
    };
    const env = { DEEPFACTORY_DOCKER_INTERNAL_NETWORK: "false" };
    expect(await offReason({ sandbox })).toBeUndefined();
    expect(await offReason({ sandbox }, env)).toMatch(why);
    // Docker-in-Docker sets both. Turning the setting on wouldn't help there, so it isn't suggested.
    expect(await offReason({ sandbox }, { ...env, DOCKER_HOST: "tcp://dind:2375" })).toContain("same machine");

    const rt = await bootstrapRuntime({ factoryDir: root, env });
    await rt.close();
    expect(rt.repoFactories.offReason).toMatch(why);

    // The explicit opt-in acknowledges the risk for these Docker settings too.
    expect(
      await offReason({ sandbox, repoFactories: { allowUnenforcedNetwork: true } }, env),
    ).toBeUndefined();
    expect(
      await offReason({ repoFactories: { allowUnenforcedNetwork: true } }, { DOCKER_HOST: "tcp://dind:2375" }),
    ).toBeUndefined();
  });
});
