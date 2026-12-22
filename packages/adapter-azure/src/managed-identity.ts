export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface AzureTokenProvider {
  getToken(resource: string): Promise<string>;
}

export interface ManagedIdentityOptions {
  /** Optional user-assigned managed identity client ID. */
  clientId?: string;
  /** Optional static token override for local testing or pre-minted credentials. */
  staticToken?: string;
  /** Override env variables (defaults to process.env). */
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
}

/**
 * Obtains Entra ID access tokens via Azure Container Apps Managed Identity
 * (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`) or Azure IMDS fallback, with expiry caching.
 */
export class ManagedIdentityTokenProvider implements AzureTokenProvider {
  private readonly cache = new Map<string, { token: string; expiresAtMs: number }>();
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: ManagedIdentityOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async getToken(resource: string): Promise<string> {
    if (this.options.staticToken) return this.options.staticToken;

    const cached = this.cache.get(resource);
    if (cached && cached.expiresAtMs - 60_000 > Date.now()) {
      return cached.token;
    }

    const identityEndpoint = this.env.IDENTITY_ENDPOINT;
    const identityHeader = this.env.IDENTITY_HEADER;

    let url: string;
    const headers: Record<string, string> = {};

    if (identityEndpoint && identityHeader) {
      // Azure Container Apps / App Service Managed Identity endpoint
      const params = new URLSearchParams({
        resource,
        "api-version": "2019-08-01",
        ...(this.options.clientId ? { client_id: this.options.clientId } : {}),
      });
      url = `${identityEndpoint}?${params.toString()}`;
      headers["X-IDENTITY-HEADER"] = identityHeader;
    } else {
      // Azure VM / AKS IMDS endpoint fallback
      const params = new URLSearchParams({
        resource,
        "api-version": "2018-02-01",
        ...(this.options.clientId ? { client_id: this.options.clientId } : {}),
      });
      url = `http://169.254.169.254/metadata/identity/oauth2/token?${params.toString()}`;
      headers["Metadata"] = "true";
    }

    const res = await this.fetchImpl(url, { method: "GET", headers });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Azure Managed Identity token request failed (${res.status}): ${body}`);
    }

    const json = (await res.json()) as { access_token: string; expires_on?: string | number };
    const expiresOnSec = Number(json.expires_on ?? Math.floor(Date.now() / 1000) + 3600);
    this.cache.set(resource, { token: json.access_token, expiresAtMs: expiresOnSec * 1000 });
    return json.access_token;
  }
}
