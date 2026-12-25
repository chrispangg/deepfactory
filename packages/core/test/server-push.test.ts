import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanUp, setUp } from "./child-run-host.ts";

const cleanups: Array<() => unknown> = [cleanUp];
afterEach(async () => {
  for (const cleanup of [...cleanups].reverse()) await cleanup();
  cleanups.length = 1;
});

const foldersOf = (pid: number) => readdirSync(tmpdir()).filter((name) => name.startsWith(`deepfactory-push-${pid}-`));

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(20);
  }
}

/** Starts another process that pushes to a Git server that never answers. */
async function startPush() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-server-push-"));
  let reached = false;
  const forge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch() {
      reached = true;
      return new Promise<Response>(() => {});
    },
  });
  const git = (...args: string[]) => {
    const res = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir });
    if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  };
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "Work");
  git("bundle", "create", "-q", "work.bundle", "HEAD");

  const script = `
    const { pushFromServer } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/server-push.ts"))});
    const auth = { url: "http://127.0.0.1:${forge.port}/acme/app.git", args: [], headers: {}, isForgeHost: true };
    await pushFromServer(auth, await Bun.file("work.bundle").bytes(), "work");
  `;
  const pusher = Bun.spawn([process.execPath, "-e", script], { cwd: dir, stdout: "ignore", stderr: "inherit" });
  cleanups.push(async () => {
    pusher.kill("SIGKILL");
    await pusher.exited;
    await forge.stop(true);
    for (const name of foldersOf(pusher.pid)) rmSync(join(tmpdir(), name), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  await waitFor(() => reached);
  return pusher;
}

test("a server that starts removes the commits of a push that was cut off, but not of one that's still going", async () => {
  const [killed, running] = await Promise.all([startPush(), startPush()]);
  killed.kill("SIGKILL");
  await killed.exited;
  // A server that restarts in its container gets the number it had before.
  const ownFolder = join(tmpdir(), `deepfactory-push-${process.pid}-before`);
  mkdirSync(ownFolder);
  cleanups.push(() => rmSync(ownFolder, { recursive: true, force: true }));
  expect([killed, running].map(({ pid }) => foldersOf(pid).length)).toEqual([1, 1]);

  await setUp({});

  await waitFor(() => foldersOf(killed.pid).length === 0 && foldersOf(process.pid).length === 0);
  const [kept] = foldersOf(running.pid);
  expect(readFileSync(join(tmpdir(), kept!, ".specfoundry-push.bundle")).length).toBeGreaterThan(0);
});
