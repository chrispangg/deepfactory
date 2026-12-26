import { createHash } from "node:crypto";
import { basename, extname, join, normalize, relative, resolve } from "node:path";
import { resolveFactoryExtends, resolveWorkerExtends } from "./extends.ts";
import {
  listDirectoryEntriesNoSymlink,
  normalizeLineEndings,
  parseFrontmatterMarkdown,
  parseYamlMapping,
  readFileNoSymlink,
} from "./parser.ts";
import { readCoordinatorExtension } from "./coordinator-extension.ts";
import { DEEPFACTORY_EXTENSION, findUnknownExtensionKeys, readParallelStages } from "./parallel-stages.ts";
import { validateAgainstSchema } from "./schema-validator.ts";
import type {
  AutomationTrigger,
  BlueprintEdge,
  BlueprintGate,
  CompiledFactory,
  CompileOptions,
  CompileResult,
  Diagnostic,
  ExecutionModel,
  HarnessAuth,
  HookSource,
  McpServerEntry,
  NetworkPolicy,
  RepositoryDecl,
  RepositoryRef,
  ResolvedAutomation,
  ResolvedBenchmarkSuite,
  ResolvedBenchmarkTask,
  ResolvedBlueprint,
  ResolvedBlueprintStage,
  ResolvedHarness,
  ResolvedRunner,
  ResolvedScorer,
  ResolvedSkill,
  ResolvedWebhook,
  ResolvedWorker,
  ScorerLabel,
  WorkerRole,
} from "./types.ts";

const VALID_HTTP_HEADER_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CREDENTIAL_HEADER_DENYLIST = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

function extractExtensions(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const ext: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (key.startsWith("x-")) {
      ext[key] = obj[key];
    }
  }
  return Object.keys(ext).length > 0 ? ext : undefined;
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key]!;
  }
  return sorted;
}

function normalizeMcpServers(raw: unknown): Record<string, McpServerEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, McpServerEntry> = {};
  for (const name of Object.keys(raw as Record<string, unknown>).sort()) {
    const entry = (raw as Record<string, unknown>)[name] as Record<string, unknown>;
    const normalized: McpServerEntry = {};
    if (typeof entry.command === "string") normalized.command = entry.command;
    if (Array.isArray(entry.args)) normalized.args = entry.args.map(String);
    if (entry.env && typeof entry.env === "object") {
      normalized.env = sortRecord(entry.env as Record<string, string>);
    }
    if (typeof entry.url === "string") normalized.url = entry.url;
    if (entry.headers && typeof entry.headers === "object") {
      normalized.headers = sortRecord(entry.headers as Record<string, string>);
    }
    const ext = extractExtensions(entry);
    if (ext) normalized.extensions = ext;
    result[name] = normalized;
  }
  return result;
}

function normalizeNetworkPolicy(raw: unknown): NetworkPolicy | null {
  if (raw === null || raw === undefined) return null;
  const obj = raw as Record<string, unknown>;
  const policy: NetworkPolicy = {};
  if (Array.isArray(obj.allowedHosts)) {
    policy.allowedHosts = [...(obj.allowedHosts as string[])];
  }
  if (Array.isArray(obj.deniedHosts)) {
    policy.deniedHosts = [...(obj.deniedHosts as string[])];
  }
  const ext = extractExtensions(obj);
  if (ext) policy.extensions = ext;
  return policy;
}

function normalizeHooks(raw: unknown): HookSource[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const obj = item as Record<string, unknown>;
    const hook: HookSource = {
      format: String(obj.format),
      path: String(obj.path),
      strict: obj.strict === true,
      onAsk: obj.onAsk === "fail_run" ? "fail_run" : "deny",
      allowDeferred: obj.allowDeferred === true,
    };
    if (obj.repository && typeof obj.repository === "object") {
      const r = obj.repository as Record<string, unknown>;
      hook.repository = {
        owner: String(r.owner),
        name: String(r.name),
        ...(typeof r.codeForge === "string" ? { codeForge: r.codeForge } : {}),
      };
    }
    const ext = extractExtensions(obj);
    if (ext) hook.extensions = ext;
    return hook;
  });
}

function parseRawHarness(raw: Record<string, unknown>): Partial<ResolvedHarness> & {
  clearReasoningLevel?: boolean;
  clearAuth?: boolean;
  typeIsNull?: boolean;
} {
  const out: Partial<ResolvedHarness> & {
    clearReasoningLevel?: boolean;
    clearAuth?: boolean;
    typeIsNull?: boolean;
  } = {};

  if ("type" in raw) {
    if (raw.type === null) {
      out.typeIsNull = true;
    } else if (typeof raw.type === "string") {
      out.type = raw.type;
    }
  }

  if ("model" in raw && typeof raw.model === "string") {
    out.model = raw.model;
  }

  if ("reasoningLevel" in raw) {
    if (raw.reasoningLevel === null || raw.reasoningLevel === "") {
      out.clearReasoningLevel = true;
    } else if (typeof raw.reasoningLevel === "string") {
      out.reasoningLevel = raw.reasoningLevel;
    }
  }

  if ("auth" in raw) {
    if (raw.auth === null) {
      out.clearAuth = true;
    } else if (raw.auth && typeof raw.auth === "object") {
      const authObj = raw.auth as Record<string, unknown>;
      out.auth = {
        source: authObj.source as HarnessAuth["source"],
        ...(typeof authObj.secretName === "string" ? { secretName: authObj.secretName } : {}),
      };
    }
  }

  const ext = extractExtensions(raw);
  if (ext) out.extensions = ext;
  return out;
}

function resolveExecutionModel(
  parent: ExecutionModel | undefined,
  override: { model?: unknown; harness?: unknown },
): ExecutionModel | undefined {
  if ("model" in override && override.model !== undefined && override.model !== null) {
    return { kind: "model", model: String(override.model) };
  }

  if ("harness" in override && override.harness !== undefined && override.harness !== null) {
    const patch = parseRawHarness(override.harness as Record<string, unknown>);
    const parentHarness = parent?.kind === "harness" ? parent.harness : undefined;
    const typeChanged =
      patch.type !== undefined && parentHarness !== undefined && patch.type !== parentHarness.type;

    const base: Partial<ResolvedHarness> = typeChanged ? {} : { ...(parentHarness ?? {}) };
    const resolvedType = patch.type ?? base.type;
    const resolvedModel = patch.model !== undefined ? patch.model : base.model;

    if (!resolvedType || resolvedModel === undefined) {
      return undefined;
    }

    const merged: ResolvedHarness = {
      type: resolvedType,
      model: resolvedModel,
    };

    if (patch.clearReasoningLevel) {
      // explicitly cleared
    } else if (patch.reasoningLevel !== undefined) {
      merged.reasoningLevel = patch.reasoningLevel;
    } else if (base.reasoningLevel !== undefined) {
      merged.reasoningLevel = base.reasoningLevel;
    }

    if (patch.clearAuth) {
      // explicitly cleared
    } else if (patch.auth !== undefined) {
      merged.auth = patch.auth;
    } else if (base.auth !== undefined) {
      merged.auth = base.auth;
    }

    if (patch.extensions ?? base.extensions) {
      merged.extensions = { ...(base.extensions ?? {}), ...(patch.extensions ?? {}) };
    }

    return { kind: "harness", harness: merged };
  }

  return parent;
}

export function computeRunnerHash(spec: {
  os: string;
  arch?: string;
  dockerImage?: string;
  macVersion?: string;
  setupCommands: string[];
}): string {
  const canonical = JSON.stringify({
    os: spec.os,
    arch: spec.arch ?? null,
    dockerImage: spec.dockerImage ?? null,
    macVersion: spec.macVersion ?? null,
    setupCommands: spec.setupCommands,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function repoKey(repo: { codeForge: string; owner: string; name: string }): string {
  return `${repo.codeForge}:${repo.owner}/${repo.name}`;
}

function resolveRepoReference(
  ref: RepositoryRef,
  factoryRepos: RepositoryDecl[],
  file: string,
  fieldLabel: string,
  diagnostics: Diagnostic[],
): RepositoryDecl | null {
  const matches = factoryRepos.filter((r) => {
    if (r.owner !== ref.owner || r.name !== ref.name) return false;
    if (ref.codeForge && r.codeForge !== ref.codeForge) return false;
    return true;
  });

  if (matches.length === 0) {
    diagnostics.push({
      severity: "error",
      code: "UNKNOWN_REPOSITORY",
      message: `${fieldLabel} references repository '${ref.owner}/${ref.name}'${
        ref.codeForge ? ` (${ref.codeForge})` : ""
      }, which is not declared in factory.yaml.`,
      file,
    });
    return null;
  }

  if (matches.length > 1) {
    diagnostics.push({
      severity: "error",
      code: "AMBIGUOUS_REPOSITORY",
      message: `${fieldLabel} references '${ref.owner}/${ref.name}' without codeForge, which matches multiple repositories in factory.yaml.`,
      file,
    });
    return null;
  }

  return matches[0]!;
}

function discoverSkills(
  rootDir: string,
  baseDir: string,
  scope: "factory" | "worker",
  diagnostics: Diagnostic[],
): ResolvedSkill[] {
  const skills: ResolvedSkill[] = [];

  function walk(currentDir: string): void {
    const entries = listDirectoryEntriesNoSymlink(rootDir, currentDir, diagnostics);
    for (const entry of entries) {
      if (entry.isDirectory) {
        walk(entry.absPath);
      } else if (entry.isFile && entry.name === "SKILL.md") {
        const content = readFileNoSymlink(rootDir, entry.absPath, diagnostics);
        if (content === null) continue;
        const normalized = normalizeLineEndings(content);
        let skillName = basename(currentDir);
        // Optional SKILL.md frontmatter name extraction
        if (normalized.startsWith("---\n")) {
          const parsed = parseFrontmatterMarkdown(normalized, entry.relPath);
          if (parsed.data && typeof parsed.data.name === "string" && parsed.data.name.trim()) {
            skillName = parsed.data.name.trim();
          }
        }
        skills.push({
          name: skillName,
          scope,
          relativePath: entry.relPath,
          content: normalized,
        });
      }
    }
  }

  walk(baseDir);
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function mergeSkills(factorySkills: ResolvedSkill[], workerSkills: ResolvedSkill[]): ResolvedSkill[] {
  const byName = new Map<string, ResolvedSkill>();
  for (const s of factorySkills) byName.set(s.name, s);
  for (const s of workerSkills) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeBlueprintEdges(raw: unknown): BlueprintEdge[] {
  if (typeof raw === "string") {
    return [{ stage: raw }];
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const obj = item as Record<string, unknown>;
      return {
        stage: String(obj.stage),
        when: typeof obj.when === "string" ? obj.when : undefined,
      };
    });
  }
  return [];
}

function normalizeBlueprintGates(raw: unknown): BlueprintGate[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const gates: BlueprintGate[] = [];
  for (const [name, val] of Object.entries(raw as Record<string, unknown>)) {
    const obj = val as Record<string, unknown>;
    gates.push({
      name,
      ...(typeof obj.when === "string" ? { when: obj.when } : {}),
      prompt: String(obj.prompt),
      outputs: String(obj.outputs),
    });
  }
  return gates;
}

function isRelativeSafePath(relPath: string): boolean {
  if (relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segments = relPath.split(/[\\/]/);
  return !segments.includes("..");
}

function parseShorthandRepoRef(
  raw: string,
): { codeForge: string; owner: string; repo: string; ref: string } | null {
  const atIdx = raw.lastIndexOf("@");
  if (atIdx === -1) return null;
  const ref = raw.slice(atIdx + 1);
  const left = raw.slice(0, atIdx);
  const colonIdx = left.indexOf(":");
  if (colonIdx === -1) return null;
  const codeForge = left.slice(0, colonIdx);
  const ownerRepo = left.slice(colonIdx + 1);
  const slashIdx = ownerRepo.lastIndexOf("/");
  if (slashIdx === -1) return null;
  return {
    codeForge,
    owner: ownerRepo.slice(0, slashIdx),
    repo: ownerRepo.slice(slashIdx + 1),
    ref,
  };
}

export function compileFactory(rootDirInput: string, options: CompileOptions = {}): CompileResult {
  const rootDir = resolve(rootDirInput);
  const allowUnsupportedHooks = options.allowUnsupportedHooks ?? false;
  const allowUnsupportedExtends = options.allowUnsupportedExtends ?? false;
  const allowUnsupportedFeatures = options.allowUnsupportedFeatures ?? false;
  const diagnostics: Diagnostic[] = [];

  // 1. Read & validate factory.yaml
  const factoryPath = join(rootDir, "factory.yaml");
  const factoryRawText = readFileNoSymlink(rootDir, factoryPath, diagnostics);
  if (factoryRawText === null) {
    if (!diagnostics.some((d) => d.code === "SYMLINK_DISALLOWED")) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_FACTORY_MANIFEST",
        message: "Required root manifest 'factory.yaml' was not found.",
        file: "factory.yaml",
      });
    }
    return { ok: false, diagnostics };
  }

  const parsedFactory = parseYamlMapping(factoryRawText, "factory.yaml");
  diagnostics.push(...parsedFactory.diagnostics);
  if (!parsedFactory.data) {
    return { ok: false, diagnostics };
  }

  const extendsOpts = options.extendsRootDir ? { boundaryRoot: options.extendsRootDir } : {};
  const factoryExtends = resolveFactoryExtends(
    rootDir,
    factoryPath,
    parsedFactory.data,
    diagnostics,
    extendsOpts,
  );
  if (factoryExtends.hadLocalErrors) {
    return { ok: false, diagnostics };
  }

  const factoryData = factoryExtends.data;
  const factorySchemaErrors = validateAgainstSchema("factory", factoryData, "factory.yaml");
  diagnostics.push(...factorySchemaErrors);
  if (factorySchemaErrors.length > 0) {
    return { ok: false, diagnostics };
  }

  // Fail-closed check for unresolved remote/shared-component factory.yaml extends
  if (factoryExtends.unresolvedExtends.length > 0 && !allowUnsupportedExtends) {
    diagnostics.push({
      severity: "error",
      code: "UNSUPPORTED_EXTENDS",
      message:
        "factory.yaml declares remote/shared 'extends', which is not supported by this runtime.",
      file: "factory.yaml",
    });
  }

  if ("agentDefaults" in factoryData) {
    diagnostics.push({
      severity: "warning",
      code: "DEPRECATED_AGENT_DEFAULTS",
      message: "'agentDefaults' is deprecated in Open Factory Spec 0.2.0; use 'workerDefaults'.",
      file: "factory.yaml",
    });
  }

  // 2. Discover & check imports/ (fail-closed if present)
  const importsDir = join(rootDir, "imports");
  const importEntries = listDirectoryEntriesNoSymlink(rootDir, importsDir, diagnostics);
  for (const entry of importEntries) {
    if (!entry.isFile) continue;
    const ext = extname(entry.name);
    if (ext !== ".yaml" && ext !== ".yml") continue;
    const alias = basename(entry.name, ext);
    if (alias === "warp" || alias === "team" || /\s/.test(alias)) {
      diagnostics.push({
        severity: "error",
        code: "INVALID_IMPORT_ALIAS",
        message: `Import alias '${alias}' must be space-free and cannot be 'warp' or 'team'.`,
        file: entry.relPath,
      });
    }
    const text = readFileNoSymlink(rootDir, entry.absPath, diagnostics);
    if (text !== null) {
      const parsed = parseYamlMapping(text, entry.relPath);
      diagnostics.push(...parsed.diagnostics);
      if (parsed.data) {
        diagnostics.push(...validateAgainstSchema("import", parsed.data, entry.relPath));
      }
    }
    if (!allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_IMPORTS",
        message: `Import file '${entry.relPath}' requires shared component resolution, which is not supported by this runtime.`,
        file: entry.relPath,
      });
    }
  }

  // 3. Repositories & codeForges
  const declaredForges = Array.isArray(factoryData.codeForges)
    ? (factoryData.codeForges as string[])
    : [];
  const rawRepos = (factoryData.repositories as Array<Record<string, unknown>>) ?? [];
  const repositories: RepositoryDecl[] = [];

  for (const repo of rawRepos) {
    const owner = String(repo.owner);
    const name = String(repo.name);
    let forge = typeof repo.codeForge === "string" ? repo.codeForge : undefined;

    if (declaredForges.length > 1 && !forge) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_REPO_CODE_FORGE",
        message: `Repository '${owner}/${name}' must declare 'codeForge' because factory.yaml lists multiple codeForges.`,
        file: "factory.yaml",
      });
      forge = declaredForges[0]!;
    } else if (declaredForges.length === 1 && !forge) {
      forge = declaredForges[0]!;
    } else if (declaredForges.length > 0 && forge && !declaredForges.includes(forge)) {
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_CODE_FORGE",
        message: `Repository '${owner}/${name}' uses codeForge '${forge}', which is not listed in factory.yaml codeForges.`,
        file: "factory.yaml",
      });
    }

    const decl: RepositoryDecl = {
      owner,
      name,
      codeForge: forge ?? "default",
      deferred: repo.deferred === true,
    };
    const ext = extractExtensions(repo);
    if (ext) decl.extensions = ext;
    repositories.push(decl);
  }

  const factorySecrets = Array.isArray(factoryData.secrets)
    ? (factoryData.secrets as string[])
    : [];
  const factoryMcpServers = normalizeMcpServers(factoryData.mcpServers);
  const factoryNetworkPolicy = normalizeNetworkPolicy(factoryData.networkPolicy);
  const factoryHooks = normalizeHooks(factoryData.hooks);

  const nonDeferredRepos = repositories.filter((r) => !r.deferred);
  if (!allowUnsupportedFeatures && nonDeferredRepos.length > 1) {
    diagnostics.push({
      severity: "error",
      code: "UNSUPPORTED_MULTI_REPO",
      message: `factory.yaml declares ${nonDeferredRepos.length} non-deferred repositories (${nonDeferredRepos
        .map((r) => `${r.owner}/${r.name}`)
        .join(", ")}), which requires checking out more than one repository per run. This runtime checks out at most one repository per run; mark extra repositories with 'deferred: true' to choose one at launch.`,
      file: "factory.yaml",
    });
  }

  const rawIntegrations = Array.isArray(factoryData.integrations)
    ? (factoryData.integrations as Array<Record<string, unknown>>)
    : [];
  if (!allowUnsupportedFeatures && rawIntegrations.length > 0) {
    const types = rawIntegrations.map((i) => String(i.type)).join(", ");
    diagnostics.push({
      severity: "error",
      code: "UNSUPPORTED_INTEGRATIONS",
      message: `factory.yaml declares 'integrations' (${types}), which are not supported by this runtime. Configure notifications and triggers in runtime.yaml or webhooks/ instead.`,
      file: "factory.yaml",
    });
  }

  const rawCloudProviders =
    factoryData.cloudProviders &&
    typeof factoryData.cloudProviders === "object" &&
    !Array.isArray(factoryData.cloudProviders)
      ? (factoryData.cloudProviders as Record<string, unknown>)
      : undefined;
  const cloudProviderKeys = rawCloudProviders
    ? Object.keys(rawCloudProviders).filter((k) => !k.startsWith("x-"))
    : [];
  if (!allowUnsupportedFeatures && cloudProviderKeys.length > 0) {
    diagnostics.push({
      severity: "error",
      code: "UNSUPPORTED_CLOUD_PROVIDERS",
      message: `factory.yaml declares 'cloudProviders' (${cloudProviderKeys.join(", ")}), which are not supported by this runtime.`,
      file: "factory.yaml",
    });
  }

  // Validate factory-level hook paths & repo refs
  validateHookSources(factoryHooks, repositories, "factory.yaml", diagnostics, allowUnsupportedHooks);

  // 4. Factory workerDefaults / scorerDefaults
  const rawWorkerDefaults = (factoryData.workerDefaults ??
    factoryData.agentDefaults ??
    {}) as Record<string, unknown>;
  const defaultExecution = resolveExecutionModel(undefined, rawWorkerDefaults);
  const defaultRunner =
    typeof rawWorkerDefaults.runner === "string" ? rawWorkerDefaults.runner : undefined;
  const defaultWorkerSecrets = Array.isArray(rawWorkerDefaults.secrets)
    ? (rawWorkerDefaults.secrets as string[])
    : factorySecrets;
  const defaultWorkerMcp =
    "mcpServers" in rawWorkerDefaults
      ? normalizeMcpServers(rawWorkerDefaults.mcpServers)
      : factoryMcpServers;
  const defaultWorkerHooks = normalizeHooks(rawWorkerDefaults.hooks);
  validateHookSources(
    defaultWorkerHooks,
    repositories,
    "factory.yaml",
    diagnostics,
    allowUnsupportedHooks,
  );

  const rawScorerDefaults = (factoryData.scorerDefaults ?? {}) as Record<string, unknown>;
  const defaultScorerModel =
    typeof rawScorerDefaults.model === "string" ? rawScorerDefaults.model : undefined;
  const defaultScorerRunner =
    typeof rawScorerDefaults.runner === "string" ? rawScorerDefaults.runner : undefined;
  const defaultScorerSecrets = Array.isArray(rawScorerDefaults.secrets)
    ? (rawScorerDefaults.secrets as string[])
    : factorySecrets;
  const defaultScorerMcp =
    "mcpServers" in rawScorerDefaults
      ? normalizeMcpServers(rawScorerDefaults.mcpServers)
      : factoryMcpServers;

  // 5. Discover Runners
  const runners: Record<string, ResolvedRunner> = {};
  const runnerEntries = listDirectoryEntriesNoSymlink(rootDir, join(rootDir, "runners"), diagnostics);
  for (const entry of runnerEntries) {
    if (!entry.isFile) continue;
    const ext = extname(entry.name);
    if (ext !== ".yaml" && ext !== ".yml") continue;
    const runnerName = basename(entry.name, ext);
    const text = readFileNoSymlink(rootDir, entry.absPath, diagnostics);
    if (text === null) continue;
    const parsed = parseYamlMapping(text, entry.relPath);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.data) continue;
    const schemaErrs = validateAgainstSchema("runner", parsed.data, entry.relPath);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    if ("extends" in parsed.data && parsed.data.extends !== undefined && !allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_EXTENDS",
        message: `Runner '${runnerName}' uses 'extends', which is not supported by this runtime.`,
        file: entry.relPath,
      });
      continue;
    }

    const platform = (parsed.data.platform ?? {}) as Record<string, unknown>;
    const os = (platform.os as "linux" | "macos" | "windows" | undefined) ?? "linux";
    const arch = platform.arch as "x86_64" | "aarch64" | undefined;
    const linuxRaw = platform.linux as Record<string, unknown> | undefined;
    const macRaw = platform.mac as Record<string, unknown> | undefined;
    const setupCommands = Array.isArray(parsed.data.setupCommands)
      ? (parsed.data.setupCommands as Array<string | null>).filter(
          (c): c is string => typeof c === "string" && c.trim().length > 0,
        )
      : [];
    const caps = (parsed.data.capabilities ?? {}) as Record<string, unknown>;
    if (!allowUnsupportedFeatures && caps.computerUse === true) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_COMPUTER_USE",
        message: `Runner '${runnerName}' enables 'capabilities.computerUse', which is not supported by this runtime.`,
        file: entry.relPath,
      });
    }
    const shape = parsed.data.instanceShape as { vcpus: number; memoryGb: number } | undefined;

    const resolvedRunner: ResolvedRunner = {
      name: runnerName,
      ...(typeof parsed.data.description === "string"
        ? { description: parsed.data.description }
        : {}),
      os,
      ...(arch ? { arch } : {}),
      ...(linuxRaw
        ? {
            linux: {
              dockerImage: String(linuxRaw.dockerImage),
              ...(typeof linuxRaw.registryCredentialSecretName === "string"
                ? { registryCredentialSecretName: linuxRaw.registryCredentialSecretName }
                : {}),
            },
          }
        : {}),
      ...(macRaw
        ? {
            mac: {
              ...(typeof macRaw.version === "string" ? { version: macRaw.version } : {}),
            },
          }
        : {}),
      ...(shape ? { instanceShape: { vcpus: shape.vcpus, memoryGb: shape.memoryGb } } : {}),
      capabilities: {
        computerUse: caps.computerUse === true,
      },
      setupCommands,
      runnerHash: computeRunnerHash({
        os,
        arch,
        dockerImage: linuxRaw ? String(linuxRaw.dockerImage) : undefined,
        macVersion: macRaw && typeof macRaw.version === "string" ? macRaw.version : undefined,
        setupCommands,
      }),
    };
    const rExt = extractExtensions(parsed.data);
    if (rExt) resolvedRunner.extensions = rExt;
    runners[runnerName] = resolvedRunner;
  }

  // 6. Discover Factory-wide Skills
  const factorySkills = discoverSkills(rootDir, join(rootDir, "skills"), "factory", diagnostics);

  // 7. Discover Workers
  const workers: Record<string, ResolvedWorker> = {};
  const workerRawSpawnableBy = new Map<string, { file: string; list?: string[] }>();
  const workerEntries = listDirectoryEntriesNoSymlink(rootDir, join(rootDir, "workers"), diagnostics);

  for (const entry of workerEntries) {
    if (!entry.isDirectory) continue;
    const workerName = entry.name;
    const workerFileAbs = join(entry.absPath, "worker.md");
    const workerRel = `workers/${workerName}/worker.md`;
    const rawText = readFileNoSymlink(rootDir, workerFileAbs, diagnostics);
    if (rawText === null) {
      if (!diagnostics.some((d) => d.file === workerRel && d.code === "SYMLINK_DISALLOWED")) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_WORKER_FILE",
          message: `Worker directory 'workers/${workerName}' is missing 'worker.md'.`,
          file: workerRel,
        });
      }
      continue;
    }

    const parsed = parseFrontmatterMarkdown(rawText, workerRel);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.data) continue;

    const workerExtends = resolveWorkerExtends(
      rootDir,
      workerFileAbs,
      parsed.data,
      parsed.body,
      diagnostics,
      extendsOpts,
    );
    if (workerExtends.hadLocalErrors) continue;

    const workerData = workerExtends.data;
    const workerBody = workerExtends.body;

    const schemaErrs = validateAgainstSchema("worker", workerData, workerRel);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    if (workerExtends.unresolvedExtends.length > 0 && !allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_EXTENDS",
        message: `Worker '${workerName}' uses remote/shared 'extends', which is not supported by this runtime.`,
        file: workerRel,
      });
      continue;
    }

    const role: WorkerRole =
      typeof workerData.workerRole === "string"
        ? (workerData.workerRole as WorkerRole)
        : "custom";

    const execution = resolveExecutionModel(defaultExecution, workerData);
    if (!execution) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_EXECUTION_MODEL",
        message: `Worker '${workerName}' has neither 'model' nor 'harness' declared or inherited from workerDefaults.`,
        file: workerRel,
      });
      continue;
    }

    const runner =
      typeof workerData.runner === "string" ? workerData.runner : defaultRunner;
    if (runner && !runners[runner]) {
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_RUNNER",
        message: `Worker '${workerName}' references runner '${runner}', but 'runners/${runner}.yaml' does not exist.`,
        file: workerRel,
      });
    }

    const secrets = Array.isArray(workerData.secrets)
      ? (workerData.secrets as string[])
      : [...defaultWorkerSecrets];

    const mcpServers =
      "mcpServers" in workerData
        ? normalizeMcpServers(workerData.mcpServers)
        : { ...defaultWorkerMcp };

    const workerRequiredRefs = Array.isArray(workerData.requiredRepos)
      ? (workerData.requiredRepos as RepositoryRef[])
      : [];
    const resolvedRequiredMap = new Map<string, RepositoryDecl>();
    for (const r of nonDeferredRepos) resolvedRequiredMap.set(repoKey(r), r);
    for (const ref of workerRequiredRefs) {
      const resolvedRepo = resolveRepoReference(
        ref,
        repositories,
        workerRel,
        `Worker '${workerName}' requiredRepos`,
        diagnostics,
      );
      if (resolvedRepo) resolvedRequiredMap.set(repoKey(resolvedRepo), resolvedRepo);
    }
    const requiredRepos = [...resolvedRequiredMap.values()].sort((a, b) =>
      repoKey(a).localeCompare(repoKey(b)),
    );
    if (!allowUnsupportedFeatures && workerRequiredRefs.length > 0 && requiredRepos.length > 1) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_MULTI_REPO",
        message: `Worker '${workerName}' requires ${requiredRepos.length} repositories (${requiredRepos
          .map((r) => `${r.owner}/${r.name}`)
          .join(", ")}), but this runtime checks out at most one repository per run.`,
        file: workerRel,
      });
    }

    // Hooks: worker replaces workerDefaults, factory hooks always appended
    const ownHooks =
      "hooks" in workerData ? normalizeHooks(workerData.hooks) : [...defaultWorkerHooks];
    validateHookSources(ownHooks, repositories, workerRel, diagnostics, allowUnsupportedHooks);
    const effectiveHooks = [...ownHooks, ...factoryHooks];

    const effectiveHarnessType =
      execution.kind === "harness" ? execution.harness.type : "claude-code";
    const unsupportedHooks = effectiveHooks.filter(
      (h) =>
        (h.format !== "claude-code" && h.format !== "codex") ||
        h.format !== effectiveHarnessType,
    );
    if (unsupportedHooks.length > 0 && !allowUnsupportedHooks) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_HOOKS",
        message: `Worker '${workerName}' has ${unsupportedHooks.length} unsupported hook source(s) (${unsupportedHooks.map((h) => h.format).join(", ")}) for harness '${effectiveHarnessType}' (SPEC.md requires rejecting runs with unsupported hook capabilities).`,
        file: workerRel,
      });
    }

    // Network policy: omitted or null inherits from factory
    const networkPolicy =
      "networkPolicy" in workerData && workerData.networkPolicy !== null
        ? normalizeNetworkPolicy(workerData.networkPolicy)
        : factoryNetworkPolicy;

    const workerSkills = discoverSkills(
      rootDir,
      join(entry.absPath, "skills"),
      "worker",
      diagnostics,
    );
    const effectiveSkills = mergeSkills(factorySkills, workerSkills);

    if ("spawnableBy" in workerData) {
      workerRawSpawnableBy.set(workerName, {
        file: workerRel,
        list: workerData.spawnableBy as string[],
      });
    } else {
      workerRawSpawnableBy.set(workerName, { file: workerRel });
    }

    const resolvedWorker: ResolvedWorker = {
      name: workerName,
      role,
      ...(typeof workerData.description === "string"
        ? { description: workerData.description }
        : {}),
      prompt: workerBody.trim(),
      execution,
      ...(runner ? { runner } : {}),
      secrets,
      mcpServers,
      requiredRepos,
      skills: effectiveSkills,
      hooks: effectiveHooks,
      networkPolicy,
      spawnableBy: [],
    };
    const wExt = extractExtensions(workerData);
    if (wExt) resolvedWorker.extensions = wExt;
    workers[workerName] = resolvedWorker;
  }

  // Validate exactly one effective foreman
  const foremen = Object.values(workers).filter((w) => w.role === "foreman");
  if (foremen.length === 0) {
    diagnostics.push({
      severity: "error",
      code: "MISSING_FOREMAN",
      message: "A Factory must define exactly one worker with 'workerRole: foreman', but found 0.",
      file: "workers/",
    });
  } else if (foremen.length > 1) {
    diagnostics.push({
      severity: "error",
      code: "MULTIPLE_FOREMEN",
      message: `A Factory must define exactly one foreman, but found ${foremen.length}: ${foremen
        .map((f) => f.name)
        .join(", ")}.`,
      file: "workers/",
    });
  }
  const foremanName = foremen[0]?.name ?? "";

  const hasBlueprint = "blueprint" in factoryData && factoryData.blueprint !== undefined;

  // Validate spawnableBy rules
  for (const [workerName, meta] of workerRawSpawnableBy.entries()) {
    const worker = workers[workerName];
    if (!worker) continue;

    if (meta.list !== undefined) {
      if (hasBlueprint) {
        diagnostics.push({
          severity: "error",
          code: "SPAWNABLE_BY_DISALLOWED_WITH_BLUEPRINT",
          message: `Worker '${workerName}' declares 'spawnableBy', which is disallowed when factory.yaml defines a blueprint.`,
          file: meta.file,
        });
      } else {
        for (const spawner of meta.list) {
          if (!workers[spawner]) {
            diagnostics.push({
              severity: "error",
              code: "UNKNOWN_SPAWNER_WORKER",
              message: `Worker '${workerName}' spawnableBy references unknown worker '${spawner}'.`,
              file: meta.file,
            });
          }
        }
        worker.spawnableBy = [...meta.list];
      }
    } else if (!hasBlueprint && foremanName) {
      worker.spawnableBy = [foremanName];
    }
  }

  const { coordinator: resolvedCoordinator, diagnostics: coordinatorDiagnostics } =
    readCoordinatorExtension({
      extension: factoryData[DEEPFACTORY_EXTENSION],
      workers,
    });
  diagnostics.push(...coordinatorDiagnostics);

  // 8. Validate & compile Blueprint
  let resolvedBlueprint: ResolvedBlueprint | undefined;
  if (hasBlueprint) {
    resolvedBlueprint = compileBlueprint(
      rootDir,
      factoryData.blueprint as Record<string, unknown>,
      workers,
      foremanName,
      allowUnsupportedExtends,
      diagnostics,
    );
    if (resolvedBlueprint) {
      deriveBlueprintSpawnableBy(resolvedBlueprint, workers);
    }
  }

  // 9. Discover Webhooks
  const webhooks: Record<string, ResolvedWebhook> = {};
  const webhookEntries = listDirectoryEntriesNoSymlink(
    rootDir,
    join(rootDir, "webhooks"),
    diagnostics,
  );
  for (const entry of webhookEntries) {
    if (!entry.isFile) continue;
    const ext = extname(entry.name);
    if (ext !== ".yaml" && ext !== ".yml") continue;
    const webhookName = basename(entry.name, ext);
    const text = readFileNoSymlink(rootDir, entry.absPath, diagnostics);
    if (text === null) continue;
    const parsed = parseYamlMapping(text, entry.relPath);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.data) continue;
    const schemaErrs = validateAgainstSchema("webhook", parsed.data, entry.relPath);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    const deliveryIdHeader =
      typeof parsed.data.deliveryIdHeader === "string" ? parsed.data.deliveryIdHeader : undefined;
    if (deliveryIdHeader) {
      if (!VALID_HTTP_HEADER_RE.test(deliveryIdHeader)) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_HTTP_HEADER_NAME",
          message: `Webhook '${webhookName}' deliveryIdHeader '${deliveryIdHeader}' is not a valid HTTP header name.`,
          file: entry.relPath,
        });
      } else if (CREDENTIAL_HEADER_DENYLIST.has(deliveryIdHeader.toLowerCase())) {
        diagnostics.push({
          severity: "error",
          code: "CREDENTIAL_HEADER_DISALLOWED",
          message: `Webhook '${webhookName}' deliveryIdHeader cannot name credential-bearing header '${deliveryIdHeader}'.`,
          file: entry.relPath,
        });
      }
    }

    const resolvedWebhook: ResolvedWebhook = {
      name: webhookName,
      authMode:
        (parsed.data.authMode as "token" | "url-token" | "signature" | undefined) ?? "token",
      ...(typeof parsed.data.signatureScheme === "string"
        ? { signatureScheme: parsed.data.signatureScheme }
        : {}),
      secretName: String(parsed.data.secretName),
      ...(deliveryIdHeader ? { deliveryIdHeader } : {}),
      enabled: parsed.data.enabled !== false,
    };
    const whExt = extractExtensions(parsed.data);
    if (whExt) resolvedWebhook.extensions = whExt;
    webhooks[webhookName] = resolvedWebhook;
  }

  // 10. Discover Automations
  const automations: Record<string, ResolvedAutomation> = {};
  const automationEntries = listDirectoryEntriesNoSymlink(
    rootDir,
    join(rootDir, "automations"),
    diagnostics,
  );
  for (const entry of automationEntries) {
    if (!entry.isDirectory) continue;
    const autoName = entry.name;
    const autoRel = `automations/${autoName}/automation.md`;
    const rawText = readFileNoSymlink(rootDir, join(entry.absPath, "automation.md"), diagnostics);
    if (rawText === null) {
      if (!diagnostics.some((d) => d.file === autoRel && d.code === "SYMLINK_DISALLOWED")) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_AUTOMATION_FILE",
          message: `Automation directory 'automations/${autoName}' is missing 'automation.md'.`,
          file: autoRel,
        });
      }
      continue;
    }

    const parsed = parseFrontmatterMarkdown(rawText, autoRel);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.data) continue;
    const schemaErrs = validateAgainstSchema("automation", parsed.data, autoRel);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    if ("extends" in parsed.data && parsed.data.extends !== undefined && !allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_EXTENDS",
        message: `Automation '${autoName}' uses 'extends', which is not supported by this runtime.`,
        file: autoRel,
      });
      continue;
    }

    const rawTriggers = (parsed.data.triggers as Array<Record<string, unknown>>) ?? [];
    let unnamedSchedules = 0;
    const triggers: AutomationTrigger[] = rawTriggers.map((t) => {
      const sched = t.schedule as Record<string, unknown> | undefined;
      if (sched) {
        const hasName = typeof sched.name === "string" && sched.name.trim().length > 0;
        if (!hasName) unnamedSchedules++;
      }
      return {
        provider: String(t.provider),
        event: String(t.event),
        ...(t.filter && typeof t.filter === "object"
          ? { filter: t.filter as Record<string, unknown> }
          : {}),
        ...(sched
          ? {
              schedule: {
                ...(typeof sched.name === "string" && sched.name.trim()
                  ? { name: sched.name.trim() }
                  : {}),
                cron: String(sched.cron).trim(),
              },
            }
          : {}),
      };
    });

    if (unnamedSchedules > 1) {
      diagnostics.push({
        severity: "error",
        code: "MULTIPLE_UNNAMED_SCHEDULES",
        message: `Automation '${autoName}' has ${unnamedSchedules} inline schedules without 'schedule.name'; at most one may omit it.`,
        file: autoRel,
      });
    }

    if (typeof parsed.data.stage === "string") {
      const stageName = parsed.data.stage;
      if (!resolvedBlueprint) {
        diagnostics.push({
          severity: "error",
          code: "STAGE_TARGET_REQUIRES_BLUEPRINT",
          message: `Automation '${autoName}' targets blueprint stage '${stageName}', but factory.yaml defines no blueprint.`,
          file: autoRel,
        });
      } else if (!resolvedBlueprint.stageIndex[stageName]) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_BLUEPRINT_STAGE",
          message: `Automation '${autoName}' targets unknown blueprint stage '${stageName}'.`,
          file: autoRel,
        });
      }

      const resolvedAuto: ResolvedAutomation = {
        name: autoName,
        ...(typeof parsed.data.displayName === "string"
          ? { displayName: parsed.data.displayName }
          : {}),
        enabled: parsed.data.enabled !== false,
        prompt: parsed.body.trim(),
        target: { kind: "stage", stage: stageName },
        triggers,
      };
      const aExt = extractExtensions(parsed.data);
      if (aExt) resolvedAuto.extensions = aExt;
      automations[autoName] = resolvedAuto;
    } else {
      const targetWorkerName =
        typeof parsed.data.worker === "string" ? parsed.data.worker : foremanName;
      const targetWorker = workers[targetWorkerName];
      if (!targetWorker) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_WORKER",
          message: `Automation '${autoName}' targets unknown worker '${targetWorkerName}'.`,
          file: autoRel,
        });
        continue;
      }

      const execution = resolveExecutionModel(targetWorker.execution, parsed.data);
      if (!execution) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_EXECUTION_MODEL",
          message: `Automation '${autoName}' failed to resolve an execution model or harness.`,
          file: autoRel,
        });
        continue;
      }

      const runner =
        typeof parsed.data.runner === "string" ? parsed.data.runner : targetWorker.runner;
      if (runner && !runners[runner]) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_RUNNER",
          message: `Automation '${autoName}' references unknown runner '${runner}'.`,
          file: autoRel,
        });
      }

      const secrets = Array.isArray(parsed.data.secrets)
        ? (parsed.data.secrets as string[])
        : [...targetWorker.secrets];
      const mcpServers =
        "mcpServers" in parsed.data
          ? normalizeMcpServers(parsed.data.mcpServers)
          : { ...targetWorker.mcpServers };

      const requiredMap = new Map<string, RepositoryDecl>();
      for (const r of targetWorker.requiredRepos) requiredMap.set(repoKey(r), r);
      const autoRequiredRefs = Array.isArray(parsed.data.requiredRepos)
        ? (parsed.data.requiredRepos as RepositoryRef[])
        : [];
      for (const ref of autoRequiredRefs) {
        const resolvedRepo = resolveRepoReference(
          ref,
          repositories,
          autoRel,
          `Automation '${autoName}' requiredRepos`,
          diagnostics,
        );
        if (resolvedRepo) requiredMap.set(repoKey(resolvedRepo), resolvedRepo);
      }
      if (!allowUnsupportedFeatures && autoRequiredRefs.length > 0 && requiredMap.size > 1) {
        diagnostics.push({
          severity: "error",
          code: "UNSUPPORTED_MULTI_REPO",
          message: `Automation '${autoName}' requires ${requiredMap.size} repositories (${[
            ...requiredMap.values(),
          ]
            .map((r) => `${r.owner}/${r.name}`)
            .join(", ")}), but this runtime checks out at most one repository per run.`,
          file: autoRel,
        });
      }

      const resolvedAuto: ResolvedAutomation = {
        name: autoName,
        ...(typeof parsed.data.displayName === "string"
          ? { displayName: parsed.data.displayName }
          : {}),
        enabled: parsed.data.enabled !== false,
        prompt: parsed.body.trim(),
        target: {
          kind: "worker",
          worker: targetWorkerName,
          execution,
          ...(runner ? { runner } : {}),
          secrets,
          mcpServers,
          requiredRepos: [...requiredMap.values()].sort((a, b) =>
            repoKey(a).localeCompare(repoKey(b)),
          ),
        },
        triggers,
      };
      const aExt = extractExtensions(parsed.data);
      if (aExt) resolvedAuto.extensions = aExt;
      automations[autoName] = resolvedAuto;
    }
  }

  // 11. Discover Scorers
  const scorers: Record<string, ResolvedScorer> = {};
  const scorerNamesSeen = new Set<string>();
  const scorerEntries = listDirectoryEntriesNoSymlink(rootDir, join(rootDir, "scorers"), diagnostics);
  for (const entry of scorerEntries) {
    if (!entry.isDirectory) continue;
    const slug = entry.name;
    const scorerRel = `scorers/${slug}/scorer.md`;
    const rawText = readFileNoSymlink(rootDir, join(entry.absPath, "scorer.md"), diagnostics);
    if (rawText === null) {
      if (!diagnostics.some((d) => d.file === scorerRel && d.code === "SYMLINK_DISALLOWED")) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_SCORER_FILE",
          message: `Scorer directory 'scorers/${slug}' is missing 'scorer.md'.`,
          file: scorerRel,
        });
      }
      continue;
    }

    const parsed = parseFrontmatterMarkdown(rawText, scorerRel);
    diagnostics.push(...parsed.diagnostics);
    if (!parsed.data) continue;
    const schemaErrs = validateAgainstSchema("scorer", parsed.data, scorerRel);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    if ("extends" in parsed.data && parsed.data.extends !== undefined && !allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_EXTENDS",
        message: `Scorer '${slug}' uses 'extends', which is not supported by this runtime.`,
        file: scorerRel,
      });
      continue;
    }

    const rubric = parsed.body.trim();
    if (rubric.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "EMPTY_SCORER_RUBRIC",
        message: `Scorer '${slug}' must contain a non-empty Markdown evaluation rubric body.`,
        file: scorerRel,
      });
    }

    const scorerName = String(parsed.data.name);
    if (scorerNamesSeen.has(scorerName)) {
      diagnostics.push({
        severity: "error",
        code: "DUPLICATE_SCORER_NAME",
        message: `Scorer name '${scorerName}' must be unique across the Factory.`,
        file: scorerRel,
      });
    }
    scorerNamesSeen.add(scorerName);

    const passingScore = Number(parsed.data.passingScore);
    const labels = (parsed.data.labels as ScorerLabel[]) ?? [];
    const labelValues = new Set<string>();
    let hasPassing = false;
    let hasFailing = false;
    for (const label of labels) {
      if (labelValues.has(label.value)) {
        diagnostics.push({
          severity: "error",
          code: "DUPLICATE_SCORER_LABEL",
          message: `Scorer '${scorerName}' declares duplicate label value '${label.value}'.`,
          file: scorerRel,
        });
      }
      labelValues.add(label.value);
      if (label.score >= passingScore) hasPassing = true;
      if (label.score < passingScore) hasFailing = true;
    }
    if (!hasPassing || !hasFailing) {
      diagnostics.push({
        severity: "error",
        code: "INVALID_SCORER_LABEL_BOUNDS",
        message: `Scorer '${scorerName}' must have at least one label with score >= passingScore (${passingScore}) and at least one label with score < passingScore.`,
        file: scorerRel,
      });
    }

    let target: ResolvedScorer["target"];
    if (Array.isArray(parsed.data.workers)) {
      const targetWorkers = parsed.data.workers as string[];
      for (const w of targetWorkers) {
        if (!workers[w]) {
          diagnostics.push({
            severity: "error",
            code: "UNKNOWN_WORKER",
            message: `Scorer '${scorerName}' targets unknown worker '${w}'.`,
            file: scorerRel,
          });
        }
      }
      target = { kind: "workers", workers: [...targetWorkers] };
    } else if (Array.isArray(parsed.data.stages)) {
      const targetStages = parsed.data.stages as string[];
      if (!resolvedBlueprint) {
        diagnostics.push({
          severity: "error",
          code: "STAGE_TARGET_REQUIRES_BLUEPRINT",
          message: `Scorer '${scorerName}' targets blueprint stages, but factory.yaml defines no blueprint.`,
          file: scorerRel,
        });
      } else {
        for (const s of targetStages) {
          if (!resolvedBlueprint.stageIndex[s]) {
            diagnostics.push({
              severity: "error",
              code: "UNKNOWN_BLUEPRINT_STAGE",
              message: `Scorer '${scorerName}' targets unknown blueprint stage '${s}'.`,
              file: scorerRel,
            });
          }
        }
      }
      target = { kind: "stages", stages: [...targetStages] };
    } else {
      target = { kind: "task" };
    }

    const runner =
      typeof parsed.data.runner === "string" ? parsed.data.runner : defaultScorerRunner;
    if (runner && !runners[runner]) {
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_RUNNER",
        message: `Scorer '${scorerName}' references unknown runner '${runner}'.`,
        file: scorerRel,
      });
    }

    const model =
      typeof parsed.data.model === "string" ? parsed.data.model : defaultScorerModel;
    const secrets = Array.isArray(parsed.data.secrets)
      ? (parsed.data.secrets as string[])
      : [...defaultScorerSecrets];
    const mcpServers =
      "mcpServers" in parsed.data
        ? normalizeMcpServers(parsed.data.mcpServers)
        : { ...defaultScorerMcp };

    const resolvedScorer: ResolvedScorer = {
      slug,
      name: scorerName,
      ...(typeof parsed.data.description === "string"
        ? { description: parsed.data.description }
        : {}),
      rubric,
      target,
      output: "classification",
      labels,
      passingScore,
      samplingRate: typeof parsed.data.samplingRate === "number" ? parsed.data.samplingRate : 100,
      ...(model ? { model } : {}),
      ...(runner ? { runner } : {}),
      secrets,
      mcpServers,
    };
    const sExt = extractExtensions(parsed.data);
    if (sExt) resolvedScorer.extensions = sExt;
    scorers[slug] = resolvedScorer;
  }

  // 12. Discover Benchmarks
  const benchmarks: Record<string, ResolvedBenchmarkSuite> = {};
  const suiteNamesSeen = new Set<string>();
  const benchEntries = listDirectoryEntriesNoSymlink(
    rootDir,
    join(rootDir, "benchmarks"),
    diagnostics,
  );
  for (const entry of benchEntries) {
    if (!entry.isDirectory) continue;
    const suiteSlug = entry.name;
    const suiteRel = `benchmarks/${suiteSlug}/suite.yaml`;
    const suiteText = readFileNoSymlink(rootDir, join(entry.absPath, "suite.yaml"), diagnostics);
    if (suiteText === null) {
      if (!diagnostics.some((d) => d.file === suiteRel && d.code === "SYMLINK_DISALLOWED")) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_BENCHMARK_SUITE",
          message: `Benchmark suite directory 'benchmarks/${suiteSlug}' is missing 'suite.yaml'.`,
          file: suiteRel,
        });
      }
      continue;
    }

    const parsedSuite = parseYamlMapping(suiteText, suiteRel);
    diagnostics.push(...parsedSuite.diagnostics);
    if (!parsedSuite.data) continue;
    const schemaErrs = validateAgainstSchema("benchmark-suite", parsedSuite.data, suiteRel);
    diagnostics.push(...schemaErrs);
    if (schemaErrs.length > 0) continue;

    const suiteName = String(parsedSuite.data.name);
    if (suiteNamesSeen.has(suiteName)) {
      diagnostics.push({
        severity: "error",
        code: "DUPLICATE_BENCHMARK_SUITE_NAME",
        message: `Benchmark suite name '${suiteName}' must be unique across the Factory.`,
        file: suiteRel,
      });
    }
    suiteNamesSeen.add(suiteName);

    let target: ResolvedBenchmarkSuite["target"];
    if (typeof parsedSuite.data.worker === "string") {
      if (!workers[parsedSuite.data.worker]) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_WORKER",
          message: `Benchmark suite '${suiteName}' targets unknown worker '${parsedSuite.data.worker}'.`,
          file: suiteRel,
        });
      }
      target = { kind: "worker", worker: parsedSuite.data.worker };
    } else if (typeof parsedSuite.data.stage === "string") {
      if (!resolvedBlueprint) {
        diagnostics.push({
          severity: "error",
          code: "STAGE_TARGET_REQUIRES_BLUEPRINT",
          message: `Benchmark suite '${suiteName}' targets stage '${parsedSuite.data.stage}', but factory.yaml defines no blueprint.`,
          file: suiteRel,
        });
      } else if (!resolvedBlueprint.stageIndex[parsedSuite.data.stage]) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_BLUEPRINT_STAGE",
          message: `Benchmark suite '${suiteName}' targets unknown blueprint stage '${parsedSuite.data.stage}'.`,
          file: suiteRel,
        });
      }
      target = { kind: "stage", stage: parsedSuite.data.stage };
    } else {
      target = { kind: "task" };
    }

    const correctnessScorer = parsedSuite.data.correctnessScorer as
      | { runner?: string; model?: string }
      | undefined;
    if (correctnessScorer?.runner && !runners[correctnessScorer.runner]) {
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_RUNNER",
        message: `Benchmark suite '${suiteName}' correctnessScorer references unknown runner '${correctnessScorer.runner}'.`,
        file: suiteRel,
      });
    }

    const configNames = new Set<string>();
    const rawConfigs = (parsedSuite.data.configurations as Array<Record<string, unknown>>) ?? [];
    const configurations: ResolvedBenchmarkSuite["configurations"] = rawConfigs.map((cfg) => {
      const cfgName = String(cfg.name);
      if (configNames.has(cfgName)) {
        diagnostics.push({
          severity: "error",
          code: "DUPLICATE_BENCHMARK_CONFIG",
          message: `Benchmark suite '${suiteName}' has duplicate configuration name '${cfgName}'.`,
          file: suiteRel,
        });
      }
      configNames.add(cfgName);

      const overrides = ((cfg.workers as Array<Record<string, unknown>>) ?? []).map((ov) => {
        const wName = String(ov.worker);
        if (!workers[wName]) {
          diagnostics.push({
            severity: "error",
            code: "UNKNOWN_WORKER",
            message: `Benchmark configuration '${cfgName}' overrides unknown worker '${wName}'.`,
            file: suiteRel,
          });
        }
        const exec = resolveExecutionModel(undefined, ov)!;
        return { worker: wName, execution: exec };
      });
      return { name: cfgName, workers: overrides };
    });

    // 1:1 tasks list <-> benchmarks/<suite-slug>/tasks/<task-slug>.yaml
    const declaredTaskSlugs = (parsedSuite.data.tasks as string[]) ?? [];
    const tasksDir = join(entry.absPath, "tasks");
    const taskFiles = listDirectoryEntriesNoSymlink(rootDir, tasksDir, diagnostics).filter(
      (f) => f.isFile && (extname(f.name) === ".yaml" || extname(f.name) === ".yml"),
    );
    const taskFileMap = new Map<string, { absPath: string; relPath: string }>();
    for (const f of taskFiles) {
      taskFileMap.set(basename(f.name, extname(f.name)), {
        absPath: f.absPath,
        relPath: f.relPath,
      });
    }

    const declaredSet = new Set(declaredTaskSlugs);
    for (const [fileSlug, meta] of taskFileMap.entries()) {
      if (!declaredSet.has(fileSlug)) {
        diagnostics.push({
          severity: "error",
          code: "UNREFERENCED_BENCHMARK_TASK",
          message: `Benchmark task file '${meta.relPath}' is not listed in '${suiteRel}' tasks.`,
          file: meta.relPath,
        });
      }
    }

    const resolvedTasks: ResolvedBenchmarkTask[] = [];
    for (const taskSlug of declaredTaskSlugs) {
      const meta = taskFileMap.get(taskSlug);
      if (!meta) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_BENCHMARK_TASK_FILE",
          message: `Benchmark suite '${suiteName}' lists task '${taskSlug}', but 'benchmarks/${suiteSlug}/tasks/${taskSlug}.yaml' does not exist.`,
          file: suiteRel,
        });
        continue;
      }
      const taskText = readFileNoSymlink(rootDir, meta.absPath, diagnostics);
      if (taskText === null) continue;
      const parsedTask = parseYamlMapping(taskText, meta.relPath);
      diagnostics.push(...parsedTask.diagnostics);
      if (!parsedTask.data) continue;
      const taskSchemaErrs = validateAgainstSchema("benchmark-task", parsedTask.data, meta.relPath);
      diagnostics.push(...taskSchemaErrs);
      if (taskSchemaErrs.length > 0) continue;

      const rawRefs = (parsedTask.data.startingRepoRefs as unknown[]) ?? [];
      const startingRepoRefs: ResolvedBenchmarkTask["startingRepoRefs"] = [];
      for (const item of rawRefs) {
        if (typeof item === "string") {
          const parsedRef = parseShorthandRepoRef(item);
          if (parsedRef) startingRepoRefs.push(parsedRef);
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          startingRepoRefs.push({
            codeForge: String(obj.codeForge),
            owner: String(obj.owner),
            repo: String(obj.repo),
            ref: String(obj.ref),
          });
        }
      }

      if (!allowUnsupportedFeatures && startingRepoRefs.length > 1) {
        diagnostics.push({
          severity: "error",
          code: "UNSUPPORTED_MULTI_REPO",
          message: `Benchmark task '${taskSlug}' declares ${startingRepoRefs.length} startingRepoRefs, but this runtime checks out at most one repository per run.`,
          file: meta.relPath,
        });
      }

      resolvedTasks.push({
        slug: taskSlug,
        title: String(parsedTask.data.title),
        prompt: String(parsedTask.data.prompt),
        successCriteria: String(parsedTask.data.successCriteria),
        tags: Array.isArray(parsedTask.data.tags) ? (parsedTask.data.tags as string[]) : [],
        startingRepoRefs,
      });
    }

    benchmarks[suiteSlug] = {
      slug: suiteSlug,
      name: suiteName,
      ...(typeof parsedSuite.data.description === "string"
        ? { description: parsedSuite.data.description }
        : {}),
      target,
      ...(correctnessScorer ? { correctnessScorer } : {}),
      configurations,
      tasks: resolvedTasks,
    };
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return { ok: false, diagnostics };
  }

  const compiled: CompiledFactory = {
    schemaVersion: "0.2.0",
    rootDir,
    name: String(factoryData.name),
    ...(typeof factoryData.description === "string"
      ? { description: factoryData.description }
      : {}),
    codeForges: [...declaredForges],
    repositories: [...repositories].sort((a, b) => repoKey(a).localeCompare(repoKey(b))),
    secrets: [...factorySecrets],
    mcpServers: factoryMcpServers,
    networkPolicy: factoryNetworkPolicy,
    integrations: Array.isArray(factoryData.integrations)
      ? (factoryData.integrations as Array<Record<string, unknown>>).map((i) => ({
          type: String(i.type),
          ...(extractExtensions(i) ? { extensions: extractExtensions(i) } : {}),
        }))
      : [],
    ...(factoryData.cloudProviders && typeof factoryData.cloudProviders === "object"
      ? { cloudProviders: factoryData.cloudProviders as Record<string, unknown> }
      : {}),
    foreman: foremanName,
    workers: sortRecord(workers),
    runners: sortRecord(runners),
    skills: factorySkills,
    ...(resolvedBlueprint ? { blueprint: resolvedBlueprint } : {}),
    ...(resolvedCoordinator ? { coordinator: resolvedCoordinator } : {}),
    automations: sortRecord(automations),
    webhooks: sortRecord(webhooks),
    scorers: sortRecord(scorers),
    benchmarks: sortRecord(benchmarks),
  };
  const fExt = extractExtensions(factoryData);
  if (fExt) compiled.extensions = fExt;

  return { ok: true, factory: compiled, diagnostics };
}

function deriveBlueprintSpawnableBy(
  blueprint: ResolvedBlueprint,
  workers: Record<string, ResolvedWorker>,
): void {
  const allowed = new Map<string, Set<string>>();
  for (const name of Object.keys(workers)) {
    allowed.set(name, new Set());
  }

  const visitScope = (scopeWorker: string, stages: Record<string, ResolvedBlueprintStage>) => {
    for (const stage of Object.values(stages)) {
      allowed.get(stage.worker)?.add(scopeWorker);
      if (stage.kind === "scope") {
        visitScope(stage.worker, stage.stages);
      }
    }
  };

  visitScope(blueprint.worker, blueprint.stages);
  for (const [name, worker] of Object.entries(workers)) {
    worker.spawnableBy = [...(allowed.get(name) ?? [])].sort();
  }
}

function validateHookSources(
  hooks: HookSource[],
  repositories: RepositoryDecl[],
  file: string,
  diagnostics: Diagnostic[],
  allowUnsupportedHooks: boolean,
): void {
  for (const hook of hooks) {
    if (hook.repository) {
      if (!isRelativeSafePath(hook.path) || hook.path.includes("\\")) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_HOOK_PATH",
          message: `Hook path '${hook.path}' with a repository must be relative, use '/' separators, and contain no '..' segments.`,
          file,
        });
      }
      resolveRepoReference(hook.repository, repositories, file, "Hook source repository", diagnostics);
      if (!allowUnsupportedHooks) {
        diagnostics.push({
          severity: "error",
          code: "UNSUPPORTED_REPO_HOOKS",
          message: `Hook source '${hook.path}' in repository '${hook.repository.owner}/${hook.repository.name}' is not supported by this runtime; hooks must use an absolute path on the runner.`,
          file,
        });
      }
    } else {
      const looksAbsolute = hook.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(hook.path);
      if (!looksAbsolute) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_HOOK_PATH",
          message: `Hook path '${hook.path}' without a repository must be an absolute path for the runner OS.`,
          file,
        });
      }
    }
  }
}

function compileBlueprint(
  rootDir: string,
  rawBlueprint: Record<string, unknown>,
  workers: Record<string, ResolvedWorker>,
  foremanName: string,
  allowUnsupportedExtends: boolean,
  diagnostics: Diagnostic[],
): ResolvedBlueprint | undefined {
  if ("extends" in rawBlueprint && rawBlueprint.extends !== undefined) {
    if (!allowUnsupportedExtends) {
      diagnostics.push({
        severity: "error",
        code: "UNSUPPORTED_EXTENDS",
        message: "blueprint.extends requires shared component resolution, which is not supported by this runtime.",
        file: "factory.yaml",
      });
    }
    return undefined;
  }

  const rootWorker = String(rawBlueprint.worker);
  if (!workers[rootWorker]) {
    diagnostics.push({
      severity: "error",
      code: "UNKNOWN_WORKER",
      message: `Blueprint root worker '${rootWorker}' does not exist in workers/.`,
      file: "factory.yaml",
    });
  } else if (foremanName && rootWorker !== foremanName) {
    diagnostics.push({
      severity: "error",
      code: "BLUEPRINT_ROOT_NOT_FOREMAN",
      message: `Blueprint root worker must be the factory foreman ('${foremanName}'), got '${rootWorker}'.`,
      file: "factory.yaml",
    });
  }

  const stageIndex: ResolvedBlueprint["stageIndex"] = {};
  const seenStageNames = new Set<string>();

  function compileScope(
    rawStart: Record<string, unknown>,
    rawStages: Record<string, Record<string, unknown>>,
    scopePath: string[],
    ancestorWorkers: Set<string>,
    extension: unknown,
  ): { start: BlueprintEdge[]; stages: Record<string, ResolvedBlueprintStage>; parallel?: string[][] } {
    const start = normalizeBlueprintEdges(rawStart.to);
    const siblingNames = new Set(Object.keys(rawStages));
    const scopeLabel = scopePath.length === 0 ? "blueprint" : `scope '${scopePath.join("/")}'`;

    // Validate start edges: must target sibling stages, never 'end'
    for (const edge of start) {
      if (edge.stage === "end") {
        diagnostics.push({
          severity: "error",
          code: "INVALID_START_EDGE",
          message: `${scopeLabel} start.to cannot transition directly to 'end'.`,
          file: "factory.yaml",
        });
      } else if (!siblingNames.has(edge.stage)) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_BLUEPRINT_STAGE",
          message: `${scopeLabel} start.to targets unknown sibling stage '${edge.stage}'.`,
          file: "factory.yaml",
        });
      }
    }

    const stages: Record<string, ResolvedBlueprintStage> = {};

    for (const [stageName, stageRaw] of Object.entries(rawStages)) {
      if (seenStageNames.has(stageName)) {
        diagnostics.push({
          severity: "error",
          code: "DUPLICATE_BLUEPRINT_STAGE",
          message: `Blueprint stage name '${stageName}' must be globally unique across the entire blueprint.`,
          file: "factory.yaml",
        });
      }
      seenStageNames.add(stageName);

      if ("extends" in stageRaw && stageRaw.extends !== undefined) {
        if (!allowUnsupportedExtends) {
          diagnostics.push({
            severity: "error",
            code: "UNSUPPORTED_EXTENDS",
            message: `Blueprint stage '${stageName}' uses 'extends', which is not supported by this runtime.`,
            file: "factory.yaml",
          });
        }
        continue;
      }

      const stageWorker = String(stageRaw.worker);
      if (!workers[stageWorker]) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_WORKER",
          message: `Blueprint stage '${stageName}' references unknown worker '${stageWorker}'.`,
          file: "factory.yaml",
        });
      }

      if (scopePath.length > 0 && foremanName && stageWorker === foremanName) {
        diagnostics.push({
          severity: "error",
          code: "FOREMAN_IN_NESTED_SCOPE",
          message: `Root foreman worker '${foremanName}' cannot be staffed inside nested blueprint scope '${scopePath.join(
            "/",
          )}' (stage '${stageName}').`,
          file: "factory.yaml",
        });
      }

      const edges = normalizeBlueprintEdges(stageRaw.to);
      for (const edge of edges) {
        if (edge.stage !== "end" && !siblingNames.has(edge.stage)) {
          diagnostics.push({
            severity: "error",
            code: "UNKNOWN_BLUEPRINT_STAGE",
            message: `Blueprint stage '${stageName}' transitions to unknown sibling stage '${edge.stage}'.`,
            file: "factory.yaml",
          });
        }
      }

      const gates = normalizeBlueprintGates(stageRaw.gates);
      const ext = extractExtensions(stageRaw);

      if ("stages" in stageRaw && stageRaw.stages) {
        // Nested scope stage
        if (ancestorWorkers.has(stageWorker)) {
          diagnostics.push({
            severity: "error",
            code: "CYCLIC_WORKER_CONTAINMENT",
            message: `Nested scope stage '${stageName}' staffed by '${stageWorker}' creates a worker containment cycle.`,
            file: "factory.yaml",
          });
        }
        const nextAncestors = new Set(ancestorWorkers);
        nextAncestors.add(stageWorker);

        const nested = compileScope(
          stageRaw.start as Record<string, unknown>,
          stageRaw.stages as Record<string, Record<string, unknown>>,
          [...scopePath, stageName],
          nextAncestors,
          stageRaw[DEEPFACTORY_EXTENSION],
        );

        stageIndex[stageName] = { scopePath, worker: stageWorker, kind: "scope" };
        stages[stageName] = {
          kind: "scope",
          name: stageName,
          ...(typeof stageRaw.displayName === "string"
            ? { displayName: stageRaw.displayName }
            : {}),
          ...(typeof stageRaw.description === "string"
            ? { description: stageRaw.description }
            : {}),
          worker: stageWorker,
          ...(typeof stageRaw.inputs === "string" ? { inputs: stageRaw.inputs } : {}),
          ...(typeof stageRaw.outputs === "string" ? { outputs: stageRaw.outputs } : {}),
          gates,
          start: nested.start,
          stages: nested.stages,
          ...(nested.parallel ? { parallel: nested.parallel } : {}),
          to: edges,
          ...(ext ? { extensions: ext } : {}),
        };
      } else {
        // Leaf stage
        diagnostics.push(
          ...findUnknownExtensionKeys(stageRaw[DEEPFACTORY_EXTENSION], `stage '${stageName}'`),
        );
        let promptText = "";
        let promptFile: string | undefined;

        if (typeof stageRaw.prompt === "string") {
          promptText = normalizeLineEndings(stageRaw.prompt).trim();
        } else if (stageRaw.prompt && typeof stageRaw.prompt === "object") {
          const fileRef = String((stageRaw.prompt as Record<string, unknown>).file);
          promptFile = fileRef;
          if (!isRelativeSafePath(fileRef)) {
            diagnostics.push({
              severity: "error",
              code: "INVALID_STAGE_PROMPT_PATH",
              message: `Stage '${stageName}' prompt.file '${fileRef}' must be a relative path inside the Factory root.`,
              file: "factory.yaml",
            });
          } else {
            const absPrompt = resolve(rootDir, normalize(fileRef));
            const relCheck = relative(rootDir, absPrompt);
            if (relCheck.startsWith("..")) {
              diagnostics.push({
                severity: "error",
                code: "INVALID_STAGE_PROMPT_PATH",
                message: `Stage '${stageName}' prompt.file '${fileRef}' escapes the Factory root.`,
                file: "factory.yaml",
              });
            } else {
              const content = readFileNoSymlink(rootDir, absPrompt, diagnostics);
              if (content === null) {
                if (!diagnostics.some((d) => d.file === fileRef && d.code === "SYMLINK_DISALLOWED")) {
                  diagnostics.push({
                    severity: "error",
                    code: "MISSING_STAGE_PROMPT_FILE",
                    message: `Stage '${stageName}' prompt.file '${fileRef}' does not exist.`,
                    file: "factory.yaml",
                  });
                }
              } else {
                promptText = normalizeLineEndings(content).trim();
              }
            }
          }
        }

        stageIndex[stageName] = { scopePath, worker: stageWorker, kind: "leaf" };
        stages[stageName] = {
          kind: "leaf",
          name: stageName,
          ...(typeof stageRaw.displayName === "string"
            ? { displayName: stageRaw.displayName }
            : {}),
          ...(typeof stageRaw.description === "string"
            ? { description: stageRaw.description }
            : {}),
          worker: stageWorker,
          ...(typeof stageRaw.inputs === "string" ? { inputs: stageRaw.inputs } : {}),
          ...(typeof stageRaw.outputs === "string" ? { outputs: stageRaw.outputs } : {}),
          prompt: promptText,
          ...(promptFile ? { promptFile } : {}),
          gates,
          to: edges,
          ...(ext ? { extensions: ext } : {}),
        };
      }
    }

    // Reachability check: 'end' must be reachable from 'start' in this scope
    const visited = new Set<string>();
    const queue = start.map((e) => e.stage).filter((s) => siblingNames.has(s));
    let canReachEnd = false;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const node = stages[curr];
      if (!node) continue;
      for (const edge of node.to) {
        if (edge.stage === "end") {
          canReachEnd = true;
          break;
        }
        if (siblingNames.has(edge.stage) && !visited.has(edge.stage)) {
          queue.push(edge.stage);
        }
      }
      if (canReachEnd) break;
    }

    if (!canReachEnd) {
      diagnostics.push({
        severity: "error",
        code: "UNREACHABLE_BLUEPRINT_END",
        message: `${scopeLabel} cannot reach 'end' from 'start'.`,
        file: "factory.yaml",
      });
    }

    const { parallel, diagnostics: problems } = readParallelStages({
      extension,
      where: scopeLabel,
      start,
      stages,
    });
    diagnostics.push(...problems);
    return { start, stages, ...(parallel ? { parallel } : {}) };
  }

  const rootAncestors = new Set<string>([rootWorker]);
  const compiledRoot = compileScope(
    rawBlueprint.start as Record<string, unknown>,
    rawBlueprint.stages as Record<string, Record<string, unknown>>,
    [],
    rootAncestors,
    rawBlueprint[DEEPFACTORY_EXTENSION],
  );

  const bExt = extractExtensions(rawBlueprint);
  return {
    worker: rootWorker,
    start: compiledRoot.start,
    stages: compiledRoot.stages,
    ...(compiledRoot.parallel ? { parallel: compiledRoot.parallel } : {}),
    stageIndex,
    ...(bExt ? { extensions: bExt } : {}),
  };
}
