import type { TaskPrRef, TaskRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  csvValues,
  flagString,
  mutateWithIdempotency,
  parseIntegerFlag,
  parseRepoSpec,
  printNextCommands,
  rejectBooleanValue,
  request,
  resolveFactory,
  retryCommandFrom,
  summarizeTaskRow,
  taskPrRefFromFlags,
  textFromFlagOrFile,
  valuesFor,
  withJson,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { COMMAND } from "./names.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { providedIdempotencyKey, requireConfirmation } from "./safety.ts";
import { RefusedError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

const TASK_STATUSES = new Set(["queued", "in_progress", "needs_you", "in_review", "done", "cancelled"]);
const TASK_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);

const START_ONLY_FLAGS = [
  "kind",
  "worker",
  "harness",
  "model",
  "reasoning-level",
  "runner",
  "start-stage",
  "prompt",
  "prompt-file",
  "repo",
  "max-run-tokens",
  "max-run-cost-usd",
  "max-task-tokens",
  "max-task-cost-usd",
] as const;

function rejectBooleanFlagValue(flags: Flags, name: string): void {
  if (flags[name] !== undefined) rejectBooleanValue(flags, name);
}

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

export interface StartSpec {
  kind: "agent" | "blueprint";
  start: Record<string, unknown>;
}

export function buildStartSpec(
  flags: Flags,
  repeated: Repeated,
  options: { defaultKind: "agent" | "blueprint"; inferAgentFromWorker: boolean },
): StartSpec {
  const kindRaw = flagString(flags, "kind");
  if (kindRaw !== undefined && kindRaw !== "agent" && kindRaw !== "blueprint") {
    throw new CliError("--kind must be 'agent' or 'blueprint'.", 1, "bad_input");
  }
  const hasWorker = typeof flags.worker === "string" && flags.worker.trim() !== "";
  if (kindRaw === undefined && flags.kind !== undefined && typeof flags.kind !== "string") {
    throw new CliError("--kind needs a value: agent or blueprint.", 1, "bad_input");
  }
  let kind: "agent" | "blueprint";
  if (kindRaw) kind = kindRaw;
  else if (options.inferAgentFromWorker && hasWorker) kind = "agent";
  else kind = options.defaultKind;

  const hasFlag = (name: string) =>
    flags[name] !== undefined && flags[name] !== false;
  const hasAny = (names: string[]) => names.some((name) => hasFlag(name));

  if (kind === "agent") {
    if (hasFlag("start-stage")) {
      throw new CliError(
        "--start-stage only applies to blueprint runs. Use --kind blueprint (or omit --kind with no --worker).",
        1,
        "bad_input",
      );
    }
    if (hasAny(["max-task-tokens", "max-task-cost-usd"])) {
      throw new CliError(
        "--max-task-tokens and --max-task-cost-usd only apply to blueprint runs; use --max-run-tokens/--max-run-cost-usd for agent runs.",
        1,
        "bad_input",
      );
    }
  } else {
    if (hasAny(["worker", "harness", "model", "reasoning-level", "runner"])) {
      throw new CliError(
        "--worker, --harness, --model, --reasoning-level, and --runner only apply to agent runs. Use --kind agent or omit --kind when passing --worker.",
        1,
        "bad_input",
      );
    }
    if (hasAny(["max-run-tokens", "max-run-cost-usd"])) {
      throw new CliError(
        "--max-run-tokens and --max-run-cost-usd only apply to agent runs; use --max-task-tokens/--max-task-cost-usd for blueprint runs.",
        1,
        "bad_input",
      );
    }
  }

  const start: Record<string, unknown> = { kind };
  const repoRaw = flagString(flags, "repo");
  if (flags.repo === true || flags.repo === "") {
    throw new CliError("--repo needs a repository specification.", 1, "bad_input");
  }
  if (repoRaw !== undefined) start.repo = parseRepoSpec(repoRaw);
  if (kind === "agent") {
    for (const [flag, field] of [
      ["worker", "worker"],
      ["harness", "harness"],
      ["model", "model"],
      ["reasoning-level", "reasoningLevel"],
      ["runner", "runner"],
    ] as const) {
      const value = flagString(flags, flag);
      if (flags[flag] === true || flags[flag] === "") {
        throw new CliError(`--${flag} needs a value.`, 1, "bad_input");
      }
      if (value !== undefined) start[field] = value;
    }
    const budget: Record<string, number> = {};
    const maxRunTokens = parseNumberOption(flags, "max-run-tokens");
    if (maxRunTokens !== undefined) budget.maxRunTokens = maxRunTokens;
    const maxRunCostUsd = parseNumberOption(flags, "max-run-cost-usd");
    if (maxRunCostUsd !== undefined) budget.maxRunCostUsd = maxRunCostUsd;
    if (Object.keys(budget).length > 0) start.budget = budget;
  } else {
    const startStage = flagString(flags, "start-stage");
    if (flags["start-stage"] === true || flags["start-stage"] === "") {
      throw new CliError("--start-stage needs a value.", 1, "bad_input");
    }
    if (startStage !== undefined) start.startStage = startStage;
    const budget: Record<string, number> = {};
    const maxTaskTokens = parseNumberOption(flags, "max-task-tokens");
    if (maxTaskTokens !== undefined) budget.maxTaskTokens = maxTaskTokens;
    const maxTaskCostUsd = parseNumberOption(flags, "max-task-cost-usd");
    if (maxTaskCostUsd !== undefined) budget.maxTaskCostUsd = maxTaskCostUsd;
    if (Object.keys(budget).length > 0) start.budget = budget;
  }
  return { kind, start };
}

export async function addPromptToStart(
  flags: Flags,
  spec: StartSpec,
): Promise<StartSpec> {
  const prompt = await textFromFlagOrFile(flags, "prompt", "prompt-file");
  if (prompt !== undefined) spec.start.prompt = prompt;
  return spec;
}

async function resolveTaskContext(
  ctx: RemoteContext,
  positional: string[],
): Promise<{ factoryId: string; taskRef: string }> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError("A task ID or DF-N key is required.", 1, "bad_input");
  }
  const taskRef = positional[0]!.trim();
  const { factory } = await resolveFactory(ctx);
  return { factoryId: factory.id, taskRef };
}

function parsePrRefsFromFlags(flags: Flags, repeated: Repeated): TaskPrRef[] {
  const refs: TaskPrRef[] = [];
  const urls = valuesFor(flags, repeated, "pr-url");
  for (const url of urls) {
    if (!url.trim()) throw new CliError("--pr-url needs a URL.", 1, "bad_input");
    refs.push({ url: url.trim() });
  }
  const rawJson = valuesFor(flags, repeated, "pr-json");
  for (const raw of rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CliError("--pr-json must be valid JSON.", 1, "bad_input");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError("--pr-json must be a JSON object with a url.", 1, "bad_input");
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.url !== "string" || !obj.url.trim()) {
      throw new CliError("--pr-json needs a non-empty url field.", 1, "bad_input");
    }
    refs.push({
      url: obj.url.trim(),
      ...(typeof obj.number === "number" && Number.isInteger(obj.number) && obj.number > 0
        ? { number: obj.number }
        : {}),
      ...(typeof obj.repo === "string" ? { repo: obj.repo } : {}),
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      ...(obj.state === "open" || obj.state === "draft" || obj.state === "merged" || obj.state === "closed"
        ? { state: obj.state }
        : {}),
    });
  }
  const deduped: TaskPrRef[] = [];
  for (const ref of refs) {
    if (!deduped.some((existing) => existing.url === ref.url)) deduped.push(ref);
  }
  return deduped;
}

async function taskList(ctx: RemoteContext): Promise<number> {
  const { factory } = await resolveFactory(ctx);
  const cursor = parseCursorFlags(ctx.flags, 50, 200);
  const statuses = csvValues(ctx.flags, "status");
  if (statuses) {
    for (const status of statuses) {
      if (!TASK_STATUSES.has(status)) {
        throw new CliError(
          `--status must be one of: queued, in_progress, needs_you, in_review, done, cancelled. Got '${cleanText(status)}'.`,
          1,
          "bad_input",
        );
      }
    }
  }
  const priorities = csvValues(ctx.flags, "priority");
  if (priorities) {
    for (const priority of priorities) {
      if (!TASK_PRIORITIES.has(priority)) {
        throw new CliError(
          `--priority must be one of: low, medium, high, urgent. Got '${cleanText(priority)}'.`,
          1,
          "bad_input",
        );
      }
    }
  }
  const parent = flagString(ctx.flags, "parent");
  if (ctx.flags.parent === true || ctx.flags.parent === "") {
    throw new CliError("--parent needs a task ID or DF-N key.", 1, "bad_input");
  }
  const tag = flagString(ctx.flags, "tag");
  if (ctx.flags.tag === true || ctx.flags.tag === "") {
    throw new CliError("--tag needs a value.", 1, "bad_input");
  }
  const qs = new URLSearchParams();
  if (statuses?.length) qs.set("status", statuses.join(","));
  if (priorities?.length) qs.set("priority", priorities.join(","));
  if (parent) qs.set("parentTaskId", parent);
  if (tag) qs.set("tag", tag);
  if (cursor.limit !== undefined) qs.set("limit", String(cursor.limit));
  if (cursor.cursor) qs.set("cursor", cursor.cursor);
  const data = await request<{ tasks?: TaskRecord[]; nextCursor?: string }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}/tasks${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} task list --factory ${factory.id}` },
  );
  const rows = (data.tasks ?? []).map(summarizeTaskRow);
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(rows, null, 2)}\n`);
  } else if (data.tasks?.length === 0 || !data.tasks?.length) {
    ctx.io.stdout(`No tasks found. Create one: ${COMMAND} task create --factory ${factory.id} "<title>"\n`);
  } else {
    for (const task of data.tasks ?? []) {
      ctx.io.stdout(
        `${task.taskKey}  ${task.id}  [${task.status}]  ${task.priority}  links=${task.linkedRunIds.length}  prs=${task.prRefs.length}  ${task.title}\n`,
      );
    }
  }
  emitMoreResultsNotice(ctx.io, ctx.flags, data.nextCursor, `${COMMAND} task list --factory ${factory.id}`);
  return 0;
}

async function taskShow(ctx: RemoteContext, positional: string[]): Promise<number> {
  const { factoryId, taskRef } = await resolveTaskContext(ctx, positional);
  const task = await request<{ task: TaskRecord }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}`,
    { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
  );
  const withRuns = ctx.flags["with-runs"] === true;
  let runs: Record<string, unknown>[] | undefined;
  if (withRuns) {
    const result = await request<{ runs?: Record<string, unknown>[] }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}/runs`,
      { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
    );
    runs = result.runs ?? [];
  }
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify({ task: task.task, ...(runs !== undefined ? { runs } : {}) }, null, 2)}\n`,
    );
    return 0;
  }
  const t = task.task;
  ctx.io.stdout(`Task ${t.taskKey} (${t.id}) [${t.status}] priority=${t.priority} v${t.version}\n`);
  ctx.io.stdout(`Title: ${t.title}\n`);
  if (t.description) ctx.io.stdout(`Description: ${cleanText(t.description)}\n`);
  if (t.notes) ctx.io.stdout(`Notes: ${cleanText(t.notes)}\n`);
  if (t.tags.length > 0) ctx.io.stdout(`Tags: ${t.tags.join(", ")}\n`);
  if (t.parentTaskId) ctx.io.stdout(`Parent: ${t.parentTaskId}\n`);
  ctx.io.stdout(`Linked runs (${t.linkedRunIds.length}):${t.linkedRunIds.length ? ` ${t.linkedRunIds.join(", ")}` : ""}\n`);
  ctx.io.stdout(`PRs (${t.prRefs.length}):${t.prRefs.length ? "" : " none"}\n`);
  for (const pr of t.prRefs) {
    ctx.io.stdout(`  - ${pr.url}${pr.state ? ` [${pr.state}]` : ""}${pr.title ? ` ${pr.title}` : ""}\n`);
  }
  if (runs) {
    ctx.io.stdout(`Runs (${runs.length}):\n`);
    for (const run of runs) {
      ctx.io.stdout(
        `  - ${String(run.id)} [${String(run.kind ?? "agent")}:${String(run.status)}] ${run.stageName ? `stage=${String(run.stageName)} ` : ""}${run.workerName ? `worker=${String(run.workerName)} ` : ""}${cleanText(String(run.title ?? ""))}\n`,
      );
    }
  }
  const nextCommands: string[] = [];
  const firstRun = t.linkedRunIds[0];
  if (firstRun) nextCommands.push(`${COMMAND} runs show ${firstRun}`);
  if (t.status !== "cancelled") nextCommands.push(`${COMMAND} task start ${t.taskKey} --factory ${factoryId}`);
  nextCommands.push(`${COMMAND} task list --factory ${factoryId}`);
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function taskCreate(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} task create "<title>" [--factory <id|name>] [--description <text>|--description-file <file|->] [--start ...] [--json]`,
      1,
      "bad_input",
    );
  }
  const title = positional[0]!.trim();
  const startFlagPresent = flags.start !== undefined;
  if (startFlagPresent) rejectBooleanFlagValue(flags, "start");
  const startOnlyGiven = START_ONLY_FLAGS.filter((flag) => flags[flag] !== undefined);
  if (!startFlagPresent && startOnlyGiven.length > 0) {
    throw new CliError(
      `These flags only apply when starting a run: ${startOnlyGiven.map((flag) => `--${flag}`).join(", ")}. Add --start, or create the task and run '${COMMAND} task start <task>'.`,
      1,
      "bad_input",
      { nextCommand: `${COMMAND} task create "${title}" --start` },
    );
  }
  const description = await textFromFlagOrFile(flags, "description", "description-file");
  const status = flagString(flags, "status");
  if (status !== undefined && !TASK_STATUSES.has(status)) {
    throw new CliError(
      "Field --status must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
      1,
      "bad_input",
    );
  }
  const priority = flagString(flags, "priority");
  if (priority !== undefined && !TASK_PRIORITIES.has(priority)) {
    throw new CliError("--priority must be one of: low, medium, high, urgent.", 1, "bad_input");
  }
  const parentTaskId = flagString(flags, "parent");
  if (flags.parent === true || flags.parent === "") {
    throw new CliError("--parent needs a task ID or DF-N key.", 1, "bad_input");
  }
  const tags = valuesFor(flags, repeated, "tag").map((tag) => tag.trim());
  if (tags.some((tag) => !tag)) throw new CliError("--tag needs a non-empty value.", 1, "bad_input");
  const notes = flagString(flags, "notes");
  if (flags.notes === true || flags.notes === "") {
    throw new CliError("--notes needs a value.", 1, "bad_input");
  }
  const linkedRunIds = valuesFor(flags, repeated, "run-id").map((id) => id.trim());
  if (linkedRunIds.some((id) => !id)) {
    throw new CliError("--run-id needs a non-empty run ID.", 1, "bad_input");
  }
  const prRefs = parsePrRefsFromFlags(flags, repeated);

  let startSpec: StartSpec | undefined;
  if (flags.start === true) {
    startSpec = await addPromptToStart(
      flags,
      buildStartSpec(flags, repeated, { defaultKind: "blueprint", inferAgentFromWorker: true }),
    );
  }

  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factory } = await resolveFactory(ctx);
  const body: Record<string, unknown> = { title };
  if (description !== undefined) body.description = description;
  if (status) body.status = status;
  if (priority) body.priority = priority;
  if (parentTaskId) body.parentTaskId = parentTaskId;
  if (tags.length > 0) body.tags = [...new Set(tags)];
  if (notes !== undefined) body.notes = notes;
  if (linkedRunIds.length > 0) body.linkedRunIds = [...new Set(linkedRunIds)];
  if (prRefs.length > 0) body.prRefs = prRefs;
  if (startSpec) body.start = startSpec.start;

  const { result } = await mutateWithIdempotency<{
    task: TaskRecord;
    run?: Record<string, unknown>;
  }>(ctx, {
    path: `/api/v1/factories/${encodeURIComponent(factory.id)}/tasks`,
    body,
    checkCommand: `${COMMAND} task list --factory ${factory.id}`,
    nextCommand: `${COMMAND} task show ${title} --factory ${factory.id}`,
  });
  const task = result.task;
  const run = result.run;
  const nextCommands: string[] = [];
  if (run?.id) {
    nextCommands.push(`${COMMAND} runs follow ${String(run.id)}`);
    nextCommands.push(`${COMMAND} task show ${task.taskKey} --factory ${factory.id} --with-runs`);
  } else {
    nextCommands.push(`${COMMAND} task show ${task.taskKey} --factory ${factory.id}`);
    nextCommands.push(`${COMMAND} task start ${task.taskKey} --factory ${factory.id}`);
  }
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
    return 0;
  }
  if (run) {
    const runKind = String(run.kind ?? startSpec?.kind ?? "agent");
    ctx.io.stdout(
      `Created task ${task.taskKey} (${task.id}) [${task.status}] and started ${runKind} run ${String(run.id)} [${String(run.status)}]\n`,
    );
  } else {
    ctx.io.stdout(
      `Created task ${task.taskKey} (${task.id}) [${task.status}] — no run was started.\n`,
    );
  }
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function taskUpdate(ctx: RemoteContext, positional: string[]): Promise<number> {
  const { factoryId, taskRef } = await resolveTaskContext(ctx, positional);
  const patch: Record<string, unknown> = {};
  if (ctx.flags.title !== undefined) {
    if (typeof ctx.flags.title !== "string" || !ctx.flags.title.trim()) {
      throw new CliError("--title needs a non-empty value.", 1, "bad_input");
    }
    patch.title = ctx.flags.title.trim();
  }
  const description = await textFromFlagOrFile(ctx.flags, "description", "description-file");
  if (description !== undefined) patch.description = description;
  if (ctx.flags.priority !== undefined) {
    const priority = flagString(ctx.flags, "priority");
    if (!priority || !TASK_PRIORITIES.has(priority)) {
      throw new CliError("--priority must be one of: low, medium, high, urgent.", 1, "bad_input");
    }
    patch.priority = priority;
  }
  if (ctx.flags.status !== undefined) {
    const status = flagString(ctx.flags, "status");
    if (!status || !TASK_STATUSES.has(status)) {
      throw new CliError(
        "--status must be one of: queued, in_progress, needs_you, in_review, done, cancelled.",
        1,
        "bad_input",
      );
    }
    patch.status = status;
  }
  if (ctx.flags.parent !== undefined && ctx.flags["no-parent"] !== undefined) {
    throw new CliError("Use either --parent or --no-parent, not both.", 1, "bad_input");
  }
  if (ctx.flags.parent !== undefined) {
    if (typeof ctx.flags.parent !== "string" || !ctx.flags.parent.trim()) {
      throw new CliError("--parent needs a task ID or DF-N key.", 1, "bad_input");
    }
    patch.parentTaskId = ctx.flags.parent.trim();
  }
  if (ctx.flags["no-parent"] === true) patch.parentTaskId = null;
  if (ctx.flags["clear-tags"] === true && (ctx.flags.tag !== undefined || (ctx.repeated.tag?.length ?? 0) > 0)) {
    throw new CliError("Use either --tag or --clear-tags, not both.", 1, "bad_input");
  }
  if (ctx.flags["clear-tags"] === true) {
    patch.tags = [];
  } else {
    const tags = valuesFor(ctx.flags, ctx.repeated, "tag").map((tag) => tag.trim());
    if (tags.some((tag) => !tag)) throw new CliError("--tag needs a non-empty value.", 1, "bad_input");
    if (tags.length > 0) patch.tags = [...new Set(tags)];
  }
  if (ctx.flags["clear-notes"] === true && ctx.flags.notes !== undefined) {
    throw new CliError("Use either --notes or --clear-notes, not both.", 1, "bad_input");
  }
  if (ctx.flags.notes !== undefined) {
    if (typeof ctx.flags.notes !== "string") throw new CliError("--notes needs a value.", 1, "bad_input");
    patch.notes = ctx.flags.notes;
  }
  if (ctx.flags["clear-notes"] === true) patch.notes = null;
  const expectedVersion = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 });
  if (expectedVersion !== undefined) patch.expectedVersion = expectedVersion;
  if (Object.keys(patch).filter((key) => key !== "expectedVersion").length === 0) {
    throw new CliError(
      "No Task changes were given. Pass --title, --description, --priority, --status, --parent/--no-parent, --tag/--clear-tags, or --notes/--clear-notes.",
      1,
      "bad_input",
      { nextCommand: `${COMMAND} task update ${taskRef} --factory ${factoryId} --help` },
    );
  }
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  let result: { task: TaskRecord };
  try {
    result = await request<{ task: TaskRecord }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}`,
      {
        method: "PATCH",
        body: patch,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        nextCommand: `${COMMAND} task show ${taskRef} --factory ${factoryId}`,
      },
    );
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.task as { version?: unknown } | undefined)?.version === "number"
            ? ((reply.task as { version: number }).version)
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(ctx.rawArgs, { replaceExpectedVersion: currentVersion });
        throw new CliError(
          `Task '${taskRef}' changed. Current version: ${currentVersion}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const nextCommands = [`${COMMAND} task show ${result.task.taskKey} --factory ${factoryId}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    const task = result.task;
    ctx.io.stdout(`Updated task ${task.taskKey} (${task.id}) [${task.status}] v${task.version}\n`);
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function taskDelete(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} task delete <id|DF-N> [--factory <id|name>] [--expected-version n] [--yes] [--json]`, 1, "bad_input");
  }
  const taskRef = positional[0]!.trim();
  await requireConfirmation(flags, { action: `delete task ${taskRef}` });
  const expectedVersion = parseIntegerFlag(flags, "expected-version", { min: 0 });
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factory } = await resolveFactory(ctx);
  const qs = new URLSearchParams();
  if (expectedVersion !== undefined) qs.set("expectedVersion", String(expectedVersion));
  const idempotencyKey = providedIdempotencyKey(flags);
  let result: { deleted: boolean; id: string; taskKey: string };
  try {
    result = await request<{ deleted: boolean; id: string; taskKey: string }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factory.id)}/tasks/${encodeURIComponent(taskRef)}${qs.toString() ? `?${qs.toString()}` : ""}`,
      {
        method: "DELETE",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        nextCommand: `${COMMAND} task list --factory ${factory.id}`,
      },
    );
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.task as { version?: unknown } | undefined)?.version === "number"
            ? ((reply.task as { version: number }).version)
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(rawArgs, { replaceExpectedVersion: currentVersion });
        throw new CliError(
          `Task '${taskRef}' changed. Current version: ${currentVersion}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const nextCommands = [
    `${COMMAND} task list --factory ${factory.id}`,
    `${COMMAND} runs list --factory ${factory.id}`,
  ];
  if (withJson(flags)) {
    ctx.io.stdout(
      `${JSON.stringify({ ...result, runsRemain: true, nextCommands }, null, 2)}\n`,
    );
  } else {
    io.stdout(
      `Deleted task ${result.taskKey} (${result.id}). Its runs and history remain.\n`,
    );
    printNextCommands(io, nextCommands);
  }
  return 0;
}

async function taskStart(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} task start <id|DF-N> [--factory <id|name>] [--kind agent|blueprint] ... [--json]`,
      1,
      "bad_input",
    );
  }
  const taskRef = positional[0]!.trim();
  const spec = await addPromptToStart(
    flags,
    buildStartSpec(flags, repeated, { defaultKind: "blueprint", inferAgentFromWorker: true }),
  );
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factory } = await resolveFactory(ctx);
  const { result } = await mutateWithIdempotency<{ run?: Record<string, unknown> }>(ctx, {
    path: `/api/v1/factories/${encodeURIComponent(factory.id)}/tasks/${encodeURIComponent(taskRef)}/runs`,
    body: spec.start,
    checkCommand: `${COMMAND} task show ${taskRef} --factory ${factory.id} --with-runs`,
    nextCommand: `${COMMAND} runs follow <run-id>`,
  });
  const run = result.run ?? {};
  const nextCommands = [
    ...(run.id ? [`${COMMAND} runs follow ${String(run.id)}`] : []),
    `${COMMAND} task show ${taskRef} --factory ${factory.id} --with-runs`,
  ];
  if (withJson(flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
    return 0;
  }
  io.stdout(
    `Started ${String(run.kind ?? spec.kind)} run ${String(run.id ?? "")} [${String(run.status ?? "queued")}] for task ${taskRef}\n`,
  );
  printNextCommands(io, nextCommands);
  return 0;
}

async function taskLinkRun(
  ctx: RemoteContext,
  positional: string[],
  mode: "link" | "unlink",
): Promise<number> {
  if (positional.length !== 2 || !positional[0]?.trim() || !positional[1]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} task ${mode}-run <id|DF-N> <run-id> [--factory <id|name>] [--expected-version n] [--json]`,
      1,
      "bad_input",
    );
  }
  const taskRef = positional[0]!.trim();
  const runId = positional[1]!.trim();
  const { factoryId } = await resolveTaskContext(ctx, [taskRef]);
  const existing = await request<{ task: TaskRecord }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}`,
    { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
  );
  const current = existing.task;
  const nextLinks =
    mode === "link"
      ? current.linkedRunIds.includes(runId)
        ? current.linkedRunIds
        : [...current.linkedRunIds, runId]
      : current.linkedRunIds.filter((id) => id !== runId);
  const changed = nextLinks.length !== current.linkedRunIds.length || nextLinks.some((id, i) => id !== current.linkedRunIds[i]);
  const expectedVersion = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 }) ?? current.version;
  let task = current;
  if (changed) {
    const idempotencyKey = providedIdempotencyKey(ctx.flags);
    try {
      const updated = await request<{ task: TaskRecord }>(
        ctx,
        `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(current.id)}`,
        {
          method: "PATCH",
          body: { linkedRunIds: nextLinks, expectedVersion },
          ...(idempotencyKey ? { idempotencyKey } : {}),
          nextCommand: `${COMMAND} task show ${current.taskKey} --factory ${factoryId} --with-runs`,
        },
      );
      task = updated.task;
    } catch (err) {
      if (err instanceof RefusedError && err.status === 409) {
        const reply = err.reply as Record<string, unknown>;
        const version =
          typeof reply.currentVersion === "number"
            ? reply.currentVersion
            : typeof (reply.task as { version?: unknown } | undefined)?.version === "number"
              ? (reply.task as { version: number }).version
              : undefined;
        if (version !== undefined) {
          const retry = retryCommandFrom(ctx.rawArgs, { replaceExpectedVersion: version });
          throw new CliError(
            `Task '${taskRef}' changed. Current version: ${version}. Retry: ${retry}`,
            1,
            "conflict",
            { code: err.code, nextCommand: retry },
          );
        }
      }
      throw err;
    }
  }
  const nextCommands = [
    `${COMMAND} task show ${task.taskKey} --factory ${factoryId} --with-runs`,
    ...(task.linkedRunIds[0] ? [`${COMMAND} runs show ${task.linkedRunIds[0]}`] : []),
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify({ task, changed, linkedRunIds: task.linkedRunIds, nextCommands }, null, 2)}\n`,
    );
  } else {
    ctx.io.stdout(
      `Task ${task.taskKey}: linkedRunIds=[${task.linkedRunIds.join(", ")}]${changed ? "" : " (unchanged)"}\n`,
    );
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function taskPr(
  ctx: RemoteContext,
  positional: string[],
  mode: "add" | "remove",
): Promise<number> {
  if (mode === "add") {
    if (positional.length !== 2 || !positional[0]?.trim() || !positional[1]?.trim()) {
      throw new CliError(
        `Usage: ${COMMAND} task add-pr <id|DF-N> <url> [--factory <id|name>] [--number n] [--repo owner/name] [--title text] [--state open|draft|merged|closed] [--expected-version n] [--json]`,
        1,
        "bad_input",
      );
    }
  } else if (positional.length !== 2 || !positional[0]?.trim() || !positional[1]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} task remove-pr <id|DF-N> <url> [--factory <id|name>] [--expected-version n] [--json]`,
      1,
      "bad_input",
    );
  }
  const taskRef = positional[0]!.trim();
  const url = positional[1]!.trim();
  const { factoryId } = await resolveTaskContext(ctx, [taskRef]);
  const existing = await request<{ task: TaskRecord }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}`,
    { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
  );
  const current = existing.task;
  let nextPrs: TaskPrRef[];
  if (mode === "add") {
    const ref = taskPrRefFromFlags(ctx.flags, url);
    const index = current.prRefs.findIndex((pr) => pr.url === url);
    if (index === -1) nextPrs = [...current.prRefs, ref];
    else {
      nextPrs = current.prRefs.map((pr, i) => (i === index ? { ...pr, ...ref } : pr));
    }
  } else {
    nextPrs = current.prRefs.filter((pr) => pr.url !== url);
  }
  const changed = JSON.stringify(nextPrs) !== JSON.stringify(current.prRefs);
  const expectedVersion = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 }) ?? current.version;
  let task = current;
  if (changed) {
    const idempotencyKey = providedIdempotencyKey(ctx.flags);
    try {
      const updated = await request<{ task: TaskRecord }>(
        ctx,
        `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(current.id)}`,
        {
          method: "PATCH",
          body: { prRefs: nextPrs, expectedVersion },
          ...(idempotencyKey ? { idempotencyKey } : {}),
          nextCommand: `${COMMAND} task show ${current.taskKey} --factory ${factoryId}`,
        },
      );
      task = updated.task;
    } catch (err) {
      if (err instanceof RefusedError && err.status === 409) {
        const reply = err.reply as Record<string, unknown>;
        const version =
          typeof reply.currentVersion === "number"
            ? reply.currentVersion
            : typeof (reply.task as { version?: unknown } | undefined)?.version === "number"
              ? (reply.task as { version: number }).version
              : undefined;
        if (version !== undefined) {
          const retry = retryCommandFrom(ctx.rawArgs, { replaceExpectedVersion: version });
          throw new CliError(
            `Task '${taskRef}' changed. Current version: ${version}. Retry: ${retry}`,
            1,
            "conflict",
            { code: err.code, nextCommand: retry },
          );
        }
      }
      throw err;
    }
  }
  const nextCommands = [`${COMMAND} task show ${task.taskKey} --factory ${factoryId}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify({ task, changed, prRefs: task.prRefs, nextCommands }, null, 2)}\n`,
    );
  } else {
    ctx.io.stdout(`Task ${task.taskKey}: PRs=[${task.prRefs.map((pr) => pr.url).join(", ")}]${changed ? "" : " (unchanged)"}\n`);
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function taskRuns(ctx: RemoteContext, positional: string[]): Promise<number> {
  const { factoryId, taskRef } = await resolveTaskContext(ctx, positional);
  const result = await request<{ runs?: Record<string, unknown>[] }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks/${encodeURIComponent(taskRef)}/runs`,
    { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
  );
  const runs = result.runs ?? [];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(runs, null, 2)}\n`);
    return 0;
  }
  if (runs.length === 0) {
    ctx.io.stdout(`No runs linked to task ${taskRef}.\n`);
  } else {
    for (const run of runs) {
      ctx.io.stdout(
        `${String(run.id)}  [${String(run.kind ?? "agent")}:${String(run.status)}]${run.stageName ? ` stage=${String(run.stageName)}` : ""}${run.workerName ? ` worker=${String(run.workerName)}` : ""}  ${cleanText(String(run.title ?? ""))}\n`,
      );
    }
  }
  if (runs[0]?.id) {
    printNextCommands(ctx.io, [`${COMMAND} runs show ${String(runs[0].id)}`]);
  }
  return 0;
}

export async function runTaskCommand(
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
      `Usage: ${COMMAND} task <list|show|create|update|delete|start|link-run|unlink-run|add-pr|remove-pr|runs> ...\n       ${COMMAND} task --help`,
      1,
      "bad_input",
    );
  }
  if (
    ![
      "list",
      "show",
      "create",
      "update",
      "delete",
      "start",
      "link-run",
      "unlink-run",
      "add-pr",
      "remove-pr",
      "runs",
    ].includes(subcommand)
  ) {
    throw new CliError(
      `Unknown task subcommand '${cleanText(subcommand)}'. Use list, show, create, update, delete, start, link-run, unlink-run, add-pr, remove-pr, or runs.`,
      1,
      "bad_input",
    );
  }
  if (subcommand === "create") {
    return taskCreate(io, rest, flags, repeated, exitMode, rawArgs);
  }
  if (subcommand === "delete") {
    return taskDelete(io, rest, flags, repeated, exitMode, rawArgs);
  }
  if (subcommand === "start") {
    return taskStart(io, rest, flags, repeated, exitMode, rawArgs);
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "list":
      return taskList(ctx);
    case "show":
      return taskShow(ctx, rest);
    case "update":
      return taskUpdate(ctx, rest);
    case "link-run":
      return taskLinkRun(ctx, rest, "link");
    case "unlink-run":
      return taskLinkRun(ctx, rest, "unlink");
    case "add-pr":
      return taskPr(ctx, rest, "add");
    case "remove-pr":
      return taskPr(ctx, rest, "remove");
    case "runs":
      return taskRuns(ctx, rest);
    default:
      throw new CliError(`Unknown task subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}
