import { COMMAND } from "./names.ts";

export interface CommandHelp {
  summary: string;
  usage: string[];
  flags?: Array<[string, string]>;
  examples?: string[];
  next?: string[];
}

/**
 * The commands that are shown in `--help`. Also used to suggest the closest command when someone
 * makes a typo.
 */
export const TOP_LEVEL_COMMANDS = [
  "start",
  "serve",
  "validate",
  "inspect",
  "doctor",
  "run",
  "agent",
  "send",
  "follow",
  "approve",
  "revise",
  "reply",
  "stop",
  "list",
  "open",
  "remote",
  "task",
  "gate",
  "runs",
  "scores",
  "secrets",
  "trigger",
  "runners",
  "benchmark",
  "admin-key",
  "help",
] as const;

const COMMAND_HELP: Record<string, CommandHelp> = {
  start: {
    summary: "Start the local Control Plane in one step",
    usage: [
      "start [dir] [--port 4310] [--host 127.0.0.1] [--sandbox local|docker] [--harness auto|mock|claude-code|codex|opencode|gemini-cli|pi]",
    ],
    flags: [
      ["--port <num>", "Listen port (default 4310)"],
      ["--host <addr>", "Bind address (default 127.0.0.1)"],
      ["--harness <name>", "Force a harness for every worker (auto falls back to mock with no provider key)"],
      ["--sandbox <kind>", "local (default) or docker"],
      ["--runtime <path>", "Use a runtime.yaml profile"],
      ["--web-dir <dir>", "Serve the static UI from another directory (defaults to apps/web/out)"],
    ],
    examples: [
      `${COMMAND} start`,
      `${COMMAND} start examples/sample-factory --harness mock --sandbox local`,
    ],
    next: [
      `Run a smoke test in another terminal: bun run run:sample:mock`,
      `Show the admin key: ${COMMAND} admin-key`,
    ],
  },
  serve: {
    summary: "Serve the Control Plane API, worker pool, and static Web UI",
    usage: [
      "serve [dir] [--port 4310] [--host 127.0.0.1] [--web-dir <dir>] [--runtime <runtime.yaml>] [--harness <name>] [--sandbox <kind>]",
    ],
    flags: [
      ["--host <addr>", "Bind address (default 127.0.0.1 locally, 0.0.0.0 in Docker)"],
      ["--port <num>", "Listen port (default 4310)"],
      ["--web-dir <dir>", "Static Next.js export directory (defaults to apps/web/out)"],
      ["--runtime <path>", "Path to runtime.yaml"],
      ["--harness <name>", "Override default harness (auto, mock, claude-code, codex, opencode, gemini-cli, pi)"],
      ["--sandbox <kind>", "Override sandbox provider (docker, local, azure-aca-sessions, computesdk)"],
    ],
    examples: [
      `${COMMAND} serve`,
      `${COMMAND} serve examples/sample-factory --harness mock --sandbox local`,
    ],
    next: [
      `For a local-first shortcut, use: ${COMMAND} start`,
      `Check prerequisites first: ${COMMAND} doctor`,
    ],
  },
  validate: {
    summary: "Validate a factory tree against Open Factory Spec v0.2.0",
    usage: [
      "validate [dir] [--json]",
      "validate [server-dir] --repo <owner/name> [--branch <name>] [--forge github|gitlab|azure-devops] [--runtime <runtime.yaml>] [--json]",
    ],
    flags: [
      ["--json", "Print machine-readable counts and diagnostics"],
      ["--repo <owner/name>", "Check a repo's own factory/ folder without running it"],
      ["--branch <name>", "Branch to read for --repo"],
      ["--forge <name>", "github (default), gitlab, or azure-devops"],
      ["--runtime <path>", "Server runtime profile to check against"],
    ],
    examples: [
      `${COMMAND} validate examples/sample-factory`,
      `${COMMAND} validate examples/sample-factory --json`,
    ],
    next: [
      `Inspect the resolved factory: ${COMMAND} inspect examples/sample-factory`,
      `Start it locally: ${COMMAND} start examples/sample-factory --harness mock --sandbox local`,
    ],
  },
  inspect: {
    summary: "Print the compiled factory IR after inheritance and runner hashes",
    usage: ["inspect [dir] [--worker <name>] [--json]"],
    flags: [
      ["--worker <name>", "Show one worker's effective configuration"],
      ["--json", "Print the full compiled IR as JSON"],
    ],
    examples: [
      `${COMMAND} inspect examples/sample-factory`,
      `${COMMAND} inspect examples/sample-factory --worker implementer`,
    ],
    next: [`Check local prerequisites: ${COMMAND} doctor examples/sample-factory`],
  },
  doctor: {
    summary: "Check local binaries, factory validity, secrets, and runtime profile",
    usage: ["doctor [dir] [--runtime <runtime.yaml>]"],
    flags: [["--runtime <path>", "Also validate a runtime.yaml profile"]],
    examples: [`${COMMAND} doctor examples/sample-factory --runtime examples/runtime.local.yaml`],
    next: [`Start the local Control Plane: ${COMMAND} start`],
  },
  run: {
    summary: "Run a Blueprint task or worker on this machine",
    usage: [
      "run <prompt> [dir] [--worker <name>] [--start-stage <name>] [--harness <h>] [--sandbox <kind>] [--json]",
    ],
    flags: [
      ["--worker <name>", "Run a single worker instead of the Blueprint"],
      ["--start-stage <name>", "Start the Blueprint at a specific stage"],
      ["--harness <name>", "auto, claude-code, codex, opencode, gemini-cli, pi, mock"],
      ["--sandbox <kind>", "docker, local, azure-aca-sessions"],
      ["--max-task-tokens <n>", "Token cap for this task"],
      ["--max-task-cost-usd <n>", "USD cap for this task"],
    ],
    examples: [
      `${COMMAND} run "Add database schema migration" examples/sample-factory --harness mock --sandbox local`,
      `${COMMAND} run "Smoke test" examples/sample-factory --worker implementer --harness mock --sandbox local`,
    ],
    next: [
      `List open gates: ${COMMAND} gate list examples/sample-factory`,
      `Watch a server run instead: ${COMMAND} agent run "<prompt>" --server http://127.0.0.1:4310`,
    ],
  },
  agent: {
    summary: "Launch and manage Cloud Agent Runs",
    usage: [
      "agent <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...",
    ],
    examples: [
      `${COMMAND} agent run "Audit retry handling" examples/sample-factory --repo acme-eng/payments-api --harness mock --sandbox local`,
      `${COMMAND} agent list examples/sample-factory`,
    ],
    next: [`Run \`${COMMAND} help agent run\` for the launch flags.`],
  },
  "agent run": {
    summary: "Launch a Cloud Agent Run",
    usage: [
      'agent run "<prompt>" [dir] [--repo owner/name|url|path] [--branch main] [--pr] [--harness <h>] [--sandbox <kind>] [--server <url>] [--detach] [--json]',
    ],
    flags: [
      ["--repo <target>", "Repository owner/name, clone URL, or local path"],
      ["--branch <name>", "Base branch"],
      ["--pr", "Open a draft pull request when the run finishes"],
      ["--harness <name>", "auto, claude-code, codex, opencode, gemini-cli, pi, mock"],
      ["--sandbox <kind>", "docker, local, azure-aca-sessions"],
      ["--server <url>", "Send to a server instead of running locally"],
      ["--detach", "Return right after queueing the run"],
    ],
    examples: [
      `${COMMAND} agent run "Audit retry handling" examples/sample-factory --harness mock --sandbox local`,
      `${COMMAND} agent run "Fix login" --repo acme-eng/payments-api --server http://127.0.0.1:4310`,
    ],
    next: [
      `Show logs: ${COMMAND} agent logs <run-id>`,
      `Show the diff: ${COMMAND} agent diff <run-id>`,
    ],
  },
  "agent list": {
    summary: "List standalone Cloud Agent Runs",
    usage: ["agent list [dir] [--status <csv>] [--limit <n>] [--server <url>] [--json]"],
    examples: [`${COMMAND} agent list examples/sample-factory`],
  },
  "agent logs": {
    summary: "Print a run's stored events",
    usage: ["agent logs <run-id> [dir] [--server <url>] [--json]"],
    examples: [`${COMMAND} agent logs <run-id> examples/sample-factory`],
  },
  "agent diff": {
    summary: "Print the workspace diff captured for a run",
    usage: ["agent diff <run-id> [dir] [--server <url>] [--json]"],
    examples: [`${COMMAND} agent diff <run-id> examples/sample-factory`],
  },
  "agent followup": {
    summary: "Send another turn to an existing run",
    usage: ['agent followup <run-id> "<message>" [dir] [--server <url>] [--detach] [--json]'],
    examples: [`${COMMAND} agent followup <run-id> "Add regression tests" examples/sample-factory`],
  },
  "agent cancel": {
    summary: "Cancel an active Cloud Agent Run",
    usage: ["agent cancel <run-id> [dir] [--server <url>] [--json]"],
    examples: [`${COMMAND} agent cancel <run-id> examples/sample-factory`],
  },
  "agent score": {
    summary: "Score a completed run",
    usage: ["agent score <run-id> [dir] [--scorer <slug>] [--server <url>] [--json]"],
    examples: [`${COMMAND} agent score <run-id> examples/sample-factory --scorer implementation-quality`],
  },
  "agent spawn": {
    summary: "Spawn a child run from a parent run",
    usage: ['agent spawn <parent-run-id> "<prompt>" [dir] [--worker <name>] [--harness <h>] [--detach] [--server <url>] [--json]'],
    examples: [`${COMMAND} agent spawn <parent-run-id> "Write integration tests" examples/sample-factory`],
  },
  "agent mailbox": {
    summary: "Read or write a run's mailbox",
    usage: ['agent mailbox <run-id> [dir] [--to <target-run-id> "<message>"] [--server <url>] [--json]'],
    examples: [`${COMMAND} agent mailbox <run-id> examples/sample-factory`],
  },
  task: {
    summary: "Cancel or retry a Blueprint task",
    usage: [
      "task cancel <task-id> [--server <url>] [--token <key>] [--dir <dir>] [--json]",
      "task retry <task-id> [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--no-resume] [--server <url>] [--token <key>] [--dir <dir>] [--json]",
    ],
    examples: [`${COMMAND} task cancel <task-id> --server http://127.0.0.1:4310`],
  },
  gate: {
    summary: "List or answer human approval gates",
    usage: [
      "gate list [dir] [--runtime <runtime.yaml>] [--db <path>] [--json]",
      'gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--no-resume] [--runtime <runtime.yaml>] [--harness ...] [--sandbox ...] [--dir <dir>] [--db <path>] [--artifacts <dir>] [--json]',
    ],
    examples: [
      `${COMMAND} gate list examples/sample-factory`,
      `${COMMAND} gate respond <gate-id> --answer approved --harness mock --sandbox local`,
    ],
  },
  "gate list": {
    summary: "List open human gates",
    usage: ["gate list [dir] [--runtime <runtime.yaml>] [--db <path>] [--json]"],
    examples: [`${COMMAND} gate list examples/sample-factory`],
  },
  "gate respond": {
    summary: "Answer a human gate",
    usage: ['gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--harness <h>] [--sandbox <kind>] [--json]'],
    flags: [
      ["--answer <val>", "The answer the gate expects (for example approved or revise)"],
      ["--note <text>", "Optional note saved with the answer"],
      ["--no-resume", "Record the answer without resuming the task"],
    ],
    examples: [`${COMMAND} gate respond <gate-id> --answer approved --note "Ship it"`],
  },
  runs: {
    summary: "Inspect persisted Blueprint tasks and stage runs",
    usage: ["runs [dir] [--task <id>] [--runtime <runtime.yaml>] [--db <path>] [--json]"],
    examples: [`${COMMAND} runs examples/sample-factory --task <task-id>`],
  },
  scores: {
    summary: "Inspect persisted scorer evaluations",
    usage: ["scores [dir] [--task <id>] [--runtime <runtime.yaml>] [--db <path>] [--json]"],
    examples: [`${COMMAND} scores examples/sample-factory --task <task-id>`],
  },
  secrets: {
    summary: "Give a repo's own factory a secret, list names, or remove one",
    usage: ["secrets <set|list|remove> <owner/name> [NAME] [--forge <name>] [--dir <dir>] [--runtime <runtime.yaml>] [--json]"],
    examples: [
      `${COMMAND} secrets list acme/shop`,
      `printf %s "$TOKEN" | ${COMMAND} secrets set acme/shop NPM_READ_TOKEN`,
    ],
  },
  trigger: {
    summary: "Dispatch a named automation",
    usage: ["trigger <automation-name> [dir] [--payload <json>] [--runtime <runtime.yaml>] [--harness <h>] [--sandbox <kind>] [--json]"],
    examples: [`${COMMAND} trigger issue-intake examples/sample-factory --payload '{"issue":{"number":7}}'`],
  },
  runners: {
    summary: "Plan or build derived runner images",
    usage: ["runners build [dir] [--registry <acr.azurecr.io>] [--push] [--dry-run] [--json]"],
    examples: [`${COMMAND} runners build examples/sample-factory --registry acme.azurecr.io --push --dry-run`],
  },
  benchmark: {
    summary: "List or run benchmark suites",
    usage: ["benchmark <list|run> [suite] [dir] [--harness <h>] [--sandbox <kind>] [--json]"],
    examples: [
      `${COMMAND} benchmark list examples/sample-factory`,
      `${COMMAND} benchmark run <suite-slug> examples/sample-factory --harness mock --sandbox local`,
    ],
  },
  "admin-key": {
    summary: "Show the admin key the server made on its first start",
    usage: ["admin-key [dir] [--runtime <runtime.yaml>] [--db <path>]"],
    examples: [`${COMMAND} admin-key`],
  },
  remote: {
    summary: "Connect this repo to one or more DeepFactory servers",
    usage: [
      "remote [list] [--json]",
      "remote add <name> <address> [--global] [--key-stdin]",
      "remote add <name> [--global] [--key-stdin]",
      "remote use|login|remove <name> [--global]",
    ],
    examples: [
      `${COMMAND} remote add local http://localhost:4310`,
      `${COMMAND} remote`,
    ],
    next: [`Send work: ${COMMAND} send "Fix the login page"`],
  },
  send: {
    summary: "Send work on this repo to a server, and watch it",
    usage: ['send "<what to do>" [--branch <name>] [--no-pr] [--pushed-only] [--detach] [--wait] [--remote <name>] [--json]'],
    examples: [`${COMMAND} send "Fix the login page"`],
    next: [`Answer a gate: ${COMMAND} approve`, `Ask for changes: ${COMMAND} revise "<what to change>"`],
  },
  follow: {
    summary: "Watch work that was already sent",
    usage: ["follow [id] [--wait] [--remote <name>] [--json]"],
    examples: [`${COMMAND} follow`],
  },
  approve: {
    summary: "Approve what's waiting for you",
    usage: ['approve [id] [--stage <name>] [--note "<text>"] [--remote <name>] [--json]'],
    examples: [`${COMMAND} approve`, `${COMMAND} approve --note "Looks good"`],
  },
  revise: {
    summary: "Ask for changes instead of approving",
    usage: ['revise "<what to change>" [id] [--stage <name>] [--remote <name>] [--json]'],
    examples: [`${COMMAND} revise "Keep the old API working"`],
  },
  reply: {
    summary: "Tell the agent something while it works",
    usage: ['reply "<message>" [id] [--stage <name>] [--remote <name>] [--json]'],
    examples: [`${COMMAND} reply "Also update the changelog"`],
  },
  stop: {
    summary: "Stop the work",
    usage: ["stop [id] [--remote <name>] [--json]"],
    examples: [`${COMMAND} stop`],
  },
  list: {
    summary: "List this repo's work",
    usage: ["list [--all] [--limit <n>] [--remote <name>] [--json]"],
    examples: [`${COMMAND} list`, `${COMMAND} list --all`],
  },
  open: {
    summary: "Open the web chat in a browser and print its link",
    usage: ["open [id] [--remote <name>]"],
    examples: [`${COMMAND} open`],
  },
  help: {
    summary: "Show help for a command",
    usage: ["help [command]"],
    examples: [`${COMMAND} help start`, `${COMMAND} help agent run`],
  },
};

export function helpTopicFor(command: string, args: string[] = []): string {
  const subcommand = args.find((arg) => !arg.startsWith("-"));
  if (subcommand && COMMAND_HELP[`${command} ${subcommand}`]) return `${command} ${subcommand}`;
  return command;
}

/** Renders `deepfactory help <topic>` and `deepfactory <topic> --help`, or undefined for an unknown topic. */
export function renderCommandHelp(topic: string): string | undefined {
  const key = topic.trim().toLowerCase().replace(/\s+/g, " ");
  const help = COMMAND_HELP[key];
  if (!help) return undefined;
  const lines = [`${COMMAND} ${key} — ${help.summary}`, "", "Usage:"];
  for (const usage of help.usage) lines.push(`  ${COMMAND} ${usage}`);
  if (help.flags?.length) {
    lines.push("", "Flags:");
    const width = Math.max(...help.flags.map(([flag]) => flag.length));
    for (const [flag, description] of help.flags) {
      lines.push(`  ${flag.padEnd(width)}  ${description}`);
    }
  }
  if (help.examples?.length) {
    lines.push("", "Examples:");
    for (const example of help.examples) lines.push(`  ${example}`);
  }
  if (help.next?.length) {
    lines.push("", "Next:");
    for (const next of help.next) lines.push(`  ${next}`);
  }
  return lines.join("\n") + "\n";
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      previous[j] = Math.min(previous[j]! + 1, previous[j - 1]! + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return previous[b.length]!;
}

/** The closest command name for a typo, or undefined when nothing is close. */
export function suggestCommand(
  input: string,
  candidates: readonly string[] = TOP_LEVEL_COMMANDS,
): string | undefined {
  const typed = input.trim().toLowerCase();
  if (!typed) return undefined;
  const limit = typed.length <= 2 ? 1 : typed.length <= 5 ? 2 : 3;
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    if (name === typed) return undefined;
    const distance = editDistance(typed, name);
    if (distance <= limit && (!best || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}
