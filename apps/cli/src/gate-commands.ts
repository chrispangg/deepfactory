import type { GateRecord, TaskRecord, UserQuestionRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  csvValues,
  factoryReferenceFromFlags,
  flagString,
  listAccessibleFactories,
  mutateWithIdempotency,
  printNextCommands,
  request,
  resolveFactory,
  withJson,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { COMMAND } from "./names.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { emitNotice, isJsonOutput } from "./output.ts";
import { RefusedError, UnavailableError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

const GATE_STATUSES = new Set(["open", "answered", "expired", "all"]);

interface EnrichedGate {
  gate: GateRecord;
  taskPrompt?: string;
  taskStatus?: string;
  stageOutput?: string;
}

function flattenGate(entry: EnrichedGate): Record<string, unknown> {
  return {
    ...entry.gate,
    ...(entry.taskPrompt ? { taskPrompt: entry.taskPrompt } : {}),
    ...(entry.taskStatus ? { taskStatus: entry.taskStatus } : {}),
    ...(entry.stageOutput !== undefined ? { stageOutput: entry.stageOutput } : {}),
  };
}

function textGateLine(entry: EnrichedGate): string {
  const gate = entry.gate;
  return `${gate.id} | task=${gate.blueprintRunId} | run=${gate.runId} | stage=${gate.stageName} | gate=${gate.gateName} | ${cleanText(gate.prompt)}\n`;
}

async function remoteGateList(ctx: RemoteContext): Promise<number> {
  const statusFlag = flagString(ctx.flags, "status");
  if (ctx.flags.status === true || ctx.flags.status === "") {
    throw new CliError("--status needs a value: open, answered, expired, or all.", 1, "bad_input");
  }
  const statuses = statusFlag ? csvValues(ctx.flags, "status") : undefined;
  for (const status of statuses ?? []) {
    if (!GATE_STATUSES.has(status)) {
      throw new CliError("--status must be one of: open, answered, expired, all.", 1, "bad_input");
    }
  }
  const task = flagString(ctx.flags, "task");
  if (ctx.flags.task === true || ctx.flags.task === "") {
    throw new CliError("--task needs a task ID or DF-N key.", 1, "bad_input");
  }
  const run = flagString(ctx.flags, "run");
  if (ctx.flags.run === true || ctx.flags.run === "") {
    throw new CliError("--run needs a run ID.", 1, "bad_input");
  }
  const explicitFactory = factoryReferenceFromFlags(ctx) !== undefined;
  let factoryId: string | undefined;
  if (explicitFactory) {
    factoryId = (await resolveFactory(ctx)).factory.id;
  } else if (task) {
    // A DF-N key only names one task when the factory is known; server resolves ids directly.
    const factories = await listAccessibleFactories(ctx);
    if (factories.length === 1) factoryId = factories[0]!.factory.id;
    else if (factories.length > 1 && /^DF-\d+$/i.test(task)) {
      throw new CliError(
        `Task key '${task}' is only unique inside a Factory; pass --factory <id|name>. Accessible factories: ${factories
          .map((entry) => entry.factory.id)
          .join(", ")}.`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} factory list` },
      );
    }
  }
  const cursor = parseCursorFlags(ctx.flags, 50, 200);
  const qs = new URLSearchParams();
  qs.set("status", statuses?.length ? statuses.join(",") : "open");
  if (factoryId) qs.set("factoryId", factoryId);
  if (task) qs.set("taskId", task);
  if (run) qs.set("runId", run);
  if (cursor.limit !== undefined) qs.set("limit", String(cursor.limit));
  if (cursor.cursor) qs.set("cursor", cursor.cursor);
  const data = await request<{ gates?: EnrichedGate[]; nextCursor?: string }>(
    ctx,
    `/api/gates?${qs.toString()}`,
    { nextCommand: `${COMMAND} gate list${factoryId ? ` --factory ${factoryId}` : ""}` },
  );
  const entries = data.gates ?? [];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(entries.map(flattenGate), null, 2)}\n`);
  } else if (entries.length === 0) {
    ctx.io.stdout("No open gates.\n");
  } else {
    for (const entry of entries) {
      ctx.io.stdout(textGateLine(entry));
      ctx.io.stdout(
        `  Answer: ${COMMAND} gate respond ${entry.gate.id}${factoryId ? ` --factory ${factoryId}` : ""} --answer <value>\n`,
      );
    }
  }
  emitMoreResultsNotice(
    ctx.io,
    ctx.flags,
    data.nextCursor,
    `${COMMAND} gate list${factoryId ? ` --factory ${factoryId}` : ""}`,
  );
  return 0;
}

async function remoteGateRespond(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length > 1) {
    throw new CliError(
      `Usage: ${COMMAND} gate respond [<gate-id>] --answer <value> [--note <text>] [--factory <id|name>] [--json]`,
      1,
      "bad_input",
    );
  }
  let gateId = positional[0]?.trim();
  const answer = flagString(ctx.flags, "answer");
  if (ctx.flags.answer === true || ctx.flags.answer === "") {
    throw new CliError("--answer needs a value.", 1, "bad_input");
  }
  if (!answer || !answer.trim()) {
    throw new CliError(
      `--answer <value> is required. Example: ${COMMAND} gate respond <gate-id> --answer approved`,
      1,
      "bad_input",
    );
  }
  const note = flagString(ctx.flags, "note");
  if (ctx.flags.note === true || ctx.flags.note === "") {
    throw new CliError("--note needs a value.", 1, "bad_input");
  }
  const by = flagString(ctx.flags, "by");
  if (ctx.flags.by === true || ctx.flags.by === "") {
    throw new CliError("--by needs a value.", 1, "bad_input");
  }
  let factoryId: string | undefined;
  if (factoryReferenceFromFlags(ctx) !== undefined) {
    factoryId = (await resolveFactory(ctx)).factory.id;
  }
  if (!gateId) {
    const qs = new URLSearchParams({ status: "open", limit: "200" });
    if (factoryId) qs.set("factoryId", factoryId);
    const data = await request<{ gates?: EnrichedGate[] }>(
      ctx,
      `/api/gates?${qs.toString()}`,
      { nextCommand: `${COMMAND} gate list` },
    );
    const gates = data.gates ?? [];
    if (gates.length === 0) {
      throw new CliError(
        `No open gates${factoryId ? ` in factory ${factoryId}` : ""} to answer.`,
        1,
        "not_found",
        { nextCommand: `${COMMAND} gate list${factoryId ? ` --factory ${factoryId}` : ""}` },
      );
    }
    if (gates.length > 1) {
      throw new CliError(
        `${gates.length} gates are open; pass a gate ID:\n${gates
          .map((entry) => `  ${entry.gate.id} (${entry.gate.stageName}/${entry.gate.gateName})`)
          .join("\n")}`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} gate list${factoryId ? ` --factory ${factoryId}` : ""}` },
      );
    }
    gateId = gates[0]!.gate.id;
  }
  const body: Record<string, unknown> = { answer: answer.trim() };
  if (note !== undefined) body.note = note;
  if (by !== undefined) body.answeredBy = by;
  const { result } = await mutateWithIdempotency<{ gate?: GateRecord }>(ctx, {
    path: `/api/gates/${encodeURIComponent(gateId)}/respond?sync=false`,
    body,
    checkCommand: `${COMMAND} gate list --status all`,
    nextCommand: `${COMMAND} gate list`,
  });
  const gate = result.gate;
  const nextRunId = gate?.blueprintRunId;
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  ctx.io.stdout(`Answered gate ${gateId} with '${answer.trim()}'${note ? ` (note: ${cleanText(note)})` : ""}.\n`);
  const nextCommands: string[] = [];
  if (nextRunId) nextCommands.push(`${COMMAND} runs follow ${nextRunId}`);
  nextCommands.push(`${COMMAND} gate list${factoryId ? ` --factory ${factoryId}` : ""}`);
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

export async function runRemoteGateCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  const [subcommand, ...rest] = positional;
  if (subcommand !== "list" && subcommand !== "respond") {
    throw new CliError(
      `Usage: ${COMMAND} gate <list|respond> ...\n       ${COMMAND} gate --help`,
      1,
      "bad_input",
    );
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  if (subcommand === "list") return remoteGateList(ctx);
  return remoteGateRespond(ctx, rest);
}

function noticePartial(ctx: RemoteContext, endpoint: string, message: string): void {
  if (isJsonOutput(ctx.flags)) {
    emitNotice(ctx.io, { notice: "partial", endpoint, message });
  } else {
    ctx.io.stderr(`Notice: ${endpoint} unavailable (${message}); showing other items.\n`);
  }
}

async function optional<T>(
  ctx: RemoteContext,
  endpoint: string,
  load: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof RefusedError && (err.status === 404 || err.status === 501)) {
      noticePartial(ctx, endpoint, err.message);
      return fallback;
    }
    if (err instanceof UnavailableError) throw err;
    throw err;
  }
}

export async function runInboxCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length > 0) {
    throw new CliError(`Usage: ${COMMAND} inbox [--factory <id|name>] [--json]`, 1, "bad_input");
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  let factories: Array<{ id: string; name: string }>;
  const explicit = factoryReferenceFromFlags(ctx) !== undefined;
  if (explicit) {
    const { factory } = await resolveFactory(ctx);
    factories = [{ id: factory.id, name: factory.name }];
  } else {
    const entries = await listAccessibleFactories(ctx);
    factories = entries.map((entry) => ({ id: entry.factory.id, name: entry.factory.name }));
    if (factories.length === 0) {
      throw new CliError(
        `No factories are accessible with this key. Create one: ${COMMAND} factory create --name <name>`,
        1,
        "not_found",
        { nextCommand: `${COMMAND} factory list` },
      );
    }
  }
  const singleFactoryId = factories.length === 1 ? factories[0]!.id : undefined;

  const gateQs = new URLSearchParams({ status: "open", limit: "200" });
  if (singleFactoryId) gateQs.set("factoryId", singleFactoryId);
  const gatesResult = await optional<{ gates?: EnrichedGate[] }>(
    ctx,
    "GET /api/gates",
    () =>
      request<{ gates?: EnrichedGate[] }>(ctx, `/api/gates?${gateQs.toString()}`, {
        nextCommand: `${COMMAND} gate list`,
      }),
    { gates: [] },
  );
  const questionQs = new URLSearchParams({ status: "open" });
  if (singleFactoryId) questionQs.set("factoryId", singleFactoryId);
  const questionsResult = await optional<{ questions?: UserQuestionRecord[] }>(
    ctx,
    "GET /api/questions",
    () =>
      request<{ questions?: UserQuestionRecord[] }>(ctx, `/api/questions?${questionQs.toString()}`, {
        nextCommand: `${COMMAND} inbox`,
      }),
    { questions: [] },
  );

  const items: Array<Record<string, unknown> & { _rank: number; _time: string }> = [];

  for (const entry of gatesResult.gates ?? []) {
    const gate = entry.gate;
    items.push({
      kind: "gate",
      id: gate.id,
      status: gate.status,
      ...(singleFactoryId ? { factoryId: singleFactoryId } : {}),
      blueprintRunId: gate.blueprintRunId,
      runId: gate.runId,
      stageName: gate.stageName,
      gateName: gate.gateName,
      prompt: gate.prompt,
      ...(entry.taskStatus ? { taskStatus: entry.taskStatus } : {}),
      ...(entry.taskPrompt ? { taskPrompt: entry.taskPrompt } : {}),
      createdAt: gate.createdAt,
      nextCommand: `${COMMAND} gate respond ${gate.id}${singleFactoryId ? ` --factory ${singleFactoryId}` : ""} --answer <value>`,
      _rank: 0,
      _time: gate.createdAt,
    });
  }
  for (const question of questionsResult.questions ?? []) {
    const prompt =
      question.questions?.map((q) => q.header ?? q.question).join("; ") ??
      "Agent question";
    items.push({
      kind: "question",
      id: question.id,
      status: question.status,
      ...(question.factoryId ? { factoryId: question.factoryId } : singleFactoryId ? { factoryId: singleFactoryId } : {}),
      ...(question.runId ? { runId: question.runId } : {}),
      ...(question.blueprintRunId ? { blueprintRunId: question.blueprintRunId } : {}),
      prompt,
      createdAt: question.createdAt,
      nextCommand: question.runId
        ? `${COMMAND} runs show ${question.runId}`
        : `${COMMAND} runs list`,
      _rank: 1,
      _time: question.createdAt,
    });
  }

  for (const factory of factories) {
    const taskQs = new URLSearchParams({ status: "needs_you", limit: "200" });
    const tasksResult = await request<{ tasks?: TaskRecord[] }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factory.id)}/tasks?${taskQs.toString()}`,
      { nextCommand: `${COMMAND} task list --factory ${factory.id}` },
    );
    for (const task of tasksResult.tasks ?? []) {
      items.push({
        kind: "task",
        id: task.id,
        taskKey: task.taskKey,
        factoryId: task.factoryId,
        status: task.status,
        priority: task.priority,
        title: task.title,
        updatedAt: task.updatedAt,
        nextCommand: `${COMMAND} task show ${task.taskKey} --factory ${task.factoryId}`,
        _rank: 2,
        _time: task.updatedAt,
      });
    }
  }

  const runQs = new URLSearchParams({ kind: "all", limit: "200" });
  if (singleFactoryId) runQs.set("factoryId", singleFactoryId);
  const runsResult = await request<{ runs?: Record<string, unknown>[] }>(
    ctx,
    `/api/v1/runs?${runQs.toString()}`,
    { nextCommand: `${COMMAND} runs list` },
  );
  const now = Date.now();
  for (const run of runsResult.runs ?? []) {
    const status = String(run.status ?? "");
    const kind = run.kind === "blueprint" ? "blueprint" : "agent";
    const leaseExpiresAt =
      typeof run.leaseExpiresAt === "string" ? Date.parse(run.leaseExpiresAt) : Number.NaN;
    const stalled =
      kind === "agent" &&
      (status === "running" || status === "cancelling") &&
      Number.isFinite(leaseExpiresAt) &&
      leaseExpiresAt < now;
    if (status !== "failed" && !stalled) continue;
    const inputs = (run.inputs && typeof run.inputs === "object" ? run.inputs : {}) as Record<string, unknown>;
    const triggerPayload = (run.triggerPayload && typeof run.triggerPayload === "object"
      ? run.triggerPayload
      : {}) as Record<string, unknown>;
    const title =
      typeof run.title === "string"
        ? run.title
        : typeof run.prompt === "string"
          ? run.prompt.trim().split("\n")[0]?.slice(0, 120)
          : typeof inputs.prompt === "string"
            ? inputs.prompt.trim().split("\n")[0]?.slice(0, 120)
            : undefined;
    const taskId =
      typeof run.taskId === "string"
        ? run.taskId
        : typeof inputs.taskId === "string"
          ? inputs.taskId
          : typeof triggerPayload._taskId === "string"
            ? triggerPayload._taskId
            : undefined;
    items.push({
      kind: "run",
      id: String(run.id ?? ""),
      runKind: kind,
      status: stalled ? "stalled" : status,
      ...(typeof run.factoryId === "string"
        ? { factoryId: run.factoryId }
        : singleFactoryId
          ? { factoryId: singleFactoryId }
          : {}),
      ...(taskId ? { taskId } : {}),
      ...(title ? { title } : {}),
      ...(typeof run.errorMessage === "string" ? { error: run.errorMessage } : {}),
      ...(stalled ? { stalled: true } : {}),
      updatedAt: run.updatedAt ?? run.finishedAt ?? run.startedAt,
      nextCommand:
        kind === "blueprint" && status === "failed"
          ? `${COMMAND} runs retry ${String(run.id)}`
          : `${COMMAND} runs show ${String(run.id)}`,
      _rank: 3,
      _time: String(run.updatedAt ?? run.finishedAt ?? run.startedAt ?? ""),
    });
  }

  items.sort((a, b) => {
    if (a._rank !== b._rank) return a._rank - b._rank;
    const time = b._time.localeCompare(a._time);
    if (time !== 0) return time;
    return String(a.id).localeCompare(String(b.id));
  });
  const output = items.map(({ _rank: _r, _time: _t, ...item }) => item);
  if (withJson(flags)) {
    io.stdout(`${JSON.stringify(output, null, 2)}\n`);
    return 0;
  }
  if (output.length === 0) {
    io.stdout("Nothing needs you.\n");
    return 0;
  }
  for (const item of output) {
    const detail =
      item.kind === "gate"
        ? `${String(item.stageName)}/${String(item.gateName)}: ${cleanText(String(item.prompt ?? ""))}`
        : item.kind === "question"
          ? cleanText(String(item.prompt ?? ""))
          : item.kind === "task"
            ? `${String(item.taskKey ?? "")} ${cleanText(String(item.title ?? ""))}`
            : `${String(item.runKind ?? "run")}:${String(item.error ?? item.title ?? "")}`;
    io.stdout(
      `[${String(item.kind)}] ${String(item.id)} [${String(item.status)}] ${detail}\n  Next: ${String(item.nextCommand)}\n`,
    );
  }
  return 0;
}
