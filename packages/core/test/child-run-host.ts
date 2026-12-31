import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { connectPgStateStore, LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  CodeForgeAdapter,
  FactorySource,
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  NormalizedEvent,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { SQL } from "bun";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  MULTI_AGENT_MCP_SERVER_NAME,
  RunWorkerPool,
  startControlPlaneServer,
} from "../src/index.ts";
import { allowRepoFactories } from "./allow-repo-factories.ts";

const SECRET = "npm-secret-value-1234";
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
export const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);

const cleanups: Array<() => unknown> = [];
/** Pass this to `afterEach`. */
export async function cleanUp(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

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

/** Turns a function into a prompt. It runs in the agent, so it can't use anything around it. */
export type Work = (...args: any[]) => unknown;
export const asPrompt = (work: Work) => `return (${work})()`;

/** What a prompt can use besides what node has. */
declare global {
  const fs: typeof import("node:fs");
  const git: (...args: string[]) => string;
  const read: (path: string) => string | null;
  const say: (value: unknown) => void;
  const call: (name: string, args?: Record<string, unknown>) => Promise<any>;
  const spawn: (work: Work, args?: Record<string, unknown>) => Promise<any>;
}

async function openStore(database: (typeof DATABASES)[number], dir: string): Promise<StateStore> {
  if (database === "sqlite") {
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const name = `child_runs_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${name}`;
  const store = await connectPgStateStore(url.toString());
  cleanups.push(async () => {
    await store.close();
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  });
  return store;
}

/** Answers like a git from before 2.38, which can't merge without a checkout. */
class OldGitSandboxProvider extends LocalSandboxProvider {
  override async *execStream(...args: Parameters<LocalSandboxProvider["execStream"]>) {
    if (args[1].cmd.includes("merge-tree")) yield { stream: "exit" as const, code: 129 };
    else yield* super.execStream(...args);
  }
}

export async function setUp(
  opts: {
    concurrency?: number;
    database?: (typeof DATABASES)[number];
    oldGit?: boolean;
    maxHandoffBytes?: number;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-handoff-"));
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
    forge: "github",
    getCloneUrl: () => remote,
    resolveGitAuthHeaders: async () => ({}),
    createOrUpdatePullRequest: async ({ headBranch }: { headBranch: string }) => {
      pullRequests.push(headBranch);
      return { number: 1, url: "https://example.com/pull/1", created: true };
    },
  } as unknown as CodeForgeAdapter;

  const stateStore = await openStore(opts.database ?? "sqlite", dir);
  const shared = {
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new (opts.oldGit ? OldGitSandboxProvider : LocalSandboxProvider)({
      baseTempDir: join(dir, "sandboxes"),
    }),
    secretProvider: new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } }),
    harnesses: { scripted: new ScriptedHarness() },
  };
  const engine = new CloudAgentRunEngine({
    ...shared,
    factory: compiled.factory,
    forceHarnessType: "scripted",
    codeForges: { github: codeForge },
    repoFactories: allowRepoFactories(dir, {
      secrets: { NPM_READ_TOKEN: SECRET },
      repos: [{ codeForge: "github", owner: "acme", name: "app" }],
    }),
    concurrency: opts.concurrency ?? 4,
    ...(opts.maxHandoffBytes !== undefined ? { maxHandoffBytes: opts.maxHandoffBytes } : {}),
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
    /** The parent's prompt, as a function or as its source. */
    async start(
      work: Work | string,
      repo: { autoCreatePr?: boolean } = {},
      definitionSource?: FactorySource,
    ) {
      const { run } = await engine.enqueueRun({
        definitionSource,
        factory: definitionSource && compiled.factory,
        prompt: typeof work === "string" ? work : asPrompt(work),
        worker: "foreman",
        repo: {
          codeForge: "github",
          owner: "acme",
          name: "app",
          baseBranch: "main",
          autoCreatePr: false,
          ...repo,
        },
      });
      return run.id;
    },
    async run(
      work: Work | string,
      repo?: { autoCreatePr?: boolean },
      definitionSource?: FactorySource,
    ) {
      return settle(await this.start(work, repo, definitionSource));
    },
  };
}
