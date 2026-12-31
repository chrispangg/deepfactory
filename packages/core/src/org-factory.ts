import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  FactoryConfigRecord,
  FactoryResolution,
  FactoryResolutionSource,
  FactorySourceFile,
  StateStore,
  WorkspaceFactoryChoice,
  WorkspaceRecord,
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
  source: "team" | "organization" | "instance";
  reason: string;
  factory: CompiledFactory;
  factoryName: string;
  factoryFiles?: FactorySourceFile[];
  factorySnapshotId?: string;
  organizationId?: string;
  teamId?: string;
  teamOverrideIgnored?: boolean;
}

export interface WorkspaceEffectiveFactory extends FactoryResolution {
  workspaceChoice?: WorkspaceFactoryChoice;
  organizationId?: string;
  teamId?: string;
  workspaceId?: string;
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
      error: `A factory configuration may contain at most ${FACTORY_CONFIG_MAX_FILES} files.`,
    };
  }
  const files: Record<string, string> = {};
  let totalBytes = 0;
  for (const [rawPath, rawContent] of entries) {
    const path = rawPath.trim();
    if (!path || path !== rawPath) {
      return { ok: false, status: 400, error: "Factory file paths must not have surrounding whitespace." };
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
        error: `Factory file path '${path}' violates the factory root boundary.`,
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
        error: `Factory file path '${path}' contains forbidden or unsupported path segments.`,
      };
    }
    if (typeof rawContent !== "string") {
      return { ok: false, status: 400, error: `Content for factory file '${path}' must be a string.` };
    }
    const size = Buffer.byteLength(rawContent, "utf8");
    if (size > FACTORY_CONFIG_MAX_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `Factory file '${path}' exceeds the ${FACTORY_CONFIG_MAX_FILE_BYTES} byte per-file limit.`,
      };
    }
    totalBytes += size;
    if (totalBytes > FACTORY_CONFIG_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `Factory configuration exceeds the ${FACTORY_CONFIG_MAX_TOTAL_BYTES} byte total limit.`,
      };
    }
    files[path] = rawContent;
  }
  if (!Object.hasOwn(files, "factory.yaml")) {
    return {
      ok: false,
      status: 400,
      error: "A factory configuration requires a root 'factory.yaml' file.",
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
      throw new Error(`Factory file path '${path}' escapes the factory root.`);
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
 * Compiles a stored config from its file map in an isolated temp directory. The compiled IR's
 * `rootDir` is normalized to an empty string so snapshots are deterministic across hosts/temp dirs.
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
      record: FactoryConfigRecord;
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
 * Validates/configures files with the Open Factory Spec compiler, saves the deterministic factory
 * snapshot, and returns the record to store in an organization/team config row.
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
      error: "Factory configuration failed Open Factory Spec v0.2.0 validation.",
      diagnostics: compiled.diagnostics,
    };
  }
  const snapshotId = await saveFactoryVersion(
    stateStore,
    compiled.compiled,
    undefined,
    compiled.sourceFiles,
  );
  const record: FactoryConfigRecord = {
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
  record: FactoryConfigRecord,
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
      `Stored factory configuration '${record.factoryName}' failed validation${details ? `: ${details}` : "."}`,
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
  extra: { organizationId?: string; teamId?: string; teamOverrideIgnored?: boolean } = {},
): ServerFactoryResolution {
  return {
    source: "instance",
    reason,
    factory: instanceFactory,
    factoryName: instanceFactory.name,
    ...(extra.organizationId ? { organizationId: extra.organizationId } : {}),
    ...(extra.teamId ? { teamId: extra.teamId } : {}),
    ...(extra.teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  };
}

export async function resolveServerFactoryChain(options: {
  stateStore: StateStore;
  instanceFactory: CompiledFactory;
  organizationId?: string;
  teamId?: string;
  workspaceKind?: "personal" | "shared";
  workspaceId?: string;
}): Promise<ServerFactoryResolution> {
  const { stateStore, instanceFactory, organizationId, teamId, workspaceKind, workspaceId } = options;
  const instanceName = instanceFactory.name;

  if (workspaceKind === "personal") {
    return instanceResolution(
      instanceFactory,
      `Personal spaces always use the instance default server factory '${instanceName}'.`,
      { organizationId, teamId },
    );
  }

  if (!organizationId) {
    return instanceResolution(
      instanceFactory,
      `No organization is associated with this${workspaceId ? " workspace" : " scope"}; using the instance default server factory '${instanceName}'.`,
    );
  }

  const tenancy = stateStore.tenancy;
  const org = tenancy ? await tenancy.getOrganization(organizationId) : null;
  if (!tenancy || !org) {
    return instanceResolution(
      instanceFactory,
      `Organization '${organizationId}' was not found; using the instance default server factory '${instanceName}'.`,
      { organizationId },
    );
  }

  const orgSettings = await tenancy.getOrganizationFactorySettings(org.id);
  let teamOverrideIgnored = false;
  let teamName: string | undefined;
  let teamOverride: FactoryConfigRecord | null = null;

  if (teamId) {
    const team = await tenancy.getTeam(teamId);
    if (team && team.organizationId === org.id) {
      teamName = team.name;
      const override = await tenancy.getTeamFactoryOverride(teamId);
      if (override?.factory) {
        if (orgSettings.allowTeamFactoryOverride) {
          const loaded = await loadFactoryConfig(stateStore, override.factory);
          return {
            source: "team",
            reason: `Using team override factory '${loaded.compiled.name}' for team '${team.name}'.`,
            factory: loaded.compiled,
            factoryName: loaded.compiled.name,
            factoryFiles: loaded.sourceFiles,
            factorySnapshotId: loaded.snapshotId,
            organizationId: org.id,
            teamId: team.id,
          };
        }
        teamOverrideIgnored = true;
        teamOverride = override.factory;
      }
    }
  }

  if (orgSettings.defaultFactory) {
    const loaded = await loadFactoryConfig(stateStore, orgSettings.defaultFactory);
    const reason = teamOverrideIgnored
      ? `Team '${teamName ?? teamId}' has an override, but the organization disabled team factory overrides (allowTeamFactoryOverride is off); using the organization default factory '${loaded.compiled.name}' for '${org.name}'.`
      : `Using the organization default factory '${loaded.compiled.name}' for '${org.name}'.`;
    return {
      source: "organization",
      reason,
      factory: loaded.compiled,
      factoryName: loaded.compiled.name,
      factoryFiles: loaded.sourceFiles,
      factorySnapshotId: loaded.snapshotId,
      organizationId: org.id,
      ...(teamId ? { teamId } : {}),
      ...(teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
    };
  }

  const reason = teamOverrideIgnored
    ? `Team '${teamName ?? teamId}' has an override, but the organization disabled team factory overrides (allowTeamFactoryOverride is off); no organization default factory is configured, so using the instance default server factory '${instanceName}'.`
    : teamOverride
      ? `Team override '${teamOverride.factoryName}' is unavailable; no organization default factory is configured, so using the instance default server factory '${instanceName}'.`
      : teamId
        ? `No team override or organization default factory is configured; using the instance default server factory '${instanceName}'.`
        : `No organization default factory is configured; using the instance default server factory '${instanceName}'.`;
  return instanceResolution(instanceFactory, reason, {
    organizationId: org.id,
    ...(teamId ? { teamId } : {}),
    ...(teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  });
}

export async function resolveWorkspaceServerFactory(options: {
  stateStore: StateStore;
  instanceFactory: CompiledFactory;
  workspace?: WorkspaceRecord;
}): Promise<ServerFactoryResolution> {
  const { stateStore, instanceFactory, workspace } = options;
  if (!workspace) {
    return resolveServerFactoryChain({ stateStore, instanceFactory });
  }
  if (workspace.kind === "personal") {
    return instanceResolution(
      instanceFactory,
      `Personal spaces always use the instance default server factory '${instanceFactory.name}'.`,
    );
  }
  return resolveServerFactoryChain({
    stateStore,
    instanceFactory,
    ...(workspace.organizationId ? { organizationId: workspace.organizationId } : {}),
    ...(workspace.teamId ? { teamId: workspace.teamId } : {}),
    workspaceKind: workspace.kind,
    workspaceId: workspace.id,
  });
}

export async function resolveWorkspaceEffectiveFactory(options: {
  stateStore: StateStore;
  instanceFactory: CompiledFactory;
  workspace: WorkspaceRecord;
}): Promise<WorkspaceEffectiveFactory> {
  const { stateStore, instanceFactory, workspace } = options;
  const base = {
    workspaceId: workspace.id,
    ...(workspace.organizationId ? { organizationId: workspace.organizationId } : {}),
    ...(workspace.teamId ? { teamId: workspace.teamId } : {}),
    workspaceChoice: workspace.kind === "personal" ? ("auto" as const) : workspace.factoryChoice,
  };
  if (workspace.kind === "personal") {
    return {
      source: "instance",
      reason: `Personal spaces always use the instance default server factory '${instanceFactory.name}'.`,
      factoryName: instanceFactory.name,
      ...base,
    };
  }
  if (workspace.factoryChoice === "repo") {
    return {
      source: "workspace",
      reason:
        "Workspace factory choice is 'repo': runs must use the selected repository's factory/ folder.",
      factoryName: workspace.factoryName ?? "Repository factory",
      ...base,
    };
  }
  const resolved = await resolveWorkspaceServerFactory({ stateStore, instanceFactory, workspace });
  const prefix =
    workspace.factoryChoice === "server"
      ? "Workspace factory choice is 'server'; "
      : workspace.repos.length > 0
        ? "Workspace factory choice is 'auto' (repository factory takes precedence when present); server fallback: "
        : "Workspace factory choice is 'auto' with no attached repositories; ";
  return {
    source: resolved.source,
    reason: `${prefix}${resolved.reason}`,
    factoryName: resolved.factoryName,
    ...(resolved.factorySnapshotId ? { factorySnapshotId: resolved.factorySnapshotId } : {}),
    ...base,
    ...(resolved.teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  };
}

export function buildFactoryResolution(
  resolved: ServerFactoryResolution,
  extra: {
    workspaceId?: string;
    workspaceChoice?: WorkspaceFactoryChoice;
    reasonPrefix?: string;
  } = {},
): FactoryResolution {
  return {
    source: resolved.source satisfies FactoryResolutionSource,
    reason: extra.reasonPrefix ? `${extra.reasonPrefix}${resolved.reason}` : resolved.reason,
    factoryName: resolved.factoryName,
    ...(resolved.factorySnapshotId ? { factorySnapshotId: resolved.factorySnapshotId } : {}),
    ...(resolved.organizationId ? { organizationId: resolved.organizationId } : {}),
    ...(resolved.teamId ? { teamId: resolved.teamId } : {}),
    ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {}),
    ...(extra.workspaceChoice ? { workspaceChoice: extra.workspaceChoice } : {}),
    ...(resolved.teamOverrideIgnored ? { teamOverrideIgnored: true } : {}),
  };
}

/** Adds the actual saved snapshot id to a pinned task/run resolution. */
export function pinFactoryResolution(
  resolution: FactoryResolution | undefined,
  snapshotId: string | undefined,
): FactoryResolution | undefined {
  if (!resolution) return undefined;
  if (!snapshotId || resolution.factorySnapshotId) return resolution;
  return { ...resolution, factorySnapshotId: snapshotId };
}
