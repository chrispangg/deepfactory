import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  compileFactory,
  type CompiledFactory,
  type Diagnostic,
  type ExecutionModel,
  type ResolvedBlueprintStage,
} from "@specfoundry/spec";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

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
  stages: Record<string, ResolvedBlueprintStage>,
  indent = "  ",
): string[] {
  const lines: string[] = [];
  for (const stage of Object.values(stages)) {
    const gates =
      stage.gates.length > 0 ? ` [gates: ${stage.gates.map((g) => g.name).join(", ")}]` : "";
    const edges = stage.to.map((e) => (e.when ? `${e.stage} (conditional)` : e.stage)).join(", ");
    lines.push(`${indent}- ${stage.name} (${stage.kind}, worker=${stage.worker})${gates} -> ${edges}`);
    if (stage.kind === "scope") {
      lines.push(...formatBlueprintStages(stage.stages, `${indent}  `));
    }
  }
  return lines;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json" || token === "--help" || token === "-h") {
      flags[token.replace(/^-+/, "")] = true;
    } else if (token === "--worker" && i + 1 < args.length) {
      flags.worker = args[++i]!;
    } else if (token.startsWith("--")) {
      flags[token.slice(2)] = true;
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      "specfoundry — Open Factory Spec (v0.2.0) runtime CLI",
      "",
      "Usage:",
      "  specfoundry validate [dir] [--json]               Validate a Factory tree against v0.2.0 schemas & SPEC.md",
      "  specfoundry inspect  [dir] [--worker <name>] [--json]  Print resolved effective Factory IR",
      "  specfoundry doctor   [dir]                        Check local prerequisites (Bun, Git, Docker, secrets)",
      "",
    ].join("\n"),
  );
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
    `Foreman: ${factory.foreman}`,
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
    lines.push(...formatBlueprintStages(factory.blueprint.stages));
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

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp(io);
    return 0;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.help || flags.h) {
    printHelp(io);
    return 0;
  }

  const targetDir = resolve(positional[0] ?? ".");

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

    io.stdout("SpecFoundry Doctor:\n");
    for (const c of checks) {
      io.stdout(`  [${c.ok ? "OK" : "MISSING"}] ${c.name}: ${c.detail}\n`);
    }
    return 0;
  }

  io.stderr(`Unknown command '${command}'. Run 'specfoundry --help' for usage.\n`);
  return 1;
}
