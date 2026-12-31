import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import { COMMAND } from "./names.ts";
import { isJsonOutput } from "./output.ts";
import { COORDINATOR_SKILL_MARKDOWN } from "./skill-content.ts";

export type SetupAgentName = "claude-code" | "cursor" | "codex" | "pi";
export type SetupScope = "project" | "global";
export type SetupAction =
  | "installed"
  | "updated"
  | "up-to-date"
  | "would-install"
  | "would-update";

export interface SetupAgentDefinition {
  name: SetupAgentName;
  label: string;
  projectMarker: string;
  projectSkillDisplay: string;
  globalSkillDisplay: string;
  envMarkers: string[];
}

export const SKILL_NAME = "deepfactory-coordinator";
const SKILL_RELATIVE_PATH = join("skills", SKILL_NAME, "SKILL.md");

export const SETUP_AGENTS: readonly SetupAgentDefinition[] = [
  {
    name: "claude-code",
    label: "Claude Code",
    projectMarker: ".claude",
    projectSkillDisplay: ".claude/skills/deepfactory-coordinator/SKILL.md",
    globalSkillDisplay: "~/.claude/skills/deepfactory-coordinator/SKILL.md",
    envMarkers: ["CLAUDECODE"],
  },
  {
    name: "cursor",
    label: "Cursor",
    projectMarker: ".cursor",
    projectSkillDisplay: ".cursor/skills/deepfactory-coordinator/SKILL.md",
    globalSkillDisplay: "~/.cursor/skills/deepfactory-coordinator/SKILL.md",
    envMarkers: ["CURSOR_TRACE_ID", "CURSOR_AGENT"],
  },
  {
    name: "codex",
    label: "Codex",
    projectMarker: ".codex",
    projectSkillDisplay: ".codex/skills/deepfactory-coordinator/SKILL.md",
    globalSkillDisplay: "$CODEX_HOME/skills/deepfactory-coordinator/SKILL.md (default ~/.codex/...)",
    envMarkers: ["CODEX_HOME", "CODEX_SANDBOX"],
  },
  {
    name: "pi",
    label: "Pi / DeepFactory agents",
    projectMarker: ".agents",
    projectSkillDisplay: ".agents/skills/deepfactory-coordinator/SKILL.md",
    globalSkillDisplay:
      "~/.pi/agent/skills/deepfactory-coordinator/SKILL.md ($PI_CODING_AGENT_DIR/skills/... when set)",
    envMarkers: ["PI_CODING_AGENT", "PI_CODING_AGENT_DIR", "PI_SESSION_ID", "PI_SESSION_FILE"],
  },
] as const;

const AGENT_BY_NAME = new Map(SETUP_AGENTS.map((agent) => [agent.name, agent]));

export function isSetupAgentName(value: string): value is SetupAgentName {
  return AGENT_BY_NAME.has(value as SetupAgentName);
}

export function setupAgentTargets(): Array<{
  agent: SetupAgentName;
  label: string;
  project: string;
  global: string;
  envMarkers: string[];
}> {
  return SETUP_AGENTS.map((agent) => ({
    agent: agent.name,
    label: agent.label,
    project: agent.projectSkillDisplay,
    global: agent.globalSkillDisplay,
    envMarkers: agent.envMarkers,
  }));
}

function homeDir(env: Record<string, string | undefined>): string {
  const raw = env.HOME?.trim();
  return raw ? resolve(raw) : homedir();
}

function globalBase(agent: SetupAgentName, env: Record<string, string | undefined>, cwd: string): string {
  const home = homeDir(env);
  if (agent === "codex") {
    const raw = env.CODEX_HOME?.trim();
    return raw ? resolve(cwd, raw) : join(home, ".codex");
  }
  if (agent === "pi") {
    const raw = env.PI_CODING_AGENT_DIR?.trim();
    return raw ? resolve(cwd, raw) : join(home, ".pi", "agent");
  }
  if (agent === "claude-code") return join(home, ".claude");
  return join(home, ".cursor");
}

function skillPathFor(
  agent: SetupAgentName,
  scope: SetupScope,
  projectRoot: string,
  env: Record<string, string | undefined>,
  cwd: string,
): string {
  if (scope === "global") return join(globalBase(agent, env, cwd), SKILL_RELATIVE_PATH);
  const definition = AGENT_BY_NAME.get(agent)!;
  return join(projectRoot, definition.projectMarker, SKILL_RELATIVE_PATH);
}

function findProjectRoot(cwd: string): { root: string; git: boolean } {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, ".git"))) return { root: current, git: true };
    const parent = dirname(current);
    if (parent === current) return { root: resolve(cwd), git: false };
    current = parent;
  }
}

function envMarkerDetected(agent: SetupAgentName, env: Record<string, string | undefined>): boolean {
  if (agent === "pi") {
    const coding = env.PI_CODING_AGENT?.trim();
    if (coding && coding !== "0" && coding.toLowerCase() !== "false") return true;
    return Boolean(env.PI_CODING_AGENT_DIR?.trim() || env.PI_SESSION_ID?.trim() || env.PI_SESSION_FILE?.trim());
  }
  const definition = AGENT_BY_NAME.get(agent)!;
  return definition.envMarkers.some((name) => {
    const value = env[name]?.trim();
    return Boolean(value && value !== "0" && value.toLowerCase() !== "false");
  });
}

export interface SetupTarget {
  agent: SetupAgentName;
  label: string;
  scope: SetupScope;
  path: string;
}

export interface SetupContext {
  scope: SetupScope;
  projectRoot: string;
  agents: SetupAgentName[];
  targets: SetupTarget[];
}

export function resolveSetupContext(options: {
  agents?: SetupAgentName[];
  scope?: SetupScope;
  cwd?: string;
  env?: Record<string, string | undefined>;
}): SetupContext {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const project = findProjectRoot(cwd);
  const scope: SetupScope = options.scope ?? (project.git ? "project" : "global");
  const projectRoot = project.root;
  let agents: SetupAgentName[];
  if (options.agents && options.agents.length > 0) {
    agents = [...new Set(options.agents)];
  } else {
    agents = SETUP_AGENTS.filter((agent) => {
      if (envMarkerDetected(agent.name, env)) return true;
      const marker =
        scope === "project"
          ? join(projectRoot, agent.projectMarker)
          : globalBase(agent.name, env, cwd);
      return existsSync(marker);
    }).map((agent) => agent.name);
  }
  const targets = agents.map((agent) => ({
    agent,
    label: AGENT_BY_NAME.get(agent)!.label,
    scope,
    path: skillPathFor(agent, scope, projectRoot, env, cwd),
  }));
  return { scope, projectRoot, agents, targets };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function clipLine(line: string, max = 100): string {
  const trimmed = line.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

function summarizeDifference(existing: string, bundled: string): string {
  const existingHash = sha256(existing);
  const bundledHash = sha256(bundled);
  const existingLines = existing.split(/\r?\n/);
  const bundledLines = bundled.split(/\r?\n/);
  let index = 0;
  while (
    index < existingLines.length &&
    index < bundledLines.length &&
    existingLines[index] === bundledLines[index]
  ) {
    index++;
  }
  const oldLine = existingLines[index] ?? "(end of file)";
  const newLine = bundledLines[index] ?? "(end of file)";
  return [
    `existing sha256 ${existingHash.slice(0, 12)}..., bundled sha256 ${bundledHash.slice(0, 12)}...`,
    `(${existingLines.length} vs ${bundledLines.length} lines; first difference at line ${index + 1}:`,
    `- "${clipLine(oldLine)}"`,
    `+ "${clipLine(newLine)}")`,
  ].join(" ");
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(
    dirname(path),
    `.SKILL.md.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o644 });
    renameSync(temporary, path);
  } catch (err) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup; the original error matters more.
    }
    throw new CliError(
      `Couldn't write coordinator skill to '${path}': ${(err as Error).message}`,
      1,
      "bad_input",
    );
  }
}

function nextSteps(): string[] {
  return [
    `${COMMAND} docs agents`,
    `${COMMAND} remote add <name> <url>`,
    `${COMMAND} factory list`,
  ];
}

function noTargetError(scope: SetupScope): CliError {
  const matrix = setupAgentTargets()
    .map(
      (target) =>
        `  ${target.agent.padEnd(12)} project: ${target.project} | global: ${target.global}`,
    )
    .join("\n");
  const example = `${COMMAND} setup --agent pi --${scope}`;
  return new CliError(
    [
      `No coding-agent environment detected for ${scope} scope. Supported targets:`,
      matrix,
      `Pick one explicitly, for example: ${example}`,
    ].join("\n"),
    1,
    "bad_input",
    { nextCommand: example },
  );
}

export async function runSetupCommand(
  io: CliIo,
  positional: string[],
  flags: Record<string, string | boolean>,
  repeated: Record<string, string[]>,
  _exitMode: ExitMode,
): Promise<number> {
  if (positional.length > 0) {
    throw new CliError(
      `Usage: ${COMMAND} setup [--agent <claude-code|cursor|codex|pi>]... [--project|--global] [--dry-run] [--force] [--json]`,
      1,
      "bad_input",
    );
  }
  for (const flag of ["project", "global", "dry-run", "force"] as const) {
    if (flags[flag] !== undefined && flags[flag] !== true) {
      throw new CliError(`--${flag} is a boolean flag and takes no value.`, 1, "bad_input");
    }
  }
  if (flags.project === true && flags.global === true) {
    throw new CliError("Use either --project or --global, not both.", 1, "bad_input");
  }
  const project = flags.project === true;
  const global = flags.global === true;
  const dryRun = flags["dry-run"] === true;
  const force = flags.force === true;
  const json = isJsonOutput(flags);

  const rawAgents: string[] = [];
  if (flags.agent === true || flags.agent === "") {
    throw new CliError("--agent needs a value: claude-code, cursor, codex, or pi.", 1, "bad_input");
  }
  for (const value of repeated.agent ?? []) rawAgents.push(value);
  if (rawAgents.length === 0 && typeof flags.agent === "string") rawAgents.push(flags.agent);
  const requestedAgents: SetupAgentName[] = [];
  for (const raw of rawAgents) {
    const name = raw.trim().toLowerCase();
    if (!isSetupAgentName(name)) {
      throw new CliError(
        `Unknown agent '${raw.trim()}'. Use claude-code, cursor, codex, or pi.`,
        1,
        "bad_input",
      );
    }
    requestedAgents.push(name);
  }

  const explicitScope: SetupScope | undefined = project ? "project" : global ? "global" : undefined;
  const cwd = process.cwd();
  const env = process.env;
  const defaultScope: SetupScope = explicitScope ?? (findProjectRoot(cwd).git ? "project" : "global");
  const context = resolveSetupContext({
    agents: requestedAgents.length > 0 ? requestedAgents : undefined,
    scope: explicitScope,
    cwd,
    env,
  });
  if (context.targets.length === 0) throw noTargetError(defaultScope);

  const bundled = COORDINATOR_SKILL_MARKDOWN;
  const bundledHash = sha256(bundled);

  interface Planned {
    target: SetupTarget;
    action: SetupAction;
    existing?: string;
  }
  const conflicts: string[] = [];
  const planned: Planned[] = [];
  for (const target of context.targets) {
    let existing: string | undefined;
    if (existsSync(target.path)) {
      try {
        existing = readFileSync(target.path, "utf8");
      } catch (err) {
        throw new CliError(
          `Couldn't read existing skill at '${target.path}': ${(err as Error).message}`,
          1,
          "bad_input",
        );
      }
    }
    if (existing !== undefined && existing !== bundled && !force) {
      conflicts.push(
        `  ${target.path}\n    ${summarizeDifference(existing, bundled)}`,
      );
      continue;
    }
    const action: SetupAction =
      existing === undefined
        ? dryRun
          ? "would-install"
          : "installed"
        : existing === bundled
          ? "up-to-date"
          : dryRun
            ? "would-update"
            : "updated";
    planned.push({ target, action, existing });
  }

  if (conflicts.length > 0) {
    throw new CliError(
      [
        "Existing DeepFactory coordinator skill differs from the bundled version; refusing to overwrite without --force:",
        ...conflicts,
        `Re-run with --force to replace it, or remove/edit the existing file. Example: ${COMMAND} setup --force`,
      ].join("\n"),
      1,
      "bad_input",
    );
  }

  if (!dryRun) {
    for (const item of planned) {
      if (item.action === "installed" || item.action === "updated") {
        atomicWrite(item.target.path, bundled);
      }
    }
  }

  const steps = nextSteps();
  const results = planned.map((item) => ({
    agent: item.target.agent,
    label: item.target.label,
    scope: item.target.scope,
    path: item.target.path,
    action: item.action,
    sha256: bundledHash,
  }));

  if (json) {
    io.stdout(
      `${JSON.stringify(
        {
          dryRun,
          scope: context.scope,
          skill: {
            name: SKILL_NAME,
            source: ".agents/skills/deepfactory-coordinator/SKILL.md",
            sha256: bundledHash,
          },
          installed: results,
          nextSteps: steps,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  for (const result of results) {
    const prefix: Record<SetupAction, string> = {
      installed: "Installed",
      updated: "Updated",
      "up-to-date": "Up to date:",
      "would-install": "Would install",
      "would-update": "Would update",
    };
    const suffix = result.action === "up-to-date" ? ` (sha256 ${bundledHash.slice(0, 12)}...)` : "";
    io.stdout(
      `${prefix[result.action]} ${SKILL_NAME} for ${result.label} (${result.agent}, ${result.scope}): ${result.path}${suffix}\n`,
    );
  }
  if (dryRun) io.stdout("Dry run: no files were written.\n");
  io.stdout(`Next steps:\n${steps.map((step) => `  ${step}`).join("\n")}\n`);
  return 0;
}

function setupHintSuppressed(env: Record<string, string | undefined>): boolean {
  const raw = env.DEEPFACTORY_NO_SETUP_HINT?.trim();
  return Boolean(raw && raw !== "0" && raw.toLowerCase() !== "false");
}

/** A single stderr hint when a coding-agent env marker is present but the skill is not installed. */
export function setupHintFor(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  if (setupHintSuppressed(env)) return undefined;
  const detected = SETUP_AGENTS.filter((agent) => envMarkerDetected(agent.name, env)).map(
    (agent) => agent.name,
  );
  if (detected.length === 0) return undefined;
  const project = findProjectRoot(cwd);
  const missing = detected.filter((agent) => {
    const projectPath = skillPathFor(agent, "project", project.root, env, cwd);
    const globalPath = skillPathFor(agent, "global", project.root, env, cwd);
    return !existsSync(projectPath) && !existsSync(globalPath);
  });
  if (missing.length === 0) return undefined;
  return `Hint: DeepFactory coordinator skill is not installed for ${missing.join(", ")}; run '${COMMAND} setup' to install it.\n`;
}
