import { randomUUID } from "node:crypto";
import { createCompute, platform } from "computesdk";
import {
  SandboxStagingError,
  type ExecStreamChunk,
  type ResolvedRuntimeTarget,
  type SandboxAllocateRequest,
  type SandboxCapabilities,
  type SandboxExecRequest,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxWarning,
} from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";

/** The subset of ComputeSDK's `getInfo()` result this provider records on the handle. */
export interface ComputeSdkInstanceInfo {
  id?: string;
  provider?: string;
  status?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The parts of a ComputeSDK instance handle this provider uses. Structurally typed, so the unit
 * tests can hand in a fake without pulling the SDK's full surface in.
 */
export interface ComputeSdkInstance {
  readonly instanceId: string;
  runCommand(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeout?: number;
      onStdout?: (data: string) => void;
      onStderr?: (data: string) => void;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean; timedOut?: boolean }>;
  /** Optional on older handles/test fakes; ComputeSDK exposes the actual placement here. */
  getInfo?(): Promise<ComputeSdkInstanceInfo>;
  destroy(): Promise<void>;
  filesystem: {
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    exists(path: string): Promise<boolean>;
    remove(path: string): Promise<void>;
  };
}

/** The ComputeSDK instances manager this provider talks to (the router's `compute.instances`). */
export interface ComputeSdkClient {
  instances: {
    create(options?: Record<string, unknown>): Promise<ComputeSdkInstance>;
    getById(id: string): Promise<ComputeSdkInstance | null>;
    destroy(id: string): Promise<void>;
  };
}

export interface ComputeSdkSandboxProviderOptions {
  /** ComputeSDK org API key (`csdk_…`). */
  apiKey?: string;
  /** Built-in starter/template slug: "claude-code", "opencode", "pi", "fullstack-agent", … */
  template?: string;
  /** Software modules composed into the sandbox, e.g. ["node", "github-cli"]. */
  modules?: string[];
  /** Router size, one of "small" | "medium" | "large" | "xlarge" | "2xlarge" | "3xlarge". */
  size?: string;
  /** Walk exactly this provider order instead of letting the router choose. */
  providerOrder?: string[];
  /** Sandbox lifetime in minutes — the router destroys the sandbox when it runs out. */
  lifetimeMinutes?: number;
  /** Directory a run works in inside the sandbox (default "/workspace"). */
  workspaceDir?: string;
  /** Override for the ComputeSDK platform API base URL (tests, or a self-hosted router). */
  baseUrl?: string;
  /** Test seam: stand in for the instances manager. */
  client?: ComputeSdkClient;
  /** Test seam: stand in for the global fetch the platform client uses. */
  fetch?: typeof fetch;
  /** Timeout for each allocate readiness probe, in ms (default 30s). */
  preflightTimeoutMs?: number;
  /** Timeout for each runner setup command, in ms (default 30s). */
  setupCommandTimeoutMs?: number;
  /**
   * How long to keep retrying an unresolved sandbox create with the same idempotency key, in ms
   * (default 6 minutes — ComputeSDK's own sandbox create deadline).
   */
  createRetryDeadlineMs?: number;
  /** Base backoff before retrying an unresolved create, in ms (default 2s). */
  createRetryBaseDelayMs?: number;
  /** Maximum backoff between unresolved-create retries, in ms (default 15s). */
  createRetryMaxDelayMs?: number;
  /**
   * Harness runtime-dir parent checked for writability during preflight (default "/run/factory").
   * When it is unwritable, preflight accepts the placement if the "/tmp/.deepfactory" fallback
   * root can be created and written.
   */
  runtimeDirParent?: string;
}

export type ComputeSdkSandboxErrorCode =
  | "computesdk.create-unresolved"
  | "computesdk.shell-missing"
  | "computesdk.workspace-not-empty"
  | "computesdk.workspace-missing"
  | "computesdk.runtime-dir-unwritable"
  | "computesdk.setup-command-failed"
  | "computesdk.preflight-timeout"
  | "computesdk.preflight-failed";

export type ComputeSdkErrorClassification = "temporary" | "fatal";

export interface ComputeSdkSandboxErrorOptions {
  classification?: ComputeSdkErrorClassification;
  sandboxId?: string;
  metadata?: Record<string, unknown>;
  cause?: unknown;
}

/** Typed failure from sandbox allocation/preflight, so callers can retry bad placements. */
export class ComputeSdkSandboxError extends Error {
  override readonly name = "ComputeSdkSandboxError";
  readonly code: ComputeSdkSandboxErrorCode;
  readonly classification: ComputeSdkErrorClassification;
  /** True when a fresh sandbox/placement could succeed. */
  readonly temporary: boolean;
  readonly fatal: boolean;
  readonly sandboxId?: string;
  /** Placement metadata captured before the failure, when getInfo() provided it. */
  readonly metadata?: Record<string, unknown>;

  constructor(
    code: ComputeSdkSandboxErrorCode,
    message: string,
    options: ComputeSdkSandboxErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.classification = options.classification ?? "temporary";
    this.temporary = this.classification === "temporary";
    this.fatal = this.classification === "fatal";
    if (options.sandboxId !== undefined) this.sandboxId = options.sandboxId;
    if (options.metadata !== undefined) this.metadata = options.metadata;
  }
}

const DEFAULT_WORKSPACE_DIR = "/workspace";
const DEFAULT_RUNTIME_DIR_PARENT = "/run/factory";
/** Must match `FALLBACK_HARNESS_RUNTIME_ROOT` in `packages/core/src/harness-runtime-dir.ts`. */
const FALLBACK_RUNTIME_DIR_ROOT = "/tmp/.deepfactory";
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 30_000;
const DEFAULT_SETUP_COMMAND_TIMEOUT_MS = 30_000;
/** Match ComputeSDK's own 6-minute create deadline. */
const DEFAULT_CREATE_RETRY_DEADLINE_MS = 6 * 60 * 1000;
const DEFAULT_CREATE_RETRY_BASE_DELAY_MS = 2_000;
const DEFAULT_CREATE_RETRY_MAX_DELAY_MS = 15_000;
const MAX_CREATE_ATTEMPTS = 30;
/** The router's own limit for a sandbox name. */
const MAX_SANDBOX_NAME = 200;

/** POSIX single-quote a shell argument. */
function shQuote(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Absolute sandbox path for a path that may be relative to the workspace. */
function resolveSandboxPath(workspaceDir: string, filePath: string): string {
  if (filePath.startsWith("/")) return filePath;
  return `${workspaceDir.replace(/\/+$/, "")}/${filePath}`;
}

function posixDirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function isPermissionDenied(message: string): boolean {
  return /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|access denied|read-only file system/i.test(
    message,
  );
}

function isAlreadyExists(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bEEXIST\b|already exists|file exists/i.test(message);
}

/** Wrap EACCES-style staging errors as a classified transient sandbox error. */
function classifyPutError(path: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (isPermissionDenied(message)) {
    return new SandboxStagingError(`ComputeSDK putFiles('${path}') permission denied: ${message}`, {
      path,
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(message);
}

function sandboxName(runId: string): string {
  const name = `deepfactory-${runId}`.replace(/[^a-zA-Z0-9-]/g, "-");
  return name.length > MAX_SANDBOX_NAME ? name.slice(0, MAX_SANDBOX_NAME) : name;
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function looksLikeMissingShell(text: string): boolean {
  return /\/bin\/sh|fork\/exec|no such file or directory|ENOENT/i.test(text);
}

function looksLikeTimeout(text: string): boolean {
  return /timed?\s*out|timeout|exit 124/i.test(text);
}

/**
 * The ComputeSDK router answers a retry with this while its upstream create is still pending:
 * "Sandbox create is unresolved; retry the same idempotency key (requestId: …)".
 */
function isUnresolvedCreateError(error: unknown): boolean {
  return /sandbox create (?:is )?unresolved|retry the same idempotency key/i.test(errorMessage(error));
}

function isRetryableCreateError(error: unknown): boolean {
  if (isUnresolvedCreateError(error)) return true;
  return isRecord(error) && error.retryable === true;
}

function retryAfterMsOf(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const value = error.retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Pull the actual provider/placement fields ComputeSDK's `getInfo()` reports. */
function placementMetadataFromInfo(info: ComputeSdkInstanceInfo | undefined): Record<string, unknown> {
  if (!info) return {};
  const nested = isRecord(info.metadata) ? info.metadata : {};
  const out: Record<string, unknown> = {};
  const pick = (key: string, fallback?: unknown) => {
    const value = nested[key] ?? fallback;
    if (value !== undefined && value !== null && value !== "") out[key] = value;
  };
  pick("provider", info.provider);
  pick("providerSandboxId");
  pick("region");
  pick("uid");
  pick("sandboxUid");
  pick("image");
  pick("requestedImage");
  pick("placement");
  pick("platformStatus", info.status);
  return out;
}

function formatPlacement(metadata: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["provider", "region", "image"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.length > 0) parts.push(`${key}=${value}`);
  }
  const placement = metadata.placement;
  if (isRecord(placement) && typeof placement.source === "string") {
    parts.push(`source=${placement.source}`);
  }
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** Base64 transfer chunks: a multiple of 4 so each chunk decodes on its own. */
const B64_CHUNK = 60_000;
/**
 * How long one streamed command (an agent run, a stage, a setup command) may take when the
 * caller names no timeout. ComputeSDK's platform applies its own default when none is given
 * (minutes, not hours), which killed long agent runs with "seed daemon: command timed out".
 */
const DEFAULT_EXEC_TIMEOUT_MS = 60 * 60 * 1000;

function buildClient(options: ComputeSdkSandboxProviderOptions): ComputeSdkClient {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error(
      "ComputeSDK sandbox provider needs a ComputeSDK API key — save one in Settings → Providers → " +
        "ComputeSDK, set COMPUTESDK_API_KEY, or set sandbox.apiKey in runtime.yaml.",
    );
  }
  const provider = platform({
    apiKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const compute = createCompute({ defaultProvider: provider as never });
  return compute as unknown as ComputeSdkClient;
}

/**
 * SandboxProvider backed by the ComputeSDK sandbox router (https://computesdk.com).
 *
 * Each run gets its own sandbox created through the ComputeSDK platform API; commands run through
 * the router's `runCommand` (streamed where the provider supports it) and files move over the
 * sandbox filesystem API. There is no host Docker daemon involved, so this is the provider to use
 * when runs should execute on managed compute instead of the Control Plane host.
 */
export class ComputeSdkSandboxProvider implements SandboxProvider {
  readonly id = "computesdk";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux"],
    // A ComputeSDK sandbox sits behind the router's provider; a run's own egress policy cannot be
    // enforced there the way the Docker egress proxy enforces it.
    networkPolicyEnforcement: "none",
    supportsLiveExec: true,
    containerIsolation: true,
  };

  private readonly options: ComputeSdkSandboxProviderOptions;
  private readonly workspaceDir: string;
  private readonly runtimeDirParent: string;
  private readonly preflightTimeoutMs: number;
  private readonly setupCommandTimeoutMs: number;
  private readonly createRetryDeadlineMs: number;
  private readonly createRetryBaseDelayMs: number;
  private readonly createRetryMaxDelayMs: number;
  private readonly instances = new Map<string, ComputeSdkInstance>();
  /** Idempotency keys of unresolved creates, kept so a retried allocate adopts the same create. */
  private readonly pendingCreateKeys = new Map<string, string>();
  /** Built on first use so a missing API key only fails when a sandbox is actually needed. */
  private client?: ComputeSdkClient;

  constructor(options: ComputeSdkSandboxProviderOptions) {
    this.options = options;
    this.workspaceDir = options.workspaceDir ?? DEFAULT_WORKSPACE_DIR;
    this.runtimeDirParent = options.runtimeDirParent?.trim() || DEFAULT_RUNTIME_DIR_PARENT;
    this.preflightTimeoutMs = positiveTimeout(options.preflightTimeoutMs, DEFAULT_PREFLIGHT_TIMEOUT_MS);
    this.setupCommandTimeoutMs = positiveTimeout(
      options.setupCommandTimeoutMs,
      DEFAULT_SETUP_COMMAND_TIMEOUT_MS,
    );
    this.createRetryDeadlineMs = positiveTimeout(
      options.createRetryDeadlineMs,
      DEFAULT_CREATE_RETRY_DEADLINE_MS,
    );
    this.createRetryBaseDelayMs = nonNegativeTimeout(
      options.createRetryBaseDelayMs,
      DEFAULT_CREATE_RETRY_BASE_DELAY_MS,
    );
    this.createRetryMaxDelayMs = Math.max(
      this.createRetryBaseDelayMs,
      nonNegativeTimeout(options.createRetryMaxDelayMs, DEFAULT_CREATE_RETRY_MAX_DELAY_MS),
    );
    this.client = options.client;
  }

  private getClient(): ComputeSdkClient {
    this.client ??= buildClient(this.options);
    return this.client;
  }

  async resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget> {
    if (runner.os !== "linux") {
      throw new Error(
        `ComputeSDK sandboxes are Linux only; runner '${runner.name}' requests os='${runner.os}'.`,
      );
    }

    const hint = (runner.extensions?.["x-computesdk"] ?? {}) as {
      template?: string;
      modules?: string[];
      size?: string;
    };
    const template = hint.template ?? this.options.template;
    const modules = hint.modules ?? this.options.modules;

    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef: template ? `computesdk:${template}` : "computesdk:router",
      metadata: {
        ...(template ? { template } : {}),
        ...(modules && modules.length > 0 ? { modules } : {}),
        ...(hint.size ? { size: hint.size } : {}),
        setupCommands: runner.setupCommands,
      },
    };
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const meta = req.target.metadata ?? {};
    const template = typeof meta.template === "string" ? meta.template : undefined;
    const modules = Array.isArray(meta.modules) ? (meta.modules as string[]) : undefined;
    const size = typeof meta.size === "string" ? meta.size : (this.options.size ?? undefined);
    const setupCommands = Array.isArray(meta.setupCommands)
      ? (meta.setupCommands as string[]).filter((cmd) => typeof cmd === "string")
      : [];

    // The ComputeSDK platform router only accepts its own create keys (size, template, modules,
    // envs, name, timeout, …) — anything else is refused before a sandbox is made.
    const createOptions: Record<string, unknown> = {
      name: sandboxName(req.runId),
    };
    if (Object.keys(req.env).length > 0) createOptions.envs = req.env;
    if (template) createOptions.template = template;
    if (modules && modules.length > 0) createOptions.modules = modules;
    if (size) createOptions.size = size;
    if (this.options.providerOrder && this.options.providerOrder.length > 0) {
      createOptions.providerOrder = this.options.providerOrder;
    }
    if (this.options.lifetimeMinutes && this.options.lifetimeMinutes > 0) {
      createOptions.timeout = Math.round(this.options.lifetimeMinutes * 60_000);
    }

    const instance = await this.createInstance(req.runId, createOptions);
    this.instances.set(instance.instanceId, instance);

    const warnings: SandboxWarning[] = [];
    let placementMetadata: Record<string, unknown> = {};
    let preflightReport: Record<string, unknown> = {};
    try {
      placementMetadata = await this.capturePlacementMetadata(instance);
      preflightReport = await this.preflight(instance, placementMetadata);
      for (const command of setupCommands) {
        const result = await instance.runCommand(command, {
          cwd: this.workspaceDir,
          timeout: this.setupCommandTimeoutMs,
        });
        if (result.timedOut || result.exitCode === 124) {
          warnings.push({
            code: "computesdk.setup-command-failed",
            message: `Setup command '${command}' timed out after ${this.setupCommandTimeoutMs}ms: ${result.stderr.trim().slice(0, 200)}`,
          });
        } else if (result.exitCode !== 0) {
          warnings.push({
            code: "computesdk.setup-command-failed",
            message: `Setup command '${command}' exited ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`,
          });
        }
      }
    } catch (error) {
      // Never leave an unusable placement around after a failed setup/preflight.
      await this.release({
        sandboxId: instance.instanceId,
        providerId: this.id,
        runId: req.runId,
        workspaceDir: this.workspaceDir,
      }).catch(() => {});
      throw error;
    }

    return {
      sandboxId: instance.instanceId,
      providerId: this.id,
      ...(req.blueprintRunId ? { blueprintRunId: req.blueprintRunId } : {}),
      runId: req.runId,
      workspaceDir: this.workspaceDir,
      ...(warnings.length > 0 ? { warnings } : {}),
      metadata: {
        targetRef: req.target.targetRef,
        ...(template ? { template } : {}),
        ...placementMetadata,
        ...(preflightReport.sandboxUid !== undefined
          ? { sandboxUid: preflightReport.sandboxUid }
          : placementMetadata.sandboxUid !== undefined
            ? { sandboxUid: placementMetadata.sandboxUid }
            : placementMetadata.uid !== undefined
              ? { sandboxUid: placementMetadata.uid }
              : {}),
        preflight: preflightReport,
      },
    };
  }

  private async capturePlacementMetadata(instance: ComputeSdkInstance): Promise<Record<string, unknown>> {
    if (typeof instance.getInfo !== "function") return {};
    try {
      return placementMetadataFromInfo(await instance.getInfo());
    } catch {
      // Metadata is diagnostic only; a getInfo failure must not fail allocation.
      return {};
    }
  }

  private async preflight(
    instance: ComputeSdkInstance,
    placement: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const timeout = this.preflightTimeoutMs;
    const report: Record<string, unknown> = { runtimeDirParent: this.runtimeDirParent };
    const failure = (
      code: ComputeSdkSandboxErrorCode,
      detail: string,
      options: { cause?: unknown; classification?: ComputeSdkErrorClassification } = {},
    ) =>
      new ComputeSdkSandboxError(
        code,
        `ComputeSDK sandbox '${instance.instanceId}' failed preflight: ${detail}${formatPlacement(placement)}`,
        {
          sandboxId: instance.instanceId,
          metadata: { ...placement, preflight: { ...report } },
          ...(options.cause !== undefined ? { cause: options.cause } : {}),
          ...(options.classification ? { classification: options.classification } : {}),
        },
      );

    const probe = async (command: string, failureCode: ComputeSdkSandboxErrorCode, label: string) => {
      let result: { stdout: string; stderr: string; exitCode: number; timedOut?: boolean };
      try {
        result = await instance.runCommand(command, { timeout });
      } catch (error) {
        report.failed = label;
        const message = errorMessage(error);
        if (looksLikeTimeout(message)) {
          throw failure("computesdk.preflight-timeout", `${label} timed out after ${timeout}ms: ${message}`, {
            cause: error,
          });
        }
        throw failure(failureCode, `${label} failed: ${message}`, { cause: error });
      }
      if (result.timedOut || result.exitCode === 124) {
        report.failed = label;
        throw failure("computesdk.preflight-timeout", `${label} timed out after ${timeout}ms`, {});
      }
      return result;
    };

    // 1. Create the workspace and check the result; a missing shell often fails here first.
    const mkdirCommand = `mkdir -p ${shQuote(this.workspaceDir)}`;
    const mkdir = await probe(mkdirCommand, "computesdk.setup-command-failed", "workspace creation");
    if (mkdir.exitCode !== 0) {
      report.mkdir = "failed";
      report.failed = "workspace creation";
      const output = `${mkdir.stderr}\n${mkdir.stdout}`.trim();
      const code = looksLikeMissingShell(output)
        ? "computesdk.shell-missing"
        : "computesdk.setup-command-failed";
      throw failure(code, `'${mkdirCommand}' exited ${mkdir.exitCode}: ${output.slice(0, 200)}`, {});
    }
    report.mkdir = "ok";

    // 2. /bin/sh can run a trivial command (some placements report running before the shell works).
    const shell = await probe("/bin/sh -c true", "computesdk.shell-missing", "/bin/sh readiness probe");
    if (shell.exitCode !== 0) {
      report.shell = "failed";
      report.failed = "/bin/sh readiness probe";
      throw failure(
        "computesdk.shell-missing",
        `/bin/sh could not run 'true' (exit ${shell.exitCode}): ${(shell.stderr || shell.stdout).trim().slice(0, 200)}`,
        {},
      );
    }
    report.shell = "ok";

    // 3. The workspace exists and is empty before the clone/agent writes into it. The same probe
    // also records the effective uid for failure diagnostics.
    const workspace = shQuote(this.workspaceDir);
    const workspaceProbe = [
      `printf 'computesdk.uid=%s\\n' "$(id -u 2>/dev/null || echo unknown)"`,
      `if [ ! -d ${workspace} ]; then printf 'computesdk.workspace-missing\\n'; exit 21; fi`,
      `if [ -n "$(ls -A ${workspace} 2>/dev/null)" ]; then printf 'computesdk.workspace-not-empty\\n'; exit 22; fi`,
    ].join("; ");
    const workspaceResult = await probe(
      workspaceProbe,
      "computesdk.workspace-not-empty",
      "workspace readiness probe",
    );
    const workspaceOutput = `${workspaceResult.stdout}\n${workspaceResult.stderr}`.trim();
    const uidMatch = workspaceOutput.match(/computesdk\.uid=(\S+)/);
    if (uidMatch) {
      const raw = uidMatch[1]!;
      report.sandboxUid = /^\d+$/.test(raw) ? Number(raw) : raw;
    }
    if (
      workspaceResult.exitCode !== 0 ||
      /computesdk\.workspace-(?:not-empty|missing)/.test(workspaceOutput)
    ) {
      report.workspace = "failed";
      report.failed = "workspace readiness probe";
      const missing =
        workspaceResult.exitCode === 21 || /computesdk\.workspace-missing/.test(workspaceOutput);
      throw failure(
        missing ? "computesdk.workspace-missing" : "computesdk.workspace-not-empty",
        missing
          ? `workspace '${this.workspaceDir}' does not exist after mkdir`
          : `workspace '${this.workspaceDir}' is not empty: ${workspaceOutput.slice(0, 200)}`,
        {},
      );
    }
    report.workspace = "empty";

    // 4. The harness runtime-dir parent (or, when it is unwritable, the fallback root the engine
    // stages into for non-root placements) can be created and is writable on this placement.
    const runtimeDirProbe = async (dir: string, failureCode: ComputeSdkSandboxErrorCode, label: string) => {
      const quoted = shQuote(dir);
      const command = `mkdir -p ${quoted} 2>/dev/null && [ -w ${quoted} ]`;
      try {
        const result = await probe(command, failureCode, label);
        return {
          writable:
            result.exitCode === 0 &&
            !/computesdk\.runtime-dir-unwritable/.test(`${result.stdout}\n${result.stderr}`),
          detail: (result.stderr || result.stdout).trim().slice(0, 200),
        };
      } catch (error) {
        if (error instanceof ComputeSdkSandboxError && error.code === failureCode) {
          return { writable: false, detail: error.message.slice(0, 200) };
        }
        throw error;
      }
    };
    const runtimeResult = await runtimeDirProbe(
      this.runtimeDirParent,
      "computesdk.runtime-dir-unwritable",
      "runtime-dir readiness probe",
    );
    if (!runtimeResult.writable) {
      const fallbackResult = await runtimeDirProbe(
        FALLBACK_RUNTIME_DIR_ROOT,
        "computesdk.runtime-dir-unwritable",
        "fallback runtime-dir readiness probe",
      );
      if (!fallbackResult.writable) {
        report.runtimeDir = "unwritable";
        report.runtimeDirFallback = "unwritable";
        report.failed = "runtime-dir readiness probe";
        throw failure(
          "computesdk.runtime-dir-unwritable",
          `harness runtime-dir parent '${this.runtimeDirParent}' and fallback root '${FALLBACK_RUNTIME_DIR_ROOT}' are not writable: ${runtimeResult.detail || fallbackResult.detail}`,
          {},
        );
      }
      report.runtimeDir = "fallback";
      report.runtimeDirFallback = "writable";
    } else {
      report.runtimeDir = "writable";
    }
    return report;
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>): Promise<void> {
    const entries = Object.entries(files);
    if (entries.length === 0) return;
    const instance = await this.instance(handle.sandboxId);

    for (const [path, raw] of entries) {
      const target = resolveSandboxPath(handle.workspaceDir, path);
      if (typeof raw === "string") {
        // The files API does not create parent folders for us; `/run` is not writable by non-root
        // sandbox users, so this fails with EACCES there (and the engine falls back to /tmp).
        try {
          await instance.filesystem.mkdir(posixDirname(target));
        } catch (error) {
          if (!isAlreadyExists(error)) throw classifyPutError(path, error);
        }
        try {
          await instance.filesystem.writeFile(target, raw);
        } catch (error) {
          throw classifyPutError(path, error);
        }
        continue;
      }
      // Binary payloads travel as base64 through the shell: the filesystem API only takes text.
      const encoded = Buffer.from(raw).toString("base64");
      try {
        const mkdir = await instance.runCommand(`mkdir -p ${shQuote(posixDirname(target))}`);
        if (mkdir.exitCode !== 0) {
          throw new Error(
            `ComputeSDK putFiles('${path}') failed to create parent directory (exit ${mkdir.exitCode}): ${mkdir.stderr.trim().slice(0, 200)}`,
          );
        }
        for (let offset = 0; offset < encoded.length || offset === 0; offset += B64_CHUNK) {
          const chunk = encoded.slice(offset, offset + B64_CHUNK);
          const append = offset === 0 ? ">" : ">>";
          const res = await instance.runCommand(
            `printf %s ${shQuote(chunk)} | base64 -d ${append} ${shQuote(target)}`,
          );
          if (res.exitCode !== 0) {
            throw new Error(
              `ComputeSDK putFiles('${path}') failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 200)}`,
            );
          }
        }
      } catch (error) {
        throw classifyPutError(path, error);
      }
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    const instance = await this.instance(handle.sandboxId);
    const out: Record<string, Uint8Array> = {};

    for (const path of paths) {
      const target = resolveSandboxPath(handle.workspaceDir, path);
      // Each entry is "<absolute path>\t<base64>\n". Files inside a folder keep the requested
      // path as their key prefix, like the Docker provider's archive read.
      const script = [
        `t=${shQuote(target)}`,
        `if [ -d "$t" ]; then`,
        `  find "$t" -type f | while IFS= read -r f; do printf '%s\\t' "$f"; base64 -w0 "$f" 2>/dev/null; printf '\\n'; done`,
        `elif [ -f "$t" ]; then`,
        `  printf '%s\\t' "$t"; base64 -w0 "$t"; printf '\\n'`,
        `fi`,
      ].join("\n");
      // Plain runCommand output is cut to its tail past the provider's cap, which drops the
      // "<path>\t" prefix the parser needs (a large patch looked like "the sandbox didn't
      // return the patch"). Streaming callbacks deliver every chunk, so read through them.
      let streamed = "";
      const res = await instance.runCommand(script, {
        onStdout: (data) => {
          if (data) streamed += data;
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(
          `ComputeSDK getFiles('${path}') failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 200)}`,
        );
      }
      if (!streamed && res.truncated) {
        throw new Error(
          `ComputeSDK getFiles('${path}') was truncated by the provider (${res.stdout.length} chars returned).`,
        );
      }
      const stdout = streamed || res.stdout;
      for (const line of stdout.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const file = line.slice(0, tab);
        const b64 = line.slice(tab + 1).trim();
        // An existing file with no bytes prints an empty base64 field; keep it, so callers can tell
        // "the file is empty" (e.g. a workspace snapshot patch with no changes) from "no such file".
        const key =
          file === target
            ? path
            : `${path.replace(/\/+$/, "")}/${file.slice(target.replace(/\/+$/, "").length + 1)}`;
        out[key] = b64 ? new Uint8Array(Buffer.from(b64, "base64")) : new Uint8Array(0);
      }
    }
    return out;
  }

  async *execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    const instance = await this.instance(handle.sandboxId);
    if (req.signal?.aborted) {
      yield { stream: "stderr", data: "ComputeSDK execution cancelled before start.\n" };
      yield { stream: "exit", code: 130 };
      return;
    }

    const command = req.cmd.map(shQuote).join(" ");
    const queue: ExecStreamChunk[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    let streamed = false;
    const push = (chunk: ExecStreamChunk) => {
      queue.push(chunk);
      wake?.();
      wake = undefined;
    };

    const timeoutMs = req.timeoutSec ? req.timeoutSec * 1000 : DEFAULT_EXEC_TIMEOUT_MS;
    void instance
      .runCommand(command, {
        cwd: req.cwd ?? this.workspaceDir,
        ...(req.env ? { env: req.env } : {}),
        timeout: timeoutMs,
        onStdout: (data) => {
          if (!data) return;
          streamed = true;
          push({ stream: "stdout", data });
        },
        onStderr: (data) => {
          if (!data) return;
          streamed = true;
          push({ stream: "stderr", data });
        },
      })
      .then((result) => {
        // Providers without streaming callbacks hand back the whole output at the end.
        if (!streamed) {
          if (result.stdout) push({ stream: "stdout", data: result.stdout });
          if (result.stderr) push({ stream: "stderr", data: result.stderr });
        }
        push({ stream: "exit", code: result.exitCode });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        push({ stream: "stderr", data: `ComputeSDK execution error: ${message}\n` });
        push({ stream: "exit", code: 1 });
      })
      .finally(() => {
        finished = true;
        wake?.();
        wake = undefined;
      });

    while (true) {
      while (queue.length > 0) {
        const chunk = queue.shift();
        if (chunk) yield chunk;
      }
      if (finished) break;
      if (req.signal?.aborted) {
        yield { stream: "stderr", data: "ComputeSDK execution cancelled.\n" };
        yield { stream: "exit", code: 130 };
        return;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }

  /**
   * Create the sandbox with a per-allocation idempotency key. While the router's upstream create
   * is pending it answers retries with "Sandbox create is unresolved; retry the same idempotency
   * key"; retry with that same key until it resolves or the create deadline passes. The key stays
   * pending so a later allocate() for the same run adopts the in-flight create instead of starting
   * a second sandbox.
   */
  private async createInstance(
    runId: string,
    createOptions: Record<string, unknown>,
  ): Promise<ComputeSdkInstance> {
    const idempotencyKey = this.pendingCreateKeys.get(runId) ?? `deepfactory:${runId}:${randomUUID()}`;
    this.pendingCreateKeys.set(runId, idempotencyKey);
    const requestOptions = { ...createOptions, idempotencyKey };
    const deadline = Date.now() + this.createRetryDeadlineMs;

    for (let attempt = 1; ; attempt += 1) {
      try {
        const instance = await this.getClient().instances.create(requestOptions);
        // Resolved: a later allocate (e.g. after a failed preflight) must get a fresh sandbox.
        this.pendingCreateKeys.delete(runId);
        return instance;
      } catch (error) {
        if (!isRetryableCreateError(error)) {
          this.pendingCreateKeys.delete(runId);
          throw error;
        }
        const unresolved = isUnresolvedCreateError(error);
        const now = Date.now();
        const backoff = Math.min(
          this.createRetryMaxDelayMs,
          this.createRetryBaseDelayMs * 2 ** Math.max(0, attempt - 1),
        );
        const delay = Math.max(backoff, retryAfterMsOf(error) ?? 0);
        if (attempt >= MAX_CREATE_ATTEMPTS || now >= deadline || now + delay >= deadline) {
          if (unresolved) {
            throw new ComputeSdkSandboxError(
              "computesdk.create-unresolved",
              `ComputeSDK sandbox create for run '${runId}' is still unresolved after ${attempt} attempt(s) (idempotencyKey: ${idempotencyKey}): ${errorMessage(error)}`,
              {
                classification: "temporary",
                metadata: { runId, idempotencyKey, attempts: attempt },
                cause: error,
              },
            );
          }
          throw error;
        }
        if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async release(handle: SandboxHandle): Promise<void> {
    this.pendingCreateKeys.delete(handle.runId);
    const cached = this.instances.get(handle.sandboxId);
    this.instances.delete(handle.sandboxId);
    try {
      if (cached) {
        await cached.destroy();
      } else {
        await this.getClient().instances.destroy(handle.sandboxId);
      }
    } catch (error) {
      // A sandbox the router already expired or destroyed is not an error.
      const message = error instanceof Error ? error.message : String(error);
      if (!/not found|already (destroyed|terminated)|404/i.test(message)) throw error;
    }
  }

  private async instance(sandboxId: string): Promise<ComputeSdkInstance> {
    const cached = this.instances.get(sandboxId);
    if (cached) return cached;
    const found = await this.getClient().instances.getById(sandboxId);
    if (!found) throw new Error(`Unknown ComputeSDK sandbox '${sandboxId}'.`);
    this.instances.set(sandboxId, found);
    return found;
  }
}
