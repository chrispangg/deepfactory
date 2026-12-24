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
} from "@specfoundry/adapter-store-drizzle";
import type { TaskAgent } from "@specfoundry/core";
import { DEFAULT_SANDBOX_IMAGE } from "@specfoundry/protocol";
import type {
  GateRecord,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  StateStore,
  TaskBudget,
  TaskRecord,
} from "@specfoundry/protocol";
import { SQL } from "bun";
import { Database } from "bun:sqlite";

/** Starts, stops and kills real `specfoundry serve` processes. */
const POSTGRES_URL = process.env.SPECFOUNDRY_TEST_POSTGRES_URL;
/**
 * An image with `sh` and `git`, and a tag. Set it to also check sandboxes on a real Docker daemon, which
 * needs `specfoundry-agents:2` too.
 */
export const DOCKER_IMAGE = process.env.SPECFOUNDRY_TEST_DOCKER_IMAGE;
export const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
export const LEASE_SEC = 2;
export const MCP_SECRET = "test-signing-secret";

/**
 * Notes the stage it was started for and its worker's instructions, adds a line to work.txt, and
 * prints what the test asked it to say. It waits for as long as the test holds that stage, and fails
 * if the test asked for that. It can also report how many tokens it used.
 */
const AGENT = `#!/bin/sh
stage=$(printf '%s\\n' "$1" | sed -n 's/^Blueprint Stage: //p')
printf '%s\\n' "$1" > "$CONTROL/prompt-$stage"
cp "$2" "$CONTROL/instructions-$stage"
echo "$stage" >> "$CONTROL/started"
visit=$(grep -c "^$stage$" "$CONTROL/started")
echo "$stage" >> work.txt
echo '{"kind":"session_init","sessionId":"session-1"}'
tokens=$(cat "$CONTROL/tokens-$stage" 2>/dev/null) &&
  echo "{\\"kind\\":\\"usage\\",\\"usage\\":{\\"inputTokens\\":$tokens,\\"outputTokens\\":0}}"
while [ -e "$CONTROL/hold-$stage" ]; do sleep 0.05; done
[ -e "$CONTROL/fail-$stage" ] && exit 1
say=$(cat "$CONTROL/say-$stage-$visit" 2>/dev/null || echo "$stage finished")
echo "{\\"kind\\":\\"assistant_text\\",\\"text\\":\\"$say\\"}"
`;

/**
 * The agent for Docker sandboxes, which can't see the control folder. It adds its stage to work.txt
 * and, at a stage called "wait", waits until the test creates /tmp/go in its container.
 */
const DOCKER_AGENT = `
stage=$(printf '%s\\n' "$1" | sed -n 's/^Blueprint Stage: //p')
echo "$stage" >> work.txt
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

export async function waitFor<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

interface MergeRequest {
  title: string;
  description: string;
}

/** Editors in cloud environments send `HEAD` to each new port, and an error here fails the running test. */
const portProbeReply = () => new Response();

/** A GitLab API that counts the merge requests it opens and updates. */
function startForge() {
  const toReply = (iid: number) => ({ iid, web_url: `http://forge.test/mr/${iid}` });
  const forge = {
    url: "",
    opened: [] as MergeRequest[],
    updated: [] as MergeRequest[],
    /** The number of a merge request that is already open for the branch. */
    existing: undefined as number | undefined,
    isBroken: false,
    /** Requests that open a merge request wait for this. */
    hold: undefined as Promise<void> | undefined,
    requests: 0,
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return portProbeReply();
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
  forge.url = `http://127.0.0.1:${server.port}`;
  return forge;
}

/** Serves the Git repositories in a folder over HTTP, because a container can't read this machine's files. */
function serveRepositories(root: string): number {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return portProbeReply();
      const url = new URL(req.url);
      const proc = Bun.spawn(["git", "http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          // Git only accepts a push from someone who is signed in.
          REMOTE_USER: "test",
          REQUEST_METHOD: req.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
        },
        stdin: await req.bytes(),
        stdout: "pipe",
      });
      const output = Buffer.from(await new Response(proc.stdout).bytes());
      const headersEnd = output.indexOf("\r\n\r\n");
      const headers = new Headers(
        output
          .subarray(0, headersEnd)
          .toString()
          .split("\r\n")
          .map((line) => line.split(": ", 2) as [string, string]),
      );
      const status = Number.parseInt(headers.get("status") ?? "200", 10);
      headers.delete("status");
      return new Response(output.subarray(headersEnd + 4), { status, headers });
    },
  });
  cleanups.push(() => server.stop(true));
  return server.port!;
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

async function createPostgresDatabase(): Promise<string> {
  const name = `blueprint_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${name}`);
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
  budget?: TaskBudget;
}

export async function createHost(options: HostOptions) {
  const { database, sandbox = "local" } = options;
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-blueprint-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, "control");
  const factory = join(dir, "factory");
  const remote = join(dir, "remote.git");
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

  const gitHost = sandbox === "docker" ? await startGitHost(serveRepositories(dir)) : undefined;
  const cloneUrl = gitHost ? `${gitHost.url}/remote.git` : remote;

  const forge = startForge();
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
    GITLAB_TOKEN: "token",
    SPECFOUNDRY_MCP_SECRET: MCP_SECRET,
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
    forge,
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
          "0",
        ],
        {
          env: {
            ...env,
            CRASH_AT: options.crashAt ?? "",
            SPECFOUNDRY_HARNESS: options.agent ?? "scripted",
            SPECFOUNDRY_WORKER_LEASE_TTL_SEC: String(options.leaseSec ?? LEASE_SEC),
            SPECFOUNDRY_WORKER_MODE: options.mode ?? "all",
            SPECFOUNDRY_WORKER_CONCURRENCY: String(options.concurrency ?? ""),
            SPECFOUNDRY_BLUEPRINT_MAX_STEPS: String(options.maxSteps ?? ""),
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
      const getTask = async (id: string) => {
        const { tasks } = (await request("/api/tasks")) as {
          tasks: Array<{ task: TaskRecord; openGate?: GateRecord; agents: TaskAgent[] }>;
        };
        return tasks.find((t) => t.task.id === id)!;
      };
      return {
        getTask,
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
            repo,
          })) as { task: TaskRecord };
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
        stopTask: (taskId: string) => request(`/api/tasks/${taskId}/cancel`, {}),
        retryTask: (taskId: string, budget?: TaskBudget) =>
          request(`/api/tasks/${taskId}/retry`, budget ? { budget } : {}),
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
                    cloneUrl: remote,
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
            const { task, openGate } = await getTask(id);
            return task.status === "waiting_on_gate" && openGate;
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
        waitForEnd: (id: string) =>
          waitFor("the task to end", async () => {
            const { task } = await getTask(id);
            return ["completed", "failed", "cancelled"].includes(task.status) && task;
          }),
        listRuns: async (id: string) => {
          const { runs } = (await request("/api/v1/runs")) as { runs: RunRecord[] };
          return runs
            .filter((r) => r.taskId === id)
            .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
        },
      };
    },

    /**
     * The lines the pull request branch of a task or run holds, one for each stage or reply whose
     * work was kept.
     */
    pushedWork(id: string): string[] {
      return git(remote, "show", `specfoundry/${id}:work.txt`).split("\n");
    },
    /** The runs whose sandbox is still there. */
    sandboxes: () =>
      readdirSync(env.TMPDIR).flatMap((name) => /^specfoundry-local-(.+)-\w+$/.exec(name)?.[1] ?? []),
    hasBranch: (taskId: string) => git(remote, "branch", "--list", `specfoundry/${taskId}`) !== "",
    /** Pushes the work of these stages, as an earlier version did when a group's last stage finished. */
    pushEarly(taskId: string, stages: string[]): void {
      git(checkout, "checkout", "--quiet", "-b", `specfoundry/${taskId}`);
      writeFileSync(join(checkout, "work.txt"), stages.map((stage) => `${stage}\n`).join(""));
      git(checkout, "add", ".");
      git(checkout, "commit", "--quiet", "-m", "Early");
      git(checkout, "push", "--quiet", remote, "HEAD");
    },
    /** Merges what `pushEarly` pushed, and deletes its branch. */
    mergeEarly(taskId: string): void {
      git(checkout, "push", "--quiet", remote, "HEAD:main", `:specfoundry/${taskId}`);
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
