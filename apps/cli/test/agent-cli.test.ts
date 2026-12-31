import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../package.json";
import { runCli } from "../src/cli.ts";
import { COMMAND_HELP } from "../src/help.ts";
import { setupAgentTargets, setupHintFor } from "../src/setup.ts";
import { COORDINATOR_SKILL_MARKDOWN } from "../src/skill-content.ts";

const CLI = resolve(import.meta.dir, "../src/index.ts");
const REPO_SKILL = resolve(import.meta.dir, "../../../.agents/skills/deepfactory-coordinator/SKILL.md");
const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function captureCli(argv: string[], env: Record<string, string | undefined> = {}) {
  let stdout = "";
  let stderr = "";
  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(env)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const code = await runCli(argv, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const ENV_MARKERS = [
  "PI_CODING_AGENT",
  "PI_CODING_AGENT_DIR",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
  "CLAUDECODE",
  "CURSOR_TRACE_ID",
  "CURSOR_AGENT",
  "CODEX_HOME",
  "CODEX_SANDBOX",
  "DEEPFACTORY_NO_SETUP_HINT",
  "DEEPFACTORY_SERVER_URL",
  "DEEPFACTORY_API_TOKEN",
  "DEEPFACTORY_FACTORY",
];

function testEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of ENV_MARKERS) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", ...overrides };
}

async function runCliProcess(
  args: string[],
  options: {
    cwd: string;
    home: string;
    env?: Record<string, string | undefined>;
    stdin?: string;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([CLI, ...args], {
    cwd: options.cwd,
    env: testEnv({ HOME: options.home, ...options.env }),
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function tempWorkspace(prefix = "deepfactory-agent-cli-"): { root: string; home: string; repo: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  return { root, home, repo };
}

function gitRepo(repo: string): void {
  const init = Bun.spawnSync(["git", "init", "--quiet", repo], { env: testEnv() });
  if (init.exitCode !== 0) throw new Error(init.stderr.toString());
}

const skillPath = (root: string, marker: string, ...rest: string[]) =>
  join(root, marker, "skills", "deepfactory-coordinator", "SKILL.md", ...rest);

describe("Ticket 7: docs agents reference", () => {
  test("prints versioned text/markdown/json references with every command group and exit code", async () => {
    const version = (await captureCli(["--version"])).stdout.trim().split(" ")[1]!;
    expect(version).toBe(packageJson.version);

    const json = await captureCli(["docs", "agents", "--format", "json"], {
      DEEPFACTORY_SERVER_URL: "http://127.0.0.1:1",
    });
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    const reference = JSON.parse(json.stdout) as {
      command: string;
      version: string;
      exitCodes: Array<{ code: number; kind: string; meaning: string }>;
      commandGroups: Array<{
        group: string;
        name: string;
        description: string;
        usage: string[];
        flags: Array<{ flag: string; description: string }>;
      }>;
      examples: string[];
      setup: { supportedAgents: string[]; targets: Array<{ agent: string; project: string; global: string }> };
      skill: { name: string; source: string };
    };
    expect(reference.command).toBe("deepfactory");
    expect(reference.version).toBe(version);
    expect(reference.skill).toMatchObject({
      name: "deepfactory-coordinator",
      source: ".agents/skills/deepfactory-coordinator/SKILL.md",
    });
    expect(reference.exitCodes.map((entry) => entry.code)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(new Map(reference.exitCodes.map((entry) => [entry.code, entry.kind])).get(8)).toBe("approval_required");
    expect(new Map(reference.exitCodes.map((entry) => [entry.code, entry.kind])).get(9)).toBe("work_failed");

    const groups = new Map(reference.commandGroups.map((group) => [group.group, group]));
    for (const group of [
      "remote",
      "factory",
      "task",
      "runs",
      "blueprint",
      "library",
      "gate",
      "inbox",
      "api",
      "setup",
      "docs",
    ]) {
      expect(groups.has(group)).toBe(true);
    }
    for (const [name, help] of Object.entries(COMMAND_HELP)) {
      const group = groups.get(name);
      expect(group).toBeDefined();
      expect(group!.name).toBe(`deepfactory ${name}`);
      expect(group!.description).toBe(help.description);
      expect(group!.usage).toEqual(help.usage);
      expect(group!.flags).toEqual(
        (help.flags ?? []).map(([flag, description]) => ({ flag, description })),
      );
    }
    expect(reference.examples.join("\n")).toEqual(
      expect.stringContaining("deepfactory task create \"Fix retries\" --factory docs"),
    );
    expect(reference.examples.join("\n")).toEqual(
      expect.stringContaining("deepfactory task start DF-1 --factory docs --kind blueprint"),
    );
    expect(reference.examples.join("\n")).toEqual(
      expect.stringContaining("deepfactory task create \"Audit retry handling\" --factory docs --start --kind agent --worker implementer"),
    );
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory runs follow <run-id>"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory runs show <run-id> --format json"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory runs diff <run-id>"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory library put MEMORY.md"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory library rollback MEMORY.md"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory factory status --factory docs"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory inbox --factory docs"));
    expect(reference.examples.join("\n")).toEqual(expect.stringContaining("deepfactory gate list --factory docs"));
    expect(reference.examples.join("\n")).toEqual(
      expect.stringContaining("deepfactory api GET /api/v1/factories/<id>/tasks"),
    );
    expect(reference.setup.supportedAgents).toEqual(["claude-code", "cursor", "codex", "pi"]);
    expect(reference.setup.targets).toEqual(setupAgentTargets());

    const text = await captureCli(["docs", "agents"], { DEEPFACTORY_SERVER_URL: "http://127.0.0.1:1" });
    expect(text.code).toBe(0);
    expect(text.stderr).toBe("");
    expect(text.stdout).toContain(`# DeepFactory agent CLI reference — deepfactory ${version}`);
    expect(text.stdout).toContain("## Exit codes (agent mode)");
    expect(text.stdout).toContain("| 8 | Needs human approval");
    for (const group of groups.keys()) {
      expect(text.stdout).toContain(`### deepfactory ${group}`);
    }
    expect(text.stdout).toContain("## Canonical examples");
    expect(text.stdout).toContain("## Setup instructions");
    expect(text.stdout).toContain("deepfactory setup --agent pi --project --dry-run");

    const markdown = await captureCli(["docs", "agents", "--format", "markdown"]);
    expect(markdown.code).toBe(0);
    expect(markdown.stderr).toBe("");
    expect(markdown.stdout).toBe(text.stdout);

    const jq = await captureCli(["docs", "agents", "--format", "json", "--jq", ".version"]);
    expect(jq.code).toBe(0);
    expect(JSON.parse(jq.stdout)).toBe(version);

    for (const args of [
      ["--help"],
      ["setup", "--help"],
      ["docs", "--help"],
      ["help", "setup"],
      ["help", "docs"],
    ]) {
      const help = await captureCli(args);
      expect(help.code).toBe(0);
      if (args.includes("docs")) expect(help.stdout).toContain("deepfactory docs agents");
      else expect(help.stdout).toContain("deepfactory setup");
      if (args[0] === "--help") {
        expect(help.stdout).toContain("deepfactory docs");
        expect(help.stdout).toContain("deepfactory setup");
      }
    }
  });

  test("skill content is embedded and contains the required operational guidance", () => {
    expect(readFileSync(REPO_SKILL, "utf8")).toBe(COORDINATOR_SKILL_MARKDOWN);
    expect(COORDINATOR_SKILL_MARKDOWN).toMatch(/^---\nname: deepfactory-coordinator\ndescription: .+\n---\n/);
    for (const phrase of [
      "factory-scoped **manager** key",
      "DEEPFACTORY_EXIT_CODES=agent",
      "DEEPFACTORY_SERVER_URL",
      "DEEPFACTORY_API_TOKEN",
      "DEEPFACTORY_FACTORY",
      "--factory <id|name>",
      "Factory definition",
      "Blueprint Run",
      "Factory Library",
      "Factory Manager",
      "Never self-approve",
      "GATE_APPROVAL_REQUIRES_HUMAN",
      "exits `8`",
      "idempotency-key",
      "deepfactory docs agents",
      "deepfactory api GET /api/v1/factories/<id>/tasks",
      "git commit -s",
      "bun run verify",
      "bun install --frozen-lockfile",
      "~/.specfoundry-services.env",
      "push or merge",
    ]) {
      expect(COORDINATOR_SKILL_MARKDOWN).toContain(phrase);
    }
    expect(COORDINATOR_SKILL_MARKDOWN).not.toContain("Blueprint task");
    expect(COORDINATOR_SKILL_MARKDOWN).not.toContain("workspace");
  });
});

describe("Ticket 7: setup targets, dry-run, force, and isolation", () => {
  test("detects project targets, plans dry-run without writing, then installs and is idempotent", async () => {
    const { home, repo } = tempWorkspace();
    gitRepo(repo);
    for (const marker of [".claude", ".cursor", ".codex", ".agents"]) {
      mkdirSync(join(repo, marker), { recursive: true });
    }

    const dry = await runCliProcess(["setup", "--project", "--dry-run", "--json"], { cwd: repo, home });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stderr).toBe("");
    const plan = JSON.parse(dry.stdout) as {
      dryRun: boolean;
      scope: string;
      installed: Array<{ agent: string; scope: string; path: string; action: string }>;
      nextSteps: string[];
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.scope).toBe("project");
    expect(plan.installed.map((item) => item.agent)).toEqual(["claude-code", "cursor", "codex", "pi"]);
    expect(plan.installed.every((item) => item.scope === "project")).toBe(true);
    expect(plan.installed.every((item) => item.action === "would-install")).toBe(true);
    for (const item of plan.installed) expect(existsSync(item.path)).toBe(false);
    expect(plan.nextSteps).toEqual([
      "deepfactory docs agents",
      "deepfactory remote add <name> <url>",
      "deepfactory factory list",
    ]);

    const installed = await runCliProcess(
      [
        "setup",
        "--agent",
        "pi",
        "--agent",
        "claude-code",
        "--project",
        "--json",
      ],
      { cwd: repo, home },
    );
    expect(installed.code, installed.stderr).toBe(0);
    const result = JSON.parse(installed.stdout) as {
      installed: Array<{ agent: string; scope: string; path: string; action: string; sha256: string }>;
    };
    expect(result.installed.map((item) => item.agent)).toEqual(["pi", "claude-code"]);
    expect(result.installed.every((item) => item.action === "installed")).toBe(true);
    expect(result.installed[0]!.path).toBe(skillPath(repo, ".agents"));
    expect(result.installed[1]!.path).toBe(skillPath(repo, ".claude"));
    for (const item of result.installed) {
      expect(readFileSync(item.path, "utf8")).toBe(COORDINATOR_SKILL_MARKDOWN);
    }

    const again = await runCliProcess(["setup", "--agent", "pi", "--project", "--json"], {
      cwd: repo,
      home,
    });
    expect(again.code, again.stderr).toBe(0);
    const againJson = JSON.parse(again.stdout) as { installed: Array<{ action: string }> };
    expect(againJson.installed).toHaveLength(1);
    expect(againJson.installed[0]!.action).toBe("up-to-date");

    const againDry = await runCliProcess(
      ["setup", "--agent", "pi", "--project", "--dry-run", "--json"],
      { cwd: repo, home },
    );
    expect(againDry.code, againDry.stderr).toBe(0);
    expect((JSON.parse(againDry.stdout) as { installed: Array<{ action: string }> }).installed[0]!.action).toBe(
      "up-to-date",
    );
  });

  test("supports global scope paths via HOME, CODEX_HOME, and PI_CODING_AGENT_DIR", async () => {
    const { root, home, repo } = tempWorkspace();
    const codexHome = join(root, "codex-home");
    const piDir = join(root, "pi-agent");
    for (const marker of [".claude", ".cursor"]) mkdirSync(join(home, marker), { recursive: true });

    const detected = await runCliProcess(["setup", "--global", "--json"], { cwd: repo, home });
    expect(detected.code, detected.stderr).toBe(0);
    const detectedJson = JSON.parse(detected.stdout) as {
      scope: string;
      installed: Array<{ agent: string; scope: string; path: string; action: string }>;
    };
    expect(detectedJson.scope).toBe("global");
    expect(detectedJson.installed.map((item) => item.agent)).toEqual(["claude-code", "cursor"]);
    expect(detectedJson.installed.map((item) => item.path)).toEqual([
      join(home, ".claude", "skills", "deepfactory-coordinator", "SKILL.md"),
      join(home, ".cursor", "skills", "deepfactory-coordinator", "SKILL.md"),
    ]);
    expect(detectedJson.installed.every((item) => item.action === "installed")).toBe(true);

    const custom = await runCliProcess(
      [
        "setup",
        "--agent",
        "codex",
        "--agent",
        "pi",
        "--global",
        "--json",
      ],
      {
        cwd: repo,
        home,
        env: { CODEX_HOME: codexHome, PI_CODING_AGENT_DIR: piDir },
      },
    );
    expect(custom.code, custom.stderr).toBe(0);
    const customJson = JSON.parse(custom.stdout) as {
      installed: Array<{ agent: string; path: string; action: string }>;
    };
    expect(customJson.installed.map((item) => item.path)).toEqual([
      join(codexHome, "skills", "deepfactory-coordinator", "SKILL.md"),
      join(piDir, "skills", "deepfactory-coordinator", "SKILL.md"),
    ]);
    for (const item of customJson.installed) {
      expect(item.action).toBe("installed");
      expect(readFileSync(item.path, "utf8")).toBe(COORDINATOR_SKILL_MARKDOWN);
    }
  });

  test("detects env markers and defaults to project inside git, global outside", async () => {
    const { home, repo } = tempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "deepfactory-agent-cli-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));

    const envProject = await runCliProcess(
      ["setup", "--agent", "cursor", "--project", "--json"],
      { cwd: repo, home, env: { CURSOR_TRACE_ID: "trace" } },
    );
    expect(envProject.code, envProject.stderr).toBe(0);
    expect(
      (JSON.parse(envProject.stdout) as { installed: Array<{ path: string }> }).installed[0]!.path,
    ).toBe(skillPath(repo, ".cursor"));

    gitRepo(repo);
    const projectTwo = tempWorkspace();
    gitRepo(projectTwo.repo);
    const defaultProject = await runCliProcess(["setup", "--dry-run", "--json"], {
      cwd: projectTwo.repo,
      home: projectTwo.home,
      env: { CURSOR_TRACE_ID: "trace" },
    });
    expect(defaultProject.code, defaultProject.stderr).toBe(0);
    const defaultProjectJson = JSON.parse(defaultProject.stdout) as {
      scope: string;
      installed: Array<{ agent: string; path: string; action: string }>;
    };
    expect(defaultProjectJson.scope).toBe("project");
    expect(defaultProjectJson.installed[0]).toMatchObject({
      agent: "cursor",
      path: skillPath(projectTwo.repo, ".cursor"),
      action: "would-install",
    });

    const defaultGlobal = await runCliProcess(
      ["setup", "--dry-run", "--json"],
      {
        cwd: outside,
        home,
        env: { CLAUDECODE: "1", CURSOR_TRACE_ID: "trace" },
      },
    );
    expect(defaultGlobal.code, defaultGlobal.stderr).toBe(0);
    const globalJson = JSON.parse(defaultGlobal.stdout) as {
      scope: string;
      installed: Array<{ agent: string; scope: string; path: string }>;
    };
    expect(globalJson.scope).toBe("global");
    expect(globalJson.installed.map((item) => item.agent)).toEqual(["claude-code", "cursor"]);
    expect(globalJson.installed.map((item) => item.path)).toEqual([
      join(home, ".claude", "skills", "deepfactory-coordinator", "SKILL.md"),
      join(home, ".cursor", "skills", "deepfactory-coordinator", "SKILL.md"),
    ]);
  });

  test("requires --force for differing existing skills and shows a hash/diff summary", async () => {
    const { home, repo } = tempWorkspace();
    const installed = await runCliProcess(["setup", "--agent", "pi", "--project", "--json"], {
      cwd: repo,
      home,
    });
    expect(installed.code, installed.stderr).toBe(0);
    const target = skillPath(repo, ".agents");
    writeFileSync(target, "user edited skill\n");
    const original = readFileSync(target, "utf8");

    const refused = await runCliProcess(
      ["setup", "--agent", "pi", "--project", "--exit-codes=agent"],
      { cwd: repo, home },
    );
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("refusing to overwrite without --force");
    expect(refused.stderr).toContain("sha256");
    expect(refused.stderr).toContain('"user edited skill"');
    expect(readFileSync(target, "utf8")).toBe(original);

    const refusedJson = await runCliProcess(
      ["setup", "--agent", "pi", "--project", "--json", "--exit-codes=agent"],
      { cwd: repo, home },
    );
    expect(refusedJson.code).toBe(1);
    expect(refusedJson.stdout).toBe("");
    const error = JSON.parse(refusedJson.stderr.trim()) as {
      error: string;
      code: string;
      exitCode: number;
    };
    expect(error.code).toBe("BAD_INPUT");
    expect(error.exitCode).toBe(1);
    expect(error.error).toContain("--force");
    expect(error.error).toContain("sha256");
    expect(readFileSync(target, "utf8")).toBe(original);

    const forcedDry = await runCliProcess(
      ["setup", "--agent", "pi", "--project", "--force", "--dry-run", "--json"],
      { cwd: repo, home },
    );
    expect(forcedDry.code, forcedDry.stderr).toBe(0);
    expect((JSON.parse(forcedDry.stdout) as { installed: Array<{ action: string }> }).installed[0]!.action).toBe(
      "would-update",
    );
    expect(readFileSync(target, "utf8")).toBe(original);

    const forced = await runCliProcess(["setup", "--agent", "pi", "--project", "--force"], {
      cwd: repo,
      home,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stdout).toContain("Updated deepfactory-coordinator");
    expect(readFileSync(target, "utf8")).toBe(COORDINATOR_SKILL_MARKDOWN);
  });

  test("errors clearly when no target is detected and lists supported targets", async () => {
    const { home, repo } = tempWorkspace();
    const result = await runCliProcess(["setup", "--project", "--exit-codes=agent"], { cwd: repo, home });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("No coding-agent environment detected for project scope");
    for (const agent of ["claude-code", "cursor", "codex", "pi"]) {
      expect(result.stderr).toContain(agent);
    }
    expect(result.stderr).toContain("--agent pi --project");
    expect(existsSync(join(repo, ".claude"))).toBe(false);
    expect(existsSync(join(repo, ".agents"))).toBe(false);

    const json = await runCliProcess(["setup", "--project", "--json"], { cwd: repo, home });
    expect(json.code).toBe(1);
    expect(json.stdout).toBe("");
    const error = JSON.parse(json.stderr.trim()) as { code: string; error: string };
    expect(error.code).toBe("BAD_INPUT");
    expect(error.error).toContain("Supported targets");

    const unknown = await runCliProcess(["setup", "--agent", "unknown", "--project"], { cwd: repo, home });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("Unknown agent 'unknown'");
  });

  test("writes only the skill file: never keys/config or AGENTS.md", async () => {
    const { root, home, repo } = tempWorkspace();
    writeFileSync(join(repo, "AGENTS.md"), "# Project instructions\nDo not touch.\n");
    const result = await runCliProcess(["setup", "--agent", "pi", "--project"], { cwd: repo, home });
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# Project instructions\nDo not touch.\n");
    expect(existsSync(join(home, ".config", "deepfactory"))).toBe(false);
    expect(existsSync(join(root, "servers.json"))).toBe(false);
    expect(readFileSync(skillPath(repo, ".agents"), "utf8")).toBe(COORDINATOR_SKILL_MARKDOWN);
  });
});

describe("Ticket 7: setup hint", () => {
  test("suggests setup once on stderr in a coding-agent env, and stays quiet in JSON or when suppressed", async () => {
    const { home, repo } = tempWorkspace();
    const args = ["validate", SAMPLE_FACTORY];

    const hinted = await runCliProcess(args, {
      cwd: repo,
      home,
      env: { PI_CODING_AGENT: "true" },
    });
    expect(hinted.code, hinted.stderr).toBe(0);
    expect(hinted.stdout).toContain("Valid Open Factory Spec v0.2.0");
    expect(hinted.stderr).toBe(
      "Hint: DeepFactory coordinator skill is not installed for pi; run 'deepfactory setup' to install it.\n",
    );

    const claudeHint = await runCliProcess(args, {
      cwd: repo,
      home,
      env: { CLAUDECODE: "1" },
    });
    expect(claudeHint.code, claudeHint.stderr).toBe(0);
    expect(claudeHint.stderr).toContain("not installed for claude-code");

    const json = await runCliProcess([...args, "--format", "json"], {
      cwd: repo,
      home,
      env: { PI_CODING_AGENT: "true" },
    });
    expect(json.code, json.stderr).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout).ok).toBe(true);

    const suppressed = await runCliProcess(args, {
      cwd: repo,
      home,
      env: { PI_CODING_AGENT: "true", DEEPFACTORY_NO_SETUP_HINT: "1" },
    });
    expect(suppressed.code, suppressed.stderr).toBe(0);
    expect(suppressed.stderr).toBe("");

    const noMarker = await runCliProcess(args, { cwd: repo, home });
    expect(noMarker.code, noMarker.stderr).toBe(0);
    expect(noMarker.stderr).toBe("");

    const installed = await runCliProcess(["setup", "--agent", "pi", "--project"], {
      cwd: repo,
      home,
      env: { PI_CODING_AGENT: "true" },
    });
    expect(installed.code, installed.stderr).toBe(0);
    const quietAfterSetup = await runCliProcess(args, {
      cwd: repo,
      home,
      env: { PI_CODING_AGENT: "true" },
    });
    expect(quietAfterSetup.code, quietAfterSetup.stderr).toBe(0);
    expect(quietAfterSetup.stderr).toBe("");
  });

  test("setupHintFor honours DEEPFACTORY_NO_SETUP_HINT and installed contexts", () => {
    const { home, repo } = tempWorkspace();
    expect(
      setupHintFor({ PI_CODING_AGENT: "true", DEEPFACTORY_NO_SETUP_HINT: "1", HOME: home }, repo),
    ).toBeUndefined();
    expect(setupHintFor({ PI_CODING_AGENT: "true", HOME: home }, repo)).toContain("deepfactory setup");
    expect(setupHintFor({ HOME: home }, repo)).toBeUndefined();
  });
});
