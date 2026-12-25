import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { bootstrapRuntime } from "../src/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "specfoundry-repo-secrets-"));
const signInKeys = process.env.SPECFOUNDRY_API_KEYS;

beforeAll(() => {
  delete process.env.SPECFOUNDRY_API_KEYS;
});

afterAll(() => {
  if (signInKeys !== undefined) process.env.SPECFOUNDRY_API_KEYS = signInKeys;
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

describe("specfoundry secrets", () => {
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
      expect((await secrets(args)).stderr).toContain("Usage: specfoundry secrets");
    }
    expect((await secrets(["list", "shop"])).stderr).toContain("owner/name");
    expect((await secrets(["list", "acme/shop", "--forge", "constructor"])).stderr).toContain("--forge");
  });
});

describe("factories from repos are only on where agents are cut off", () => {
  async function offReason(
    profile: { sandbox?: object; repoFactories?: object },
    env: Record<string, string> = {},
  ) {
    const runtimePath = join(root, "runtime.json");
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
    const rt = await bootstrapRuntime({ factoryDir: root, runtimePath, env });
    await rt.close();
    return rt.repoFactories.offReason;
  }

  test("on with Docker", async () => {
    expect(await offReason({})).toBeUndefined();
    expect(await offReason({}, { DOCKER_HOST: "unix:///var/run/docker.sock" })).toBeUndefined();
  });

  test("off otherwise, with the reason", async () => {
    for (const sandbox of [
      { provider: "local" },
      { provider: "azure-aca-sessions", poolManagementEndpoint: "https://pool.example.com" },
    ]) {
      expect(await offReason({ sandbox })).toMatch(/Docker sandboxes, because .*private network addresses/);
    }
    expect(await offReason({}, { DOCKER_HOST: "tcp://dind:2375" })).toMatch(
      /same machine .*private network addresses/,
    );
    expect(await offReason({ repoFactories: { enabled: false } })).toContain("turned off");
  });

  test("off when Docker sandboxes share its normal network, however that's set", async () => {
    const why = /private network addresses.*SPECFOUNDRY_DOCKER_INTERNAL_NETWORK/;
    for (const useInternalNetwork of [false, "false", "no", 0, ""]) {
      expect(await offReason({ sandbox: { provider: "docker", useInternalNetwork } })).toMatch(why);
    }

    // As in `runtime.docker-compose.yaml`.
    const sandbox = {
      provider: "docker",
      useInternalNetwork: "${SPECFOUNDRY_DOCKER_INTERNAL_NETWORK:-true}",
    };
    const env = { SPECFOUNDRY_DOCKER_INTERNAL_NETWORK: "false" };
    expect(await offReason({ sandbox })).toBeUndefined();
    expect(await offReason({ sandbox }, env)).toMatch(why);
    // Docker-in-Docker sets both. Turning the setting on wouldn't help there, so it isn't suggested.
    expect(await offReason({ sandbox }, { ...env, DOCKER_HOST: "tcp://dind:2375" })).toContain("same machine");

    const rt = await bootstrapRuntime({ factoryDir: root, env });
    await rt.close();
    expect(rt.repoFactories.offReason).toMatch(why);
  });
});
