import type { ArtifactRef, ArtifactStore } from "@deepagentsdk/factory-protocol";
import {
  ManagedIdentityTokenProvider,
  type AzureTokenProvider,
  type FetchLike,
} from "./managed-identity.ts";

export interface AzureBlobArtifactStoreOptions {
  /** Storage account blob endpoint, e.g. https://acmefactorysa.blob.core.windows.net */
  accountUrl: string;
  /** Container name, e.g. factory-artifacts */
  containerName: string;
  tokenProvider?: AzureTokenProvider;
  fetchImpl?: FetchLike;
  apiVersion?: string;
}

const STORAGE_RESOURCE = "https://storage.azure.com/";

function sanitizeBlobKey(key: string): string {
  const normalized = key.replace(/^\/+/, "");
  if (!normalized || normalized.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid Azure Blob artifact key: '${key}'`);
  }
  return normalized;
}

/**
 * Azure Blob Storage ArtifactStore authenticated via Entra ID Managed Identity.
 * Stores gate checkpoints, repo bundles, and dependency caches.
 */
export class AzureBlobArtifactStore implements ArtifactStore {
  readonly id = "azure-blob";
  private readonly baseContainerUrl: string;
  private readonly tokenProvider: AzureTokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly apiVersion: string;

  constructor(options: AzureBlobArtifactStoreOptions) {
    this.baseContainerUrl = `${options.accountUrl.replace(/\/+$/, "")}/${encodeURIComponent(
      options.containerName,
    )}`;
    this.tokenProvider = options.tokenProvider ?? new ManagedIdentityTokenProvider();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.apiVersion = options.apiVersion ?? "2023-11-03";
  }

  private blobUrl(key: string): string {
    const clean = sanitizeBlobKey(key);
    const encodedPath = clean.split("/").map(encodeURIComponent).join("/");
    return `${this.baseContainerUrl}/${encodedPath}`;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const token = await this.tokenProvider.getToken(STORAGE_RESOURCE);
    return {
      Authorization: `Bearer ${token}`,
      "x-ms-version": this.apiVersion,
      "x-ms-date": new Date().toUTCString(),
    };
  }

  async put(
    key: string,
    data: Uint8Array,
    metadata?: Record<string, string>,
  ): Promise<ArtifactRef> {
    const contentType = metadata?.contentType ?? "application/octet-stream";
    const headers: Record<string, string> = {
      ...(await this.authHeaders()),
      "x-ms-blob-type": "BlockBlob",
      "content-type": contentType,
    };
    const res = await this.fetchImpl(this.blobUrl(key), {
      method: "PUT",
      headers,
      body: new Uint8Array(data),
    });
    if (!res.ok) {
      throw new Error(`Azure Blob put('${key}') failed (${res.status}): ${await res.text()}`);
    }
    const etag = res.headers.get("etag") ?? undefined;
    return {
      key: sanitizeBlobKey(key),
      sizeBytes: data.byteLength,
      contentType,
      ...(etag ? { etag } : {}),
    };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.fetchImpl(this.blobUrl(key), {
      method: "GET",
      headers: await this.authHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Azure Blob get('${key}') failed (${res.status}): ${await res.text()}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.fetchImpl(this.blobUrl(key), {
      method: "HEAD",
      headers: await this.authHeaders(),
    });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`Azure Blob exists('${key}') failed (${res.status})`);
    }
    return true;
  }

  async delete(key: string): Promise<void> {
    const res = await this.fetchImpl(this.blobUrl(key), {
      method: "DELETE",
      headers: await this.authHeaders(),
    });
    if (res.status === 404) return;
    if (!res.ok) {
      throw new Error(`Azure Blob delete('${key}') failed (${res.status}): ${await res.text()}`);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const cleanPrefix = prefix.replace(/^\/+/, "");
    const url = `${this.baseContainerUrl}?restype=container&comp=list&prefix=${encodeURIComponent(
      cleanPrefix,
    )}`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: await this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Azure Blob list('${prefix}') failed (${res.status}): ${await res.text()}`);
    }
    const xml = await res.text();
    const names: string[] = [];
    const regex = /<Name>([^<]+)<\/Name>/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(xml)) !== null) {
      names.push(match[1]!);
    }
    return names.sort();
  }
}
