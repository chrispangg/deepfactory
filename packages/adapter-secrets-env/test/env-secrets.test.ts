import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSecretProviderConformance } from "@deepagentsdk/factory-protocol";
import { EnvSecretProvider } from "../src/index.ts";

describe("packages/adapter-secrets-env", () => {
  test("passes SecretProvider conformance suite via env and .env.secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-secrets-test-"));
    try {
      const dotenvPath = join(dir, ".env.secrets");
      writeFileSync(dotenvPath, '# comment\nFROM_FILE="file-secret-value"\nOVERRIDE_ME=from-file\n');

      const provider = new EnvSecretProvider({
        dotenvPath,
        env: { OVERRIDE_ME: "from-env" },
      });

      await assertSecretProviderConformance(provider, "FROM_FILE");

      const resolved = await provider.resolve(["FROM_FILE", "OVERRIDE_ME"], {
        factoryName: "acme",
        workerName: "implementer",
        purpose: "worker",
      });
      expect(resolved).toEqual({
        FROM_FILE: "file-secret-value",
        OVERRIDE_ME: "from-env",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails cleanly with all missing secret names", async () => {
    const provider = new EnvSecretProvider({ env: {} });
    await expect(
      provider.resolve(["MISSING_A", "MISSING_B"], {
        factoryName: "acme",
        workerName: "foreman",
        purpose: "worker",
      }),
    ).rejects.toThrow("MISSING_A, MISSING_B");
  });
});
