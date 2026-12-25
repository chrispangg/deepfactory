import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  IncomingHttpRequest,
  NormalizedTriggerEvent,
  SecretProvider,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import type { ResolvedWebhook } from "@deepagentsdk/factory-spec";

export interface WebhookVerifyResult {
  ok: true;
  duplicate: boolean;
  event: NormalizedTriggerEvent;
}

export interface WebhookVerifyError {
  ok: false;
  status: 400 | 401 | 403 | 404;
  error: string;
}

export type WebhookIngressResult = WebhookVerifyResult | WebhookVerifyError;

function getHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function computeHmacHex(secret: string, body: Uint8Array | string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

function verifySignatureScheme(
  scheme: string | undefined,
  secret: string,
  headers: Record<string, string | undefined>,
  rawBody: Uint8Array,
): { ok: boolean; error?: string } {
  const normalized = (scheme ?? "hmac-sha256").toLowerCase();

  if (normalized === "github") {
    const sig = getHeader(headers, "x-hub-signature-256");
    if (!sig || !sig.startsWith("sha256=")) {
      return { ok: false, error: "Missing or malformed X-Hub-Signature-256 header." };
    }
    const expected = `sha256=${computeHmacHex(secret, rawBody)}`;
    return safeCompareStrings(sig, expected)
      ? { ok: true }
      : { ok: false, error: "Invalid GitHub HMAC-SHA256 signature." };
  }

  if (normalized === "sentry") {
    const sig = getHeader(headers, "sentry-hook-signature");
    if (!sig) return { ok: false, error: "Missing Sentry-Hook-Signature header." };
    const expected = computeHmacHex(secret, rawBody);
    return safeCompareStrings(sig.toLowerCase(), expected)
      ? { ok: true }
      : { ok: false, error: "Invalid Sentry HMAC-SHA256 signature." };
  }

  if (normalized === "linear") {
    const sig = getHeader(headers, "linear-signature");
    if (!sig) return { ok: false, error: "Missing Linear-Signature header." };
    const expected = computeHmacHex(secret, rawBody);
    return safeCompareStrings(sig.toLowerCase(), expected)
      ? { ok: true }
      : { ok: false, error: "Invalid Linear HMAC-SHA256 signature." };
  }

  if (normalized === "stripe") {
    const header = getHeader(headers, "stripe-signature");
    if (!header) return { ok: false, error: "Missing Stripe-Signature header." };
    const parts = Object.fromEntries(
      header.split(",").map((kv) => {
        const idx = kv.indexOf("=");
        return idx > 0 ? [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()] : [kv, ""];
      }),
    );
    if (!parts.t || !parts.v1) {
      return { ok: false, error: "Malformed Stripe-Signature header (missing t or v1)." };
    }
    const signedPayload = `${parts.t}.${new TextDecoder().decode(rawBody)}`;
    const expected = computeHmacHex(secret, signedPayload);
    return safeCompareStrings(parts.v1.toLowerCase(), expected)
      ? { ok: true }
      : { ok: false, error: "Invalid Stripe signature." };
  }

  // Generic HMAC-SHA256 fallback (X-Signature-256 or X-Webhook-Signature)
  const sig =
    getHeader(headers, "x-signature-256") ?? getHeader(headers, "x-webhook-signature");
  if (!sig) {
    return { ok: false, error: "Missing X-Signature-256 or X-Webhook-Signature header." };
  }
  const cleanSig = sig.startsWith("sha256=") ? sig.slice("sha256=".length) : sig;
  const expected = computeHmacHex(secret, rawBody);
  return safeCompareStrings(cleanSig.toLowerCase(), expected)
    ? { ok: true }
    : { ok: false, error: "Invalid HMAC-SHA256 webhook signature." };
}

function parseJsonBody(rawBody: Uint8Array): Record<string, unknown> | null {
  if (rawBody.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return null;
  }
}

export async function verifyCustomWebhook(params: {
  factoryName: string;
  webhook: ResolvedWebhook;
  req: IncomingHttpRequest;
  queryParams?: URLSearchParams;
  secretProvider: SecretProvider;
  stateStore: StateStore;
}): Promise<WebhookIngressResult> {
  const { factoryName, webhook, req, queryParams, secretProvider, stateStore } = params;

  if (!webhook.enabled) {
    return { ok: false, status: 403, error: `Webhook '${webhook.name}' is disabled.` };
  }

  let secret: string;
  try {
    const resolved = await secretProvider.resolve([webhook.secretName], {
      factoryName,
      purpose: "webhook",
    });
    secret = resolved[webhook.secretName]!;
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: `Failed to resolve webhook secret '${webhook.secretName}': ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  if (webhook.authMode === "token") {
    const authHeader = getHeader(req.headers, "authorization");
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const token = bearer ?? getHeader(req.headers, "x-webhook-token");
    if (!token || !safeCompareStrings(token, secret)) {
      return { ok: false, status: 401, error: "Invalid or missing webhook bearer/token." };
    }
  } else if (webhook.authMode === "url-token") {
    const token = queryParams?.get("token");
    if (!token || !safeCompareStrings(token, secret)) {
      return { ok: false, status: 401, error: "Invalid or missing ?token query parameter." };
    }
  } else if (webhook.authMode === "signature") {
    const sigCheck = verifySignatureScheme(
      webhook.signatureScheme,
      secret,
      req.headers,
      req.rawBody,
    );
    if (!sigCheck.ok) {
      return { ok: false, status: 401, error: sigCheck.error ?? "Signature verification failed." };
    }
  }

  const payload = parseJsonBody(req.rawBody);
  if (!payload) {
    return { ok: false, status: 400, error: "Invalid JSON webhook payload." };
  }

  const deliveryId =
    (webhook.deliveryIdHeader ? getHeader(req.headers, webhook.deliveryIdHeader) : undefined) ??
    getHeader(req.headers, "x-delivery-id") ??
    getHeader(req.headers, "x-request-id") ??
    `${webhook.name}-${Date.now()}`;

  const isFresh = await stateStore.recordWebhookDelivery(webhook.name, deliveryId);
  const eventName =
    getHeader(req.headers, "x-webhook-event") ??
    getHeader(req.headers, "sentry-hook-resource") ??
    (typeof payload.event === "string" ? payload.event : undefined) ??
    (typeof payload.action === "string" ? payload.action : "webhook_received");

  return {
    ok: true,
    duplicate: !isFresh,
    event: {
      provider: `webhook:${webhook.name}`,
      event: eventName,
      deliveryId,
      payload,
    },
  };
}

export async function verifyAndNormalizeGitHubWebhook(params: {
  factoryName: string;
  req: IncomingHttpRequest;
  secretProvider: SecretProvider;
  stateStore: StateStore;
  secretName?: string;
}): Promise<WebhookIngressResult> {
  const { factoryName, req, secretProvider, stateStore } = params;
  const secretName = params.secretName ?? "GITHUB_WEBHOOK_SECRET";

  let secret: string;
  try {
    const resolved = await secretProvider.resolve([secretName], {
      factoryName,
      purpose: "webhook",
    });
    secret = resolved[secretName]!;
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: `Missing GitHub webhook secret '${secretName}': ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const sigCheck = verifySignatureScheme("github", secret, req.headers, req.rawBody);
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.error ?? "Invalid GitHub signature." };
  }

  const payload = parseJsonBody(req.rawBody);
  if (!payload) {
    return { ok: false, status: 400, error: "Invalid JSON GitHub webhook payload." };
  }

  const ghEvent = getHeader(req.headers, "x-github-event") ?? "unknown";
  const deliveryId =
    getHeader(req.headers, "x-github-delivery") ?? `gh-${Date.now()}`;
  const isFresh = await stateStore.recordWebhookDelivery("github", deliveryId);

  const action = typeof payload.action === "string" ? payload.action : "";
  const repoObj = payload.repository as { full_name?: string } | undefined;
  const repoFullName = repoObj?.full_name;

  // Normalize GitHub event + action into Open Factory Spec trigger event names
  let normalizedEvent = ghEvent;
  const normalizedPayload: Record<string, unknown> = {
    ...payload,
    ...(repoFullName ? { repos: repoFullName, repo: repoFullName } : {}),
  };

  if (ghEvent === "issues") {
    if (action === "labeled") normalizedEvent = "issue_labeled";
    else if (action === "opened") normalizedEvent = "issue_opened";
    else if (action === "closed") normalizedEvent = "issue_closed";
    else normalizedEvent = `issue_${action || "event"}`;

    const issue = payload.issue as
      | { labels?: Array<{ name?: string }>; title?: string; body?: string; number?: number; html_url?: string }
      | undefined;
    const labelObj = payload.label as { name?: string } | undefined;
    const labels = new Set<string>();
    if (labelObj?.name) labels.add(labelObj.name);
    for (const l of issue?.labels ?? []) {
      if (l?.name) labels.add(l.name);
    }
    normalizedPayload.labels = [...labels];
  } else if (ghEvent === "pull_request") {
    if (action === "opened") normalizedEvent = "pr_opened";
    else if (action === "synchronize") normalizedEvent = "pr_updated";
    else if (action === "labeled") normalizedEvent = "pr_labeled";
    else if (action === "ready_for_review") normalizedEvent = "pr_ready_for_review";
    else normalizedEvent = `pr_${action || "event"}`;

    const pr = payload.pull_request as
      | { labels?: Array<{ name?: string }>; base?: { ref?: string }; head?: { ref?: string } }
      | undefined;
    const labelObj = payload.label as { name?: string } | undefined;
    const labels = new Set<string>();
    if (labelObj?.name) labels.add(labelObj.name);
    for (const l of pr?.labels ?? []) {
      if (l?.name) labels.add(l.name);
    }
    normalizedPayload.labels = [...labels];
    if (pr?.base?.ref) normalizedPayload.baseBranch = pr.base.ref;
    if (pr?.head?.ref) normalizedPayload.headBranch = pr.head.ref;
  } else if (ghEvent === "issue_comment" && action === "created") {
    normalizedEvent = "comment_created";
    const issue = payload.issue as
      | { number?: number; pull_request?: unknown }
      | undefined;
    const comment = payload.comment as
      | { body?: string; user?: { login?: string; type?: string } }
      | undefined;
    const isPullRequest = Boolean(issue?.pull_request);
    normalizedPayload.isPullRequest = isPullRequest;
    if (isPullRequest && typeof issue?.number === "number") {
      normalizedPayload.prNumber = issue.number;
    }
    if (typeof comment?.body === "string") {
      normalizedPayload.commentBody = comment.body;
    }
    if (typeof comment?.user?.login === "string") {
      normalizedPayload.commentAuthor = comment.user.login;
    }
  } else if (ghEvent === "pull_request_review_comment" && action === "created") {
    normalizedEvent = "review_comment_created";
    const pr = payload.pull_request as
      | { number?: number; base?: { ref?: string }; head?: { ref?: string } }
      | undefined;
    const comment = payload.comment as
      | { body?: string; user?: { login?: string; type?: string } }
      | undefined;
    normalizedPayload.isPullRequest = true;
    if (typeof pr?.number === "number") {
      normalizedPayload.prNumber = pr.number;
    }
    if (typeof comment?.body === "string") {
      normalizedPayload.commentBody = comment.body;
    }
    if (typeof comment?.user?.login === "string") {
      normalizedPayload.commentAuthor = comment.user.login;
    }
    if (pr?.base?.ref) normalizedPayload.baseBranch = pr.base.ref;
    if (pr?.head?.ref) normalizedPayload.headBranch = pr.head.ref;
  } else if (ghEvent === "push") {
    normalizedEvent = "push";
    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (ref.startsWith("refs/heads/")) {
      normalizedPayload.branch = ref.slice("refs/heads/".length);
    }
  }

  return {
    ok: true,
    duplicate: !isFresh,
    event: {
      provider: "github",
      event: normalizedEvent,
      deliveryId,
      payload: normalizedPayload,
    },
  };
}
