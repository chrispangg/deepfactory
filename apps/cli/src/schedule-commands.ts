import type { FactoryScheduleRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  flagString,
  mutateWithIdempotency,
  nextCommandsPayload,
  printNextCommands,
  request,
  resolveFactory,
  textFromFlagOrFile,
  withJson,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { COMMAND } from "./names.ts";
import { providedIdempotencyKey, requireConfirmation } from "./safety.ts";
import { addPromptToStart, buildStartSpec } from "./task-commands.ts";
import { cleanText } from "./servers.ts";

interface ScheduleRunResponse {
  schedule: FactoryScheduleRecord;
  run?: Record<string, unknown>;
  kind?: string;
}

const SCHEDULE_LAUNCH_FLAGS = [
  "kind",
  "worker",
  "harness",
  "model",
  "reasoning-level",
  "runner",
  "start-stage",
  "prompt",
  "prompt-file",
  "title",
  "repo",
  "max-run-tokens",
  "max-run-cost-usd",
  "max-task-tokens",
  "max-task-cost-usd",
] as const;

function usageLine(action: string): string {
  return `${COMMAND} schedule ${action} ...`;
}

function validateCronFlag(flags: Flags): string {
  const raw = flagString(flags, "cron");
  if (flags.cron === true || flags.cron === "") {
    throw new CliError("--cron needs a 5-field UTC cron expression.", 1, "bad_input");
  }
  if (!raw || !raw.trim()) {
    throw new CliError(
      "--cron is required: a 5-field UTC cron expression, for example \"0 2 * * *\".",
      1,
      "bad_input",
    );
  }
  return raw.trim().replace(/\s+/g, " ");
}

function summarizeSchedule(schedule: FactoryScheduleRecord): Record<string, unknown> {
  return {
    id: schedule.id,
    factoryId: schedule.factoryId,
    name: schedule.name,
    ...(schedule.description ? { description: schedule.description } : {}),
    cron: schedule.cron,
    enabled: schedule.enabled,
    kind: schedule.kind,
    prompt: schedule.launch.prompt,
    ...(schedule.launch.title ? { title: schedule.launch.title } : {}),
    ...(schedule.launch.repo ? { repo: schedule.launch.repo } : {}),
    ...(schedule.launch.worker ? { worker: schedule.launch.worker } : {}),
    ...(schedule.launch.harness ? { harness: schedule.launch.harness } : {}),
    ...(schedule.launch.model ? { model: schedule.launch.model } : {}),
    ...(schedule.launch.startStage ? { startStage: schedule.launch.startStage } : {}),
    ...(schedule.nextRunAt !== undefined ? { nextRunAt: schedule.nextRunAt } : {}),
    ...(schedule.lastRunAt ? { lastRunAt: schedule.lastRunAt } : {}),
    ...(schedule.lastRunId ? { lastRunId: schedule.lastRunId } : {}),
    ...(schedule.lastError ? { lastError: schedule.lastError } : {}),
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
}

async function listSchedules(ctx: RemoteContext): Promise<FactoryScheduleRecord[]> {
  const { factory } = await resolveFactory(ctx);
  const data = await request<{ schedules: FactoryScheduleRecord[] }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}/schedules`,
    { nextCommand: `${COMMAND} schedule list --factory ${factory.id}` },
  );
  return data.schedules ?? [];
}

async function resolveSchedule(
  ctx: RemoteContext,
  ref: string,
): Promise<{ factoryId: string; schedule: FactoryScheduleRecord }> {
  const leaf = ref.trim();
  if (!leaf) {
    throw new CliError("A schedule ID or name is required.", 1, "bad_input");
  }
  const { factory } = await resolveFactory(ctx);
  const schedules = await listSchedules(ctx);
  const byId = schedules.find((item) => item.id === leaf);
  if (byId) return { factoryId: factory.id, schedule: byId };
  const byName = schedules.filter((item) => item.name === leaf);
  if (byName.length === 1) return { factoryId: factory.id, schedule: byName[0]! };
  if (byName.length > 1) {
    throw new CliError(
      `Schedule name '${cleanText(leaf)}' matches multiple schedules: ${byName
        .map((item) => `${item.id} (${item.name})`)
        .join(", ")}. Pass a schedule ID instead.`,
      1,
      "bad_input",
      { nextCommand: `${COMMAND} schedule list --factory ${factory.id}` },
    );
  }
  throw new CliError(
    `Schedule '${cleanText(leaf)}' not found in factory '${factory.id}'.`,
    1,
    "not_found",
    { nextCommand: `${COMMAND} schedule list --factory ${factory.id}` },
  );
}

function scheduleLaunchFromSpec(start: Record<string, unknown>): Record<string, unknown> {
  const launch: Record<string, unknown> = {};
  for (const key of [
    "kind",
    "worker",
    "harness",
    "model",
    "reasoningLevel",
    "runner",
    "startStage",
    "prompt",
    "title",
    "repo",
    "budget",
  ]) {
    if (start[key] !== undefined) launch[key] = start[key];
  }
  return launch;
}

async function scheduleShow(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1) {
    throw new CliError(
      `Usage: ${usageLine("show <id|name>")} [--factory <id|name>] [--json]`,
      1,
      "bad_input",
    );
  }
  const { factoryId, schedule } = await resolveSchedule(ctx, positional[0]!);
  const nextCommands = [
    `${COMMAND} schedule update ${schedule.id} --factory ${factoryId} ${schedule.enabled ? "--disabled" : "--enabled"}`,
    `${COMMAND} schedule run ${schedule.id} --factory ${factoryId}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(nextCommandsPayload({ schedule }, nextCommands), null, 2)}\n`,
    );
    return 0;
  }
  ctx.io.stdout(
    `${schedule.id}  ${schedule.name}  [${schedule.enabled ? "enabled" : "disabled"}]  ${schedule.kind}  cron="${schedule.cron}"\n`,
  );
  ctx.io.stdout(`  prompt: ${cleanText(schedule.launch.prompt)}\n`);
  if (schedule.launch.worker) ctx.io.stdout(`  worker: ${schedule.launch.worker}\n`);
  if (schedule.launch.startStage) ctx.io.stdout(`  startStage: ${schedule.launch.startStage}\n`);
  if (schedule.nextRunAt) ctx.io.stdout(`  nextRunAt: ${schedule.nextRunAt}\n`);
  if (schedule.lastRunAt) {
    ctx.io.stdout(
      `  lastRunAt: ${schedule.lastRunAt}${schedule.lastRunId ? ` (${schedule.lastRunId})` : ""}\n`,
    );
  }
  if (schedule.lastError) ctx.io.stdout(`  lastError: ${cleanText(schedule.lastError)}\n`);
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function scheduleList(ctx: RemoteContext): Promise<number> {
  const schedules = await listSchedules(ctx);
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(schedules.map(summarizeSchedule), null, 2)}\n`);
    return 0;
  }
  if (schedules.length === 0) {
    const { factory } = await resolveFactory(ctx);
    ctx.io.stdout(
      `No schedules in factory '${factory.name}'. Create one: ${COMMAND} schedule create --factory ${factory.name} --name nightly --cron "0 2 * * *" --prompt "..."\n`,
    );
    return 0;
  }
  for (const schedule of schedules) {
    ctx.io.stdout(
      `${schedule.id}  ${schedule.name}  [${schedule.enabled ? "enabled" : "disabled"}]  ${schedule.kind}  ${schedule.cron}  next=${schedule.nextRunAt ?? "never"}${
        schedule.lastError ? `  lastError=${cleanText(schedule.lastError)}` : ""
      }\n`,
    );
  }
  return 0;
}

async function scheduleCreate(
  io: CliIo,
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  const nameRaw = flagString(flags, "name");
  if (flags.name === true || flags.name === "" || !nameRaw?.trim()) {
    throw new CliError("--name is required for schedule create.", 1, "bad_input");
  }
  const cron = validateCronFlag(flags);
  const description = flagString(flags, "description");
  if (flags.description === true || flags.description === "") {
    throw new CliError("--description needs a value.", 1, "bad_input");
  }
  if (flags.enabled !== undefined && flags.disabled !== undefined) {
    throw new CliError("Use either --enabled or --disabled, not both.", 1, "bad_input");
  }
  const spec = await addPromptToStart(
    flags,
    buildStartSpec(flags, repeated, { defaultKind: "agent", inferAgentFromWorker: true }),
  );
  if (typeof spec.start.prompt !== "string" || !spec.start.prompt.trim()) {
    throw new CliError(
      "--prompt or --prompt-file is required (the prompt the scheduled run receives).",
      1,
      "bad_input",
    );
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factory } = await resolveFactory(ctx);
  const body: Record<string, unknown> = {
    name: nameRaw.trim(),
    cron,
    kind: spec.kind,
    ...scheduleLaunchFromSpec(spec.start),
  };
  delete body.kind;
  body.kind = spec.kind;
  const title = flagString(flags, "title");
  if (flags.title === true || flags.title === "") {
    throw new CliError("--title needs a value.", 1, "bad_input");
  }
  if (title !== undefined) body.title = title;
  if (description !== undefined) body.description = description;
  if (flags.disabled === true) body.enabled = false;
  const { result } = await mutateWithIdempotency<{ schedule: FactoryScheduleRecord }>(ctx, {
    path: `/api/v1/factories/${encodeURIComponent(factory.id)}/schedules`,
    body,
    checkCommand: `${COMMAND} schedule list --factory ${factory.id}`,
    nextCommand: `${COMMAND} schedule show ${nameRaw.trim()} --factory ${factory.id}`,
  });
  const schedule = result.schedule;
  const nextCommands = [
    `${COMMAND} schedule show ${schedule.id} --factory ${factory.id}`,
    `${COMMAND} schedule run ${schedule.id} --factory ${factory.id}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(nextCommandsPayload({ schedule }, nextCommands), null, 2)}\n`,
    );
    return 0;
  }
  ctx.io.stdout(
    `Created schedule ${schedule.name} (${schedule.id}) [${schedule.enabled ? "enabled" : "disabled"}] ${schedule.kind} cron="${schedule.cron}" next=${schedule.nextRunAt ?? "never"}\n`,
  );
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function scheduleUpdate(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1) {
    throw new CliError(
      `Usage: ${usageLine("update <id|name>")} [--factory <id|name>] [--name ...] [--cron ...] [--prompt ...] [--enabled|--disabled] [--json]`,
      1,
      "bad_input",
    );
  }
  const { factoryId, schedule } = await resolveSchedule(ctx, positional[0]!);
  const patch: Record<string, unknown> = {};
  if (ctx.flags.name !== undefined) {
    if (typeof ctx.flags.name !== "string" || !ctx.flags.name.trim()) {
      throw new CliError("--name needs a non-empty value.", 1, "bad_input");
    }
    patch.name = ctx.flags.name.trim();
  }
  if (ctx.flags.cron !== undefined) patch.cron = validateCronFlag(ctx.flags);
  const description = await textFromFlagOrFile(ctx.flags, "description", "description-file");
  if (description !== undefined) patch.description = description;
  if (ctx.flags["clear-description"] === true) {
    if (description !== undefined) {
      throw new CliError("Use either --description or --clear-description, not both.", 1, "bad_input");
    }
    patch.description = null;
  }
  if (ctx.flags.enabled === true && ctx.flags.disabled === true) {
    throw new CliError("Use either --enabled or --disabled, not both.", 1, "bad_input");
  }
  if (ctx.flags.enabled === true) patch.enabled = true;
  if (ctx.flags.disabled === true) patch.enabled = false;
  if (ctx.flags.title !== undefined) {
    if (typeof ctx.flags.title !== "string" || !ctx.flags.title.trim()) {
      throw new CliError("--title needs a non-empty value.", 1, "bad_input");
    }
    patch.title = ctx.flags.title.trim();
  }

  const launchFlagPresent = SCHEDULE_LAUNCH_FLAGS.some((flag) => ctx.flags[flag] !== undefined);
  if (launchFlagPresent) {
    const spec = await addPromptToStart(
      ctx.flags,
      buildStartSpec(ctx.flags, ctx.repeated, {
        defaultKind: schedule.kind,
        inferAgentFromWorker: true,
      }),
    );
    const launch = scheduleLaunchFromSpec(spec.start);
    delete launch.kind;
    Object.assign(patch, launch);
    if (ctx.flags.kind !== undefined || spec.kind !== schedule.kind) patch.kind = spec.kind;
  }
  if (Object.keys(patch).length === 0) {
    throw new CliError(
      "No schedule changes were given. Pass --name, --cron, --description/--clear-description, --enabled/--disabled, --kind, or launch flags such as --prompt or --worker.",
      1,
      "bad_input",
      { nextCommand: `${COMMAND} schedule update ${schedule.id} --factory ${factoryId} --help` },
    );
  }
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  const result = await request<{ schedule: FactoryScheduleRecord }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(schedule.id)}`,
    {
      method: "PATCH",
      body: patch,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      nextCommand: `${COMMAND} schedule show ${schedule.id} --factory ${factoryId}`,
    },
  );
  const updated = result.schedule;
  const nextCommands = [
    `${COMMAND} schedule show ${updated.id} --factory ${factoryId}`,
    ...(updated.enabled
      ? [`${COMMAND} schedule run ${updated.id} --factory ${factoryId}`]
      : [`${COMMAND} schedule update ${updated.id} --factory ${factoryId} --enabled`]),
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(nextCommandsPayload({ schedule: updated }, nextCommands), null, 2)}\n`,
    );
    return 0;
  }
  ctx.io.stdout(
    `Updated schedule ${updated.name} (${updated.id}) [${updated.enabled ? "enabled" : "disabled"}] ${updated.kind} cron="${updated.cron}" next=${updated.nextRunAt ?? "never"}\n`,
  );
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function scheduleDelete(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${usageLine("delete <id|name>")} [--factory <id|name>] [--yes] [--json]`,
      1,
      "bad_input",
    );
  }
  const ref = positional[0]!.trim();
  await requireConfirmation(flags, { action: `delete schedule ${ref}` });
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factoryId, schedule } = await resolveSchedule(ctx, ref);
  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  const result = await request<{ ok: boolean; deleted: boolean; id: string }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(schedule.id)}`,
    {
      method: "DELETE",
      ...(idempotencyKey ? { idempotencyKey } : {}),
      nextCommand: `${COMMAND} schedule list --factory ${factoryId}`,
    },
  );
  const nextCommands = [`${COMMAND} schedule list --factory ${factoryId}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(nextCommandsPayload(result, nextCommands), null, 2)}\n`);
    return 0;
  }
  ctx.io.stdout(`Deleted schedule ${schedule.name} (${schedule.id}).\n`);
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function scheduleRun(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${usageLine("run <id|name>")} [--factory <id|name>] [--json]`,
      1,
      "bad_input",
    );
  }
  const { factoryId, schedule } = await resolveSchedule(ctx, positional[0]!);
  const result = await request<ScheduleRunResponse>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factoryId)}/schedules/${encodeURIComponent(schedule.id)}/run`,
    {
      method: "POST",
      nextCommand: `${COMMAND} schedule show ${schedule.id} --factory ${factoryId}`,
    },
  );
  const runId = typeof result.run?.id === "string" ? result.run.id : undefined;
  const nextCommands = [
    ...(runId ? [`${COMMAND} runs follow ${runId}`] : []),
    `${COMMAND} schedule show ${schedule.id} --factory ${factoryId}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(
        nextCommandsPayload(
          { schedule: result.schedule, ...(result.run ? { run: result.run } : {}), kind: result.kind },
          nextCommands,
        ),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  ctx.io.stdout(
    `Started ${result.kind ?? schedule.kind} run ${runId ?? "(unknown id)"} from schedule ${schedule.name} (${schedule.id}).\n`,
  );
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

export async function runScheduleCommand(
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
      `Usage: ${COMMAND} schedule <list|show|create|update|delete|run> ...\n       ${COMMAND} schedule --help`,
      1,
      "bad_input",
    );
  }
  if (!["list", "show", "create", "update", "delete", "run"].includes(subcommand)) {
    throw new CliError(
      `Unknown schedule subcommand '${cleanText(subcommand)}'. Use list, show, create, update, delete, or run.`,
      1,
      "bad_input",
    );
  }
  if (subcommand === "create") return scheduleCreate(io, flags, repeated, exitMode, rawArgs);
  if (subcommand === "delete") {
    return scheduleDelete(io, rest, flags, repeated, exitMode, rawArgs);
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "list":
      return scheduleList(ctx);
    case "show":
      return scheduleShow(ctx, rest);
    case "update":
      return scheduleUpdate(ctx, rest);
    case "run":
      return scheduleRun(ctx, rest);
    default:
      throw new CliError(`Unknown schedule subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}
