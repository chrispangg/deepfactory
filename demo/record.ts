/**
 * Makes `recording.json`: runs a real server on `shop/` and saves what its API says as work goes on.
 *
 *   bun run demo:record                       the scripted agent, with no API key
 *   bun run demo:record --agent claude-code   a real agent, with your key and at your cost
 */
import "../test/setup";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type {
  EnrichedGate,
  FactoryResponse,
  RunRecord,
  BlueprintRunDetailResponse,
  BlueprintRunListItem,
  BlueprintRunRecord,
} from "../apps/web/src/types/api";
import { type Frame, pack, type Recording, type Tape } from "./recording";

/** The app shows this name as it is. */
const SCRIPTED = "Scripted agent";
const AGENT_NAMES: Record<string, string> = {
  [SCRIPTED]: "a scripted agent",
  "claude-code": "Claude Code",
  codex: "Codex",
};
const SHARED_PATHS = [
  "/api/health",
  "/api/factory",
  "/api/v1/factory/files",
  "/api/v1/benchmarks",
  "/api/v1/webhooks/deliveries",
];
const FIX_DISCOUNT = "Stop a discount code being used twice on one cart";
const NOTE = "Tell the shopper why it was refused.";

interface Answer {
  answer: "approved" | "revise";
  note?: string;
}

function freePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  void server.stop(true);
  return port!;
}

export async function record({ agent = SCRIPTED, pace = 700 } = {}): Promise<Recording> {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-demo-"));
  const shop = join(dir, "shop");
  cpSync(join(import.meta.dir, "shop"), shop, { recursive: true });
  const author = ["-c", "user.name=Demo", "-c", "user.email=demo@example.com"];
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], [...author, "commit", "-qm", "Storefront"]]) {
    const { success, stderr } = Bun.spawnSync(["git", ...args], { cwd: shop });
    if (!success) throw new Error(stderr.toString());
  }

  const runtime = join(dir, "runtime.yaml");
  writeFileSync(
    runtime,
    JSON.stringify({
      state: { provider: "sqlite", path: join(dir, "state.db") },
      artifacts: { provider: "local-fs", root: join(dir, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: "local" },
      harnesses: {
        custom: [
          {
            type: SCRIPTED,
            binary: process.execPath,
            argsTemplate: [join(import.meta.dir, "agent.ts"), "{{prompt}}"],
            env: { DEMO_PACE: String(pace) },
          },
        ],
      },
    }),
  );
  const port = freePort();
  const server = Bun.spawn(
    [
      ...[process.execPath, "run", "apps/cli/src/index.ts", "serve", join(shop, "factory")],
      ...["--runtime", runtime, "--harness", agent, "--host", "127.0.0.1", "--port", String(port)],
    ],
    {
      cwd: resolve(import.meta.dir, ".."),
      // Without a key, approval conditions are judged by matching words, so every recording is alike.
      env: {
        ...process.env,
        DEEPFACTORY_AUTH_ENABLED: "false",
        ...(agent === SCRIPTED && { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }),
      },
      stdout: "ignore",
      stderr: "inherit",
    },
  );

  async function call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { "content-type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  function summaryToItem(summary: Record<string, unknown>): BlueprintRunListItem {
    const {
      kind: _kind,
      title: _title,
      taskId: _taskId,
      prUrl,
      prRefs,
      currentStage: _currentStage,
      runsCount,
      activeStage,
      stages,
      agents,
      openGate,
      openGates,
      scores,
      missingScores,
      ...record
    } = summary as Record<string, any>;
    const task = {
      ...record,
      kind: "blueprint",
      ...(typeof prUrl === "string" ? { prUrl } : {}),
      ...(Array.isArray(prRefs) ? { prRefs } : {}),
    } as BlueprintRunRecord;
    return {
      task,
      runsCount: typeof runsCount === "number" ? runsCount : 0,
      ...(typeof activeStage === "string" ? { activeStage } : {}),
      ...(Array.isArray(stages) ? { stages } : {}),
      ...(Array.isArray(agents) ? { agents } : {}),
      ...(openGate && typeof openGate === "object" ? { openGate } : {}),
      ...(Array.isArray(openGates) ? { openGates } : {}),
      scores: Array.isArray(scores) ? scores : [],
      ...(Array.isArray(missingScores) ? { missingScores } : {}),
      ...(typeof prUrl === "string" ? { prUrl } : {}),
      ...(Array.isArray(prRefs) ? { prRefs } : {}),
    } as BlueprintRunListItem;
  }

  async function look(taskId: string): Promise<Frame> {
    const [{ runs: summaries }, rawDetail, { gates }] = await Promise.all([
      call<{ runs: Array<Record<string, unknown>> }>("/api/v1/runs?kind=blueprint"),
      call<Record<string, unknown> & { run: BlueprintRunRecord }>(`/api/v1/runs/${taskId}`),
      call<{ gates: EnrichedGate[] }>("/api/gates"),
    ]);
    const { run: task, ...rest } = rawDetail;
    const detail = { ...rest, kind: "blueprint", task } as unknown as BlueprintRunDetailResponse;
    const item = summaryToItem(summaries.find((summary) => summary.id === taskId)!);
    const own = detail.runs;
    const ofEachRun = async <T>(part: string) =>
      Object.fromEntries(
        await Promise.all(own.map(async ({ id }) => [id, await call<T>(`/api/v1/runs/${id}${part}`)] as const)),
      );
    return {
      at: Date.now(),
      item,
      detail,
      gates: gates.filter(({ gate }) => gate.blueprintRunId === taskId),
      runs: own,
      steps: await ofEachRun(""),
      diffs: await ofEachRun("/diff"),
      files: await ofEachRun("/files"),
    };
  }

  /** Numbers the random IDs in the order they appear, and hides this machine's paths. */
  function tidy(frames: Frame[], name: string): Frame[] {
    const ids = new Map<string, string>();
    const repoRoot = resolve(import.meta.dir, "..");
    const text = JSON.stringify(frames)
      .replaceAll(/\b(task|run|gate|msg|snap)-[0-9a-f]{8}\b/g, (id, kind: string) => {
        if (!ids.has(id)) ids.set(id, `${kind}-${name}-${ids.size + 1}`);
        return ids.get(id)!;
      })
      .replaceAll(dir, "/demo")
      .replaceAll(repoRoot, "");
    return JSON.parse(text) as Frame[];
  }

  async function run(name: string, prompt: string, answers: Answer[] = []): Promise<Tape> {
    const { factory } = await call<FactoryResponse>("/api/factory");
    const { owner, name: repo } = factory.repositories[0]!;
    const { run: task } = await call<{ run: BlueprintRunRecord }>("/api/v1/runs", {
      kind: "blueprint",
      prompt,
      repo: { cloneUrl: shop, owner, name: repo, baseBranch: "main", codeForge: "github", autoCreatePr: false },
      triggerSource: "web",
    });
    const frames: Frame[] = [];
    const waits: number[] = [];
    const left = [...answers];
    let last = "";
    for (;;) {
      const frame = await look(task.id);
      const { status } = frame.item.task;
      const state = JSON.stringify([
        status,
        frame.detail.events.length,
        frame.runs.map((r) => [r.status, r.workspaceSnapshotKey]),
        frame.gates.length,
      ]);
      if (state !== last) frames.push(frame);
      last = state;

      if (status === "completed") break;
      if (status === "failed" || status === "cancelled") throw new Error(`"${prompt}" ended as ${status}.`);
      const gate = frame.gates[0]?.gate;
      if (gate) {
        const answer = left.shift();
        if (!answer) throw new Error(`"${prompt}" asked for an approval that the demo doesn't expect.`);
        waits.push(frames.length - 1);
        // The server answers this only once the task stops again, so it can't be waited for.
        call(`/api/gates/${gate.id}/respond`, answer).catch(() => {});
        while ((await look(task.id)).gates.some((open) => open.gate.id === gate.id)) await Bun.sleep(20);
      }
      await Bun.sleep(40);
    }
    if (left.length > 0) throw new Error(`"${prompt}" finished without asking for approval.`);
    const note = answers.find((answer) => answer.note)?.note;
    return { prompt, waits, frames: tidy(frames, name), ...(note && { note }) };
  }

  try {
    for (let tries = 0; ; tries++) {
      if (await call("/api/health").catch(() => null)) break;
      if (tries === 150) throw new Error("The server didn't start.");
      await Bun.sleep(100);
    }
    const { factory } = await call<FactoryResponse>("/api/factory");
    const shared: Recording["shared"] = {};
    for (const path of SHARED_PATHS) {
      shared[path] = JSON.parse(JSON.stringify(await call(path)).replaceAll(dir, "/demo"));
    }
    const { owner, name } = factory.repositories[0]!;
    return {
      agent: AGENT_NAMES[agent] ?? agent,
      repo: `${owner}/${name}`,
      shared,
      tapes: {
        done: await run("done", "Refuse more than 99 of one item"),
        working: await run("working", "Show how much a discount saves"),
        approval: await run("approval", FIX_DISCOUNT, [{ answer: "approved" }]),
        // Named like the one above, so a visitor's page keeps its address when they ask for a change.
        revised: await run("approval", FIX_DISCOUNT, [{ answer: "revise", note: NOTE }, { answer: "approved" }]),
        added: await run("added", "Let shoppers remove an item from the cart"),
      },
    };
  } finally {
    server.kill();
    await server.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { agent: { type: "string" } } });
  const recording = await record(values);
  await Bun.write(join(import.meta.dir, "recording.json"), pack(recording));
  for (const [name, { frames, waits }] of Object.entries(recording.tapes)) {
    console.log(`${name}: ${frames.length} frames, ${waits.length} approvals`);
  }
}
