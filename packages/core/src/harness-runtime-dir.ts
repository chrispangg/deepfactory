import { posix } from "node:path";
import {
  resolveInSandbox,
  SandboxStagingError,
  type HarnessAdapter,
  type SandboxHandle,
  type SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { resolveDefaultHarnessRuntimeDir } from "./hooks-staging.ts";
import { execInSandbox } from "./workspace-snapshot.ts";

/** Where built-in harnesses stage runtime files by default. */
export const DEFAULT_HARNESS_RUNTIME_ROOT = "/run/factory";
/** Where staging falls back when the sandbox user can't write under `/run/factory`. */
export const FALLBACK_HARNESS_RUNTIME_ROOT = "/tmp/.deepfactory";

export type HarnessStagingErrorCode = "HARNESS_RUNTIME_DIR_UNWRITABLE";

/**
 * A classified, transient harness staging failure. Runs can retry in another sandbox or with an
 * explicit writable runtimeDir instead of treating it as an opaque execution error.
 */
export class HarnessStagingError extends Error {
  readonly code: HarnessStagingErrorCode;
  readonly transient = true;
  readonly runtimeDir?: string;

  constructor(
    code: HarnessStagingErrorCode,
    message: string,
    options: { runtimeDir?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "HarnessStagingError";
    this.code = code;
    if (options.runtimeDir !== undefined) this.runtimeDir = options.runtimeDir;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) {
    const cause = error.cause !== undefined ? ` ${errorText(error.cause)}` : "";
    return `${errorCode(error) ?? ""} ${error.message}${cause}`.trim();
  }
  if (typeof error === "object" && error !== null) {
    const obj = error as { code?: unknown; message?: unknown; cause?: unknown };
    const parts = [
      typeof obj.code === "string" ? obj.code : "",
      typeof obj.message === "string" ? obj.message : "",
      obj.cause !== undefined ? errorText(obj.cause) : "",
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  return String(error ?? "unknown error");
}

/** Whether a sandbox error means the sandbox user couldn't create or write a staged path. */
export function isPermissionDeniedError(error: unknown): boolean {
  if (error instanceof SandboxStagingError || error instanceof HarnessStagingError) return true;
  const code = errorCode(error);
  if (code === "EACCES" || code === "EPERM") return true;
  return /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|access denied|read-only file system/i.test(
    errorText(error),
  );
}

/** The runtime directory an adapter will stage files in. */
export function harnessRuntimeDir(harness: HarnessAdapter): string {
  return (harness.runtimeDir ?? resolveDefaultHarnessRuntimeDir(harness.type)).replace(/\/+$/, "");
}

/**
 * Maps `/run/factory/<harness>` to `/tmp/.deepfactory/<harness>` (keeping a `custom/<type>` suffix
 * when present), or `/tmp/.deepfactory/<type>` for any other configured directory.
 */
export function fallbackHarnessRuntimeDir(runtimeDir: string, harnessType: string): string {
  const normalized = runtimeDir.replace(/\/+$/, "");
  const prefix = `${DEFAULT_HARNESS_RUNTIME_ROOT}/`;
  if (normalized.startsWith(prefix)) {
    return `${FALLBACK_HARNESS_RUNTIME_ROOT}/${normalized.slice(prefix.length)}`;
  }
  const safeType = harnessType
    .split("/")
    .filter((part) => part.length > 0 && part !== "." && part !== "..")
    .map((part) => part.replace(/[^A-Za-z0-9._-]/g, "_"))
    .join("/");
  return `${FALLBACK_HARNESS_RUNTIME_ROOT}/${safeType || "harness"}`;
}

/** Staged runtime files hold the run's access token; an agent may commit anything in its workspace. */
export function assertStagedOutsideWorkspace(
  paths: string[],
  workspaceDir: string,
  harnessType: string,
): void {
  const inside = paths.find((path) => {
    const fromWorkspace = posix.relative(workspaceDir, posix.resolve(workspaceDir, path));
    return fromWorkspace !== ".." && !fromWorkspace.startsWith("../");
  });
  if (inside === undefined) return;
  throw new Error(
    `Agent '${harnessType}' puts '${inside}' inside the workspace, where the agent could commit it. Set its runtimeDir to an absolute path outside '${workspaceDir}'.`,
  );
}

/**
 * Creates a harness runtime directory inside the sandbox with mode 0700. Uses the handle's
 * `rootDir` so the local provider's host-side directory gets the same treatment.
 */
export async function ensureHarnessRuntimeDir(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  runtimeDir: string,
  options: { harnessType?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const actualPath = resolveInSandbox(handle.rootDir, runtimeDir);
  let result: Awaited<ReturnType<typeof execInSandbox>>;
  try {
    result = await execInSandbox(
      sandbox,
      handle,
      ["sh", "-c", 'mkdir -p "$1" && chmod 700 "$1"', "sh", actualPath],
      { signal: options.signal },
    );
  } catch (error) {
    throw new HarnessStagingError(
      "HARNESS_RUNTIME_DIR_UNWRITABLE",
      `Couldn't create harness runtime directory '${runtimeDir}' in the sandbox: ${errorText(error)}`,
      { runtimeDir, cause: error },
    );
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exit ${result.exitCode}`;
    throw new HarnessStagingError(
      "HARNESS_RUNTIME_DIR_UNWRITABLE",
      `Couldn't create harness runtime directory '${runtimeDir}' in the sandbox: ${detail}`,
      { runtimeDir, cause: new Error(detail) },
    );
  }
}

export interface StageHarnessFilesParams<T extends Record<string, string>> {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  harness: HarnessAdapter;
  /** Builds all files for one attempt, using the adapter passed in (which may have fallback runtimeDir). */
  build: (harness: HarnessAdapter) => T | Promise<T>;
  /** Runs before any files are written (e.g. assertStagedOutsideWorkspace). */
  validate?: (files: T, harness: HarnessAdapter) => void;
  signal?: AbortSignal;
}

export interface StagedHarnessFiles<T extends Record<string, string>> {
  harness: HarnessAdapter;
  stagedFiles: T;
  runtimeDir: string;
  usedFallback: boolean;
}

/**
 * Stages harness runtime files outside the workspace. When the sandbox user lacks permission to
 * write the default `/run/factory/<harness>` directory, retries in `/tmp/.deepfactory/<harness>`
 * (mode 0700) unless the adapter's runtimeDir was explicitly configured. Explicit failures, or
 * failures in both locations, become a classified transient `HarnessStagingError`.
 */
export async function stageHarnessFiles<T extends Record<string, string>>(
  params: StageHarnessFilesParams<T>,
): Promise<StagedHarnessFiles<T>> {
  const { sandbox, handle, harness, build, validate, signal } = params;
  const initialDir = harnessRuntimeDir(harness);
  const write = async (activeHarness: HarnessAdapter): Promise<T> => {
    const files = await build(activeHarness);
    validate?.(files, activeHarness);
    await sandbox.putFiles(handle, files);
    return files;
  };

  try {
    const stagedFiles = await write(harness);
    return { harness, stagedFiles, runtimeDir: initialDir, usedFallback: false };
  } catch (error) {
    if (!isPermissionDeniedError(error)) throw error;

    const fallbackDir = fallbackHarnessRuntimeDir(initialDir, harness.type);
    const canFallback =
      harness.withRuntimeDir !== undefined &&
      harness.runtimeDirExplicit !== true &&
      fallbackDir !== initialDir;
    if (!canFallback) {
      throw new HarnessStagingError(
        "HARNESS_RUNTIME_DIR_UNWRITABLE",
        `Agent '${harness.type}' can't write staged files to '${initialDir}' (${errorText(error)}). Set its runtimeDir to a writable directory outside '${handle.workspaceDir}', or use a sandbox that lets its user create '${initialDir}'.`,
        { runtimeDir: initialDir, cause: error },
      );
    }

    const fallbackHarness = harness.withRuntimeDir!(fallbackDir);
    try {
      await ensureHarnessRuntimeDir(sandbox, handle, fallbackDir, {
        harnessType: harness.type,
        signal,
      });
      const stagedFiles = await write(fallbackHarness);
      return {
        harness: fallbackHarness,
        stagedFiles,
        runtimeDir: fallbackDir,
        usedFallback: true,
      };
    } catch (fallbackError) {
      if (fallbackError instanceof HarnessStagingError) throw fallbackError;
      if (!isPermissionDeniedError(fallbackError)) throw fallbackError;
      throw new HarnessStagingError(
        "HARNESS_RUNTIME_DIR_UNWRITABLE",
        `Agent '${harness.type}' can't write staged files to '${initialDir}' (${errorText(error)}) or fallback '${fallbackDir}' (${errorText(fallbackError)}). Set its runtimeDir to a writable directory outside '${handle.workspaceDir}'.`,
        { runtimeDir: fallbackDir, cause: error },
      );
    }
  }
}
