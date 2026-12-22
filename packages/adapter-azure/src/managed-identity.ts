export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface AzureTokenProvider {
  getToken(resource: string): Promise<string>;
}

export interface ManagedIdentityOptions {
  /** Optional Entra ID tenant ID for Service Principal auth (used outside Azure, e.g. Dokploy/VPS). */
  tenantId?: string;
  /** Optional user-assigned managed identity or Service Principal client ID. */
  clientId?: string;
  /** Optional Service Principal client secret (falls back to AZURE_CLIENT_SECRET env var). */
  clientSecret?: string;
  /** Optional static token override for local testing or pre-minted credentials. */
  staticToken?: string;
  /** Override env variables (defaults to process.env). */
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
}

/**
 * Obtains Entra ID access tokens across both Azure-hosted and self-hosted (Dokploy / Docker Compose)
 * control planes with expiry caching:
 * 1. Service Principal OAuth2 client_credentials (`AZURE_TENANT_ID` + `AZURE_CLIENT_ID` + `AZURE_CLIENT_SECRET`)
 * 2. Azure Container Apps / App Service Managed Identity (`IDENTITY_ENDPOINT` + `IDENTITY_HEADER`)
 * 3. Azure VM / AKS IMDS fallback (`169.254.169.254`)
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

    const tenantId = this.options.tenantId ?? this.env.AZURE_TENANT_ID;
    const clientId = this.options.clientId ?? this.env.AZURE_CLIENT_ID;
    const clientSecret = this.options.clientSecret ?? this.env.AZURE_CLIENT_SECRET;

    if (tenantId && clientId && clientSecret) {
      const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
      const scope = `${resource.replace(/\/+$/, "")}/.default`;
      const form = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope,
      });

      const res = await this.fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Azure Service Principal token request failed (${res.status}): ${body}`);
      }

      const json = (await res.json()) as { access_token: string; expires_in?: number | string };
      const expiresInSec = Number(json.expires_in ?? 3600);
      const expiresAtMs = Date.now() + expiresInSec * 1000;
      this.cache.set(resource, { token: json.access_token, expiresAtMs });
      return json.access_token;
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
        ...(clientId ? { client_id: clientId } : {}),
      });
      url = `${identityEndpoint}?${params.toString()}`;
      headers["X-IDENTITY-HEADER"] = identityHeader;
    } else {
      // Azure VM / AKS IMDS endpoint fallback
      const params = new URLSearchParams({
        resource,
        "api-version": "2018-02-01",
        ...(clientId ? { client_id: clientId } : {}),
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
