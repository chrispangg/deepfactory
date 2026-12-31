import { decodePageCursor, encodePageCursor } from "@deepagentsdk/factory-protocol";
import type { MissingScoreRecord, ScoreRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  csvValues,
  factoryReferenceFromFlags,
  flagString,
  mutateWithIdempotency,
  parseIntegerFlag,
  printNextCommands,
  rejectBooleanValue,
  request,
  resolveFactory,
  textFromFlagOrFile,
  withJson,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { follow } from "./follow.ts";
import { COMMAND } from "./names.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { formatNormalizedEvent, formatRunScores } from "./run-format.ts";
import { providedIdempotencyKey } from "./safety.ts";
import { RefusedError } from "./server-api.ts";
import { cleanText } from "./servers.ts";
import { buildStartSpec, type StartSpec } from "./task-commands.ts";

const RUN_KINDS = new Set(["agent", "blueprint", "all"]);

function parseNumberOption(flags: Flags, name: string): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (raw === true || raw === "") {
    throw new CliError(`--${name} needs a number.`, 1, "bad_input");
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new CliError(`--${name} needs a number.`, 1, "bad_input");
  }
  const value = Number(raw.replaceAll(",", ""));
  if (!Number.isFinite(value) || value < 0) {
    throw new CliError(`--${name} needs a number 0 or higher.`, 1, "bad_input");
  }
  return value;
}

function snippet(text: string, max = 200): string {
  const first = text.trim().split("\n")[0] ?? "";
  return first.length <= max ? first : `${first.slice(0, max - 3).trimEnd()}...`;
}

function leanRun(raw: Record<string, unknown>): Record<string, unknown> {
  const id = String(raw.id ?? "");
  const kind = (raw.kind === "blueprint" || raw.kind === "agent"
    ? raw.kind
    : id.startsWith("task-")
      ? "blueprint"
      : "agent") as "agent" | "blueprint";
  const inputs = (raw.inputs && typeof raw.inputs === "object" ? raw.inputs : undefined) as
    | Record<string, unknown>
    | undefined;
  const triggerPayload = (raw.triggerPayload && typeof raw.triggerPayload === "object"
    ? raw.triggerPayload
    : undefined) as Record<string, unknown> | undefined;
  const rawPrompt =
    typeof raw.prompt === "string"
      ? raw.prompt
      : typeof inputs?.prompt === "string"
        ? inputs.prompt
        : undefined;
  const rawTitle = typeof raw.title === "string" && raw.title.trim() ? raw.title : undefined;
  const title = rawTitle ?? (rawPrompt ? snippet(rawPrompt) : undefined);
  const taskId =
    typeof raw.taskId === "string"
      ? raw.taskId
      : typeof inputs?.taskId === "string"
        ? inputs.taskId
        : typeof triggerPayload?._taskId === "string"
          ? triggerPayload._taskId
          : undefined;
  const stageName =
    typeof raw.stageName === "string"
      ? raw.stageName
      : typeof raw.activeStage === "string"
        ? raw.activeStage
        : undefined;
  const prUrl =
    typeof raw.prUrl === "string"
      ? raw.prUrl
      : typeof (raw.gitOutcome as { prUrl?: unknown } | undefined)?.prUrl === "string"
        ? (raw.gitOutcome as { prUrl: string }).prUrl
        : undefined;
  return {
    id,
    kind,
    status: String(raw.status ?? ""),
    ...(title ? { title } : {}),
    ...(rawPrompt ? { prompt: snippet(rawPrompt) } : {}),
    ...(typeof raw.factoryId === "string" ? { factoryId: raw.factoryId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(typeof raw.workerName === "string" ? { workerName: raw.workerName } : {}),
    ...(stageName ? { stageName } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
  };
}

interface OptionalFactory {
  factoryId?: string;
  explicit: boolean;
}

async function optionalFactory(ctx: RemoteContext, required: boolean): Promise<OptionalFactory> {
  const explicit = factoryReferenceFromFlags(ctx) !== undefined;
  if (explicit || required) {
    const { factory } = await resolveFactory(ctx);
    return { factoryId: factory.id, explicit: true };
  }
  return { explicit: false };
}

async function runsList(
  ctx: RemoteContext,
  kindOverride?: "agent" | "blueprint",
): Promise<number> {
  const kindFlag = flagString(ctx.flags, "kind");
  if (ctx.flags.kind === true || ctx.flags.kind === "") {
    throw new CliError("--kind needs a value: agent, blueprint, or all.", 1, "bad_input");
  }
  if (kindOverride && kindFlag && kindFlag !== kindOverride && kindFlag !== "all") {
    throw new CliError(
      `This command lists ${kindOverride} runs only; --kind ${kindFlag} conflicts with it. Use '${COMMAND} runs list --kind ${kindFlag}'.`,
      1,
      "bad_input",
    );
  }
  const kind = kindOverride ?? kindFlag ?? "all";
  if (!RUN_KINDS.has(kind)) {
    throw new CliError("--kind must be one of: agent, blueprint, all.", 1, "bad_input");
  }
  const statuses = csvValues(ctx.flags, "status");
  const taskRef = flagString(ctx.flags, "task");
  if (ctx.flags.task === true || ctx.flags.task === "") {
    throw new CliError("--task needs a task ID or DF-N key.", 1, "bad_input");
  }
  const cursor = parseCursorFlags(ctx.flags, 50, 200);
  const needsFactory = Boolean(taskRef) || factoryReferenceFromFlags(ctx) !== undefined;
  const { factoryId } = await optionalFactory(ctx, needsFactory);

  let rows: Record<string, unknown>[];
  let nextCursor: string | undefined;
  let hintCommand = `${COMMAND} runs list${kind !== "all" && kindOverride ? ` --kind ${kind}` : ""}`;
  if (factoryId) hintCommand += ` --factory ${factoryId}`;
  if (taskRef) hintCommand += ` --task ${taskRef}`;

  if (taskRef) {
    const data = await request<{ runs?: Record<string, unknown>[] }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId!)}/tasks/${encodeURIComponent(taskRef)}/runs`,
      { nextCommand: `${COMMAND} task show ${taskRef} --factory ${factoryId}` },
    );
    let linked = data.runs ?? [];
    if (kind !== "all") linked = linked.filter((run) => (run.kind ?? (String(run.id).startsWith("task-") ? "blueprint" : "agent")) === kind);
    if (statuses?.length) {
      const allowed = new Set(statuses);
      linked = linked.filter((run) => allowed.has(String(run.status)));
    }
    let start = 0;
    if (cursor.cursor) {
      const decoded = decodePageCursor(cursor.cursor);
      if (!decoded) throw new CliError("--cursor isn't a valid pagination cursor.", 1, "bad_input");
      const index = linked.findIndex((run) => String(run.id) === decoded.id);
      if (index === -1) throw new CliError("--cursor doesn't match any linked run.", 1, "bad_input");
      start = index + 1;
    }
    const limit = cursor.limit ?? 50;
    const page = linked.slice(start, start + limit);
    const last = page.at(-1);
    if (linked.length > start + limit && last) {
      nextCursor = encodePageCursor({
        id: String(last.id),
        updatedAt: typeof last.updatedAt === "string" ? last.updatedAt : undefined,
      });
    }
    rows = page.map(leanRun);
  } else {
    const qs = new URLSearchParams({ kind, limit: String(cursor.limit ?? 50) });
    if (statuses?.length) qs.set("status", statuses.join(","));
    if (factoryId) qs.set("factoryId", factoryId);
    if (cursor.cursor) qs.set("cursor", cursor.cursor);
    const data = await request<{ runs?: Record<string, unknown>[]; nextCursor?: string }>(
      ctx,
      `/api/v1/runs?${qs.toString()}`,
      { nextCommand: `${COMMAND} runs list${factoryId ? ` --factory ${factoryId}` : ""}` },
    );
    rows = (data.runs ?? []).map(leanRun);
    nextCursor = data.nextCursor;
  }

  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(rows, null, 2)}\n`);
  } else if (rows.length === 0) {
    ctx.io.stdout("No runs found.\n");
  } else {
    for (const run of rows) {
      ctx.io.stdout(
        `${String(run.id)}  [${String(run.kind)}:${String(run.status)}]${run.stageName ? ` stage=${String(run.stageName)}` : ""}${run.workerName ? ` worker=${String(run.workerName)}` : ""}  ${cleanText(String(run.title ?? run.prompt ?? ""))}\n`,
      );
    }
  }
  emitMoreResultsNotice(ctx.io, ctx.flags, nextCursor, hintCommand);
  return 0;
}

function runNextCommands(runId: string, kind: "agent" | "blueprint", status: string): string[] {
  const commands: string[] = [`${COMMAND} runs follow ${runId}`];
  if (kind === "agent") {
    if (status === "failed" || status === "succeeded" || status === "cancelled") {
      commands.push(`${COMMAND} runs followup ${runId} "<message>"`);
    }
    commands.push(`${COMMAND} runs events ${runId}`);
    commands.push(`${COMMAND} runs diff ${runId}`);
  } else {
    commands.push(`${COMMAND} runs events ${runId}`);
    if (status === "failed" || status === "cancelled" || status === "stopped") {
      commands.push(`${COMMAND} runs retry ${runId}`);
    }
    commands.push(`${COMMAND} runs diff ${runId}`);
  }
  return commands;
}

interface RunDetailData {
  kind?: "agent" | "blueprint";
  run?: Record<string, unknown>;
  runs?: Array<Record<string, unknown>>;
  gates?: Array<Record<string, unknown>>;
  questions?: Array<Record<string, unknown>>;
  messages?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
  scores?: unknown[];
  missingScores?: unknown[];
  nextCommands?: string[];
  [key: string]: unknown;
}

function detailKind(detail: RunDetailData): "agent" | "blueprint" {
  if (detail.kind === "blueprint" || detail.kind === "agent") return detail.kind;
  const run = detail.run ?? {};
  if (run.kind === "blueprint" || run.kind === "agent") return run.kind;
  return String(run.id ?? "").startsWith("task-") ? "blueprint" : "agent";
}

async function showRun(
  ctx: RemoteContext,
  positional: string[],
  requiredKind?: "agent" | "blueprint",
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} ${requiredKind === "blueprint" ? "blueprint show" : "runs show"} <run-id> [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  const detail = await request<RunDetailData>(
    ctx,
    `/api/v1/runs/${encodeURIComponent(runId)}`,
    { nextCommand: `${COMMAND} runs list` },
  );
  const kind = detailKind(detail);
  if (requiredKind && kind !== requiredKind) {
    throw new CliError(
      `Run '${runId}' is an ${kind} run, not a ${requiredKind} run. Use '${COMMAND} runs show ${runId}'.`,
      1,
      "bad_input",
      { nextCommand: `${COMMAND} runs show ${runId}` },
    );
  }
  const run = detail.run ?? {};
  const status = String(run.status ?? "");
  const nextCommands = runNextCommands(runId, kind, status);
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...detail, kind, nextCommands }, null, 2)}\n`);
    return 0;
  }
  const inputs = (run.inputs && typeof run.inputs === "object" ? run.inputs : {}) as Record<string, unknown>;
  const triggerPayload = (run.triggerPayload && typeof run.triggerPayload === "object"
    ? run.triggerPayload
    : {}) as Record<string, unknown>;
  const taskId =
    typeof run.taskId === "string"
      ? run.taskId
      : typeof inputs.taskId === "string"
        ? inputs.taskId
        : typeof triggerPayload._taskId === "string"
          ? triggerPayload._taskId
          : undefined;
  const title =
    typeof run.title === "string"
      ? run.title
      : typeof run.prompt === "string"
        ? snippet(run.prompt)
        : typeof inputs.prompt === "string"
          ? snippet(inputs.prompt)
          : undefined;
  const prUrl =
    typeof detail.prUrl === "string"
      ? detail.prUrl
      : typeof run.prUrl === "string"
        ? run.prUrl
        : typeof (run.gitOutcome as { prUrl?: unknown } | undefined)?.prUrl === "string"
          ? (run.gitOutcome as { prUrl: string }).prUrl
          : undefined;
  ctx.io.stdout(`Run ${runId} [${kind}] status=${status}\n`);
  if (title) ctx.io.stdout(`Title: ${title}\n`);
  if (typeof run.workerName === "string") ctx.io.stdout(`Worker: ${run.workerName}\n`);
  if (typeof run.stageName === "string") ctx.io.stdout(`Stage: ${run.stageName}\n`);
  else if (typeof run.activeStage === "string") ctx.io.stdout(`Stage: ${run.activeStage}\n`);
  if (typeof run.factoryId === "string") ctx.io.stdout(`Factory: ${run.factoryId}\n`);
  if (taskId) ctx.io.stdout(`Task: ${taskId}\n`);
  if (prUrl) ctx.io.stdout(`PR: ${prUrl}\n`);
  if (typeof run.errorMessage === "string" && run.errorMessage) {
    ctx.io.stdout(`Error: ${cleanText(run.errorMessage)}\n`);
  }
  const openGates = (detail.gates ?? []).filter((gate) => (gate.status ?? "open") === "open");
  if (openGates.length > 0) {
    ctx.io.stdout(`Open gates (${openGates.length}):\n`);
    for (const gate of openGates) {
      ctx.io.stdout(
        `  - ${String(gate.id)} stage=${String(gate.stageName ?? "")} gate=${String(gate.gateName ?? "")}: ${cleanText(String(gate.prompt ?? ""))}\n    ${COMMAND} gate respond ${String(gate.id)} --answer <value>\n`,
      );
    }
  }
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function startRun(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length > 0) {
    throw new CliError(
      `Usage: ${COMMAND} runs start --prompt <text>|--prompt-file <file|-> [--factory <id|name>] [--task <id|DF-N>] [--kind agent|blueprint] [--json]`,
      1,
      "bad_input",
    );
  }
  const kindRaw = flagString(flags, "kind");
  if (flags.kind !== undefined && (flags.kind === true || flags.kind === "")) {
    throw new CliError("--kind needs a value: agent or blueprint.", 1, "bad_input");
  }
  if (kindRaw !== undefined && kindRaw !== "agent" && kindRaw !== "blueprint") {
    throw new CliError("--kind must be agent or blueprint.", 1, "bad_input");
  }
  const taskRef = flagString(flags, "task");
  if (flags.task === true || flags.task === "") {
    throw new CliError("--task needs a task ID or DF-N key.", 1, "bad_input");
  }
  const spec: StartSpec = await (async () => {
    const base = buildStartSpec(flags, repeated, { defaultKind: "agent", inferAgentFromWorker: true });
    const prompt = await textFromFlagOrFile(flags, "prompt", "prompt-file");
    if (prompt !== undefined) base.start.prompt = prompt;
    return base;
  })();

  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  let factoryId: string | undefined;
  let task: TaskRecord | undefined;
  if (taskRef || factoryReferenceFromFlags(ctx) !== undefined) {
    const { factory } = await resolveFactory(ctx);
    factoryId = factory.id;
  }
  if (taskRef) {
    const found = await request<{ task: TaskRecord }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId!)}/tasks/${encodeURIComponent(taskRef)}`,
      { nextCommand: `${COMMAND} task show ${taskRef} --factory ${factoryId}` },
    );
    task = found.task;
    if (task.status === "cancelled") {
      throw new CliError(
        `Task '${task.taskKey}' is cancelled and cannot start a new run.`,
        1,
        "conflict",
        {
          code: "TASK_CANCELLED",
          nextCommand: `${COMMAND} task show ${task.taskKey} --factory ${factoryId}`,
        },
      );
    }
  }
  if (typeof spec.start.prompt !== "string" || !spec.start.prompt.trim()) {
    if (task) {
      spec.start.prompt = [task.title, ...(task.description?.trim() ? [task.description.trim()] : [])].join("\n\n");
    } else {
      throw new CliError(
        `--prompt (or --prompt-file) is required for '${COMMAND} runs start', unless --task supplies a task to start from.`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} runs start --prompt "<what to do>"` },
      );
    }
  }
  const body: Record<string, unknown> = {
    ...spec.start,
    triggerSource: "cli",
    ...(factoryId ? { factoryId } : {}),
    ...(taskRef ? { taskId: taskRef } : {}),
  };
  const { result } = await mutateWithIdempotency<{ run?: Record<string, unknown>; kind?: string }>(ctx, {
    path: "/api/v1/runs",
    body,
    checkCommand: `${COMMAND} runs list${factoryId ? ` --factory ${factoryId}` : ""}`,
    nextCommand: `${COMMAND} runs follow <run-id>`,
  });
  const run = result.run ?? {};
  const runId = String(run.id ?? "");
  const nextCommands = [
    ...(runId ? [`${COMMAND} runs follow ${runId}`] : []),
    ...(runId ? [`${COMMAND} runs show ${runId}`] : []),
    `${COMMAND} runs list${factoryId ? ` --factory ${factoryId}` : ""}`,
  ];
  if (withJson(flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
    return 0;
  }
  io.stdout(
    `Started ${String(result.kind ?? spec.kind)} run ${runId} [${String(run.status ?? "queued")}]${factoryId ? ` in factory ${factoryId}` : ""}\n`,
  );
  printNextCommands(io, nextCommands);
  return 0;
}

async function followRun(ctx: RemoteContext, positional: string[], requiredKind?: "agent" | "blueprint"): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} ${requiredKind === "blueprint" ? "blueprint follow" : "runs follow"} <run-id> [--wait] [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  if (requiredKind) {
    const detail = await request<RunDetailData>(
      ctx,
      `/api/v1/runs/${encodeURIComponent(runId)}`,
      { nextCommand: `${COMMAND} runs list` },
    );
    const kind = detailKind(detail);
    if (kind !== requiredKind) {
      throw new CliError(
        `Run '${runId}' is an ${kind} run, not a ${requiredKind} run. Use '${COMMAND} runs follow ${runId}'.`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} runs follow ${runId}` },
      );
    }
  }
  return follow(ctx.io, ctx.api, runId, {
    sameServer: ctx.server.sameServer,
    isJson: withJson(ctx.flags),
    waits: Boolean(ctx.flags.wait),
    exitMode: ctx.exitMode,
    includeKind: true,
  });
}

async function eventsRun(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} runs events <run-id> [--after-seq n] [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  const afterSeq = parseIntegerFlag(ctx.flags, "after-seq", { min: 0 });
  const qs = new URLSearchParams();
  if (afterSeq !== undefined) qs.set("afterSeq", String(afterSeq));
  const data = await request<{ events?: Array<{ seq: number; event: unknown; ts?: string }> }>(
    ctx,
    `/api/v1/runs/${encodeURIComponent(runId)}/events${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} runs show ${runId}` },
  );
  const events = data.events ?? [];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(events, null, 2)}\n`);
  } else if (events.length === 0) {
    ctx.io.stdout("No events.\n");
  } else {
    for (const record of events) {
      ctx.io.stdout(
        `${formatNormalizedEvent(record.event as Parameters<typeof formatNormalizedEvent>[0])}\n`,
      );
    }
  }
  return 0;
}

async function diffRun(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} runs diff <run-id> [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  const data = await request<{
    unifiedDiff?: string;
    untrackedFiles?: string[];
    stats?: Record<string, unknown>;
    blueprints?: unknown;
  }>(
    ctx,
    `/api/v1/runs/${encodeURIComponent(runId)}/diff`,
    { nextCommand: `${COMMAND} runs show ${runId}` },
  );
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  ctx.io.stdout(data.unifiedDiff || "(no tracked diff)\n");
  if (data.untrackedFiles?.length) {
    ctx.io.stdout(`\nUntracked files:\n${data.untrackedFiles.map((f) => `  + ${f}`).join("\n")}\n`);
  }
  return 0;
}

async function followupRun(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 2 || !positional[0]?.trim() || !positional[1]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} runs followup <run-id> "<message>" [--interrupt] [--json]`,
      1,
      "bad_input",
    );
  }
  const runId = positional[0]!.trim();
  const content = positional[1]!;
  if (ctx.flags.interrupt !== undefined) rejectBooleanValue(ctx.flags, "interrupt");
  if (ctx.flags.interrupt === true) {
    let targetRunId = runId;
    const detail = await request<RunDetailData>(
      ctx,
      `/api/v1/runs/${encodeURIComponent(runId)}`,
      { nextCommand: `${COMMAND} runs show ${runId}` },
    );
    if (detailKind(detail) === "blueprint") {
      const active = (detail.runs ?? []).filter(
        (run) => run.status === "queued" || run.status === "running",
      );
      if (active.length > 1) {
        throw new CliError(
          `Blueprint Run '${runId}' has multiple active stage runs (${active.map((run) => String(run.id)).join(", ")}); interrupt one explicitly with '${COMMAND} runs followup <stage-run-id> "<message>" --interrupt'.`,
          1,
          "bad_input",
        );
      }
      if (active.length === 1) targetRunId = String(active[0]!.id);
    }
    try {
      await request(ctx, `/api/v1/runs/${encodeURIComponent(targetRunId)}/interrupt`, {
        method: "POST",
        body: {},
        nextCommand: `${COMMAND} runs show ${runId}`,
      });
    } catch (err) {
      if (
        err instanceof RefusedError &&
        err.status === 409 &&
        /not currently running/i.test(err.message)
      ) {
        // Nothing to interrupt; the follow-up can still be queued.
      } else {
        throw err;
      }
    }
  }
  const by = flagString(ctx.flags, "by");
  const { result } = await mutateWithIdempotency<{
    run?: Record<string, unknown>;
    message?: { id: string };
    blueprintRunId?: string;
  }>(ctx, {
    path: `/api/v1/runs/${encodeURIComponent(runId)}/followups`,
    body: { content, ...(by ? { author: by } : {}) },
    checkCommand: `${COMMAND} runs show ${runId}`,
    nextCommand: `${COMMAND} runs follow ${runId}`,
  });
  const nextCommands = [
    `${COMMAND} runs follow ${runId}`,
    `${COMMAND} runs events ${runId}`,
    `${COMMAND} runs show ${runId}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `Follow-up submitted to ${runId}${result.message?.id ? ` (message ${result.message.id})` : ""} (status=${String(result.run?.status ?? "queued")})\n`,
    );
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function cancelRun(
  ctx: RemoteContext,
  positional: string[],
  requiredKind?: "agent" | "blueprint",
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} ${requiredKind === "blueprint" ? "blueprint cancel" : "runs cancel"} <run-id> [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  if (requiredKind) {
    const detail = await request<RunDetailData>(
      ctx,
      `/api/v1/runs/${encodeURIComponent(runId)}`,
      { nextCommand: `${COMMAND} runs list` },
    );
    const kind = detailKind(detail);
    if (kind !== requiredKind) {
      throw new CliError(
        `Run '${runId}' is an ${kind} run, not a ${requiredKind} run. Use '${COMMAND} runs cancel ${runId}'.`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} runs cancel ${runId}` },
      );
    }
  }
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  const result = await request<{ run?: Record<string, unknown>; kind?: string }>(
    ctx,
    `/api/v1/runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: "POST",
      body: {},
      ...(idempotencyKey ? { idempotencyKey } : {}),
      nextCommand: `${COMMAND} runs show ${runId}`,
    },
  );
  const nextCommands = [`${COMMAND} runs show ${runId}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `Run ${runId} [${String(result.kind ?? result.run?.kind ?? "run")}] cancellation recorded (status=${String(result.run?.status ?? "cancelled")})\n`,
    );
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function retryRun(
  ctx: RemoteContext,
  positional: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} runs retry <run-id> [--max-task-tokens n] [--max-task-cost-usd n] [--follow] [--json]`,
      1,
      "bad_input",
    );
  }
  const runId = positional[0]!.trim();
  if (ctx.flags["no-follow"] !== undefined) rejectBooleanValue(ctx.flags, "no-follow");
  if (ctx.flags.follow !== undefined) rejectBooleanValue(ctx.flags, "follow");
  if (ctx.flags.follow === true && ctx.flags["no-follow"] === true) {
    throw new CliError("Use either --follow or --no-follow, not both.", 1, "bad_input");
  }
  const budget: Record<string, number> = {};
  const maxTaskTokens = parseNumberOption(ctx.flags, "max-task-tokens");
  if (maxTaskTokens !== undefined) budget.maxTaskTokens = maxTaskTokens;
  const maxTaskCostUsd = parseNumberOption(ctx.flags, "max-task-cost-usd");
  if (maxTaskCostUsd !== undefined) budget.maxTaskCostUsd = maxTaskCostUsd;
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  let result: { run?: Record<string, unknown>; kind?: string };
  try {
    result = await request<{ run?: Record<string, unknown>; kind?: string }>(
      ctx,
      `/api/v1/runs/${encodeURIComponent(runId)}/retry${ctx.flags.follow === true ? "?sync=true" : ""}`,
      {
        method: "POST",
        body: Object.keys(budget).length > 0 ? { budget } : {},
        ...(idempotencyKey ? { idempotencyKey } : {}),
        nextCommand: `${COMMAND} runs follow ${runId}`,
      },
    );
  } catch (err) {
    if (
      err instanceof RefusedError &&
      (err.reply.code === "RETRY_NOT_SUPPORTED" ||
        /\/followups/.test(err.message) ||
        /Agent Run/.test(err.message))
    ) {
      throw new CliError(
        `${err.message} Agent Runs resume with: ${COMMAND} runs followup ${runId} "<message>" (or start a new run: ${COMMAND} runs start --prompt "<prompt>").`,
        1,
        "bad_input",
        {
          code: err.code,
          nextCommand: `${COMMAND} runs followup ${runId} "<message>"`,
        },
      );
    }
    throw err;
  }
  const nextCommands = [`${COMMAND} runs follow ${runId}`, `${COMMAND} runs show ${runId}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `Retried blueprint run ${runId} (status=${String(result.run?.status ?? "running")})\n`,
    );
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function scoreRun(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} runs score <run-id> [--scorer <slug>] [--json]`, 1, "bad_input");
  }
  const runId = positional[0]!.trim();
  const scorerSlug = flagString(ctx.flags, "scorer");
  if (ctx.flags.scorer === true || ctx.flags.scorer === "") {
    throw new CliError("--scorer needs a slug.", 1, "bad_input");
  }
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  const data = await request<{ scores?: ScoreRecord[]; missingScores?: MissingScoreRecord[] }>(
    ctx,
    `/api/v1/runs/${encodeURIComponent(runId)}/score`,
    {
      method: "POST",
      body: scorerSlug ? { scorerSlug } : {},
      ...(idempotencyKey ? { idempotencyKey } : {}),
      nextCommand: `${COMMAND} runs show ${runId}`,
    },
  );
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  if ((data.scores?.length ?? 0) + (data.missingScores?.length ?? 0) === 0) {
    ctx.io.stdout("No scores returned.\n");
  } else {
    ctx.io.stdout(formatRunScores(data.scores, data.missingScores));
  }
  return 0;
}

export async function runRunsCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  const [subcommand, ...rest] = positional;
  if (!subcommand) {
    throw new CliError(
      `Usage: ${COMMAND} runs <list|show|start|follow|events|diff|followup|cancel|retry|score> ...\n       ${COMMAND} runs --help`,
      1,
      "bad_input",
    );
  }
  if (
    ![
      "list",
      "show",
      "start",
      "follow",
      "events",
      "diff",
      "followup",
      "cancel",
      "retry",
      "score",
    ].includes(subcommand)
  ) {
    throw new CliError(
      `Unknown runs subcommand '${cleanText(subcommand)}'. Use list, show, start, follow, events, diff, followup, cancel, retry, or score.`,
      1,
      "bad_input",
    );
  }
  if (subcommand === "start") {
    return startRun(io, rest, flags, repeated, exitMode, rawArgs);
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "list":
      return runsList(ctx);
    case "show":
      return showRun(ctx, rest);
    case "follow":
      return followRun(ctx, rest);
    case "events":
      return eventsRun(ctx, rest);
    case "diff":
      return diffRun(ctx, rest);
    case "followup":
      return followupRun(ctx, rest);
    case "cancel":
      return cancelRun(ctx, rest);
    case "retry":
      return retryRun(ctx, rest);
    case "score":
      return scoreRun(ctx, rest);
    default:
      throw new CliError(`Unknown runs subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}

export async function runBlueprintCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  const [subcommand, ...rest] = positional;
  if (!subcommand) {
    throw new CliError(
      `Usage: ${COMMAND} blueprint <list|show|follow|cancel|retry> ...\n       ${COMMAND} blueprint --help`,
      1,
      "bad_input",
    );
  }
  if (!["list", "show", "follow", "cancel", "retry"].includes(subcommand)) {
    throw new CliError(
      `Unknown blueprint subcommand '${cleanText(subcommand)}'. Use list, show, follow, cancel, or retry.`,
      1,
      "bad_input",
    );
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "list":
      return runsList(ctx, "blueprint");
    case "show":
      return showRun(ctx, rest, "blueprint");
    case "follow":
      return followRun(ctx, rest, "blueprint");
    case "cancel":
      return cancelRun(ctx, rest, "blueprint");
    case "retry":
      return retryRun(ctx, rest);
    default:
      throw new CliError(`Unknown blueprint subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}
