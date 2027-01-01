import type { CliIo } from "./cli.ts";
import { COMMAND } from "./names.ts";

export const COMMON_OUTPUT_HELP = [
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
      "Agent setup & reference:",
      `  ${COMMAND} setup    [--agent <claude-code|cursor|codex|pi>]... [--project|--global] [--dry-run] [--force] [--json]  Install or update the coordinator skill`,
      `  ${COMMAND} docs     agents [--format text|markdown|json]  Print the agent CLI reference for this version`,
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
      "Factory Manager & remote library (remote-first):",
      `  ${COMMAND} factory  <list|show|create|update|message|status> ...  Manage Factories and hosted manager messages`,
      `  ${COMMAND} schedule <list|show|create|update|delete|run> ...  Manage Factory cron schedules (Agent or Blueprint Runs)`,
      `  ${COMMAND} task     <list|show|create|update|delete|start|link-run|unlink-run|add-pr|remove-pr|runs> ...  Manage board Tasks`,
      `  ${COMMAND} runs     <list|show|start|follow|events|diff|followup|cancel|retry|score> ...  Manage Agent and Blueprint Runs`,
      `  ${COMMAND} blueprint <list|show|follow|cancel|retry> ...  Blueprint Run wrappers`,
      `  ${COMMAND} library  <list|get|put|delete|history|rollback> ...  Manage the Factory Library`,
      `  ${COMMAND} gate     <list|respond> ...                List or answer gates (remote with --factory/--server; local with --dir/--local)`,
      `  ${COMMAND} inbox    [--factory <id|name>] [--json]    One-call needs-attention view`,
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
      `  ${COMMAND} agent    <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...  Manage Cloud Agent Runs (overlapping commands deprecated -> runs)`,
      `  ${COMMAND} benchmark <list|run> ...                   Run Open Factory Benchmarks`,
      `  ${COMMAND} runs     --local [dir] [--task <id>] [--json]  Legacy local persisted inspection (deprecated; use runs list)`,
      `  ${COMMAND} task     cancel|retry <task-id> ...        Legacy Blueprint Run shim (deprecated -> runs cancel/retry)`,
      `  ${COMMAND} scores   [dir] [--task <id>] [--json]      Inspect persisted scorer evaluations`,
      `  ${COMMAND} trigger  <automation> [dir] [--payload]    Dispatch an automation`,
      `  ${COMMAND} runners  build [dir] [--registry] [--push] [--dry-run]  Build derived runner images`,
      `  ${COMMAND} serve    [dir] [--port 4310] [--host ...]  Start the Control Plane server`,
      `  ${COMMAND} doctor   [dir] [--runtime <runtime.yaml>]  Check local prerequisites`,
      `  ${COMMAND} --version                                   Print the version`,
      `  ${COMMAND} --licenses                                  Print bundled licenses`,
      "",
      "Factory resolution: --factory <id|name> > DEEPFACTORY_FACTORY > sole accessible factory; exact name matches only.",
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

export interface CommandHelp {
  title: string;
  usage: string[];
  description: string;
  flags?: Array<[string, string]>;
  examples?: string[];
}

export const COMMAND_HELP: Record<string, CommandHelp> = {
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
  setup: {
    title: "deepfactory setup",
    usage: [
      `deepfactory setup [--agent <claude-code|cursor|codex|pi>]... [--project|--global] [--dry-run] [--force] [--json]`,
    ],
    description:
      "Install or update the bundled DeepFactory coordinator skill for coding agents. Detects project/global agent environments unless --agent is given; never writes keys, config, or AGENTS.md. Existing differing skills require --force.",
    flags: [
      ["--agent <name>", "Target agent; repeatable (claude-code, cursor, codex, pi)"],
      ["--project/--global", "Install in the git/cwd project or HOME (default: project in a git repo, else global)"],
      ["--dry-run", "Show planned paths/actions without writing files"],
      ["--force", "Overwrite an existing coordinator skill that differs from the bundled version"],
      ["--json", "Machine-readable result { installed, scope, dryRun, nextSteps }"],
    ],
    examples: [
      `deepfactory setup --agent pi --project --dry-run`,
      `deepfactory setup --agent claude-code --agent cursor --force`,
      `deepfactory setup --json`,
    ],
  },
  docs: {
    title: "deepfactory docs",
    usage: [`deepfactory docs agents [--format text|markdown|json] [--jq <expr>]`],
    description:
      "Print a reference for coding agents generated from this CLI version: command groups/flags, exit-code table, JSON/jq/cursor conventions, canonical examples, and setup instructions. Needs no server or network.",
    flags: [
      ["--format text|markdown|json", "Output format (default: text markdown-like; markdown is an alias for text)"],
      ["--jq <expr>", "Filter JSON output (implies --format json)"],
    ],
    examples: [
      `deepfactory docs agents`,
      `deepfactory docs agents --format json --jq '.commandGroups[].name'`,
    ],
  },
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
  factory: {
    title: "deepfactory factory",
    usage: [
      `deepfactory factory list [--status active,paused,archived] [--limit <n>] [--cursor <token>] [--json]`,
      `deepfactory factory show [<id|name>] [--messages] [--after-seq n] [--limit <n>] [--json]`,
      `deepfactory factory create --name <name> [--goal <text>|--goal-file <file>] [--instructions <text>|--instructions-file <file>] [--repo <spec>]... [--definition-mode auto|repo|server] [--definition-name <name>] [--if-not-exists] [--idempotency-key <key>] [--json]`,
      `deepfactory factory update [<id|name>] [--name ...] [--goal ...] [--instructions ...] [--definition-mode ...] [--definition-name ...] [--status active|paused|archived] [--add-repo <spec>]... [--remove-repo <spec>]... [--expected-version n] [--json]`,
      `deepfactory factory message [<id|name>] "<text>" [--json]`,
      `deepfactory factory status [<id|name>] [--json]`,
    ],
    description: "Manage Factories remote-first: list/show/create/update (archive with --status archived), message the hosted Factory Manager, and get a one-call status. Factory resolution: --factory <id|name>, DEEPFACTORY_FACTORY, sole accessible factory.",
    flags: [
      ["--factory <id|name>", "Choose the Factory (or set DEEPFACTORY_FACTORY)"],
      ["--if-not-exists", "With create: return the existing exact-name Factory instead of duplicating"],
      ["--expected-version <n>", "Optimistic concurrency version for update"],
      ["--status <status>", "Filter list by active,paused,archived or set update status (archive = archived)"],
      ["--repo <spec>", "With create: repeatable owner/name, forge:owner/name, URL, or local path"],
      ["--add-repo/--remove-repo <spec>", "With update: repeatable repos to add/remove preserving order"],
      ["--format json, --jq <expr>", "Lists are JSON arrays ([] empty); details/mutations are objects with nextCommands"],
    ],
    examples: [
      `deepfactory factory create --name docs --repo acme/docs --if-not-exists --idempotency-key create-docs`,
      `deepfactory factory status --factory docs --format json`,
      `deepfactory factory update ws-1 --status archived`,
    ],
  },
  schedule: {
    title: "deepfactory schedule",
    usage: [
      `deepfactory schedule list [--factory <id|name>] [--json]`,
      `deepfactory schedule show <id|name> [--factory <id|name>] [--json]`,
      `deepfactory schedule create --name <name> --cron "<5-field UTC cron>" (--prompt <text>|--prompt-file <file|->) [--description <text>] [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--reasoning-level ...] [--runner ...] [--start-stage ...] [--repo <spec>] [--title ...] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--disabled] [--idempotency-key <key>] [--json]`,
      `deepfactory schedule update <id|name> [--factory <id|name>] [--name ...] [--cron "..."] [--description ...|--description-file ...|--clear-description] [--enabled|--disabled] [--kind agent|blueprint] [--prompt ...|--prompt-file ...] [--worker ...] [--harness ...] [--model ...] [--reasoning-level ...] [--runner ...] [--start-stage ...] [--repo <spec>] [--title ...] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--json]`,
      `deepfactory schedule delete <id|name> [--factory <id|name>] [--yes] [--json]`,
      `deepfactory schedule run <id|name> [--factory <id|name>] [--json]`,
    ],
    description: "Manage per-Factory cron schedules that start an Agent Run or Blueprint Run at a 5-field UTC cron time. Schedules are stored on the server, enabled by default, deduplicated per UTC minute across replicas/restarts, and validated (factory definition, worker, model, repo, stage) when created/edited and again when they fire. `schedule run` triggers one immediately without changing its cron.",
    flags: [
      ["--factory <id|name>", "Choose the Factory (or set DEEPFACTORY_FACTORY)"],
      ["--name <name>", "Schedule name (required on create; unique lookup when resolving a schedule)"],
      ["--cron <expr>", "5-field UTC cron expression: minute hour day-of-month month day-of-week"],
      ["--kind agent|blueprint", "Run kind the schedule starts (default agent; --worker implies agent)"],
      ["--prompt <text>|--prompt-file <file|->", "Prompt for each scheduled run (required on create)"],
      ["--enabled/--disabled", "Enable or pause the schedule (update; create defaults enabled)"],
      ["--yes", "Required for schedule delete when stdin isn't a TTY"],
      ["--format json, --jq <expr>", "Lists are JSON arrays; details/mutations are objects with nextCommands"],
    ],
    examples: [
      `deepfactory schedule create --factory docs --name nightly-audit --cron "0 2 * * *" --kind agent --worker implementer --prompt "Audit docs links and fix broken pages"`,
      `deepfactory schedule create --factory storefront --name weekly-release --cron "0 9 * * 1" --kind blueprint --prompt "Prepare the weekly release notes"`,
      `deepfactory schedule run nightly-audit --factory docs --format json`,
      `deepfactory schedule update nightly-audit --factory docs --disabled`,
    ],
  },
  task: {
    title: "deepfactory task",
    usage: [
      `deepfactory task list [--factory <id|name>] [--status ...] [--priority ...] [--parent <id|DF-N>] [--tag <tag>] [--limit n] [--cursor token] [--json]`,
      `deepfactory task show <id|DF-N> [--factory <id|name>] [--with-runs] [--json]`,
      `deepfactory task create "<title>" [--factory <id|name>] [--description <text>|--description-file <file|->] [--priority ...] [--status ...] [--parent <id|DF-N>] [--tag <tag>]... [--notes ...] [--run-id <id>]... [--pr-url <url>]... [--pr-json <json>]... [--start] [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--reasoning-level ...] [--runner ...] [--start-stage ...] [--repo <spec>] [--prompt <text>|--prompt-file <file|->] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--idempotency-key <key>] [--json]`,
      `deepfactory task update <id|DF-N> [--factory <id|name>] [--title ...] [--description ...|--description-file ...] [--priority ...] [--status ...] [--parent <id|DF-N>|--no-parent] [--tag ...]... [--clear-tags] [--notes ...|--clear-notes] [--expected-version n] [--json]`,
      `deepfactory task delete <id|DF-N> [--factory <id|name>] [--expected-version n] [--yes] [--json]`,
      `deepfactory task start <id|DF-N> [--factory <id|name>] [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--start-stage ...] [--prompt ...|--prompt-file ...] [--repo <spec>] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--idempotency-key <key>] [--json]`,
      `deepfactory task link-run <id|DF-N> <run-id> | unlink-run <id|DF-N> <run-id> [--factory <id|name>] [--expected-version n] [--json]`,
      `deepfactory task add-pr <id|DF-N> <url> [--number n] [--repo owner/name] [--title text] [--state open|draft|merged|closed] [--expected-version n] [--json]`,
      `deepfactory task remove-pr <id|DF-N> <url> [--expected-version n] [--json]`,
      `deepfactory task runs <id|DF-N> [--factory <id|name>] [--json]`,
      `deepfactory task cancel|retry <task-id> ...  (deprecated Blueprint Run shim -> runs cancel|retry)`,
    ],
    description: "Manage board Tasks remote-first. Creation without --start never creates a Run or triggers a Blueprint; --start (or task start) atomically starts and links an Agent Run or Blueprint Run (kind defaults blueprint unless --worker implies agent). Destructive delete requires --yes when stdin isn't a TTY. Legacy task cancel|retry remain deprecated shims.",
    flags: [
      ["--factory <id|name>", "Choose the Factory (or set DEEPFACTORY_FACTORY)"],
      ["--start", "With create: also start and link a top-level Run"],
      ["--kind agent|blueprint", "Run kind for --start/task start; defaults blueprint unless --worker is given"],
      ["--prompt-file <file|->", "Read a prompt from a file or stdin (-)"],
      ["--description-file <file|->", "Read a description from a file or stdin (-)"],
      ["--expected-version <n>", "Optimistic concurrency version; 409 shows current version and a retry command"],
      ["--yes", "Required for task delete when stdin isn't a TTY"],
    ],
    examples: [
      `deepfactory task create "Fix retries" --factory docs`,
      `deepfactory task create "Fix retries" --factory docs --start --worker implementer`,
      `deepfactory task delete DF-1 --factory docs --yes`,
    ],
  },
  benchmark: { title: "deepfactory benchmark", usage: ["deepfactory benchmark list [dir] [--json]", "deepfactory benchmark run <suite-slug> [dir] [--harness <h>] [--sandbox <k>] [--json]"], description: "List or run benchmark suites." },
  gate: {
    title: "deepfactory gate",
    usage: [
      `deepfactory gate list [--factory <id|name>] [--status open] [--task <id>] [--run <id>] [--limit n] [--cursor token] [--json]`,
      `deepfactory gate respond [<gate-id>] --answer <value> [--note <text>] [--factory <id|name>] [--by <user>] [--json]`,
      `deepfactory gate list [dir] [--json]  (local mode)`,
      `deepfactory gate respond <gate-id> --answer <val> [--note <text>] [--by <user>] [--no-resume]  (local mode)`,
    ],
    description: "List open gates or answer one. Remote mode when --factory, --remote, --server, --token, or DEEPFACTORY_SERVER_URL is present (and --local is not); otherwise local mode preserves existing behavior. Remote answering requires owner/approver or global operator/admin; managers get 403 GATE_APPROVAL_REQUIRES_HUMAN. Never auto-approves.",
    flags: [
      ["--answer <value>", "Required gate answer (e.g. approved, revise)"],
      ["--note <text>", "Optional reviewer note"],
      ["--status <status>", "Remote list filter: open, answered, expired, all"],
      ["--task/--run <id>", "Remote list filters"],
      ["--local", "Force local gate mode even when server variables are set"],
    ],
  },
  runs: {
    title: "deepfactory runs",
    usage: [
      `deepfactory runs list [--factory <id|name>] [--task <id|DF-N>] [--kind agent|blueprint|all] [--status ...] [--limit n] [--cursor token] [--json]`,
      `deepfactory runs show <run-id> [--json]`,
      `deepfactory runs start [--factory <id|name>] [--task <id|DF-N>] --prompt <text>|--prompt-file <file|-> [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--start-stage ...] [--repo <spec>] [--title ...] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--idempotency-key <key>] [--json]`,
      `deepfactory runs follow <run-id> [--wait] [--json]`,
      `deepfactory runs events <run-id> [--after-seq n] [--json]`,
      `deepfactory runs diff <run-id> [--json]`,
      `deepfactory runs followup <run-id> "<message>" [--interrupt] [--json]`,
      `deepfactory runs cancel <run-id> [--json]`,
      `deepfactory runs retry <run-id> [--max-task-tokens n] [--max-task-cost-usd n] [--follow|--no-follow] [--json]`,
      `deepfactory runs score <run-id> [--scorer <slug>] [--json]`,
      `deepfactory runs [--local] [dir] [--task <id>] [--json]  (legacy local inspection, deprecated)`,
    ],
    description: "Unified remote run management for Agent (run-*) and Blueprint (task-*) runs. No subcommand or local flags (--dir/--factory-dir/--runtime/--db/--local) use legacy local persisted inspection with a deprecation warning. --limit/--cursor paginate lists with a stderr more_results notice.",
    flags: [
      ["--kind agent|blueprint|all", "Run kind filter/list; start defaults agent"],
      ["--prompt-file <file|->", "Read a start prompt from a file or stdin (-)"],
      ["--interrupt", "With followup: interrupt an active turn before sending"],
      ["--json", "Lists are JSON arrays; details/mutations/outcomes are objects"],
    ],
  },
  blueprint: {
    title: "deepfactory blueprint",
    usage: [
      `deepfactory blueprint list [--factory <id|name>] [--status ...] [--limit n] [--cursor token] [--json]`,
      `deepfactory blueprint show <id> [--json]`,
      `deepfactory blueprint follow <id> [--wait] [--json]`,
      `deepfactory blueprint cancel <id> [--json]`,
      `deepfactory blueprint retry <id> [--max-task-tokens n] [--max-task-cost-usd n] [--follow|--no-follow] [--json]`,
    ],
    description: "Thin wrappers around runs for Blueprint Runs.",
  },
  library: {
    title: "deepfactory library",
    usage: [
      `deepfactory library list [--factory <id|name>] [--prefix <path>] [--limit n] [--cursor token] [--json]`,
      `deepfactory library get <path> [--factory <id|name>] [--version n] [--raw] [--out <file>] [--json]`,
      `deepfactory library put <path> [--factory <id|name>] (--file <file|->|--content <text>) [--content-type <mime>] [--summary <text>] [--expected-version n|--if-match <etag>|--if-not-exists] [--idempotency-key <key>] [--json]`,
      `deepfactory library delete <path> [--factory <id|name>] [--expected-version n|--if-match <etag>] [--yes] [--json]`,
      `deepfactory library history <path> [--factory <id|name>] [--limit n] [--json]`,
      `deepfactory library rollback <path> --to <version> [--factory <id|name>] [--summary <text>] [--expected-version n|--if-match <etag>] [--json]`,
    ],
    description: "Manage the Factory Library (taxonomy: MEMORY.md, preferences.md, docs/*, plans/*, internal/*, media/*). Text is sent UTF-8; binary/media is base64-encoded. Put supports optimistic concurrency and --if-not-exists; delete requires --yes when stdin isn't a TTY; rollback appends a new revision. Server-side secret redaction applies and content is never echoed on write errors.",
    flags: [
      ["--file <file|->", "With put: read bytes from a file or stdin (-)"],
      ["--raw", "With get: output raw bytes (use --out for binary)"],
      ["--out <file>", "With get: save content/raw bytes to a file"],
      ["--if-match <etag>", "Optimistic ETag check for put/delete/rollback"],
      ["--if-not-exists", "With put: return the existing document without overwriting it"],
    ],
  },
  inbox: {
    title: "deepfactory inbox",
    usage: [`deepfactory inbox [--factory <id|name>] [--json]`],
    description: "One-call needs-attention view across accessible factories: open gates, open questions, needs_you tasks, and failed/stalled runs, sorted needs-you first with next commands. JSON is an array ([] when empty).",
  },
  scores: { title: "deepfactory scores", usage: ["deepfactory scores [dir] [--task <id>] [--json]"], description: "Inspect persisted scorer evaluations." },
  trigger: { title: "deepfactory trigger", usage: ["deepfactory trigger <automation> [dir] [--payload '<json>'] [--json]"], description: "Dispatch a named automation." },
  runners: { title: "deepfactory runners", usage: ["deepfactory runners build [dir] [--registry <host>] [--push] [--dry-run] [--json]"], description: "Build derived runner images." },
  serve: { title: "deepfactory serve", usage: ["deepfactory serve [dir] [--host <addr>] [--port <num>] [--web-dir <dir>] [--runtime <path>] [--harness <h>] [--sandbox <k>]"], description: "Start the Control Plane HTTP + SSE server." },
  agent: {
    title: "deepfactory agent",
    usage: [
      "deepfactory agent <run|list|logs|diff|followup|cancel|score|spawn|mailbox> ...",
      `deepfactory agent run "<prompt>" [dir] [--repo <owner/name|url|path>] [--harness <h>] [--sandbox <k>] [--detach] [--server <url>] [--json]`,
      "deepfactory agent spawn <parent-run-id> <prompt> ...",
      "deepfactory agent mailbox <run-id> [--to <target-run-id> \"<message>\"] ...",
    ],
    description: "Run and manage Cloud Agent Runs locally or against a server. Remote writes accept --idempotency-key. The overlapping run|list|logs|diff|followup|cancel|score commands are deprecated aliases for runs start|list|events|diff|followup|cancel|score; spawn and mailbox remain agent subcommands.",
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
  const help = COMMAND_HELP[command];
  if (!help) {
    printGlobalHelp(io);
    return;
  }
  printRecord(io, help, command === "agent" || command === "api" ? positional[1] ?? positional[0] : positional[0]);
}
