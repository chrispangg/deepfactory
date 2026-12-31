import type { CliIo } from "./cli.ts";
import { COMMAND } from "./names.ts";

const COMMON_OUTPUT_HELP = [
  "Global flags:",
  "  --format text|json        Machine-readable output (--json is an alias for --format json)",
  "  --jq <expr>               Filter JSON output (. / .foo / .foo.bar / .[0] / .[] / | / select(.x == \"y\") / {id,status})",
  "  --exit-codes legacy|agent Exit code mode (also DEEPFACTORY_EXIT_CODES=agent)",
  "  --idempotency-key <key>   Safe retry key for mutating requests (also DEEPFACTORY_IDEMPOTENCY_KEY)",
  "  --env-file <path>         Read variables from a file (a .env file isn't read by itself)",
  "  --factory-dir <path>      Factory definition directory (--dir is an alias; legacy --factory <path> warns)",
  "  --yes                     Confirm a destructive action when stdin isn't a TTY (piped y is never consent)",
  "  --help                    This help, or help for the command",
];

export function printGlobalHelp(io: CliIo): void {
  io.stdout(
    [
      `${COMMAND} — Open Factory Spec (v0.2.0) runtime CLI`,
      "",
      "Send work to a server:",
      `  ${COMMAND} remote   [add|use|login|remove] ...        Connect to servers`,
      `  ${COMMAND} send     "<what to do>" [--branch] [--no-pr] [--pushed-only] [--detach] [--wait]  Send work and follow it`,
      `  ${COMMAND} follow   [id] [--wait]                     Watch work`,
      `  ${COMMAND} approve  [id] [--stage <name>] [--note]    Approve an approval`,
      `  ${COMMAND} revise   "<what to change>" [id] ...       Ask for changes`,
      `  ${COMMAND} reply    "<message>" [id] [--stage]        Message a working agent`,
      `  ${COMMAND} stop     [id]                              Stop work`,
      `  ${COMMAND} list     [--all] [--limit <n>]             List this repo's work`,
      `  ${COMMAND} open     [id]                              Open the chat in a browser`,
      "",
      "Machine interface & API coverage:",
      `  ${COMMAND} api      <METHOD> <path> [--body <json|@file|->] [--query k=v]... [--header k=v]...  Call any Control Plane API`,
      `  ${COMMAND} api      info [operation]                  Catalog of REST operations and next commands`,
      "",
      "Work on this machine:",
      `  ${COMMAND} validate [dir] [--json]                    Validate a Factory tree against v0.2.0 schemas & SPEC.md`,
      `  ${COMMAND} validate [server-dir] --repo <owner/name>  Check a repo's own factory against limits, without running it`,
      `  ${COMMAND} secrets  <set|list|remove> <owner/name> [NAME]  Manage a repo's own-factory secrets`,
      `  ${COMMAND} inspect  [dir] [--worker <name>] [--json]  Print resolved effective Factory IR`,
      `  ${COMMAND} run      <prompt> [dir] [--worker <name>] [--harness ...] [--sandbox ...] [--json]  Run a Blueprint task or one worker`,
      `  ${COMMAND} agent    <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...  Manage Cloud Agent Runs`,
      `  ${COMMAND} task     <cancel|retry> <task-id> ...      Stop or retry a Blueprint task`,
      `  ${COMMAND} benchmark <list|run> ...                   Run Open Factory Benchmarks`,
      `  ${COMMAND} gate     <list|respond> ...                List or answer human gates`,
      `  ${COMMAND} runs     [dir] [--task <id>] [--json]      Inspect persisted tasks and runs`,
      `  ${COMMAND} scores   [dir] [--task <id>] [--json]      Inspect persisted scorer evaluations`,
      `  ${COMMAND} trigger  <automation> [dir] [--payload]    Dispatch an automation`,
      `  ${COMMAND} runners  build [dir] [--registry] [--push] [--dry-run]  Build derived runner images`,
      `  ${COMMAND} serve    [dir] [--port 4310] [--host ...]  Start the Control Plane server`,
      `  ${COMMAND} admin-key [dir]                            Show the generated admin key`,
      `  ${COMMAND} doctor   [dir] [--runtime <runtime.yaml>]  Check local prerequisites`,
      `  ${COMMAND} --version                                   Print the version`,
      `  ${COMMAND} --licenses                                  Print bundled licenses`,
      "",
      "Factory directory resolution: --factory-dir (or --dir) > positional [dir] > DEEPFACTORY_FACTORY_DIR > ./factory.yaml > ./factory/factory.yaml > .",
      "The legacy --factory <path> still works on local/runtime commands with a warning; --factory <id|name> is reserved for Factory commands.",
      "Run 'deepfactory <command> --help' for per-command flags and examples; 'deepfactory api info' lists REST operations.",
      "",
      ...COMMON_OUTPUT_HELP,
      "Exit codes (legacy): 0 ok, 1 failure, 2 couldn't start, 3 needs approval (no TTY), 130/143 interrupted.",
      "Exit codes (agent mode): 0 ok, 1 bad input, 2 auth, 3 not found, 4 conflict, 5 timeout, 6 server unavailable,",
      "  7 rate limited, 8 needs human approval, 9 work failed/cancelled.",
      "",
    ].join("\n"),
  );
}

interface CommandHelp {
  title: string;
  usage: string[];
  description: string;
  flags?: Array<[string, string]>;
  examples?: string[];
}

const COMMANDS: Record<string, CommandHelp> = {
  remote: {
    title: "deepfactory remote",
    usage: [
      `deepfactory remote [--json]`,
      `deepfactory remote add <name> <address> [--global] [--allow-http] [--key-stdin]`,
      `deepfactory remote use <name> [--global]`,
      `deepfactory remote login <name> [--allow-http] [--key-stdin]`,
      `deepfactory remote remove <name> [--global] [--forget-key]`,
    ],
    description: "Connect to servers and manage saved API keys (never printed).",
    flags: [
      ["--global", "Apply to every repo instead of this one"],
      ["--key-stdin", "Read the API key from stdin (scripts)"],
      ["--allow-http", "Allow plain http:// to another machine (sends keys unencrypted)"],
      ["--forget-key", "With remove, delete the saved key for that address"],
    ],
  },
  send: {
    title: "deepfactory send",
    usage: ['deepfactory send "<what to do>" [--branch <name>] [--no-pr] [--pushed-only] [--detach] [--wait]'],
    description: "Send work on this repo and follow it. Creates a task; uses an idempotency key and includes it in ambiguous-failure hints.",
    flags: [
      ["--branch <name>", "Start from this branch instead of the checked-out one"],
      ["--no-pr", "Don't open a pull request"],
      ["--pushed-only", "Send only what is already pushed"],
      ["--detach", "Return immediately with the id/url"],
      ["--wait", "Keep waiting at approvals even without a TTY"],
      ["--remote/--server/--token", "Choose the server explicitly"],
    ],
  },
  follow: { title: "deepfactory follow", usage: ["deepfactory follow [id] [--wait]"], description: "Watch work to completion, approval, or failure.", flags: [["--wait", "Keep waiting at approvals without a TTY"]] },
  approve: { title: "deepfactory approve", usage: ['deepfactory approve [id] [--stage <name>] [--note "<text>"]'], description: "Approve the waiting gate (requires owner/approver or operator/admin on protected servers).", flags: [["--stage <name>", "Which stage's approval"], ["--note <text>", "Reviewer note"]] },
  revise: { title: "deepfactory revise", usage: ['deepfactory revise "<what to change>" [id] [--stage <name>]'], description: "Request changes instead of approving.", flags: [["--stage <name>", "Which stage's approval"]] },
  reply: { title: "deepfactory reply", usage: ['deepfactory reply "<message>" [id] [--stage <name>]'], description: "Send a message to a working agent.", flags: [["--stage <name>", "Which stage's agent"]] },
  stop: { title: "deepfactory stop", usage: ["deepfactory stop [id]"], description: "Stop the selected task/run." },
  list: { title: "deepfactory list", usage: ["deepfactory list [--all] [--limit <n>]"], description: "List this repo's work (needs-you first). --json keeps the { requests: [...] } shape.", flags: [["--all", "All repos"], ["--limit <n>", "How many (default 20)"]] },
  open: { title: "deepfactory open", usage: ["deepfactory open [id]"], description: "Print and open the chat URL." },
  api: {
    title: "deepfactory api",
    usage: [
      `deepfactory api <METHOD> <path> [--body <json|@file|->] [--query k=v]... [--header k=v]... [--idempotency-key <key>]`,
      `deepfactory api info [operation] [--format json]`,
    ],
    description: "Call any Control Plane API with the same server resolution/auth as the rest of the CLI, or inspect the curated operation catalog. Redirects are refused; keys are never logged.",
    flags: [
      ["--body <json|@file|->", "JSON request body from an argument, file, or stdin (-)"],
      ["--query k=v", "Append a query parameter (repeatable)"],
      ["--header k=v", "Add a request header (repeatable; Host/Content-Length refused)"],
      ["--format text|json", "JSON output by default; text pretty-prints JSON/raw text"],
    ],
    examples: [
      `deepfactory api GET '/api/v1/runs?kind=blueprint&limit=10' --format json --jq '.runs[].id'`,
      `deepfactory api POST /api/v1/factories --body '{"name":"docs"}' --idempotency-key my-key`,
      `deepfactory api info runs.create --format json`,
    ],
  },
  validate: {
    title: "deepfactory validate",
    usage: ["deepfactory validate [dir] [--repo <owner/name>] [--runtime <runtime.yaml>] [--json]"],
    description: "Validate Open Factory Spec v0.2.0 factory files, or check a repo's own factory against server limits.",
    flags: [
      ["--factory-dir <path>", "Factory directory (canonical; --dir is an alias)"],
      ["--repo <owner/name>", "Check the factory in that repo instead of a local directory"],
      ["--json", "Alias for --format json"],
    ],
  },
  inspect: { title: "deepfactory inspect", usage: ["deepfactory inspect [dir] [--worker <name>] [--json]"], description: "Print the compiled effective Factory IR.", flags: [["--worker <name>", "Inspect one worker"]] },
  doctor: { title: "deepfactory doctor", usage: ["deepfactory doctor [dir] [--runtime <runtime.yaml>]"], description: "Check local prerequisites, factory validity, secrets, and runtime profile." },
  secrets: { title: "deepfactory secrets", usage: ["deepfactory secrets <set|list|remove> <owner/name> [NAME] [--forge <forge>] [--factory-dir <path>] [--json]"], description: "Manage secrets available to a repo's own factory." },
  run: { title: "deepfactory run", usage: ["deepfactory run <prompt> [dir] [--worker <name>] [--start-stage <name>] [--harness <h>] [--sandbox <k>] [--json]"], description: "Start a durable Blueprint task (or a single worker with --worker)." },
  task: { title: "deepfactory task", usage: ["deepfactory task cancel <task-id> [--server <url>] [--token <key>]", "deepfactory task retry <task-id> [--max-task-tokens <n>] [--max-task-cost-usd <n>] [--no-resume]"], description: "Stop or retry a Blueprint task. Mutating remote calls support --idempotency-key." },
  benchmark: { title: "deepfactory benchmark", usage: ["deepfactory benchmark list [dir] [--json]", "deepfactory benchmark run <suite-slug> [dir] [--harness <h>] [--sandbox <k>] [--json]"], description: "List or run benchmark suites." },
  gate: { title: "deepfactory gate", usage: ["deepfactory gate list [dir] [--json]", "deepfactory gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--no-resume]"], description: "List open local gates or answer one." },
  runs: { title: "deepfactory runs", usage: ["deepfactory runs [dir] [--task <id>] [--json]"], description: "Inspect persisted Blueprint tasks and their stage runs." },
  scores: { title: "deepfactory scores", usage: ["deepfactory scores [dir] [--task <id>] [--json]"], description: "Inspect persisted scorer evaluations." },
  trigger: { title: "deepfactory trigger", usage: ["deepfactory trigger <automation> [dir] [--payload '<json>'] [--json]"], description: "Dispatch a named automation." },
  runners: { title: "deepfactory runners", usage: ["deepfactory runners build [dir] [--registry <host>] [--push] [--dry-run] [--json]"], description: "Build derived runner images." },
  serve: { title: "deepfactory serve", usage: ["deepfactory serve [dir] [--host <addr>] [--port <num>] [--web-dir <dir>] [--runtime <path>] [--harness <h>] [--sandbox <k>]"], description: "Start the Control Plane HTTP + SSE server." },
  "admin-key": { title: "deepfactory admin-key", usage: ["deepfactory admin-key [dir] [--runtime <path>] [--db <path>]"], description: "Print the admin key generated on first server start." },
  agent: {
    title: "deepfactory agent",
    usage: [
      "deepfactory agent <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...",
      `deepfactory agent run "<prompt>" [dir] [--repo <owner/name|url|path>] [--harness <h>] [--sandbox <k>] [--detach] [--server <url>] [--json]`,
    ],
    description: "Run and manage Cloud Agent Runs locally or against a server. Remote writes accept --idempotency-key.",
    flags: [
      ["--remote <name>", "Use a saved remote (with its saved key)"],
      ["--server <url>, --token <key>", "Use an explicit server and key"],
      ["--idempotency-key <key>", "Retry-safe key for run/spawn/followup creates"],
      ["--format json, --jq <expr>", "Machine-readable output and filtering"],
    ],
  },
};

function printRecord(io: CliIo, help: CommandHelp, extraSubcommand?: string): void {
  const title = extraSubcommand ? `${help.title} ${extraSubcommand}` : help.title;
  io.stdout(`${title}\n${help.description}\n\nUsage:\n${help.usage.map((line) => `  ${line}`).join("\n")}\n`);
  if (help.flags?.length) {
    io.stdout(`\nFlags:\n${help.flags.map(([flag, description]) => `  ${flag.padEnd(26)} ${description}\n`).join("")}`);
  }
  if (help.examples?.length) {
    io.stdout(`\nExamples:\n${help.examples.map((line) => `  ${line}`).join("\n")}\n`);
  }
  io.stdout(`\n${COMMON_OUTPUT_HELP.join("\n")}\n`);
}

export function printCommandHelp(io: CliIo, command: string, positional: string[]): void {
  const help = COMMANDS[command];
  if (!help) {
    printGlobalHelp(io);
    return;
  }
  printRecord(io, help, command === "agent" || command === "api" ? positional[1] ?? positional[0] : positional[0]);
}
