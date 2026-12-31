import { randomUUID } from "node:crypto";
import type {
  ExecStreamChunk,
  ResolvedRuntimeTarget,
  SandboxAllocateRequest,
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  ManagedIdentityTokenProvider,
  type AzureTokenProvider,
  type FetchLike,
} from "./managed-identity.ts";

export interface AcaSandboxProviderOptions {
  /** Base pool management endpoint, e.g. https://<region>.dynamicsessions.io/subscriptions/.../sessionPools/<pool> */
  poolManagementEndpoint: string;
  /** Optional map of runner `x-azure-aca.sessionPool` names -> pool management endpoints. */
  poolEndpointsByName?: Record<string, string>;
  /** Optional ACR login server for `deepfactory runners build --push`, e.g. acme.azurecr.io */
  acrRegistry?: string;
  tokenProvider?: AzureTokenProvider;
  fetchImpl?: FetchLike;
  apiVersion?: string;
}

interface AcaSessionMeta {
  endpoint: string;
  identifier: string;
  env: Record<string, string>;
  workspaceDir: string;
}

const ACA_RESOURCE = "https://dynamicsessions.io";

/**
 * Azure Container Apps Dynamic Sessions SandboxProvider (Hyper-V microVM isolation).
 * Reads optional `x-azure-aca` extension hints from `runners/<name>.yaml` without coupling
 * the Open Factory Spec repository to Azure.
 */
export class AcaDynamicSessionsSandboxProvider implements SandboxProvider {
  readonly id = "azure-aca-sessions";
  readonly capabilities: SandboxCapabilities = {
    supportedOs: ["linux"],
    // The session pool decides what its sessions reach. A run's own policy never gets to Azure.
    networkPolicyEnforcement: "none",
    supportsLiveExec: true,
    maxSessionDurationSec: 3600,
  };

  private readonly tokenProvider: AzureTokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly apiVersion: string;
  private readonly sessions = new Map<string, AcaSessionMeta>();

  constructor(private readonly options: AcaSandboxProviderOptions) {
    this.tokenProvider = options.tokenProvider ?? new ManagedIdentityTokenProvider();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.apiVersion = options.apiVersion ?? "2024-02-02-preview";
  }

  async resolveRunner(runner: ResolvedRunner): Promise<ResolvedRuntimeTarget> {
    if (runner.os !== "linux") {
      throw new Error(
        `Azure ACA Dynamic Sessions only supports Linux runners; runner '${runner.name}' requests os='${runner.os}'.`,
      );
    }

    const acaExt = runner.extensions?.["x-azure-aca"] as
      | { sessionPool?: string; poolName?: string; acrImage?: string }
      | undefined;

    const poolName = acaExt?.sessionPool ?? acaExt?.poolName;
    const poolEndpoint =
      (poolName && this.options.poolEndpointsByName?.[poolName]) ??
      this.options.poolManagementEndpoint;

    const targetRef =
      acaExt?.acrImage ??
      (this.options.acrRegistry
        ? `${this.options.acrRegistry}/deepfactory-runner:${runner.runnerHash}`
        : `${poolEndpoint}#${runner.runnerHash}`);

    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef,
      metadata: {
        poolEndpoint,
        ...(poolName ? { sessionPool: poolName } : {}),
      },
    };
  }

  async allocate(req: SandboxAllocateRequest): Promise<SandboxHandle> {
    const identifier = `sf-${req.blueprintRunId ?? "agent"}-${req.runId}-${randomUUID().slice(0, 6)}`.replace(
      /[^a-zA-Z0-9-]/g,
      "-",
    );
    const workspaceDir = "/mnt/data";
    const poolEndpoint =
      typeof req.target.metadata?.poolEndpoint === "string"
        ? req.target.metadata.poolEndpoint
        : this.options.poolManagementEndpoint;
    const endpoint = poolEndpoint.replace(/\/+$/, "");

    this.sessions.set(identifier, {
      endpoint,
      identifier,
      env: { ...req.env },
      workspaceDir,
    });

    return {
      sandboxId: identifier,
      providerId: this.id,
      blueprintRunId: req.blueprintRunId,
      runId: req.runId,
      workspaceDir,
      metadata: { targetRef: req.target.targetRef },
    };
  }

  async putFiles(
    handle: SandboxHandle,
    files: Record<string, Uint8Array | string>,
  ): Promise<void> {
    const meta = this.requireSession(handle.sandboxId);
    const token = await this.tokenProvider.getToken(ACA_RESOURCE);

    for (const [path, raw] of Object.entries(files)) {
      const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
      const cleanPath = path.replace(/^\/+/, "");
      const url = `${meta.endpoint}/files/upload?api-version=${encodeURIComponent(
        this.apiVersion,
      )}&identifier=${encodeURIComponent(meta.identifier)}`;

      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)]), cleanPath);

      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`ACA putFiles('${path}') failed (${res.status}): ${text}`);
      }
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]): Promise<Record<string, Uint8Array>> {
    const meta = this.requireSession(handle.sandboxId);
    const token = await this.tokenProvider.getToken(ACA_RESOURCE);
    const out: Record<string, Uint8Array> = {};

    for (const path of paths) {
      const cleanPath = path.replace(/^\/+/, "");
      const url = `${meta.endpoint}/files/content/${encodeURIComponent(
        cleanPath,
      )}?api-version=${encodeURIComponent(this.apiVersion)}&identifier=${encodeURIComponent(
        meta.identifier,
      )}`;
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 404) continue;
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`ACA getFiles('${path}') failed (${res.status}): ${text}`);
      }
      out[path] = new Uint8Array(await res.arrayBuffer());
    }
    return out;
  }

  async *execStream(handle: SandboxHandle, req: SandboxExecRequest): AsyncIterable<ExecStreamChunk> {
    const meta = this.requireSession(handle.sandboxId);
    if (req.signal?.aborted) {
      yield { stream: "stderr", data: "ACA execution cancelled before start.\n" };
      yield { stream: "exit", code: 130 };
      return;
    }

    const token = await this.tokenProvider.getToken(ACA_RESOURCE);
    const url = `${meta.endpoint}/code/execute?api-version=${encodeURIComponent(
      this.apiVersion,
    )}&identifier=${encodeURIComponent(meta.identifier)}`;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        signal: req.signal,
        body: JSON.stringify({
          properties: {
            codeInputType: "inline",
            executionType: "synchronous",
            cmd: req.cmd,
            cwd: req.cwd ?? meta.workspaceDir,
            env: { ...meta.env, ...(req.env ?? {}) },
            ...(req.timeoutSec ? { timeoutInSeconds: req.timeoutSec } : {}),
          },
        }),
      });
    } catch (err) {
      if (req.signal?.aborted) {
        yield { stream: "stderr", data: "ACA execution cancelled.\n" };
        yield { stream: "exit", code: 130 };
        return;
      }
      throw err;
    }

    if (!res.ok) {
      const errText = await res.text();
      yield { stream: "stderr", data: `ACA execution error (${res.status}): ${errText}` };
      yield { stream: "exit", code: 1 };
      return;
    }

    const payload = (await res.json()) as {
      properties?: {
        stdout?: string;
        stderr?: string;
        exitCode?: number;
        status?: string;
      };
    };

    const props = payload.properties ?? {};
    if (props.stdout) yield { stream: "stdout", data: props.stdout };
    if (props.stderr) yield { stream: "stderr", data: props.stderr };
    const exitCode =
      typeof props.exitCode === "number"
        ? props.exitCode
        : props.status?.toLowerCase() === "failed"
          ? 1
          : 0;
    yield { stream: "exit", code: exitCode };
  }

  async release(handle: SandboxHandle): Promise<void> {
    this.sessions.delete(handle.sandboxId);
  }

  private requireSession(id: string): AcaSessionMeta {
    const meta = this.sessions.get(id);
    if (!meta) throw new Error(`Unknown ACA session handle '${id}'`);
    return meta;
  }
}
