import type { SecretProvider, SecretScope } from "@deepagentsdk/factory-protocol";
import {
  ManagedIdentityTokenProvider,
  type AzureTokenProvider,
  type FetchLike,
} from "./managed-identity.ts";

export interface AzureKeyVaultOptions {
  /** Key Vault URI, e.g. https://acme-factory-kv.vault.azure.net */
  vaultUrl: string;
  tokenProvider?: AzureTokenProvider;
  fetchImpl?: FetchLike;
  apiVersion?: string;
  /** Optional custom name mapper. Defaults to converting UPPER_SNAKE_CASE to lower-kebab-case. */
  mapSecretName?: (specName: string) => string;
}

const KEY_VAULT_RESOURCE = "https://vault.azure.net";

export function defaultKeyVaultSecretName(specName: string): string {
  return specName.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * Azure Key Vault SecretProvider authenticated via Managed Identity.
 */
export class AzureKeyVaultSecretProvider implements SecretProvider {
  readonly id = "azure-key-vault";
  private readonly vaultUrl: string;
  private readonly tokenProvider: AzureTokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly apiVersion: string;
  private readonly mapName: (specName: string) => string;

  constructor(options: AzureKeyVaultOptions) {
    this.vaultUrl = options.vaultUrl.replace(/\/+$/, "");
    this.tokenProvider = options.tokenProvider ?? new ManagedIdentityTokenProvider();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.apiVersion = options.apiVersion ?? "7.4";
    this.mapName = options.mapSecretName ?? defaultKeyVaultSecretName;
  }

  async resolve(
    secretNames: string[],
    ctx: SecretScope,
  ): Promise<Record<string, string>> {
    if (secretNames.length === 0) return {};

    const token = await this.tokenProvider.getToken(KEY_VAULT_RESOURCE);
    const resolved: Record<string, string> = {};
    const missing: string[] = [];

    for (const name of secretNames) {
      const kvName = this.mapName(name);
      const url = `${this.vaultUrl}/secrets/${encodeURIComponent(kvName)}?api-version=${encodeURIComponent(
        this.apiVersion,
      )}`;
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 404) {
        missing.push(name);
        continue;
      }
      if (!res.ok) {
        const body = await res.text();
        throw new Error(
          `Azure Key Vault failed resolving secret '${name}' (${kvName}) for factory '${ctx.factoryName}' (${res.status}): ${body}`,
        );
      }
      const data = (await res.json()) as { value?: string };
      if (typeof data.value !== "string") {
        missing.push(name);
        continue;
      }
      resolved[name] = data.value;
    }

    if (missing.length > 0) {
      throw new Error(
        `Missing required secrets in Azure Key Vault (${this.vaultUrl}) for factory '${ctx.factoryName}': ${missing.join(", ")}`,
      );
    }

    return resolved;
  }
}
