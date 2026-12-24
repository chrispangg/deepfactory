import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@specfoundry/adapter-store-drizzle";
import type { GateRecord, RunRecord, StateStore, TaskRecord } from "@specfoundry/protocol";
import { SQL } from "bun";

/** These tests start, stop and kill real `specfoundry serve` processes. */
const POSTGRES_URL = process.env.SPECFOUNDRY_TEST_POSTGRES_URL;
/** An image with `sh` and `git`. Set it to also check sandboxes on a real Docker daemon. */
const DOCKER_IMAGE = process.env.SPECFOUNDRY_TEST_DOCKER_IMAGE;
const LEASE_SEC = 2;
const TEST_TIMEOUT_MS = 40_000;

const FACTORY = `
schemaVersion: "0.2.0"
name: restart-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan:
      worker: foreman
      prompt: Plan it.
      to: build
    build:
      worker: builder
      start: { to: code }
      stages:
        code:
          worker: builder
          prompt: Write it.
          to: check
        check:
          worker: builder
          prompt: Check it.
          to:
            - stage: code
              when: redo
            - stage: end
              when: finished
      to: review
    review:
      worker: foreman
      prompt: Review it.
      gates:
        signoff:
          prompt: Is it good to go?
          outputs: "'approved' or 'revise'"
      to:
        - stage: ship
          when: The answer is 'approved'.
        - stage: review
          when: The answer is 'revise'.
    ship:
      worker: foreman
      prompt: Ship it.
      to: end
`;

/**
 * Notes the stage it was started for, adds a line to work.txt, and prints what the test asked it to
 * say. It waits for as long as the test holds that stage.
 */
const AGENT = `#!/bin/sh
stage=$(printf '%s\\n' "$1" | sed -n 's/^Blueprint Stage: //p')
printf '%s\\n' "$1" > "$CONTROL/prompt-$stage"
echo "$stage" >> "$CONTROL/started"
visit=$(grep -c "^$stage$" "$CONTROL/started")
echo "$stage" >> work.txt
echo '{"kind":"session_init","sessionId":"session-1"}'
while [ -e "$CONTROL/hold-$stage" ]; do sleep 0.05; done
say=$(cat "$CONTROL/say-$stage-$visit" 2>/dev/null || echo "$stage finished")
echo "{\\"kind\\":\\"assistant_text\\",\\"text\\":\\"$say\\"}"
`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.com"];
  const proc = Bun.spawnSync(["git", ...identity, ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString().trim();
}

async function waitFor<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A GitLab API that counts the merge requests it opens. */
function startForge() {
  const opened: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET") return Response.json([]);
      opened.push(await req.json());
      return Response.json({ iid: opened.length, web_url: `http://forge.test/mr/${opened.length}` });
    },
  });
  cleanups.push(() => server.stop(true));
  return { opened, url: `http://127.0.0.1:${server.port}` };
}

async function createPostgresDatabase(): Promise<string> {
  const name = `restart_${randomUUID().replaceAll("-", "")}`;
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

async function createHost(database: "sqlite" | "postgres", sandbox: "local" | "docker" = "local") {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-restart-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, "control");
  const factory = join(dir, "factory");
  const remote = join(dir, "remote.git");
  mkdirSync(control);
  writeFileSync(join(control, "started"), "");
  const agent = join(dir, "agent.sh");
  writeFileSync(agent, AGENT);
  chmodSync(agent, 0o755);

  writeFileSync(join(mkdirp(factory), "factory.yaml"), FACTORY);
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
      sandbox: { provider: sandbox },
      harnesses: {
        custom: [
          sandbox === "local"
            ? { type: "scripted", binary: agent, argsTemplate: ["{{prompt}}"] }
            : { type: "scripted", binary: "sleep", argsTemplate: ["600"] },
        ],
      },
    }),
  );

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
    hold: (stage: string) => writeFileSync(join(control, `hold-${stage}`), ""),
    release: (stage: string) => rmSync(join(control, `hold-${stage}`)),
    say: (stage: string, visit: number, text: string) =>
      writeFileSync(join(control, `say-${stage}-${visit}`), text),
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

    async serve(options: { crashAt?: string; mode?: string; leaseSec?: number; maxSteps?: number } = {}) {
      const proc = Bun.spawn(
        [
          "bun",
          "run",
          resolve(import.meta.dir, "crashing-server.ts"),
          "serve",
          factory,
          "--runtime",
          runtime,
          "--harness",
          "scripted",
          "--port",
          "0",
        ],
        {
          env: {
            ...process.env,
            CONTROL: control,
            CRASH_AT: options.crashAt ?? "",
            GITLAB_BASE_URL: forge.url,
            GITLAB_TOKEN: "token",
            SPECFOUNDRY_WORKER_LEASE_TTL_SEC: String(options.leaseSec ?? LEASE_SEC),
            SPECFOUNDRY_WORKER_MODE: options.mode ?? "all",
            SPECFOUNDRY_BLUEPRINT_MAX_STEPS: String(options.maxSteps ?? ""),
            ANTHROPIC_API_KEY: "",
            OPENAI_API_KEY: "",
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
          tasks: Array<{ task: TaskRecord; openGate?: GateRecord }>;
        };
        return tasks.find((t) => t.task.id === id)!;
      };
      return {
        getTask,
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
        pause: () => proc.kill("SIGSTOP"),
        resume: () => proc.kill("SIGCONT"),
        async start(): Promise<string> {
          const repo = {
            cloneUrl: remote,
            baseBranch: "main",
            codeForge: "gitlab",
            owner: "acme",
            name: "app",
            autoCreatePr: true,
          };
          const { task } = (await request("/api/tasks?sync=false", {
            prompt: "Do the thing",
            // A container can't reach the repository, which is a folder on this machine.
            ...(sandbox === "local" ? { repo } : {}),
          })) as { task: TaskRecord };
          return task.id;
        },
        waitForGate: (id: string) =>
          waitFor("the approval", async () => {
            const { task, openGate } = await getTask(id);
            return task.status === "waiting_on_gate" && openGate;
          }),
        answer: (gate: GateRecord, answer: string, note?: string) =>
          request(`/api/gates/${gate.id}/respond`, { answer, ...(note ? { note } : {}) }),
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

    /** The lines the pull request branch holds, one for each stage whose work was kept. */
    pushedWork(taskId: string): string[] {
      return git(remote, "show", `specfoundry/${taskId}:work.txt`).split("\n");
    },
    readArtifact: (key: string) => new LocalFsArtifactStore(join(dir, "artifacts")).get(key),
  };
  return host;
}

function mkdirp(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

type Host = Awaited<ReturnType<typeof createHost>>;
type Server = Awaited<ReturnType<Host["serve"]>>;

const ALL_STAGES = ["plan", "code", "check", "review", "ship"];

/** Approves, then checks that the task finished with every stage's work in one pull request. */
async function approveAndExpectOnePr(host: Host, server: Server, taskId: string, work = ALL_STAGES) {
  await server.answer(await server.waitForGate(taskId), "approved");
  await expectOnePr(host, server, taskId, work);
}

async function expectOnePr(host: Host, server: Server, taskId: string, work = ALL_STAGES) {
  expect((await server.waitForEnd(taskId)).status).toBe("completed");
  expect(host.pushedWork(taskId)).toEqual(work);
  expect(host.forge.opened).toHaveLength(1);
}

describe.each(POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const))(
  "restarting the server during a Blueprint task (%s)",
  (database) => {
    const restartTest = (name: string, run: (host: Host) => Promise<void>) =>
      test(name, async () => run(await createHost(database)), TEST_TIMEOUT_MS);

    restartTest("a crash while an agent works starts that stage again from the saved files", async (host) => {
      const first = await host.serve();
      host.hold("code");
      const taskId = await first.start();
      await host.waitForStage("code");
      await first.crash();
      host.release("code");

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);

      expect(host.started()).toEqual(["plan", "code", "code", "check", "review", "ship"]);
      const [, interrupted, retry] = await second.listRuns(taskId);
      expect(interrupted).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
      expect(interrupted!.errorMessage).toContain("starts again");
      expect(interrupted!.finishedAt).toBeDefined();
      expect(retry).toMatchObject({ status: "succeeded", stageName: "code", scopePath: ["build"] });
      expect(host.promptFor("code")).toContain("earlier attempt");
    });

    restartTest("a clean stop hands the task over without waiting for the lease", async (host) => {
      const first = await host.serve({ leaseSec: 600 });
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      expect(await first.stop()).toBe(0);
      host.release("plan");

      const second = await host.serve({ leaseSec: 600 });
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(["plan", ...ALL_STAGES]);
    });

    restartTest("a crash between stages doesn't run the finished one again", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"check"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a crash before a stage's agent gets its prompt doesn't skip the stage", async (host) => {
      const first = await host.serve({ crashAt: "before appendRunMessage .*Stage: code" });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a crash after a group finishes moves on to the next stage", async (host) => {
      const first = await host.serve({ crashAt: 'after appendEvent "fromStage":"check"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a crash while an agent's result is being saved keeps the result", async (host) => {
      const first = await host.serve({ crashAt: 'after updateRunMessage "status":"completed"' });
      const taskId = await first.start();
      await first.crashed();

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
      const [plan] = await second.listRuns(taskId);
      expect(plan).toMatchObject({ status: "succeeded", outputs: { summary: "plan finished" } });
    });

    restartTest("a crash in a send-back loop carries on from the same round", async (host) => {
      host.say("check", 1, "redo");
      const first = await host.serve({ crashAt: 'after updateTask "currentStage":"code".*previousRunId":"run' });
      const taskId = await first.start();
      await first.crashed();
      // Entering the group, then coming back from the check: crash at the second as well.
      const second = await host.serve({ crashAt: 'after appendEvent "toStage":"code"' });
      await second.crashed();

      const third = await host.serve();
      await approveAndExpectOnePr(host, third, taskId, [
        "plan",
        "code",
        "check",
        "code",
        "check",
        "review",
        "ship",
      ]);
      expect(host.started()).toEqual(["plan", "code", "check", "code", "check", "review", "ship"]);
    });

    restartTest("stages from before a restart count towards the stage limit", async (host) => {
      for (const visit of [1, 2, 3]) host.say("check", visit, "redo");
      host.hold("check");
      const first = await host.serve({ maxSteps: 5 });
      const taskId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");

      const second = await host.serve({ maxSteps: 5 });
      expect(await second.waitForEnd(taskId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("Stopped before 'code' after 5 stages"),
      });
      // The second attempt at the first check doesn't count.
      const stages = (await second.listRuns(taskId)).map((r) => r.stageName);
      expect(stages).toEqual(["plan", "code", "check", "check", "code", "check"]);
    });

    restartTest("an approval still works after a restart", async (host) => {
      const first = await host.serve();
      const taskId = await first.start();
      const gate = await first.waitForGate(taskId);
      await first.crash();

      const second = await host.serve();
      await Bun.sleep(LEASE_SEC * 1000 + 1500);
      expect(await second.waitForGate(taskId)).toMatchObject({ id: gate.id });
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    for (const [moment, crashAt] of [
      ["before the approval opens", "before createGate .*"],
      ["as the approval opens", "after createGate .*"],
    ] as const) {
      restartTest(`a crash ${moment} asks once`, async (host) => {
        const first = await host.serve({ crashAt });
        const taskId = await first.start();
        await first.crashed();

        const second = await host.serve();
        await approveAndExpectOnePr(host, second, taskId);
        expect(host.started()).toEqual(ALL_STAGES);
        expect(await host.withStore((store) => store.listGatesForTask(taskId))).toHaveLength(1);
      });
    }

    for (const [moment, crashAt] of [
      ["as the answer is saved", "after answerGate .*"],
      ["before the answer is acted on", 'before appendEvent "fromStage":"review"'],
      [
        "after the answer is acted on",
        'after updateTask ^\\["[^"]+",\\{"scopeStack":.*"currentStage":"review".*"activeSessionId"',
      ],
    ] as const) {
      restartTest(`a crash ${moment} keeps the answer and its note`, async (host) => {
        const first = await host.serve({ crashAt });
        const taskId = await first.start();
        const gate = await first.waitForGate(taskId);
        await first.answer(gate, "revise", "Use fewer words").catch(() => {});
        await first.crashed();

        const second = await host.serve();
        await host.waitForStage("review", 2);
        expect(host.promptFor("review")).toContain("Use fewer words");
        await approveAndExpectOnePr(host, second, taskId, [
          "plan",
          "code",
          "check",
          "review",
          "review",
          "ship",
        ]);
        expect(host.started()).toEqual(["plan", "code", "check", "review", "review", "ship"]);
      });
    }

    restartTest("a crash after the pull request opened finishes without a second one", async (host) => {
      const first = await host.serve({ crashAt: 'after updateRun "prUrl"' });
      const taskId = await first.start();
      await first.answer(await first.waitForGate(taskId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      await expectOnePr(host, second, taskId);
      expect(host.started()).toEqual(ALL_STAGES);
      expect((await second.listRuns(taskId)).at(-1)!.gitOutcome?.prUrl).toBe("http://forge.test/mr/1");
    });

    restartTest("a crash while the pull request may be opening fails and says so", async (host) => {
      const first = await host.serve({ crashAt: 'before updateRun "prUrl"' });
      const taskId = await first.start();
      await first.answer(await first.waitForGate(taskId), "approved").catch(() => {});
      await first.crashed();

      const second = await host.serve();
      expect((await second.waitForEnd(taskId)).status).toBe("failed");
      const run = (await second.listRuns(taskId)).at(-1)!;
      expect(run.status).toBe("failed");
      expect(run.errorMessage).toContain(`specfoundry/${taskId}`);
      expect(run.workspaceSnapshotKey).toBeDefined();
      expect(await host.readArtifact(run.workspaceSnapshotKey!)).not.toBeNull();
      expect(host.forge.opened).toHaveLength(1);
      expect(host.started()).toEqual(ALL_STAGES);
    });

    restartTest("a stage that is interrupted again fails and says why", async (host) => {
      host.hold("plan");
      let server = await host.serve();
      const taskId = await server.start();
      for (const visit of [1, 2]) {
        await host.waitForStage("plan", visit);
        await server.stop();
        server = await host.serve();
      }
      expect((await server.waitForEnd(taskId)).status).toBe("failed");
      expect((await server.listRuns(taskId)).at(-1)!.errorMessage).toContain("2 times");
      expect(host.started()).toEqual(["plan", "plan"]);
    });

    restartTest("pressing Stop on a task whose server crashed ends its run", async (host) => {
      const first = await host.serve();
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      const [run] = await first.listRuns(taskId);
      await first.crash();
      // In this mode a server doesn't recover tasks, so the run waits for one that does.
      const api = await host.serve({ mode: "api" });
      await api.cancel(run!.id);
      expect((await api.listRuns(taskId)).map((r) => r.status)).toEqual(["cancelling"]);

      const second = await host.serve();
      expect((await second.waitForEnd(taskId)).status).toBe("failed");
      expect((await second.listRuns(taskId)).map((r) => r.status)).toEqual(["cancelled"]);
      expect(host.started()).toEqual(["plan"]);
    });

    restartTest("a task that can't carry on fails and saves the reason", async (host) => {
      const first = await host.serve({ crashAt: 'before appendEvent "toStage":"build"' });
      const taskId = await first.start();
      await first.crashed();
      await host.withStore(async (store) => {
        const [frame] = (await store.getTask(taskId))!.scopeStack;
        const [run] = await store.listRunsForTask(taskId);
        const moved = { ...frame!, currentStage: "gone", previousRunId: run!.id };
        await store.updateTask(taskId, { scopeStack: [moved] });
      });

      const second = await host.serve();
      expect(await second.waitForEnd(taskId)).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("'gone' not found"),
      });
    });

    restartTest("tasks stuck since before leases existed recover", async (host) => {
      const first = await host.serve();
      host.hold("check");
      const taskId = await first.start();
      await host.waitForStage("check");
      await first.crash();
      host.release("check");
      await host.withStore(async (store) => {
        const task = (await store.getTask(taskId))!;
        const scopeStack = task.scopeStack.map(({ previousRunId: _new, ...frame }) => frame);
        // Any status but "running" clears the lease, which earlier versions never set.
        await store.updateTask(taskId, { status: "queued" });
        await store.updateTask(taskId, { status: "running", scopeStack });
      });

      const second = await host.serve();
      await approveAndExpectOnePr(host, second, taskId);
      expect(host.started()).toEqual(["plan", "code", "check", "check", "review", "ship"]);
    });

    restartTest("an API-only server leaves the task for a worker", async (host) => {
      const first = await host.serve({ mode: "api" });
      host.hold("plan");
      const taskId = await first.start();
      await host.waitForStage("plan");
      await first.stop();
      host.release("plan");

      const api = await host.serve({ mode: "api" });
      await Bun.sleep(1500);
      expect((await api.getTask(taskId)).task.status).toBe("running");
      expect(host.started()).toEqual(["plan"]);
      await host.serve({ mode: "worker" });
      await approveAndExpectOnePr(host, api, taskId);
    });

    if (database === "postgres") {
      restartTest("another server never takes a task that is still being worked on", async (host) => {
        const first = await host.serve();
        await host.serve();
        await host.serve();
        host.hold("code");
        const taskId = await first.start();
        await host.waitForStage("code");
        await Bun.sleep(LEASE_SEC * 1000 * 2.5);
        host.release("code");
        await approveAndExpectOnePr(host, first, taskId);
        expect(host.started()).toEqual(ALL_STAGES);
      });

      restartTest("two servers never both take over a crashed one's task", async (host) => {
        const first = await host.serve();
        host.hold("code");
        const taskIds = await Promise.all([first.start(), first.start(), first.start()]);
        await host.waitForStage("code", 3);
        await first.crash();
        host.release("code");

        const [second] = await Promise.all([host.serve(), host.serve()]);
        for (const taskId of taskIds) {
          await second!.answer(await second!.waitForGate(taskId), "approved");
          expect((await second!.waitForEnd(taskId)).status).toBe("completed");
          expect(host.pushedWork(taskId)).toEqual(ALL_STAGES);
        }
        expect(host.forge.opened).toHaveLength(3);
        expect(host.started().filter((stage) => stage === "code")).toHaveLength(6);
      });

      restartTest("a server that froze gives up a task another one took over", async (host) => {
        const first = await host.serve();
        host.hold("code");
        const taskId = await first.start();
        await host.waitForStage("code");
        first.pause();
        const second = await host.serve();
        await host.waitForStage("code", 2);
        host.release("code");
        const gate = await second.waitForGate(taskId);
        first.resume();
        await Bun.sleep(LEASE_SEC * 1000);

        expect(host.started()).toEqual(["plan", "code", "code", "check", "review"]);
        const [, frozen] = await second.listRuns(taskId);
        expect(frozen).toMatchObject({ status: "failed", errorCode: "SERVER_STOPPED" });
        await second.answer(gate, "approved");
        await expectOnePr(host, second, taskId);
      });
    }
  },
);

test.skipIf(!DOCKER_IMAGE)(
  "an interrupted agent's container is removed before the stage starts again",
  async () => {
    const listContainers = (runId: string) =>
      Bun.spawnSync(["docker", "ps", "-q", "--filter", `label=specfoundry.run=${runId}`])
        .stdout.toString()
        .trim();
    const host = await createHost("sqlite", "docker");
    const first = await host.serve();
    const taskId = await first.start();
    const interrupted = await waitFor("the container", async () => {
      const [run] = await first.listRuns(taskId);
      return run && listContainers(run.id) !== "" && run;
    });
    await first.stop();
    expect(listContainers(interrupted.id)).not.toBe("");

    const second = await host.serve();
    const retry = await waitFor("the second attempt", async () => {
      const run = (await second.listRuns(taskId))[1];
      return run && listContainers(run.id) !== "" && run;
    });
    expect(listContainers(interrupted.id)).toBe("");
    cleanups.push(() => Bun.spawnSync(["docker", "rm", "-f", listContainers(retry.id)]));
  },
  TEST_TIMEOUT_MS,
);
