import { DEFAULT_SANDBOX_IMAGE, sandboxImageNames } from "@deepagentsdk/factory-protocol";
import {
  computeRunnerHash,
  type BlueprintGate,
  type CompiledFactory,
  type ExecutionModel,
  type McpServerEntry,
  type NetworkPolicy,
  type RepositoryDecl,
  type ResolvedBlueprint,
  type ResolvedBlueprintStage,
  type ResolvedRunner,
  type ResolvedScorer,
  type ResolvedWorker,
} from "@deepagentsdk/factory-spec";
import { DEFAULT_RUN_LIMITS } from "./run-limits.ts";

/**
 * What a factory that comes from a repo may ask for. Its author may be hostile, so anything that
 * isn't listed here is refused, lowered or left out.
 */
export interface RepoFactoryLimits {
  /** Agent CLIs the server can start. */
  agents: readonly string[];
  /** Docker images a runner may use. */
  images: readonly string[];
  /** Exact host names the sandbox may reach. */
  hosts: readonly string[];
  /** Names of the secrets given to this repo. */
  secrets: readonly string[];
  vcpus: number;
  memoryGb: number;
  files: number;
  bytes: number;
  stages: number;
  scorers: number;
}

const PACKAGE_HOSTS = [
  "crates.io",
  "files.pythonhosted.org",
  "index.crates.io",
  "nodejs.org",
  "proxy.golang.org",
  "pypi.org",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "rubygems.org",
  "static.crates.io",
  "sum.golang.org",
];

const GITHUB_HOSTS = [
  "api.github.com",
  "codeload.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

/** What the server's owner can change for every repo, under `repoFactories` in runtime.yaml. */
export interface RepoFactorySettings {
  /** Hosts to allow as well. */
  hosts?: string[];
  /** Docker images to allow as well. */
  images?: string[];
}

export function buildRepoFactoryLimits(options: {
  agents: readonly string[];
  /** The repo's clone address. Its host is allowed. */
  cloneUrl: string;
  /** The server's own, trusted factory. Repos may use its images and hosts. */
  serverFactory?: CompiledFactory;
  secrets?: readonly string[];
  settings?: RepoFactorySettings;
  /** The most the server gives one run's sandbox. */
  size?: Partial<Pick<RepoFactoryLimits, "vcpus" | "memoryGb">>;
}): RepoFactoryLimits {
  const { serverFactory, settings, size } = options;
  const gitHost = new URL(options.cloneUrl).hostname;
  const serverPolicies = [
    serverFactory?.networkPolicy,
    ...Object.values(serverFactory?.workers ?? {}).map((worker) => worker.networkPolicy),
  ];
  const hosts = new Set([
    ...PACKAGE_HOSTS,
    ...(gitHost === "github.com" ? GITHUB_HOSTS : [gitHost]),
    ...serverPolicies.flatMap((policy) => policy?.allowedHosts ?? []).map(normalizeHost),
    ...(settings?.hosts ?? []).map(normalizeHost),
  ]);
  hosts.delete("");
  const images = new Set([DEFAULT_SANDBOX_IMAGE, ...(settings?.images ?? [])].flatMap(sandboxImageNames));
  for (const runner of Object.values(serverFactory?.runners ?? {})) {
    if (runner.linux) images.add(runner.linux.dockerImage);
  }
  return {
    agents: options.agents,
    images: [...images],
    hosts: [...hosts].sort(),
    secrets: options.secrets ?? [],
    vcpus: size?.vcpus ?? DEFAULT_RUN_LIMITS.vcpus,
    memoryGb: size?.memoryGb ?? DEFAULT_RUN_LIMITS.memoryGb,
    files: 200,
    bytes: 1024 * 1024,
    stages: 100,
    scorers: 10,
  };
}

export type ConfinedFactoryResult =
  | { ok: true; factory: CompiledFactory; notices: string[] }
  | { ok: false; problems: string[] };

const NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]{0,99}$/u;
const MCP_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9][\w.:/@[\]-]{0,119}$/;
const REASONING_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const MAX_PROBLEMS = 50;

/** Makes text from a repo safe to print: no terminal codes, and not endless. */
export function cleanText(text: string, maxLength = 300): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}...` : clean;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "");
}

/** Whether a model or reasoning level is safe to put on an agent's command line. */
export function isSafeModel(model: string | undefined, reasoningLevel: string | undefined): boolean {
  return (
    (model === undefined || MODEL_RE.test(model)) &&
    (reasoningLevel === undefined || REASONING_RE.test(reasoningLevel))
  );
}

/** `name in Object.prototype` covers `constructor`, `toString`, `__proto__` and the rest. */
function isSafeName(name: string, pattern: RegExp = NAME_RE): boolean {
  return pattern.test(name) && !name.includes("..") && !/[. ]$/.test(name) &&
    !(name in Object.prototype) && name !== "prototype";
}

/**
 * Checks a compiled factory against the limits and returns a new one built only from fields that
 * were checked. Run that copy, never the original.
 */
export function confineRepoFactory(
  source: CompiledFactory,
  repository: { codeForge: string; owner: string; name: string },
  limits: RepoFactoryLimits,
): ConfinedFactoryResult {
  const problems = new Set<string>();
  const notices = new Set<string>();
  const refuse = (message: string) => problems.add(cleanText(message));
  const notice = (message: string) => notices.add(cleanText(message));

  const checkName = (kind: string, name: string, pattern?: RegExp): boolean => {
    if (isSafeName(name, pattern)) return true;
    refuse(`The ${kind} name "${name}" isn't allowed. Use letters, numbers, - and _.`);
    return false;
  };
  const checkReference = (kind: string, name: string, known: object): string => {
    if (!Object.hasOwn(known, name)) refuse(`There's no ${kind} called "${name}".`);
    return name;
  };
  const checkSecret = (name: string): string => {
    if (!limits.secrets.includes(name)) {
      refuse(`The secret "${name}" hasn't been given to this repo.`);
    }
    return name;
  };
  const ignoreExtensions = (item: { extensions?: Record<string, unknown> }) => {
    if (item.extensions) notice("Settings that start with x- are ignored.");
  };
  const isThisRepo = (repo: RepositoryDecl) =>
    repo.owner.toLowerCase() === repository.owner.toLowerCase() &&
    repo.name.toLowerCase() === repository.name.toLowerCase();

  const checkExecution = (execution: ExecutionModel): ExecutionModel => {
    const model = execution.kind === "model" ? execution.model : execution.harness.model;
    if (!MODEL_RE.test(model)) refuse(`The model name "${model}" isn't allowed.`);
    if (execution.kind === "model") return { kind: "model", model };

    const { harness } = execution;
    ignoreExtensions(harness);
    if (!limits.agents.includes(harness.type)) {
      refuse(`This server doesn't have the agent "${harness.type}".`);
    }
    if (harness.reasoningLevel !== undefined && !REASONING_RE.test(harness.reasoningLevel)) {
      refuse(`The reasoning level "${harness.reasoningLevel}" isn't allowed.`);
    }
    return {
      kind: "harness",
      harness: {
        type: harness.type,
        model,
        ...(harness.reasoningLevel !== undefined ? { reasoningLevel: harness.reasoningLevel } : {}),
        ...(harness.auth?.source === "secret"
          ? { auth: { source: "secret", secretName: checkSecret(harness.auth.secretName ?? "") } }
          : harness.auth
            ? { auth: { source: "environment" } }
            : {}),
      },
    };
  };

  const checkMcpServers = (
    servers: Record<string, McpServerEntry>,
  ): Record<string, McpServerEntry> => {
    const checked: Record<string, McpServerEntry> = {};
    for (const [name, entry] of Object.entries(servers)) {
      if (!checkName("MCP server", name, MCP_NAME_RE)) continue;
      ignoreExtensions(entry);
      if (entry.url !== undefined) {
        const url = URL.parse(entry.url.trim());
        const host = url?.hostname ?? "";
        if (!url || !limits.hosts.includes(host)) {
          refuse(`The MCP server "${name}" uses the host "${host || entry.url}", which isn't on this server's list.`);
          continue;
        }
        for (const [header, value] of Object.entries(entry.headers ?? {})) {
          if (!HEADER_NAME_RE.test(header) || isBuiltIn(header) || /[\r\n\0]/.test(value)) {
            refuse(`The MCP server "${name}" has a header that isn't allowed: "${header}".`);
          }
        }
        checked[name] = {
          url: url.href,
          ...(entry.headers ? { headers: { ...entry.headers } } : {}),
        };
      } else if (entry.command !== undefined) {
        for (const [variable, value] of Object.entries(entry.env ?? {})) {
          if (!ENV_NAME_RE.test(variable) || isBuiltIn(variable) || value.includes("\0")) {
            refuse(`The MCP server "${name}" has a variable that isn't allowed: "${variable}".`);
          }
        }
        checked[name] = {
          command: entry.command,
          ...(entry.args ? { args: [...entry.args] } : {}),
          ...(entry.env ? { env: { ...entry.env } } : {}),
        };
      }
    }
    return checked;
  };

  const checkNetwork = (policy: NetworkPolicy | null): NetworkPolicy => {
    if (policy) ignoreExtensions(policy);
    const denied = (policy?.deniedHosts ?? []).map(normalizeHost);
    // Without `allowedHosts`, the spec opens every host. A repo's factory gets the server's list.
    // An empty policy still means no hosts, as the spec says.
    const asked =
      policy?.allowedHosts?.map(normalizeHost) ??
      (policy && !policy.deniedHosts?.length ? [] : limits.hosts);
    for (const host of asked) {
      if (!limits.hosts.includes(host)) refuse(`The host "${host}" isn't on this server's list.`);
    }
    return { allowedHosts: [...new Set(asked)].filter((host) => !denied.includes(host)) };
  };

  const checkRunner = (runner: ResolvedRunner): ResolvedRunner => {
    ignoreExtensions(runner);
    if (runner.os !== "linux") {
      refuse(`The runner "${runner.name}" needs ${runner.os}. Only linux is available.`);
    }
    const dockerImage = runner.linux?.dockerImage ?? DEFAULT_SANDBOX_IMAGE;
    if (!limits.images.includes(dockerImage)) {
      refuse(`The runner "${runner.name}" uses the image "${dockerImage}", which this server doesn't use.`);
    }
    const credential = runner.linux?.registryCredentialSecretName;
    if (credential !== undefined) checkSecret(credential);
    if (runner.setupCommands.length > 0) {
      refuse(`The runner "${runner.name}" has setup commands, which aren't allowed.`);
    }
    const asked = runner.instanceShape;
    const instanceShape = {
      vcpus: Math.min(asked?.vcpus ?? limits.vcpus, limits.vcpus),
      memoryGb: Math.min(asked?.memoryGb ?? limits.memoryGb, limits.memoryGb),
    };
    if (asked && (asked.vcpus > limits.vcpus || asked.memoryGb > limits.memoryGb)) {
      notice(
        `The runner "${runner.name}" gets ${instanceShape.vcpus} CPUs and ${instanceShape.memoryGb} GB, less than it asks for.`,
      );
    }
    if (runner.capabilities.computerUse) {
      refuse(`The runner "${runner.name}" enables computerUse, which isn't supported.`);
    }
    return {
      name: runner.name,
      ...(runner.description !== undefined ? { description: runner.description } : {}),
      os: "linux",
      ...(runner.arch ? { arch: runner.arch } : {}),
      linux: {
        dockerImage,
        ...(credential !== undefined ? { registryCredentialSecretName: credential } : {}),
      },
      instanceShape,
      capabilities: { computerUse: false },
      setupCommands: [],
      runnerHash: computeRunnerHash({
        os: "linux",
        arch: runner.arch,
        dockerImage,
        setupCommands: [],
      }),
    };
  };

  const thisRepo: RepositoryDecl = { ...repository, deferred: false };

  const checkSkills = (skills: ResolvedWorker["skills"]): ResolvedWorker["skills"] =>
    skills.map((skill) => {
      checkName("skill", skill.name);
      return {
        name: skill.name,
        scope: skill.scope,
        relativePath: skill.relativePath,
        content: skill.content,
      };
    });

  const checkWorker = (worker: ResolvedWorker): ResolvedWorker => {
    ignoreExtensions(worker);
    if (worker.hooks.length > 0) refuse("Hooks aren't allowed.");
    return {
      name: worker.name,
      role: worker.role,
      ...(worker.description !== undefined ? { description: worker.description } : {}),
      prompt: worker.prompt,
      execution: checkExecution(worker.execution),
      ...(worker.runner !== undefined
        ? { runner: checkReference("runner", worker.runner, source.runners) }
        : {}),
      secrets: worker.secrets.map(checkSecret),
      mcpServers: checkMcpServers(worker.mcpServers),
      requiredRepos: [thisRepo],
      skills: checkSkills(worker.skills),
      hooks: [],
      networkPolicy: checkNetwork(worker.networkPolicy),
      spawnableBy: worker.spawnableBy.map((name) =>
        checkReference("worker", name, source.workers),
      ),
    };
  };

  const stageIndex: ResolvedBlueprint["stageIndex"] = {};
  let stageCount = 0;
  const checkGates = (gates: BlueprintGate[]): BlueprintGate[] =>
    gates.map((gate) => {
      checkName("gate", gate.name);
      return {
        name: gate.name,
        ...(gate.when !== undefined ? { when: gate.when } : {}),
        prompt: gate.prompt,
        outputs: gate.outputs,
      };
    });
  const copyEdges = (edges: ResolvedBlueprint["start"]) =>
    edges.map(({ stage, when }) => ({ stage, ...(when !== undefined ? { when } : {}) }));
  const checkStages = (
    stages: Record<string, ResolvedBlueprintStage>,
    scopePath: string[],
  ): Record<string, ResolvedBlueprintStage> => {
    const checked: Record<string, ResolvedBlueprintStage> = {};
    for (const [name, stage] of Object.entries(stages)) {
      stageCount += 1;
      if (stageCount > limits.stages) {
        refuse(`The Blueprint has more than ${limits.stages} stages.`);
        return checked;
      }
      if (!checkName("stage", name)) continue;
      ignoreExtensions(stage);
      const shared = {
        name,
        ...(stage.displayName !== undefined ? { displayName: stage.displayName } : {}),
        ...(stage.description !== undefined ? { description: stage.description } : {}),
        worker: checkReference("worker", stage.worker, source.workers),
        ...(stage.inputs !== undefined ? { inputs: stage.inputs } : {}),
        ...(stage.outputs !== undefined ? { outputs: stage.outputs } : {}),
        gates: checkGates(stage.gates),
        to: copyEdges(stage.to),
      };
      stageIndex[name] = { scopePath, worker: stage.worker, kind: stage.kind };
      checked[name] =
        stage.kind === "scope"
          ? {
              kind: "scope",
              ...shared,
              start: copyEdges(stage.start),
              stages: checkStages(stage.stages, [...scopePath, name]),
            }
          : {
              kind: "leaf",
              ...shared,
              prompt: stage.prompt,
              ...(stage.promptFile !== undefined ? { promptFile: stage.promptFile } : {}),
            };
    }
    return checked;
  };

  const checkScorer = (scorer: ResolvedScorer): ResolvedScorer => {
    ignoreExtensions(scorer);
    const { target } = scorer;
    if (target.kind === "workers") {
      for (const name of target.workers) checkReference("worker", name, source.workers);
    } else if (target.kind === "stages") {
      for (const name of target.stages) checkReference("stage", name, stageIndex);
    }
    if (scorer.model !== undefined && !MODEL_RE.test(scorer.model)) {
      refuse(`The model name "${scorer.model}" isn't allowed.`);
    }
    return {
      slug: scorer.slug,
      name: scorer.name,
      ...(scorer.description !== undefined ? { description: scorer.description } : {}),
      rubric: scorer.rubric,
      target:
        target.kind === "workers"
          ? { kind: "workers", workers: [...target.workers] }
          : target.kind === "stages"
            ? { kind: "stages", stages: [...target.stages] }
            : { kind: "task" },
      output: "classification",
      labels: scorer.labels.map(({ value, score, description }) => ({
        value,
        score,
        ...(description !== undefined ? { description } : {}),
      })),
      passingScore: scorer.passingScore,
      samplingRate: scorer.samplingRate,
      ...(scorer.model !== undefined ? { model: scorer.model } : {}),
      ...(scorer.runner !== undefined
        ? { runner: checkReference("runner", scorer.runner, source.runners) }
        : {}),
      secrets: scorer.secrets.map(checkSecret),
      mcpServers: checkMcpServers(scorer.mcpServers),
    };
  };

  const checkEach = <T>(
    kind: string,
    items: Record<string, T>,
    check: (item: T) => T,
  ): Record<string, T> => {
    const checked: Record<string, T> = {};
    for (const [name, item] of Object.entries(items)) {
      if (checkName(kind, name)) checked[name] = check(item);
    }
    return checked;
  };

  ignoreExtensions(source);
  const { blueprint } = source;
  if (blueprint) ignoreExtensions(blueprint);
  const others = source.repositories.filter((repo) => !isThisRepo(repo));
  if (others.length > 0) {
    notice(
      `Only ${repository.owner}/${repository.name} is used. Left out: ${others.map((repo) => `${repo.owner}/${repo.name}`).join(", ")}.`,
    );
  }
  if (source.integrations.length > 0) {
    refuse("Integrations aren't supported.");
  }
  const cloudProviderKeys = Object.keys(source.cloudProviders ?? {}).filter((k) => !k.startsWith("x-"));
  if (cloudProviderKeys.length > 0) {
    refuse("Cloud providers aren't supported.");
  }
  const leftOut = Object.entries({
    schedules: Object.keys(source.automations),
    webhooks: Object.keys(source.webhooks),
    benchmarks: Object.keys(source.benchmarks),
  }).filter(([, items]) => items.length > 0);
  if (leftOut.length > 0) {
    notice(`Left out, because a repo can't set them up: ${leftOut.map(([kind]) => kind).join(", ")}.`);
  }
  if (Object.keys(source.scorers).length > limits.scorers) {
    refuse(`The factory has more than ${limits.scorers} scorers.`);
  }

  const factory: CompiledFactory = {
    schemaVersion: source.schemaVersion,
    // The files are gone once the factory is read, so nothing may load more of them later.
    rootDir: "",
    name: cleanText(source.name, 100),
    ...(source.description !== undefined ? { description: source.description } : {}),
    codeForges: [repository.codeForge],
    repositories: [thisRepo],
    secrets: source.secrets.map(checkSecret),
    mcpServers: checkMcpServers(source.mcpServers),
    networkPolicy: checkNetwork(source.networkPolicy),
    integrations: [],
    foreman: checkReference("worker", source.foreman, source.workers),
    workers: checkEach("worker", source.workers, checkWorker),
    runners: checkEach("runner", source.runners, checkRunner),
    skills: checkSkills(source.skills),
    ...(blueprint
      ? {
          blueprint: {
            worker: checkReference("worker", blueprint.worker, source.workers),
            start: copyEdges(blueprint.start),
            stages: checkStages(blueprint.stages, []),
            stageIndex,
          },
        }
      : {}),
    automations: {},
    webhooks: {},
    scorers: checkEach("scorer", source.scorers, checkScorer),
    benchmarks: {},
  };

  return problems.size > 0
    ? { ok: false, problems: [...problems].slice(0, MAX_PROBLEMS) }
    : { ok: true, factory, notices: [...notices] };
}

function isBuiltIn(name: string): boolean {
  return name in Object.prototype;
}
