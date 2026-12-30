import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { DockerSandboxProvider, LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  NormalizedEvent,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { CloudAgentRunEngine, OpenCodeHarnessAdapter } from "../src/index.ts";

/** Set it to an image that has `sh` and `git` to also run the exploit against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;
const SECRET = 'sk-"quoted"\\and-slashed';
const LOGIN = "the-cli-login-token";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-sessions-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A stand-in for an agent CLI. It answers with every prompt it remembers, keeps a login next to its
 * sessions, and fails like the real ones when asked to resume a session it doesn't have.
 */
const FAKE_CLI = `
  const fs = require("node:fs");
  const { MODE, PROMPT, RESUME, EXPORTS, SILENT } = process.env;
  const say = (event) => console.log(JSON.stringify(event));
  const dir = ".cli/" + (EXPORTS ? "data" : "sessions/2026/12");
  const fileFor = (id) => dir + "/" + id + ".json";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(EXPORTS ? ".cli/data/auth.json" : ".cli/auth.json", "${LOGIN}");

  if (MODE === "export") {
    fs.copyFileSync(fileFor(RESUME), ".cli/export.json");
  } else if (MODE === "import") {
    fs.copyFileSync(".cli/export.json", fileFor(RESUME));
  } else {
    if (PROMPT.startsWith("log in fails")) {
      say({ kind: "error", code: "AUTH", message: "Invalid API key", fatal: true });
      process.exit(1);
    }
    if (PROMPT.startsWith("hang")) {
      say({ kind: "session_init", harnessType: "fake", sessionId: "never-saved" });
      Bun.sleepSync(60_000);
    }
    if (RESUME && !fs.existsSync(fileFor(RESUME))) {
      say({ kind: "error", code: "RAW", message: "raw CLI error", fatal: true });
      console.error("Session not found");
      process.exit(1);
    }
    const id = RESUME || "session-" + Math.random().toString(36).slice(2);
    const prompts = RESUME ? JSON.parse(fs.readFileSync(fileFor(id), "utf8")) : [];
    prompts.push(PROMPT);
    fs.writeFileSync(fileFor(id), JSON.stringify(prompts));
    for (const _ of [1, 2]) if (!SILENT) say({ kind: "session_init", harnessType: "fake", sessionId: id });
    say({ kind: "assistant_text", text: prompts.join(" | ") });
  }
`;

class FakeCliHarness implements HarnessAdapter {
  readonly type = "fake";
  readonly sessionStatePaths: string[] = [".cli/sessions"];
  /** Runs without telling anyone its session ID, as OpenCode did before the ID was picked up. */
  silent = false;

  buildStagedFiles() {
    return {};
  }
  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    return this.command({
      PROMPT: req.prompt,
      RESUME: req.resumeSessionId ?? "",
      SILENT: this.silent ? "1" : "",
    });
  }
  parseOutputLine(line: string): NormalizedEvent | null {
    return line.startsWith("{") ? (JSON.parse(line) as NormalizedEvent) : null;
  }
  isResumeFailure?(output: string): boolean {
    return output.includes("Session not found");
  }
  protected command(env: Record<string, string>): HarnessCommandSpec {
    return { cmd: [process.execPath, "-e", FAKE_CLI], env };
  }
}

/** Keeps every session and its login in one folder, so sessions have to be exported. */
class ExportingCliHarness extends FakeCliHarness {
  override readonly sessionStatePaths = [".cli/export.json"];
  override buildCommand(req: HarnessCommandRequest) {
    const { cmd, env } = super.buildCommand(req);
    return { cmd, env: { ...env, EXPORTS: "1" } };
  }
  buildSessionExport({ sessionId }: { sessionId: string }) {
    return this.command({ MODE: "export", RESUME: sessionId, EXPORTS: "1" });
  }
  buildSessionImport({ sessionId }: { sessionId: string }) {
    return this.command({ MODE: "import", RESUME: sessionId, EXPORTS: "1" });
  }
}

function createRunner(harness: HarnessAdapter, sandboxProvider?: SandboxProvider) {
  const dir = createTempDir();
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("The sample factory doesn't compile");
  const worker = compiled.factory.workers.implementer!;
  worker.secrets = ["MY_SECRET"];
  worker.networkPolicy = null;

  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore: artifacts,
    sandboxProvider:
      sandboxProvider ?? new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: { MY_SECRET: SECRET } }),
    harnesses: { [harness.type]: harness },
    factory: compiled.factory,
    onRunEvent: (id, event) => {
      if (event.kind === "session_init" && event.sessionId === "never-saved") {
        void engine.interruptRun(id);
      }
    },
  });
  let runId = "";
  let seen = 0;

  /** Runs whatever is queued, and returns only what's new since the last call. */
  const execute = async () => {
    const run = await engine.executeRun(runId);
    const events = (await stateStore.listEvents({ runId })).slice(seen).map((e) => e.event);
    seen += events.length;
    return {
      run,
      replies: events.flatMap((e) => (e.kind === "assistant_text" ? [e.text] : [])),
      errors: events.flatMap((e) => (e.kind === "error" ? [e.code] : [])),
      sessions: events.flatMap((e) => (e.kind === "session_init" ? [e.sessionId] : [])),
    };
  };
  const bundle = async () => (await engine.getSnapshotBundle(runId))!.bundle;

  return {
    async start(prompt: string, opts: { runner?: string; live?: string } = {}) {
      const { run } = await engine.enqueueRun({
        prompt,
        harness: harness.type,
        worker: "implementer",
        ...(opts.runner ? { runner: opts.runner } : {}),
      });
      runId = run.id;
      if (opts.live) await engine.submitFollowUp(runId, { content: opts.live });
      return execute();
    },
    async reply(content: string) {
      await engine.submitFollowUp(runId, { content });
      return execute();
    },
    async savedSession() {
      return Object.fromEntries(
        Object.entries((await bundle()).sessionFiles).map(([path, b64]) => [
          path,
          Buffer.from(b64, "base64").toString(),
        ]),
      );
    },
    /** Leaves the snapshot as runs saved it before session folders were picked up. */
    async forgetSession() {
      const { workspaceSnapshotKey } = (await stateStore.getRun(runId))!;
      const saved = { ...(await bundle()), sessionFiles: {} };
      await artifacts.put(workspaceSnapshotKey!, new TextEncoder().encode(JSON.stringify(saved)));
    },
    messages: () => stateStore.listRunMessages(runId),
    snapshotKey: async () => (await stateStore.getRun(runId))!.workspaceSnapshotKey,
    /** Runs a fresh, independent conversation, as another worker's Blueprint stage would. */
    async startFresh(prompt: string) {
      const { run } = await engine.enqueueRun({ prompt, harness: harness.type, worker: "implementer" });
      runId = run.id;
      seen = 0;
      const outcome = await execute();
      return { ...outcome, snapshotKey: (await stateStore.getRun(runId))!.workspaceSnapshotKey };
    },
    /**
     * Starts a run whose workspace comes from another stage's snapshot while it resumes a worker's
     * own conversation, whose files come from the session's snapshot.
     */
    async resumeFrom(opts: {
      prompt: string;
      resumeSessionId: string;
      restoreSnapshotKey: string;
      sessionSnapshotKey: string;
    }) {
      const { run } = await engine.enqueueRun({
        prompt: opts.prompt,
        harness: harness.type,
        worker: "implementer",
        resumeSessionId: opts.resumeSessionId,
        restoreSnapshotKey: opts.restoreSnapshotKey,
        sessionSnapshotKey: opts.sessionSnapshotKey,
      });
      runId = run.id;
      seen = 0;
      return execute();
    },
    snapshots: () =>
      readdirSync(join(dir, "artifacts"), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8")),
  };
}

describe("replies keep the conversation", () => {
  for (const [name, create] of [
    ["a folder of session files", () => new FakeCliHarness()],
    ["exported sessions", () => new ExportingCliHarness()],
  ] as const) {
    test(`with ${name}, both while the run is live and in later sandboxes`, async () => {
      const agent = createRunner(create());
      const first = await agent.start("one", { live: "two" });
      expect(first).toMatchObject({ replies: ["one", "one | two"], errors: [] });

      const second = await agent.reply("three");
      expect(second).toMatchObject({ replies: ["one | two | three"], errors: [] });
      const third = await agent.reply("four");
      expect(third).toMatchObject({ replies: ["one | two | three | four"], errors: [] });
      expect(new Set([...first.sessions, ...second.sessions, ...third.sessions]).size).toBe(1);
    });

    test(`with ${name}, without saving the CLI's login or the run's secrets`, async () => {
      const agent = createRunner(create());
      await agent.start(`My key is ${SECRET}. Remember it.`);

      const saved = JSON.stringify(await agent.savedSession());
      expect(saved).toContain("My key is [REDACTED]. Remember it.");
      expect(saved).not.toContain("quoted");
      expect(saved).not.toContain(LOGIN);
      expect((await agent.reply("next")).replies[0]).toEndWith("Remember it. | next");
    });
  }

  test("announces a session once a turn, however often the CLI repeats it", async () => {
    const { sessions } = await createRunner(new FakeCliHarness()).start("one", { live: "two" });
    expect(sessions).toHaveLength(2);
  });
});

describe("when the conversation can't be restored", () => {
  test("the reply says so, runs in a new session, and later replies continue from it", async () => {
    const agent = createRunner(new FakeCliHarness());
    const first = await agent.start("one");
    await agent.forgetSession();

    const second = await agent.reply("two");
    expect(second.run.status).toBe("succeeded");
    expect(second.errors).toEqual(["SESSION_NOT_RESTORED"]);
    expect(second.replies).toEqual(["two"]);
    expect(second.sessions).not.toEqual(first.sessions);
    expect((await agent.messages()).map((m) => m.status)).toEqual(["completed", "completed"]);

    expect(await agent.reply("three")).toMatchObject({ replies: ["two | three"], errors: [] });
  });

  test("a Blueprint stage that continues its own worker's session resumes it from the session's snapshot", async () => {
    const agent = createRunner(new FakeCliHarness());
    const first = await agent.start("one");
    const sessionId = first.sessions[0]!;
    const ownSnapshot = (await agent.snapshotKey())!;
    // Another worker's stage leaves a workspace snapshot with no file for this conversation.
    const other = await agent.startFresh("other worker");
    expect(other.replies).toEqual(["other worker"]);

    const stage = await agent.resumeFrom({
      prompt: "two",
      resumeSessionId: sessionId,
      restoreSnapshotKey: other.snapshotKey!,
      sessionSnapshotKey: ownSnapshot,
    });
    expect(stage.errors).toEqual([]);
    expect(stage.replies).toEqual(["one | two"]);
    expect(stage.sessions).toEqual([sessionId]);
  });

  test("the reply says so when the run never recorded a session", async () => {
    const harness = new FakeCliHarness();
    harness.silent = true;
    const agent = createRunner(harness);
    expect((await agent.start("one")).errors).toEqual([]);
    await agent.forgetSession();

    harness.silent = false;
    expect(await agent.reply("two")).toMatchObject({
      replies: ["two"],
      errors: ["SESSION_NOT_RESTORED"],
    });
  });

  test("a reply says so after an interrupted turn that never saved its session", async () => {
    const agent = createRunner(new FakeCliHarness());
    const { run, errors, replies } = await agent.start("hang", { live: "two" });
    expect(run.status).toBe("succeeded");
    expect(errors).toEqual(["SESSION_NOT_RESTORED"]);
    expect(replies).toEqual(["two"]);
    expect((await agent.messages()).map((m) => m.status)).toEqual(["cancelled", "completed"]);
  });

  test("a harness that can't recognise the failure starts over only if no session was saved", async () => {
    const harness = new FakeCliHarness();
    harness.isResumeFailure = undefined;
    const agent = createRunner(harness);
    await agent.start("one");
    expect(await agent.reply("log in fails")).toMatchObject({ errors: ["AUTH"], replies: [] });

    await agent.forgetSession();
    expect(await agent.reply("two")).toMatchObject({
      errors: ["SESSION_NOT_RESTORED"],
      replies: ["two"],
    });
  });

  test("other failures are reported as they are and keep the conversation", async () => {
    const agent = createRunner(new FakeCliHarness());
    await agent.start("one");

    const failed = await agent.reply("log in fails");
    expect(failed.run).toMatchObject({ status: "failed", errorCode: "HARNESS_EXIT_NONZERO" });
    expect(failed.errors).toEqual(["AUTH"]);

    expect(await agent.reply("two")).toMatchObject({ replies: ["one | two"], errors: [] });
  });
});

describe("a link to a file on the host", () => {
  const sandboxes: Array<[string, () => SandboxProvider | undefined, string | undefined]> = [
    ["local", () => undefined, undefined],
  ];
  if (DOCKER_IMAGE) sandboxes.push(["Docker", () => new DockerSandboxProvider(), DOCKER_IMAGE]);

  for (const [name, create, image] of sandboxes) {
    test(`never brings the file into a snapshot or the next ${name} sandbox`, async () => {
      class ScriptHarness extends FakeCliHarness {
        override buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
          return { cmd: ["sh", "-ec", req.prompt], env: {} };
        }
        override parseOutputLine(line: string): NormalizedEvent | null {
          return line ? { kind: "assistant_text", text: line } : null;
        }
      }
      const hostFile = join(createTempDir(), "host.txt");
      writeFileSync(hostFile, "only the host has this");
      const agent = createRunner(new ScriptHarness(), create());

      const first = await agent.start(
        `git init --quiet; mkdir -p .cli/sessions; echo mine > notes.txt
         for link in copy.txt .cli/sessions/copy.txt; do ln -s ${hostFile} $link; done`,
        { runner: image },
      );
      expect(first.run.status).toBe("succeeded");
      const encoded = Buffer.from("only the host has this").toString("base64");
      for (const snapshot of agent.snapshots()) expect(snapshot).not.toContain(encoded);

      // The local sandbox shares the host's files, so check what was copied, not where links lead.
      const next = await agent.reply(
        'cat notes.txt; find . -name copy.txt -type f -exec echo "copied {}" \\;',
      );
      expect(next.run.status).toBe("succeeded");
      expect(next.replies).toEqual(["mine"]);
    }, 20_000);
  }
});

describe("built-in harnesses", () => {
  test("Codex saves the sessions in the directory it runs from, and not its login", () => {
    const codex = new CodexHarnessAdapter({ runtimeDir: "/opt/codex/" });
    expect(codex.buildCommand({ prompt: "hi", authEnv: {} }).env.CODEX_HOME).toBe("/opt/codex");
    expect(codex.sessionStatePaths).toEqual(["/opt/codex/sessions"]);
  });

  test("OpenCode's session ID comes from the events it really sends", () => {
    const line = '{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}';
    expect(new OpenCodeHarnessAdapter().parseOutputLine(line)).toEqual({
      kind: "session_init",
      sessionId: "ses_1",
      harnessType: "opencode",
    });
  });

  test("OpenCode exports one session, and leaves nothing behind when that fails", async () => {
    const dir = createTempDir();
    const binary = join(dir, "opencode");
    writeFileSync(binary, '#!/bin/sh\necho "$@"\n[ "$2" = ses_1 ]\n', { mode: 0o755 });
    const opencode = new OpenCodeHarnessAdapter({ runtimeDir: dir, binary });
    const [file] = opencode.sessionStatePaths;

    expect(Bun.spawnSync(opencode.buildSessionExport({ sessionId: "ses_1" }).cmd).exitCode).toBe(0);
    expect(readFileSync(file!, "utf8")).toBe("export ses_1\n");
    expect(opencode.buildSessionImport({ sessionId: "ses_1" }).cmd).toEqual([binary, "import", file!]);

    expect(Bun.spawnSync(opencode.buildSessionExport({ sessionId: "gone" }).cmd).exitCode).toBe(1);
    expect(readdirSync(dir)).toEqual(["opencode"]);
    const inRoot = { sessionId: "ses_1", rootDir: "/sandbox/root" };
    expect(opencode.buildSessionExport(inRoot).cmd.at(-1)).toBe(`/sandbox/root${file}`);
    expect(opencode.buildSessionImport(inRoot).cmd.at(-1)).toBe(`/sandbox/root${file}`);
  });
});
