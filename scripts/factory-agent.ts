#!/usr/bin/env bun
/**
 * Dependency-free helper for local coding agents (Claude Code, Codex, pi) talking to a
 * DeepFactory Control Plane over its HTTP API. Uses Bun and global fetch only — no packages.
 *
 * Config comes from the environment, matching the `deepfactory` CLI:
 *   DEEPFACTORY_SERVER_URL  Base URL of the Control Plane (e.g. http://localhost:4310)
 *   DEEPFACTORY_API_TOKEN   Control Plane API key (Bearer). Never printed.
 *   DEEPFACTORY_WORKSPACE_ID Optional default workspace for the `tasks` subcommand.
 */
import process from "node:process";

const SCRIPT = "bun scripts/factory-agent.ts";

const USAGE = `Usage:
  ${SCRIPT} run <prompt> [options]                  Enqueue a Cloud Agent Run (POST /api/v1/runs)
  ${SCRIPT} list [runs|tasks|gates] [options]        List recent runs, Blueprint tasks, or open human gates
  ${SCRIPT} status <run-id> [--diff]                Show one run's status, git outcome, diff stats, open gates
  ${SCRIPT} stop <run-id|task-id> [--interrupt]     Cancel a queued/running run (or a Blueprint task)
  ${SCRIPT} message <run-id> <content>              Send a follow-up message to a run
  ${SCRIPT} tasks <list|get|create|update|delete>   Manage workspace project board tasks
  ${SCRIPT} workers                                  List the server factory's workers, repositories, blueprint
  ${SCRIPT} workspaces                               List workspaces (for --workspace / DEEPFACTORY_WORKSPACE_ID)

Environment:
  DEEPFACTORY_SERVER_URL   required. Base URL, e.g. http://localhost:4310
  DEEPFACTORY_API_TOKEN    required. Bearer key; operator/admin for mutations, viewer is read-only.
  DEEPFACTORY_WORKSPACE_ID optional. Default workspace id for the tasks subcommand.

Every subcommand accepts --json. Run <subcommand> --help for its flags.`;

class UserError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

class UsageError extends UserError {
  constructor(message: string) {
    super(message, 2);
  }
}

// ---------------------------------------------------------------------------
// Environment configuration
// ---------------------------------------------------------------------------

interface Config {
  baseUrl: string;
  token: string;
}

function loadConfig(): Config {
  const rawUrl = process.env.DEEPFACTORY_SERVER_URL?.trim();
  if (!rawUrl) {
    throw new UserError(
      "DEEPFACTORY_SERVER_URL is not set.\n" +
        "Set it to your DeepFactory server base URL, for example:\n" +
        "  export DEEPFACTORY_SERVER_URL=http://localhost:4310",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UserError(
      `DEEPFACTORY_SERVER_URL is not a valid URL: ${rawUrl}\n` +
        "Use an absolute http:// or https:// address, for example http://localhost:4310.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UserError("DEEPFACTORY_SERVER_URL must start with http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new UserError("DEEPFACTORY_SERVER_URL must not contain embedded credentials. Use DEEPFACTORY_API_TOKEN.");
  }
  const token = process.env.DEEPFACTORY_API_TOKEN?.trim();
  if (!token) {
    throw new UserError(
      "DEEPFACTORY_API_TOKEN is not set.\n" +
        "Create or reuse a Control Plane API key (operator or admin role for mutations;\n" +
        "viewer tokens are read-only) and export it:\n" +
        "  export DEEPFACTORY_API_TOKEN='<token>'\n" +
        "If your server has sign-in disabled, any non-empty placeholder works.",
    );
  }
  return { baseUrl: rawUrl.replace(/\/+$/, ""), token };
}

function workspaceIdFrom(flags: Map<string, string | true>): string {
  const flag = optionalString(flags, "workspace");
  const fromEnv = process.env.DEEPFACTORY_WORKSPACE_ID?.trim();
  const workspaceId = flag ?? (fromEnv ? fromEnv : undefined);
  if (!workspaceId) {
    throw new UserError(
      "A workspace id is required for board tasks.\n" +
        "Pass --workspace <workspace-id> or set DEEPFACTORY_WORKSPACE_ID.\n" +
        `Find one with: ${SCRIPT} workspaces`,
    );
  }
  return workspaceId;
}

// ---------------------------------------------------------------------------
// HTTP client (Bearer auth, no redirects so the token is never forwarded)
// ---------------------------------------------------------------------------

const REQUEST_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function apiRequest<T>(cfg: Config, method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${cfg.token}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new UserError(
      `Can't reach ${cfg.baseUrl}. Is the DeepFactory server running? (${errorText(err)})`,
    );
  }

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? "another address";
    throw new UserError(
      `${cfg.baseUrl} redirects to ${location}. Nothing was sent there. ` +
        "Put the final server address in DEEPFACTORY_SERVER_URL.",
    );
  }

  const text = await response.text();
  let data: unknown;
  let isJson = true;
  if (!text) {
    data = null;
  } else {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      isJson = false;
      data = undefined;
    }
  }

  if (!response.ok) {
    const serverMessage =
      isRecord(data) && typeof data.error === "string"
        ? data.error
        : text.trim().slice(0, 300) || `HTTP ${response.status}`;
    let hint = "";
    if (response.status === 401) {
      hint = " Check DEEPFACTORY_API_TOKEN: the server did not accept it.";
    } else if (response.status === 403) {
      hint = " The token's role may not allow this request (viewer is read-only; some routes need admin).";
    }
    throw new UserError(`${method} ${path} failed (HTTP ${response.status}): ${serverMessage}${hint}`);
  }

  if (!isJson) {
    throw new UserError(
      `${cfg.baseUrl} answered, but not with JSON (${method} ${path}). ` +
        "Check that DEEPFACTORY_SERVER_URL points at a DeepFactory Control Plane.",
    );
  }
  return data as T;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface FlagSpec {
  values?: readonly string[];
  booleans?: readonly string[];
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(args: string[], spec: FlagSpec = {}): ParsedArgs {
  const valueFlags = new Set(spec.values ?? []);
  const booleanFlags = new Set([...(spec.booleans ?? []), "json", "help"]);
  const allFlags = new Set([...valueFlags, ...booleanFlags]);
  const positional: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (!allFlags.has(name)) {
      throw new UsageError(`Unknown flag --${name}.\nRun with --help for usage.`);
    }
    if (booleanFlags.has(name)) {
      flags.set(name, eq >= 0 ? token.slice(eq + 1) : true);
      continue;
    }
    if (eq >= 0) {
      flags.set(name, token.slice(eq + 1));
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new UsageError(`--${name} needs a value.`);
    }
    flags.set(name, next);
    i += 1;
  }
  return { positional, flags };
}

function optionalString(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined || value === true) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function requireString(flags: Map<string, string | true>, name: string): string {
  const value = optionalString(flags, name);
  if (value === undefined) throw new UsageError(`--${name} is required.`);
  return value;
}

function boolFlag(flags: Map<string, string | true>, name: string, fallback = false): boolean {
  const value = flags.get(name);
  if (value === undefined) return fallback;
  if (value === true) return true;
  if (value === "false" || value === "0" || value === "no") return false;
  if (value === "true" || value === "1" || value === "yes") return true;
  throw new UsageError(`--${name} takes true or false, not '${value}'.`);
}

function integerFlag(flags: Map<string, string | true>, name: string): number | undefined {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new UsageError(`--${name} needs a whole number.`);
  }
  return parsed;
}

function csvFlag(flags: Map<string, string | true>, name: string): string[] | undefined {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function maxChars(text: string, max: number): string {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ---------------------------------------------------------------------------
// Shared API shapes (only the fields this helper reads)
// ---------------------------------------------------------------------------

const CODE_FORGES = ["github", "gitlab", "azure-devops", "origin", "bitbucket"] as const;

interface RepoLike {
  codeForge?: string;
  owner?: string;
  name?: string;
  cloneUrl?: string;
  baseBranch?: string;
}

interface RunLike {
  id: string;
  status: string;
  title?: string;
  workerName?: string;
  harnessType?: string;
  model?: string;
  taskId?: string;
  workspaceId?: string;
  parentRunId?: string;
  triggerSource?: string;
  outputs?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  repoSpec?: RepoLike;
  gitOutcome?: {
    branchName?: string;
    baseSha?: string;
    headSha?: string;
    filesChanged?: number;
    insertions?: number;
    deletions?: number;
    pushed?: boolean;
    pushStarted?: boolean;
    prUrl?: string;
    prNumber?: number;
  };
  inputs?: Record<string, unknown>;
  createdAt?: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt?: string;
}

interface TaskLike {
  id: string;
  taskKey?: string;
  title?: string;
  prompt?: string;
  status: string;
  priority?: string;
  tags?: string[];
  notes?: string;
  description?: string;
  linkedRunIds?: string[];
  version?: number;
  workspaceId?: string;
  createdAt?: string;
  updatedAt?: string;
}

interface GateLike {
  id: string;
  taskId: string;
  runId: string;
  stageName?: string;
  gateName: string;
  prompt: string;
  expectedOutputs?: string;
  status: string;
  createdAt?: string;
}

interface QuestionLike {
  id: string;
  status: string;
  runId?: string;
  taskId?: string;
  questions?: Array<{ question?: string; header?: string }>;
}

interface DiffLike {
  runId?: string;
  stats?: { filesChanged?: number; insertions?: number; deletions?: number };
  unifiedDiff?: string;
  untrackedFiles?: string[];
}

function runGitSummary(run: RunLike): string {
  const git = run.gitOutcome;
  if (!git) return "none";
  const parts: string[] = [];
  if (git.branchName) parts.push(`branch=${git.branchName}`);
  if (typeof git.pushed === "boolean") parts.push(`pushed=${git.pushed}`);
  if (git.prUrl) parts.push(`pr=${git.prUrl}`);
  else if (git.prNumber !== undefined) parts.push(`pr=#${git.prNumber}`);
  if (typeof git.filesChanged === "number") {
    parts.push(`files=${git.filesChanged} +${git.insertions ?? 0}/-${git.deletions ?? 0}`);
  }
  return parts.length > 0 ? parts.join(" ") : "none";
}

function printGateLines(gates: GateLike[]): void {
  for (const gate of gates) {
    process.stdout.write(`  ${gate.id}  status=${gate.status}  gate=${gate.gateName}  task=${gate.taskId}  run=${gate.runId}\n`);
    process.stdout.write(`    prompt: ${maxChars(gate.prompt, 200)}\n`);
    if (gate.expectedOutputs) {
      process.stdout.write(`    expected: ${maxChars(gate.expectedOutputs, 120)}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// run — POST /api/v1/runs
// ---------------------------------------------------------------------------

const RUN_USAGE = `Usage: ${SCRIPT} run <prompt> [options]

Flags map to POST /api/v1/runs body fields. Repo flags build the nested "repo" object.
  --prompt <text>          Prompt text (alternatively pass it positionally)
  --worker <name>          Worker name from the factory (GET /api/factory; see "workers")
  --harness <name>         Agent harness (claude-code, codex, pi, mock, ...)
  --model <id>             Model id for the run
  --reasoning-level <lvl>  Reasoning level (field: reasoningLevel)
  --runner <name>          Runner name
  --title <text>           Run title
  --trigger-source <src>   triggerSource (defaults to the server's "api")
  --factory <repo|server>  FactoryChoice; defaults to the server's choice
  --repo <owner/name>      Repository (sets repo.owner, repo.name, repo.codeForge)
  --code-forge <forge>     ${CODE_FORGES.join(" | ")} (default github with --repo)
  --clone-url <url>        Explicit clone URL or local path (repo.cloneUrl)
  --base-branch <branch>   repo.baseBranch (server default: main)
  --working-branch <name>  repo.workingBranch (server default: deepfactory/run-<id>)
  --commit <sha>           repo.commit (requires baseBranch)
  --auto-create-pr[=bool]  repo.autoCreatePr — the API's open-PR switch (server default: false)
  --pr-draft[=bool]        repo.prDraft (server default: true when a repo is given)
  --dry-run                Print the request body without sending it (no env vars needed)

Examples:
  ${SCRIPT} run "Fix the flaky checkout test" --worker implementer --repo acme/api --base-branch main --auto-create-pr --pr-draft
  ${SCRIPT} run --prompt "Update docs" --worker planner --dry-run
`;

function parseCodeForge(raw: string): string {
  if (!(CODE_FORGES as readonly string[]).includes(raw)) {
    throw new UsageError(`--code-forge must be one of: ${CODE_FORGES.join(", ")}.`);
  }
  return raw;
}

async function cmdRun(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, {
    values: [
      "prompt",
      "worker",
      "harness",
      "model",
      "reasoning-level",
      "runner",
      "title",
      "trigger-source",
      "factory",
      "repo",
      "code-forge",
      "clone-url",
      "base-branch",
      "working-branch",
      "commit",
    ],
    booleans: ["auto-create-pr", "pr-draft", "dry-run"],
  });
  if (flags.has("help")) {
    process.stdout.write(`${RUN_USAGE}\n`);
    return 0;
  }

  const promptFlag = optionalString(flags, "prompt");
  if (promptFlag !== undefined && positional.length > 0) {
    throw new UsageError("Pass the prompt either positionally or with --prompt, not both.");
  }
  const prompt = promptFlag ?? positional.join(" ").trim();
  if (!prompt) throw new UsageError(`A prompt is required.\n\n${RUN_USAGE}`);

  const body: Record<string, unknown> = { prompt };
  const directFields: Array<[string, string]> = [
    ["worker", "worker"],
    ["harness", "harness"],
    ["model", "model"],
    ["reasoning-level", "reasoningLevel"],
    ["runner", "runner"],
    ["title", "title"],
    ["trigger-source", "triggerSource"],
  ];
  for (const [flagName, field] of directFields) {
    const value = optionalString(flags, flagName);
    if (value !== undefined) body[field] = value;
  }
  const factory = optionalString(flags, "factory");
  if (factory !== undefined) {
    if (factory !== "repo" && factory !== "server") {
      throw new UsageError("--factory must be 'repo' or 'server'.");
    }
    body.factory = factory;
  }

  const repoFlag = optionalString(flags, "repo");
  const cloneUrl = optionalString(flags, "clone-url");
  if (repoFlag && cloneUrl) throw new UsageError("Use either --repo or --clone-url, not both.");

  const repoFieldFlags = ["base-branch", "working-branch", "commit", "auto-create-pr", "pr-draft"];
  if (!repoFlag && !cloneUrl && repoFieldFlags.some((name) => flags.has(name))) {
    throw new UsageError("--base-branch, --working-branch, --commit, --auto-create-pr and --pr-draft need --repo or --clone-url.");
  }

  const repo: Record<string, unknown> = {};
  if (repoFlag) {
    const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(repoFlag);
    if (!match) throw new UsageError("--repo must look like owner/name.");
    const codeForge = optionalString(flags, "code-forge");
    repo.codeForge = codeForge ? parseCodeForge(codeForge) : "github";
    repo.owner = match[1]!;
    repo.name = match[2]!;
  } else if (cloneUrl) {
    repo.cloneUrl = cloneUrl;
    const codeForge = optionalString(flags, "code-forge");
    if (codeForge) repo.codeForge = parseCodeForge(codeForge);
  }
  const baseBranch = optionalString(flags, "base-branch");
  if (baseBranch) repo.baseBranch = baseBranch;
  const workingBranch = optionalString(flags, "working-branch");
  if (workingBranch) repo.workingBranch = workingBranch;
  const commit = optionalString(flags, "commit");
  if (commit) repo.commit = commit;
  if (flags.has("auto-create-pr")) repo.autoCreatePr = boolFlag(flags, "auto-create-pr");
  if (flags.has("pr-draft")) repo.prDraft = boolFlag(flags, "pr-draft");
  if (Object.keys(repo).length > 0) body.repo = repo;

  if (boolFlag(flags, "dry-run")) {
    process.stdout.write(`Dry run — would POST /api/v1/runs with body:\n${JSON.stringify(body, null, 2)}\n`);
    return 0;
  }

  const cfg = loadConfig();
  const created = await apiRequest<{ run?: RunLike; message?: unknown }>(cfg, "POST", "/api/v1/runs", body);
  if (boolFlag(flags, "json")) {
    printJson(created);
    return 0;
  }
  const run = created.run;
  if (!run) {
    process.stdout.write("Request accepted, but the server did not return a run object.\n");
    return 0;
  }
  process.stdout.write(`Enqueued run ${run.id} [${run.status}]\n`);
  const details: string[] = [];
  if (run.workerName) details.push(`worker=${run.workerName}`);
  if (run.harnessType) details.push(`harness=${run.harnessType}`);
  if (run.model) details.push(`model=${run.model}`);
  if (details.length > 0) process.stdout.write(`  ${details.join("  ")}\n`);
  if (run.title) process.stdout.write(`  title: ${run.title}\n`);
  process.stdout.write(`  Check: ${SCRIPT} status ${run.id}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// list — runs | tasks | gates
// ---------------------------------------------------------------------------

const LIST_USAGE = `Usage: ${SCRIPT} list [runs|tasks|gates] [options]

  list runs      GET /api/v1/runs     --status <csv> --harness <name> --limit <n> --repo <owner/name> --parent-run-id <run-id> --standalone
  list tasks     GET /api/tasks       --limit <n> --repo <owner/name>
  list gates     GET /api/gates       --all (include answered/expired gates; default only open)

Open human gates can only be answered by a human in the DeepFactory UI. This helper never answers them.
`;

async function cmdList(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, {
    values: ["status", "harness", "limit", "repo", "parent-run-id"],
    booleans: ["standalone", "all"],
  });
  if (flags.has("help")) {
    process.stdout.write(`${LIST_USAGE}\n`);
    return 0;
  }
  const mode = positional[0] ?? "runs";
  if (positional.length > 1) throw new UsageError(`Unexpected argument '${positional[1]}'.\n\n${LIST_USAGE}`);

  if (mode === "runs") {
    const params = new URLSearchParams();
    const status = optionalString(flags, "status");
    if (status) params.set("status", status);
    const harness = optionalString(flags, "harness");
    if (harness) params.set("harness", harness);
    const repo = optionalString(flags, "repo");
    if (repo) params.set("repo", repo);
    const parentRunId = optionalString(flags, "parent-run-id");
    if (parentRunId) params.set("parentRunId", parentRunId);
    if (boolFlag(flags, "standalone")) params.set("standalone", "true");
    params.set("limit", String(integerFlag(flags, "limit") ?? 20));

    const cfg = loadConfig();
    const data = await apiRequest<{ runs?: RunLike[] }>(cfg, "GET", `/api/v1/runs?${params.toString()}`);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    const runs = data.runs ?? [];
    if (runs.length === 0) {
      process.stdout.write("No runs found.\n");
      return 0;
    }
    for (const run of runs) {
      process.stdout.write(
        `${run.id}  [${run.status}]  ${run.harnessType ?? "-"}  worker=${run.workerName ?? "-"}  — ${run.title ?? ""}\n`,
      );
      const git = runGitSummary(run);
      if (git !== "none") process.stdout.write(`    git: ${git}\n`);
    }
    return 0;
  }

  if (mode === "tasks") {
    const params = new URLSearchParams();
    const repo = optionalString(flags, "repo");
    if (repo) params.set("repo", repo);
    params.set("limit", String(integerFlag(flags, "limit") ?? 20));

    const cfg = loadConfig();
    const data = await apiRequest<{
      tasks?: Array<{
        task?: TaskLike;
        runsCount?: number;
        activeStage?: string;
        openGates?: GateLike[];
      }>;
    }>(cfg, "GET", `/api/tasks?${params.toString()}`);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    const items = data.tasks ?? [];
    if (items.length === 0) {
      process.stdout.write("No Blueprint tasks found.\n");
      return 0;
    }
    for (const item of items) {
      const task = item.task;
      if (!task) continue;
      const gates = item.openGates ?? [];
      const gateNote = gates.length > 0 ? `  openGates=${gates.length}` : "";
      const stageNote = item.activeStage ? `  stage=${item.activeStage}` : "";
      process.stdout.write(
        `${task.id}  [${task.status}]  runs=${item.runsCount ?? 0}${stageNote}${gateNote}  — ${maxChars(task.prompt ?? "", 100)}\n`,
      );
    }
    return 0;
  }

  if (mode === "gates") {
    const cfg = loadConfig();
    const path = boolFlag(flags, "all") ? "/api/gates?all=true" : "/api/gates";
    const data = await apiRequest<{ gates?: Array<{ gate?: GateLike }> }>(cfg, "GET", path);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    const gates = (data.gates ?? []).map((entry) => entry.gate).filter((gate): gate is GateLike => Boolean(gate));
    if (gates.length === 0) {
      process.stdout.write("No open human gates.\n");
      return 0;
    }
    printGateLines(gates);
    process.stdout.write("Human approval gates can only be answered by a human; surface these, do not try to answer them.\n");
    return 0;
  }

  throw new UsageError(`Unknown list target '${mode}'.\n\n${LIST_USAGE}`);
}

// ---------------------------------------------------------------------------
// status — GET /api/v1/runs/:id (+ diff and open gates)
// ---------------------------------------------------------------------------

const STATUS_USAGE = `Usage: ${SCRIPT} status <run-id> [--diff]

Shows one run's status, summary, gitOutcome (branchName, pushed, prUrl, diff stats),
diff stats from GET /api/v1/runs/:id/diff, and any open human gates for its task.
Pass --diff to include the unified diff text. Accepts --json.
`;

async function cmdStatus(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, { booleans: ["diff"] });
  if (flags.has("help")) {
    process.stdout.write(`${STATUS_USAGE}\n`);
    return 0;
  }
  const runId = positional[0];
  if (!runId) throw new UsageError(`A run id is required.\n\n${STATUS_USAGE}`);
  if (positional.length > 1) throw new UsageError(`Unexpected argument '${positional[1]}'.`);

  const cfg = loadConfig();
  const encoded = encodeURIComponent(runId);
  const detail = await apiRequest<{
    run?: RunLike;
    messages?: unknown[];
    eventsCount?: number;
    questions?: QuestionLike[];
  }>(cfg, "GET", `/api/v1/runs/${encoded}`);
  const run = detail.run;
  if (!run) throw new UserError(`The server returned no run for '${runId}'.`);

  const projectTaskId =
    isRecord(run.inputs) && typeof run.inputs.projectTaskId === "string" ? run.inputs.projectTaskId : undefined;

  let diff: DiffLike | undefined;
  let warning: string | undefined;
  try {
    diff = await apiRequest<DiffLike>(cfg, "GET", `/api/v1/runs/${encoded}/diff`);
  } catch (err) {
    warning = errorText(err);
  }

  let gates: GateLike[] = [];
  try {
    const gateData = await apiRequest<{ gates?: Array<{ gate?: GateLike }> }>(cfg, "GET", "/api/gates");
    gates = (gateData.gates ?? [])
      .map((entry) => entry.gate)
      .filter((gate): gate is GateLike => Boolean(gate))
      .filter(
        (gate) =>
          gate.runId === run.id ||
          (run.taskId !== undefined && gate.taskId === run.taskId) ||
          (projectTaskId !== undefined && gate.taskId === projectTaskId),
      );
  } catch (err) {
    const gatesWarning = `gates unavailable: ${errorText(err)}`;
    warning = warning ? `${warning}; ${gatesWarning}` : gatesWarning;
  }

  if (boolFlag(flags, "json")) {
    printJson({ run, diff, gates, projectTaskId, messages: detail.messages, questions: detail.questions });
    return 0;
  }

  process.stdout.write(`Run ${run.id} [${run.status}]\n`);
  if (run.title) process.stdout.write(`  title: ${run.title}\n`);
  const agent: string[] = [];
  if (run.workerName) agent.push(`worker=${run.workerName}`);
  if (run.harnessType) agent.push(`harness=${run.harnessType}`);
  if (run.model) agent.push(`model=${run.model}`);
  if (agent.length > 0) process.stdout.write(`  ${agent.join("  ")}\n`);
  if (run.taskId) process.stdout.write(`  task: ${run.taskId}\n`);
  if (run.workspaceId) process.stdout.write(`  workspace: ${run.workspaceId}\n`);
  if (projectTaskId) process.stdout.write(`  projectTask: ${projectTaskId}\n`);
  if (run.parentRunId) process.stdout.write(`  parent: ${run.parentRunId}\n`);

  const summary =
    isRecord(run.outputs) && typeof run.outputs.summary === "string" ? run.outputs.summary : undefined;
  if (summary) process.stdout.write(`  summary: ${oneLine(summary)}\n`);
  if (run.errorCode || run.errorMessage) {
    process.stdout.write(`  error: ${[run.errorCode, run.errorMessage].filter(Boolean).join(" — ")}\n`);
  }

  const git = run.gitOutcome;
  process.stdout.write(`  git: ${runGitSummary(run)}\n`);
  if (git?.baseSha || git?.headSha) {
    process.stdout.write(`    base=${git.baseSha ?? "-"} head=${git.headSha ?? "-"}\n`);
  }
  if (diff?.stats) {
    const stats = diff.stats;
    process.stdout.write(
      `  diff: files=${stats.filesChanged ?? 0} +${stats.insertions ?? 0}/-${stats.deletions ?? 0}\n`,
    );
  }
  if (warning) process.stdout.write(`  note: ${oneLine(warning)}\n`);
  if (gates.length > 0) {
    process.stdout.write(`  open human gates (${gates.length}) — a human must answer these:\n`);
    printGateLines(gates);
  } else {
    process.stdout.write("  open human gates: none\n");
  }
  const openQuestions = (detail.questions ?? []).filter((question) => question.status === "open");
  if (openQuestions.length > 0) {
    process.stdout.write(`  open agent questions (${openQuestions.length}) — a human must answer these:\n`);
    for (const question of openQuestions) {
      const first = question.questions?.[0];
      process.stdout.write(
        `    ${question.id}  ${first?.question ? maxChars(first.question, 160) : "(no question text)"}\n`,
      );
    }
  }
  if (boolFlag(flags, "diff") && diff?.unifiedDiff) {
    process.stdout.write("\n--- unified diff ---\n");
    process.stdout.write(diff.unifiedDiff.endsWith("\n") ? diff.unifiedDiff : `${diff.unifiedDiff}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// stop — POST /api/v1/runs/:id/cancel|interrupt or /api/tasks/:id/cancel
// ---------------------------------------------------------------------------

const STOP_USAGE = `Usage: ${SCRIPT} stop <run-id|task-id> [--interrupt]

  run-* id    POST /api/v1/runs/:id/cancel (or /interrupt with --interrupt)
  task-* id   POST /api/tasks/:id/cancel (stops the Blueprint task and all its runs)
`;

async function cmdStop(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, { booleans: ["interrupt"] });
  if (flags.has("help")) {
    process.stdout.write(`${STOP_USAGE}\n`);
    return 0;
  }
  const id = positional[0];
  if (!id) throw new UsageError(`A run id or task id is required.\n\n${STOP_USAGE}`);
  if (positional.length > 1) throw new UsageError(`Unexpected argument '${positional[1]}'.`);

  const cfg = loadConfig();
  const encoded = encodeURIComponent(id);
  if (id.startsWith("task-")) {
    if (boolFlag(flags, "interrupt")) {
      throw new UsageError("--interrupt applies to run-* ids only. A Blueprint task is cancelled with POST /api/tasks/:id/cancel.");
    }
    const data = await apiRequest<{ task?: TaskLike }>(cfg, "POST", `/api/tasks/${encoded}/cancel`);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    process.stdout.write(`Requested stop for task ${id} (status=${data.task?.status ?? "unknown"}).\n`);
    return 0;
  }

  const action = boolFlag(flags, "interrupt") ? "interrupt" : "cancel";
  const data = await apiRequest<{ run?: RunLike }>(cfg, "POST", `/api/v1/runs/${encoded}/${action}`);
  if (boolFlag(flags, "json")) {
    printJson(data);
    return 0;
  }
  process.stdout.write(`Requested ${action} for run ${id} (status=${data.run?.status ?? "unknown"}).\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// message — POST /api/v1/runs/:id/followups
// ---------------------------------------------------------------------------

const MESSAGE_USAGE = `Usage: ${SCRIPT} message <run-id> <content> [--author <name>]

  Sends { content, author? } to POST /api/v1/runs/:id/followups.
  Returns 409 when the run is paused on a human gate: surface the gate; never answer it.
`;

async function cmdMessage(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, { values: ["content", "author"] });
  if (flags.has("help")) {
    process.stdout.write(`${MESSAGE_USAGE}\n`);
    return 0;
  }
  const runId = positional[0];
  if (!runId) throw new UsageError(`A run id is required.\n\n${MESSAGE_USAGE}`);
  const contentFlag = optionalString(flags, "content");
  if (contentFlag !== undefined && positional.length > 1) {
    throw new UsageError("Pass the content either positionally or with --content, not both.");
  }
  const content = contentFlag ?? positional.slice(1).join(" ").trim();
  if (!content) throw new UsageError(`Message content is required.\n\n${MESSAGE_USAGE}`);

  const body: Record<string, unknown> = { content };
  const author = optionalString(flags, "author");
  if (author) body.author = author;

  const cfg = loadConfig();
  const data = await apiRequest<{ run?: RunLike; message?: unknown }>(
    cfg,
    "POST",
    `/api/v1/runs/${encodeURIComponent(runId)}/followups`,
    body,
  );
  if (boolFlag(flags, "json")) {
    printJson(data);
    return 0;
  }
  process.stdout.write(
    `Queued follow-up for run ${runId} (run status=${data.run?.status ?? "unknown"}).\n` +
      `  Check: ${SCRIPT} status ${runId}\n`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// tasks — /api/v1/workspaces/:id/tasks
// ---------------------------------------------------------------------------

const TASKS_USAGE = `Usage: ${SCRIPT} tasks <action> [options]

Workspace comes from --workspace <id> or DEEPFACTORY_WORKSPACE_ID (find it with: ${SCRIPT} workspaces).

  tasks list   [--status <csv>] [--tag <tag>] [--limit <n>] [--parent-task-id <id|null>]
  tasks get    <task-id-or-key>
  tasks create --title <text> [--description <text>] [--status queued|in_progress|needs_you|in_review|done|cancelled]
               [--priority low|medium|high|urgent] [--tags <csv>] [--notes <text>] [--parent-task-id <id>]
               [--linked-run-ids <csv>]
  tasks update <task-id-or-key> [--title <text>] [--description <text>] [--status <status>] [--priority <priority>]
               [--tags <csv>] [--notes <text>] [--parent-task-id <id|null>] [--linked-run-ids <csv>]
               [--expected-version <n>]
  tasks delete <task-id-or-key> [--expected-version <n>]
`;

async function cmdTasks(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, {
    values: [
      "workspace",
      "title",
      "description",
      "status",
      "priority",
      "tags",
      "notes",
      "parent-task-id",
      "linked-run-ids",
      "expected-version",
      "tag",
      "limit",
    ],
  });
  if (flags.has("help")) {
    process.stdout.write(`${TASKS_USAGE}\n`);
    return 0;
  }
  const action = positional[0];
  if (!action) throw new UsageError(`An action is required.\n\n${TASKS_USAGE}`);
  const workspaceId = workspaceIdFrom(flags);
  const base = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks`;

  if (action === "list") {
    const params = new URLSearchParams();
    const status = optionalString(flags, "status");
    if (status) params.set("status", status);
    const tag = optionalString(flags, "tag");
    if (tag) params.set("tag", tag);
    const limit = integerFlag(flags, "limit");
    if (limit !== undefined) params.set("limit", String(limit));
    if (flags.has("parent-task-id")) {
      const parent = optionalString(flags, "parent-task-id");
      params.set("parentTaskId", parent ?? "null");
    }
    const cfg = loadConfig();
    const query = params.toString();
    const data = await apiRequest<{ tasks?: TaskLike[] }>(cfg, "GET", `${base}${query ? `?${query}` : ""}`);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    const tasks = data.tasks ?? [];
    if (tasks.length === 0) {
      process.stdout.write("No project tasks found in this workspace.\n");
      return 0;
    }
    for (const task of tasks) {
      const linked = task.linkedRunIds?.length ? `  runs=${task.linkedRunIds.join(",")}` : "";
      process.stdout.write(
        `${task.taskKey ?? "-"}  ${task.status}  ${task.priority ?? "-"}  id=${task.id}${linked}  — ${task.title ?? ""}\n`,
      );
    }
    return 0;
  }

  if (action === "get") {
    const taskId = positional[1];
    if (!taskId) throw new UsageError(`tasks get needs a task id or taskKey (e.g. DF-1).`);
    const cfg = loadConfig();
    const data = await apiRequest<{ task?: TaskLike }>(cfg, "GET", `${base}/${encodeURIComponent(taskId)}`);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    const task = data.task;
    if (!task) {
      process.stdout.write(`No task returned for '${taskId}'.\n`);
      return 0;
    }
    process.stdout.write(`${task.taskKey ?? "-"}  [${task.status}]  priority=${task.priority ?? "-"}  id=${task.id}\n`);
    process.stdout.write(`  title: ${task.title ?? ""}\n`);
    if (task.description) process.stdout.write(`  description: ${oneLine(task.description)}\n`);
    if (task.notes) process.stdout.write(`  notes: ${oneLine(task.notes)}\n`);
    if (task.tags?.length) process.stdout.write(`  tags: ${task.tags.join(", ")}\n`);
    if (task.linkedRunIds?.length) process.stdout.write(`  linkedRunIds: ${task.linkedRunIds.join(", ")}\n`);
    if (task.version !== undefined) process.stdout.write(`  version: ${task.version}\n`);
    return 0;
  }

  if (action === "create") {
    const body: Record<string, unknown> = { title: requireString(flags, "title") };
    const description = optionalString(flags, "description");
    if (description) body.description = description;
    const status = optionalString(flags, "status");
    if (status) body.status = status;
    const priority = optionalString(flags, "priority");
    if (priority) body.priority = priority;
    const tags = csvFlag(flags, "tags");
    if (tags) body.tags = tags;
    const notes = optionalString(flags, "notes");
    if (notes) body.notes = notes;
    const parentTaskId = optionalString(flags, "parent-task-id");
    if (parentTaskId) body.parentTaskId = parentTaskId;
    const linkedRunIds = csvFlag(flags, "linked-run-ids");
    if (linkedRunIds) body.linkedRunIds = linkedRunIds;

    const cfg = loadConfig();
    const data = await apiRequest<{ task?: TaskLike }>(cfg, "POST", base, body);
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    process.stdout.write(
      `Created project task ${data.task?.taskKey ?? "?"} (id=${data.task?.id ?? "?"}, status=${data.task?.status ?? "?"}).\n`,
    );
    return 0;
  }

  if (action === "update") {
    const taskId = positional[1];
    if (!taskId) throw new UsageError(`tasks update needs a task id or taskKey (e.g. DF-1).`);
    const patch: Record<string, unknown> = {};
    const title = optionalString(flags, "title");
    if (title) patch.title = title;
    if (flags.has("description")) patch.description = optionalString(flags, "description") ?? null;
    if (flags.has("notes")) patch.notes = optionalString(flags, "notes") ?? null;
    const status = optionalString(flags, "status");
    if (status) patch.status = status;
    const priority = optionalString(flags, "priority");
    if (priority) patch.priority = priority;
    const tags = csvFlag(flags, "tags");
    if (tags) patch.tags = tags;
    if (flags.has("parent-task-id")) patch.parentTaskId = optionalString(flags, "parent-task-id") ?? null;
    const linkedRunIds = csvFlag(flags, "linked-run-ids");
    if (linkedRunIds) patch.linkedRunIds = linkedRunIds;
    const expectedVersion = integerFlag(flags, "expected-version");
    if (expectedVersion !== undefined) patch.expectedVersion = expectedVersion;
    if (Object.keys(patch).length === 0) {
      throw new UsageError("tasks update needs at least one field to change (e.g. --status, --title, --priority).");
    }
    const cfg = loadConfig();
    const data = await apiRequest<{ task?: TaskLike }>(
      cfg,
      "PATCH",
      `${base}/${encodeURIComponent(taskId)}`,
      patch,
    );
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    process.stdout.write(
      `Updated project task ${data.task?.taskKey ?? taskId} (id=${data.task?.id ?? "?"}, status=${data.task?.status ?? "?"}, version=${data.task?.version ?? "?"}).\n`,
    );
    return 0;
  }

  if (action === "delete") {
    const taskId = positional[1];
    if (!taskId) throw new UsageError(`tasks delete needs a task id or taskKey (e.g. DF-1).`);
    const expectedVersion = integerFlag(flags, "expected-version");
    const query = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : "";
    const cfg = loadConfig();
    const data = await apiRequest<{ deleted?: boolean; id?: string; taskKey?: string }>(
      cfg,
      "DELETE",
      `${base}/${encodeURIComponent(taskId)}${query}`,
    );
    if (boolFlag(flags, "json")) {
      printJson(data);
      return 0;
    }
    process.stdout.write(`Deleted project task ${data.taskKey ?? taskId} (id=${data.id ?? taskId}).\n`);
    return 0;
  }

  throw new UsageError(`Unknown tasks action '${action}'.\n\n${TASKS_USAGE}`);
}

// ---------------------------------------------------------------------------
// workers — GET /api/factory
// ---------------------------------------------------------------------------

const WORKERS_USAGE = `Usage: ${SCRIPT} workers

Reads GET /api/factory and prints the server's factory definition: workers, their execution
model, repositories, runners, and Blueprint stages. Accepts --json for the full payload.
`;

function formatExecution(execution: unknown): string {
  if (!isRecord(execution)) return "execution=unknown";
  if (execution.kind === "model" && typeof execution.model === "string") {
    return `model=${execution.model}`;
  }
  if (execution.kind === "harness" && isRecord(execution.harness)) {
    const harness = execution.harness;
    const type = typeof harness.type === "string" ? harness.type : "?";
    const model = typeof harness.model === "string" ? harness.model : "-";
    const reasoning = typeof harness.reasoningLevel === "string" ? ` reasoning=${harness.reasoningLevel}` : "";
    return `harness=${type} model=${model}${reasoning}`;
  }
  return `execution=${JSON.stringify(execution)}`;
}

async function cmdWorkers(args: string[]): Promise<number> {
  const { flags, positional } = parseArgs(args, {});
  if (flags.has("help")) {
    process.stdout.write(`${WORKERS_USAGE}\n`);
    return 0;
  }
  if (positional.length > 0) throw new UsageError(`Unexpected argument '${positional[0]}'.\n\n${WORKERS_USAGE}`);

  const cfg = loadConfig();
  const data = await apiRequest<{ factory?: Record<string, unknown>; blueprintGraph?: unknown }>(
    cfg,
    "GET",
    "/api/factory",
  );
  if (boolFlag(flags, "json")) {
    printJson(data);
    return 0;
  }
  const factory = data.factory;
  if (!factory) {
    process.stdout.write("The server returned no factory definition.\n");
    return 0;
  }
  const name = typeof factory.name === "string" ? factory.name : "(unnamed)";
  const schema = typeof factory.schemaVersion === "string" ? factory.schemaVersion : "?";
  process.stdout.write(`Factory: ${name} (Open Factory Spec ${schema})\n`);
  if (typeof factory.description === "string" && factory.description) {
    process.stdout.write(`  description: ${oneLine(factory.description)}\n`);
  }
  if (typeof factory.foreman === "string") process.stdout.write(`  foreman: ${factory.foreman}\n`);

  const repositories = Array.isArray(factory.repositories) ? factory.repositories : [];
  if (repositories.length > 0) {
    process.stdout.write("  repositories:\n");
    for (const repository of repositories) {
      if (!isRecord(repository)) continue;
      const forge = typeof repository.codeForge === "string" ? repository.codeForge : "?";
      const owner = typeof repository.owner === "string" ? repository.owner : "?";
      const repoName = typeof repository.name === "string" ? repository.name : "?";
      process.stdout.write(`    - ${owner}/${repoName} (${forge})\n`);
    }
  }

  const workers = isRecord(factory.workers) ? factory.workers : {};
  const workerEntries = Object.entries(workers);
  process.stdout.write(`  workers (${workerEntries.length}):\n`);
  for (const [key, rawWorker] of workerEntries) {
    if (!isRecord(rawWorker)) continue;
    const workerName = typeof rawWorker.name === "string" ? rawWorker.name : key;
    const role = typeof rawWorker.role === "string" ? rawWorker.role : "?";
    const runner = typeof rawWorker.runner === "string" ? ` runner=${rawWorker.runner}` : "";
    process.stdout.write(`    - ${workerName} [${role}]${runner} ${formatExecution(rawWorker.execution)}\n`);
    const skills = Array.isArray(rawWorker.skills) ? rawWorker.skills : [];
    const skillNames = skills
      .map((skill) => (isRecord(skill) && typeof skill.name === "string" ? skill.name : undefined))
      .filter((value): value is string => Boolean(value));
    if (skillNames.length > 0) process.stdout.write(`        skills: ${skillNames.join(", ")}\n`);
  }

  const runners = isRecord(factory.runners) ? Object.keys(factory.runners) : [];
  if (runners.length > 0) process.stdout.write(`  runners: ${runners.join(", ")}\n`);

  const blueprint = isRecord(factory.blueprint) ? factory.blueprint : undefined;
  const stageIndex = blueprint && isRecord(blueprint.stageIndex) ? blueprint.stageIndex : undefined;
  if (stageIndex) {
    const stages = Object.entries(stageIndex);
    process.stdout.write(`  blueprint stages (${stages.length}):\n`);
    for (const [stageName, rawStage] of stages) {
      if (!isRecord(rawStage)) continue;
      const worker = typeof rawStage.worker === "string" ? rawStage.worker : "?";
      const kind = typeof rawStage.kind === "string" ? rawStage.kind : "?";
      process.stdout.write(`    - ${stageName} (${kind}, worker=${worker})\n`);
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// workspaces — GET /api/v1/workspaces
// ---------------------------------------------------------------------------

const WORKSPACES_USAGE = `Usage: ${SCRIPT} workspaces [--status active|paused|archived] [--limit <n>]

Lists workspaces from GET /api/v1/workspaces. Use a workspace id with the tasks subcommand.
`;

async function cmdWorkspaces(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args, { values: ["status", "limit"] });
  if (flags.has("help")) {
    process.stdout.write(`${WORKSPACES_USAGE}\n`);
    return 0;
  }
  if (positional.length > 0) throw new UsageError(`Unexpected argument '${positional[0]}'.\n\n${WORKSPACES_USAGE}`);
  const params = new URLSearchParams();
  const status = optionalString(flags, "status");
  if (status) params.set("status", status);
  const limit = integerFlag(flags, "limit");
  if (limit !== undefined) params.set("limit", String(limit));

  const cfg = loadConfig();
  const query = params.toString();
  const data = await apiRequest<{
    workspaces?: Array<{
      workspace?: { id?: string; name?: string; status?: string; goal?: string };
      activeRunsCount?: number;
      activeTasksCount?: number;
      openGatesCount?: number;
    }>;
  }>(cfg, "GET", `/api/v1/workspaces${query ? `?${query}` : ""}`);
  if (boolFlag(flags, "json")) {
    printJson(data);
    return 0;
  }
  const items = data.workspaces ?? [];
  if (items.length === 0) {
    process.stdout.write("No workspaces found.\n");
    return 0;
  }
  for (const item of items) {
    const workspace = item.workspace ?? {};
    process.stdout.write(
      `${workspace.id ?? "?"}  [${workspace.status ?? "?"}]  ${workspace.name ?? ""}  runs=${item.activeRunsCount ?? 0}  tasks=${item.activeTasksCount ?? 0}  openGates=${item.openGatesCount ?? 0}\n`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  switch (command) {
    case "run":
      return cmdRun(rest);
    case "list":
      return cmdList(rest);
    case "status":
      return cmdStatus(rest);
    case "stop":
      return cmdStop(rest);
    case "message":
      return cmdMessage(rest);
    case "tasks":
      return cmdTasks(rest);
    case "workers":
      return cmdWorkers(rest);
    case "workspaces":
      return cmdWorkspaces(rest);
    default:
      throw new UsageError(`Unknown subcommand '${command}'.\n\n${USAGE}`);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UserError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = err.exitCode;
    } else {
      process.stderr.write(`Error: ${errorText(err)}\n`);
      process.exitCode = 1;
    }
  }
}
