import { afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import type { TaskAgent } from "@deepagentsdk/factory-core";
import { DEFAULT_SANDBOX_IMAGE } from "@deepagentsdk/factory-protocol";
import type {
  GateRecord,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  StateStore,
  TaskBudget,
  BlueprintRunRecord,
} from "@deepagentsdk/factory-protocol";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { serveGit } from "../../../test/git-http.ts";

/** Starts, stops and kills real `deepfactory serve` processes. */
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
/**
 * An image with `sh` and `git`, and a tag. Set it to also check sandboxes on a real Docker daemon, which
 * needs `deepfactory-agents:3` too.
 */
export const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;
export const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
export const LEASE_SEC = 0.6;
export const MCP_SECRET = "test-signing-secret";

/**
 * Notes the stage it was started for and its worker's instructions, adds a line to work.txt or the
 * stage's own file, and prints what the test asked it to say. It waits for as long as the test holds
 * that stage, and fails if the test asked for that. It can also report how many tokens it used. As
 * "merge", it resolves conflicts by keeping both versions, unless the test asked it not to.
 */
const AGENT = `#!/bin/sh
stage=$(printf '%s\\n' "$1" | sed -n -e 's/^Blueprint Stage: //p' -e 's/^These stages worked at the same time.*/merge/p')
printf '%s\\n' "$1" > "$CONTROL/prompt-$stage"
cp "$2" "$CONTROL/instructions-$stage"
echo "$stage" >> "$CONTROL/started"
visit=$(grep -c "^$stage$" "$CONTROL/started")
file=$(cat "$CONTROL/file-$stage" 2>/dev/null || echo work.txt)
echo "$stage" >> "$file"
echo '{"kind":"session_init","sessionId":"session-1"}'
tokens=$(cat "$CONTROL/tokens-$stage" 2>/dev/null) &&
  echo "{\\"kind\\":\\"usage\\",\\"usage\\":{\\"inputTokens\\":$tokens,\\"outputTokens\\":0}}"
while [ -e "$CONTROL/hold-$stage" ]; do sleep 0.05; done
[ -e "$CONTROL/fail-$stage" ] && exit 1
if [ "$stage" = merge ] && [ ! -e "$CONTROL/leave-conflicts" ]; then
  sed -e '/^<<<<<<< /d' -e '/^=======$/d' -e '/^>>>>>>> /d' work.txt > resolved && mv resolved work.txt
fi
say=$(cat "$CONTROL/say-$stage-$visit" 2>/dev/null || echo "$stage finished")
echo "{\\"kind\\":\\"assistant_text\\",\\"text\\":\\"$say\\"}"
`;

/**
 * The agent for Docker sandboxes, which can't see the control folder. It adds its stage to work.txt,
 * or to a file of its own if the stage's name starts with "own-". At a stage called "wait", it waits
 * until the test creates /tmp/go in its container.
 */
const DOCKER_AGENT = `
stage=$(printf '%s\\n' "$1" | sed -n 's/^Blueprint Stage: //p')
case "$stage" in own-*) file="$stage.txt" ;; *) file=work.txt ;; esac
echo "$stage" >> "$file"
echo '{"kind":"session_init","sessionId":"session-1"}'
if [ "$stage" = wait ]; then
  touch /tmp/waiting
  while [ ! -e /tmp/go ]; do sleep 0.1; done
fi
echo "{\\"kind\\":\\"assistant_text\\",\\"text\\":\\"$stage finished\\"}"
`;

export const cleanups: Array<() => unknown> = [];
/** Pass this to `afterEach`. */
export async function cleanUp(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const proc = Bun.spawnSync(["git", ...identity, ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString().trim();
}

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

interface MergeRequest {
  title: string;
  description: string;
}

/** Editors in cloud environments send `HEAD` to each new port, and an error here fails the running test. */
const portProbeReply = () => new Response();

const FORGE_TOKEN = "token";
const GIT_AUTH = `Basic ${Buffer.from(`oauth2:${FORGE_TOKEN}`).toString("base64")}`;

/**
 * A GitLab server with the bare repositories in `root`. Git needs the token. It counts the pushes,
 * and the merge requests that are opened and updated.
 */
function startForge(root: string) {
  const toReply = (iid: number) => ({ iid, web_url: `http://forge.test/mr/${iid}` });
  const forge = {
    /** Where the server and its sandboxes reach it. */
    url: "",
    port: 0,
    opened: [] as MergeRequest[],
    updated: [] as MergeRequest[],
    /** The number of a merge request that is already open for the branch. */
    existing: undefined as number | undefined,
    isBroken: false,
    /** Requests that open a merge request wait for this. */
    hold: undefined as Promise<void> | undefined,
    requests: 0,
    pushes: 0,
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return portProbeReply();
      const { pathname } = new URL(req.url);
      if (pathname.includes(".git/")) {
        if (req.headers.get("authorization") !== GIT_AUTH) {
          return new Response("Sign in", { status: 401, headers: { "www-authenticate": "Basic" } });
        }
        if (pathname.endsWith("/git-receive-pack")) forge.pushes += 1;
        return serveGit(root, req);
      }
      if (req.method === "GET") {
        return Response.json(forge.existing === undefined ? [] : [toReply(forge.existing)]);
      }
      const body = (await req.json()) as MergeRequest;
      forge.requests += 1;
      await forge.hold;
      if (forge.isBroken) return new Response("The forge is down", { status: 500 });
      if (req.method === "PUT") {
        forge.updated.push(body);
        return Response.json(toReply(forge.existing!));
      }
      forge.opened.push(body);
      return Response.json(toReply(forge.opened.length));
    },
  });
  cleanups.push(() => server.stop(true));
  forge.port = server.port!;
  forge.url = `http://127.0.0.1:${server.port}`;
  return forge;
}

/**
 * Passes connections on to a port of this machine from a container, and returns its address. Sandboxes
 * can't reach this machine, but they can reach a private address that is in `privateHosts`.
 */
async function startGitHost(port: number): Promise<{ address: string; url: string }> {
  const script = `require("node:net").createServer((client) => {
    const server = require("node:net").connect(${port}, "host.docker.internal");
    client.on("error", () => server.destroy());
    server.on("error", () => client.destroy());
    client.pipe(server).pipe(client);
  }).listen(8080)`;
  const docker = (...args: string[]) => {
    const proc = Bun.spawnSync(["docker", ...args]);
    if (proc.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${proc.stderr}`);
    return proc.stdout.toString().trim();
  };
  const id = docker(
    ...["run", "-d", "--init", "--add-host", "host.docker.internal:host-gateway"],
    ...["--entrypoint", "node", DEFAULT_SANDBOX_IMAGE, "-e", script],
  );
  cleanups.push(() => docker("rm", "-f", id));
  const address = docker("inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", id);
  const url = `http://${address}:8080`;
  await waitFor("the Git host", () => fetch(url, { method: "HEAD" }).then(() => true, () => false));
  return { address, url };
}

/** An OpenAI-compatible API that replies with whatever the test decides. */
function startModel(reply: (prompt: string) => object): string {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return portProbeReply();
      const { messages } = (await req.json()) as { messages: Array<{ content: string }> };
      return Response.json({
        choices: [{ message: { content: JSON.stringify(reply(messages.at(-1)!.content)) } }],
      });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

let pgTemplateDbPromise: Promise<string | null> | undefined;
let pgTemplateCloneChain: Promise<void> = Promise.resolve();
let pgTemplateDbName: string | undefined;

async function dropPostgresTemplateDatabase(): Promise<void> {
  const toDrop = pgTemplateDbName;
  pgTemplateDbName = undefined;
  pgTemplateDbPromise = undefined;
  if (!toDrop || !POSTGRES_URL) return;
  const admin = new SQL({ url: POSTGRES_URL, max: 1 });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${toDrop} WITH (FORCE)`).catch(() => {});
  } finally {
    await admin.close().catch(() => {});
  }
}

afterAll(dropPostgresTemplateDatabase);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

async function reapStaleLocalTemplates(admin: SQL): Promise<void> {
  const host = new URL(POSTGRES_URL!).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") return;
  const rows = await admin
    .unsafe<Array<{ datname: string }>>(
      "SELECT datname FROM pg_database WHERE datname LIKE 'blueprint_tpl_%'",
    )
    .catch(() => []);
  for (const { datname } of rows) {
    const match = /^blueprint_tpl_(\d+)_[0-9a-f]+$/.exec(datname);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid !== process.pid && !isProcessAlive(pid)) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`).catch(() => {});
    }
  }
}

async function terminateConnections(admin: SQL, dbName: string): Promise<void> {
  await admin
    .unsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
    )
    .catch(() => {});
}

async function getPostgresTemplateDatabase(): Promise<string | null> {
  if (!pgTemplateDbPromise) {
    pgTemplateDbPromise = (async () => {
      const tplName = `blueprint_tpl_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const admin = new SQL({ url: POSTGRES_URL!, max: 1 });
      try {
        await reapStaleLocalTemplates(admin);
        await admin.unsafe(`CREATE DATABASE ${tplName}`);
        const tplUrl = new URL(POSTGRES_URL!);
        tplUrl.pathname = `/${tplName}`;
        const store = await connectPgStateStore(tplUrl.toString(), { maxConnections: 1 });
        await store.close();
        await terminateConnections(admin, tplName);
        pgTemplateDbName = tplName;
        return tplName;
      } catch {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${tplName} WITH (FORCE)`).catch(() => {});
        return null;
      } finally {
        await admin.close().catch(() => {});
      }
    })();
  }
  return pgTemplateDbPromise;
}

async function createPostgresDatabase(): Promise<string> {
  const name = `blueprint_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL({ url: POSTGRES_URL!, max: 1 });
  const tplName = await getPostgresTemplateDatabase();

  let createdFromTemplate = false;
  if (tplName) {
    // PostgreSQL refuses concurrent CREATE DATABASE ... TEMPLATE calls against the same template.
    const previous = pgTemplateCloneChain;
    let release!: () => void;
    pgTemplateCloneChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${tplName}`);
          createdFromTemplate = true;
          break;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("being accessed by other users") || attempt === 2) {
            break;
          }
          await terminateConnections(admin, tplName);
          await Bun.sleep(25 * (attempt + 1));
        }
      }
    } finally {
      release();
    }
  }

  if (!createdFromTemplate) {
    await admin.unsafe(`CREATE DATABASE ${name}`);
  }

  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  });
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Whether a server is in the middle of a write to the database, which keeps others from writing. */
async function hasOpenWrite(dbPath: string, databaseUrl?: string): Promise<boolean> {
  if (databaseUrl) {
    const sql = new SQL({ url: databaseUrl, max: 1 });
    const open = await sql`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`;
    await sql.close();
    return open.length > 0;
  }
  const db = new Database(dbPath);
  try {
    db.run("BEGIN IMMEDIATE");
    db.run("ROLLBACK");
    return false;
  } catch (err) {
    if ((err as { code?: string }).code?.startsWith("SQLITE_BUSY")) return true;
    throw err;
  } finally {
    db.close();
  }
}

interface HostOptions {
  /** The text of factory.yaml. Its workers can be "foreman" and "builder". */
  factory: string;
  database: (typeof DATABASES)[number];
  sandbox?: "local" | "docker";
  /** Answers the prompts Blueprint conditions send to a model. Without it, keywords decide. */
  model?: (prompt: string) => object;
  /** The server's limits. */
  budgets?: TaskBudget;
}

interface StartOptions {
  prompt?: string;
  startStage?: string;
  opensPr?: boolean;
  /** Whether the task works on the repository. */
  hasRepo?: boolean;
  budget?: TaskBudget;
}

export async function createHost(options: HostOptions) {
  const { database, sandbox = "local" } = options;
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-blueprint-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, "control");
  const factory = join(dir, "factory");
  const remote = join(dir, "acme", "app.git");
  mkdirSync(control);
  writeFileSync(join(control, "started"), "");
  const agent = join(dir, "agent.sh");
  writeFileSync(agent, AGENT);
  chmodSync(agent, 0o755);

  writeFileSync(join(mkdirp(factory), "factory.yaml"), options.factory);
  if (DOCKER_IMAGE) {
    writeFileSync(
      join(mkdirp(join(factory, "runners")), "test.yaml"),
      `platform: { linux: { dockerImage: "${DOCKER_IMAGE}" } }\ninstanceShape: { vcpus: 1, memoryGb: 1 }\n`,
    );
  }
  for (const [name, role] of [["foreman", "workerRole: foreman\n"], ["builder", ""]] as const) {
    writeFileSync(
      join(mkdirp(join(factory, "workers", name)), "worker.md"),
      `---\ndescription: The ${name}.\n${role}---\nWork.\n`,
    );
  }

  const checkout = mkdirp(join(dir, "checkout"));
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(checkout, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(checkout, "README.md"), "hello\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "Initial commit");
  git(checkout, "push", "--quiet", remote, "main");

  const forge = startForge(dir);
  const gitHost = sandbox === "docker" ? await startGitHost(forge.port) : undefined;
  if (gitHost) forge.url = gitHost.url;
  const cloneUrl = `${forge.url}/acme/app.git`;
  const databaseUrl = database === "postgres" ? await createPostgresDatabase() : undefined;
  const dbPath = join(dir, "state.db");
  const runtime = join(dir, "runtime.yaml");
  writeFileSync(
    runtime,
    JSON.stringify({
      state: databaseUrl
        ? { provider: "postgres", url: databaseUrl }
        : { provider: "sqlite", path: dbPath },
      artifacts: { provider: "local-fs", root: join(dir, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: sandbox, ...(gitHost ? { privateHosts: [gitHost.address] } : {}) },
      harnesses: {
        custom: [
          sandbox === "local"
            ? { type: "scripted", binary: agent, argsTemplate: ["{{prompt}}", "{{systemPromptFile}}"] }
            : { type: "scripted", binary: "sh", argsTemplate: ["-c", DOCKER_AGENT, "sh", "{{prompt}}"] },
          { type: "other", binary: agent, argsTemplate: ["{{prompt}}"] },
        ],
      },
      llm: options.model
        ? { provider: "openai", baseUrl: startModel(options.model) }
        : { provider: "heuristic" },
      ...(options.budgets ? { budgets: options.budgets } : {}),
    }),
  );

  const cli = resolve(import.meta.dir, "crashing-server.ts");
  const env = {
    ...process.env,
    CONTROL: control,
    CRASH_AT: "",
    TMPDIR: mkdirp(join(dir, "tmp")),
    GITLAB_BASE_URL: forge.url,
    GITLAB_TOKEN: FORGE_TOKEN,
    DEEPFACTORY_MCP_SECRET: MCP_SECRET,
    // These hosts exercise Blueprint/runtime behavior; auth has its own dedicated tests.
    DEEPFACTORY_AUTH_ENABLED: "false",
    SPECFOUNDRY_AUTH_ENABLED: "",
    // The scripted test agent isn't a foreman: decisions use the evaluator like before.
    DEEPFACTORY_BLUEPRINT_FOREMAN: "rules",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: options.model ? "key" : "",
  };

  const servers: Array<ReturnType<typeof Bun.spawn>> = [];
  cleanups.push(async () => {
    for (const server of servers) server.kill("SIGKILL");
    await Promise.all(servers.map((server) => server.exited));
  });

  async function openStore(): Promise<{ store: StateStore; close: () => unknown }> {
    if (databaseUrl) {
      const store = await connectPgStateStore(databaseUrl);
      return { store, close: () => store.close() };
    }
    const store = new SqliteStateStore(dbPath);
    return { store, close: () => store.close() };
  }

  const host = {
    /** The bare repo that tasks start from. */
    remote,
    forge,
    /** The factory's folder. */
    factory,
    started: () => readFileSync(join(control, "started"), "utf8").split("\n").filter(Boolean),
    promptFor: (stage: string) => readFileSync(join(control, `prompt-${stage}`), "utf8"),
    /** What the worker's file told the agent. */
    instructionsFor: (stage: string) => readFileSync(join(control, `instructions-${stage}`), "utf8"),
    hold: (stage: string) => writeFileSync(join(control, `hold-${stage}`), ""),
    release: (stage: string) => rmSync(join(control, `hold-${stage}`)),
    fail: (stage: string) => writeFileSync(join(control, `fail-${stage}`), ""),
    allow: (stage: string) => rmSync(join(control, `fail-${stage}`)),
    say: (stage: string, visit: number, text: string) =>
      writeFileSync(join(control, `say-${stage}-${visit}`), text),
    /** Has a stage add its line to this file rather than work.txt. */
    writeTo: (stage: string, file: string) => writeFileSync(join(control, `file-${stage}`), file),
    leaveConflicts: () => writeFileSync(join(control, "leave-conflicts"), ""),
    useTokens: (stage: string, tokens: number) =>
      writeFileSync(join(control, `tokens-${stage}`), String(tokens)),
    waitForStage: (stage: string, visit = 1) =>
      waitFor(`${stage} to start`, () => host.started().filter((s) => s === stage).length >= visit),

    /** Reads or changes the database directly, as an earlier version would have left it. */
    async withStore<T>(use: (store: StateStore) => Promise<T>): Promise<T> {
      const { store, close } = await openStore();
      try {
        return await use(store);
      } finally {
        await close();
      }
    },

    /** Runs a CLI command against the same database and returns what it prints. */
    async cli(...args: string[]): Promise<string> {
      const proc = Bun.spawn(
        ["bun", "run", cli, ...args, "--runtime", runtime, "--harness", "scripted"],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      const [output, errors] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if ((await proc.exited) !== 0) throw new Error(`${args.join(" ")}: ${errors}${output}`);
      return output;
    },

    async serve(
      options: {
        crashAt?: string;
        mode?: string;
        leaseSec?: number;
        maxSteps?: number;
        concurrency?: number;
        /** For a server that comes back at the same address. */
        port?: number;
        /** The agent for every new run, set the way a host would. */
        agent?: string;
      } = {},
    ) {
      const proc = Bun.spawn(
        [
          "bun",
          "run",
          cli,
          "serve",
          factory,
          "--runtime",
          runtime,
          "--port",
          String(options.port ?? 0),
        ],
        {
          env: {
            ...env,
            CRASH_AT: options.crashAt ?? "",
            DEEPFACTORY_HARNESS: options.agent ?? "scripted",
            DEEPFACTORY_WORKER_LEASE_TTL_SEC: String(options.leaseSec ?? LEASE_SEC),
            DEEPFACTORY_WORKER_POLL_MS: "25",
            DEEPFACTORY_WORKER_MODE: options.mode ?? "all",
            DEEPFACTORY_WORKER_CONCURRENCY: String(options.concurrency ?? ""),
            DEEPFACTORY_BLUEPRINT_MAX_STEPS: String(options.maxSteps ?? ""),
          },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      servers.push(proc);
      let output = "";
      const decoder = new TextDecoder();
      const reader = proc.stdout.getReader();
      while (!/URL: +http\S+/.test(output)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`The server didn't start: ${output}`);
        output += decoder.decode(value);
      }
      const url = /URL: +(http\S+)/.exec(output)![1]!;
      const request = async (path: string, body?: unknown) => {
        const res = await fetch(`${url}${path}`, {
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
          headers: { "content-type": "application/json" },
        });
        const payload = await res.json();
        if (!res.ok) throw new Error(`${path}: ${JSON.stringify(payload)}`);
        return payload as never;
      };
      const getBlueprintRun = async (id: string) => {
        const { tasks } = (await request("/api/tasks")) as {
          tasks: Array<{ task: BlueprintRunRecord; openGate?: GateRecord; openGates: GateRecord[]; agents: TaskAgent[] }>;
        };
        return tasks.find((t) => t.task.id === id)!;
      };
      return {
        getBlueprintRun,
        url,
        cancel: (runId: string) => request(`/api/v1/runs/${runId}/cancel`, {}),
        crashed: () => proc.exited,
        crash: () => {
          proc.kill("SIGKILL");
          return proc.exited;
        },
        stop: () => {
          proc.kill("SIGTERM");
          return proc.exited;
        },
        /** Freezes the server between two writes. In the middle of one, it would keep its database lock. */
        pause: () =>
          waitFor("a moment without writes", async () => {
            proc.kill("SIGSTOP");
            // Alpine's ps, which CI has, can't look up one process.
            const isFrozen = () =>
              new RegExp(`^ *${proc.pid} +T`, "m").test(
                Bun.spawnSync(["ps", "-A", "-o", "pid=,stat="]).stdout.toString(),
              );
            await waitFor("the server to freeze", isFrozen);
            if (!(await hasOpenWrite(dbPath, databaseUrl))) return true;
            proc.kill("SIGCONT");
            return false;
          }),
        resume: () => proc.kill("SIGCONT"),
        async start({
          prompt = "Do the thing",
          startStage,
          opensPr = true,
          hasRepo = true,
          budget,
        }: StartOptions = {}): Promise<string> {
          const repo = {
            cloneUrl,
            baseBranch: "main",
            codeForge: "gitlab",
            owner: "acme",
            name: "app",
            autoCreatePr: opensPr,
          };
          const { task } = (await request("/api/tasks?sync=false", {
            prompt,
            ...(startStage ? { startStage } : {}),
            ...(budget ? { budget } : {}),
            ...(hasRepo ? { repo } : {}),
          })) as { task: BlueprintRunRecord };
          return task.id;
        },
        /** Saves a file in Factory Studio. */
        saveFactoryFile: async (path: string, content: string) => {
          const res = await fetch(`${url}/api/v1/factory/files`, {
            method: "PUT",
            body: JSON.stringify({ path, content }),
          });
          if (!res.ok) throw new Error(await res.text());
        },
        stopBlueprintRun: (blueprintRunId: string) => request(`/api/tasks/${blueprintRunId}/cancel`, {}),
        retryBlueprintRun: (blueprintRunId: string, budget?: TaskBudget) =>
          request(`/api/tasks/${blueprintRunId}/retry`, budget ? { budget } : {}),
        /** Starts a run outside a Blueprint. `name` takes the place of a stage's name for the agent. */
        async startRun(
          name: string,
          { opensPr = true, parentId, worker }: { opensPr?: boolean; parentId?: string; worker?: string } = {},
        ) {
          const { run } = (await request(parentId ? `/api/v1/runs/${parentId}/children` : "/api/v1/runs", {
            prompt: `Blueprint Stage: ${name}`,
            ...(worker ? { worker } : {}),
            ...(parentId || sandbox !== "local"
              ? {}
              : {
                  repo: {
                    cloneUrl,
                    baseBranch: "main",
                    codeForge: "gitlab",
                    owner: "acme",
                    name: "app",
                    autoCreatePr: opensPr,
                  },
                }),
          })) as { run: RunRecord };
          return run.id;
        },
        getRun: (runId: string) =>
          request(`/api/v1/runs/${runId}`) as Promise<{
            run: RunRecord;
            messages: RunMessageRecord[];
            mailbox: RunMailboxMessage[];
          }>,
        /** The status a run gets when it calls the server with this token. */
        async callMcp(token: string): Promise<number> {
          const res = await fetch(`${url}/api/v1/mcp/multi-agent`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
          return res.status;
        },
        waitForGate: (id: string) =>
          waitFor("the approval", async () => {
            const { task, openGate } = await getBlueprintRun(id);
            return task.status === "waiting_on_gate" && openGate;
          }),
        /** Waits until the approvals with these names are the ones that are open. */
        waitForGates: (id: string, names: string[]) =>
          waitFor(`the approvals ${names.join(", ")}`, async () => {
            const { openGates } = await getBlueprintRun(id);
            const found = names.map((name) => openGates.find((gate) => gate.gateName === name)!);
            return openGates.length === names.length && found.every(Boolean) && found;
          }),
        answer: (gate: GateRecord, answer: string, note?: string) =>
          request(`/api/gates/${gate.id}/respond`, { answer, ...(note ? { note } : {}) }),
        /** Sends a follow-up for a worker to pick up. */
        replyLater: (runId: string, content: string) =>
          request(`/api/v1/runs/${runId}/followups`, { content }),
        waitForRun: (runId: string, status: RunRecord["status"]) =>
          waitFor(`${runId} to be ${status}`, async () => {
            const { runs } = (await request("/api/v1/runs")) as { runs: RunRecord[] };
            return runs.find((run) => run.id === runId && run.status === status);
          }),
        /** Sends a follow-up and waits for the agent to finish. */
        reply: (runId: string, content: string) =>
          request(`/api/v1/runs/${runId}/followups?sync=true`, { content }),
        waitForEnd: (id: string, timeoutMs?: number) =>
          waitFor(
            "the task to end",
            async () => {
              const { task } = await getBlueprintRun(id);
              return ["completed", "failed", "cancelled"].includes(task.status) && task;
            },
            timeoutMs,
          ),
        listRuns: async (id: string) => {
          const { runs } = (await request("/api/v1/runs")) as { runs: RunRecord[] };
          return runs
            .filter((r) => r.blueprintRunId === id)
            .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
        },
      };
    },

    /**
     * The lines the pull request branch of a task or run holds, one for each stage or reply whose
     * work was kept.
     */
    pushedWork(id: string, file = "work.txt"): string[] {
      return git(remote, "show", `deepfactory/${id}:${file}`).split("\n");
    },
    /** The runs whose sandbox is still there. */
    sandboxes: () =>
      readdirSync(env.TMPDIR).flatMap((name) => /^specfoundry-local-(.+)-\w+$/.exec(name)?.[1] ?? []),
    hasBranch: (blueprintRunId: string) => git(remote, "branch", "--list", `deepfactory/${blueprintRunId}`) !== "",
    /** Someone else's commit on the base branch. */
    commitToMain(file: string, content: string): void {
      writeFileSync(join(checkout, file), content);
      git(checkout, "add", ".");
      git(checkout, "commit", "--quiet", "-m", `Change ${file}`);
      git(checkout, "push", "--quiet", remote, "HEAD:main");
    },
    /** Pushes the work of these stages, as an earlier version did when a group's last stage finished. */
    pushEarly(blueprintRunId: string, stages: string[]): void {
      git(checkout, "checkout", "--quiet", "-b", `deepfactory/${blueprintRunId}`);
      writeFileSync(join(checkout, "work.txt"), stages.map((stage) => `${stage}\n`).join(""));
      git(checkout, "add", ".");
      git(checkout, "commit", "--quiet", "-m", "Early");
      git(checkout, "push", "--quiet", remote, "HEAD");
    },
    /** Merges what `pushEarly` pushed, and deletes its branch. */
    mergeEarly(blueprintRunId: string): void {
      git(checkout, "push", "--quiet", remote, "HEAD:main", `:deepfactory/${blueprintRunId}`);
    },
    readArtifact: (key: string) => new LocalFsArtifactStore(join(dir, "artifacts")).get(key),
  };
  return host;
}

function mkdirp(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

export type Host = Awaited<ReturnType<typeof createHost>>;
export type Server = Awaited<ReturnType<Host["serve"]>>;
