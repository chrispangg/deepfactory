import type { FactoryRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  csvValues,
  flagString,
  mutateWithIdempotency,
  nextCommandsPayload,
  parseIntegerFlag,
  parseRepoSpec,
  printNextCommands,
  rejectBooleanValue,
  repoKey,
  request,
  resolveFactory,
  retryCommandFrom,
  summarizeTaskRow,
  textFromFlagOrFile,
  valuesFor,
  withJson,
  type FactoryListEntry,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { COMMAND } from "./names.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { providedIdempotencyKey } from "./safety.ts";
import { RefusedError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

const FACTORY_STATUSES = new Set(["active", "paused", "archived"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "paused_on_gate", "cancelling"]);
const ACTIVE_BLUEPRINT_STATUSES = new Set(["queued", "running", "waiting_on_gate"]);

interface FactoryDetail {
  factory: FactoryRecord;
  messages?: Array<{ id: string; seq: number; role: string; content: string; createdAt?: string }>;
  runs?: Array<Record<string, unknown>>;
  blueprintRuns?: Array<Record<string, unknown>>;
  gates?: Array<Record<string, unknown>>;
  questions?: Array<Record<string, unknown>>;
}

function summarizeFactory(entry: FactoryListEntry): Record<string, unknown> {
  const factory = entry.factory;
  return {
    id: factory.id,
    name: factory.name,
    status: factory.status,
    version: factory.version,
    ...(factory.goal ? { goal: factory.goal } : {}),
    definitionMode: factory.definitionMode,
    ...(factory.definitionName ? { definitionName: factory.definitionName } : {}),
    repoCount: factory.repos.length,
    repos: factory.repos,
    activeRunsCount: entry.activeRunsCount ?? 0,
    activeBlueprintRunsCount: entry.activeBlueprintRunsCount ?? 0,
    openGatesCount: entry.openGatesCount ?? 0,
    updatedAt: factory.updatedAt,
  };
}

function validateStatusList(raw: string[] | undefined): void {
  if (!raw) return;
  for (const status of raw) {
    if (!FACTORY_STATUSES.has(status)) {
      throw new CliError(
        `--status must be one of: active, paused, archived. Got '${cleanText(status)}'.`,
        1,
        "bad_input",
      );
    }
  }
}

async function listFactories(ctx: RemoteContext): Promise<number> {
  const cursor = parseCursorFlags(ctx.flags, 50, 200);
  const statuses = csvValues(ctx.flags, "status");
  validateStatusList(statuses);
  const qs = new URLSearchParams();
  if (statuses?.length) qs.set("status", statuses.join(","));
  if (cursor.limit !== undefined) qs.set("limit", String(cursor.limit));
  if (cursor.cursor) qs.set("cursor", cursor.cursor);
  const data = await request<{ factories?: FactoryListEntry[]; nextCursor?: string }>(
    ctx,
    `/api/v1/factories${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} factory list` },
  );
  const entries = data.factories ?? [];
  const rows = entries.map(summarizeFactory);
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(rows, null, 2)}\n`);
  } else if (rows.length === 0) {
    ctx.io.stdout(
      `No factories found. Create one: ${COMMAND} factory create --name <name>\n`,
    );
  } else {
    for (const entry of entries) {
      const f = entry.factory;
      ctx.io.stdout(
        `${f.id}  ${f.name}  [${f.status}]  repos=${f.repos.length}  activeRuns=${entry.activeRunsCount ?? 0}  activeBlueprints=${entry.activeBlueprintRunsCount ?? 0}  openGates=${entry.openGatesCount ?? 0}\n`,
      );
    }
  }
  emitMoreResultsNotice(
    ctx.io,
    ctx.flags,
    data.nextCursor,
    `${COMMAND} factory list`,
  );
  return 0;
}

async function showFactory(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length > 1) {
    throw new CliError(`Usage: ${COMMAND} factory show [<id|name>] [--messages] [--after-seq n] [--limit n] [--json]`, 1, "bad_input");
  }
  const explicit = positional[0];
  const { factory } = await resolveFactory(ctx, explicit);
  const limit = parseIntegerFlag(ctx.flags, "limit", { min: 1 });
  const afterSeq = parseIntegerFlag(ctx.flags, "after-seq", { min: 0 });
  const qs = new URLSearchParams();
  if (limit !== undefined) qs.set("limit", String(limit));
  if (afterSeq !== undefined) qs.set("afterSeq", String(afterSeq));
  const detail = await request<FactoryDetail>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} factory list` },
  );
  const f = detail.factory;
  const counts = {
    repoCount: f.repos.length,
    activeRunsCount: (detail.runs ?? []).filter((run) => ACTIVE_RUN_STATUSES.has(String(run.status))).length,
    activeBlueprintRunsCount: (detail.blueprintRuns ?? []).filter((run) =>
      ACTIVE_BLUEPRINT_STATUSES.has(String(run.status)),
    ).length,
    openGatesCount: (detail.gates ?? []).filter((gate) => (gate.status ?? "open") === "open").length,
    openQuestionsCount: (detail.questions ?? []).filter((q) => (q.status ?? "open") === "open").length,
  };
  const includeMessages = ctx.flags.messages === true;
  const nextCommands = [
    `${COMMAND} factory status ${f.id}`,
    `${COMMAND} task list --factory ${f.id}`,
    `${COMMAND} library list --factory ${f.id}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(
        {
          factory: f,
          counts,
          ...(includeMessages ? { messages: detail.messages ?? [] } : {}),
          nextCommands,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  ctx.io.stdout(`Factory: ${f.name} (${f.id})\n`);
  ctx.io.stdout(`Status: ${f.status}  Version: ${f.version}  Definition: ${f.definitionMode}${f.definitionName ? ` (${f.definitionName})` : ""}\n`);
  if (f.goal) ctx.io.stdout(`Goal: ${f.goal}\n`);
  if (f.instructions) ctx.io.stdout(`Instructions: ${f.instructions}\n`);
  ctx.io.stdout(`Repositories (${f.repos.length}):\n`);
  if (f.repos.length === 0) ctx.io.stdout("  (none)\n");
  for (const repo of f.repos) {
    ctx.io.stdout(`  - ${repo.cloneUrl ?? `${repo.codeForge ?? "github"}:${repo.owner ?? ""}/${repo.name ?? ""}`}\n`);
  }
  ctx.io.stdout(
    `Counts: activeRuns=${counts.activeRunsCount} activeBlueprints=${counts.activeBlueprintRunsCount} openGates=${counts.openGatesCount} openQuestions=${counts.openQuestionsCount}\n`,
  );
  if (includeMessages) {
    const messages = detail.messages ?? [];
    ctx.io.stdout(`Recent messages (${messages.length}):\n`);
    if (messages.length === 0) ctx.io.stdout("  (none)\n");
    for (const message of messages) {
      ctx.io.stdout(`  [${message.seq}] ${message.role}: ${cleanText(message.content)}\n`);
    }
  }
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

async function createFactory(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length > 0) {
    throw new CliError(
      `Usage: ${COMMAND} factory create --name <name> [--goal <text>|--goal-file <file>] [--instructions <text>|--instructions-file <file>] [--repo <spec>]... [--definition-mode auto|repo|server] [--definition-name <name>] [--if-not-exists] [--json]`,
      1,
      "bad_input",
    );
  }
  const nameRaw = ctx.flags.name;
  if (typeof nameRaw !== "string" || !nameRaw.trim()) {
    throw new CliError("--name is required for factory create.", 1, "bad_input", {
      nextCommand: `${COMMAND} factory create --name <name>`,
    });
  }
  const goal = await textFromFlagOrFile(ctx.flags, "goal", "goal-file");
  const instructions = await textFromFlagOrFile(ctx.flags, "instructions", "instructions-file");
  const repos = valuesFor(ctx.flags, ctx.repeated, "repo").map(parseRepoSpec);
  const definitionMode = flagString(ctx.flags, "definition-mode");
  if (definitionMode && !["auto", "repo", "server"].includes(definitionMode)) {
    throw new CliError("--definition-mode must be one of: auto, repo, server.", 1, "bad_input");
  }
  const definitionName = flagString(ctx.flags, "definition-name");
  if (ctx.flags["if-not-exists"] !== undefined) rejectBooleanValue(ctx.flags, "if-not-exists");
  const body: Record<string, unknown> = { name: nameRaw.trim() };
  if (goal !== undefined) body.goal = goal;
  if (instructions !== undefined) body.instructions = instructions;
  if (repos.length > 0) body.repos = repos;
  if (definitionMode) body.definitionMode = definitionMode;
  if (definitionName !== undefined) body.definitionName = definitionName;
  if (ctx.flags["if-not-exists"] === true) body.ifNotExists = true;

  const { result } = await mutateWithIdempotency<{ factory: FactoryRecord; existing?: boolean }>(
    ctx,
    {
      path: "/api/v1/factories",
      body,
      checkCommand: `${COMMAND} factory list`,
      nextCommand: `${COMMAND} factory show <id>`,
    },
  );
  const factory = result.factory;
  const nextCommands = [
    `${COMMAND} factory show ${factory.id}`,
    `${COMMAND} task create --factory ${factory.id} "<title>"`,
    `${COMMAND} factory message ${factory.id} "<message>"`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(nextCommandsPayload(result, nextCommands), null, 2)}\n`);
  } else {
    if (result.existing) {
      ctx.io.stdout(`Factory '${factory.name}' already exists: ${factory.id} [${factory.status}]\n`);
    } else {
      ctx.io.stdout(`Created factory ${factory.id} (${factory.name}) [${factory.status}]\n`);
    }
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function updateFactory(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length > 1) {
    throw new CliError(
      `Usage: ${COMMAND} factory update [<id|name>] [--name <name>] [--goal <text>] [--instructions <text>] [--status active|paused|archived] [--add-repo <spec>]... [--remove-repo <spec>]... [--expected-version n] [--json]`,
      1,
      "bad_input",
    );
  }
  const { factory } = await resolveFactory(ctx, positional[0]);
  const detail = await request<FactoryDetail>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}`,
    { nextCommand: `${COMMAND} factory show ${factory.id}` },
  );
  const current = detail.factory;
  const patch: Record<string, unknown> = {};
  if (ctx.flags.name !== undefined) {
    if (typeof ctx.flags.name !== "string" || !ctx.flags.name.trim()) {
      throw new CliError("--name needs a non-empty value.", 1, "bad_input");
    }
    patch.name = ctx.flags.name.trim();
  }
  const goal = await textFromFlagOrFile(ctx.flags, "goal", "goal-file");
  if (goal !== undefined) patch.goal = goal;
  const instructions = await textFromFlagOrFile(ctx.flags, "instructions", "instructions-file");
  if (instructions !== undefined) patch.instructions = instructions;
  const definitionMode = flagString(ctx.flags, "definition-mode");
  if (definitionMode) {
    if (!["auto", "repo", "server"].includes(definitionMode)) {
      throw new CliError("--definition-mode must be one of: auto, repo, server.", 1, "bad_input");
    }
    patch.definitionMode = definitionMode;
  }
  const definitionName = flagString(ctx.flags, "definition-name");
  if (definitionName !== undefined) patch.definitionName = definitionName;
  const status = flagString(ctx.flags, "status");
  if (status) {
    if (!FACTORY_STATUSES.has(status)) {
      throw new CliError("--status must be one of: active, paused, archived.", 1, "bad_input");
    }
    patch.status = status;
  }

  const addSpecs = valuesFor(ctx.flags, ctx.repeated, "add-repo").map(parseRepoSpec);
  const removeSpecs = valuesFor(ctx.flags, ctx.repeated, "remove-repo").map(parseRepoSpec);
  if (addSpecs.length > 0 || removeSpecs.length > 0) {
    const removeKeys = new Set(removeSpecs.map(repoKey));
    const repos = current.repos.filter((repo) => !removeKeys.has(repoKey(repo)));
    for (const spec of addSpecs) {
      if (!repos.some((repo) => repoKey(repo) === repoKey(spec))) repos.push(spec);
    }
    patch.repos = repos;
  }
  if (Object.keys(patch).length === 0) {
    throw new CliError(
      "No Factory changes were given. Pass --name, --goal, --instructions, --status, --add-repo, or --remove-repo.",
      1,
      "bad_input",
      { nextCommand: `${COMMAND} factory update ${factory.id} --help` },
    );
  }
  const expectedVersionFlag = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 });
  const expectedVersion =
    expectedVersionFlag ??
    (patch.repos !== undefined ? current.version : undefined);
  if (expectedVersion !== undefined) patch.expectedVersion = expectedVersion;

  const idempotencyKey = providedIdempotencyKey(ctx.flags);
  let result: { factory: FactoryRecord };
  try {
    result = await request<{ factory: FactoryRecord }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(current.id)}`,
      {
        method: "PATCH",
        body: patch,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        nextCommand: `${COMMAND} factory show ${current.id}`,
      },
    );
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.factory as { version?: unknown } | undefined)?.version === "number"
            ? ((reply.factory as { version: number }).version)
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(ctx.rawArgs, { replaceExpectedVersion: currentVersion });
        throw new CliError(
          `Factory '${current.id}' changed. Current version: ${currentVersion}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const nextCommands = [`${COMMAND} factory show ${result.factory.id}`];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(nextCommandsPayload(result, nextCommands), null, 2)}\n`);
  } else {
    const updated = result.factory;
    ctx.io.stdout(`Updated factory ${updated.id} (${updated.name}) [${updated.status}] v${updated.version}\n`);
    if (updated.status === "archived") ctx.io.stdout("Factory archived (not deleted).\n");
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function messageFactory(ctx: RemoteContext, positional: string[]): Promise<number> {
  const args = positional;
  if (args.length === 0 || args.length > 2) {
    throw new CliError(
      `Usage: ${COMMAND} factory message [<id|name>] "<text>" [--json]`,
      1,
      "bad_input",
    );
  }
  const explicit = args.length === 2 ? args[0] : undefined;
  const text = args.length === 2 ? args[1]! : args[0]!;
  if (!text.trim()) {
    throw new CliError("Message text can't be empty.", 1, "bad_input");
  }
  const { factory } = await resolveFactory(ctx, explicit);
  const { result } = await mutateWithIdempotency<{
    message?: { id: string; seq: number };
    event?: { id: string };
  }>(ctx, {
    path: `/api/v1/factories/${encodeURIComponent(factory.id)}/messages`,
    body: { content: text },
    checkCommand: `${COMMAND} factory show ${factory.id} --messages`,
    nextCommand: `${COMMAND} factory status ${factory.id}`,
  });
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  const message = result.message;
  ctx.io.stdout(
    `Sent message ${message?.id ?? ""} (seq=${message?.seq ?? "?"}) to factory ${factory.id} (${factory.name}). The hosted Factory Manager wakes to process it.\n`,
  );
  printNextCommands(ctx.io, [
    `${COMMAND} factory status ${factory.id}`,
    `${COMMAND} factory show ${factory.id} --messages`,
  ]);
  return 0;
}

async function fetchAllTasks(ctx: RemoteContext, factoryId: string): Promise<TaskRecord[]> {
  const tasks: TaskRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const data = await request<{ tasks?: TaskRecord[]; nextCursor?: string }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId)}/tasks?${qs.toString()}`,
      { nextCommand: `${COMMAND} task list --factory ${factoryId}` },
    );
    tasks.push(...(data.tasks ?? []));
    cursor = data.nextCursor;
    if (!cursor) break;
  }
  return tasks;
}

async function libraryCount(
  ctx: RemoteContext,
  factoryId: string,
): Promise<{ available: boolean; documentCount?: number; reason?: string }> {
  try {
    let count = 0;
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({ limit: "200" });
      if (cursor) qs.set("cursor", cursor);
      const data = await request<{ documents?: unknown[]; nextCursor?: string }>(
        ctx,
        `/api/v1/factories/${encodeURIComponent(factoryId)}/documents?${qs.toString()}`,
      );
      count += data.documents?.length ?? 0;
      cursor = data.nextCursor;
      if (!cursor) break;
    }
    return { available: true, documentCount: count };
  } catch (err) {
    if (err instanceof RefusedError && (err.status === 404 || err.status === 501)) {
      return { available: false, reason: "Library is not available on this server." };
    }
    throw err;
  }
}

async function factoryStatus(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length > 1) {
    throw new CliError(`Usage: ${COMMAND} factory status [<id|name>] [--json]`, 1, "bad_input");
  }
  const { factory } = await resolveFactory(ctx, positional[0]);
  const [detail, tasks, library] = await Promise.all([
    request<FactoryDetail>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factory.id)}?limit=1`,
      { nextCommand: `${COMMAND} factory list` },
    ),
    fetchAllTasks(ctx, factory.id),
    libraryCount(ctx, factory.id),
  ]);

  const taskCounts: Record<string, number> = {
    total: tasks.length,
    queued: 0,
    in_progress: 0,
    needs_you: 0,
    in_review: 0,
    done: 0,
    cancelled: 0,
  };
  for (const task of tasks) taskCounts[task.status] = (taskCounts[task.status] ?? 0) + 1;
  const needsYouTasks = tasks
    .filter((task) => task.status === "needs_you")
    .slice(0, 20)
    .map(summarizeTaskRow);

  const activeRuns = (detail.runs ?? [])
    .filter((run) => ACTIVE_RUN_STATUSES.has(String(run.status)))
    .map((run) => ({
      id: String(run.id),
      kind: "agent",
      status: String(run.status),
      ...(typeof run.title === "string" ? { title: run.title } : {}),
      ...(typeof run.workerName === "string" ? { workerName: run.workerName } : {}),
      ...(typeof run.factoryId === "string" ? { factoryId: run.factoryId } : {}),
      updatedAt: run.updatedAt ?? run.startedAt,
    }));
  const activeBlueprintRuns = (detail.blueprintRuns ?? [])
    .filter((run) => ACTIVE_BLUEPRINT_STATUSES.has(String(run.status)))
    .map((run) => {
      const scope = Array.isArray(run.scopeStack)
        ? (run.scopeStack as Array<{ currentStage?: string; scopeWorker?: string }>).at(-1)
        : undefined;
      const prompt = typeof run.prompt === "string" ? run.prompt : "";
      return {
        id: String(run.id),
        kind: "blueprint",
        status: String(run.status),
        title: prompt.trim().split("\n")[0]?.slice(0, 120) ?? "",
        ...(scope?.currentStage ? { stageName: scope.currentStage } : {}),
        ...(scope?.scopeWorker ? { workerName: scope.scopeWorker } : {}),
        ...(typeof run.factoryId === "string" ? { factoryId: run.factoryId } : {}),
        updatedAt: run.updatedAt,
      };
    });

  const openGates = (detail.gates ?? [])
    .filter((gate) => (gate.status ?? "open") === "open")
    .map((gate) => ({
      id: String(gate.id),
      blueprintRunId: String(gate.blueprintRunId),
      runId: String(gate.runId ?? ""),
      stageName: String(gate.stageName ?? ""),
      gateName: String(gate.gateName ?? ""),
      prompt: String(gate.prompt ?? ""),
      expectedOutputs: String(gate.expectedOutputs ?? ""),
      createdAt: gate.createdAt,
      nextCommand: `${COMMAND} gate respond ${String(gate.id)} --factory ${factory.id} --answer <value>`,
    }));
  const openQuestions = (detail.questions ?? []).map((question) => ({
    id: String(question.id),
    status: String(question.status ?? "open"),
    ...(question.runId ? { runId: String(question.runId) } : {}),
    ...(question.blueprintRunId ? { blueprintRunId: String(question.blueprintRunId) } : {}),
    ...(question.factoryId ? { factoryId: String(question.factoryId) } : {}),
    createdAt: question.createdAt,
    nextCommand: question.runId
      ? `${COMMAND} runs show ${String(question.runId)}`
      : `${COMMAND} factory status ${factory.id}`,
  }));
  const recentFailures: Array<Record<string, unknown>> = [
    ...(detail.runs ?? [])
      .filter((run) => run.status === "failed")
      .map((run) => ({
        id: String(run.id),
        kind: "agent",
        status: "failed",
        ...(typeof run.title === "string" ? { title: run.title } : {}),
        ...(typeof run.errorMessage === "string" ? { error: run.errorMessage } : {}),
        updatedAt: run.updatedAt ?? run.finishedAt,
      })),
    ...(detail.blueprintRuns ?? [])
      .filter((run) => run.status === "failed")
      .map((run) => ({
        id: String(run.id),
        kind: "blueprint",
        status: "failed",
        ...(typeof run.errorMessage === "string" ? { error: run.errorMessage } : {}),
        updatedAt: run.updatedAt,
      })),
  ]
    .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
    .slice(0, 5);

  const nextCommands = [`${COMMAND} inbox --factory ${factory.id}`];
  if (openGates.length > 0) nextCommands.push(`${COMMAND} gate list --factory ${factory.id} --status open`);
  if (needsYouTasks.length > 0) {
    nextCommands.push(`${COMMAND} task list --factory ${factory.id} --status needs_you`);
  }
  const firstActive = [...activeRuns, ...activeBlueprintRuns][0];
  if (firstActive) nextCommands.push(`${COMMAND} runs follow ${firstActive.id}`);
  nextCommands.push(`${COMMAND} task list --factory ${factory.id}`);
  nextCommands.push(`${COMMAND} runs list --factory ${factory.id}`);

  const payload = {
    factory: summarizeFactory({ factory: detail.factory }),
    counts: {
      tasks: taskCounts,
      totalTasks: tasks.length,
      activeRunsCount: activeRuns.length,
      activeBlueprintRunsCount: activeBlueprintRuns.length,
      openGatesCount: openGates.length,
      openQuestionsCount: openQuestions.length,
      library,
    },
    needsYouTasks,
    activeRuns,
    activeBlueprintRuns,
    openGates,
    openQuestions,
    recentFailures,
    library,
    nextCommands,
  };
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  const f = detail.factory;
  ctx.io.stdout(`Factory status: ${f.name} (${f.id}) [${f.status}]\n`);
  ctx.io.stdout(
    `Tasks: total=${tasks.length} queued=${taskCounts.queued} in_progress=${taskCounts.in_progress} needs_you=${taskCounts.needs_you} in_review=${taskCounts.in_review} done=${taskCounts.done} cancelled=${taskCounts.cancelled}\n`,
  );
  ctx.io.stdout(
    `Active: runs=${activeRuns.length} blueprints=${activeBlueprintRuns.length} openGates=${openGates.length} openQuestions=${openQuestions.length}\n`,
  );
  ctx.io.stdout(
    `Library: ${library.available ? `${library.documentCount ?? 0} document(s)` : library.reason}\n`,
  );
  if (needsYouTasks.length > 0) {
    ctx.io.stdout(`Needs you tasks (${needsYouTasks.length}):\n`);
    for (const task of needsYouTasks) {
      ctx.io.stdout(`  - ${String(task.taskKey)} [${String(task.status)}] ${cleanText(String(task.title))}\n`);
    }
  }
  if (openGates.length > 0) {
    ctx.io.stdout(`Open gates (${openGates.length}):\n`);
    for (const gate of openGates) {
      ctx.io.stdout(
        `  - ${gate.id} stage=${gate.stageName} gate=${gate.gateName}: ${cleanText(gate.prompt)}\n    ${gate.nextCommand}\n`,
      );
    }
  }
  if (activeRuns.length > 0 || activeBlueprintRuns.length > 0) {
    ctx.io.stdout("Active runs:\n");
    for (const run of [...activeRuns, ...activeBlueprintRuns]) {
      ctx.io.stdout(
        `  - ${run.id} [${run.kind}:${run.status}] ${cleanText(String(run.title ?? ""))}\n`,
      );
    }
  }
  if (recentFailures.length > 0) {
    ctx.io.stdout(`Recent failures (${recentFailures.length}):\n`);
    for (const failure of recentFailures) {
      ctx.io.stdout(
        `  - ${String(failure.id)} [${String(failure.kind)}:${String(failure.status)}] ${cleanText(String(failure.error ?? failure.title ?? ""))}\n`,
      );
    }
  }
  printNextCommands(ctx.io, nextCommands);
  return 0;
}

export async function runFactoryCommand(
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
      `Usage: ${COMMAND} factory <list|show|create|update|message|status> ...\n       ${COMMAND} factory --help`,
      1,
      "bad_input",
    );
  }
  if (
    !["list", "show", "create", "update", "message", "status"].includes(subcommand)
  ) {
    throw new CliError(
      `Unknown factory subcommand '${cleanText(subcommand)}'. Use list, show, create, update, message, or status.`,
      1,
      "bad_input",
    );
  }
  if (subcommand === "list") {
    const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
    return listFactories(ctx);
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "show":
      return showFactory(ctx, rest);
    case "create":
      return createFactory(ctx, rest);
    case "update":
      return updateFactory(ctx, rest);
    case "message":
      return messageFactory(ctx, rest);
    case "status":
      return factoryStatus(ctx, rest);
    default:
      throw new CliError(`Unknown factory subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}
