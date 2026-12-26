import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import { DockerSandboxProvider, LocalSandboxProvider } from "../src/index.ts";

/** Set it to an image that has `sh` to run the same checks against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;
const HOST_SECRET = "only the host has this";

let tempDir: string;
/** A folder on the host, outside every sandbox, that the agent tries to reach. */
let hostDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "deepfactory-links-"));
  hostDir = join(tempDir, "host");
  mkdirSync(join(hostDir, "a/b"), { recursive: true });
  writeFileSync(join(hostDir, "secret.txt"), HOST_SECRET);
  writeFileSync(join(hostDir, "a/b/secret.txt"), HOST_SECRET);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function hostFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(hostDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(hostDir.length + 1)] = readFileSync(path, "utf8");
  }
  return files;
}

function asText(files: Record<string, Uint8Array>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, bytes]) => [path, new TextDecoder().decode(bytes)]),
  );
}

type SandboxTest = (
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  sh: (script: string) => Promise<void>,
) => Promise<void>;

async function inSandbox(sandbox: SandboxProvider, fn: SandboxTest): Promise<void> {
  const runner: ResolvedRunner = {
    name: "links",
    os: "linux",
    arch: "x86_64",
    linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
    instanceShape: { vcpus: 1, memoryGb: 1 },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: "links",
  };
  const target = await sandbox.resolveRunner(runner);
  const handle = await sandbox.allocate({ runId: "links", target, env: {} });
  try {
    await fn(sandbox, handle, async (script) => {
      let output = "";
      for await (const chunk of sandbox.execStream(handle, {
        cmd: ["sh", "-ec", script],
        cwd: handle.workspaceDir,
        env: { HOST: hostDir },
      })) {
        if (chunk.stream !== "exit") output += chunk.data;
        else if (chunk.code !== 0) throw new Error(`exit ${chunk.code}: ${output}`);
      }
    });
  } finally {
    await sandbox.release(handle);
  }
}

const createLocal = () => new LocalSandboxProvider({ baseTempDir: join(tempDir, "sandboxes") });

const READS: Array<{ name: string; script: string; path: string }> = [
  { name: "the file is a link", script: 'ln -s "$HOST/secret.txt" file', path: "file" },
  {
    name: "the file is a link to a link",
    script: 'ln -s "$HOST/secret.txt" first; ln -s first second',
    path: "second",
  },
  { name: "its folder is a link", script: 'ln -s "$HOST" dir', path: "dir/secret.txt" },
  {
    name: "a folder further up is a link",
    script: 'mkdir -p x/y; ln -s "$HOST" x/y/dir',
    path: "x/y/dir/a/b/secret.txt",
  },
  { name: "the folder asked for is a link", script: 'ln -s "$HOST" dir', path: "dir" },
  {
    name: "links are deep inside the folder asked for",
    script: 'mkdir -p dir/x/y; ln -s "$HOST/secret.txt" dir/x/y/file; ln -s "$HOST" dir/x/y/folder',
    path: "dir",
  },
  { name: "a relative link climbs out", script: `ln -s "$(printf '../%.0s' $(seq 20))$HOST" dir`, path: "dir/secret.txt" },
];

const sandboxes: Array<[string, () => SandboxProvider]> = [["local", createLocal]];
if (DOCKER_IMAGE) sandboxes.push(["Docker", () => new DockerSandboxProvider()]);

for (const [name, create] of sandboxes) {
  describe(`links in a ${name} sandbox`, () => {
    for (const { name, script, path } of READS) {
      test(`getFiles reads nothing from the host when ${name}`, () =>
        inSandbox(create(), async (sandbox, handle, sh) => {
          await sh(script);
          expect(await sandbox.getFiles(handle, [path])).toEqual({});
        }), 30_000);
    }

    test("putFiles replaces a link instead of writing through it", () =>
      inSandbox(create(), async (sandbox, handle, sh) => {
        const before = hostFiles();
        await sh('ln -s "$HOST/secret.txt" file; ln -s "$HOST/new.txt" dangling');
        await sandbox.putFiles(handle, { file: "mine", dangling: "mine" });
        expect(asText(await sandbox.getFiles(handle, ["file", "dangling"]))).toEqual({
          file: "mine",
          dangling: "mine",
        });
        expect(hostFiles()).toEqual(before);
      }), 30_000);

    test("putFiles writes nothing to the host when a parent folder is a link", () =>
      inSandbox(create(), async (sandbox, handle, sh) => {
        const before = hostFiles();
        await sh('mkdir -p x; ln -s "$HOST" dir; ln -s "$HOST" x/dir');
        for (const path of ["dir/secret.txt", "dir/new.txt", "x/dir/a/b/secret.txt", "x/dir/n/e/w"]) {
          await sandbox.putFiles(handle, { [path]: "mine" }).catch(() => {});
        }
        expect(hostFiles()).toEqual(before);
      }), 30_000);

    test("folders come back whole, without what isn't a regular file", () =>
      inSandbox(create(), async (sandbox, handle, sh) => {
        const binary = new Uint8Array(70_000).map((_, i) => i % 251);
        const longName = `${"long-folder-name/".repeat(12)}${"x".repeat(120)}.jsonl`;
        await sandbox.putFiles(handle, {
          "/root/.agent/sessions/2026/12/one.jsonl": "one",
          [`/root/.agent/sessions/${longName}`]: "long",
          "/root/.agent/sessions/héllo wörld.json": "accents",
          "/root/.agent/sessions/state.bin": binary,
          "/root/.agent/auth.json": "outside the folder",
          "work/empty": "",
        });
        await sh('ln -s "$HOST" work/link; mkfifo work/pipe; mkdir work/nothing');

        const { "/root/.agent/sessions/state.bin": state, ...rest } = await sandbox.getFiles(handle, [
          "/root/.agent/sessions",
          "work",
          "missing",
        ]);
        expect(state).toEqual(binary);
        expect(asText(rest)).toEqual({
          "/root/.agent/sessions/2026/12/one.jsonl": "one",
          [`/root/.agent/sessions/${longName}`]: "long",
          "/root/.agent/sessions/héllo wörld.json": "accents",
          "work/empty": "",
        });
      }), 30_000);
  });
}

describe("paths that leave a local sandbox", () => {
  test("a workspace swapped for a link is neither read nor written", () =>
    inSandbox(createLocal(), async (sandbox, handle, sh) => {
      const before = hostFiles();
      await sh('mv "$PWD" "$PWD-moved"; ln -s "$HOST" "$PWD"');
      expect(await sandbox.getFiles(handle, ["secret.txt"])).toEqual({});
      await expect(sandbox.putFiles(handle, { "secret.txt": "mine" })).rejects.toThrow("is a link");
      expect(hostFiles()).toEqual(before);
    }));

  test("'..' and a folder whose name starts like the workspace's are out of reach", () =>
    inSandbox(createLocal(), async (sandbox, handle, sh) => {
      const neighbour = `${handle.workspaceDir}-neighbour`;
      mkdirSync(neighbour);
      writeFileSync(join(neighbour, "secret.txt"), HOST_SECRET);
      const escapes = [
        relative(handle.workspaceDir, join(hostDir, "secret.txt")),
        `${handle.workspaceDir}/${relative(handle.workspaceDir, join(hostDir, "secret.txt"))}`,
        `${neighbour}/secret.txt`,
      ];
      expect(await sandbox.getFiles(handle, escapes)).toEqual({});

      const before = hostFiles();
      for (const path of escapes) await sandbox.putFiles(handle, { [path]: "mine" }).catch(() => {});
      await expect(sandbox.putFiles(handle, { [escapes[0]!]: "mine" })).rejects.toThrow("outside");
      expect(hostFiles()).toEqual(before);
      expect(readFileSync(join(neighbour, "secret.txt"), "utf8")).toBe(HOST_SECRET);
    }));
});
