import packageJson from "../package.json";
import type { CliIo } from "./cli.ts";
import { AGENT_EXIT_CODES, CliError, type ExitMode, type FailureKind } from "./cli-error.ts";
import { COMMON_OUTPUT_HELP, COMMAND_HELP } from "./help.ts";
import { COMMAND } from "./names.ts";
import { isJsonOutput } from "./output.ts";
import { SETUP_AGENTS, setupAgentTargets, SKILL_NAME } from "./setup.ts";

const GROUP_ORDER = [
  "remote",
  "factory",
  "schedule",
  "task",
  "runs",
  "blueprint",
  "library",
  "gate",
  "inbox",
  "api",
  "setup",
  "docs",
  "validate",
  "inspect",
  "doctor",
  "secrets",
  "send",
  "follow",
  "approve",
  "revise",
  "reply",
  "stop",
  "list",
  "open",
  "agent",
  "run",
  "benchmark",
  "scores",
  "trigger",
  "runners",
  "serve",
] as const;

const CANONICAL_EXAMPLES = [
  `${COMMAND} remote add local http://localhost:4310`,
  `${COMMAND} factory list --format json`,
  `${COMMAND} factory status --factory docs --format json`,
  `${COMMAND} inbox --factory docs --format json`,
  `${COMMAND} task create "Fix retries" --factory docs`,
  `${COMMAND} schedule create --factory docs --name nightly --cron "0 2 * * *" --prompt "Audit docs"`,
  `${COMMAND} task start DF-1 --factory docs --kind blueprint`,
  `${COMMAND} task create "Audit retry handling" --factory docs --start --kind agent --worker implementer`,
  `${COMMAND} runs list --factory docs --task DF-1 --format json`,
  `${COMMAND} runs follow <run-id>`,
  `${COMMAND} runs show <run-id> --format json`,
  `${COMMAND} runs diff <run-id>`,
  `${COMMAND} library put MEMORY.md --factory docs --content "# Memory v1" --summary "initial"`,
  `${COMMAND} library get MEMORY.md --factory docs`,
  `${COMMAND} library rollback MEMORY.md --factory docs --to 1 --summary "restore v1"`,
  `${COMMAND} gate list --factory docs --status open --format json`,
  `${COMMAND} gate respond <gate-id> --factory docs --answer approved --note "Looks good"`,
  `${COMMAND} api GET /api/v1/factories/<id>/tasks`,
  `${COMMAND} docs agents --format json`,
  `${COMMAND} setup --agent pi --project --dry-run`,
] as const;

const EXIT_CODE_GUIDE: Array<{ kind: "success" | FailureKind; code: number; meaning: string }> = [
  { kind: "success", code: 0, meaning: "Success" },
  { kind: "bad_input", code: AGENT_EXIT_CODES.bad_input, meaning: "Bad input / usage / validation" },
  { kind: "auth", code: AGENT_EXIT_CODES.auth, meaning: "Auth / permission (scope, role, gate denial)" },
  { kind: "not_found", code: AGENT_EXIT_CODES.not_found, meaning: "Not found" },
  { kind: "conflict", code: AGENT_EXIT_CODES.conflict, meaning: "Conflict (version/state/idempotency)" },
  { kind: "timeout", code: AGENT_EXIT_CODES.timeout, meaning: "Timeout" },
  { kind: "unavailable", code: AGENT_EXIT_CODES.unavailable, meaning: "Server unavailable / network" },
  { kind: "rate_limited", code: AGENT_EXIT_CODES.rate_limited, meaning: "Rate limited" },
  { kind: "approval_required", code: AGENT_EXIT_CODES.approval_required, meaning: "Needs human approval (gate, no TTY)" },
  { kind: "work_failed", code: AGENT_EXIT_CODES.work_failed, meaning: "Work failed or cancelled" },
];

function orderedGroupNames(): string[] {
  const known = new Set(Object.keys(COMMAND_HELP));
  const ordered: string[] = [];
  for (const name of GROUP_ORDER) {
    if (known.has(name)) {
      ordered.push(name);
      known.delete(name);
    }
  }
  ordered.push(...known);
  return ordered;
}

export function agentsReference() {
  const commandGroups = orderedGroupNames().map((name) => {
    const help = COMMAND_HELP[name]!;
    return {
      group: name,
      name: `${COMMAND} ${name}`,
      description: help.description,
      usage: [...help.usage],
      flags: (help.flags ?? []).map(([flag, description]) => ({ flag, description })),
      ...(help.examples?.length ? { examples: [...help.examples] } : {}),
    };
  });
  return {
    command: COMMAND,
    name: "DeepFactory",
    version: packageJson.version,
    generatedFrom: `${COMMAND} ${packageJson.version}`,
    skill: {
      name: SKILL_NAME,
      source: ".agents/skills/deepfactory-coordinator/SKILL.md",
      setupCommand: `${COMMAND} setup`,
    },
    connect: {
      server:
        `${COMMAND} remote add <name> <address>, or set DEEPFACTORY_SERVER_URL and DEEPFACTORY_API_TOKEN`,
      credentials:
        "Use a factory-scoped manager key for agent work; owner/approver are human/trusted roles; global admin/operator only for server settings. Never print keys.",
      factory:
        `--factory <id|name> > DEEPFACTORY_FACTORY > sole accessible factory; discover with ${COMMAND} factory list/show`,
      exitCodesMode: "DEEPFACTORY_EXIT_CODES=agent or --exit-codes=agent",
    },
    output: {
      json: "--format json (alias --json); lists emit arrays, details/mutations objects; stdout is pure data, stderr carries notices/errors",
      jq: `--jq <expr> filters JSON (. / .foo.bar / .[] / .[0] / | / select(...) / {id,status}); typed errors preserve JSON on stderr`,
      pagination: `--limit <n> and --cursor <token>; stderr notice more_results with nextCursor while stdout stays pure`,
      idempotency:
        "--idempotency-key <key> or DEEPFACTORY_IDEMPOTENCY_KEY; create/start/write commands generate one and name it on ambiguous failures",
      destructive:
        "task delete and library delete require --yes in non-TTY after explicit user consent; piped y is never consent",
    },
    exitCodeMode: "agent",
    exitCodes: EXIT_CODE_GUIDE,
    globalFlags: [...COMMON_OUTPUT_HELP],
    commandGroups,
    examples: [...CANONICAL_EXAMPLES],
    setup: {
      command: `${COMMAND} setup [--agent <name>]... [--project|--global] [--dry-run] [--force] [--json]`,
      supportedAgents: SETUP_AGENTS.map((agent) => agent.name),
      targets: setupAgentTargets(),
      hintSuppression: "DEEPFACTORY_NO_SETUP_HINT=1",
      behavior: [
        "Detects coding-agent project/global environments unless --agent is passed.",
        "Default scope: project inside a git repo, otherwise global.",
        "Identical installed skill is up to date; differing skills require --force.",
        "Writes only deepfactory-coordinator/SKILL.md atomically; never writes keys, config, or AGENTS.md.",
      ],
    },
  };
}

function renderText(reference: ReturnType<typeof agentsReference>): string {
  const lines: string[] = [];
  lines.push(`# DeepFactory agent CLI reference — ${COMMAND} ${reference.version}`);
  lines.push("");
  lines.push("Generated from the installed CLI version. Use this with the DeepFactory coordinator skill:");
  lines.push(`  ${COMMAND} setup [--agent <claude-code|cursor|codex|pi>]... [--project|--global] [--dry-run] [--force] [--json]`);
  lines.push("");
  lines.push("## Connect & scope");
  lines.push(`- Server: ${reference.connect.server}`);
  lines.push(`- Credentials: ${reference.connect.credentials}`);
  lines.push(`- Factory selection: ${reference.connect.factory}`);
  lines.push(`- Typed exits: ${reference.connect.exitCodesMode}`);
  lines.push(`- Factory-scoped manager keys normally manage Tasks, Runs, and Library, and cannot answer human gates.`);
  lines.push("- Gates are human-only: never self-approve; summarize the prompt/expectedOutputs and ask the user (owner/approver key or UI).");
  lines.push("");
  lines.push("## Output & retry conventions");
  lines.push(`- JSON: ${reference.output.json}`);
  lines.push(`- jq: ${reference.output.jq}`);
  lines.push(`- Pagination: ${reference.output.pagination}`);
  lines.push(`- Retries: ${reference.output.idempotency}`);
  lines.push(`- Destructive actions: ${reference.output.destructive}`);
  lines.push("");
  lines.push("## Exit codes (agent mode)");
  lines.push("| Code | Meaning |");
  lines.push("| --- | --- |");
  for (const entry of reference.exitCodes) lines.push(`| ${entry.code} | ${entry.meaning} |`);
  lines.push("");
  lines.push(...reference.globalFlags);
  lines.push("");
  lines.push("## Command groups");
  for (const group of reference.commandGroups) {
    lines.push("");
    lines.push(`### ${group.name}`);
    lines.push(group.description);
    lines.push("");
    lines.push("Usage:");
    lines.push(...group.usage.map((line) => `  ${line}`));
    if (group.flags.length > 0) {
      lines.push("");
      lines.push("Flags:");
      for (const flag of group.flags) lines.push(`  ${flag.flag.padEnd(26)} ${flag.description}`);
    }
    if (group.examples?.length) {
      lines.push("");
      lines.push("Examples:");
      lines.push(...group.examples.map((line) => `  ${line}`));
    }
  }
  lines.push("");
  lines.push("## Canonical examples");
  for (const example of reference.examples) lines.push(`  ${example}`);
  lines.push("");
  lines.push("## Setup instructions");
  lines.push(`  ${reference.setup.command}`);
  lines.push("");
  lines.push("Supported targets:");
  for (const target of reference.setup.targets) {
    lines.push(`  ${target.agent.padEnd(12)} project: ${target.project} | global: ${target.global}`);
  }
  lines.push("");
  for (const note of reference.setup.behavior) lines.push(`- ${note}`);
  lines.push(`- Suppress the runtime setup hint with ${reference.setup.hintSuppression}.`);
  lines.push("");
  lines.push("Read server docs at /llms.txt or /llms-full.txt; use `deepfactory api info [operation]` for REST fallback.");
  lines.push("");
  return lines.join("\n");
}

export function runDocsCommand(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
  _exitMode: ExitMode,
): number {
  const [subcommand, ...rest] = positional;
  if (subcommand !== "agents" || rest.length > 0) {
    throw new CliError(
      `Usage: ${COMMAND} docs agents [--format text|markdown|json] [--jq <expr>]`,
      1,
      "bad_input",
    );
  }
  const reference = agentsReference();
  if (isJsonOutput(flags)) {
    io.stdout(`${JSON.stringify(reference, null, 2)}\n`);
    return 0;
  }
  io.stdout(renderText(reference));
  return 0;
}
