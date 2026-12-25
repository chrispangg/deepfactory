export interface ToolStep {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  startedAt: string;
}

type Action = "read" | "edit" | "search" | "run" | "other";

const ACTIONS: Array<[Action, RegExp]> = [
  ["edit", /write|edit|patch|replace|create_file|notebook/i],
  ["search", /grep|glob|search|find|list|^ls$/i],
  ["read", /read|view|cat|open|fetch/i],
  ["run", /bash|shell|command|exec|terminal|^run/i],
];

const INPUT_KEYS = ["command", "cmd", "path", "file_path", "filepath", "pattern", "query", "url"];

function toAction(name: string): Action {
  return ACTIONS.find(([, pattern]) => pattern.test(name))?.[0] ?? "other";
}

export function isCommand(toolName: string): boolean {
  return toAction(toolName) === "run";
}

const SHELL_CALL = /^(?:\S*\/)?(?:ba|z|da)?sh -l?c (.+)$/s;
/** Text in quotes, or outside them without a space or anything else the shell would act on. */
const QUOTED_PART = /'([^']*)'|"((?:[^"\\]|\\.)*)"|((?:[^\s'"\\;&|<>()$`]|\\.)+)/gsy;

/** Codex runs everything as `/bin/bash -lc "<command>"`. Gives the command, or the text as it was. */
function unwrapShell(text: string): string {
  const quoted = SHELL_CALL.exec(text)?.[1];
  if (!quoted) return text;
  let command = "";
  let end = 0;
  for (const [part, single, double, bare] of quoted.matchAll(QUOTED_PART)) {
    command += single ?? double?.replace(/\\([$`"\\])/g, "$1") ?? bare!.replace(/\\(.)/gs, "$1");
    end += part.length;
  }
  return end === quoted.length && command.trim() ? command.trim() : text;
}

/** The part of a tool's input worth showing on one line. */
export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const fields = input as Record<string, unknown>;
  for (const key of INPUT_KEYS) {
    const value = fields[key];
    if (Array.isArray(value) && value.length === 3 && SHELL_CALL.test(value.join(" "))) return String(value[2]).trim();
    const text = Array.isArray(value) ? value.join(" ") : value;
    if (typeof text === "string" && text.trim()) return unwrapShell(text.trim());
  }
  return "";
}

const fileName = (path: string) => path.split("/").at(-1) || path;

/** Marks text as code. A command's own backticks would end the mark early. */
const code = (text: string) => `\`${text.split("\n")[0]!.replaceAll("`", "'")}\``;

function describe(action: Action, steps: ToolStep[]): string {
  const targets = [...new Set(steps.map((s) => summarizeInput(s.input)).filter(Boolean))];
  const only = targets.length === 1 ? targets[0]! : null;
  const count = targets.length || steps.length;
  switch (action) {
    case "read":
      return only ? `read ${code(fileName(only))}` : `read ${count} ${count === 1 ? "file" : "files"}`;
    case "edit":
      return only
        ? `edited ${code(fileName(only))}`
        : `edited ${count} ${count === 1 ? "file" : "files"}`;
    case "search":
      return steps.length === 1 ? "ran a search" : `ran ${steps.length} searches`;
    case "run":
      return only && steps.length === 1
        ? `ran ${code(only)}`
        : `ran ${steps.length} ${steps.length === 1 ? "command" : "commands"}`;
    default: {
      const names = [...new Set(steps.map((s) => s.name))];
      return names.length === 1
        ? `used ${code(names[0]!)}`
        : `used ${names.length} other tools`;
    }
  }
}

/** One line for a run of tool calls, such as "Read 9 files, edited 2 files". */
export function describeSteps(steps: ToolStep[]): string {
  const groups = new Map<Action, ToolStep[]>();
  for (const step of steps) {
    const action = toAction(step.name);
    groups.set(action, [...(groups.get(action) ?? []), step]);
  }
  const text = [...groups].map(([action, group]) => describe(action, group)).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What the agent is doing now, such as "Running `bun test`". */
export function describeRunningStep(step: ToolStep): string {
  const target = summarizeInput(step.input);
  switch (toAction(step.name)) {
    case "read":
      return target ? `Reading ${code(fileName(target))}` : "Reading a file";
    case "edit":
      return target ? `Editing ${code(fileName(target))}` : "Editing a file";
    case "search":
      return "Searching";
    case "run":
      return target ? `Running ${code(target)}` : "Running a command";
    default:
      return `Using ${code(step.name)}`;
  }
}
