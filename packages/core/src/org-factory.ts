import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  FactoryDefinitionConfig,
  FactoryKind,
  FactoryRecord,
  FactoryResolution,
  FactoryResolutionSource,
  FactorySourceFile,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory, type Diagnostic } from "@deepagentsdk/factory-spec";
import { saveFactoryVersion } from "./factory-version.ts";
import { classifyEditableFactoryPath } from "./platform-api.ts";

export const FACTORY_CONFIG_MAX_FILES = 200;
export const FACTORY_CONFIG_MAX_FILE_BYTES = 512 * 1024;
export const FACTORY_CONFIG_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface FactorySummary {
  name: string;
  description?: string;
  schemaVersion: string;
  workers: string[];
  stages: string[];
  scorers: string[];
}

export interface ServerFactoryResolution {
  source: FactoryResolutionSource;
  reason: string;
  factory: CompiledFactory;
  factoryName: string;
  factoryFiles?: FactorySourceFile[];
  factorySnapshotId?: string;
  organizationId?: string;
  teamId?: string;
  factoryId?: string;
  definitionMode?: FactoryRecord["definitionMode"];
  definitionName?: string;
  teamOverrideIgnored?: boolean;
}

export interface EffectiveFactoryResolution extends Omit<ServerFactoryResolution, "factory"> {
  /** Present for execution resolution; omitted from API payloads. */
  factory?: CompiledFactory;
}

export type FactoryConfigNormalizationResult =
  | { ok: true; files: Record<string, string> }
  | { ok: false; error: string; status: 400 | 413 };

export function normalizeFactoryConfigFiles(input: unknown): FactoryConfigNormalizationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      status: 400,
      error: "Field 'files' must be an object mapping relative file paths to file contents.",
    };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) {
    return { ok: false, status: 400, error: "Field 'files' must contain at least 'factory.yaml'." };
  }
  if (entries.length > FACTORY_CONFIG_MAX_FILES) {
    return {
      ok: false,
      status: 413,
      error: `A Factory definition may contain at most ${FACTORY_CONFIG_MAX_FILES} files.`,
    };
  }
  const files: Record<string, string> = {};
  let totalBytes = 0;
  for (const [rawPath, rawContent] of entries) {
    const path = rawPath.trim();
    if (!path || path !== rawPath) {
      return { ok: false, status: 400, error: "Factory definition file paths must not have surrounding whitespace." };
    }
    if (
      path.includes("\0") ||
      path.includes("\\") ||
      path.startsWith("/") ||
      /^[A-Za-z]:/.test(path)
    ) {
      return {
        ok: false,
        status: 400,
        error: `Factory definition file path '${path}' violates the Factory definition root boundary.`,
      };
    }
    const segments = path.split("/");
    if (
      segments.some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          segment.startsWith(".") ||
          !SAFE_SEGMENT_RE.test(segment),
      )
    ) {
      return {
        ok: false,
        status: 400,
        error: `Factory definition file path '${path}' contains forbidden or unsupported path segments.`,
      };
    }
    if (typeof rawContent !== "string") {
      return { ok: false, status: 400, error: `Content for Factory definition file '${path}' must be a string.` };
    }
    const size = Buffer.byteLength(rawContent, "utf8");
    if (size > FACTORY_CONFIG_MAX_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `Factory definition file '${path}' exceeds the ${FACTORY_CONFIG_MAX_FILE_BYTES} byte per-file limit.`,
      };
    }
    totalBytes += size;
    if (totalBytes > FACTORY_CONFIG_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `Factory definition exceeds the ${FACTORY_CONFIG_MAX_TOTAL_BYTES} byte total limit.`,
      };
    }
    files[path] = rawContent;
  }
  if (!Object.hasOwn(files, "factory.yaml")) {
    return {
      ok: false,
      status: 400,
      error: "A Factory definition requires a root 'factory.yaml' file.",
    };
  }
  const sorted: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) sorted[path] = files[path]!;
  return { ok: true, files: sorted };
}

export function factoryConfigFilesToSourceFiles(
  files: Record<string, string>,
): FactorySourceFile[] {
  return Object.keys(files)
    .sort()
    .map((path) => {
      const content = files[path]!;
      const classified = classifyEditableFactoryPath(path);
      const ext = extname(path).toLowerCase();
      return {
        path,
        category: classified?.category ?? "manifest",
        language: classified?.language ?? (ext === ".yaml" || ext === ".yml" ? "yaml" : "markdown"),
        sizeBytes: Buffer.byteLength(content, "utf8"),
        content,
      };
    });
}

function writeFactoryConfigToDir(rootDir: string, files: Record<string, string>): void {
  const root = resolve(rootDir);
  for (const [path, content] of Object.entries(files)) {
    const abs = resolve(root, path);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Factory definition file path '${path}' escapes the Factory definition root.`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

export type FactoryConfigCompileResult =
  | {
      ok: true;
      compiled: CompiledFactory;
      sourceFiles: FactorySourceFile[];
      diagnostics: Diagnostic[];
    }
  | { ok: false; diagnostics: Diagnostic[] };

/**
 * Compiles a stored Factory definition from its file map in an isolated temp directory. The compiled
 * IR's `rootDir` is normalized to an empty string so snapshots are deterministic across hosts/temp dirs.
 */
export function compileFactoryConfigFiles(files: Record<string, string>): FactoryConfigCompileResult {
  const scratch = mkdtempSync(join(tmpdir(), "deepfactory-factory-config-"));
  try {
    writeFactoryConfigToDir(scratch, files);
    const result = compileFactory(scratch);
    if (!result.ok) return { ok: false, diagnostics: result.diagnostics };
    return {
      ok: true,
      compiled: { ...result.factory, rootDir: "" },
      sourceFiles: factoryConfigFilesToSourceFiles(files),
      diagnostics: result.diagnostics,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function validateFactoryConfigFiles(input: unknown): {
  ok: boolean;
  diagnostics: Diagnostic[];
  compiled?: CompiledFactory;
  sourceFiles?: FactorySourceFile[];
} {
  const normalized = normalizeFactoryConfigFiles(input);
  if (!normalized.ok) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: "error",
          code: "INVALID_FACTORY_FILES",
          message: normalized.error,
          file: "factory.yaml",
        },
      ],
    };
  }
  const compiled = compileFactoryConfigFiles(normalized.files);
  if (!compiled.ok) return { ok: false, diagnostics: compiled.diagnostics };
  return {
    ok: true,
    diagnostics: compiled.diagnostics,
    compiled: compiled.compiled,
    sourceFiles: compiled.sourceFiles,
  };
}

export function summarizeCompiledFactory(factory: CompiledFactory): FactorySummary {
  return {
    name: factory.name,
    ...(factory.description ? { description: factory.description } : {}),
    schemaVersion: factory.schemaVersion,
    workers: Object.keys(factory.workers).sort(),
    stages: Object.keys(factory.blueprint?.stageIndex ?? {}).sort(),
    scorers: Object.keys(factory.scorers).sort(),
  };
}

export type BuildFactoryConfigResult =
  | {
      ok: true;
      record: FactoryDefinitionConfig;
      compiled: CompiledFactory;
      sourceFiles: FactorySourceFile[];
      diagnostics: Diagnostic[];
      summary: FactorySummary;
    }
  | {
      ok: false;
      code: "INVALID_FACTORY";
      error: string;
      diagnostics: Diagnostic[];
      status?: 400 | 413;
    };

/**
 * Validates Factory definition files with the Open Factory Spec compiler, saves the deterministic
 * Factory snapshot, and returns the record to store for an organization/team definition setting.
 */
export async function buildFactoryConfigRecord(
  stateStore: StateStore,
  rawFiles: unknown,
  options: { updatedAt?: string; updatedByUserId?: string } = {},
): Promise<BuildFactoryConfigResult> {
  const normalized = normalizeFactoryConfigFiles(rawFiles);
  if (!normalized.ok) {
    return {
      ok: false,
      code: "INVALID_FACTORY",
      error: normalized.error,
      diagnostics: [
        {
          severity: "error",
          code: "INVALID_FACTORY_FILES",
          message: normalized.error,
          file: "factory.yaml",
        },
      ],
      status: normalized.status,
    };
  }
  const compiled = compileFactoryConfigFiles(normalized.files);
  if (!compiled.ok) {
    return {
      ok: false,
      code: "INVALID_FACTORY",
      error: "Factory definition failed Open Factory Spec v0.2.0 validation.",
      diagnostics: compiled.diagnostics,
    };
  }
  const snapshotId = await saveFactoryVersion(
    stateStore,
    compiled.compiled,
    undefined,
    compiled.sourceFiles,
  );
  const record: FactoryDefinitionConfig = {
    factoryName: compiled.compiled.name,
    files: normalized.files,
    snapshotId,
    updatedAt: options.updatedAt ?? new Date().toISOString(),
    ...(options.updatedByUserId ? { updatedByUserId: options.updatedByUserId } : {}),
  };
  return {
    ok: true,
    record,
    compiled: compiled.compiled,
    sourceFiles: compiled.sourceFiles,
    diagnostics: compiled.diagnostics,
    summary: summarizeCompiledFactory(compiled.compiled),
  };
}

export async function loadFactoryConfig(
  stateStore: StateStore,
  record: FactoryDefinitionConfig,
): Promise<{
  compiled: CompiledFactory;
  sourceFiles: FactorySourceFile[];
  snapshotId: string;
}> {
  const snapshot = await stateStore.getSnapshot(record.snapshotId);
  if (snapshot?.compiledIr) {
    return {
      compiled: snapshot.compiledIr,
      sourceFiles:
        snapshot.files && snapshot.files.length > 0
          ? snapshot.files
          : factoryConfigFilesToSourceFiles(record.files),
      snapshotId: snapshot.id,
    };
  }
  const compiled = compileFactoryConfigFiles(record.files);
  if (!compiled.ok) {
    const details = compiled.diagnostics
      .filter((diagnostic) => diagnostic.severity === "error")
      .slice(0, 5)
      .map((diagnostic) => diagnostic.message)
      .join("; ");
    throw new Error(
      `Stored Factory definition '${record.factoryName}' failed validation${details ? `: ${details}` : "."}`,
    );
  }
  const snapshotId = await saveFactoryVersion(
    stateStore,
    compiled.compiled,
    undefined,
    compiled.sourceFiles,
  );
  return {
    compiled: compiled.compiled,
    sourceFiles: compiled.sourceFiles,
    snapshotId,
  };
}

function instanceResolution(
  instanceFactory: CompiledFactory,
  reason: string,
  extra: {
    organizationId?: string;
    teamId?: string;
    factoryId?: string;
    teamOverrideIgnored?: boolean;
  } = {},
): ServerFactoryResolution {
  return {
    source: "instance",
    reason,
    factory: instanceFactory,
    factoryName: instanceFactory.name,
    ...(extra.organizationId ? { organizationId: extra.organizationId } : {}),
    ...(extra.teamId ? { teamId: extra.teamId } : {}),
    ...(extra.factoryId ? { factoryId: extra.factoryId } : {}),
    ...(extra.teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  };
}

export async function resolveFactoryDefinitionChain(options: {
  stateStore: StateStore;
  instanceFactory: CompiledFactory;
  organizationId?: string;
  teamId?: string;
  factoryKind?: FactoryKind;
  factoryId?: string;
}): Promise<ServerFactoryResolution> {
  const { stateStore, instanceFactory, organizationId, teamId, factoryKind, factoryId } = options;
  const instanceName = instanceFactory.name;

  if (factoryKind === "personal") {
    return instanceResolution(
      instanceFactory,
      `Personal Factory always uses the server default Factory definition '${instanceName}'.`,
      { factoryId },
    );
  }

  if (!organizationId) {
    return instanceResolution(
      instanceFactory,
      `No organization is associated with this${factoryId ? " Factory" : " scope"}; using the server default Factory definition '${instanceName}'.`,
      { factoryId },
    );
  }

  const tenancy = stateStore.tenancy;
  const org = tenancy ? await tenancy.getOrganization(organizationId) : null;
  if (!tenancy || !org) {
    return instanceResolution(
      instanceFactory,
      `Organization '${organizationId}' was not found; using the server default Factory definition '${instanceName}'.`,
      { organizationId, factoryId },
    );
  }

  const orgSettings = await tenancy.getOrganizationFactorySettings(org.id);
  let teamOverrideIgnored = false;
  let teamName: string | undefined;
  let teamOverride: FactoryDefinitionConfig | null = null;

  if (teamId) {
    const team = await tenancy.getTeam(teamId);
    if (team && team.organizationId === org.id) {
      teamName = team.name;
      const override = await tenancy.getTeamFactoryOverride(teamId);
      const overrideDefinition = override?.factoryDefinition ?? override?.factory ?? null;
      if (overrideDefinition) {
        if (orgSettings.allowTeamDefinitionOverride) {
          const loaded = await loadFactoryConfig(stateStore, overrideDefinition);
          return {
            source: "team",
            reason: `Using team Factory definition override '${loaded.compiled.name}' for team '${team.name}'.`,
            factory: loaded.compiled,
            factoryName: loaded.compiled.name,
            factoryFiles: loaded.sourceFiles,
            factorySnapshotId: loaded.snapshotId,
            organizationId: org.id,
            teamId: team.id,
            ...(factoryId ? { factoryId } : {}),
          };
        }
        teamOverrideIgnored = true;
        teamOverride = overrideDefinition;
      }
    }
  }

  const orgDefault =
    orgSettings.defaultFactoryDefinition ?? orgSettings.defaultFactory ?? null;
  if (orgDefault) {
    const loaded = await loadFactoryConfig(stateStore, orgDefault);
    const reason = teamOverrideIgnored
      ? `Team '${teamName ?? teamId}' has an override, but the organization disabled team Factory definition overrides (allowTeamDefinitionOverride is off); using the organization default Factory definition '${loaded.compiled.name}' for '${org.name}'.`
      : `Using the organization default Factory definition '${loaded.compiled.name}' for '${org.name}'.`;
    return {
      source: "organization",
      reason,
      factory: loaded.compiled,
      factoryName: loaded.compiled.name,
      factoryFiles: loaded.sourceFiles,
      factorySnapshotId: loaded.snapshotId,
      organizationId: org.id,
      ...(teamId ? { teamId } : {}),
      ...(factoryId ? { factoryId } : {}),
      ...(teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
    };
  }

  const reason = teamOverrideIgnored
    ? `Team '${teamName ?? teamId}' has an override, but the organization disabled team Factory definition overrides (allowTeamDefinitionOverride is off); no organization default Factory definition is configured, so using the server default Factory definition '${instanceName}'.`
    : teamOverride
      ? `Team override '${teamOverride.factoryName}' is unavailable; no organization default Factory definition is configured, so using the server default Factory definition '${instanceName}'.`
      : teamId
        ? `No team override or organization default Factory definition is configured; using the server default Factory definition '${instanceName}'.`
        : `No organization default Factory definition is configured; using the server default Factory definition '${instanceName}'.`;
  return instanceResolution(instanceFactory, reason, {
    organizationId: org.id,
    ...(teamId ? { teamId } : {}),
    ...(factoryId ? { factoryId } : {}),
    ...(teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  });
}

/**
 * Resolves the Factory definition a Factory should use for its next run/task:
 * repo definition mode -> explicit Factory definition (definitionMode/definitionName/Factory config)
 * -> team override (only when enabled) -> organization default -> server/instance default.
 * A Personal Factory always resolves to the server default.
 */
export async function resolveFactoryEffectiveDefinition(options: {
  stateStore: StateStore;
  instanceFactory: CompiledFactory;
  factory?: FactoryRecord;
}): Promise<ServerFactoryResolution> {
  const { stateStore, instanceFactory, factory } = options;
  if (!factory) {
    return resolveFactoryDefinitionChain({ stateStore, instanceFactory });
  }
  if (factory.kind === "personal") {
    return instanceResolution(
      instanceFactory,
      `Personal Factory always uses the server default Factory definition '${instanceFactory.name}'.`,
      { factoryId: factory.id },
    );
  }
  const base = {
    factoryId: factory.id,
    ...(factory.organizationId ? { organizationId: factory.organizationId } : {}),
    ...(factory.teamId ? { teamId: factory.teamId } : {}),
    definitionMode: factory.definitionMode,
    ...(factory.definitionName ? { definitionName: factory.definitionName } : {}),
  };
  if (factory.definitionMode === "repo") {
    return {
      source: "repo",
      reason:
        "Factory definition mode is 'repo': runs use the selected repository's Factory definition (factory/ folder).",
      factory: instanceFactory,
      factoryName: factory.definitionName?.trim() || "Repository Factory definition",
      ...base,
    };
  }
  const named =
    factory.definitionName?.trim() && factory.definitionName.trim() !== instanceFactory.name
      ? factory.definitionName.trim()
      : undefined;
  if (factory.definitionMode === "server" || named) {
    const label = factory.definitionName?.trim() || instanceFactory.name;
    return {
      source: "factory",
      reason:
        factory.definitionMode === "server"
          ? `Using the Factory's explicit server definition '${label}' configured on Factory '${factory.name}'.`
          : `Using the named server definition '${label}' configured on Factory '${factory.name}'.`,
      factory: instanceFactory,
      factoryName: instanceFactory.name,
      ...base,
    };
  }
  const resolved = await resolveFactoryDefinitionChain({
    stateStore,
    instanceFactory,
    ...(factory.organizationId ? { organizationId: factory.organizationId } : {}),
    ...(factory.teamId ? { teamId: factory.teamId } : {}),
    factoryKind: factory.kind,
    factoryId: factory.id,
  });
  const prefix =
    factory.repos.length > 0
      ? "Factory definition mode is 'auto' (repository Factory definition applies when present); server fallback: "
      : "Factory definition mode is 'auto' with no attached repositories; ";
  return {
    ...resolved,
    ...base,
    reason: `${prefix}${resolved.reason}`,
  };
}

export function buildFactoryResolution(
  resolved: ServerFactoryResolution,
  extra: {
    factoryId?: string;
    definitionMode?: FactoryRecord["definitionMode"];
    definitionName?: string;
    reasonPrefix?: string;
  } = {},
): FactoryResolution {
  return {
    source: resolved.source,
    reason: extra.reasonPrefix ? `${extra.reasonPrefix}${resolved.reason}` : resolved.reason,
    factoryName: resolved.factoryName,
    ...(resolved.factorySnapshotId ? { factorySnapshotId: resolved.factorySnapshotId } : {}),
    ...(resolved.organizationId ? { organizationId: resolved.organizationId } : {}),
    ...(resolved.teamId ? { teamId: resolved.teamId } : {}),
    ...(resolved.factoryId ?? extra.factoryId ? { factoryId: resolved.factoryId ?? extra.factoryId } : {}),
    ...(resolved.definitionMode ?? extra.definitionMode
      ? { definitionMode: resolved.definitionMode ?? extra.definitionMode }
      : {}),
    ...(resolved.definitionName ?? extra.definitionName
      ? { definitionName: resolved.definitionName ?? extra.definitionName }
      : {}),
    ...(resolved.teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  };
}

/** Adds the actual saved snapshot id to a pinned Task/Run resolution. */
export function pinFactoryResolution(
  resolution: FactoryResolution | undefined,
  snapshotId: string | undefined,
): FactoryResolution | undefined {
  if (!resolution) return undefined;
  if (!snapshotId || resolution.factorySnapshotId) return resolution;
  return { ...resolution, factorySnapshotId: snapshotId };
}

/** Strips the compiled factory for JSON API payloads. */
export function publicFactoryResolution(
  resolved: ServerFactoryResolution | undefined,
): FactoryResolution | undefined {
  if (!resolved) return undefined;
  const { factory: _factory, factoryFiles: _files, ...rest } = resolved;
  return {
    ...rest,
  };
}
