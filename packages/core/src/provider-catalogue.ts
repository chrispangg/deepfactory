import { createHash } from "node:crypto";

/**
 * One table for every provider DeepFactory can hold a credential for: its id (the prefix a harness
 * puts in front of a model name), the environment variable it falls back to, what a stored key
 * unlocks, the built-in model list, and the cheap authenticated requests that test it or list its
 * models. The UI and the resolvers both read this table, so they cannot drift apart.
 */

export type ProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "openrouter"
  | "deepseek"
  | "github"
  | "npm"
  | "computesdk";

export type ProviderKind = "model-provider" | "service" | "sandbox";

export interface ProviderModelOption {
  id: string;
  name?: string;
}

export interface ProviderCatalogueEntry {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  /** The environment variable this credential falls back to when nothing is stored. */
  envVar: string;
  /** The host the provider is reached at (for messages only). */
  host: string;
  /** Harnesses that can use this provider's key. Empty for the two service tokens. */
  unlocks: readonly string[];
  /** Bare upstream model ids, the recommended default first. Empty when the provider has no models. */
  builtinModels: readonly ProviderModelOption[];
  /** Whether a cheap authenticated test request exists. */
  testable: boolean;
  /** Whether a `/models` catalogue exists. */
  hasModelCatalogue: boolean;
}

/** The six agents a run can use, and the providers whose key unlocks each one. */
export interface HarnessOption {
  id: string;
  name: string;
  providers: readonly ProviderId[];
}

/**
 * What a harness needs. Keep in step with each adapter's `environmentAuthKeys`; the unit test
 * `provider-catalogue.test.ts` asserts the two agree.
 */
export const HARNESS_OPTIONS: readonly HarnessOption[] = [
  { id: "claude-code", name: "Claude Code", providers: ["anthropic"] },
  { id: "codex", name: "Codex", providers: ["openai"] },
  { id: "gemini-cli", name: "Gemini CLI", providers: ["google"] },
  { id: "opencode", name: "OpenCode", providers: ["anthropic", "openai", "google", "openrouter", "deepseek"] },
  { id: "pi", name: "Pi", providers: ["anthropic", "openai", "google", "openrouter", "deepseek"] },
  { id: "mock", name: "Practice agent", providers: [] },
];

const MODEL_PROVIDER_IDS = ["anthropic", "openai", "google", "openrouter", "deepseek"] as const;

function unlockedBy(provider: ProviderId): string[] {
  return HARNESS_OPTIONS.filter((harness) => harness.providers.includes(provider)).map(
    (harness) => harness.id,
  );
}

function model(id: string, name?: string): ProviderModelOption {
  return name ? { id, name } : { id };
}

export const PROVIDER_CATALOGUE: readonly ProviderCatalogueEntry[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "model-provider",
    envVar: "ANTHROPIC_API_KEY",
    host: "api.anthropic.com",
    unlocks: unlockedBy("anthropic"),
    builtinModels: [
      model("claude-sonnet-4-6", "Claude Sonnet 4.6"),
      model("claude-opus-4-6", "Claude Opus 4.6"),
      model("claude-haiku-4-5", "Claude Haiku 4.5"),
    ],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    kind: "model-provider",
    envVar: "OPENAI_API_KEY",
    host: "api.openai.com",
    unlocks: unlockedBy("openai"),
    builtinModels: [
      model("gpt-5.4", "GPT-5.4"),
      model("gpt-5.5", "GPT-5.5"),
      model("gpt-5.4-mini", "GPT-5.4 mini"),
      model("gpt-5.3-codex", "GPT-5.3 Codex"),
    ],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "google",
    label: "Google Gemini",
    kind: "model-provider",
    envVar: "GEMINI_API_KEY",
    host: "generativelanguage.googleapis.com",
    unlocks: unlockedBy("google"),
    builtinModels: [
      model("gemini-3.8-flash", "Gemini 3.8 Flash"),
      model("gemini-3.7-flash", "Gemini 3.7 Flash"),
      model("gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview"),
      model("gemini-2.5-flash", "Gemini 2.5 Flash"),
    ],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "model-provider",
    envVar: "OPENROUTER_API_KEY",
    host: "openrouter.ai",
    unlocks: unlockedBy("openrouter"),
    builtinModels: [
      model("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
      model("anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6"),
      model("openai/gpt-5.4", "GPT-5.4"),
    ],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "model-provider",
    envVar: "DEEPSEEK_API_KEY",
    host: "api.deepseek.com",
    unlocks: unlockedBy("deepseek"),
    builtinModels: [
      model("deepseek-flash", "DeepSeek Flash"),
      model("deepseek-v4-flash", "DeepSeek V4 Flash"),
      model("deepseek-v4-pro", "DeepSeek V4 Pro"),
    ],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "github",
    label: "GitHub",
    kind: "service",
    envVar: "GITHUB_TOKEN",
    host: "api.github.com",
    unlocks: unlockedBy("github"),
    builtinModels: [],
    testable: true,
    hasModelCatalogue: false,
  },
  {
    id: "npm",
    label: "npm registry",
    kind: "service",
    envVar: "NPM_READ_TOKEN",
    host: "",
    unlocks: unlockedBy("npm"),
    builtinModels: [],
    testable: false,
    hasModelCatalogue: false,
  },
  {
    id: "computesdk",
    label: "ComputeSDK",
    kind: "sandbox",
    envVar: "COMPUTESDK_API_KEY",
    host: "platform.computesdk.com",
    unlocks: [],
    builtinModels: [],
    testable: true,
    hasModelCatalogue: false,
  },
];

/** Provider ids in catalogue order. */
export const PROVIDER_IDS: readonly ProviderId[] = PROVIDER_CATALOGUE.map((entry) => entry.id);

/** The five providers that back a model. */
export const MODEL_PROVIDER_IDS_LIST: readonly ProviderId[] = MODEL_PROVIDER_IDS;

export class ProviderCatalogueError extends Error {}

export function isProviderId(value: string): value is ProviderId {
  return PROVIDER_CATALOGUE.some((entry) => entry.id === value);
}

export function isModelProviderId(value: string): boolean {
  return (MODEL_PROVIDER_IDS as readonly string[]).includes(value);
}

export function getProvider(id: string): ProviderCatalogueEntry | undefined {
  return PROVIDER_CATALOGUE.find((entry) => entry.id === id);
}

/** The harnesses a stored key for this provider unlocks. Empty for github and npm. */
export function harnessesUnlockedBy(provider: ProviderId): string[] {
  return [...(getProvider(provider)?.unlocks ?? [])];
}

/**
 * The model string a harness expects. Pi and OpenCode put the provider in front (`deepseek/deepseek-flash`);
 * the others take the bare model id.
 */
export function modelForHarness(provider: string, modelId: string, harness: string): string {
  if (!modelId) return modelId;
  return harness === "pi" || harness === "opencode" ? `${provider}/${modelId}` : modelId;
}

/** The env var name a provider falls back to, if it is one we know. */
export function providerEnvVar(provider: string): string | undefined {
  return getProvider(provider)?.envVar;
}

// ---------------------------------------------------------------------------
// HTTP: testing a key and listing a provider's models
// ---------------------------------------------------------------------------

export const REDACTED = "[REDACTED]";
const MAX_ERROR_CHARS = 300;
const MAX_BODY_BYTES = 4096;
const MAX_FALLBACK_BODY_CHARS = 200;

/** The secret, plus the encodings a provider might echo or a URL might carry. */
function secretForms(secret: string): string[] {
  if (!secret) return [];
  const forms = new Set<string>([secret]);
  const base64 = Buffer.from(secret, "utf8").toString("base64");
  const base64url = base64.replaceAll("+", "-").replaceAll("/", "_");
  for (const form of [base64, base64url, base64.replace(/=+$/, ""), base64url.replace(/=+$/, "")]) {
    if (form) forms.add(form);
  }
  try {
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) forms.add(encoded);
  } catch {
    // Not text that can be URL-encoded; nothing more to redact.
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Replaces every appearance of the secret (and its base64 forms) in text with `[REDACTED]`. */
export function redactSecretFromText(text: string, secret: string): string {
  let out = text;
  for (const form of secretForms(secret)) {
    if (out.includes(form)) out = out.split(form).join(REDACTED);
  }
  return out;
}

/** Provider error text, safe to store or show: no secret, no control characters, capped. */
export function sanitiseProviderError(text: string, secret = ""): string {
  let out = redactSecretFromText(text, secret);
  out = out.replace(/[\u0000-\u001f\u007f]+/g, " ");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > MAX_ERROR_CHARS ? `${out.slice(0, MAX_ERROR_CHARS - 1)}…` : out;
}

export interface ProviderHttpOptions {
  /** For tests: stand in for the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProviderTestResult {
  ok: boolean;
  status?: number;
  error?: string;
}

interface ProviderRequest {
  path: string;
  headers: (secret: string) => Record<string, string>;
}

const BASE_URLS: Record<ProviderId, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com",
  github: "https://api.github.com",
  npm: "",
  computesdk: "https://platform.computesdk.com",
};

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}`, accept: "application/json" };
}

const TEST_REQUESTS: Partial<Record<ProviderId, ProviderRequest>> = {
  anthropic: {
    path: "/v1/models?limit=1",
    headers: (secret) => ({
      "x-api-key": secret,
      "anthropic-version": "2023-06-01",
      accept: "application/json",
    }),
  },
  openai: { path: "/models", headers: bearer },
  google: {
    path: "/models?pageSize=1",
    headers: (secret) => ({ "x-goog-api-key": secret, accept: "application/json" }),
  },
  // OpenRouter's /models is public, so /key is the cheap call that actually checks the key.
  openrouter: { path: "/key", headers: bearer },
  deepseek: { path: "/models", headers: bearer },
  github: {
    path: "/user",
    headers: (secret) => ({
      authorization: `Bearer ${secret}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "deepfactory",
    }),
  },
  // Listing sandboxes is a free, read-only call that answers 401 for a bad key.
  computesdk: { path: "/api/v1/sandboxes", headers: bearer },
};

interface ModelsRequest extends ProviderRequest {
  parse: (body: unknown) => ProviderModelOption[];
}

function readModelList(body: unknown, key: "data" | "models"): ProviderModelOption[] {
  const raw = (body as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(raw)) return [];
  const out: ProviderModelOption[] = [];
  for (const item of raw) {
    const id = (item as { id?: unknown })?.id;
    const name = (item as { name?: unknown })?.name;
    if (typeof id !== "string" || !id.trim()) continue;
    out.push(typeof name === "string" && name.trim() ? { id: id.trim(), name: name.trim() } : { id: id.trim() });
  }
  return out;
}

const MODELS_REQUESTS: Partial<Record<ProviderId, ModelsRequest>> = {
  anthropic: {
    path: "/v1/models?limit=1000",
    headers: TEST_REQUESTS.anthropic!.headers,
    parse: (body) => {
      const raw = (body as { data?: unknown })?.data;
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((item) => {
        const id = (item as { id?: unknown })?.id;
        const name = (item as { display_name?: unknown })?.display_name;
        if (typeof id !== "string" || !id.trim()) return [];
        return [typeof name === "string" && name.trim() ? { id: id.trim(), name: name.trim() } : { id: id.trim() }];
      });
    },
  },
  openai: {
    path: "/models",
    headers: bearer,
    parse: (body) => readModelList(body, "data"),
  },
  google: {
    path: "/models?pageSize=1000",
    headers: TEST_REQUESTS.google!.headers,
    parse: (body) => {
      const raw = (body as { models?: unknown })?.models;
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((item) => {
        const name = (item as { name?: unknown })?.name;
        const methods = (item as { supportedGenerationMethods?: unknown })?.supportedGenerationMethods;
        if (typeof name !== "string" || !name.trim()) return [];
        if (Array.isArray(methods) && !methods.includes("generateContent")) return [];
        const id = name.replace(/^models\//, "");
        const display = (item as { displayName?: unknown })?.displayName;
        return [typeof display === "string" && display.trim() ? { id, name: display.trim() } : { id }];
      });
    },
  },
  openrouter: {
    path: "/models",
    headers: bearer,
    parse: (body) => readModelList(body, "data"),
  },
  deepseek: {
    path: "/models",
    headers: bearer,
    parse: (body) => readModelList(body, "data"),
  },
};

function hostOf(provider: ProviderId): string {
  return getProvider(provider)?.host ?? provider;
}

function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/** Reads at most 4 KiB of a response body for an error message. */
async function readBodyCapped(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text;
  } catch {
    return "";
  }
}

/** Pulls the provider's own message out of an error body, if it has one. */
function errorMessageFromBody(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Record<string, unknown>;
    const error = record.error;
    if (typeof error === "string" && error.trim()) return error.trim();
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string" && message.trim()) return message.trim();
    }
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.detail === "string" && record.detail.trim()) return record.detail.trim();
  } catch {
    // Not JSON; the caller falls back to the raw body.
  }
  return undefined;
}

function failureMessage(status: number, bodyText: string, secret: string): string {
  const message = errorMessageFromBody(bodyText);
  if (message) return sanitiseProviderError(`${message} (HTTP ${status})`, secret);
  const body = bodyText.trim();
  const tail = body ? `: ${body.slice(0, MAX_FALLBACK_BODY_CHARS)}` : "";
  return sanitiseProviderError(`HTTP ${status}${tail}`, secret);
}

/**
 * A cheap authenticated request to the provider, to see whether the key works. A non-2xx reply is
 * `{ ok: false, status, error }` with the provider's message sanitised; a network problem or timeout
 * is `{ ok: false, error }`.
 */
export async function testProviderConnection(
  provider: ProviderId,
  secret: string,
  options: ProviderHttpOptions = {},
): Promise<ProviderTestResult> {
  const entry = getProvider(provider);
  if (!entry) throw new ProviderCatalogueError(`Unknown provider '${provider}'.`);
  if (!entry.testable) throw new ProviderCatalogueError(`${entry.id} tokens have no test endpoint.`);
  const request = TEST_REQUESTS[provider];
  if (!request) throw new ProviderCatalogueError(`${entry.id} tokens have no test endpoint.`);

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const url = `${BASE_URLS[provider]}${request.path}`;

  let res: Response;
  try {
    res = await fetchImpl(url, { method: "GET", headers: request.headers(secret), signal });
  } catch (err) {
    if (isTimeoutError(err)) {
      return { ok: false, error: `Timed out after ${Math.round(timeoutMs / 1000)} s contacting ${hostOf(provider)}.` };
    }
    return { ok: false, error: sanitiseProviderError(err instanceof Error ? err.message : String(err), secret) };
  }

  if (res.ok) {
    await res.body?.cancel?.().catch(() => {});
    return { ok: true, status: res.status };
  }
  const bodyText = await readBodyCapped(res);
  return { ok: false, status: res.status, error: failureMessage(res.status, bodyText, secret) };
}

export interface ProviderModelsResult {
  ok: boolean;
  models?: ProviderModelOption[];
  reason?: string;
}

const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const modelsCache = new Map<string, { at: number; models: ProviderModelOption[] }>();

/** For tests: forget every cached provider model list. */
export function clearProviderModelsCache(): void {
  modelsCache.clear();
}

function modelsCacheKey(provider: ProviderId, secret: string): string {
  return `${provider}:${createHash("sha256").update(secret).digest("hex")}`;
}

/**
 * The provider's live model list, cached for 10 minutes per provider and key. Keyed by a hash of the
 * key, so replacing the key never reuses an earlier key's list.
 */
export async function fetchProviderModels(
  provider: ProviderId,
  secret: string,
  options: ProviderHttpOptions & { refresh?: boolean; now?: () => number } = {},
): Promise<ProviderModelsResult> {
  const entry = getProvider(provider);
  if (!entry) throw new ProviderCatalogueError(`Unknown provider '${provider}'.`);
  const request = MODELS_REQUESTS[provider];
  if (!request || !entry.hasModelCatalogue) {
    throw new ProviderCatalogueError(`'${entry.id}' has no model catalogue.`);
  }

  const now = options.now ?? Date.now;
  const key = modelsCacheKey(provider, secret);
  const cached = modelsCache.get(key);
  if (!options.refresh && cached && now() - cached.at < MODELS_CACHE_TTL_MS) {
    return { ok: true, models: cached.models };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const url = `${BASE_URLS[provider]}${request.path}`;

  let res: Response;
  try {
    res = await fetchImpl(url, { method: "GET", headers: request.headers(secret), signal });
  } catch (err) {
    if (isTimeoutError(err)) {
      return { ok: false, reason: `Timed out after ${Math.round(timeoutMs / 1000)} s.` };
    }
    return { ok: false, reason: sanitiseProviderError(err instanceof Error ? err.message : String(err), secret) };
  }
  if (!res.ok) {
    await readBodyCapped(res);
    return { ok: false, reason: `HTTP ${res.status} from the provider.` };
  }
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return { ok: false, reason: "Unexpected response from the provider." };
  }
  let models: ProviderModelOption[];
  try {
    models = request.parse(body);
  } catch {
    models = [];
  }
  if (models.length === 0) {
    return { ok: false, reason: "No models were listed." };
  }
  modelsCache.set(key, { at: now(), models });
  return { ok: true, models };
}
