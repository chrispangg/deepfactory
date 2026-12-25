import { afterEach, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanUp, cleanups, createHost, type Host, type Server } from "./blueprint-host.ts";
import { type RunOptions, runCli, runCliInTerminal, startCli } from "./cli-process.ts";

export const FACTORY = `
schemaVersion: "0.2.0"
name: retry-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`;
export const WITH_APPROVAL = FACTORY.replace(
  "Write it.,",
  "Write it., gates: { signoff: { prompt: Is it good?, outputs: \"'approved' or 'revise'\" } },",
);

/** Without the warning that a custom agent, such as the scripted one, calls its model itself. */
export const withoutWarning = (text: string) => text.replace(/^ {2}! This agent calls its model itself.*\n/gm, "");

/** Gives each test its own home and clone of a repo, where it runs the real command. */
export function useConnectedRepo() {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "specfoundry-work-"));
    mkdirSync(join(root, "home"));
  });
  afterEach(async () => {
    await cleanUp();
    rmSync(root, { recursive: true, force: true });
  });

  const work = {
    get root() {
      return root;
    },
    get repo() {
      return join(root, "shop");
    },
    get options() {
      return { cwd: work.repo, home: join(root, "home") };
    },
    run: (args: string[], options: Partial<RunOptions> = {}) => runCli(args, { ...work.options, ...options }),
    start(args: string[]) {
      const command = startCli(args, work.options);
      // One that watches would outlive a failed test, and wait for a server that's gone.
      cleanups.push(() => command.kill("SIGKILL"));
      return command;
    },
    runInTerminal: (args: string[], answers: Array<[string, string]>) => runCliInTerminal(args, answers, work.options),
    git(...args: string[]): string {
      const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
      const done = Bun.spawnSync(["git", ...identity, ...args], { cwd: work.repo });
      if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
      return done.stdout.toString().trim();
    },
    /** A server, and a clone of the repo that's connected to it. */
    async connect(factory = FACTORY): Promise<{ host: Host; server: Server }> {
      const host = await createHost({ factory, database: "sqlite" });
      const server = await host.serve();
      Bun.spawnSync(["git", "clone", "--quiet", host.remote, work.repo]);
      expect(await work.run(["remote", "add", "local", server.url])).toMatchObject({ code: 0 });
      return { host, server };
    },
    /** Sends work without watching it, and gives its ID. */
    async send(prompt: string): Promise<string> {
      const { stdout } = await work.run(["send", prompt, "--detach", "--json"]);
      return (JSON.parse(stdout) as { id: string }).id;
    },
  };
  return work;
}
