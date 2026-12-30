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
  buildProjectDocumentUpdatedPayload,
  buildProjectTaskUpdatedPayload,
  createCoordinatorTurnRunner,
  loadRuntimeProfile,
  ModelConnector,
  ModelGateway,
  parseTaskBudget,
  resolveEnvironmentAuth,
  resolveWorkerModel,
  RunWorkerPool,
  readAdminKey,
  resolveControlPlaneAuthConfig,
  setUpSignIn,
  type SignIn,
  startControlPlaneServer,
  type ModelAccess,
  type RunTaskOutcome,
} from "@deepagentsdk/factory-core";
import { DEFAULT_SANDBOX_IMAGE, sandboxImageNames } from "@deepagentsdk/factory-protocol";
import type {
  HarnessAdapter,
  MissingScoreRecord,
  NormalizedEvent,
  RunRepoSpec,
  RunStatus,
  SandboxProvider,
  ScoreRecord,
  TaskBudget,
  TaskRecord,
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
import { CliError } from "./cli-error.ts";
import { findUnusedEnvFiles, loadEnvFile, useBothSettingNames } from "./env-file.ts";
import { resolveFactoryDir } from "./factory-dir.ts";
import { findWebApp, readLicenses } from "./included-files.ts";
import { helpTopicFor, renderCommandHelp, suggestCommand } from "./help.ts";
import { COMMAND, ENV_PREFIX } from "./names.ts";
import { manageRepoSecrets, readSecret } from "./repo-secrets.ts";
import { resolveServer, runRemoteCommand } from "./remotes.ts";
import { bootstrapRuntime, createHarnessesFromConfig } from "./runtime.ts";
import { requestServer } from "./server-request.ts";
import { runWorkCommand, WORK_COMMANDS } from "./work.ts";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Asks for a secret, or takes it from a pipe. */
  readSecret?: (question: string) => Promise<string>;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readSecret,
};

const VALUE_FLAGS = new Set([
  "env-file",
  "worker",
  "harness",
  "sandbox",
  "secrets-file",
  "dir",
  "factory",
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
]);

function getExplicitFactoryFlag(flags: Record<string, string | boolean>): string | undefined {
  if (typeof flags.factory === "string") return flags.factory;
  if (typeof flags.dir === "string") return flags.dir;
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

function formatNormalizedEvent(event: NormalizedEvent): string {
  switch (event.kind) {
    case "session_init":
      return `[session] ${event.harnessType} session=${event.sessionId}${event.model ? ` model=${event.model}` : ""}`;
    case "tool_use":
      return `[tool] ${event.name} (${event.callId})`;
    case "tool_result":
      return `[tool:${event.isError ? "error" : "ok"}] ${event.callId}: ${event.output.slice(0, 120)}`;
    case "assistant_text":
      return `[assistant] ${event.text}`;
    case "usage":
      return `[usage] in=${event.usage.inputTokens} out=${event.usage.outputTokens}${
        event.usage.cachedInputTokens ? ` cached=${event.usage.cachedInputTokens}` : ""
      }`;
    case "run_completed":
      return `[done:${event.status}]${event.summary ? ` ${event.summary}` : ""}`;
    case "error":
      return `[${event.fatal === false ? "warning" : "error"}:${event.code}] ${event.message}`;
    case "stage_transition":
      return `[stage] ${event.fromStage ?? "start"} -> ${event.toStage}${event.reason ? ` (${event.reason})` : ""}`;
    case "gate_opened":
      return `[gate:open] ${event.gateId} (${event.gateName}): ${event.prompt}`;
    case "gate_answered":
      return `[gate:answered] ${event.gateId} (${event.gateName}): ${event.answer}${event.note ? ` — ${event.note}` : ""}`;
    case "user_message":
      return `[user${event.author ? `:${event.author}` : ""}] ${event.content}`;
    case "run_status":
      return `[status:${event.status}]${event.reason ? ` ${event.reason}` : ""}`;
  }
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

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const [, name, value] = /^--([^=]+)=(.*)$/s.exec(token) ?? [];
    if (name && VALUE_FLAGS.has(name)) {
      flags[name] = value!;
    } else if (token === "--json" || token === "--help" || token === "-h" || token === "--no-resume") {
      flags[token.replace(/^-+/, "")] = true;
    } else if (token.startsWith("--") && VALUE_FLAGS.has(token.slice(2)) && i + 1 < args.length) {
      flags[token.slice(2)] = args[++i]!;
    } else if (token.startsWith("--")) {
      flags[token.slice(2)] = true;
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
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
      onRunEvent: (_runId, event) => onEvent(event),
    }),
    maxSteps: rt.maxBlueprintSteps,
    blueprintForeman: rt.blueprintForeman,
    maxForemanTurns: rt.maxForemanTurns,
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

function formatRunScores(scores: ScoreLine[] = [], missingScores: MissingScoreRecord[] = []): string {
  const lines = [
    ...scores.map((s) => `[${s.passed ? "PASS" : "FAIL"}] ${s.scorerName}: ${s.label} (${s.score}) — ${s.rationale}`),
    ...missingScores.map((s) => `[NO SCORE] ${s.scorerName}: ${s.reason}`),
  ];
  return lines.map((line) => `${line}\n`).join("");
}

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

function describeSignIn({ auth, newKey, usesSavedKey, notSetUp }: SignIn): string {
  if (newKey) {
    return [
      "on, with a new admin key:",
      "",
      `    ${newKey}`,
      "",
      `  Use it to sign in. \`${COMMAND} admin-key\` shows it again. To choose your own keys, set DEEPFACTORY_API_KEYS.`,
      "",
    ].join("\n");
  }
  if (usesSavedKey) return `on. \`${COMMAND} admin-key\` shows the admin key`;
  if (notSetUp) {
    return [
      "off",
      "",
      "  WARNING: Sign-in is off, and other machines can connect to this server. Anyone who can reach it",
      "  can read every run, start runs with your keys, and open pull requests.",
      "  To turn it on, set DEEPFACTORY_API_KEYS, or set DEEPFACTORY_AUTH_ENABLED=true to have a key made.",
      "  If something else already protects this server, set DEEPFACTORY_AUTH_ENABLED=false to hide this.",
      "",
    ].join("\n");
  }
  return auth.enabled ? "on" : "off";
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      `${COMMAND} — Open Factory Spec (v0.2.0) runtime CLI`,
      "",
      "Start here:",
      `  ${COMMAND} start                                  Start locally with this repo's factory (local sandbox)`,
      `  ${COMMAND} start examples/sample-factory --harness mock --sandbox local  Serve the sample factory with no API keys`,
      `  ${COMMAND} help [command]                         Show detailed help for a command`,
      "",
      "Send work to a server:",
      `  ${COMMAND} remote   [add|use|login|remove] ...      Connect to servers`,
      `  ${COMMAND} send     "<what to do>" [--branch <name>] [--no-pr] [--pushed-only] [--detach] [--wait]  Send work on this repo, and watch it`,
      `  ${COMMAND} follow   [id] [--wait]                   Watch work that was already sent`,
      `  ${COMMAND} approve  [id] [--stage <name>] [--note "<text>"]  Approve what's waiting for you`,
      `  ${COMMAND} revise   "<what to change>" [id] [--stage <name>]  Ask for changes instead`,
      `  ${COMMAND} reply    "<message>" [id] [--stage <name>]  Tell the agent something while it works`,
      `  ${COMMAND} stop     [id]                            Stop the work`,
      `  ${COMMAND} list     [--all] [--limit <n>]           List this repo's work`,
      `  ${COMMAND} open     [id]                            Open the chat in a browser`,
      "  All of them take --remote <name> and --json.",
      "",
      "Work on this machine:",
      `  ${COMMAND} validate [dir] [--json]                    Validate a Factory tree against v0.2.0 schemas & SPEC.md`,
      `  ${COMMAND} validate [server-dir] --repo <owner/name> [--branch <name>] [--forge github|gitlab|azure-devops] [--runtime <runtime.yaml>] [--json]  Check a repo's own factory against the limits, without running it`,
      `  ${COMMAND} secrets  <set|list|remove> <owner/name> [NAME] [--forge github|gitlab|azure-devops] [--dir <server-dir>] [--runtime <runtime.yaml>] [--json]  Give a repo's own factory a secret, or take it away. Reads the value from a prompt or a pipe`,
      `  ${COMMAND} inspect  [dir] [--worker <name>] [--json]  Print resolved effective Factory IR`,
      `  ${COMMAND} run      <prompt> [dir] [--worker <name>] [--start-stage <name>] [--runtime <runtime.yaml>] [--harness auto|claude-code|codex|opencode|gemini-cli|pi|mock] [--sandbox docker|local|azure-aca-sessions] [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--db <path>] [--artifacts <dir>] [--json]`,
      `  ${COMMAND} agent    <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...  Launch & manage Cloud Agent Runs`,
      `  ${COMMAND} benchmark <list|run> [suite] [dir] [--harness ...] [--sandbox ...] [--json]  Run Open Factory Benchmark Suites`,
      `  ${COMMAND} task cancel <task-id> [--server <url>] [--token <key>] [--dir <dir>] [--json]  Stop a task and all its runs`,
      `  ${COMMAND} task retry  <task-id> [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--no-resume] [--server <url>] [--token <key>] [--dir <dir>] [--json]  Retry a failed or stopped task from where it ended`,
      `  ${COMMAND} gate list [dir] [--runtime <runtime.yaml>] [--db <path>] [--json]     List open human gates`,
      `  ${COMMAND} gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--no-resume] [--runtime <runtime.yaml>] [--harness ...] [--sandbox ...] [--dir <dir>] [--db <path>] [--artifacts <dir>] [--json]`,
      `  ${COMMAND} runs     [dir] [--task <id>] [--runtime <runtime.yaml>] [--db <path>] [--json]  Inspect persisted tasks and stage runs`,
      `  ${COMMAND} scores   [dir] [--task <id>] [--runtime <runtime.yaml>] [--db <path>] [--json]  Inspect persisted scorer evaluations`,
      `  ${COMMAND} trigger  <automation> [dir] [--payload <json>] [--runtime <runtime.yaml>] [--harness auto|mock|claude-code|codex|opencode|gemini-cli|pi] [--sandbox local|docker|azure-aca-sessions] [--json]`,
      `  ${COMMAND} runners  build [dir] [--registry <acr.azurecr.io>] [--push] [--dry-run] [--json]`,
      `  ${COMMAND} start    [dir] [--port 4310] [--host 127.0.0.1] [--runtime <runtime.yaml>] [--harness auto|mock|claude-code|codex|opencode|gemini-cli|pi] [--sandbox local|docker] [--web-dir <dir>]  Start the local Control Plane in one step`,
      `  ${COMMAND} serve    [dir] [--factory <dir>] [--runtime <runtime.yaml>] [--port 4310] [--host 0.0.0.0|127.0.0.1] [--harness auto|mock|claude-code|codex|opencode|gemini-cli|pi] [--sandbox local|docker|azure-aca-sessions] [--web-dir <dir>]`,
      `  ${COMMAND} admin-key [dir] [--runtime <runtime.yaml>] [--db <path>]  Show the admin key the server made on its first start`,
      `  ${COMMAND} doctor   [dir] [--runtime <runtime.yaml>]  Check local prerequisites and runtime profile`,
      `  ${COMMAND} --version                               Print the version`,
      `  ${COMMAND} --licenses                              Print the licenses of this command and what's inside it`,
      "",
      "When [dir] is omitted, commands check --factory/--dir, DEEPFACTORY_FACTORY_DIR, ./factory.yaml, then ./factory/factory.yaml.",
      "Any command takes --env-file <file> to read variables from a file. A .env file isn't read by itself.",
      "Run 'deepfactory help <command>' or 'deepfactory <command> --help' for usage, flags, and examples.",
      "",
    ].join("\n"),
  );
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
const SERVER_COMMANDS = new Set(["agent", "task"]);
/** The ones that only show or change what's on this machine, where someone may expect a server's. */
const LOCAL_RECORD_COMMANDS = new Set(["runs", "gate", "scores", "admin-key"]);
const LOCAL_WORK_COMMANDS = new Set([...LOCAL_RECORD_COMMANDS, "run", "trigger", "benchmark", "doctor", "serve", "start"]);

/** Reads --env-file, and refuses what the command would otherwise ignore. Returns an error to show, if any. */
function prepareCommand(command: string, flags: Record<string, string | boolean>, io: CliIo): string | undefined {
  for (const flag of ["server", "token", "remote", "env-file"]) {
    if (flags[flag] === true || flags[flag] === "") return `--${flag} needs a value.`;
  }
  const usesServer = SERVER_COMMANDS.has(command) || WORK_COMMANDS.has(command);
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
    if ((command === "serve" || command === "start") && signIn) {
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

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  try {
    return await runCommand(argv, io);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return err instanceof CliError ? err.exitCode : 1;
  }
}

async function runCommand(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "--version") {
    io.stdout(`${COMMAND} ${packageJson.version}\n`);
    return 0;
  }
  if (command === "--licenses") {
    io.stdout(readLicenses());
    return 0;
  }
  if (!command || command === "--help" || command === "-h") {
    printHelp(io);
    return 0;
  }
  if (command === "help") {
    const topic = rest
      .filter((arg) => !arg.startsWith("-"))
      .join(" ")
      .trim();
    if (!topic) {
      printHelp(io);
      return 0;
    }
    const rendered = renderCommandHelp(topic);
    if (rendered) {
      io.stdout(rendered);
      return 0;
    }
    const suggestion = suggestCommand(topic);
    io.stderr(
      `Unknown command '${topic}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}\n` +
        `Run '${COMMAND} --help' for usage.\n`,
    );
    return 1;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.help || flags.h) {
    const rendered = renderCommandHelp(helpTopicFor(command, rest));
    if (rendered) io.stdout(rendered);
    else printHelp(io);
    return 0;
  }

  const problem = prepareCommand(command, flags, io);
  if (problem) {
    io.stderr(`${problem}\n`);
    return WORK_COMMANDS.has(command) ? 2 : 1;
  }

  if (command === "remote") return runRemoteCommand(io, positional, flags);
  if (WORK_COMMANDS.has(command)) return runWorkCommand(io, command, positional, flags);

  // === agent <run|list|logs|diff|followup|cancel> ===
  if (command === "agent") {
    const subcommand = positional[0];
    const { serverUrl, serverHeaders } = resolveServer(flags);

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
        io.stderr(
          `Usage: ${COMMAND} agent run "<prompt>" [dir] [--repo owner/name|url|path] [--branch main] [--pr] [--harness claude-code|codex|opencode|gemini-cli|pi|mock] [--sandbox local|docker] [--server <url>] [--detach] [--json]\n`,
        );
        return 1;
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
        try {
          const syncQuery = flags.detach ? "" : "?sync=true";
          const res = await requestServer(`${serverUrl}/api/v1/runs${syncQuery}`, {
            method: "POST",
            headers: serverHeaders(true),
            body: JSON.stringify(payload),
          });
          const data = (await res.json()) as { run?: { id: string; status: string; title?: string; gitOutcome?: { prUrl?: string } }; error?: string };
          if (!res.ok) {
            io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
            return 1;
          }
          if (flags.json) {
            io.stdout(JSON.stringify(data, null, 2) + "\n");
          } else if (data.run) {
            io.stdout(`Run ${data.run.id} [${data.run.status}] — ${data.run.title ?? prompt}\n`);
            if (data.run.gitOutcome?.prUrl) {
              io.stdout(`  PR: ${data.run.gitOutcome.prUrl}\n`);
            }
          }
          return data.run?.status === "failed" ? 1 : 0;
        } catch (err) {
          io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }

      try {
        const engine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
        return finalRun.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "list") {
      const limit = typeof flags.limit === "string" ? Number(flags.limit) : 25;
      const statusFilter =
        typeof flags.status === "string"
          ? (flags.status.split(",").map((s) => s.trim()).filter(Boolean) as RunStatus[])
          : undefined;

      if (serverUrl) {
        const qs = new URLSearchParams({ standalone: "true", limit: String(limit) });
        if (statusFilter?.length) qs.set("status", statusFilter.join(","));
        const res = await requestServer(`${serverUrl}/api/v1/runs?${qs.toString()}`, {
          headers: serverHeaders(false),
        });
        const data = (await res.json()) as { runs?: Array<{ id: string; status: string; harnessType: string; title?: string; createdAt?: string }>; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) {
          io.stdout(JSON.stringify(data.runs ?? [], null, 2) + "\n");
        } else if (!data.runs?.length) {
          io.stdout("No cloud agent runs found.\n");
        } else {
          for (const r of data.runs) {
            io.stdout(`${r.id} [${r.status}] harness=${r.harnessType} — ${r.title ?? ""}\n`);
          }
        }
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const runs = await rt.stateStore.listRuns({
          standaloneOnly: true,
          ...(statusFilter ? { status: statusFilter } : {}),
          limit,
        });
        if (flags.json) {
          io.stdout(JSON.stringify(runs, null, 2) + "\n");
        } else if (runs.length === 0) {
          io.stdout("No cloud agent runs found.\n");
        } else {
          for (const r of runs) {
            io.stdout(`${r.id} [${r.status}] harness=${r.harnessType} — ${r.title ?? ""}\n`);
          }
        }
        return 0;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "logs") {
      const runId = positional[1];
      if (!runId) {
        io.stderr(`Usage: ${COMMAND} agent logs <run-id> [dir] [--server <url>] [--json]\n`);
        return 1;
      }
      if (serverUrl) {
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/events`, {
          headers: serverHeaders(false),
        });
        const data = (await res.json()) as { events?: Array<{ seq: number; event: NormalizedEvent }>; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) {
          io.stdout(JSON.stringify(data.events ?? [], null, 2) + "\n");
        } else {
          for (const ev of data.events ?? []) {
            io.stdout(`${formatNormalizedEvent(ev.event)}\n`);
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const run = await rt.stateStore.getRun(runId);
        if (!run) {
          io.stderr(`Run '${runId}' not found.\n`);
          return 1;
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
        io.stderr(`Usage: ${COMMAND} agent diff <run-id> [dir] [--server <url>] [--json]\n`);
        return 1;
      }
      if (serverUrl) {
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/diff`, {
          headers: serverHeaders(false),
        });
        const data = (await res.json()) as { unifiedDiff?: string; untrackedFiles?: string[]; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) {
          io.stdout(JSON.stringify(data, null, 2) + "\n");
        } else {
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const engine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
          io.stderr(`No workspace diff snapshot available for run '${runId}'.\n`);
          return 1;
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
        io.stderr(`Usage: ${COMMAND} agent followup <run-id> "<message>" [dir] [--server <url>] [--detach] [--json]\n`);
        return 1;
      }

      if (serverUrl) {
        const syncQuery = flags.detach ? "" : "?sync=true";
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/followups${syncQuery}`, {
          method: "POST",
          headers: serverHeaders(true),
          body: JSON.stringify({ content, author: typeof flags.by === "string" ? flags.by : undefined }),
        });
        const data = (await res.json()) as { run?: { id: string; status: string }; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) {
          io.stdout(JSON.stringify(data, null, 2) + "\n");
        } else {
          io.stdout(`Follow-up submitted to ${runId} (status=${data.run?.status ?? "queued"})\n`);
        }
        return data.run?.status === "failed" ? 1 : 0;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const engine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
        return finalRun.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "cancel") {
      const runId = positional[1];
      if (!runId) {
        io.stderr(`Usage: ${COMMAND} agent cancel <run-id> [dir] [--server <url>] [--json]\n`);
        return 1;
      }
      if (serverUrl) {
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
          method: "POST",
          headers: serverHeaders(false),
        });
        const data = (await res.json()) as { run?: { id: string; status: string }; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) io.stdout(JSON.stringify(data, null, 2) + "\n");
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const engine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
        if (flags.json) io.stdout(JSON.stringify({ run }, null, 2) + "\n");
        else io.stdout(`Run ${run.id} status=${run.status}\n`);
        return 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "score") {
      const runId = positional[1];
      if (!runId) {
        io.stderr(`Usage: ${COMMAND} agent score <run-id> [dir] [--scorer <slug>] [--server <url>] [--json]\n`);
        return 1;
      }
      const scorerSlug = typeof flags.scorer === "string" ? flags.scorer : undefined;
      if (serverUrl) {
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/score`, {
          method: "POST",
          headers: serverHeaders(true),
          body: JSON.stringify(scorerSlug ? { scorerSlug } : {}),
        });
        const data = (await res.json()) as {
          scores?: ScoreLine[];
          missingScores?: MissingScoreRecord[];
          error?: string;
        };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) {
          io.stdout(JSON.stringify(data, null, 2) + "\n");
        } else {
          io.stdout(formatRunScores(data.scores, data.missingScores));
        }
        return 0;
      }

      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        io.stderr(`Cannot score run without a valid factory at ${factoryDir}.\n`);
        return 1;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const { scores, missingScores } = await rt.scorerEngine.scoreRun(compiled.factory, runId, {
          ...(scorerSlug ? { scorerSlug } : {}),
        });
        if (flags.json) {
          io.stdout(JSON.stringify({ scores, missingScores }, null, 2) + "\n");
        } else if (scores.length + missingScores.length === 0) {
          io.stdout("No scorers configured in factory.\n");
        } else {
          io.stdout(formatRunScores(scores, missingScores));
        }
        return 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "spawn") {
      const parentRunId = positional[1];
      const prompt = positional[2];
      if (!parentRunId || !prompt) {
        io.stderr(
          `Usage: ${COMMAND} agent spawn <parent-run-id> "<prompt>" [dir] [--worker <name>] [--harness <h>] [--detach] [--server <url>] [--json]\n`,
        );
        return 1;
      }
      const payload = {
        prompt,
        ...(typeof flags.title === "string" ? { title: flags.title } : {}),
        ...(typeof flags.worker === "string" ? { worker: flags.worker } : {}),
        ...(typeof flags.harness === "string" ? { harness: flags.harness } : {}),
        ...(typeof flags.model === "string" ? { model: flags.model } : {}),
      };
      if (serverUrl) {
        const syncQuery = flags.detach ? "" : "?sync=true";
        const res = await requestServer(
          `${serverUrl}/api/v1/runs/${encodeURIComponent(parentRunId)}/children${syncQuery}`,
          {
            method: "POST",
            headers: serverHeaders(true),
            body: JSON.stringify(payload),
          },
        );
        const data = (await res.json()) as { run?: { id: string; status: string }; error?: string };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) io.stdout(JSON.stringify(data, null, 2) + "\n");
        else io.stdout(`Spawned child run ${data.run?.id} [${data.run?.status}] from ${parentRunId}\n`);
        return data.run?.status === "failed" ? 1 : 0;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const engine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
        return finalRun.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    if (subcommand === "mailbox") {
      const runId = positional[1];
      if (!runId) {
        io.stderr(`Usage: ${COMMAND} agent mailbox <run-id> [dir] [--to <target-run-id> "<message>"] [--server <url>] [--json]\n`);
        return 1;
      }
      const toRunId = typeof flags.to === "string" ? flags.to : undefined;
      const bodyText = toRunId ? positional[2] : undefined;

      if (serverUrl) {
        if (toRunId) {
          if (!bodyText) {
            io.stderr("Provide a message body when using --to <target-run-id>.\n");
            return 1;
          }
          const res = await requestServer(
            `${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/mailbox`,
            {
              method: "POST",
              headers: serverHeaders(true),
              body: JSON.stringify({ toRunId, body: bodyText, kind: "message" }),
            },
          );
          const data = (await res.json()) as { message?: { id: string }; error?: string };
          if (!res.ok) {
            io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
            return 1;
          }
          if (flags.json) io.stdout(JSON.stringify(data, null, 2) + "\n");
          else io.stdout(`Sent mailbox message ${data.message?.id ?? ""}: ${runId} -> ${toRunId}\n`);
          return 0;
        }
        const res = await requestServer(`${serverUrl}/api/v1/runs/${encodeURIComponent(runId)}/mailbox`, {
          headers: serverHeaders(false),
        });
        const data = (await res.json()) as {
          messages?: Array<{ kind: string; fromRunId: string; toRunId: string; body: string }>;
          error?: string;
        };
        if (!res.ok) {
          io.stderr(`${data.error ?? `HTTP ${res.status}`}\n`);
          return 1;
        }
        if (flags.json) io.stdout(JSON.stringify(data, null, 2) + "\n");
        else if (!data.messages?.length) io.stdout("No mailbox messages.\n");
        else {
          for (const m of data.messages) {
            io.stdout(`[${m.kind}] ${m.fromRunId} -> ${m.toRunId}: ${m.body}\n`);
          }
        }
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        if (toRunId) {
          if (!bodyText) {
            io.stderr("Provide a message body when using --to <target-run-id>.\n");
            return 1;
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

    io.stderr(`Usage: ${COMMAND} agent <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...\n`);
    return 1;
  }

  // === benchmark <list|run> ===
  if (command === "benchmark") {
    const subcommand = positional[0];
    if (subcommand === "list") {
      const factoryDir = resolveCliFactoryDir(flags, positional[1]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        io.stderr(`Cannot list benchmarks for invalid factory at ${factoryDir}.\n`);
        return 1;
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
        io.stderr(`Usage: ${COMMAND} benchmark run <suite-slug> [dir] [--harness mock|...] [--sandbox local|docker] [--json]\n`);
        return 1;
      }
      const factoryDir = resolveCliFactoryDir(flags, positional[2]);
      const compiled = compileFactory(factoryDir);
      if (!compiled.ok) {
        io.stderr(`Cannot run benchmarks for invalid factory at ${factoryDir}.\n`);
        return 1;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      try {
        const runEngine = new CloudAgentRunEngine({
          limits: rt.profile.limits,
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    io.stderr(`Usage: ${COMMAND} benchmark <list|run> ...\n`);
    return 1;
  }

  // === run (Blueprint durable mode by default; single-worker mode when --worker is specified) ===
  if (command === "run") {
    const prompt = positional[0];
    if (!prompt) {
      io.stderr(`Missing required <prompt> argument. Example: ${COMMAND} run "Fix bug" examples/sample-factory\n`);
      return 1;
    }

    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      io.stderr(`Cannot run invalid factory at ${factoryDir}:\n`);
      for (const d of compiled.diagnostics) {
        io.stderr(`${formatDiagnostic(d)}\n`);
      }
      return 1;
    }

    const { factory } = compiled;
    const sandboxKind = typeof flags.sandbox === "string" ? flags.sandbox : "docker";
    const secretsFile = resolveSecretsPath(factoryDir, flags);

    // Explicit --worker runs direct single-worker sandbox execution
    if (typeof flags.worker === "string") {
      const worker = factory.workers[flags.worker];
      if (!worker) {
        io.stderr(
          `Unknown worker '${flags.worker}'. Available: ${Object.keys(factory.workers).join(", ")}\n`,
        );
        return 1;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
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
          io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
      }

      const taskId = `task-${Date.now()}`;
      const runId = `run-${Date.now()}`;
      const printEvent = (event: NormalizedEvent) =>
        io.stdout(flags.json ? `${JSON.stringify(event)}\n` : `${formatNormalizedEvent(event)}\n`);

      const target = await sandbox.resolveRunner(runnerSpec);
      const models = harness.findModelRoutes
        ? new ModelGateway().open(async ({ usage }) => printEvent({ kind: "usage", usage }))
        : undefined;
      const handle = await sandbox.allocate({
        taskId,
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
        const stagedFiles = harness.buildStagedFiles({
          systemPrompt: worker.prompt,
          skills: worker.skills,
          mcpServers: worker.mcpServers,
          modelEndpoints: access.endpoints,
          ...(handle.rootDir ? { rootDir: handle.rootDir } : {}),
        });
        await sandbox.putFiles(handle, stagedFiles);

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

        return exitCode || (agentFailed ? 1 : 0);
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
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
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

      return outcome.task.status === "failed" ? 1 : 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      await rt.close();
    }
  }

  // === task cancel | task retry ===
  if (command === "task") {
    const [subcommand, taskId] = positional;
    if ((subcommand !== "cancel" && subcommand !== "retry") || !taskId) {
      io.stderr(
        `Usage: ${COMMAND} task <cancel|retry> <task-id> [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--no-resume] [--server <url>] [--token <key>] [--dir <dir>] [--json]\n`,
      );
      return 1;
    }

    const { serverUrl, serverHeaders } = resolveServer(flags);
    let rt: Runtime | undefined;
    try {
      const budget = parseBudgetFlags(flags);
      if (serverUrl) {
        const res = await requestServer(`${serverUrl}/api/tasks/${encodeURIComponent(taskId)}/${subcommand}`, {
          method: "POST",
          headers: serverHeaders(true),
          body: JSON.stringify(subcommand === "retry" && budget ? { budget } : {}),
        });
        const data = (await res.json()) as { task?: TaskRecord; error?: string };
        if (!data.task) throw new Error(data.error ?? `HTTP ${res.status}`);
        io.stdout(flags.json ? `${JSON.stringify(data, null, 2)}\n` : `Task ${taskId} status=${data.task.status}\n`);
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
          ? await orchestrator.stopTask(taskId)
          : await orchestrator.retryTask(taskId, { budget });
      const outcome: RunTaskOutcome =
        subcommand === "cancel" || flags["no-resume"]
          ? { task, openGates: [], scores: [], missingScores: [] }
          : await orchestrator.runUntilBlocked(taskId);
      io.stdout(flags.json ? `${JSON.stringify(outcome, null, 2)}\n` : formatOutcome(outcome));
      return outcome.task.status === "failed" ? 1 : 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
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
              `${g.id} | task=${g.taskId} | stage=${g.stageName} | gate=${g.gateName} | ${g.prompt}\n`,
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
        io.stderr(
          `Usage: ${COMMAND} gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--dir <dir>]\n`,
        );
        return 1;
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
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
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
          ? { task: (await rt.stateStore.getTask(answeredGate.taskId))!, openGates: [], scores: [], missingScores: [] }
          : await orchestrator.runUntilBlocked(answeredGate.taskId);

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
        return outcome.task.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        await rt.close();
      }
    }

    io.stderr(`Usage: ${COMMAND} gate <list|respond> ...\n`);
    return 1;
  }

  // === runs ===
  if (command === "admin-key") {
    let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
    try {
      rt = await bootstrapRuntime({
        factoryDir: resolveCliFactoryDir(flags, positional[0]),
        runtimePath: resolveRuntimeFlag(flags),
        defaultSandbox: "local",
        overrides: buildRuntimeOverrides(flags),
      });
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    try {
      if (resolveControlPlaneAuthConfig(rt.profile.auth).apiKeys.length > 0) {
        io.stderr("The server uses the keys you set, not one it made.\n");
        return 1;
      }
      const key = await readAdminKey(rt.stateStore);
      if (!key) {
        io.stderr("The server hasn't made an admin key. Set DEEPFACTORY_AUTH_ENABLED=true and restart it to get one.\n");
        return 1;
      }
      io.stdout(`${key}\n`);
      return 0;
    } finally {
      await rt.close();
    }
  }

  if (command === "runs") {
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
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    try {
      if (typeof flags.task === "string") {
        const task = await rt.stateStore.getTask(flags.task);
        if (!task) {
          io.stderr(`Task '${flags.task}' not found.\n`);
          return 1;
        }
        const runs = await rt.stateStore.listRunsForTask(task.id);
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

      const tasks = await rt.stateStore.listTasks(25);
      const summary = await Promise.all(
        tasks.map(async (t) => ({ task: t, runs: await rt.stateStore.listRunsForTask(t.id) })),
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
      io.stderr(`Usage: ${COMMAND} runners build [dir] [--registry <acr.azurecr.io>] [--push] [--dry-run] [--json]\n`);
      return 1;
    }

    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      io.stderr(`Cannot build runners for invalid factory at ${factoryDir}:\n`);
      for (const d of compiled.diagnostics) io.stderr(`${formatDiagnostic(d)}\n`);
      return 1;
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
            io.stderr(`${MISSING_DEFAULT_IMAGE}\n`);
            return 1;
          }
          dockerfile = dockerfile.replace(`FROM ${plan.baseImage}`, `FROM ${built}`);
        }
        const buildProc = Bun.spawnSync(["docker", "build", "-t", plan.tag, "-"], {
          stdin: new TextEncoder().encode(dockerfile),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (buildProc.exitCode !== 0) {
          io.stderr(
            `docker build failed for runner '${plan.name}': ${new TextDecoder().decode(buildProc.stderr)}\n`,
          );
          return 1;
        }
        if (shouldPush) {
          const pushProc = Bun.spawnSync(["docker", "push", plan.tag], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (pushProc.exitCode !== 0) {
            io.stderr(
              `docker push failed for '${plan.tag}': ${new TextDecoder().decode(pushProc.stderr)}\n`,
            );
            return 1;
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
      io.stderr(`Usage: ${COMMAND} trigger <automation-name> [dir] [--payload <json>]\n`);
      return 1;
    }
    const factoryDir = resolveCliFactoryDir(flags, positional[1]);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      io.stderr(`Cannot trigger invalid factory at ${factoryDir}:\n`);
      for (const d of compiled.diagnostics) io.stderr(`${formatDiagnostic(d)}\n`);
      return 1;
    }

    let payload: Record<string, unknown> = {};
    if (typeof flags.payload === "string") {
      try {
        payload = JSON.parse(flags.payload) as Record<string, unknown>;
      } catch {
        io.stderr("Invalid JSON passed to --payload.\n");
        return 1;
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
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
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
      return status === "failed" ? 1 : 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      await rt.close();
    }
  }

  // === serve / start ===
  if (command === "serve" || command === "start") {
    const factoryDir = resolveCliFactoryDir(flags, positional[0]);
    const isStart = command === "start";
    if (!existsSync(join(factoryDir, "factory.yaml"))) {
      io.stderr(
        `No factory.yaml found in ${factoryDir}.\n` +
          `Run this from a repository with a factory/ folder, or point to one:\n` +
          `  ${COMMAND} ${command} examples/sample-factory --harness mock --sandbox local\n`,
      );
      return 1;
    }
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      io.stderr(`Cannot serve invalid factory at ${factoryDir}:\n`);
      for (const d of compiled.diagnostics) {
        io.stderr(`${formatDiagnostic(d)}\n`);
      }
      return 1;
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
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }

    const eventBus = new ControlPlaneEventBus();
    const runEngine = new CloudAgentRunEngine({
      limits: rt.profile.limits,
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
          ...(meta.taskId ? { taskId: meta.taskId } : {}),
          runId,
          seq: meta.seq,
          payload: meta.taskId ? { event, runId, stageName: meta.stageName } : event,
        });
      },
      onRunUpdated: (run) => {
        eventBus.publish({
          type: "run_updated",
          runId: run.id,
          ...(run.workspaceId ? { workspaceId: run.workspaceId } : {}),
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
      maxSteps: rt.maxBlueprintSteps,
      blueprintForeman: rt.blueprintForeman,
      maxForemanTurns: rt.maxForemanTurns,
      evaluator: rt.evaluator,
      scorerEngine: rt.scorerEngine,
      notifiers: rt.notifiers,
      leaseTtlMs: rt.workerConfig.leaseTtlMs,
      coordinatorDebounceMs: rt.profile.coordinator?.debounceMs,
      onEvent: (taskId, event, meta) => {
        eventBus.publish({ type: "event", taskId, runId: meta.runId, payload: { event, ...meta } });
        if (event.kind !== "gate_opened") return;
        // Other parallel stages may keep the task busy for a long time before it waits.
        void rt.stateStore
          .getGate(event.gateId)
          .then((gate) => gate && eventBus.publish({ type: "gate_opened", taskId, payload: gate }))
          .catch(() => {});
      },
    });

    const workerPool = new RunWorkerPool({
      engine: runEngine,
      stateStore: rt.stateStore,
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
              type: "workspace_message_updated",
              workspaceId: message.workspaceId,
              seq: message.seq,
              payload: message,
            });
          },
          onProjectTaskUpdated: (task, action) => {
            eventBus.publish({
              type: "project_task_updated",
              workspaceId: task.workspaceId,
              payload: buildProjectTaskUpdatedPayload(task, action),
            });
          },
          onProjectDocumentUpdated: (doc, action) => {
            eventBus.publish({
              type: "project_document_updated",
              workspaceId: doc.workspaceId,
              payload: buildProjectDocumentUpdatedPayload(doc, action),
            });
          },
          onUserQuestionOpened: (question) => {
            eventBus.publish({
              type: "question_opened",
              ...(question.taskId ? { taskId: question.taskId } : {}),
              ...(question.runId ? { runId: question.runId } : {}),
              ...(question.workspaceId ? { workspaceId: question.workspaceId } : {}),
              payload: question,
            });
          },
          onTaskStarted: (taskId) => {
            void orchestrator
              .runUntilBlocked(taskId)
              .then((outcome) => {
                const wsMeta = outcome.task.workspaceId
                  ? { workspaceId: outcome.task.workspaceId }
                  : {};
                eventBus.publish({
                  type: "task_updated",
                  taskId: outcome.task.id,
                  ...wsMeta,
                  payload: outcome.task,
                });
                for (const gate of outcome.openGates) {
                  eventBus.publish({
                    type: "gate_opened",
                    taskId: outcome.task.id,
                    ...wsMeta,
                    payload: gate,
                  });
                }
                if (outcome.scores.length + outcome.missingScores.length > 0) {
                  eventBus.publish({
                    type: "scores_updated",
                    taskId: outcome.task.id,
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
              .getWorkspace(workspace.id)
              .then((latest) => {
                if (latest) {
                  eventBus.publish({
                    type: "workspace_updated",
                    workspaceId: latest.id,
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
      coordinatorLoop,
      enableWorker,
      enableCoordinator,
      maxActiveChildrenPerWorkspace: rt.profile.coordinator?.maxActiveChildrenPerWorkspace,
      maxDailySpendUsd: rt.profile.coordinator?.maxDailySpendUsd,
      workspaceStoreQuotas: rt.profile.coordinator?.store,
      mcpTokenSecret: rt.profile.server?.mcpTokenSecret ?? process.env.DEEPFACTORY_MCP_SECRET,
      mcpControlPlaneUrl: rt.profile.server?.internalUrl ?? process.env.DEEPFACTORY_INTERNAL_URL,
      auth: signIn.auth,
      signInNotSetUp: signIn.notSetUp,
      secretProvider: rt.secretProvider,
      providerCredentials: rt.providerCredentials,
      repoFactories: rt.repoFactories,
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
        ...(staticDir ? [`  Web UI:    ${isWebAppInFile ? "included" : staticDir}`] : ["  Web UI:    not built — run `bun run build:web` then restart (API-only for now)"]),
        ...(isStart
          ? [
              "",
              "Next steps:",
              `  Open:    http://${server.hostname}:${server.port}`,
              `  Docs:    http://${server.hostname}:${server.port}/docs`,
              ...(signIn.auth.enabled ? [`  Sign in: ${COMMAND} admin-key prints the first-run admin key`] : []),
              `  Run:     ${COMMAND} run "Smoke test"${positional[0] ? ` ${positional[0]}` : ""} --harness mock --sandbox local`,
              "  Stop:    Ctrl-C",
            ]
          : []),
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
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    try {
      const taskIds =
        typeof flags.task === "string"
          ? [flags.task]
          : (await rt.stateStore.listTasks(25)).map((t) => t.id);

      const allScores = [];
      const missingLines = [];
      for (const tid of taskIds) {
        allScores.push(...(await rt.stateStore.listScoresForTask(tid)));
        for (const s of await rt.stateStore.listMissingScores({ taskId: tid })) {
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
            `[${s.passed ? "PASS" : "FAIL"}] task=${s.taskId} | scorer=${s.scorerName} | stage=${s.stageName ?? "task"} | label=${s.label} (${s.score}) — ${s.rationale}\n`,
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
  const factoryDisplay =
    positional[0] ??
    (typeof flags.factory === "string" ? flags.factory : typeof flags.dir === "string" ? flags.dir : "");
  const factoryExample = factoryDisplay ? ` ${factoryDisplay}` : "";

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
      return result.ok ? 0 : 1;
    }

    if (!result.ok) {
      io.stderr(`Validation failed for ${targetDir}:\n`);
      for (const d of result.diagnostics) {
        io.stderr(`${formatDiagnostic(d)}\n`);
      }
      return 1;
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
    io.stdout(
      [
        "",
        "Next steps:",
        `  ${COMMAND} inspect${factoryExample}                 # see resolved workers, stages, and runners`,
        `  ${COMMAND} start${factoryExample} --sandbox local   # serve the Control Plane locally`,
        `  ${COMMAND} run "Smoke test"${factoryExample} --harness mock --sandbox local`,
        "",
      ].join("\n") + "\n",
    );
    return 0;
  }

  if (command === "inspect") {
    const result = compileFactory(targetDir);
    if (!result.ok) {
      io.stderr(`Cannot inspect invalid factory at ${targetDir}:\n`);
      for (const d of result.diagnostics) {
        io.stderr(`${formatDiagnostic(d)}\n`);
      }
      return 1;
    }

    const workerFlag = typeof flags.worker === "string" ? flags.worker : undefined;
    if (workerFlag) {
      const worker = result.factory.workers[workerFlag];
      if (!worker) {
        io.stderr(`Unknown worker '${workerFlag}'. Available: ${Object.keys(result.factory.workers).join(", ")}\n`);
        return 1;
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
      { name: "node", ...checkCommandExists("node", ["--version"]) },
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
    const missing = checks.filter((c) => !c.ok);
    if (missing.length > 0) {
      if (missing.some((c) => c.name.startsWith("secret:"))) {
        io.stdout("\nAdd missing secrets to .env.secrets, your environment, or Settings → Providers.\n");
      }
      if (missing.some((c) => c.name === "node")) {
        io.stdout("Node.js >= 22 is needed to build the Web UI with `bun run build:web`.\n");
      }
      if (missing.some((c) => c.name === "docker")) {
        io.stdout(`No Docker? Keep going with the local sandbox: ${COMMAND} start${factoryExample} --sandbox local\n`);
      }
      if (missing.some((c) => c.name === "factory-spec")) {
        io.stdout(`Fix the factory errors shown by: ${COMMAND} validate${factoryExample}\n`);
      }
    }
    return 0;
  }

  const suggestion = suggestCommand(command);
  io.stderr(
    `Unknown command '${command}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}\n` +
      `Run '${COMMAND} --help' for usage, or '${COMMAND} help <command>' for details.\n`,
  );
  return 1;
}
