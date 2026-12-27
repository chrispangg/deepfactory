import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDotenvFile } from "@deepagentsdk/factory-adapter-secrets-env";
import { ProviderCredentialError, ProviderCredentialStore } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-credentials-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function kidOf(key: Buffer): string {
  return `k${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

function newStore(
  dir: string,
  opts: {
    env?: Record<string, string | undefined>;
    dotenvPath?: string;
    keyFilePath?: string;
    now?: () => Date;
  } = {},
): ProviderCredentialStore {
  return new ProviderCredentialStore({
    filePath: join(dir, "provider-credentials.json"),
    env: opts.env ?? {},
    ...(opts.dotenvPath ? { dotenvPath: opts.dotenvPath } : {}),
    ...(opts.keyFilePath ? { keyFilePath: opts.keyFilePath } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}

const SECRET = "dsk-live-0123456789abcdef9f3c";

describe("ProviderCredentialStore: encryption at rest", () => {
  test("writes a v1 envelope, never plaintext, and keeps only the last 4 characters in the clear", () => {
    const dir = tempDir();
    const store = newStore(dir);
    const record = store.set("deepseek", SECRET, "ada");

    expect(record.maskLast4).toBe("9f3c");
    expect(record.status).toBe("untested");
    expect(record.addedBy).toBe("ada");
    expect(record.isDefault).toBe(false);
    expect(JSON.stringify(record)).not.toContain(SECRET);

    const onDisk = readFileSync(join(dir, "provider-credentials.json"), "utf8");
    const doc = JSON.parse(onDisk);
    expect(doc.version).toBe(1);
    expect(doc.everConfigured).toBe(true);
    expect(doc.providers.deepseek.ciphertext).toMatch(/^v1\.k[0-9a-f]{8}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(doc.providers.deepseek.maskLast4).toBe("9f3c");
    // No substring of the secret longer than 4 characters is anywhere in the file.
    for (let start = 0; start + 5 <= SECRET.length; start++) {
      expect(onDisk).not.toContain(SECRET.slice(start, start + 5));
    }
    // Nothing that looks like a key is stored beside it, and both files are 0600.
    expect(doc.providers.deepseek.plaintext).toBeUndefined();
    expect(doc.providers.deepseek.value).toBeUndefined();
    expect(statSync(join(dir, "provider-credentials.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "provider-credentials.key")).mode & 0o777).toBe(0o600);
  });

  test("round-trips through a fresh store; replacing keeps addedBy/addedAt and resets the test state", () => {
    const dir = tempDir();
    let clock = new Date("2026-12-26T22:00:00.000Z");
    const store = newStore(dir, { now: () => clock });
    store.set("deepseek", SECRET, "ada");
    store.setStatus("deepseek", "ok");
    clock = new Date("2026-12-26T22:05:00.000Z");

    const replaced = store.set("deepseek", "dsk-replaced-00000000aaaa", "omar");
    expect(replaced.addedBy).toBe("ada");
    expect(replaced.addedAt).toBe("2026-12-26T22:00:00.000Z");
    expect(replaced.updatedAt).toBe("2026-12-26T22:05:00.000Z");
    expect(replaced.maskLast4).toBe("aaaa");
    expect(replaced.status).toBe("untested");
    expect(replaced.lastTestedAt).toBeNull();
    expect(replaced.lastError).toBeNull();

    const fresh = newStore(dir);
    expect(fresh.resolveSecret("deepseek")).toBe("dsk-replaced-00000000aaaa");
    expect(fresh.sourceOf("deepseek")).toBe("stored");
    expect(fresh.list()).toHaveLength(1);
    expect(fresh.list()[0]!.maskLast4).toBe("aaaa");
  });

  test("removing a record removes its ciphertext; removing the last one leaves providers: {}", () => {
    const dir = tempDir();
    const file = join(dir, "provider-credentials.json");
    const store = newStore(dir);
    const stored = store.set("deepseek", SECRET, "ada");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const ciphertext = doc.providers.deepseek.ciphertext as string;
    expect(readFileSync(file, "utf8")).toContain(ciphertext);

    expect(store.remove("deepseek")).toBe(true);
    expect(store.remove("deepseek")).toBe(false);
    const after = readFileSync(file, "utf8");
    expect(after).not.toContain(ciphertext);
    expect(JSON.parse(after).providers).toEqual({});
    expect(stored.maskLast4).toBe("9f3c");
  });

  test("a record under an unknown key or with tampered ciphertext degrades per provider without throwing", () => {
    const dir = tempDir();
    const store = newStore(dir);
    store.set("deepseek", SECRET, "ada");
    store.set("openai", "sk-openai-0123456789aaaa", "ada");

    // Drop the key file: nothing can decrypt, and startup still reads the store.
    rmSync(join(dir, "provider-credentials.key"));
    const locked = newStore(dir);
    expect(locked.resolveSecret("deepseek")).toBeUndefined();
    expect(locked.resolveSecret("openai")).toBeUndefined();
    const list = locked.list();
    expect(list.every((record) => record.status === "error")).toBe(true);
    expect(list[0]!.lastError).toMatch(/could not be decrypted/);
    expect(locked.sourceOf("deepseek")).toBe("none");

    // Tampered ciphertext under a known key: authentication fails, the other record still works.
    const dir2 = tempDir();
    const good = newStore(dir2);
    good.set("deepseek", SECRET, "ada");
    good.set("openai", "sk-openai-0123456789aaaa", "ada");
    const file2 = join(dir2, "provider-credentials.json");
    const doc = JSON.parse(readFileSync(file2, "utf8"));
    const parts = (doc.providers.deepseek.ciphertext as string).split(".");
    const last = parts[4]!;
    parts[4] = `${last.slice(0, -2)}${last.endsWith("AA") ? "BB" : "AA"}`;
    doc.providers.deepseek.ciphertext = parts.join(".");
    writeFileSync(file2, JSON.stringify(doc));

    const reread = newStore(dir2);
    expect(reread.resolveSecret("deepseek")).toBeUndefined();
    expect(reread.resolveSecret("openai")).toBe("sk-openai-0123456789aaaa");
    expect(reread.get("deepseek")!.status).toBe("error");
    expect(reread.get("deepseek")!.lastError).toContain("authentication failed");
  });
});

describe("ProviderCredentialStore: keys and rotation", () => {
  test("DEEPFACTORY_CREDENTIALS_KEY overrides the key file and no key file is created", () => {
    const dir = tempDir();
    const key = randomBytes(32);
    const env = { DEEPFACTORY_CREDENTIALS_KEY: `${kidOf(key)}:${key.toString("base64")}` };
    const store = newStore(dir, { env });
    store.set("deepseek", SECRET, "ada");
    expect(() => statSync(join(dir, "provider-credentials.key"))).toThrow();

    const other = new ProviderCredentialStore({
      filePath: join(dir, "provider-credentials.json"),
      env: {},
    });
    expect(other.resolveSecret("deepseek")).toBeUndefined();
    expect(newStore(dir, { env }).resolveSecret("deepseek")).toBe(SECRET);
  });

  test("a malformed DEEPFACTORY_CREDENTIALS_KEY fails fast with the exact message and no key material", () => {
    const dir = tempDir();
    const bad = "short-key-material";
    let message = "";
    try {
      newStore(dir, { env: { DEEPFACTORY_CREDENTIALS_KEY: `k1:${Buffer.from(bad).toString("base64")}` } });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("DEEPFACTORY_CREDENTIALS_KEY must be comma-separated <kid>:<base64 of 32 bytes>.");
    expect(message).not.toContain(Buffer.from(bad).toString("base64"));

    expect(() => newStore(dir, { env: { DEEPFACTORY_CREDENTIALS_KEY: "nonsense" } })).toThrow(
      "DEEPFACTORY_CREDENTIALS_KEY must be comma-separated <kid>:<base64 of 32 bytes>.",
    );
  });

  test("rotate() re-encrypts records under an old key and the old key can then be dropped", () => {
    const dir = tempDir();
    const store = newStore(dir);
    store.set("deepseek", SECRET, "ada");
    const keyFile = join(dir, "provider-credentials.key");
    const original = JSON.parse(readFileSync(keyFile, "utf8"));

    const nextKey = randomBytes(32);
    const nextKid = kidOf(nextKey);
    writeFileSync(
      keyFile,
      JSON.stringify({
        active: nextKid,
        keys: { ...original.keys, [nextKid]: nextKey.toString("base64") },
      }),
    );

    const rotating = newStore(dir);
    expect(rotating.activeKid()).toBe(nextKid);
    const result = rotating.rotate();
    expect(result).toEqual({ rotated: 1, activeKid: nextKid });
    expect(rotating.rotate()).toEqual({ rotated: 0, activeKid: nextKid });

    // Drop the old key; the record still decrypts under the new one.
    writeFileSync(keyFile, JSON.stringify({ active: nextKid, keys: { [nextKid]: nextKey.toString("base64") } }));
    expect(newStore(dir).resolveSecret("deepseek")).toBe(SECRET);
  });

  test("a record the active key cannot decrypt is left alone by rotate() and not counted", () => {
    const dir = tempDir();
    const key = randomBytes(32);
    const env = { DEEPFACTORY_CREDENTIALS_KEY: `${kidOf(key)}:${key.toString("base64")}` };
    newStore(dir, { env }).set("deepseek", SECRET, "ada");

    const nextKey = randomBytes(32);
    const nextKid = kidOf(nextKey);
    const rotated = newStore(dir, {
      env: { DEEPFACTORY_CREDENTIALS_KEY: `${nextKid}:${nextKey.toString("base64")},${env.DEEPFACTORY_CREDENTIALS_KEY}` },
    });
    expect(rotated.rotate()).toEqual({ rotated: 1, activeKid: nextKid });

    const onlyNew = newStore(dir, { env: { DEEPFACTORY_CREDENTIALS_KEY: `${nextKid}:${nextKey.toString("base64")}` } });
    expect(onlyNew.resolveSecret("deepseek")).toBe(SECRET);
  });
});

describe("ProviderCredentialStore: validation and preferences", () => {
  test("rejects bad values with the documented messages, never echoing the value", () => {
    const dir = tempDir();
    const store = newStore(dir);
    const cases: Array<[string, string, string]> = [
      ["deepseek", "", "The API key can't be empty."],
      ["deepseek", "   ", "The API key can't be empty."],
      ["deepseek", "t1ny!", "The API key is too short."],
      ["deepseek", "x".repeat(4097), "The API key is too long."],
      ["deepseek", "dsk-bad\nvalue-here", "The API key contains characters that aren't allowed."],
      ["nope", "dsk-0123456789abcd", "Unknown provider 'nope'."],
    ];
    for (const [provider, value, message] of cases) {
      let thrown: unknown;
      try {
        store.set(provider as "deepseek", value, "ada");
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ProviderCredentialError);
      expect((thrown as Error).message).toBe(message);
      if (value.trim().length >= 5) expect((thrown as Error).message).not.toContain(value.trim());
    }
    // Nothing was written for the rejected calls.
    expect(store.list()).toEqual([]);
  });

  test("setDefaultModel, setDefaults and remove keep defaults and isDefault in step", () => {
    const dir = tempDir();
    const store = newStore(dir);
    store.set("deepseek", SECRET, "ada");
    store.setDefaultModel("deepseek", "deepseek-flash");
    expect(store.defaultModelOf("deepseek")).toBe("deepseek-flash");

    store.setDefaults({ harness: "pi", provider: "deepseek", model: "deepseek-flash" });
    expect(store.defaults()).toEqual({ harness: "pi", provider: "deepseek", model: "deepseek-flash" });
    expect(store.get("deepseek")!.isDefault).toBe(true);

    // Changing the default model updates the global default's model too.
    store.setDefaultModel("deepseek", "deepseek-v4-pro");
    expect(store.defaults()!.model).toBe("deepseek-v4-pro");

    // Removing the default provider clears the default.
    store.remove("deepseek");
    expect(store.defaults()).toBeNull();
  });

  test("sourceOf reads process.env first, then the profile's .env.secrets, with parseDotenvFile parity", () => {
    const dir = tempDir();
    const dotenvPath = join(dir, ".env.secrets");
    const content = [
      "# comment line",
      "",
      "DEEPSEEK_API_KEY=ds-from-dotenv-123456",
      'OPENAI_API_KEY="sk-openai-quoted-123456"',
      "GEMINI_API_KEY='gemini-single-quoted-123'",
    ].join("\n");
    writeFileSync(dotenvPath, content);
    const parsed = parseDotenvFile(content);

    const store = newStore(dir, { env: {}, dotenvPath });
    expect(store.sourceOf("deepseek")).toBe("env");
    expect(store.envSecret("deepseek")).toBe(parsed.DEEPSEEK_API_KEY);
    expect(store.envSecret("openai")).toBe(parsed.OPENAI_API_KEY);
    expect(store.envSecret("google")).toBe(parsed.GEMINI_API_KEY);
    expect(store.hasModelProviderCredential()).toBe(true);

    // process.env wins over the dotenv file for the same name.
    const override = new ProviderCredentialStore({
      filePath: join(dir, "provider-credentials.json"),
      env: { DEEPSEEK_API_KEY: "ds-from-process-env-999999" },
      dotenvPath,
    });
    expect(override.envSecret("deepseek")).toBe("ds-from-process-env-999999");

    // A stored key wins over both.
    store.set("deepseek", SECRET, "ada");
    expect(store.sourceOf("deepseek")).toBe("stored");
    expect(store.providerEnv()).toEqual({ DEEPSEEK_API_KEY: SECRET });
  });

  test("a corrupt file is set aside on the next write and reads degrade to empty", () => {
    const dir = tempDir();
    const file = join(dir, "provider-credentials.json");
    writeFileSync(file, "{ not json");
    const store = newStore(dir);
    expect(store.list()).toEqual([]);
    expect(store.fileWarning).toBe("provider-credentials.json could not be read and was set aside.");

    store.set("deepseek", SECRET, "ada");
    expect(store.resolveSecret("deepseek")).toBe(SECRET);
    expect(store.fileWarning).toBeUndefined();
  });

  test("onboarding state is stored in the same file and round-trips", () => {
    const dir = tempDir();
    let clock = new Date("2026-12-26T22:10:00.000Z");
    const store = newStore(dir, { now: () => clock });
    expect(store.onboarding()).toEqual({ status: "pending", step: null, updatedAt: null, updatedBy: null });
    store.setOnboarding({ status: "in_progress", step: "add-key" }, "ada");
    clock = new Date("2026-12-26T22:11:00.000Z");
    store.setOnboarding({ status: "done", step: "done" }, "ada");

    const fresh = newStore(dir);
    expect(fresh.onboarding()).toEqual({
      status: "done",
      step: "done",
      updatedAt: "2026-12-26T22:11:00.000Z",
      updatedBy: "ada",
    });
  });
});
