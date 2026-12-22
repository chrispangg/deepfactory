import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@specfoundry/adapter-harness-claude";
import { CodexHarnessAdapter } from "@specfoundry/adapter-harness-codex";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { DockerSandboxProvider, LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import type { HarnessAdapter, NormalizedEvent, SandboxProvider } from "@specfoundry/protocol";
import {
  compileFactory,
  computeRunnerHash,
  type CompiledFactory,
  type Diagnostic,
  type ExecutionModel,
  type ResolvedBlueprintStage,
  type ResolvedRunner,
} from "@specfoundry/spec";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const VALUE_FLAGS = new Set(["worker", "harness", "sandbox", "secrets-file", "dir"]);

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
      return `[error:${event.code}] ${event.message}`;
    case "stage_transition":
      return `[stage] ${event.fromStage ?? "start"} -> ${event.toStage}`;
    case "gate_opened":
      return `[gate:open] ${event.gateName}: ${event.prompt}`;
    case "gate_answered":
      return `[gate:answered] ${event.gateName}: ${event.answer}`;
  }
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

function printHelp(io: CliIo): void {
  io.stdout(
    [
      "specfoundry — Open Factory Spec (v0.2.0) runtime CLI",
      "",
      "Usage:",
      "  specfoundry validate [dir] [--json]                    Validate a Factory tree against v0.2.0 schemas & SPEC.md",
      "  specfoundry inspect  [dir] [--worker <name>] [--json]  Print resolved effective Factory IR",
      "  specfoundry run      <prompt> [dir] [--worker <name>] [--harness claude-code|codex|mock] [--sandbox docker|local] [--secrets-file <path>] [--json]",
      "  specfoundry doctor   [dir]                             Check local prerequisites (Bun, Git, Docker, secrets)",
      "",
    ].join("\n"),
  );
}

function createHarnessAdapter(type: string): HarnessAdapter {
  switch (type) {
    case "claude-code":
      return new ClaudeCodeHarnessAdapter();
    case "codex":
      return new CodexHarnessAdapter();
    case "mock":
      return new MockHarnessAdapter();
    default:
      throw new Error(`Unsupported harness '${type}'. Supported: claude-code, codex, mock.`);
  }
}

function createSandboxProvider(kind: string): SandboxProvider {
  switch (kind) {
    case "docker":
      return new DockerSandboxProvider();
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

  if (command === "run") {
    const prompt = positional[0];
    if (!prompt) {
      io.stderr("Missing required <prompt> argument. Example: specfoundry run \"Fix bug\" examples/sample-factory\n");
      return 1;
    }

    const factoryDir = resolve(
      typeof flags.dir === "string" ? flags.dir : (positional[1] ?? "."),
    );
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) {
      io.stderr(`Cannot run invalid factory at ${factoryDir}:\n`);
      for (const d of compiled.diagnostics) {
        io.stderr(`${formatDiagnostic(d)}\n`);
      }
      return 1;
    }

    const { factory } = compiled;
    const workerName = typeof flags.worker === "string" ? flags.worker : factory.foreman;
    const worker = factory.workers[workerName];
    if (!worker) {
      io.stderr(
        `Unknown worker '${workerName}'. Available: ${Object.keys(factory.workers).join(", ")}\n`,
      );
      return 1;
    }

    const harnessType =
      typeof flags.harness === "string"
        ? flags.harness
        : worker.execution.kind === "harness"
          ? worker.execution.harness.type
          : "claude-code";
    const sandboxKind = typeof flags.sandbox === "string" ? flags.sandbox : "docker";
    const secretsFile =
      typeof flags["secrets-file"] === "string"
        ? resolve(flags["secrets-file"])
        : join(factoryDir, ".env.secrets");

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
        linux: { dockerImage: "node:22-bookworm" },
        capabilities: { computerUse: false },
        setupCommands: [],
        runnerHash: computeRunnerHash({
          os: "linux",
          dockerImage: "node:22-bookworm",
          setupCommands: [],
        }),
      };

    // Resolve secrets (skip strict failure on mock harness when secrets aren't configured locally)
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
    const target = await sandbox.resolveRunner(runnerSpec);
    const handle = await sandbox.allocate({
      taskId,
      runId,
      target,
      env: resolvedSecrets,
      networkPolicy: worker.networkPolicy,
    });

    try {
      const stagedFiles = harness.buildStagedFiles({
        systemPrompt: worker.prompt,
        skills: worker.skills,
        mcpServers: worker.mcpServers,
      });
      await sandbox.putFiles(handle, stagedFiles);

      const model =
        worker.execution.kind === "model" ? worker.execution.model : worker.execution.harness.model;
      const reasoningLevel =
        worker.execution.kind === "harness" ? worker.execution.harness.reasoningLevel : undefined;

      const cmdSpec = harness.buildCommand({
        prompt,
        model,
        reasoningLevel,
        authEnv: resolvedSecrets,
      });

      let lineBuf = "";
      let exitCode = 0;

      for await (const chunk of sandbox.execStream(handle, {
        cmd: cmdSpec.cmd,
        env: cmdSpec.env,
      })) {
        if (chunk.stream === "stdout") {
          lineBuf += chunk.data;
          const lines = lineBuf.split("\n");
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const event = harness.parseOutputLine(line);
            if (!event) continue;
            if (flags.json) {
              io.stdout(`${JSON.stringify(event)}\n`);
            } else {
              io.stdout(`${formatNormalizedEvent(event)}\n`);
            }
          }
        } else if (chunk.stream === "stderr" && chunk.data.trim()) {
          io.stderr(chunk.data);
        } else if (chunk.stream === "exit") {
          exitCode = chunk.code;
        }
      }

      if (lineBuf.trim()) {
        const event = harness.parseOutputLine(lineBuf);
        if (event) {
          io.stdout(flags.json ? `${JSON.stringify(event)}\n` : `${formatNormalizedEvent(event)}\n`);
        }
      }

      return exitCode;
    } finally {
      await sandbox.release(handle);
    }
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
