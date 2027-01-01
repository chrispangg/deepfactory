import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DockerSandboxProvider,
  LocalSandboxProvider,
  MISSING_DEFAULT_IMAGE,
} from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  AutomationDispatcher,
  BenchmarkEngine,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  CoordinatorLoop,
  buildFactoryResolution,
  buildLibraryDocumentUpdatedPayload,
  buildTaskUpdatedPayload,
  createCoordinatorTurnRunner,
  resolveFactoryEffectiveDefinition,
  loadRuntimeProfile,
  ModelConnector,
  ModelGateway,
  parseTaskBudget,
  assertStagedOutsideWorkspace,
  resolveEnvironmentAuth,
  resolveWorkerModel,
  RunWorkerPool,
  WorkflowExecutor,
  stageHarnessFiles,
  setUpSignIn,
  type SignIn,
  startControlPlaneServer,
  type ModelAccess,
  type RunTaskOutcome,
} from "@deepagentsdk/factory-core";
import { decodePageCursor, DEFAULT_SANDBOX_IMAGE, encodePageCursor, sandboxImageNames } from "@deepagentsdk/factory-protocol";
import type {
  HarnessAdapter,
  MissingScoreRecord,
  NormalizedEvent,
  RunRepoSpec,
  RunStatus,
  SandboxProvider,
  ScoreRecord,
  TaskBudget,
  BlueprintRunRecord,
} from "@deepagentsdk/factory-protocol";
import {
  compileFactory,
  computeRunnerHash,
  type CompiledFactory,
  type Diagnostic,
  type ExecutionModel,
  type ResolvedBlueprint,
  type ResolvedRunner,
} from "@deepagentsdk/factory-spec";
import packageJson from "../package.json";
import { checkRepoFactory } from "./check-repo.ts";
import { CliError, classifyFetchError, exitCodeFor, type ExitMode, type FailureKind } from "./cli-error.ts";
import { runApiCommand } from "./api-command.ts";
import { runDocsCommand } from "./docs-agents.ts";
import { didYouMeanSuffix } from "./did-you-mean.ts";
import { runFactoryCommand } from "./factory-commands.ts";
import { runInboxCommand, runRemoteGateCommand } from "./gate-commands.ts";
import { runLibraryCommand } from "./library-commands.ts";
import { formatNormalizedEvent, formatRunScores } from "./run-format.ts";
import { runBlueprintCommand, runRunsCommand } from "./runs-commands.ts";
import { runTaskCommand } from "./task-commands.ts";
import { runScheduleCommand } from "./schedule-commands.ts";
import { findUnusedEnvFiles, loadEnvFile, useBothSettingNames } from "./env-file.ts";
import { resolveFactoryDir } from "./factory-dir.ts";
import { printCommandHelp, printGlobalHelp } from "./help.ts";
import { compileJq, JqError, type CompiledJq } from "./jq.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { findWebApp, readLicenses } from "./included-files.ts";
import { COMMAND, ENV_PREFIX } from "./names.ts";
import { isJsonOutput, normalizeOutputFlags, secretValuesFrom, warnDeprecation, writeCliError, writeJson } from "./output.ts";
import { manageRepoSecrets, readSecret } from "./repo-secrets.ts";
import { resolveServer, runRemoteCommand } from "./remotes.ts";
import { bootstrapRuntime, createHarnessesFromConfig } from "./runtime.ts";
import { ambiguousFailureHint, idempotencyHeaders, idempotencyKeyForCreate, providedIdempotencyKey } from "./safety.ts";
import { requestRemoteServer, type RequestOptions } from "./server-api.ts";
import { requestServer } from "./server-request.ts";
import { runSetupCommand, setupHintFor } from "./setup.ts";
import { runWorkCommand, WORK_COMMANDS } from "./work.ts";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Raw bytes to stdout (Library --raw). Defaults to process.stdout or decoded text. */
  stdoutBytes?: (bytes: Uint8Array) => void;
  /** Asks for a secret, or takes it from a pipe. */
  readSecret?: (question: string) => Promise<string>;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdoutBytes: (bytes) => process.stdout.write(bytes),
  readSecret,
};

const VALUE_FLAGS = new Set([
  "env-file",
  "worker",
  "harness",
  "sandbox",
  "secrets-file",
  "factory-dir",
  "dir",
  "factory",
  "format",
  "jq",
  "exit-codes",
  "idempotency-key",
  "cursor",
  "body",
  "query",
  "header",
  "db",
  "artifacts",
  "task",
  "answer",
  "note",
  "stage",
  "by",
  "start-stage",
  "port",
  "host",
  "web-dir",
  "payload",
  "registry",
  "runtime",
  "repo",
  "forge",
  "branch",
  "working-branch",
  "model",
  "runner",
  "title",
  "server",
  "token",
  "remote",
  "status",
  "limit",
  "scorer",
  "to",
  "max-task-tokens",
  "max-task-cost-usd",
  "max-run-tokens",
  "max-run-cost-usd",
  "after-seq",
  "name",
  "goal",
  "goal-file",
  "instructions",
  "instructions-file",
  "definition-mode",
  "definition-name",
  "expected-version",
  "add-repo",
  "remove-repo",
  "priority",
  "parent",
  "tag",
  "description",
  "description-file",
  "notes",
  "run-id",
  "pr-url",
  "pr-json",
  "kind",
  "reasoning-level",
  "prompt",
  "prompt-file",
  "number",
  "url",
  "state",
  "prefix",
  "version",
  "out",
  "file",
  "content",
  "content-type",
  "summary",
  "if-match",
  "to",
  "run",
  "limit",
  "agent",
  "cron",
]);

const REPEATABLE_FLAGS = new Set([
  "query",
  "header",
  "repo",
  "tag",
  "run-id",
  "pr-url",
  "pr-json",
  "add-repo",
  "remove-repo",
  "agent",
]);

function getExplicitFactoryFlag(flags: Record<string, string | boolean>): string | undefined {
  if (typeof flags["factory-dir"] === "string") return flags["factory-dir"];
  if (typeof flags.dir === "string") return flags.dir;
  if (typeof flags.factory === "string") return flags.factory;
  return undefined;
}

function resolveCliFactoryDir(
  flags: Record<string, string | boolean>,
  positionalDir?: string,
): string {
  return resolveFactoryDir({
    explicit: getExplicitFactoryFlag(flags) ?? positionalDir,
  });
}

function formatExecution(exec: ExecutionModel): string {
  if (exec.kind === "model") return `model:${exec.model}`;
  const parts = [`harness:${exec.harness.type}`, `model:${exec.harness.model}`];
  if (exec.harness.reasoningLevel) parts.push(`reasoning:${exec.harness.reasoningLevel}`);
  if (exec.harness.auth) {
    parts.push(
      exec.harness.auth.source === "secret"
        ? `auth:secret(${exec.harness.auth.secretName})`
        : "auth:environment",
    );
  }
  return parts.join(" ");
}

function formatDiagnostic(d: Diagnostic): string {
  const loc = d.line ? `${d.file}:${d.line}${d.column ? `:${d.column}` : ""}` : d.file;
  const tag = d.severity === "error" ? "ERROR" : "WARN";
  return `  ${tag} [${d.code}] ${loc} — ${d.message}`;
}

function formatBlueprintStages(
  { stages, parallel = [] }: Pick<ResolvedBlueprint, "stages" | "parallel">,
  indent = "  ",
): string[] {
  const lines = parallel.map((names) => `${indent}At the same time: ${names.join(", ")}`);
  for (const stage of Object.values(stages)) {
    const gates =
      stage.gates.length > 0 ? ` [gates: ${stage.gates.map((g) => g.name).join(", ")}]` : "";
    const edges = stage.to.map((e) => (e.when ? `${e.stage} (conditional)` : e.stage)).join(", ");
    lines.push(`${indent}- ${stage.name} (${stage.kind}, worker=${stage.worker})${gates} -> ${edges}`);
    if (stage.kind === "scope") {
      lines.push(...formatBlueprintStages(stage, `${indent}  `));
    }
  }
  return lines;
}

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
  repeated: Record<string, string[]>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (!name) {
        positional.push(token);
        continue;
      }
      let value: string | undefined;
      if (eq !== -1) {
        value = token.slice(eq + 1);
      } else if (VALUE_FLAGS.has(name)) {
        if (i + 1 < args.length) value = args[++i]!;
      }
      if (REPEATABLE_FLAGS.has(name)) {
        if (value === undefined) {
          flags[name] = true;
        } else {
          flags[name] = value;
          (repeated[name] ??= []).push(value);
        }
        continue;
      }
      flags[name] = value === undefined ? true : value;
      continue;
    }
    if (token === "-h") {
      flags.h = true;
      continue;
    }
    positional.push(token);
  }
  return { positional, flags, repeated };
}

function buildRuntimeOverrides(flags: Record<string, string | boolean>) {
  return {
    ...(typeof flags.db === "string" ? { dbPath: resolve(flags.db) } : {}),
    ...(typeof flags.artifacts === "string" ? { artifactsDir: resolve(flags.artifacts) } : {}),
    ...(typeof flags["secrets-file"] === "string"
      ? { secretsFile: resolve(flags["secrets-file"]) }
      : {}),
    ...(typeof flags.sandbox === "string" ? { sandbox: flags.sandbox } : {}),
    ...(typeof flags.harness === "string" ? { harness: flags.harness } : {}),
    ...(typeof flags.host === "string" ? { host: flags.host } : {}),
    ...(typeof flags.port === "string" ? { port: Number(flags.port) } : {}),
  };
}

function resolveRuntimeFlag(flags: Record<string, string | boolean>): string | undefined {
  return typeof flags.runtime === "string" ? flags.runtime : undefined;
}

function resolveSecretsPath(
  factoryDir: string,
  flags: Record<string, string | boolean>,
): string {
  return typeof flags["secrets-file"] === "string"
    ? resolve(flags["secrets-file"])
    : join(factoryDir, ".env.secrets");
}

type Runtime = Awaited<ReturnType<typeof bootstrapRuntime>>;

/** For commands that work on a task themselves, without a server. */
function createOrchestrator(rt: Runtime, onEvent: (event: NormalizedEvent) => void): BlueprintOrchestrator {
  const adapters = {
    stateStore: rt.stateStore,
    artifactStore: rt.artifactStore,
    sandboxProvider: rt.sandboxProvider,
    secretProvider: rt.secretProvider,
    repoFactories: rt.repoFactories,
    harnesses: rt.harnesses,
    codeForges: rt.codeForges,
    forceHarnessType: rt.forceHarnessType,
  };
  return new BlueprintOrchestrator({
    ...adapters,
    runEngine: new CloudAgentRunEngine({
      limits: rt.profile.limits,
      ...adapters,
      providerCredentials: rt.providerCredentials,
      budgets: rt.profile.budgets,
      modelPrices: rt.profile.modelPrices,
      inlineSubagents: rt.inlineSubagents,
      schemaMaxRetries: rt.workflow.schemaMaxRetries,
      onRunEvent: (_runId, event) => onEvent(event),
    }),
    maxSteps: rt.maxBlueprintSteps,
    blueprintForeman: rt.blueprintForeman,
    maxForemanTurns: rt.maxForemanTurns,
    inlineSubagents: rt.inlineSubagents,
    evaluator: rt.evaluator,
    scorerEngine: rt.scorerEngine,
    notifiers: rt.notifiers,
    onEvent: (_taskId, event) => onEvent(event),
  });
}

/** Throws if a limit isn't a number. */
function parseBudgetFlags(flags: Record<string, string | boolean>): TaskBudget | undefined {
  const read = (flag: string) => {
    const raw = flags[flag];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || !raw.trim()) throw new Error(`--${flag} needs a number.`);
    return Number(raw.replaceAll(",", ""));
  };
  return parseTaskBudget({
    maxTaskTokens: read("max-task-tokens"),
    maxTaskCostUsd: read("max-task-cost-usd"),
  });
}

type ScoreLine = Pick<ScoreRecord, "scorerName" | "label" | "score" | "passed" | "rationale">;

function formatOutcome({ task, openGates, scores, missingScores }: RunTaskOutcome): string {
  const gates = openGates.flatMap((gate) => [
    `Task ${task.id} paused on gate ${gate.id} (${gate.gateName})`,
    `  Prompt: ${gate.prompt}`,
    `  Expected: ${gate.expectedOutputs}`,
    `  Resume: ${COMMAND} gate respond ${gate.id} --answer <value> [--note "..."]`,
  ]);
  if (task.status === "waiting_on_gate" && gates.length > 0) return ["", ...gates, ""].join("\n");
  return [
    "",
    `Task ${task.id} status=${task.status}`,
    // Its other parallel stages are still at work.
    ...gates,
    ...(task.errorMessage ? [`  ${task.errorMessage}`] : []),
    ...scores.map(
      (s) => `  [score:${s.passed ? "PASS" : "FAIL"}] ${s.scorerName}: ${s.label} (${s.score}) — ${s.rationale}`,
    ),
    ...missingScores.map((s) => `  [score:NONE] ${s.scorerName}: ${s.reason}`),
    "",
  ].join("\n");
}

function describeSignIn({ auth, notSetUp }: SignIn): string {
  if (auth.enabled) {
    return "on (first user becomes instance admin; register via invite links after that)";
  }
  if (notSetUp) {
    return [
      "off",
      "",
      "  WARNING: Sign-in is off, and other machines can connect to this server. Anyone who can reach it",
      "  can read every run, start runs with your keys, and open pull requests.",
      "  Remove DEEPFACTORY_AUTH_ENABLED=false to require accounts, or leave it false if something else",
      "  already protects this server.",
      "",
    ].join("\n");
  }
  return "off (DEEPFACTORY_AUTH_ENABLED=false)";
}


function createHarnessAdapter(type: string): HarnessAdapter {
  const harnesses = createHarnessesFromConfig();
  const harness = harnesses[type];
  if (!harness) throw new Error(`Unsupported harness '${type}'. Supported: ${Object.keys(harnesses).join(", ")}.`);
  return harness;
}

function createSandboxProvider(kind: string): SandboxProvider {
  switch (kind) {
    case "docker":
      return new DockerSandboxProvider({ controlPlaneContainer: "auto" });
    case "local":
      return new LocalSandboxProvider();
    default:
      throw new Error(`Unsupported sandbox '${kind}'. Supported: docker, local.`);
  }
}

function checkCommandExists(cmd: string, args: string[]): { ok: boolean; detail: string } {
  try {
    const proc = Bun.spawnSync([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) {
      const out = new TextDecoder().decode(proc.stdout).trim().split("\n")[0] ?? "ok";
      return { ok: true, detail: out };
    }
    const err = new TextDecoder().decode(proc.stderr).trim().split("\n")[0] ?? `exit ${proc.exitCode}`;
    return { ok: false, detail: err };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

function asCliError(err: unknown, legacyCode = 1, kind: FailureKind = "unexpected"): CliError {
  if (err instanceof CliError) return err;
  return new CliError(err instanceof Error ? err.message : String(err), legacyCode, kind);
}

function readDotenvKeys(path: string): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(path)) return keys;
  const content = readFileSync(path, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) keys.add(trimmed.slice(0, eq).trim());
  }
  return keys;
}

function formatFactorySummary(factory: CompiledFactory): string {
  const lines = [
    `Factory: ${factory.name} (schemaVersion ${factory.schemaVersion})`,
    ...(factory.description ? [`Description: ${factory.description}`] : []),
    `Factory Foreman: ${factory.foreman}`,
    `Repositories (${factory.repositories.length}): ${factory.repositories
      .map((r) => `${r.codeForge}:${r.owner}/${r.name}${r.deferred ? " (deferred)" : ""}`)
      .join(", ")}`,
    `Runners (${Object.keys(factory.runners).length}):`,
    ...Object.values(factory.runners).map(
      (r) =>
        `  - ${r.name} [${r.os}${r.arch ? `/${r.arch}` : ""}] ${
          r.linux?.dockerImage ?? ""
        } (hash=${r.runnerHash})`,
    ),
    `Workers (${Object.keys(factory.workers).length}):`,
    ...Object.values(factory.workers).map((w) => {
      const skills = w.skills.map((s) => `${s.name}(${s.scope})`).join(", ") || "none";
      const secrets = w.secrets.join(", ") || "none";
      const mcps = Object.keys(w.mcpServers).join(", ") || "none";
      return [
        `  - ${w.name} [role=${w.role}] ${formatExecution(w.execution)}`,
        `      runner=${w.runner ?? "default"} | secrets=[${secrets}] | mcp=[${mcps}] | skills=[${skills}]`,
      ].join("\n");
    }),
  ];

  if (factory.blueprint) {
    lines.push(
      `Blueprint (root worker=${factory.blueprint.worker}, start -> ${factory.blueprint.start
        .map((e) => e.stage)
        .join(", ")}):`,
    );
    lines.push(...formatBlueprintStages(factory.blueprint));
  }

  if (Object.keys(factory.automations).length > 0) {
    lines.push(`Automations (${Object.keys(factory.automations).length}):`);
    for (const a of Object.values(factory.automations)) {
      const target = a.target.kind === "stage" ? `stage:${a.target.stage}` : `worker:${a.target.worker}`;
      lines.push(`  - ${a.name} -> ${target} (enabled=${a.enabled}, triggers=${a.triggers.length})`);
    }
  }

  if (Object.keys(factory.webhooks).length > 0) {
    lines.push(
      `Webhooks (${Object.keys(factory.webhooks).length}): ${Object.values(factory.webhooks)
        .map((w) => `${w.name}(${w.authMode})`)
        .join(", ")}`,
    );
  }

  if (Object.keys(factory.scorers).length > 0) {
    lines.push(`Scorers (${Object.keys(factory.scorers).length}):`);
    for (const s of Object.values(factory.scorers)) {
      const target =
        s.target.kind === "task"
          ? "task"
          : s.target.kind === "stages"
            ? `stages:[${s.target.stages.join(",")}]`
            : `workers:[${s.target.workers.join(",")}]`;
      lines.push(
        `  - ${s.name} (${s.slug}) -> ${target} | passingScore=${s.passingScore} | samplingRate=${s.samplingRate}% | model=${
          s.model ?? "unset"
        }`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

/** The commands that work on a server when they're told which. */
const SERVER_COMMANDS = new Set([
  "agent",
  "task",
  "factory",
  "schedule",
  "runs",
  "library",
  "gate",
  "inbox",
  "blueprint",
]);
/** The ones that only show or change what's on this machine, where someone may expect a server's. */
const LOCAL_RECORD_COMMANDS = new Set(["scores"]);
const LOCAL_WORK_COMMANDS = new Set([...LOCAL_RECORD_COMMANDS, "run", "trigger", "benchmark", "doctor", "serve"]);

/** Reads --env-file, and refuses what the command would otherwise ignore. Returns an error to show, if any. */
function prepareCommand(command: string, flags: Record<string, string | boolean>, io: CliIo): string | undefined {
  for (const flag of ["server", "token", "remote", "env-file", "format", "jq", "exit-codes", "idempotency-key"]) {
    if (flags[flag] === true || flags[flag] === "") return `--${flag} needs a value.`;
  }
  const usesServer = SERVER_COMMANDS.has(command) || WORK_COMMANDS.has(command) || command === "api";
  if (command === "remote" && flags.token) {
    return "A key on the command line stays in your shell's history. Leave it out to be asked for it, or use --key-stdin.";
  }
  const serverFlag = ["server", "token", "remote"].find((flag) => flags[flag]);
  if (!usesServer && serverFlag) {
    return `'${COMMAND} ${command}' only works on this machine, so it can't use --${serverFlag}.`;
  }

  if (typeof flags["env-file"] === "string") {
    loadEnvFile(flags["env-file"]);
    useBothSettingNames(command);
  } else if (LOCAL_WORK_COMMANDS.has(command) || (SERVER_COMMANDS.has(command) && !resolveServer(flags).serverUrl)) {
    const { files, signIn } = findUnusedEnvFiles();
    if (command === "serve" && signIn) {
      return `A .env file in this folder sets ${signIn}, but it's no longer read by itself, so this server would start without it. Add --env-file <file>, or set ${signIn} another way.`;
    }
    if (files.length > 0) {
      io.stderr(`Note: ${files.join(" and ")} in this folder ${files.length > 1 ? "aren't" : "isn't"} used. To use one, add --env-file <file>.\n`);
    }
  }

  if (LOCAL_RECORD_COMMANDS.has(command) && process.env[`${ENV_PREFIX}SERVER_URL`]?.trim()) {
    io.stderr(`Note: '${command}' uses what's on this machine, not ${ENV_PREFIX}SERVER_URL.\n`);
  }
  return undefined;
}

const KNOWN_COMMANDS = [
  "remote",
  "send",
  "follow",
  "approve",
  "revise",
  "reply",
  "stop",
  "list",
  "open",
  "api",
  "validate",
  "inspect",
  "doctor",
  "secrets",
  "run",
  "agent",
  "task",
  "factory",
  "schedule",
  "runs",
  "blueprint",
  "library",
  "gate",
  "inbox",
  "benchmark",
  "scores",
  "trigger",
  "runners",
  "serve",
  "setup",
  "docs",
  "help",
] as const;

const GLOBAL_FLAGS = [
  "env-file",
  "format",
  "json",
  "jq",
  "exit-codes",
  "help",
  "h",
  "yes",
  "idempotency-key",
  "factory",
  "factory-dir",
  "dir",
  "if-not-exists",
  "runtime",
  "db",
  "artifacts",
  "secrets-file",
  "harness",
  "sandbox",
] as const;

const REMOTE_SERVER_FLAGS = ["remote", "server", "token", "json", "format", "jq", "exit-codes", "env-file", "idempotency-key", "yes"] as const;

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  remote: ["global", "local", "key-stdin", "allow-http", "forget-key", "json"],
  validate: ["repo", "forge", "branch", "runtime", "json", "db", "artifacts", "secrets-file", "harness", "sandbox"],
  inspect: ["worker", "runtime", "json"],
  doctor: ["runtime"],
  secrets: ["forge", "runtime", "json"],
  run: ["worker", "start-stage", "runtime", "harness", "sandbox", "max-task-tokens", "max-task-cost-usd", "db", "artifacts", "secrets-file", "json"],
  agent: [
    "repo", "branch", "working-branch", "pr", "pr-ready", "title", "worker", "harness", "model",
    "runner", "detach", "status", "limit", "scorer", "to", "by", "no-resume", "server", "token",
    "remote", "db", "artifacts", "runtime", "cursor", "json", "sandbox",
  ],
  factory: [
    ...REMOTE_SERVER_FLAGS, "local", "status", "messages", "after-seq", "name", "goal", "goal-file",
    "instructions", "instructions-file", "repo", "definition-mode", "definition-name", "expected-version",
    "add-repo", "remove-repo",
  ],
  schedule: [
    ...REMOTE_SERVER_FLAGS, "factory", "name", "cron", "description", "description-file", "clear-description",
    "enabled", "disabled", "kind", "worker", "harness", "model", "reasoning-level", "runner", "start-stage",
    "prompt", "prompt-file", "title", "repo", "max-run-tokens", "max-run-cost-usd", "max-task-tokens",
    "max-task-cost-usd",
  ],
  task: [
    ...REMOTE_SERVER_FLAGS, "local", "max-task-tokens", "max-task-cost-usd", "max-run-tokens", "max-run-cost-usd",
    "no-resume", "runtime", "db", "artifacts", "harness", "sandbox", "status", "priority", "parent", "tag",
    "limit", "cursor", "with-runs", "description", "description-file", "notes", "run-id", "pr-url", "pr-json",
    "start", "kind", "worker", "model", "reasoning-level", "runner", "start-stage", "repo", "prompt", "prompt-file",
    "title", "no-parent", "clear-tags", "clear-notes", "expected-version", "number", "state",
  ],
  runs: [
    ...REMOTE_SERVER_FLAGS, "local", "factory", "task", "kind", "status", "limit", "cursor", "prompt", "prompt-file",
    "title", "worker", "model", "reasoning-level", "runner", "start-stage", "repo", "max-run-tokens",
    "max-run-cost-usd", "max-task-tokens", "max-task-cost-usd", "wait", "after-seq", "interrupt", "by", "scorer",
    "follow", "no-follow", "runtime", "db", "artifacts", "harness", "sandbox",
  ],
  blueprint: [
    ...REMOTE_SERVER_FLAGS, "factory", "task", "kind", "status", "limit", "cursor", "wait", "follow", "no-follow",
    "max-task-tokens", "max-task-cost-usd",
  ],
  library: [
    ...REMOTE_SERVER_FLAGS, "prefix", "version", "raw", "out", "file", "content", "content-type", "summary",
    "expected-version", "if-match", "to", "limit", "cursor",
  ],
  gate: [
    ...REMOTE_SERVER_FLAGS, "local", "factory", "status", "task", "run", "limit", "cursor", "answer", "note", "by",
    "no-resume", "runtime", "harness", "sandbox", "db", "artifacts",
  ],
  inbox: [...REMOTE_SERVER_FLAGS, "factory"],
  benchmark: ["harness", "sandbox", "runtime", "db", "artifacts", "json"],
  scores: ["task", "runtime", "db", "artifacts", "json"],
  trigger: ["payload", "runtime", "harness", "sandbox", "db", "artifacts", "json"],
  runners: ["registry", "push", "dry-run", "json"],
  serve: ["host", "port", "web-dir", "runtime", "harness", "sandbox", "db", "artifacts", "secrets-file", "json"],
  setup: ["agent", "project", "global", "dry-run", "force", "json", "format", "jq"],
  docs: ["format", "json", "jq"],
  api: ["body", "query", "header", "remote", "server", "token", "idempotency-key", "format", "json", "jq", "exit-codes", "yes", "env-file"],
};

const PRESCAN_VALUE_FLAGS = new Set([
  "format", "jq", "exit-codes", "token", "remote", "server", "body", "factory-dir", "dir", "factory", "env-file",
]);

function preScanFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === "--json") {
      flags.json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      flags.help = true;
      continue;
    }
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (eq !== -1) {
      flags[name] = token.slice(eq + 1);
      continue;
    }
    if (PRESCAN_VALUE_FLAGS.has(name) && i + 1 < argv.length) {
      flags[name] = argv[++i]!;
      continue;
    }
    flags[name] = true;
  }
  return flags;
}

function looksLikeFactoryPath(value: string): boolean {
  if (!value) return false;
  if (value.startsWith(".") || value.startsWith("~") || value.includes("/") || value.includes("\\")) {
    return true;
  }
  return existsSync(resolve(process.cwd(), value));
}

function validateKnownFlags(command: string, flags: Record<string, string | boolean>): void {
  const allowed = new Set<string>([...GLOBAL_FLAGS, ...(COMMAND_FLAGS[command] ?? [])]);
  for (const flag of Object.keys(flags)) {
    if (allowed.has(flag)) continue;
    const candidates = [...allowed].map((name) => `--${name}`);
    throw new CliError(
      `'${COMMAND} ${command}' has no --${flag}.${didYouMeanSuffix(`--${flag}`, candidates)}\nRun '${COMMAND} ${command} --help' for usage.`,
      1,
      "bad_input",
    );
  }
}

const RUNS_REMOTE_SUBCOMMANDS = new Set([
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
]);

function gateIsRemote(flags: Record<string, string | boolean>): boolean {
  if (flags.local === true) return false;
  return Boolean(
    flags.factory ||
      flags.remote ||
      flags.server ||
      flags.token ||
      process.env[`${ENV_PREFIX}SERVER_URL`]?.trim(),
  );
}

function factorySelectorMode(
  command: string,
  flags: Record<string, string | boolean>,
  positional: string[],
): boolean {
  if (command === "factory" || command === "schedule" || command === "library" || command === "inbox" || command === "blueprint") {
    return true;
  }
  if (command === "task") {
    const sub = positional[0];
    if (sub === "cancel" || sub === "retry") return false;
    return true;
  }
  if (command === "runs") {
    const sub = positional[0];
    return Boolean(sub && RUNS_REMOTE_SUBCOMMANDS.has(sub) && flags.local !== true);
  }
  if (command === "gate") {
    return gateIsRemote(flags);
  }
  return false;
}

function prepareFactoryFlags(
  io: CliIo,
  command: string,
  flags: Record<string, string | boolean>,
  positional: string[],
): void {
  const factoryDirRaw = flags["factory-dir"];
  if (factoryDirRaw === true || factoryDirRaw === "") {
    throw new CliError("--factory-dir needs a path value.", 1, "bad_input");
  }
  const dirRaw = flags.dir;
  if (dirRaw === true || dirRaw === "") {
    throw new CliError("--dir needs a path value.", 1, "bad_input");
  }
  if (
    typeof factoryDirRaw === "string" &&
    typeof dirRaw === "string" &&
    factoryDirRaw.trim() !== dirRaw.trim()
  ) {
    throw new CliError(
      "Use either --factory-dir or its alias --dir, not two different directories.",
      1,
      "bad_input",
    );
  }
  const legacy = flags.factory;
  if (legacy === undefined) return;
  if (typeof legacy !== "string" || !legacy.trim()) {
    throw new CliError(
      "--factory needs a value. --factory <id|name> is reserved for Factory commands; use --factory-dir <path> (or --dir <path>) for a Factory definition directory.",
      1,
      "bad_input",
    );
  }
  if (factorySelectorMode(command, flags, positional)) {
    return;
  }
  let isRuntimeCommand = !WORK_COMMANDS.has(command) && command !== "remote" && command !== "api";
  if (command === "agent" || command === "task" || command === "runs" || command === "gate") {
    try {
      isRuntimeCommand = !resolveServer(flags).serverUrl;
    } catch {
      isRuntimeCommand = false;
    }
  }
  if (!isRuntimeCommand) {
    throw new CliError(
      "--factory is reserved for a Factory ID or name and isn't available on this command yet. Use --factory-dir <path> on local/runtime commands for a definition directory.",
      1,
      "bad_input",
    );
  }
  if (!looksLikeFactoryPath(legacy)) {
    throw new CliError(
      `--factory is reserved for a Factory ID or name; '${legacy}' doesn't look like a directory or file path. Use --factory-dir <path> (or --dir <path>) for a Factory definition directory.`,
      1,
      "bad_input",
    );
  }
  if (typeof factoryDirRaw === "string" || typeof dirRaw === "string") {
    throw new CliError(
      "Use either --factory-dir/--dir or the deprecated --factory <path>, not both.",
      1,
      "bad_input",
    );
  }
  warnDeprecation(io, flags, {
    deprecated: "--factory <path>",
    replacement: "--factory-dir <path>",
    removeIn: "next major",
  });
  flags["factory-dir"] = legacy;
  delete flags.factory;
}

function applyJqOutput(text: string, compiled: CompiledJq): string {
  let values: unknown[];
  try {
    values = [JSON.parse(text)];
  } catch {
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    values = [];
    for (const line of lines) {
      try {
        values.push(JSON.parse(line));
      } catch {
        throw new CliError("The command's output isn't JSON, so --jq can't be applied.", 1, "bad_input");
      }
    }
  }
  const results: unknown[] = [];
  for (const value of values) results.push(...compiled.run(value));
  if (results.length === 0) return "";
  return `${results.map((value) => JSON.stringify(value, null, 2)).join("\n")}\n`;
}

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const pre = preScanFlags(argv);
  const helpRequested =
    argv.length === 0 ||
    argv[0] === "--help" ||
    argv[0] === "-h" ||
    argv[0] === "help" ||
    pre.help === true;
  const secrets = secretValuesFrom(pre);
  const errorFlags: Record<string, string | boolean> =
    pre.format === "text"
      ? { format: "text" }
      : pre.json === true || pre.format === "json" || typeof pre.jq === "string"
        ? { format: "json", json: true }
        : {};
  let exitMode: ExitMode;
  try {
    exitMode = resolveExitModeLocal(pre["exit-codes"]);
  } catch (err) {
    writeCliError(io, errorFlags, err, { mode: "legacy", exitCode: 1, secrets });
    return 1;
  }
  let compiledJq: CompiledJq | undefined;
  if (typeof pre.jq !== "undefined" && !helpRequested) {
    if (pre.jq === true || String(pre.jq).trim() === "") {
      const err = new CliError("--jq needs a filter expression.", 1, "bad_input");
      writeCliError(io, errorFlags, err, { mode: exitMode, exitCode: exitCodeFor(err.kind, 1, exitMode), secrets });
      return exitCodeFor(err.kind, 1, exitMode);
    }
    try {
      compiledJq = compileJq(String(pre.jq));
    } catch (err) {
      const cli =
        err instanceof JqError
          ? new CliError(`Invalid --jq expression: ${err.message}`, 1, "bad_input")
          : err;
      const mapped = cli instanceof CliError ? exitCodeFor(cli.kind, cli.exitCode, exitMode) : 1;
      writeCliError(io, errorFlags, cli, { mode: exitMode, exitCode: mapped, secrets });
      return mapped;
    }
  }
  let buffered = "";
  const commandIo: CliIo = compiledJq
    ? {
        ...io,
        stdout: (text: string) => {
          buffered += text;
        },
      }
    : io;
  try {
    const code = await runCommand(argv, commandIo, exitMode);
    if (compiledJq && buffered.length > 0) {
      try {
        io.stdout(applyJqOutput(buffered, compiledJq));
      } catch (err) {
        const mapped = err instanceof CliError ? exitCodeFor(err.kind, err.exitCode, exitMode) : 1;
        writeCliError(io, errorFlags, err, { mode: exitMode, exitCode: mapped, secrets });
        return mapped;
      }
    }
    if (code === 0 && shouldEmitSetupHint(argv, pre)) {
      const hint = setupHintFor(process.env, process.cwd());
      if (hint) io.stderr(hint);
    }
    return code;
  } catch (err) {
    const mapped =
      err instanceof CliError
        ? exitCodeFor(err.kind, err.exitCode, exitMode)
        : exitCodeFor("unexpected", 1, exitMode);
    writeCliError(io, errorFlags, err, { mode: exitMode, exitCode: mapped, secrets });
    return mapped;
  }
}

function shouldEmitSetupHint(
  argv: string[],
  pre: Record<string, string | boolean>,
): boolean {
  if (pre.help === true) return false;
  if (pre.json === true || pre.format === "json" || pre.jq !== undefined) return false;
  if (argv.includes("--help") || argv.includes("-h")) return false;
  const command = argv[0];
  if (!command || command.startsWith("-")) return false;
  if (["setup", "docs", "help"].includes(command)) return false;
  return true;
}

function resolveExitModeLocal(flagValue: string | boolean | undefined): ExitMode {
  // Imported lazily would create a cycle in some bundlers; keep the small wrapper here.
  const parsed = typeof flagValue === "string" ? flagValue.trim().toLowerCase() : undefined;
  if (flagValue !== undefined) {
    if (typeof flagValue !== "string" || !parsed) {
      throw new CliError("--exit-codes needs a value: legacy or agent.", 1, "bad_input");
    }
    if (parsed !== "legacy" && parsed !== "agent") {
      throw new CliError("--exit-codes must be 'legacy' or 'agent'.", 1, "bad_input");
    }
    return parsed;
  }
  const env = process.env.DEEPFACTORY_EXIT_CODES?.trim().toLowerCase();
  if (env && env !== "legacy" && env !== "agent") {
    throw new CliError("DEEPFACTORY_EXIT_CODES must be 'legacy' or 'agent'.", 1, "bad_input");
  }
  return env === "agent" ? "agent" : "legacy";
}

async function runCommand(argv: string[], io: CliIo, exitMode: ExitMode): Promise<number> {
  const exitFor = (kind: FailureKind, legacyCode: number) => exitCodeFor(kind, legacyCode, exitMode);
  const [command, ...rest] = argv;
  if (command === "--version") {
    io.stdout(`${COMMAND} ${packageJson.version}\n`);
    return 0;
  }
  if (command === "--licenses") {
    io.stdout(readLicenses());
    return 0;
  }
  if (command === "help") {
    const target = rest[0];
    if (target && (KNOWN_COMMANDS as readonly string[]).includes(target)) {
      printCommandHelp(io, target, ["help", ...rest.slice(1)]);
    } else {
      printGlobalHelp(io);
    }
    return 0;
  }
  if (!command || command === "--help" || command === "-h") {
    printGlobalHelp(io);
    return 0;
  }

  const { positional, flags, repeated } = parseFlags(rest);
  if (flags.help || flags.h) {
    printCommandHelp(io, command, positional);
    return 0;
  }
  if (command === "docs" && flags.format === "markdown") flags.format = "text";
  normalizeOutputFlags(flags);
  if (!(KNOWN_COMMANDS as readonly string[]).includes(command)) {
    throw new CliError(
      `Unknown command '${command}'.${didYouMeanSuffix(command, KNOWN_COMMANDS)}\nRun '${COMMAND} --help' for usage.`,
      1,
      "bad_input",
    );
  }

  const problem = prepareCommand(command, flags, io);
  if (problem) {
    throw new CliError(problem, WORK_COMMANDS.has(command) ? 2 : 1, "bad_input");
  }
  if (!WORK_COMMANDS.has(command)) validateKnownFlags(command, flags);
  prepareFactoryFlags(io, command, flags, positional);

  if (command === "remote") {
    const code = await runRemoteCommand(io, positional, flags);
    return code === 0 ? 0 : exitCodeFor("bad_input", code, exitMode);
  }
  if (command === "docs") return runDocsCommand(io, positional, flags, exitMode);
  if (command === "setup") return runSetupCommand(io, positional, flags, repeated, exitMode);
  if (command === "api") return runApiCommand(io, positional, flags, repeated, exitMode);
  if (WORK_COMMANDS.has(command)) return runWorkCommand(io, command, positional, flags, repeated, exitMode);

  if (command === "factory") {
    return runFactoryCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "schedule") {
    return runScheduleCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "library") {
    return runLibraryCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "inbox") {
    return runInboxCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "blueprint") {
    return runBlueprintCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "task" && positional[0] !== "cancel" && positional[0] !== "retry") {
    return runTaskCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (
    command === "runs" &&
    positional[0] &&
    RUNS_REMOTE_SUBCOMMANDS.has(positional[0])
  ) {
    if (flags.local === true) {
      throw new CliError(
        "--local can't be combined with 'runs <subcommand>'. Use 'deepfactory runs [--task <id>]' for local inspection, or remove --local for remote runs.",
        1,
        "bad_input",
      );
    }
    return runRunsCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "gate" && gateIsRemote(flags)) {
    return runRemoteGateCommand(io, positional, flags, repeated, exitMode, argv);
  }
  if (command === "gate" && flags.local === true && (flags.server || flags.token || flags.remote)) {
    throw new CliError(
      "--local can't be combined with --server, --token, or --remote.",
      1,
      "bad_input",
    );
  }

  // === agent <run|list|logs|diff|followup|cancel> ===
  if (command === "agent") {
    const subcommand = positional[0];
    const deprecatedAgentAliases: Record<string, string> = {
      run: "runs start",
      list: "runs list",
      logs: "runs events",
      diff: "runs diff",
      followup: "runs followup",
      cancel: "runs cancel",
      score: "runs score",
    };
    if (subcommand && deprecatedAgentAliases[subcommand]) {
      warnDeprecation(io, flags, {
        deprecated: `deepfactory agent ${subcommand}`,
        replacement: `deepfactory ${deprecatedAgentAliases[subcommand]}`,
        removeIn: "next major",
      });
    }
    const { serverUrl, serverHeaders } = resolveServer(flags);
    const remoteTarget = () => ({
      serverUrl: serverUrl!,
      serverHeaders,
      name: typeof flags.remote === "string" ? flags.remote : new URL(serverUrl!).host,
      isRemote: typeof flags.remote === "string",
    });
    const remoteRequest = (path: string, options: RequestOptions = {}) =>
      requestRemoteServer(remoteTarget(), path, { legacyExitCode: 1, ...options });
    const exitFor = (kind: FailureKind, legacyCode: number) => exitCodeFor(kind, legacyCode, exitMode);

    const parseRepoFlag = (raw: string): RunRepoSpec => {
      const baseBranch = typeof flags.branch === "string" ? flags.branch : undefined;
      const workingBranch =
        typeof flags["working-branch"] === "string" ? flags["working-branch"] : undefined;
      const autoCreatePr = Boolean(flags.pr);
      const prDraft = !flags["pr-ready"];
      const trimmed = raw.trim();
      const ownerRepoMatch = trimmed.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
      if (ownerRepoMatch && !existsSync(trimmed)) {
        return {
          codeForge: "github",
          owner: ownerRepoMatch[1]!,
          name: ownerRepoMatch[2]!,
          ...(baseBranch ? { baseBranch } : {}),
          ...(workingBranch ? { workingBranch } : {}),
          autoCreatePr,
          prDraft,
        };
      }
      return {
        codeForge: "github",
        cloneUrl: trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("file://")
          ? trimmed
          : resolve(trimmed),
        ...(baseBranch ? { baseBranch } : {}),
        ...(workingBranch ? { workingBranch } : {}),
        autoCreatePr,
        prDraft,
      };
    };

    const loadOptionalFactory = (dir: string): CompiledFactory | undefined => {
      if (!existsSync(join(dir, "factory.yaml"))) return undefined;
      const compiled = compileFactory(dir);
      return compiled.ok ? compiled.factory : undefined;
    };

    if (subcommand === "run") {
      const prompt = positional[1];
      if (!prompt) {
        throw new CliError(
          `Usage: ${COMMAND} agent run "<prompt>" [dir] [--repo owner/name|url|path] [--branch main] [--pr] [--harness claude-code|codex|opencode|gemini-cli|pi|mock] [--sandbox local|docker] [--server <url>] [--detach] [--json]`,
          1,
          "bad_input",
        );
      }

      const repoSpec = typeof flags.repo === "string" ? parseRepoFlag(flags.repo) : undefined;
      const payload = {
        prompt,
        ...(typeof flags.title === "string" ? { title: flags.title } : {}),
        ...(typeof flags.worker === "string" ? { worker: flags.worker } : {}),
        ...(typeof flags.harness === "string" ? { harness: flags.harness } : {}),
        ...(typeof flags.model === "string" ? { model: flags.model } : {}),
        ...(typeof flags.runner === "string" ? { runner: flags.runner } : {}),
        ...(repoSpec ? { repo: repoSpec } : {}),
        triggerSource: "cli",
      };

      if (serverUrl) {
        const { key: idempotencyKey } = idempotencyKeyForCreate(flags);
        let response;
        try {
          const syncQuery = flags.detach ? "" : "?sync=true";
          response = await remoteRequest(`/api/v1/runs${syncQuery}`, {
            method: "POST",
            body: payload,
            idempotencyKey,
            timeoutMs: flags.detach ? 30_000 : 10 * 60_000,
            nextCommand: `${COMMAND} agent list`,
          });
        } catch (err) {
          if (err instanceof CliError && (err.kind === "unavailable" || err.kind === "timeout")) {
            const retryCommand = `${COMMAND} agent run ${JSON.stringify(prompt)} --idempotency-key ${idempotencyKey}`;
            throw new CliError(
              ambiguousFailureHint(err.message, {
                checkCommand: `${COMMAND} agent list`,
                retryCommand,
                idempotencyKey,
              }),
              1,
              err.kind,
            );
          }
          throw asCliError(err, 1, "unexpected");
        }
        const data = response.json as { run?: { id: string; status: string; title?: string; gitOutcome?: { prUrl?: string } } };
        if (flags.json) writeJson(io, data);
        else if (data.run) {
          io.stdout(`Run ${data.run.id} [${data.run.status}] — ${data.run.title ?? prompt}\n`);
          if (data.run.gitOutcome?.prUrl) io.stdout(`  PR: ${data.run.gitOutcome.prUrl}\n`);
        }
        return data.run?.status === "failed" ? exitFor("work_failed", 1) : 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      const factory = loadOptionalFactory(factoryDir);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }

      try {
        const engine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          factory,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
          modelPrices: rt.profile.modelPrices,
          forceHarnessType: rt.forceHarnessType,
          onRunEvent: (_runId, event) => {
            if (!flags.json) io.stdout(`${formatNormalizedEvent(event)}\n`);
          },
        });

        const created = await engine.enqueueRun(payload, { deferWake: true });
        if (flags.detach) {
          if (flags.json) {
            io.stdout(JSON.stringify(created, null, 2) + "\n");
          } else {
            io.stdout(`Queued run ${created.run.id} (${created.run.status})\n`);
          }
          return 0;
        }

        const finalRun = await engine.executeRun(created.run.id);
        const messages = await rt.stateStore.listRunMessages(finalRun.id);
        if (flags.json) {
          io.stdout(JSON.stringify({ run: finalRun, messages }, null, 2) + "\n");
        } else {
          io.stdout(`\nRun ${finalRun.id} finished with status=${finalRun.status}\n`);
          if (finalRun.gitOutcome) {
            io.stdout(
              `  Git: branch=${finalRun.gitOutcome.branchName ?? "-"} files=${finalRun.gitOutcome.filesChanged} +${finalRun.gitOutcome.insertions}/-${finalRun.gitOutcome.deletions}${
                finalRun.gitOutcome.prUrl ? ` pr=${finalRun.gitOutcome.prUrl}` : ""
              }\n`,
            );
          }
        }
        return finalRun.status === "failed" ? exitFor("work_failed", 1) : 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "list") {
      const cursorFlags = parseCursorFlags(flags, 25, 200);
      const limit = cursorFlags.limit ?? 25;
      const statusFilter =
        typeof flags.status === "string"
          ? (flags.status.split(",").map((s) => s.trim()).filter(Boolean) as RunStatus[])
          : undefined;

      if (serverUrl) {
        const qs = new URLSearchParams({ standalone: "true", limit: String(limit) });
        if (statusFilter?.length) qs.set("status", statusFilter.join(","));
        if (cursorFlags.cursor) qs.set("cursor", cursorFlags.cursor);
        const response = await remoteRequest(`/api/v1/runs?${qs.toString()}`);
        const data = response.json as {
          runs?: Array<{ id: string; status: string; harnessType: string; title?: string; createdAt?: string }>;
          nextCursor?: string;
        };
        const runs = data.runs ?? [];
        if (flags.json) writeJson(io, runs);
        else if (!runs.length) io.stdout("No cloud agent runs found.\n");
        else {
          for (const r of runs) {
            io.stdout(`${r.id} [${r.status}] harness=${r.harnessType} — ${r.title ?? ""}\n`);
          }
        }
        emitMoreResultsNotice(io, flags, data.nextCursor, `${COMMAND} agent list`);
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[1]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const decodedCursor = cursorFlags.cursor ? decodePageCursor(cursorFlags.cursor) : undefined;
        if (cursorFlags.cursor && !decodedCursor) {
          throw new CliError("--cursor isn't a valid pagination cursor.", 1, "bad_input");
        }
        const rows = await rt.stateStore.listRuns({
          standaloneOnly: true,
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(decodedCursor ? { cursor: decodedCursor } : {}),
          limit: limit + 1,
        });
        const runs = rows.slice(0, limit);
        const last = runs.at(-1);
        const nextCursor = rows.length > limit && last
          ? encodePageCursor({ id: last.id, updatedAt: last.updatedAt ?? last.startedAt })
          : undefined;
        if (flags.json) writeJson(io, runs);
        else if (runs.length === 0) io.stdout("No cloud agent runs found.\n");
        else {
          for (const r of runs) {
            io.stdout(`${r.id} [${r.status}] harness=${r.harnessType} — ${r.title ?? ""}\n`);
          }
        }
        emitMoreResultsNotice(io, flags, nextCursor, `${COMMAND} agent list`);
        return 0;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "logs") {
      const runId = positional[1];
      if (!runId) {
        throw new CliError(`Usage: ${COMMAND} agent logs <run-id> [dir] [--server <url>] [--json]`, 1, "bad_input");
      }
      if (serverUrl) {
        const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/events`, {
          nextCommand: `${COMMAND} agent list`,
        });
        const data = response.json as { events?: Array<{ seq: number; event: NormalizedEvent }> };
        if (flags.json) writeJson(io, data.events ?? []);
        else for (const ev of data.events ?? []) io.stdout(`${formatNormalizedEvent(ev.event)}\n`);
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const run = await rt.stateStore.getRun(runId);
        if (!run) {
          throw new CliError(`Run '${runId}' not found.`, 1, "not_found", {
            nextCommand: `${COMMAND} agent list`,
          });
        }
        const events = await rt.stateStore.listEvents({ runId });
        if (flags.json) {
          io.stdout(JSON.stringify(events, null, 2) + "\n");
        } else {
          for (const ev of events) {
            io.stdout(`${formatNormalizedEvent(ev.event)}\n`);
          }
        }
        return 0;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "diff") {
      const runId = positional[1];
      if (!runId) {
        throw new CliError(`Usage: ${COMMAND} agent diff <run-id> [dir] [--server <url>] [--json]`, 1, "bad_input");
      }
      if (serverUrl) {
        const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/diff`, {
          nextCommand: `${COMMAND} agent list`,
        });
        const data = response.json as { unifiedDiff?: string; untrackedFiles?: string[] };
        if (flags.json) writeJson(io, data);
        else {
          io.stdout(data.unifiedDiff || "(no tracked diff)\n");
          if (data.untrackedFiles?.length) {
            io.stdout(`\nUntracked files:\n${data.untrackedFiles.map((f) => `  + ${f}`).join("\n")}\n`);
          }
        }
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const engine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
        });
        const diff = await engine.getRunDiff(runId);
        if (!diff) {
          throw new CliError(`No workspace diff snapshot available for run '${runId}'.`, 1, "not_found");
        }
        if (flags.json) {
          io.stdout(JSON.stringify(diff, null, 2) + "\n");
        } else {
          io.stdout(diff.unifiedDiff || "(no tracked diff)\n");
          if (diff.untrackedFiles.length > 0) {
            io.stdout(`\nUntracked files:\n${diff.untrackedFiles.map((f) => `  + ${f}`).join("\n")}\n`);
          }
        }
        return 0;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "followup") {
      const runId = positional[1];
      const content = positional[2];
      if (!runId || !content) {
        throw new CliError(`Usage: ${COMMAND} agent followup <run-id> "<message>" [dir] [--server <url>] [--detach] [--json]`, 1, "bad_input");
      }

      if (serverUrl) {
        const { key: idempotencyKey } = idempotencyKeyForCreate(flags);
        let response;
        try {
          const syncQuery = flags.detach ? "" : "?sync=true";
          response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/followups${syncQuery}`, {
            method: "POST",
            body: { content, author: typeof flags.by === "string" ? flags.by : undefined },
            idempotencyKey,
            timeoutMs: flags.detach ? 30_000 : 10 * 60_000,
            nextCommand: `${COMMAND} agent logs ${runId}`,
          });
        } catch (err) {
          if (err instanceof CliError && (err.kind === "unavailable" || err.kind === "timeout")) {
            throw new CliError(
              ambiguousFailureHint(err.message, {
                checkCommand: `${COMMAND} agent logs ${runId}`,
                retryCommand: `${COMMAND} agent followup ${runId} ${JSON.stringify(content)}`,
                idempotencyKey,
              }),
              1,
              err.kind,
            );
          }
          throw asCliError(err, 1, "unexpected");
        }
        const data = response.json as { run?: { id: string; status: string } };
        if (flags.json) writeJson(io, data);
        else io.stdout(`Follow-up submitted to ${runId} (status=${data.run?.status ?? "queued"})\n`);
        return data.run?.status === "failed" ? exitFor("work_failed", 1) : 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[3]);
      const factory = loadOptionalFactory(factoryDir);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const engine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          factory,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
          modelPrices: rt.profile.modelPrices,
          forceHarnessType: rt.forceHarnessType,
          onRunEvent: (_runId, event) => {
            if (!flags.json) io.stdout(`${formatNormalizedEvent(event)}\n`);
          },
        });
        const res = await engine.submitFollowUp(
          runId,
          { content, author: typeof flags.by === "string" ? flags.by : undefined },
          { deferWake: !flags.detach },
        );
        if (flags.detach) {
          if (flags.json) io.stdout(JSON.stringify(res, null, 2) + "\n");
          else io.stdout(`Follow-up queued for ${runId} (message=${res.message.id})\n`);
          return 0;
        }
        const finalRun = await engine.executeRun(runId);
        if (flags.json) {
          io.stdout(JSON.stringify({ run: finalRun, message: res.message }, null, 2) + "\n");
        } else {
          io.stdout(`\nRun ${finalRun.id} finished follow-up with status=${finalRun.status}\n`);
        }
        return finalRun.status === "failed" ? exitFor("work_failed", 1) : 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "cancel") {
      const runId = positional[1];
      if (!runId) {
        throw new CliError(`Usage: ${COMMAND} agent cancel <run-id> [dir] [--server <url>] [--json]`, 1, "bad_input");
      }
      if (serverUrl) {
        const idempotencyKey = providedIdempotencyKey(flags);
        const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
          method: "POST",
          nextCommand: `${COMMAND} agent list`,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const data = response.json as { run?: { id: string; status: string } };
        if (flags.json) writeJson(io, data);
        else io.stdout(`Run ${runId} cancellation recorded (status=${data.run?.status ?? "cancelled"})\n`);
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const engine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
        });
        const run = await engine.cancelRun(runId);
        if (flags.json) writeJson(io, { run });
        else io.stdout(`Run ${run.id} status=${run.status}\n`);
        return 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "score") {
      const runId = positional[1];
      if (!runId) {
        throw new CliError(`Usage: ${COMMAND} agent score <run-id> [dir] [--scorer <slug>] [--server <url>] [--json]`, 1, "bad_input");
      }
      const scorerSlug = typeof flags.scorer === "string" ? flags.scorer : undefined;
      if (serverUrl) {
        const idempotencyKey = providedIdempotencyKey(flags);
        const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/score`, {
          method: "POST",
          body: scorerSlug ? { scorerSlug } : {},
          nextCommand: `${COMMAND} agent list`,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const data = response.json as { scores?: ScoreLine[]; missingScores?: MissingScoreRecord[] };
        if (flags.json) writeJson(io, data);
        else io.stdout(formatRunScores(data.scores, data.missingScores));
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        throw new CliError(`Cannot score run without a valid factory at ${factoryDir}.`, 1, "bad_input");
      }
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const { scores, missingScores } = await rt.scorerEngine.scoreRun(compiled.factory, runId, {
          ...(scorerSlug ? { scorerSlug } : {}),
        });
        if (flags.json) writeJson(io, { scores, missingScores });
        else if (scores.length + missingScores.length === 0) io.stdout("No scorers configured in factory.\n");
        else io.stdout(formatRunScores(scores, missingScores));
        return 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "spawn") {
      const parentRunId = positional[1];
      const prompt = positional[2];
      if (!parentRunId || !prompt) {
        throw new CliError(
          `Usage: ${COMMAND} agent spawn <parent-run-id> "<prompt>" [dir] [--worker <name>] [--harness <h>] [--detach] [--server <url>] [--json]`,
          1,
          "bad_input",
        );
      }
      const payload = {
        prompt,
        ...(typeof flags.title === "string" ? { title: flags.title } : {}),
        ...(typeof flags.worker === "string" ? { worker: flags.worker } : {}),
        ...(typeof flags.harness === "string" ? { harness: flags.harness } : {}),
        ...(typeof flags.model === "string" ? { model: flags.model } : {}),
      };
      if (serverUrl) {
        const { key: idempotencyKey } = idempotencyKeyForCreate(flags);
        let response;
        try {
          const syncQuery = flags.detach ? "" : "?sync=true";
          response = await remoteRequest(
            `/api/v1/runs/${encodeURIComponent(parentRunId)}/children${syncQuery}`,
            {
              method: "POST",
              body: payload,
              idempotencyKey,
              timeoutMs: flags.detach ? 30_000 : 10 * 60_000,
              nextCommand: `${COMMAND} agent logs ${parentRunId}`,
            },
          );
        } catch (err) {
          if (err instanceof CliError && (err.kind === "unavailable" || err.kind === "timeout")) {
            throw new CliError(
              ambiguousFailureHint(err.message, {
                checkCommand: `${COMMAND} agent logs ${parentRunId}`,
                retryCommand: `${COMMAND} agent spawn ${parentRunId} ${JSON.stringify(prompt)}`,
                idempotencyKey,
              }),
              1,
              err.kind,
            );
          }
          throw asCliError(err, 1, "unexpected");
        }
        const data = response.json as { run?: { id: string; status: string } };
        if (flags.json) writeJson(io, data);
        else io.stdout(`Spawned child run ${data.run?.id} [${data.run?.status}] from ${parentRunId}\n`);
        return data.run?.status === "failed" ? exitFor("work_failed", 1) : 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[3]);
      const factory = loadOptionalFactory(factoryDir);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const engine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          factory,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
          modelPrices: rt.profile.modelPrices,
          forceHarnessType: rt.forceHarnessType,
        });
        const spawned = await engine.spawnChildRun(parentRunId, payload, { deferWake: !flags.detach });
        if (flags.detach) {
          if (flags.json) io.stdout(JSON.stringify(spawned, null, 2) + "\n");
          else io.stdout(`Spawned child run ${spawned.run.id} [queued] from ${parentRunId}\n`);
          return 0;
        }
        const finalRun = await engine.executeRun(spawned.run.id);
        if (flags.json) io.stdout(JSON.stringify({ run: finalRun, mailbox: spawned.mailbox }, null, 2) + "\n");
        else io.stdout(`Child run ${finalRun.id} finished with status=${finalRun.status}\n`);
        return finalRun.status === "failed" ? exitFor("work_failed", 1) : 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "mailbox") {
      const runId = positional[1];
      if (!runId) {
        throw new CliError(`Usage: ${COMMAND} agent mailbox <run-id> [dir] [--to <target-run-id> "<message>"] [--server <url>] [--json]`, 1, "bad_input");
      }
      const toRunId = typeof flags.to === "string" ? flags.to : undefined;
      const bodyText = toRunId ? positional[2] : undefined;

      if (serverUrl) {
        if (toRunId) {
          if (!bodyText) {
            throw new CliError("Provide a message body when using --to <target-run-id>.", 1, "bad_input");
          }
          const idempotencyKey = providedIdempotencyKey(flags);
          const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/mailbox`, {
            method: "POST",
            body: { toRunId, body: bodyText, kind: "message" },
            nextCommand: `${COMMAND} agent list`,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          const data = response.json as { message?: { id: string } };
          if (flags.json) writeJson(io, data);
          else io.stdout(`Sent mailbox message ${data.message?.id ?? ""}: ${runId} -> ${toRunId}\n`);
          return 0;
        }
        const response = await remoteRequest(`/api/v1/runs/${encodeURIComponent(runId)}/mailbox`, {
          nextCommand: `${COMMAND} agent list`,
        });
        const data = response.json as {
          messages?: Array<{ kind: string; fromRunId: string; toRunId: string; body: string }>;
        };
        if (flags.json) writeJson(io, data);
        else if (!data.messages?.length) io.stdout("No mailbox messages.\n");
        else for (const m of data.messages) io.stdout(`[${m.kind}] ${m.fromRunId} -> ${m.toRunId}: ${m.body}\n`);
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[toRunId ? 3 : 2]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        if (toRunId) {
          if (!bodyText) {
            throw new CliError("Provide a message body when using --to <target-run-id>.", 1, "bad_input");
          }
          const msg = await rt.stateStore.postMailboxMessage({
            fromRunId: runId,
            toRunId,
            kind: "message",
            body: bodyText,
            createdAt: new Date().toISOString(),
          });
          if (flags.json) io.stdout(JSON.stringify({ message: msg }, null, 2) + "\n");
          else io.stdout(`Sent mailbox message ${msg.id}: ${runId} -> ${toRunId}\n`);
          return 0;
        }
        const messages = await rt.stateStore.listMailboxMessages(runId);
        if (flags.json) io.stdout(JSON.stringify({ messages }, null, 2) + "\n");
        else if (messages.length === 0) io.stdout("No mailbox messages.\n");
        else {
          for (const m of messages) {
            io.stdout(`[${m.kind}] ${m.fromRunId} -> ${m.toRunId}: ${m.body}\n`);
          }
        }
        return 0;
      } finally {
        await rt.close();
      }
    }

    throw new CliError(
      `Usage: ${COMMAND} agent <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...`,
      1,
      "bad_input",
    );
  }

  // === benchmark <list|run> ===
  if (command === "benchmark") {
    const subcommand = positional[0];
    if (subcommand === "list") {
      const factoryDir = resolveCliFactoryDir(flags, positional[1]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        throw new CliError(`Cannot list benchmarks for invalid factory at ${factoryDir}.`, 1, "bad_input");
      }
      const suites = Object.values(compiled.factory.benchmarks);
      if (flags.json) {
        io.stdout(JSON.stringify({ suites }, null, 2) + "\n");
      } else if (suites.length === 0) {
        io.stdout("No benchmark suites defined.\n");
      } else {
        for (const s of suites) {
          io.stdout(
            `${s.slug} (${s.name}) — ${s.configurations.length} config(s) x ${s.tasks.length} task(s)\n`,
          );
        }
      }
      return 0;
    }

    if (subcommand === "run") {
      const suiteSlug = positional[1];
      if (!suiteSlug) {
        throw new CliError(`Usage: ${COMMAND} benchmark run <suite-slug> [dir] [--harness mock|...] [--sandbox local|docker] [--json]`, 1, "bad_input");
      }
      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        throw new CliError(`Cannot run benchmarks for invalid factory at ${factoryDir}.`, 1, "bad_input");
      }
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const runEngine = new CloudAgentRunEngine({
limits: rt.profile.limits,
          inlineSubagents: rt.inlineSubagents,
          schemaMaxRetries: rt.workflow.schemaMaxRetries,
          factory: compiled.factory,
          stateStore: rt.stateStore,
          artifactStore: rt.artifactStore,
          sandboxProvider: rt.sandboxProvider,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          repoFactories: rt.repoFactories,
          harnesses: rt.harnesses,
          codeForges: rt.codeForges,
          modelPrices: rt.profile.modelPrices,
          forceHarnessType: rt.forceHarnessType,
        });
        const benchEngine = new BenchmarkEngine({
          stateStore: rt.stateStore,
          runEngine,
          scorerEngine: rt.scorerEngine,
          forceHarnessType: rt.forceHarnessType,
        });
        const result = await benchEngine.runSuite(compiled.factory, suiteSlug);
        if (flags.json) {
          io.stdout(JSON.stringify(result, null, 2) + "\n");
        } else {
          io.stdout(
            `Benchmark ${result.benchmarkRun.id} (${result.benchmarkRun.suiteName}) [${result.benchmarkRun.status}]\n`,
          );
          for (const s of result.summaryByConfig) {
            const rate = s.passRate === null ? "no scores" : `${Math.round(s.passRate * 100)}%`;
            const average = s.avgScore === null ? "" : `, avgScore=${s.avgScore.toFixed(2)}`;
            const unscored = s.unscored > 0 ? `, ${s.unscored} without a score` : "";
            io.stdout(
              `  - ${s.configName}: ${s.passed}/${s.total - s.unscored} passed (${rate}${average}, avgMs=${s.avgDurationMs}ms${unscored})\n`,
            );
            for (const trial of result.trials) {
              if (trial.configName !== s.configName || trial.score !== null) continue;
              io.stdout(`      [NO SCORE] ${trial.taskSlug}: ${trial.rationale}\n`);
            }
          }
        }
        return 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    throw new CliError(`Usage: ${COMMAND} benchmark <list|run> ...`, 1, "bad_input");
  }

  // === run (Blueprint durable mode by default; single-worker mode when --worker is specified) ===
  if (command === "run") {
    const prompt = positional[0];
    if (!prompt) {
      throw new CliError(`Missing required <prompt> argument. Example: ${COMMAND} run "Fix bug" examples/sample-factory`, 1, "bad_input");
    }

    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      throw new CliError(
        [`Cannot run invalid factory at ${factoryDir}:`, ...compiled.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    const { factory } = compiled;
    const sandboxKind = typeof flags.sandbox === "string" ? flags.sandbox : "docker";
    const secretsFile = resolveSecretsPath(factoryDir, flags);

    // Explicit --worker runs direct single-worker sandbox execution
    if (typeof flags.worker === "string") {
      const worker = factory.workers[flags.worker];
      if (!worker) {
        throw new CliError(
          `Unknown worker '${flags.worker}'. Available: ${Object.keys(factory.workers).join(", ")}`,
          1,
          "bad_input",
        );
      }

      const harnessType =
        typeof flags.harness === "string"
          ? flags.harness
          : worker.execution.kind === "harness"
            ? worker.execution.harness.type
            : "claude-code";

      let harness: HarnessAdapter;
      let sandbox: SandboxProvider;
      try {
        harness = createHarnessAdapter(harnessType);
        sandbox = createSandboxProvider(sandboxKind);
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }

      const runnerSpec: ResolvedRunner =
        (worker.runner ? factory.runners[worker.runner] : undefined) ?? {
          name: "default",
          os: "linux",
          linux: { dockerImage: DEFAULT_SANDBOX_IMAGE },
          capabilities: { computerUse: false },
          setupCommands: [],
          runnerHash: computeRunnerHash({
            os: "linux",
            dockerImage: DEFAULT_SANDBOX_IMAGE,
            setupCommands: [],
          }),
        };

      const secretNames = new Set<string>(worker.secrets);
      if (
        worker.execution.kind === "harness" &&
        worker.execution.harness.auth?.source === "secret" &&
        worker.execution.harness.auth.secretName
      ) {
        secretNames.add(worker.execution.harness.auth.secretName);
      }

      let resolvedSecrets: Record<string, string> = {};
      if (secretNames.size > 0 && harness.type !== "mock") {
        try {
          const secretProvider = new EnvSecretProvider({ dotenvPath: secretsFile });
          resolvedSecrets = await secretProvider.resolve([...secretNames], {
            factoryName: factory.name,
            workerName: worker.name,
            purpose: "worker",
          });
        } catch (err) {
          throw asCliError(err, 1, "unexpected");
        }
      }

      const blueprintRunId = `task-${Date.now()}`;
      const runId = `run-${Date.now()}`;
      const printEvent = (event: NormalizedEvent) =>
        io.stdout(flags.json ? `${JSON.stringify(event)}\n` : `${formatNormalizedEvent(event)}\n`);

      const target = await sandbox.resolveRunner(runnerSpec);
      const models = harness.findModelRoutes
        ? new ModelGateway().open(async ({ usage }) => printEvent({ kind: "usage", usage }))
        : undefined;
      const handle = await sandbox.allocate({
        blueprintRunId,
        runId,
        target,
        // The agent gets the secrets with its command. Anything in the sandbox could read them here.
        env: {},
        networkPolicy: worker.networkPolicy,
        isServerFactory: true,
        serverUrls: models ? [models.url] : [],
      });

      try {
        const { model, reasoningLevel } = resolveWorkerModel(worker, harness.type);
        const authEnv = { ...resolveEnvironmentAuth(harness, worker), ...resolvedSecrets };
        const access: ModelAccess = models
          ? await new ModelConnector().connect({
              session: models,
              sessionUrl: handle.serverUrls?.at(-1) ?? (handle.rootDir ? models.url : undefined),
              harness,
              sandbox,
              handle,
              targetRef: target.targetRef,
              authEnv,
              model,
            })
          : { authEnv };
        for (const warning of [...(handle.warnings ?? []), ...(access.warning ? [access.warning] : [])]) {
          printEvent({ kind: "error", ...warning, fatal: false });
        }
        const staged = await stageHarnessFiles({
          sandbox,
          handle,
          harness,
          validate: (files, activeHarness) =>
            assertStagedOutsideWorkspace(Object.keys(files), handle.workspaceDir, activeHarness.type),
          build: (activeHarness) =>
            activeHarness.buildStagedFiles({
              systemPrompt: worker.prompt,
              skills: worker.skills,
              mcpServers: worker.mcpServers,
              modelEndpoints: access.endpoints,
              ...(handle.rootDir ? { rootDir: handle.rootDir } : {}),
            }),
        });
        harness = staged.harness;

        const cmdSpec = harness.buildCommand({
          prompt,
          model,
          reasoningLevel,
          authEnv: access.authEnv,
          modelEndpoints: access.endpoints,
          containerIsolation: sandbox.capabilities.containerIsolation === true,
          ...(handle.rootDir ? { rootDir: handle.rootDir } : {}),
        });

        let lineBuf = "";
        let exitCode = 0;
        let agentFailed = false;
        const printLine = (line: string) => {
          const event = harness.parseOutputLine(line);
          // An agent whose models the server calls could say anything about its usage.
          if (!event || (event.kind === "usage" && access.endpoints)) return;
          if (event.kind === "run_completed") {
            agentFailed = event.status === "failed";
            if (access.endpoints) delete event.usage;
          }
          printEvent(event);
        };

        for await (const chunk of sandbox.execStream(handle, {
          cmd: cmdSpec.cmd,
          env: cmdSpec.env,
        })) {
          if (chunk.stream === "stdout") {
            lineBuf += chunk.data;
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const line of lines) printLine(line);
          } else if (chunk.stream === "stderr" && chunk.data.trim()) {
            io.stderr(chunk.data);
          } else if (chunk.stream === "exit") {
            exitCode = chunk.code;
          }
        }

        if (lineBuf.trim()) printLine(lineBuf);

        return exitCode || agentFailed ? exitFor("work_failed", 1) : 0;
      } finally {
        await sandbox.release(handle);
        await models?.close();
      }
    }

    // Durable Blueprint / Orchestrator run
    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir,
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "docker",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    }

    const streamedEvents: NormalizedEvent[] = [];

    try {
      const orchestrator = createOrchestrator(rt, (event) => {
        streamedEvents.push(event);
        if (!flags.json) {
          io.stdout(`${formatNormalizedEvent(event)}\n`);
        }
      });

      const task = await orchestrator.startTask(factory, {
        prompt,
        triggerSource: "cli",
        startStage: typeof flags["start-stage"] === "string" ? flags["start-stage"] : undefined,
        budget: parseBudgetFlags(flags),
      });

      const outcome = await orchestrator.runUntilBlocked(task.id);

      if (flags.json) {
        io.stdout(
          JSON.stringify(
            {
              task: outcome.task,
              openGate: outcome.openGate ?? null,
              openGates: outcome.openGates,
              scores: outcome.scores,
              missingScores: outcome.missingScores,
              events: streamedEvents,
            },
            null,
            2,
          ) + "\n",
        );
      } else {
        io.stdout(formatOutcome(outcome));
      }

      return outcome.task.status === "failed" ? exitFor("work_failed", 1) : 0;
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    } finally {
      await rt.close();
    }
  }

  // === task cancel | task retry (legacy Blueprint shim) ===
  if (command === "task") {
    const [subcommand, blueprintRunId] = positional;
    if ((subcommand !== "cancel" && subcommand !== "retry") || !blueprintRunId) {
      throw new CliError(
        `Usage: ${COMMAND} task <cancel|retry> <task-id> [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--no-resume] [--server <url>] [--token <key>] [--dir <dir>] [--json]`,
        1,
        "bad_input",
      );
    }
    warnDeprecation(io, flags, {
      deprecated: `deepfactory task ${subcommand}`,
      replacement: `deepfactory runs ${subcommand}`,
      removeIn: "next major",
    });

    const { serverUrl, serverHeaders } = resolveServer(flags);
    let rt: Runtime | undefined;
    try {
      const budget = parseBudgetFlags(flags);
      if (serverUrl) {
        const idempotencyKey = typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"].trim() : undefined;
        const response = await requestRemoteServer(
          {
            serverUrl,
            serverHeaders,
            name: typeof flags.remote === "string" ? flags.remote : new URL(serverUrl).host,
            isRemote: typeof flags.remote === "string",
          },
          `/api/tasks/${encodeURIComponent(blueprintRunId)}/${subcommand}`,
          {
            method: "POST",
            body: subcommand === "retry" && budget ? { budget } : {},
            legacyExitCode: 1,
            nextCommand: `${COMMAND} runs`,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        );
        const data = response.json as { task?: BlueprintRunRecord };
        if (!data.task) throw new CliError(`The server didn't return the task after ${subcommand}.`, 1, "unavailable");
        if (flags.json) writeJson(io, data);
        else io.stdout(`Task ${blueprintRunId} status=${data.task.status}\n`);
        return 0;
      }

      rt = await bootstrapRuntime({
        factoryDir: resolveCliFactoryDir(flags, positional[2]),
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: subcommand === "retry" ? "docker" : "local",
        overrides: buildRuntimeOverrides(flags),
      });
      const orchestrator = createOrchestrator(rt, (event) => {
        if (!flags.json) io.stdout(`${formatNormalizedEvent(event)}\n`);
      });
      const task =
        subcommand === "cancel"
          ? await orchestrator.stopBlueprintRun(blueprintRunId)
          : await orchestrator.retryBlueprintRun(blueprintRunId, { budget });
      const outcome: RunTaskOutcome =
        subcommand === "cancel" || flags["no-resume"]
          ? { task, openGates: [], scores: [], missingScores: [] }
          : await orchestrator.runUntilBlocked(blueprintRunId);
      if (flags.json) writeJson(io, outcome);
      else io.stdout(formatOutcome(outcome));
      return outcome.task.status === "failed" ? exitFor("work_failed", 1) : 0;
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    } finally {
      await rt?.close();
    }
  }

  // === gate list | gate respond ===
  if (command === "gate") {
    const subcommand = positional[0];
    const factoryDir = resolveCliFactoryDir(flags, positional[1]);

    if (subcommand === "list") {
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "local",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }
      try {
        const gates = await rt.stateStore.listOpenGates();
        if (flags.json) {
          io.stdout(JSON.stringify(gates, null, 2) + "\n");
        } else if (gates.length === 0) {
          io.stdout("No open gates.\n");
        } else {
          for (const g of gates) {
            io.stdout(
              `${g.id} | task=${g.blueprintRunId} | stage=${g.stageName} | gate=${g.gateName} | ${g.prompt}\n`,
            );
          }
        }
        return 0;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "respond") {
      const gateId = positional[1];
      const answer = typeof flags.answer === "string" ? flags.answer : undefined;
      if (!gateId || !answer) {
        throw new CliError(
          `Usage: ${COMMAND} gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--dir <dir>]`,
          1,
          "bad_input",
        );
      }

      const dirArg = resolveCliFactoryDir(flags, positional[2]);
      let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
      try {
        rt = await bootstrapRuntime({
          factoryDir: dirArg,
          runtimePath: resolveRuntimeFlag(flags),
          defaultSandbox: "docker",
          overrides: buildRuntimeOverrides(flags),
        });
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      }

      try {
        const orchestrator = createOrchestrator(rt, (event) => {
          if (!flags.json) {
            io.stdout(`${formatNormalizedEvent(event)}\n`);
          }
        });

        const answeredGate = await orchestrator.respondToGate(gateId, {
          answer,
          note: typeof flags.note === "string" ? flags.note : undefined,
          answeredBy: typeof flags.by === "string" ? flags.by : process.env.USER ?? "cli-user",
        });

        const outcome = flags["no-resume"]
          ? { task: (await rt.stateStore.getBlueprintRun(answeredGate.blueprintRunId))!, openGates: [], scores: [], missingScores: [] }
          : await orchestrator.runUntilBlocked(answeredGate.blueprintRunId);

        if (flags.json) {
          io.stdout(
            JSON.stringify(
              {
                gate: answeredGate,
                task: outcome.task,
                openGate: outcome.openGate ?? null,
                openGates: outcome.openGates,
                scores: outcome.scores,
                missingScores: outcome.missingScores,
              },
              null,
              2,
            ) + "\n",
          );
        } else {
          io.stdout(formatOutcome(outcome));
        }
        return outcome.task.status === "failed" ? exitFor("work_failed", 1) : 0;
      } catch (err) {
        throw asCliError(err, 1, "unexpected");
      } finally {
        await rt.close();
      }
    }

    throw new CliError(`Usage: ${COMMAND} gate <list|respond> ...`, 1, "bad_input");
  }

  // === runs ===

  if (command === "runs") {
    const remoteFlag = ["server", "token", "remote"].find((flag) => flags[flag]);
    if (remoteFlag) {
      throw new CliError(
        `'${COMMAND} runs' in legacy local mode only works on this machine, so it can't use --${remoteFlag}. Use '${COMMAND} runs list' for remote factory runs.`,
        1,
        "bad_input",
      );
    }
    warnDeprecation(io, flags, {
      deprecated: flags.local === true ? "deepfactory runs --local" : "deepfactory runs (local mode)",
      replacement: "deepfactory runs list",
      removeIn: "next major",
    });
    if (process.env[`${ENV_PREFIX}SERVER_URL`]?.trim()) {
      io.stderr(`Note: 'runs' uses what's on this machine, not ${ENV_PREFIX}SERVER_URL.\n`);
    }
    const factoryDir = resolveCliFactoryDir(flags, positional[0]);
    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir,
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "local",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    }
    try {
      if (typeof flags.task === "string") {
        const task = await rt.stateStore.getBlueprintRun(flags.task);
        if (!task) {
          throw new CliError(`Task '${flags.task}' not found.`, 1, "not_found", {
            nextCommand: `${COMMAND} runs`,
          });
        }
        const runs = await rt.stateStore.listRunsForBlueprintRun(task.id);
        if (flags.json) {
          io.stdout(JSON.stringify({ task, runs }, null, 2) + "\n");
        } else {
          io.stdout(`Task ${task.id} [${task.status}]: ${task.prompt}\n`);
          for (const r of runs) {
            io.stdout(
              `  - ${r.id} | stage=${r.stageName ?? "foreman"} | worker=${r.workerName} | harness=${r.harnessType} | status=${r.status}\n`,
            );
          }
        }
        return 0;
      }

      const tasks = await rt.stateStore.listBlueprintRuns(25);
      const summary = await Promise.all(
        tasks.map(async (t) => ({ task: t, runs: await rt.stateStore.listRunsForBlueprintRun(t.id) })),
      );
      if (flags.json) {
        io.stdout(JSON.stringify(summary, null, 2) + "\n");
      } else if (summary.length === 0) {
        io.stdout("No persisted tasks found.\n");
      } else {
        for (const { task, runs } of summary) {
          io.stdout(
            `${task.id} [${task.status}] (${runs.length} runs) — ${task.prompt.slice(0, 80)}\n`,
          );
        }
      }
      return 0;
    } finally {
      await rt.close();
    }
  }

  // === runners build ===
  if (command === "runners") {
    const sub = positional[0];
    if (sub !== "build") {
      throw new CliError(`Usage: ${COMMAND} runners build [dir] [--registry <acr.azurecr.io>] [--push] [--dry-run] [--json]`, 1, "bad_input");
    }

    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      throw new CliError(
        [`Cannot build runners for invalid factory at ${factoryDir}:`, ...compiled.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    const registry =
      typeof flags.registry === "string" ? flags.registry.replace(/\/+$/, "") : undefined;
    const shouldPush = Boolean(flags.push);
    const dryRun = Boolean(flags["dry-run"]);

    const plans = Object.values(compiled.factory.runners).map((runner) => {
      if (runner.os !== "linux" || !runner.linux?.dockerImage) {
        return {
          name: runner.name,
          os: runner.os,
          runnerHash: runner.runnerHash,
          skipped: true,
          reason: `Non-Linux runner (${runner.os}) cannot be built with Linux Docker builder`,
        };
      }

      const tag = registry
        ? `${registry}/deepfactory-runner-${runner.name}:${runner.runnerHash}`
        : `deepfactory-runner-${runner.name}:${runner.runnerHash}`;
      const dockerfile = [
        `FROM ${runner.linux.dockerImage}`,
        "WORKDIR /workspace",
        ...runner.setupCommands.map((cmd) => `RUN ${cmd}`),
      ].join("\n");

      return {
        name: runner.name,
        os: runner.os,
        runnerHash: runner.runnerHash,
        baseImage: runner.linux.dockerImage,
        tag,
        push: shouldPush,
        dockerfile,
        skipped: false,
      };
    });

    if (!dryRun) {
      for (const plan of plans) {
        if (plan.skipped || !plan.tag || !plan.dockerfile) continue;
        let dockerfile = plan.dockerfile;
        const imageNames = sandboxImageNames(plan.baseImage);
        if (imageNames.includes(DEFAULT_SANDBOX_IMAGE)) {
          const built = imageNames.find(
            (name) => Bun.spawnSync(["docker", "image", "inspect", name]).exitCode === 0,
          );
          if (!built) {
            throw new CliError(MISSING_DEFAULT_IMAGE, 1, "bad_input");
          }
          dockerfile = dockerfile.replace(`FROM ${plan.baseImage}`, `FROM ${built}`);
        }
        const buildProc = Bun.spawnSync(["docker", "build", "-t", plan.tag, "-"], {
          stdin: new TextEncoder().encode(dockerfile),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (buildProc.exitCode !== 0) {
          throw new CliError(
            `docker build failed for runner '${plan.name}': ${new TextDecoder().decode(buildProc.stderr)}`,
            1,
            "unexpected",
          );
        }
        if (shouldPush) {
          const pushProc = Bun.spawnSync(["docker", "push", plan.tag], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (pushProc.exitCode !== 0) {
            throw new CliError(
              `docker push failed for '${plan.tag}': ${new TextDecoder().decode(pushProc.stderr)}`,
              1,
              "unexpected",
            );
          }
        }
      }
    }

    if (flags.json) {
      io.stdout(JSON.stringify({ dryRun, plans }, null, 2) + "\n");
    } else {
      for (const p of plans) {
        if (p.skipped) {
          io.stdout(`[SKIP] ${p.name}: ${p.reason}\n`);
        } else {
          io.stdout(
            `[${dryRun ? "PLAN" : "BUILT"}] ${p.name} -> ${p.tag}${shouldPush ? " (push)" : ""}\n`,
          );
        }
      }
    }
    return 0;
  }

  // === trigger <automation> ===
  if (command === "trigger") {
    const automationName = positional[0];
    if (!automationName) {
      throw new CliError(`Usage: ${COMMAND} trigger <automation-name> [dir] [--payload <json>]`, 1, "bad_input");
    }
    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      throw new CliError(
        [`Cannot trigger invalid factory at ${factoryDir}:`, ...compiled.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    let payload: Record<string, unknown> = {};
    if (typeof flags.payload === "string") {
      try {
        payload = JSON.parse(flags.payload) as Record<string, unknown>;
      } catch {
        throw new CliError("Invalid JSON passed to --payload.", 1, "bad_input");
      }
    }

    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir,
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "local",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    }

    try {
      const orchestrator = createOrchestrator(rt, (event) => {
        if (!flags.json) io.stdout(`${formatNormalizedEvent(event)}\n`);
      });
      const dispatcher = new AutomationDispatcher({
        getFactory: () => compiled.factory,
        orchestrator,
        runSync: true,
      });
      const result = await dispatcher.triggerByName(automationName, payload);
      if (flags.json) {
        io.stdout(JSON.stringify(result, null, 2) + "\n");
      } else if (result.run) {
        io.stdout(
          `Triggered automation '${automationName}' -> run ${result.run.id} (${result.run.status})\n`,
        );
      } else if (result.task) {
        io.stdout(
          `Triggered automation '${automationName}' -> task ${result.task.id} (${result.task.status})\n`,
        );
      }
      const status = result.run?.status ?? result.task?.status;
      return status === "failed" ? exitFor("work_failed", 1) : 0;
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    } finally {
      await rt.close();
    }
  }

  // === serve ===
  if (command === "serve") {
    const factoryDir = resolveCliFactoryDir(flags, positional[0]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      throw new CliError(
        [`Cannot serve invalid factory at ${factoryDir}:`, ...compiled.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    const isWebAppInFile = Bun.isStandaloneExecutable && typeof flags["web-dir"] !== "string";
    const staticDir = typeof flags["web-dir"] === "string" ? resolve(flags["web-dir"]) : findWebApp();

    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir,
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "local",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    }

    const eventBus = new ControlPlaneEventBus();
    const runEngine = new CloudAgentRunEngine({
limits: rt.profile.limits,
      inlineSubagents: rt.inlineSubagents,
      schemaMaxRetries: rt.workflow.schemaMaxRetries,
      factory: compiled.factory,
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      sandboxProvider: rt.sandboxProvider,
      secretProvider: rt.secretProvider,
      providerCredentials: rt.providerCredentials,
      repoFactories: rt.repoFactories,
      harnesses: rt.harnesses,
      codeForges: rt.codeForges,
      forceHarnessType: rt.forceHarnessType,
      concurrency: rt.workerConfig.concurrency,
      leaseTtlMs: rt.workerConfig.leaseTtlMs,
      coordinatorDebounceMs: rt.profile.coordinator?.debounceMs,
      workspaceStoreQuotas: rt.profile.coordinator?.store,
      budgets: rt.profile.budgets,
      modelPrices: rt.profile.modelPrices,
      publicUrl: rt.profile.server?.publicUrl ?? process.env.DEEPFACTORY_PUBLIC_URL,
      onRunEvent: (runId, event, meta) => {
        eventBus.publish({
          type: "event",
          ...(meta.blueprintRunId ? { blueprintRunId: meta.blueprintRunId } : {}),
          runId,
          seq: meta.seq,
          payload: meta.blueprintRunId ? { event, runId, stageName: meta.stageName } : event,
        });
      },
      onRunUpdated: (run) => {
        eventBus.publish({
          type: "run_updated",
          runId: run.id,
          ...(run.factoryId ? { factoryId: run.factoryId } : {}),
          payload: run,
        });
      },
      onMessageUpdated: (message) => {
        eventBus.publish({ type: "message_updated", runId: message.runId, payload: message });
      },
    });

    const orchestrator = new BlueprintOrchestrator({
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      sandboxProvider: rt.sandboxProvider,
      secretProvider: rt.secretProvider,
      repoFactories: rt.repoFactories,
      harnesses: rt.harnesses,
      codeForges: rt.codeForges,
      runEngine,
      forceHarnessType: rt.forceHarnessType,
      inlineSubagents: rt.inlineSubagents,
      maxSteps: rt.maxBlueprintSteps,
      blueprintForeman: rt.blueprintForeman,
      maxForemanTurns: rt.maxForemanTurns,
      evaluator: rt.evaluator,
      scorerEngine: rt.scorerEngine,
      notifiers: rt.notifiers,
      leaseTtlMs: rt.workerConfig.leaseTtlMs,
      coordinatorDebounceMs: rt.profile.coordinator?.debounceMs,
      onEvent: (blueprintRunId, event, meta) => {
        eventBus.publish({ type: "event", blueprintRunId, runId: meta.runId, payload: { event, ...meta } });
        if (event.kind !== "gate_opened") return;
        // Other parallel stages may keep the task busy for a long time before it waits.
        void rt.stateStore
          .getGate(event.gateId)
          .then((gate) => gate && eventBus.publish({ type: "gate_opened", blueprintRunId, payload: gate }))
          .catch(() => {});
      },
    });

    const workerPool = new RunWorkerPool({
      engine: runEngine,
      stateStore: rt.stateStore,
      leaseTtlMs: rt.workerConfig.leaseTtlMs,
      pollIntervalMs: rt.workerConfig.pollIntervalMs,
    });

    const workflowExecutor = new WorkflowExecutor({
      stateStore: rt.stateStore,
      runEngine,
      config: rt.workflow,
      leaseTtlMs: rt.workerConfig.leaseTtlMs,
      pollIntervalMs: rt.workerConfig.pollIntervalMs,
    });

    const benchmarkEngine = new BenchmarkEngine({
      stateStore: rt.stateStore,
      runEngine,
      scorerEngine: rt.scorerEngine,
      forceHarnessType: rt.forceHarnessType,
    });

    const enableWorker = rt.workerConfig.mode !== "api";
    const enableCoordinator = rt.profile.coordinator?.enabled ?? true;
    const coordinatorExecutionMode = rt.profile.coordinator?.executionMode ?? "direct";
    let activeFactory = compiled.factory;

    const coordinatorTurnRunner = enableCoordinator
      ? createCoordinatorTurnRunner({
          executionMode: coordinatorExecutionMode,
          stateStore: rt.stateStore,
          runEngine,
          orchestrator,
          getFactory: () => activeFactory,
          resolveFactoryDefinition: async (factory) => {
            const resolved = await resolveFactoryEffectiveDefinition({
              stateStore: rt.stateStore,
              instanceFactory: activeFactory,
              factory,
            });
            return {
              factory: resolved.factory,
              factoryResolution: buildFactoryResolution(resolved, {
                factoryId: factory.id,
                definitionMode: factory.definitionMode,
                ...(factory.definitionName ? { definitionName: factory.definitionName } : {}),
              }),
            };
          },
          llm: rt.profile.llm,
          forceHarnessType: rt.forceHarnessType,
          sandboxProvider: rt.sandboxProvider,
          harnesses: rt.harnesses,
          secretProvider: rt.secretProvider,
          providerCredentials: rt.providerCredentials,
          usageLimits: rt.usageLimits,
          budgets: rt.profile.budgets,
          modelPrices: rt.profile.modelPrices,
          maxActiveChildrenPerWorkspace: rt.profile.coordinator?.maxActiveChildrenPerWorkspace,
          maxDailySpendUsd: rt.profile.coordinator?.maxDailySpendUsd,
          onMessageUpdated: (message) => {
            eventBus.publish({
              type: "factory_message_updated",
              factoryId: message.factoryId,
              seq: message.seq,
              payload: message,
            });
          },
          onProjectTaskUpdated: (task, action) => {
            eventBus.publish({
              type: "task_updated",
              factoryId: task.factoryId,
              payload: buildTaskUpdatedPayload(task, action),
            });
          },
          onProjectDocumentUpdated: (doc, action) => {
            eventBus.publish({
              type: "library_document_updated",
              factoryId: doc.factoryId,
              payload: buildLibraryDocumentUpdatedPayload(doc, action),
            });
          },
          onUserQuestionOpened: (question) => {
            eventBus.publish({
              type: "question_opened",
              ...(question.blueprintRunId ? { blueprintRunId: question.blueprintRunId } : {}),
              ...(question.runId ? { runId: question.runId } : {}),
              ...(question.factoryId ? { factoryId: question.factoryId } : {}),
              payload: question,
            });
          },
          onTaskStarted: (blueprintRunId) => {
            void orchestrator
              .runUntilBlocked(blueprintRunId)
              .then((outcome) => {
                const wsMeta = outcome.task.factoryId
                  ? { factoryId: outcome.task.factoryId }
                  : {};
                eventBus.publish({
                  type: "blueprint_run_updated",
                  blueprintRunId: outcome.task.id,
                  ...wsMeta,
                  payload: outcome.task,
                });
                for (const gate of outcome.openGates) {
                  eventBus.publish({
                    type: "gate_opened",
                    blueprintRunId: outcome.task.id,
                    ...wsMeta,
                    payload: gate,
                  });
                }
                if (outcome.scores.length + outcome.missingScores.length > 0) {
                  eventBus.publish({
                    type: "scores_updated",
                    blueprintRunId: outcome.task.id,
                    payload: outcome.scores,
                  });
                }
              })
              .catch(() => {});
          },
        })
      : undefined;

    const coordinatorLoop = coordinatorTurnRunner
      ? new CoordinatorLoop({
          stateStore: rt.stateStore,
          turnRunner: coordinatorTurnRunner,
          maxConcurrentTurns: rt.profile.coordinator?.maxConcurrentTurns,
          maxWakesPerHour: rt.profile.coordinator?.maxWakesPerHour,
          leaseTtlMs: rt.workerConfig.leaseTtlMs,
          pollIntervalMs: rt.workerConfig.pollIntervalMs,
          onTurnCompleted: ({ workspace }) => {
            void rt.stateStore
              .getFactory(workspace.id)
              .then((latest) => {
                if (latest) {
                  eventBus.publish({
                    type: "factory_updated",
                    factoryId: latest.id,
                    payload: latest,
                  });
                }
              })
              .catch(() => {});
          },
        })
      : undefined;

    const signIn = await setUpSignIn({
      config: rt.profile.auth,
      host: rt.host,
      stateStore: rt.stateStore,
    });

    const server = startControlPlaneServer({
      factory: compiled.factory,
      onFactoryReloaded: (updated) => {
        activeFactory = updated;
      },
      stateStore: rt.stateStore,
      artifactStore: rt.artifactStore,
      orchestrator,
      runEngine,
      scorerEngine: rt.scorerEngine,
      benchmarkEngine,
      workerPool,
      workflowExecutor,
      workflowConfig: rt.workflow,
      coordinatorLoop,
      enableWorker,
      enableCoordinator,
      maxActiveChildrenPerWorkspace: rt.profile.coordinator?.maxActiveChildrenPerWorkspace,
      maxDailySpendUsd: rt.profile.coordinator?.maxDailySpendUsd,
      workspaceStoreQuotas: rt.profile.coordinator?.store,
      mcpTokenSecret: rt.profile.server?.mcpTokenSecret ?? process.env.DEEPFACTORY_MCP_SECRET,
      mcpControlPlaneUrl: rt.profile.server?.internalUrl ?? process.env.DEEPFACTORY_INTERNAL_URL,
      auth: signIn.auth,
      publicUrl:
        rt.profile.server?.publicUrl ??
        process.env.DEEPFACTORY_PUBLIC_URL ??
        (rt.port && rt.port !== 0
          ? `http://${rt.host === "0.0.0.0" ? "127.0.0.1" : rt.host}:${rt.port}`
          : undefined),
      signInNotSetUp: signIn.notSetUp,
      secretProvider: rt.secretProvider,
      providerCredentials: rt.providerCredentials,
      repoFactories: rt.repoFactories,
      notifications: {
        ...rt.profile.notifications,
        secretsDir: rt.profile.notifications?.secretsDir
          ? resolve(factoryDir, rt.profile.notifications.secretsDir)
          : join(factoryDir, ".factory", "notification-secrets"),
      },
      eventBus,
      staticDir,
      runtimeInfo: rt.runtimeInfo,
      host: rt.host,
      port: rt.port,
    });

    io.stdout(
      [
        `DeepFactory Control Plane serving '${compiled.factory.name}'`,
        `  URL:       http://${server.hostname}:${server.port}`,
        `  API:       http://${server.hostname}:${server.port}/api/health`,
        `  Runs API:  http://${server.hostname}:${server.port}/api/v1/runs`,
        `  MCP URL:   http://${server.hostname}:${server.port}/api/v1/mcp/multi-agent`,
        `  State:     ${rt.stateSummary}`,
        `  Artifacts: ${rt.artifactStore.id} | Secrets: ${rt.secretProvider.id}`,
        `  Sandbox:   ${rt.sandboxProvider.id} | Harness: ${rt.forceHarnessType ?? "auto (per-worker spec)"}`,
        `  Worker:    mode=${rt.workerConfig.mode} concurrency=${rt.workerConfig.concurrency}`,
        `  Manager:   ${enableCoordinator ? `enabled (mode=${coordinatorExecutionMode})` : "disabled"}`,
        `  Factories: ${rt.repoFactories.withSignIn(signIn.auth.enabled).offReason ?? "a repo with its own factory/ folder uses that, within limits"}`,
        `  Sign-in:   ${describeSignIn(signIn)}`,
        ...(staticDir ? [`  Web UI:    ${isWebAppInFile ? "included" : staticDir}`] : ["  Web UI:    API-only (run apps/web dev or build apps/web)"]),
        "",
      ].join("\n"),
    );

    await new Promise<void>((resolveStop) => {
      const stop = () => {
        server.stop(true);
        void orchestrator
          .stop()
          .then(() => rt.close())
          .finally(resolveStop);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return 0;
  }

  // === scores ===
  if (command === "scores") {
    const factoryDir = resolveCliFactoryDir(flags, positional[0]);
    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir,
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "local",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      throw asCliError(err, 1, "unexpected");
    }
    try {
      const taskIds =
        typeof flags.task === "string"
          ? [flags.task]
          : (await rt.stateStore.listBlueprintRuns(25)).map((t) => t.id);

      const allScores = [];
      const missingLines = [];
      for (const tid of taskIds) {
        allScores.push(...(await rt.stateStore.listScoresForBlueprintRun(tid)));
        for (const s of await rt.stateStore.listMissingScores({ blueprintRunId: tid })) {
          missingLines.push(
            `[NO SCORE] task=${tid} | scorer=${s.scorerName} | stage=${s.stageName ?? "task"} — ${s.reason}\n`,
          );
        }
      }

      if (flags.json) {
        io.stdout(JSON.stringify(allScores, null, 2) + "\n");
        // The JSON is a list of scores, which these are not.
        io.stderr(missingLines.join(""));
      } else if (allScores.length + missingLines.length === 0) {
        io.stdout("No persisted scores found.\n");
      } else {
        for (const s of allScores) {
          io.stdout(
            `[${s.passed ? "PASS" : "FAIL"}] task=${s.blueprintRunId} | scorer=${s.scorerName} | stage=${s.stageName ?? "task"} | label=${s.label} (${s.score}) — ${s.rationale}\n`,
          );
        }
        io.stdout(missingLines.join(""));
      }
      return 0;
    } finally {
      await rt.close();
    }
  }

  if (command === "secrets") {
    const [action, repo, name] = positional;
    return manageRepoSecrets(io, {
      action,
      repo,
      name,
      forge: typeof flags.forge === "string" ? flags.forge : "github",
      serverDir: resolveCliFactoryDir(flags),
      ...(typeof flags.runtime === "string" ? { runtimePath: flags.runtime } : {}),
      isJson: Boolean(flags.json),
    });
  }

  const targetDir = resolveCliFactoryDir(flags, positional[0]);

  if (command === "validate" && flags.repo !== undefined) {
    return checkRepoFactory(io, {
      serverDir: targetDir,
      repo: String(flags.repo),
      forge: typeof flags.forge === "string" ? flags.forge : "github",
      ...(typeof flags.branch === "string" ? { branch: flags.branch } : {}),
      ...(typeof flags.runtime === "string" ? { runtimePath: flags.runtime } : {}),
      isJson: Boolean(flags.json),
    });
  }

  if (command === "validate") {
    const result = compileFactory(targetDir);
    if (flags.json) {
      io.stdout(
        JSON.stringify(
          result.ok
            ? {
                ok: true,
                factoryName: result.factory.name,
                schemaVersion: result.factory.schemaVersion,
                counts: {
                  workers: Object.keys(result.factory.workers).length,
                  runners: Object.keys(result.factory.runners).length,
                  stages: result.factory.blueprint
                    ? Object.keys(result.factory.blueprint.stageIndex).length
                    : 0,
                  automations: Object.keys(result.factory.automations).length,
                  webhooks: Object.keys(result.factory.webhooks).length,
                  scorers: Object.keys(result.factory.scorers).length,
                  benchmarks: Object.keys(result.factory.benchmarks).length,
                },
                diagnostics: result.diagnostics,
              }
            : { ok: false, diagnostics: result.diagnostics },
          null,
          2,
        ) + "\n",
      );
      return result.ok ? 0 : exitFor("bad_input", 1);
    }

    if (!result.ok) {
      throw new CliError(
        [`Validation failed for ${targetDir}:`, ...result.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    for (const d of result.diagnostics) {
      io.stderr(`${formatDiagnostic(d)}\n`);
    }

    const { factory } = result;
    const stageCount = factory.blueprint ? Object.keys(factory.blueprint.stageIndex).length : 0;
    io.stdout(
      `Valid Open Factory Spec v${factory.schemaVersion}: ${factory.name} ` +
        `(${Object.keys(factory.workers).length} workers, ` +
        `${Object.keys(factory.runners).length} runners, ` +
        `${stageCount} blueprint stages, ` +
        `${Object.keys(factory.scorers).length} scorers)\n`,
    );
    return 0;
  }

  if (command === "inspect") {
    const result = compileFactory(targetDir);
    if (!result.ok) {
      throw new CliError(
        [`Cannot inspect invalid factory at ${targetDir}:`, ...result.diagnostics.map(formatDiagnostic)].join("\n"),
        1,
        "bad_input",
      );
    }

    const workerFlag = typeof flags.worker === "string" ? flags.worker : undefined;
    if (workerFlag) {
      const worker = result.factory.workers[workerFlag];
      if (!worker) {
        throw new CliError(
          `Unknown worker '${workerFlag}'. Available: ${Object.keys(result.factory.workers).join(", ")}`,
          1,
          "bad_input",
        );
      }
      if (flags.json) {
        io.stdout(JSON.stringify(worker, null, 2) + "\n");
      } else {
        io.stdout(
          [
            `Worker: ${worker.name} (role=${worker.role})`,
            `Execution: ${formatExecution(worker.execution)}`,
            `Runner: ${worker.runner ?? "default"}`,
            `Secrets: ${worker.secrets.join(", ") || "none"}`,
            `MCP Servers: ${Object.keys(worker.mcpServers).join(", ") || "none"}`,
            `Required Repos: ${worker.requiredRepos.map((r) => `${r.codeForge}:${r.owner}/${r.name}`).join(", ") || "none"}`,
            `Skills: ${worker.skills.map((s) => `${s.name} (${s.scope})`).join(", ") || "none"}`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }

    if (flags.json) {
      io.stdout(JSON.stringify(result.factory, null, 2) + "\n");
    } else {
      io.stdout(formatFactorySummary(result.factory));
    }
    return 0;
  }

  if (command === "doctor") {
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [
      { name: "bun", ok: true, detail: `v${Bun.version}` },
      { name: "git", ...checkCommandExists("git", ["--version"]) },
      { name: "docker", ...checkCommandExists("docker", ["info", "--format", "{{.ServerVersion}}"]) },
    ];

    const factoryYaml = join(targetDir, "factory.yaml");
    if (existsSync(factoryYaml)) {
      const compiled = compileFactory(targetDir);
      checks.push({
        name: "factory-spec",
        ok: compiled.ok,
        detail: compiled.ok
          ? `${compiled.factory.name} (v${compiled.factory.schemaVersion})`
          : `${compiled.diagnostics.filter((d) => d.severity === "error").length} validation error(s)`,
      });

      if (compiled.ok) {
        const dotenvKeys = readDotenvKeys(join(targetDir, ".env.secrets"));
        const requiredSecrets = new Set<string>(compiled.factory.secrets);
        for (const w of Object.values(compiled.factory.workers)) {
          for (const s of w.secrets) requiredSecrets.add(s);
        }
        for (const secret of [...requiredSecrets].sort()) {
          const present = Boolean(process.env[secret]) || dotenvKeys.has(secret);
          checks.push({
            name: `secret:${secret}`,
            ok: present,
            detail: present ? "found in env/.env.secrets" : "missing from env and .env.secrets",
          });
        }
      }
    }

    const doctorRuntimePath =
      resolveRuntimeFlag(flags) ??
      process.env.DEEPFACTORY_RUNTIME?.trim() ??
      process.env.SPECFOUNDRY_RUNTIME?.trim() ??
      (existsSync(join(targetDir, "runtime.yaml")) ? join(targetDir, "runtime.yaml") : undefined);

    if (doctorRuntimePath) {
      try {
        const profile = loadRuntimeProfile(resolve(doctorRuntimePath), { strictEnv: false });
        checks.push({
          name: "runtime-profile",
          ok: true,
          detail: `state=${profile.state.provider}, artifacts=${profile.artifacts.provider}, secrets=${profile.secrets.provider}, sandbox=${profile.sandbox.provider}`,
        });
      } catch (err) {
        checks.push({
          name: "runtime-profile",
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    io.stdout("DeepFactory Doctor:\n");
    for (const c of checks) {
      io.stdout(`  [${c.ok ? "OK" : "MISSING"}] ${c.name}: ${c.detail}\n`);
    }
    return 0;
  }

  throw new CliError(
    `Unknown command '${command}'.${didYouMeanSuffix(command, KNOWN_COMMANDS)}\nRun '${COMMAND} --help' for usage.`,
    1,
    "bad_input",
  );
}
