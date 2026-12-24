import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import type {
  CodeForgeAdapter,
  FactorySource,
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  NormalizedEvent,
} from "@specfoundry/protocol";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  MULTI_AGENT_MCP_SERVER_NAME,
  RunWorkerPool,
  startControlPlaneServer,
} from "../src/index.ts";

const SECRET = "npm-secret-value-1234";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function runGit(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/**
 * An agent whose prompt is the JavaScript it runs in its workspace. `call` uses a tool of the
 * server the way a real agent CLI does, over HTTP with the token staged for this run.
 */
const AGENT = `
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const bridge = JSON.parse(fs.readFileSync(process.env.BRIDGE, "utf8"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const read = (path) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : null);
  const say = (value) => console.log(JSON.stringify({ kind: "assistant_text", text: JSON.stringify(value) }));
  const call = async (name, args = {}) => {
    const res = await fetch(bridge.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...bridge.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await res.json();
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  const spawn = async (work, args = {}) => {
    const res = await call("spawn_child_run", { prompt: "(" + work + ")()", ...args });
    return res.error ? res : { id: res.run.id, ...res };
  };
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction("fs", "git", "read", "say", "call", "spawn", process.env.PROMPT)(fs, git, read, say, call, spawn);
`;

class ScriptedHarness implements HarnessAdapter {
  readonly callsNoModel = true;
  readonly type = "scripted";
  readonly sessionStatePaths: string[] = [];

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    return {
      "/run/factory/scripted/bridge.json": JSON.stringify(
        ctx.mcpServers[MULTI_AGENT_MCP_SERVER_NAME],
      ),
    };
  }
  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    return {
      cmd: [process.execPath, "-e", AGENT],
      env: { PROMPT: req.prompt, BRIDGE: `${req.rootDir}/run/factory/scripted/bridge.json` },
    };
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    return line.startsWith("{") ? (JSON.parse(line) as NormalizedEvent) : null;
  }
}

/** Turns a function into a prompt. It runs in the agent, so it can't use anything from this file. */
type Work = (...args: any[]) => unknown;
const asPrompt = (work: Work) => `return (${work})()`;

declare const fs: typeof import("node:fs");
declare const git: (...args: string[]) => string;
declare const read: (path: string) => string | null;
declare const say: (value: unknown) => void;
declare const call: (name: string, args?: Record<string, unknown>) => Promise<any>;
declare const spawn: (work: Work, args?: Record<string, unknown>) => Promise<any>;

function setUp(opts: { concurrency?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-handoff-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  mkdirSync(remote);
  mkdirSync(seed);
  runGit(remote, "init", "--bare", "--initial-branch=main");
  runGit(seed, "init", "--initial-branch=main");
  runGit(seed, "config", "user.name", "Fixture");
  runGit(seed, "config", "user.email", "fixture@example.com");
  writeFileSync(join(seed, "README.md"), "one\ntwo\nthree\n");
  writeFileSync(join(seed, ".gitignore"), ".env\n");
  runGit(seed, "add", ".");
  runGit(seed, "commit", "-m", "Initial commit");
  runGit(seed, "push", remote, "main");

  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("The sample factory doesn't compile");
  for (const worker of Object.values(compiled.factory.workers)) {
    worker.secrets = ["NPM_READ_TOKEN"];
    worker.networkPolicy = null;
  }

  const pullRequests: string[] = [];
  const codeForge = {
    type: "fake",
    resolveGitAuthHeaders: async () => ({}),
    createOrUpdatePullRequest: async ({ headBranch }: { headBranch: string }) => {
      pullRequests.push(headBranch);
      return { number: 1, url: "https://example.com/pull/1", created: true };
    },
  } as unknown as CodeForgeAdapter;

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const shared = {
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } }),
    harnesses: { scripted: new ScriptedHarness() },
  };
  const engine = new CloudAgentRunEngine({
    ...shared,
    factory: compiled.factory,
    forceHarnessType: "scripted",
    codeForges: { github: codeForge },
    concurrency: opts.concurrency ?? 4,
  });
  const server = startControlPlaneServer({
    factory: compiled.factory,
    stateStore,
    orchestrator: new BlueprintOrchestrator({ ...shared, runEngine: engine }),
    runEngine: engine,
    workerPool: new RunWorkerPool({
      engine,
      stateStore,
      pollIntervalMs: 20,
    }),
    enableCron: false,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => server.stop(true));

  const settle = async (runId: string) => {
    while (true) {
      const run = (await stateStore.getRun(runId))!;
      if (["succeeded", "failed", "cancelled"].includes(run.status)) {
        const events = await stateStore.listEvents({ runId });
        const said = events.flatMap(({ event }) =>
          event.kind === "assistant_text" ? [JSON.parse(event.text)] : [],
        );
        return { run, said };
      }
      await Bun.sleep(20);
    }
  };

  return {
    engine,
    stateStore,
    pullRequests,
    settle,
    branches: () => runGit(remote, "branch", "--format=%(refname:short)").split("\n").sort(),
    fileOn: (branch: string, path: string) => runGit(remote, "show", `${branch}:${path}`),
    async start(work: Work, repo: { autoCreatePr?: boolean } = {}, factorySource?: FactorySource) {
      const { run } = await engine.enqueueRun({
        factorySource,
        prompt: asPrompt(work),
        worker: "foreman",
        repo: {
          cloneUrl: remote,
          owner: "acme",
          name: "app",
          baseBranch: "main",
          autoCreatePr: false,
          ...repo,
        },
      });
      return run.id;
    },
    async run(work: Work, repo?: { autoCreatePr?: boolean }, factorySource?: FactorySource) {
      return settle(await this.start(work, repo, factorySource));
    },
  };
}

describe("a foreman and its child runs", () => {
  // One slot is the setting where a waiting parent used to keep its children from ever starting.
  for (const concurrency of [1, 4]) {
    test(`end in one pull request with both children's work (${concurrency} worker slots)`, async () => {
      const factory = setUp({ concurrency });
      const { run, said } = await factory.run(
        async () => {
          fs.mkdirSync("docs");
          fs.writeFileSync("docs/spec.md", "the blueprint\n");
          fs.writeFileSync("README.md", "ONE\ntwo\nthree\n");

          const first = await spawn(() => {
            say({ spec: read("docs/spec.md"), readme: read("README.md") });
            fs.writeFileSync("first.ts", "export const first = 1;\n");
            fs.writeFileSync("docs/spec.md", "the blueprint\ndone: first\n");
          });
          const second = await spawn(() => {
            fs.writeFileSync("second.ts", `// ${read("docs/spec.md")}`);
            fs.writeFileSync("README.md", "ONE\ntwo\nTHREE\n");
          });
          const { completed } = await call("wait_for_children", { timeoutSec: 30 });
          say({
            completed,
            children: [first.id, second.id],
            before: read("first.ts"),
            review: await call("get_child_changes", { runId: first.id }),
            applied: [
              await call("apply_child_changes", { runId: first.id }),
              await call("apply_child_changes", { runId: second.id }),
            ],
          });
        },
        { autoCreatePr: true },
      );

      expect(run).toMatchObject({ status: "succeeded" });
      const [report] = said;
      expect(report).toMatchObject({
        completed: true,
        before: null,
        applied: [{ applied: true }, { applied: true }],
      });
      expect(report.review.files.map((f: { path: string }) => f.path)).toEqual([
        "docs/spec.md",
        "first.ts",
      ]);
      expect(report.review.diff).toContain("+done: first");
      expect(report.review.diff).not.toContain("+the blueprint");
      expect((await factory.settle(report.children[0])).said).toEqual([
        { spec: "the blueprint\n", readme: "ONE\ntwo\nthree\n" },
      ]);

      expect(factory.pullRequests).toHaveLength(1);
      const [branch] = factory.pullRequests;
      expect(factory.branches()).toEqual([branch!, "main"].sort());
      expect(factory.fileOn(branch!, "README.md")).toBe("ONE\ntwo\nTHREE");
      expect(factory.fileOn(branch!, "docs/spec.md")).toBe("the blueprint\ndone: first");
      expect(factory.fileOn(branch!, "first.ts")).toBe("export const first = 1;");
      expect(factory.fileOn(branch!, "second.ts")).toBe("// the blueprint");
    }, 60_000);
  }

  test("get the only place before another foreman that waits for its turn", async () => {
    const factory = setUp({ concurrency: 1 });
    const work = async () => {
      const child = await spawn(() => say("child"));
      const { completed } = await call("wait_for_children", { timeoutSec: 30 });
      say({ child: child.id, completed });
    };
    const ids = [await factory.start(work), await factory.start(work)];
    const [first, second] = await Promise.all(ids.map((id) => factory.settle(id)));
    expect([first!.said[0].completed, second!.said[0].completed]).toEqual([true, true]);
    // The second foreman's sandbox only starts once the first one is done.
    const events = await factory.stateStore.listEvents({ runId: ids[1]! });
    const started = events.find(({ event }) => event.kind === "run_status" && event.status === "running");
    expect(started!.ts >= first!.run.finishedAt!).toBe(true);
  }, 60_000);

  for (const concurrency of [1, 2]) {
    test(`of a repo's factory wait for each other in its one place of ${concurrency}, and stop at one level`, async () => {
      const factory = setUp({ concurrency });
      const { said } = await factory.run(
        async () => {
          const child = await spawn(
            async () => {
              fs.writeFileSync("child.ts", "done");
              say(await spawn(() => {}));
            },
            { wait: true },
          );
          say({ id: child.id, status: child.run.status, applied: await call("apply_child_changes", { runId: child.id }) });
        },
        {},
        { codeForge: "github", owner: "acme", name: "app", branch: "main", commit: "abc" },
      );
      expect(said[0]).toMatchObject({ status: "succeeded", applied: { applied: true } });
      const child = await factory.settle(said[0].id);
      expect(child.run.factorySource?.owner).toBe("acme");
      expect(child.said).toEqual([
        { error: "A child run can't start child runs of its own when its factory comes from a repo." },
      ]);
    }, 60_000);
  }

  test("can hand over every kind of change", async () => {
    const { said } = await setUp().run(async () => {
      fs.writeFileSync("blob.bin", Buffer.from([0, 1, 2, 255]));
      fs.writeFileSync("na\u00efve \"name\".txt", "parent\n");
      const child = await spawn(
        () => {
          say([...fs.readFileSync("blob.bin")]);
          fs.writeFileSync("blob.bin", Buffer.from([255, 0, 7]));
          fs.appendFileSync("na\u00efve \"name\".txt", "child\n");
          fs.rmSync("README.md");
        },
        { wait: true },
      );
      say({
        review: await call("get_child_changes", { runId: child.id }),
        applied: await call("apply_child_changes", { runId: child.id }),
        blob: [...fs.readFileSync("blob.bin")],
        named: read("na\u00efve \"name\".txt"),
        readme: read("README.md"),
      });
    });
    expect(said[0]).toMatchObject({ applied: { applied: true }, blob: [255, 0, 7], readme: null });
    expect(said[0].named).toBe("parent\nchild\n");
    expect(said[0].review.files).toMatchObject([
      { path: "README.md", change: "deleted", deletions: 3 },
      { path: "blob.bin", change: "modified", binary: true },
      { path: 'na\u00efve "name".txt', change: "modified", insertions: 1 },
    ]);
  }, 60_000);

  test("sees commits that were never pushed, and leaves the parent's staged files staged", async () => {
    const { said } = await setUp().run(async () => {
      fs.writeFileSync("committed.txt", "committed\n");
      git("add", ".");
      git("-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-qm", "local");
      fs.writeFileSync("staged.txt", "staged\n");
      git("add", ".");
      const child = await spawn(
        () => {
          fs.writeFileSync("saw.txt", `${read("committed.txt")}${read("staged.txt")}`);
        },
        { wait: true },
      );
      await call("apply_child_changes", { runId: child.id });
      say({ status: git("status", "--porcelain"), saw: read("saw.txt") });
    });
    expect(said[0].saw).toBe("committed\nstaged\n");
    expect(said[0].status).toContain("A  staged.txt");
    expect(said[0].status).toContain("?? saw.txt");
  }, 60_000);
});

test("an edit in the same second as the checkout, with the same size, isn't missed", async () => {
  const { said } = await setUp().run(async () => {
    git("config", "core.trustctime", "false");
    const { atime, mtime } = fs.statSync("README.md");
    fs.writeFileSync("README.md", "ONE\ntwo\nthree\n");
    for (const path of ["README.md", ".git/index"]) fs.utimesSync(path, atime, mtime);
    await new Promise((r) => setTimeout(r, 1100));

    const child = await spawn(() => fs.writeFileSync("saw.txt", read("README.md")!), { wait: true });
    await call("apply_child_changes", { runId: child.id });
    say(read("saw.txt"));
  });
  expect(said).toEqual(["ONE\ntwo\nthree\n"]);
}, 60_000);

describe("what isn't handed over", () => {
  test("ignored files and files with one of the run's secrets, in either direction", async () => {
    const { run, said } = await setUp().run(async () => {
      const secret = ["npm-secret", "value-1234"].join("-");
      fs.writeFileSync(".env", "IGNORED=1\n");
      fs.writeFileSync("notes.txt", `token ${secret}\n`);
      fs.writeFileSync("blob.bin", Buffer.from(`\0\0${secret}\0`));
      fs.writeFileSync("plain.txt", "fine\n");
      const child = await spawn(
        () => {
          const secret = ["npm-secret", "value-1234"].join("-");
          const files = fs.readdirSync(".").filter((f) => f !== ".git").sort();
          fs.writeFileSync("files.json", JSON.stringify(files));
          fs.writeFileSync("leak.txt", secret);
        },
        { wait: true },
      );
      const applied = await call("apply_child_changes", { runId: child.id });
      const review = await call("get_child_changes", { runId: child.id });
      say({ start: child.start, applied, diff: review.diff, files: read("files.json"), leak: read("leak.txt") });
    });
    expect(run.status).toBe("succeeded");
    expect(said[0].start.leftOut.sort()).toEqual(["blob.bin", "notes.txt"]);
    expect(JSON.parse(said[0].files)).toEqual([".gitignore", "README.md", "plain.txt"]);
    expect(said[0]).toMatchObject({ applied: { applied: true, leftOut: ["leak.txt"] }, leak: null });
    expect(said[0].diff).not.toContain("leak.txt");
  }, 60_000);

  test("more than 25 MiB of changes", async () => {
    const { said } = await setUp().run(async () => {
      const crypto = process.getBuiltinModule("node:crypto");
      const line = () => `${crypto.randomBytes(48).toString("hex")}\n`;
      const big = (mib: number) => Array.from({ length: (mib * 1024 * 1024) / 97 }, line).join("");
      fs.writeFileSync("README.md", big(26));
      const refused = await spawn(() => {});
      fs.writeFileSync("README.md", "small\n");
      fs.writeFileSync("huge.txt", big(26));
      const child = await spawn(() => say(fs.existsSync("huge.txt")), { wait: true });
      say({ error: refused.error, start: child.start, id: child.id });
    });
    expect(said[0].error).toContain("25 MiB limit");
    expect(said[0].error).toContain("README.md");
    expect(said[0].start.leftOut).toEqual(["huge.txt"]);
  }, 60_000);

  test("anything from a run that isn't the caller's own child", async () => {
    const factory = setUp();
    const other = await factory.run(() => {
      fs.writeFileSync("private.txt", "private\n");
    });
    const { run: caller } = await factory.run(async () => {
      const child = await spawn(
        async () => {
          fs.writeFileSync("child.txt", "child\n");
          await spawn(() => fs.writeFileSync("grandchild.txt", "grandchild\n"), { wait: true });
        },
        { wait: true },
      );
      say(child.id);
    });
    const [child] = await factory.engine.listChildRuns(caller.id);
    const [grandchild] = await factory.engine.listChildRuns(child!.id);
    expect(grandchild!.status).toBe("succeeded");

    const refused = [
      [caller.id, other.run.id],
      [caller.id, grandchild!.id],
      [caller.id, caller.id],
      [child!.id, caller.id],
    ] as const;
    for (const [from, target] of refused) {
      expect(factory.engine.getChildChanges(from, target)).rejects.toThrow("isn't a child of");
      expect(factory.engine.applyChildChanges(from, target)).rejects.toThrow("isn't a child of");
    }
    expect((await factory.engine.getChildChanges(child!.id, grandchild!.id)).files).toHaveLength(1);
  }, 60_000);
});

describe("when a child's changes can't simply be applied", () => {
  test("a conflict changes nothing until the parent accepts conflict markers", async () => {
    const { said } = await setUp().run(async () => {
      const work = [
        () => {
          fs.writeFileSync("README.md", "one\nfrom the first\nthree\n");
        },
        () => {
          fs.writeFileSync("README.md", "one\nfrom the second\nthree\n");
          fs.writeFileSync("extra.txt", "extra\n");
        },
      ];
      const [first, second] = [await spawn(work[0]!), await spawn(work[1]!)];
      await call("wait_for_children", { timeoutSec: 30 });
      await call("apply_child_changes", { runId: first.id });
      const refused = await call("apply_child_changes", { runId: second.id });
      const untouched = [read("README.md"), read("extra.txt")];
      const forced = await call("apply_child_changes", { runId: second.id, allowConflicts: true });
      say({ refused, untouched, forced, readme: read("README.md"), extra: read("extra.txt") });
    });
    const [report] = said;
    expect(report.refused).toMatchObject({ applied: false, conflicts: ["README.md"] });
    expect(report.untouched).toEqual(["one\nfrom the first\nthree\n", null]);
    expect(report.forced).toMatchObject({ applied: true, conflicts: ["README.md"] });
    expect(report.readme).toContain("<<<<<<<");
    expect(report.readme).toContain("from the first");
    expect(report.readme).toContain("from the second");
    expect(report.extra).toBe("extra\n");
  }, 60_000);

  test("a failed child's work is kept, and applied only on request", async () => {
    const { said } = await setUp().run(async () => {
      const child = await spawn(
        () => {
          fs.writeFileSync("half.txt", "half\n");
          process.exit(3);
        },
        { wait: true },
      );
      say({
        status: child.run.status,
        review: await call("get_child_changes", { runId: child.id }),
        refused: await call("apply_child_changes", { runId: child.id }),
        before: read("half.txt"),
        applied: await call("apply_child_changes", { runId: child.id, allowUnfinished: true }),
        after: read("half.txt"),
      });
    });
    expect(said[0]).toMatchObject({
      status: "failed",
      review: { status: "failed", files: [{ path: "half.txt" }] },
      before: null,
      applied: { applied: true },
      after: "half\n",
    });
    expect(said[0].refused.error).toContain("allowUnfinished");
  }, 60_000);

  test("a cancelled child's work is kept too, and a running child has nothing to apply yet", async () => {
    const factory = setUp();
    const parentId = await factory.start(async () => {
      const child = await spawn(async () => {
        fs.writeFileSync("half.txt", "half\n");
        say("ready");
        await new Promise((r) => setTimeout(r, 60_000));
      });
      const early = await call("apply_child_changes", { runId: child.id });
      await call("wait_for_children", { timeoutSec: 30 });
      const applied = await call("apply_child_changes", { runId: child.id, allowUnfinished: true });
      say({ early, applied, half: read("half.txt") });
    });
    let childId: string | undefined;
    while (!childId) {
      await Bun.sleep(20);
      const [child] = await factory.engine.listChildRuns(parentId);
      const events = child ? await factory.stateStore.listEvents({ runId: child.id }) : [];
      if (events.some((e) => e.event.kind === "assistant_text")) childId = child!.id;
    }
    await factory.engine.cancelRun(childId);

    const { said } = await factory.settle(parentId);
    expect(said[0].early.error).toContain("hasn't finished");
    expect(said[0]).toMatchObject({ applied: { applied: true }, half: "half\n" });
  }, 60_000);
});

describe("later messages", () => {
  test("a child that gets a reply keeps the parent's files, and reports only its own changes", async () => {
    const factory = setUp();
    const { run: parent } = await factory.run(async () => {
      fs.writeFileSync("spec.md", "spec\n");
      await spawn(() => fs.writeFileSync("a.txt", "a\n"), { wait: true });
    });
    const [child] = await factory.engine.listChildRuns(parent.id);
    await factory.engine.submitFollowUp(child!.id, {
      content: asPrompt(() => fs.writeFileSync("b.txt", `${read("spec.md")}${read("a.txt")}`)),
    });
    expect((await factory.settle(child!.id)).run.status).toBe("succeeded");

    const changes = await factory.engine.getChildChanges(parent.id, child!.id);
    expect(changes.files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    expect(changes.diff).toContain("+spec\n+a\n");

    await factory.engine.submitFollowUp(parent.id, {
      content: asPrompt(async () => {
        const { children } = await call("list_child_runs");
        const applied = await call("apply_child_changes", { runId: children[0].id });
        say({ applied, b: read("b.txt"), spec: read("spec.md") });
      }),
    });
    expect((await factory.settle(parent.id)).said).toMatchObject([
      { applied: { applied: true }, b: "spec\na\n", spec: "spec\n" },
    ]);
  }, 60_000);

  test("a grandchild starts from its parent's files, whether that run is live or finished", async () => {
    const factory = setUp();
    const { run: parent } = await factory.run(async () => {
      fs.writeFileSync("spec.md", "spec\n");
      await spawn(
        async () => {
          fs.writeFileSync("child.md", "child\n");
          await spawn(() => fs.writeFileSync("live.txt", `${read("spec.md")}${read("child.md")}`), {
            wait: true,
          });
        },
        { wait: true },
      );
    });
    const [child] = await factory.engine.listChildRuns(parent.id);
    const [live] = await factory.engine.listChildRuns(child!.id);
    const late = await factory.engine.spawnChildRun(child!.id, {
      prompt: asPrompt(() => fs.writeFileSync("late.txt", `${read("spec.md")}${read("child.md")}`)),
    });
    expect(late.start).toBeUndefined();
    expect((await factory.settle(late.run.id)).run.status).toBe("succeeded");

    for (const [runId, path] of [
      [live!.id, "live.txt"],
      [late.run.id, "late.txt"],
    ] as const) {
      const changes = await factory.engine.getChildChanges(child!.id, runId);
      expect(changes.files.map((f) => f.path)).toEqual([path]);
      expect(changes.diff).toContain("+spec\n+child\n");
    }
  }, 60_000);

  test("a long diff comes in pages, and one file can be read on its own", async () => {
    const factory = setUp();
    const { run: parent } = await factory.run(async () => {
      await spawn(
        () => {
          fs.writeFileSync("a.txt", "a\n");
          fs.writeFileSync("long.txt", "0123456789\n".repeat(6000));
        },
        { wait: true },
      );
    });
    const [child] = await factory.engine.listChildRuns(parent.id);
    const read = (opts: { path?: string; offset?: number }) =>
      factory.engine.getChildChanges(parent.id, child!.id, opts);

    let diff = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await read({ offset });
      expect(page.diff.length).toBeLessThanOrEqual(30_000);
      diff += page.diff;
      offset = page.nextOffset;
    }
    expect(diff.match(/^\+0123456789$/gm)).toHaveLength(6000);
    expect((await read({ path: "a.txt" })).diff).toEndWith("+a\n");
    expect(read({ path: "missing.txt" })).rejects.toThrow("didn't change");
  }, 60_000);
});
