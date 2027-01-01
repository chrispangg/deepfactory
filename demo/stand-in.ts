/**
 * The demo's whole back end, running in the visitor's browser. It answers the app's API calls from
 * `recording.json` and keeps what the visitor does in their tab. It refuses anything it can't
 * answer, so no API call reaches a network. `build.ts` loads it before the app.
 */
import { getAgentModel } from "../apps/web/src/lib/agents";
import type {
  FactoryFilesResponse,
  FactoryResponse,
  RunFactoryResponse,
  RunRecord,
  ScoresResponse,
  SpendAnalyticsResponse,
} from "../apps/web/src/types/api";
import { type Frame, type Recording, type Tape, unpack } from "./recording";

interface VisitorState {
  startedAt: number;
  approvedAt?: number;
  revisedAt?: number;
  note?: string;
  addedAt?: number;
}

/** Plays frames `from` to `to` over `seconds`, whatever pace they were recorded at. */
interface Part {
  from: number;
  to: number;
  start: number;
  seconds: number;
}

interface Playback {
  name: string;
  tape: Tape;
  parts: Part[];
}

const STATE_KEY = "demo:state";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const demoUrl = new URL(".", (document.currentScript as HTMLScriptElement).src);
const realFetch = window.fetch.bind(window);
const loading = realFetch(new URL("recording.json", demoUrl))
  .then((res) => res.json())
  .then((packed) => {
    const recording = unpack(packed);
    // The app remembers these choices, and the demo's request needs a Blueprint and this repo.
    const options = { mode: "blueprint", repo: recording.repo, openPr: false };
    setLocalStorage("deepfactory:run-options", JSON.stringify(options));
    return recording;
  });

/** Browsers can block storage in a page that another site embeds. The app then gets this copy instead. */
function setLocalStorage(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    const values = new Map([[key, value]]);
    const getItem = (name: string) => values.get(name) ?? null;
    const setItem = (name: string, text: string) => void values.set(name, text);
    Object.defineProperty(window, "localStorage", { value: { getItem, setItem } });
  }
}

/** Runs `use` unless the browser blocks storage. Then the demo works, but forgets on reload. */
function session<T>(use: (store: Storage) => T): T | null {
  try {
    return use(window.sessionStorage);
  } catch {
    return null;
  }
}

const state: VisitorState = session((store) => JSON.parse(store.getItem(STATE_KEY) ?? "null")) ?? {
  startedAt: Date.now(),
};
function remember(change: Partial<VisitorState> = {}) {
  Object.assign(state, change);
  session((store) => store.setItem(STATE_KEY, JSON.stringify(state)));
}
remember();

window.addEventListener("demo:start-over", () => {
  session((store) => store.removeItem(STATE_KEY));
  window.location.assign(demoUrl);
});

function getPlaybacks({ tapes }: Recording): Playback[] {
  const { startedAt, approvedAt, revisedAt, addedAt } = state;
  const whole = (name: string, tape: Tape, start: number, seconds: number): Playback => ({
    name,
    tape,
    parts: [{ from: 0, to: tape.frames.length - 1, start, seconds }],
  });

  const tape = revisedAt ? tapes.revised : tapes.approval;
  const stops = [...tape.waits, tape.frames.length - 1];
  const parts: Part[] = [{ from: 0, to: stops[0]!, start: startedAt - 6 * MINUTE, seconds: 40 }];
  if (revisedAt) parts.push({ from: stops[0]! + 1, to: stops[1]!, start: revisedAt, seconds: 6 });
  if (approvedAt) parts.push({ from: stops.at(-2)! + 1, to: stops.at(-1)!, start: approvedAt, seconds: 22 });

  return [
    whole("done", tapes.done, startedAt - 95 * MINUTE, 120),
    whole("working", tapes.working, startedAt - 20 * SECOND, 75),
    { name: "approval", tape, parts },
    ...(addedAt ? [whole("added", tapes.added, addedAt, 24)] : []),
  ];
}

/** When a part began in the recording: just after the frame before it. */
function getOrigin({ frames }: Tape, { from }: Part): number {
  return from > 0 ? frames[from - 1]!.at : Date.parse(frames[0]!.item.task.createdAt);
}

function toVisitorTime(tape: Tape, part: Part, recordedAt: number): number {
  const origin = getOrigin(tape, part);
  const length = Math.max(1, tape.frames[part.to]!.at - origin);
  return part.start + ((recordedAt - origin) / length) * part.seconds * SECOND;
}

const shown = new Map<string, { key: string; frame: Frame }>();

/** The frame a visitor should see now, with its times moved to theirs. */
function getFrame({ name, tape, parts }: Playback): Frame {
  const now = Date.now();
  let index = 0;
  for (const part of parts) {
    for (let i = part.from; i <= part.to; i++) {
      if (toVisitorTime(tape, part, tape.frames[i]!.at) <= now) index = i;
    }
  }
  const key = JSON.stringify([index, parts]);
  const last = shown.get(name);
  if (last?.key === key) return last.frame;

  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  let text = JSON.stringify(tape.frames[index])
    .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (time) => {
      const at = Date.parse(time);
      const part = parts.findLast((p) => at >= getOrigin(tape, p)) ?? parts[0]!;
      return new Date(toVisitorTime(tape, part, at)).toISOString();
    })
    // The app says a run has stalled once its lease runs out, and nothing here renews one.
    .replaceAll(/"leaseExpiresAt":"[^"]*"/g, `"leaseExpiresAt":"${new Date(now + DAY).toISOString()}"`);
  if (tape.note && state.note) text = text.replaceAll(escape(tape.note), () => escape(state.note!));

  const frame = JSON.parse(text) as Frame;
  shown.set(name, { key, frame });
  return frame;
}

function getScores(frames: Frame[]): ScoresResponse {
  const scores = frames.flatMap(({ item }) =>
    item.scores.map((score) => ({ score, taskPrompt: item.task.prompt })),
  );
  const total = scores.length;
  const passed = scores.filter(({ score }) => score.passed).length;
  const sum = scores.reduce((points, { score }) => points + score.score, 0);
  return {
    scores,
    summary: {
      total,
      passed,
      failed: total - passed,
      passRate: total ? passed / total : null,
      avgScore: total ? sum / total : null,
    },
  };
}

function getSpending(runs: RunRecord[]): SpendAnalyticsResponse {
  const sum = (list: RunRecord[]) => {
    const count = (status: string) => list.filter((run) => run.status === status).length;
    const add = (key: keyof NonNullable<RunRecord["usage"]>) =>
      list.reduce((total, { usage }) => total + (usage?.[key] ?? 0), 0);
    return {
      runs: list.length,
      succeeded: count("succeeded"),
      failed: count("failed"),
      cancelled: count("cancelled"),
      inputTokens: add("inputTokens"),
      outputTokens: add("outputTokens"),
      cachedInputTokens: add("cachedInputTokens"),
      costUsd: add("costUsd"),
    };
  };
  const groupBy = (key: (run: RunRecord) => string) => [...Map.groupBy(runs, key)];
  const { runs: totalRuns, costUsd: totalCostUsd, ...totals } = sum(runs);
  return {
    totals: { ...totals, totalRuns, totalCostUsd },
    byWorker: groupBy((run) => run.workerName).map(([workerName, list]) => ({ workerName, ...sum(list) })),
    byModel: groupBy((run) => getAgentModel(run) ?? "default").map(([model, list]) => ({
      model,
      harnessType: list[0]!.harnessType,
      ...sum(list),
    })),
    byDay: groupBy((run) => run.startedAt.slice(0, 10)).map(([date, list]) => {
      const { inputTokens, outputTokens, ...day } = sum(list);
      return { date, ...day, tokens: inputTokens + outputTokens };
    }),
  };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (error: string) => json({ error }, 409);

function getDemoFactory(recording: Recording, snapshotId: string): RunFactoryResponse | null {
  const factoryResp = recording.shared["/api/factory"] as FactoryResponse | undefined;
  if (!factoryResp) return null;
  const filesResp = recording.shared["/api/v1/factory/files"] as FactoryFilesResponse | undefined;
  const files = filesResp?.files ?? [];
  return {
    snapshotId,
    sourceKind: "server",
    factory: factoryResp.factory,
    blueprintGraph: factoryResp.blueprintGraph,
    files,
    filesAvailable: files.length > 0,
  };
}

function summaryFromFrame(frame: Frame): Record<string, unknown> {
  const { item } = frame;
  const task = item.task;
  const rawTitle = task.prompt.trim().split("\n")[0] ?? task.prompt;
  const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 117)}...` : rawTitle;
  const workerName = task.scopeStack.at(-1)?.scopeWorker;
  return {
    ...task,
    kind: "blueprint",
    title,
    ...(workerName ? { workerName } : {}),
    runsCount: item.runsCount,
    ...(item.activeStage ? { activeStage: item.activeStage } : {}),
    stages: item.stages ?? [],
    agents: item.agents ?? [],
    ...(item.openGate ? { openGate: item.openGate } : {}),
    openGates: item.openGates ?? [],
    scores: item.scores,
    missingScores: item.missingScores ?? [],
    prRefs: item.prRefs ?? [],
    ...(item.prUrl ? { prUrl: item.prUrl } : {}),
  };
}

function read(path: string, search: URLSearchParams, recording: Recording): Response {
  const frames = getPlaybacks(recording).map(getFrame).reverse();
  const runs = frames.flatMap((frame) => frame.runs);
  const kind = search.get("kind");
  switch (path) {
    case "/api/auth/me":
      return json({ authenticated: false, user: null, role: null, authEnabled: false });
    case "/api/gates":
      return json({ gates: frames.flatMap(({ gates }) => gates) });
    case "/api/v1/runs":
      if (kind === "blueprint") {
        return json({ runs: frames.map(summaryFromFrame), blueprints: {} });
      }
      return json({ runs: runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)) });
    case "/api/v1/factories":
      return json({ factories: [] });
    case "/api/v1/admin/audit":
    case "/api/v1/audit":
      return json({ events: [] });
    case "/api/scores":
      return json(getScores(frames));
    case "/api/v1/analytics/spend":
      return json(getSpending(runs));
    case "/api/v1/repo-secrets":
      return json({
        repos: [],
        forges: ["github"],
        repoFactoriesEnabled: false,
        repoFactoriesOffReason: "This is a browser demo.",
      });
  }

  if (/^\/api\/v1\/(factories|organizations)\/[^/]+\/audit$/.test(path)) {
    return json({ events: [] });
  }

  const [, runId = "", part] = /^\/api\/v1\/runs\/([^/]+)(?:\/(diff|files|events|factory))?$/.exec(path) ?? [];
  const blueprint = frames.find(({ item }) => item.task.id === runId);
  if (blueprint) {
    if (part === "factory") {
      const payload = getDemoFactory(recording, blueprint.item.task.snapshotId);
      return payload ? json(payload) : json({ error: "Not in this demo." }, 404);
    }
    if (part) return json({ error: "Not in this demo." }, 404);
    const { task, ...rest } = blueprint.detail;
    return json({ ...rest, kind: "blueprint", run: { ...task, kind: "blueprint" } });
  }

  const owner = frames.find(({ steps }) => runId in steps);
  if (owner) {
    if (part === "diff") return json(owner.diffs[runId]);
    if (part === "files") return json(owner.files[runId]);
    if (part === "events") return json({ events: owner.detail.events.filter((event) => event.runId === runId) });
    if (part === "factory") {
      const payload = getDemoFactory(recording, owner.item.task.snapshotId);
      return payload ? json(payload) : json({ error: "Not in this demo." }, 404);
    }
    return json(owner.steps[runId]);
  }

  return path in recording.shared ? json(recording.shared[path]) : json({ error: "Not in this demo." }, 404);
}

function write(path: string, body: Record<string, unknown>, recording: Recording): Response {
  const { added } = recording.tapes;
  if (/^\/api\/gates\/[^/]+\/respond$/.test(path)) {
    if (body.answer === "approved") {
      remember({ approvedAt: Date.now() });
      return json({ ok: true });
    }
    if (state.revisedAt) return refuse("This demo takes one round of changes. Approve the plan to carry on.");
    remember({ revisedAt: Date.now(), note: String(body.note ?? "") });
    return json({ ok: true });
  }

  const isCanonicalRun = path === "/api/v1/runs";
  const isLegacyTask = path === "/api/tasks";
  if ((isCanonicalRun || isLegacyTask) && String(body.prompt).trim() !== added.prompt) {
    return refuse(`There's no agent behind this demo, so it can only run "${added.prompt}" as a Blueprint.`);
  }
  if (isCanonicalRun || isLegacyTask) {
    if (state.addedAt) return refuse("You already started this one. Choose Start over to run it again.");
    remember({ addedAt: Date.now() });
    const task = getFrame(getPlaybacks(recording).at(-1)!).item.task;
    return isCanonicalRun ? json({ run: { ...task, kind: "blueprint" }, kind: "blueprint" }) : json({ task });
  }

  return refuse("There's no agent behind this demo. This works once you run it on your own server.");
}

window.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const { origin, pathname, searchParams } = new URL(request.url);
  if (origin !== window.location.origin || !/^\/(api|webhooks)\//.test(pathname)) return realFetch(input, init);
  // The search index of the docs is a file, which the build puts under `/demo` with everything else.
  if (pathname === "/api/search") return realFetch(new URL("api/search", demoUrl));
  const recording = await loading;
  if (request.method === "GET") return read(pathname, searchParams, recording);
  const body = await request.json().catch(() => ({}));
  return write(pathname, body as Record<string, unknown>, recording);
}, window.fetch);

/** Tells the app that a task changed each time its recording reaches another frame. */
class RecordedEvents extends EventTarget {
  #timer: number | undefined;
  #isClosed = false;

  constructor() {
    super();
    void this.#play();
  }

  async #play() {
    const recording = await loading;
    if (this.#isClosed) return;
    this.#send("connected", {});
    const seen = new Map(getPlaybacks(recording).map((playback) => [playback.name, getFrame(playback)]));
    this.#timer = window.setInterval(() => {
      for (const playback of getPlaybacks(recording)) {
        const frame = getFrame(playback);
        if (seen.get(playback.name) === frame) continue;
        seen.set(playback.name, frame);
        this.#send("blueprint_run_updated", { blueprintRunId: frame.item.task.id, payload: frame.item.task });
      }
    }, 250);
  }

  #send(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }

  close() {
    this.#isClosed = true;
    window.clearInterval(this.#timer);
  }
}
window.EventSource = RecordedEvents as unknown as typeof EventSource;
