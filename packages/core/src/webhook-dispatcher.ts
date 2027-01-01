import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type {
  CanonicalOutboundEvent,
  EventWebhookDispatcher as EventWebhookDispatcherPort,
  NotificationDeliveryRecord,
  NotificationEventType,
  NotificationFormat,
  NotificationKind,
  NotificationSubscriptionRecord,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import type { NotificationSecretStore } from "./notification-secrets.ts";

export const WEBHOOK_USER_AGENT = "DeepFactory-Webhook/1";
export const WEBHOOK_MAX_ATTEMPTS = 6;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_RETRY_BACKOFF_MS = [
  10_000,
  30_000,
  120_000,
  600_000,
  3_600_000,
] as const;
export const MAX_WEBHOOK_URL_LENGTH = 2048;

export const NOTIFICATION_EVENT_TYPES: readonly NotificationEventType[] = [
  "run_updated",
  "blueprint_run_created",
  "blueprint_run_updated",
  "task_updated",
  "gate_opened",
  "gate_answered",
  "question_opened",
  "question_answered",
  "library_document_updated",
  "factory_updated",
  "scores_updated",
];

export const DEFAULT_T3CODE_EVENTS = [
  "run_updated",
  "gate_opened",
  "question_opened",
  "task_updated",
] as const;

const EVENT_TYPE_SET = new Set<string>([...NOTIFICATION_EVENT_TYPES, "notification.test"]);
const SUBSCRIBABLE_EVENT_SET = new Set<string>(NOTIFICATION_EVENT_TYPES);

export class NotificationUrlError extends Error {
  readonly code = "UNSAFE_WEBHOOK_URL";

  constructor(message: string) {
    super(message);
    this.name = "NotificationUrlError";
  }
}

export class NotificationDnsError extends NotificationUrlError {
  constructor(message: string) {
    super(message);
    this.name = "NotificationDnsError";
  }
}

export class NotificationValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "INVALID_NOTIFICATION") {
    super(message);
    this.name = "NotificationValidationError";
    this.code = code;
  }
}

export function isNotificationEventType(value: unknown): value is NotificationEventType {
  return typeof value === "string" && EVENT_TYPE_SET.has(value);
}

export function isSubscribableEventType(value: unknown): value is NotificationEventType {
  return typeof value === "string" && SUBSCRIBABLE_EVENT_SET.has(value);
}

export function matchesNotificationEvent(events: string[], eventType: string): boolean {
  if (events.includes("*")) return true;
  return events.includes(eventType);
}

/** `run_updated` is only enqueued on status transitions, never progress/cost ticks. */
export function isRunUpdatedTransition(
  previousStatus: string | undefined,
  nextStatus: string | undefined,
): boolean {
  if (!nextStatus) return false;
  if (previousStatus === undefined) return nextStatus !== "queued";
  return previousStatus !== nextStatus;
}

// ---------------------------------------------------------------------------
// Signing (GitHub-style body-only HMAC, compatible with T3 Code)
// ---------------------------------------------------------------------------

export function computeWebhookSignature(secret: string, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null | undefined,
): boolean {
  if (!signatureHeader) return false;
  const expected = computeWebhookSignature(secret, rawBody);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// SSRF / network policy
// ---------------------------------------------------------------------------

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isPrivateIpv4(ip: string): boolean {
  const p = parseIpv4(ip);
  if (!p) return false;
  const [a, b] = p as [number, number, number, number];
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf("%");
  if (zone >= 0) addr = addr.slice(0, zone);
  if (!addr.includes(":")) return null;
  // Handle embedded IPv4 (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    addr =
      addr.slice(0, lastColon + 1) +
      `${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(parseInt(group, 16));
  }
  return out;
}

function isPrivateIpv6(ip: string): boolean {
  const g = expandIpv6(ip);
  if (!g) return false;
  const allZero = g.every((n) => n === 0);
  if (allZero) return true; // ::
  // ::1 loopback
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true;
  // IPv4-mapped ::ffff:a.b.c.d
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
    const a = g[6]! >> 8;
    const b = g[6]! & 0xff;
    const c = g[7]! >> 8;
    const d = g[7]! & 0xff;
    return isPrivateIpv4(`${a}.${b}.${c}.${d}`);
  }
  // Unique local fc00::/7 and link-local fe80::/10, site-local fec0::/10
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const clean = address.trim().replace(/^\[|\]$/g, "");
  const family = isIP(clean);
  if (family === 4) return isPrivateIpv4(clean);
  if (family === 6) return isPrivateIpv6(clean);
  return false;
}

export type HostResolver = (hostname: string) => Promise<string[]>;

export async function defaultResolveHost(hostname: string): Promise<string[]> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return [host];
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    return ["127.0.0.1"];
  }
  const results = await lookup(host, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

export interface NotificationUrlPolicy {
  allowPrivateTargets?: boolean;
  resolveHost?: HostResolver;
  /** When false (delivery time), DNS failures throw instead of being deferred. */
  allowUnresolvedHost?: boolean;
}

export interface ResolvedNotificationUrl {
  url: URL;
  addresses: string[];
}

export async function resolveNotificationUrl(
  raw: string,
  policy: NotificationUrlPolicy = {},
): Promise<ResolvedNotificationUrl> {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new NotificationUrlError("Webhook URL is required.");
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new NotificationUrlError(
      `Webhook URL must be at most ${MAX_WEBHOOK_URL_LENGTH} characters.`,
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new NotificationUrlError("Webhook URL is not a valid absolute URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new NotificationUrlError("Webhook URL must use https:// (http:// only for opted-in local targets).");
  }
  if (url.username || url.password) {
    throw new NotificationUrlError("Webhook URL must not include credentials in the userinfo.");
  }
  const allowPrivate = policy.allowPrivateTargets === true;
  if (url.protocol === "http:" && !allowPrivate) {
    throw new NotificationUrlError(
      "Webhook URL must use https://. Set notifications.allowPrivateTargets: true to allow http:// for local bridges.",
    );
  }
  const hostname = url.hostname;
  if (!hostname) throw new NotificationUrlError("Webhook URL must include a hostname.");

  const resolver = policy.resolveHost ?? defaultResolveHost;
  let addresses: string[] = [];
  if (isIP(hostname.replace(/^\[|\]$/g, ""))) {
    addresses = [hostname.replace(/^\[|\]$/g, "")];
  } else if (hostname.toLowerCase() === "localhost" || hostname.toLowerCase().endsWith(".localhost")) {
    addresses = ["127.0.0.1"];
  } else {
    try {
      addresses = await resolver(hostname);
    } catch (err) {
      if (policy.allowUnresolvedHost) {
        addresses = [];
      } else {
        throw new NotificationDnsError(
          `Webhook host could not be resolved: ${err instanceof Error ? err.name : "lookup failed"}.`,
        );
      }
    }
  }
  if (url.protocol === "http:" && allowPrivate && addresses.length > 0 && !addresses.some((addr) => isPrivateAddress(addr))) {
    throw new NotificationUrlError(
      "http:// is only allowed for private local targets. Use https:// for public destinations.",
    );
  }
  if (!allowPrivate) {
    const privateAddress = addresses.find((addr) => isPrivateAddress(addr));
    if (privateAddress) {
      throw new NotificationUrlError(
        "Webhook URL resolves to a private, loopback or link-local address. Set notifications.allowPrivateTargets: true to opt in.",
      );
    }
  }
  return { url, addresses };
}

export async function validateNotificationUrl(
  raw: string,
  policy: NotificationUrlPolicy = {},
): Promise<URL> {
  const { url } = await resolveNotificationUrl(raw, { allowUnresolvedHost: true, ...policy });
  return url;
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

export interface NotificationEnvelope {
  id: string;
  type: string;
  occurredAt: string;
  factoryId: string;
  sequence: number;
  data: Record<string, unknown>;
}

export function buildNotificationEnvelope(event: CanonicalOutboundEvent): NotificationEnvelope {
  return {
    id: event.id,
    type: event.type,
    occurredAt: event.occurredAt,
    factoryId: event.factoryId,
    sequence: event.sequence,
    data: event.data,
  };
}

function formatValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  return null;
}

function headlineForEvent(event: CanonicalOutboundEvent): string {
  const d = event.data;
  const status = typeof d.status === "string" ? d.status : undefined;
  switch (event.type) {
    case "run_updated":
      return `Run ${status ?? "updated"}${typeof d.title === "string" ? `: ${d.title}` : ""}`;
    case "blueprint_run_created":
      return "Task created";
    case "blueprint_run_updated":
      return `Task ${status ?? "updated"}`;
    case "task_updated":
      return `Task ${typeof d.taskKey === "string" ? d.taskKey : (typeof d.title === "string" ? d.title : "updated")}`;
    case "gate_opened":
      return `Gate needs answer: ${typeof d.gateName === "string" ? d.gateName : "Gate"}`;
    case "gate_answered":
      return `Gate answered: ${typeof d.gateName === "string" ? d.gateName : "Gate"}`;
    case "question_opened":
      return "Question opened";
    case "question_answered":
      return "Question answered";
    case "library_document_updated":
      return `Library updated: ${typeof d.path === "string" ? d.path : "document"}`;
    case "factory_updated":
      return `Factory updated: ${typeof d.name === "string" ? d.name : ""}`.trim();
    case "scores_updated":
      return "Scores updated";
    case "notification.test":
      return "DeepFactory notification test";
    default:
      return event.type;
  }
}

export function renderTeamsAdaptiveCard(event: CanonicalOutboundEvent): Record<string, unknown> {
  const d = event.data;
  const facts: Array<{ title: string; value: string }> = [];
  const addFact = (title: string, value: unknown) => {
    const formatted = formatValue(value);
    if (formatted) facts.push({ title, value: formatted });
  };
  addFact("Event", event.type);
  addFact("Factory", event.factoryId);
  addFact("Run", d.runId);
  addFact("Task", d.taskKey ?? d.taskId ?? d.blueprintRunId);
  addFact("Title", d.title ?? d.name ?? d.path);
  addFact("Status", d.status);
  addFact("Gate", d.gateName);
  addFact("Question", d.question ?? d.text);
  addFact("PR", d.prUrl ?? d.prRefs);
  addFact("Cost", typeof d.costUsd === "number" ? `$${d.costUsd.toFixed(4)}` : undefined);
  addFact("Tokens", d.tokens);
  addFact("Error", d.errorSummary);

  const actions: Array<Record<string, unknown>> = [];
  if (typeof d.url === "string" && d.url.startsWith("http")) {
    actions.push({
      type: "Action.OpenUrl",
      title: "Open in DeepFactory",
      url: d.url,
    });
  }
  const body: Array<Record<string, unknown>> = [
    {
      type: "TextBlock",
      text: headlineForEvent(event),
      weight: "Bolder",
      size: "Medium",
      wrap: true,
      color:
        typeof d.status === "string" && (d.status === "failed" || d.status === "cancelled")
          ? "Attention"
          : event.type === "gate_opened"
            ? "Warning"
            : "Default",
    },
  ];
  if (facts.length > 0) body.push({ type: "FactSet", facts });
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body,
          ...(actions.length > 0 ? { actions } : {}),
        },
      },
    ],
  };
}

export function renderNotificationBody(
  subscription: Pick<NotificationSubscriptionRecord, "format">,
  event: CanonicalOutboundEvent,
): string {
  if (subscription.format === "teams") {
    return JSON.stringify(renderTeamsAdaptiveCard(event));
  }
  return JSON.stringify(buildNotificationEnvelope(event));
}

// ---------------------------------------------------------------------------
// Canonical event summaries (compact, redacted, never prompts or full outputs)
// ---------------------------------------------------------------------------

export interface OutboundDataOptions {
  redactText?: (text: string) => string;
  controlPlaneUrl?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function truncate(text: string, max = 280): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function safeString(
  value: unknown,
  redact: (text: string) => string,
  max = 280,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return truncate(redact(trimmed), max);
}

function classifyErrorSummary(
  errorCode: unknown,
  errorMessage: unknown,
  redact: (text: string) => string,
): string | undefined {
  const code = typeof errorCode === "string" ? errorCode : "";
  const message = typeof errorMessage === "string" ? redact(errorMessage).trim() : "";
  // Keep only a bounded, classified summary — never stack traces or raw output.
  const firstLine = message.split(/\r?\n/)[0] ?? "";
  const summary = truncate(firstLine, 200);
  if (code && summary) return `${code}: ${summary}`;
  if (code) return code;
  return summary || undefined;
}

function eventUrl(base: string | undefined, path: string, id: string | undefined): string | undefined {
  if (!base || !id) return undefined;
  const root = base.replace(/\/+$/, "");
  return `${root}${path}${encodeURIComponent(id)}`;
}

export function buildOutboundEventData(
  type: NotificationEventType,
  payload: unknown,
  options: OutboundDataOptions = {},
): Record<string, unknown> {
  const redact = options.redactText ?? ((text: string) => text);
  const p = asRecord(payload);
  const factoryId = typeof p.factoryId === "string" ? p.factoryId : undefined;

  switch (type) {
    case "run_updated": {
      const runId = typeof p.id === "string" ? p.id : typeof p.runId === "string" ? p.runId : undefined;
      const usage = asRecord(p.usage);
      const git = asRecord(p.gitOutcome);
      const prUrl = typeof git.prUrl === "string" ? git.prUrl : typeof p.prUrl === "string" ? p.prUrl : undefined;
      const prRefs = Array.isArray(p.prRefs) ? (p.prRefs as unknown[]).slice(0, 5) : undefined;
      const tokens =
        (typeof usage.inputTokens === "number" ? usage.inputTokens : 0) +
        (typeof usage.outputTokens === "number" ? usage.outputTokens : 0);
      const data: Record<string, unknown> = {
        ...(runId ? { runId } : {}),
        kind: p.blueprintRunId ? "blueprint" : "agent",
        ...(safeString(p.title, redact, 160) ? { title: safeString(p.title, redact, 160) } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(typeof p.blueprintRunId === "string" ? { taskId: p.blueprintRunId } : {}),
        ...(typeof p.taskKey === "string" ? { taskKey: p.taskKey } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(prUrl ? { prUrl } : {}),
        ...(prRefs && prRefs.length > 0 ? { prRefs } : {}),
        ...(typeof usage.costUsd === "number" ? { costUsd: usage.costUsd } : {}),
        ...(tokens > 0 ? { tokens } : {}),
        ...(classifyErrorSummary(p.errorCode, p.errorMessage, redact)
          ? { errorSummary: classifyErrorSummary(p.errorCode, p.errorMessage, redact) }
          : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", runId) ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", runId) } : {}),
      };
      return data;
    }
    case "task_updated": {
      const taskId = typeof p.id === "string" ? p.id : typeof p.taskId === "string" ? p.taskId : undefined;
      const linked = Array.isArray(p.linkedRunIds) ? (p.linkedRunIds as string[]) : [];
      const prRefs = Array.isArray(p.prRefs) ? p.prRefs : [];
      return {
        ...(taskId ? { taskId } : {}),
        ...(typeof p.taskKey === "string" ? { taskKey: p.taskKey } : {}),
        ...(safeString(p.title, redact, 160) ? { title: safeString(p.title, redact, 160) } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(typeof p.priority === "string" ? { priority: p.priority } : {}),
        ...(linked.length > 0 ? { linkedRunIds: linked.slice(0, 10) } : {}),
        ...(prRefs.length > 0 ? { prRefs: prRefs.slice(0, 5) } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/?task=", taskId) ? { url: eventUrl(options.controlPlaneUrl, "/?task=", taskId) } : {}),
      };
    }
    case "gate_opened":
    case "gate_answered": {
      const gateId = typeof p.id === "string" ? p.id : undefined;
      const responseAnswer = safeString(p.responseAnswer, redact, 200);
      return {
        ...(gateId ? { gateId } : {}),
        ...(safeString(p.gateName, redact, 160) ? { gateName: safeString(p.gateName, redact, 160) } : {}),
        ...(typeof p.blueprintRunId === "string" ? { taskId: p.blueprintRunId } : {}),
        ...(safeString(p.prompt, redact, 280) ? { question: safeString(p.prompt, redact, 280) } : {}),
        ...(type === "gate_answered" && typeof p.answeredBy === "string" ? { answeredBy: p.answeredBy } : {}),
        ...(type === "gate_answered" && responseAnswer ? { responseAnswer } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/?gate=", gateId) ? { url: eventUrl(options.controlPlaneUrl, "/?gate=", gateId) } : {}),
      };
    }
    case "question_opened":
    case "question_answered": {
      const questionId = typeof p.id === "string" ? p.id : undefined;
      const questions = Array.isArray(p.questions) ? p.questions : [];
      const firstQuestion = asRecord(questions[0]);
      const questionText = safeString(firstQuestion.question, redact, 280);
      const answers = Array.isArray(p.answers) ? p.answers : [];
      const firstAnswer = asRecord(answers[0]);
      const answerText = safeString(firstAnswer.text, redact, 200);
      return {
        ...(questionId ? { questionId } : {}),
        ...(typeof p.runId === "string" ? { runId: p.runId } : {}),
        ...(questionText ? { text: questionText } : {}),
        ...(type === "question_answered" && answerText ? { answer: answerText } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", typeof p.runId === "string" ? p.runId : undefined)
          ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", typeof p.runId === "string" ? p.runId : undefined) }
          : {}),
      };
    }
    case "blueprint_run_created":
    case "blueprint_run_updated": {
      const id = typeof p.id === "string" ? p.id : undefined;
      return {
        ...(id ? { id } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(typeof p.version === "number" ? { version: p.version } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", id) ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", id) } : {}),
      };
    }
    case "library_document_updated": {
      const id = typeof p.id === "string" ? p.id : undefined;
      return {
        ...(id ? { id } : {}),
        ...(safeString(p.path, redact, 240) ? { path: safeString(p.path, redact, 240) } : {}),
        ...(typeof p.version === "number" ? { version: p.version } : {}),
        ...(typeof p.action === "string" ? { action: p.action } : {}),
        ...(factoryId ? { factoryId } : {}),
      };
    }
    case "factory_updated": {
      const id = typeof p.id === "string" ? p.id : factoryId;
      return {
        ...(id ? { id } : {}),
        ...(safeString(p.name, redact, 160) ? { name: safeString(p.name, redact, 160) } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(typeof p.version === "number" ? { version: p.version } : {}),
      };
    }
    case "scores_updated": {
      const scores = Array.isArray(payload) ? payload : [];
      return {
        ...(factoryId ? { factoryId } : {}),
        count: scores.length,
        ...(typeof p.runId === "string" ? { runId: p.runId } : {}),
      };
    }
    case "notification.test":
      return {
        message: "Test notification from DeepFactory",
        ...(factoryId ? { factoryId } : {}),
      };
    default:
      return {};
  }
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export type WebhookFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface WebhookEventDispatcherOptions {
  stateStore: StateStore;
  secretStore?: NotificationSecretStore;
  decryptSecret?: (subscriptionId: string, ciphertext: string) => string | null;
  allowPrivateTargets?: boolean;
  fetchImpl?: WebhookFetchLike;
  now?: () => Date;
  resolveHost?: HostResolver;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: readonly number[];
  redactText?: (text: string) => string;
  controlPlaneUrl?: string;
  createId?: () => string;
}

export function redactWebhookUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}${url.search ? "?[REDACTED]" : ""}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

export function sanitizeDeliveryError(
  error: unknown,
  context: { secret?: string | null; url?: string; redactText?: (text: string) => string } = {},
): string {
  let text =
    error instanceof Error
      ? error.name === "TimeoutError" || error.name === "AbortError"
        ? "Request timed out"
        : `${error.message}`
      : String(error);
  if (context.url) {
    const redactedUrl = redactWebhookUrl(context.url);
    text = text.split(context.url).join(redactedUrl);
    try {
      const parsed = new URL(context.url);
      if (parsed.search) text = text.split(parsed.search).join("?[REDACTED]");
      if (context.secret) text = text.split(context.secret).join("[REDACTED]");
    } catch {
      // ignore malformed URL
    }
  }
  if (context.secret) text = text.split(context.secret).join("[REDACTED]");
  text = context.redactText ? context.redactText(text) : text;
  text = text.replace(/(https?:\/\/[^\s)'"]+)/g, (match) => redactWebhookUrl(match));
  return truncate(text, 500);
}

function nextBackoffMs(attempt: number, backoffs: readonly number[]): number | undefined {
  if (attempt <= 0) return undefined;
  return backoffs[attempt - 1];
}

export class WebhookEventDispatcher implements EventWebhookDispatcherPort {
  readonly id = "outbound-webhook-dispatcher";
  private readonly stateStore: StateStore;
  private readonly secretStore?: NotificationSecretStore;
  private readonly decryptSecretFn?: (subscriptionId: string, ciphertext: string) => string | null;
  private readonly allowPrivateTargets: boolean;
  private readonly fetchImpl: WebhookFetchLike;
  private readonly now: () => Date;
  private readonly resolveHost?: HostResolver;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: readonly number[];
  private readonly redactText: (text: string) => string;
  private readonly controlPlaneUrl?: string;
  private readonly createId: () => string;

  constructor(options: WebhookEventDispatcherOptions) {
    this.stateStore = options.stateStore;
    this.secretStore = options.secretStore;
    this.decryptSecretFn = options.decryptSecret;
    this.allowPrivateTargets = options.allowPrivateTargets === true;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.resolveHost = options.resolveHost;
    this.timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? WEBHOOK_MAX_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? WEBHOOK_RETRY_BACKOFF_MS;
    this.redactText = options.redactText ?? ((text) => text);
    this.controlPlaneUrl = options.controlPlaneUrl;
    this.createId = options.createId ?? (() => randomUUID().replaceAll("-", ""));
  }

  private decrypt(subscription: NotificationSubscriptionRecord): string | null {
    if (!subscription.secretCiphertext) return null;
    if (this.decryptSecretFn) {
      return this.decryptSecretFn(subscription.id, subscription.secretCiphertext);
    }
    return this.secretStore?.decryptSecret(subscription.id, subscription.secretCiphertext) ?? null;
  }

  /**
   * Captures canonical events: matches enabled subscriptions for the event's Factory and event
   * type, renders the destination-specific redacted body, and enqueues one delivery per match.
   * Test-send events (`notification.test`) bypass matching and are enqueued explicitly.
   */
  async enqueue(events: CanonicalOutboundEvent[]): Promise<void> {
    for (const event of events) {
      if (event.type === "notification.test") continue;
      if (!isSubscribableEventType(event.type)) continue;
      const subscriptions = await this.stateStore.listNotificationSubscriptions(event.factoryId);
      for (const subscription of subscriptions) {
        if (!subscription.enabled) continue;
        if (!matchesNotificationEvent(subscription.events, event.type)) continue;
        const payloadJson = renderNotificationBody(subscription, event);
        await this.stateStore.enqueueNotificationDelivery({
          id: `ndlv_${this.createId()}`,
          subscriptionId: subscription.id,
          factoryId: subscription.factoryId,
          eventId: event.id,
          eventType: event.type,
          payloadJson,
          status: "pending",
          attempt: 0,
          createdAt: event.occurredAt,
        });
      }
    }
  }

  /** Enqueues a synthetic test event for one subscription (bypassing event matching). */
  async enqueueTestDelivery(subscriptionId: string): Promise<NotificationDeliveryRecord> {
    const subscription = await this.stateStore.getNotificationSubscription(subscriptionId);
    if (!subscription) throw new NotificationValidationError("Subscription not found.", "NOT_FOUND");
    const now = this.now();
    const sequence = this.stateStore.nextNotificationSequence
      ? await this.stateStore.nextNotificationSequence(subscription.factoryId)
      : 1;
    const event: CanonicalOutboundEvent = {
      id: `evt_${this.createId()}`,
      type: "notification.test",
      occurredAt: now.toISOString(),
      factoryId: subscription.factoryId,
      sequence,
      data: buildOutboundEventData(
        "notification.test",
        { factoryId: subscription.factoryId },
        { redactText: this.redactText, controlPlaneUrl: this.controlPlaneUrl },
      ),
    };
    const payloadJson = renderNotificationBody(subscription, event);
    return this.stateStore.enqueueNotificationDelivery({
      id: `ndlv_${this.createId()}`,
      subscriptionId: subscription.id,
      factoryId: subscription.factoryId,
      eventId: event.id,
      eventType: event.type,
      payloadJson,
      status: "pending",
      attempt: 0,
      createdAt: now.toISOString(),
    });
  }

  /** Sends a test delivery immediately (still through the same outbox/retry machinery). */
  async sendTest(subscriptionId: string): Promise<NotificationDeliveryRecord> {
    const enqueued = await this.enqueueTestDelivery(subscriptionId);
    const now = this.now();
    const claimed = await this.stateStore.claimDueNotificationDeliveries(now.toISOString(), 100);
    // Deliver everything this call claimed so no row is left in 'delivering', then return the test row.
    for (const row of claimed) {
      await this.deliverRecord(row, now);
    }
    return (await this.stateStore.getNotificationDelivery(enqueued.id)) ?? enqueued;
  }

  async deliverDue(now: Date = this.now(), limit = 20): Promise<number> {
    const claimed = await this.stateStore.claimDueNotificationDeliveries(now.toISOString(), limit);
    for (const record of claimed) {
      await this.deliverRecord(record, now);
    }
    return claimed.length;
  }

  private async failDelivery(
    record: NotificationDeliveryRecord,
    input: {
      now: Date;
      httpStatus?: number | null;
      responseMs?: number | null;
      error: string;
      retryable: boolean;
    },
  ): Promise<void> {
    const attempt = record.attempt + 1;
    const retryable = input.retryable && attempt < this.maxAttempts;
    const backoff = retryable ? nextBackoffMs(attempt, this.backoffMs) : undefined;
    await this.stateStore.failNotificationDelivery(record.id, {
      attempt,
      status: retryable ? "failed" : "dead",
      httpStatus: input.httpStatus ?? null,
      error: truncate(input.error, 500),
      responseMs: input.responseMs ?? null,
      nextAttemptAt:
        retryable && backoff !== undefined
          ? new Date(input.now.getTime() + backoff).toISOString()
          : null,
    });
  }

  private async deliverRecord(record: NotificationDeliveryRecord, now: Date): Promise<void> {
    const subscription = await this.stateStore.getNotificationSubscription(record.subscriptionId);
    if (!subscription) {
      await this.failDelivery(record, {
        now,
        error: "Subscription no longer exists.",
        retryable: false,
      });
      return;
    }
    if (!subscription.enabled) {
      await this.failDelivery(record, {
        now,
        error: "Subscription is disabled.",
        retryable: false,
      });
      return;
    }

    let resolved: ResolvedNotificationUrl;
    let secret: string | null = null;
    try {
      resolved = await resolveNotificationUrl(subscription.url, {
        allowPrivateTargets: this.allowPrivateTargets,
        ...(this.resolveHost ? { resolveHost: this.resolveHost } : {}),
        allowUnresolvedHost: false,
      });
    } catch (err) {
      const message = sanitizeDeliveryError(err, {
        url: subscription.url,
        redactText: this.redactText,
      });
      await this.failDelivery(record, {
        now,
        error: message,
        // DNS lookups can fail transiently; blocked addresses are terminal.
        retryable: err instanceof NotificationDnsError,
      });
      return;
    }
    secret = this.decrypt(subscription);

    const body = record.payloadJson;
    const timestamp = Math.floor(now.getTime() / 1000);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": WEBHOOK_USER_AGENT,
      "x-deepfactory-event": record.eventType,
      "x-deepfactory-delivery": record.id,
      "x-deepfactory-timestamp": String(timestamp),
    };
    if (subscription.format !== "teams" && secret) {
      headers["x-deepfactory-signature"] = computeWebhookSignature(secret, body);
    }

    const startedAt = Date.now();
    try {
      const response = await this.fetchImpl(resolved.url.toString(), {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const responseMs = Date.now() - startedAt;
      if (response.ok) {
        await response.text().catch(() => "");
        await this.stateStore.completeNotificationDelivery(record.id, {
          httpStatus: response.status,
          responseMs,
          deliveredAt: now.toISOString(),
        });
        return;
      }
      const text = await response.text().catch(() => "");
      const snippet = text ? truncate(this.redactText(text.trim()), 200) : "";
      const error = sanitizeDeliveryError(
        `HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
        { secret, url: subscription.url, redactText: this.redactText },
      );
      await this.failDelivery(record, {
        now,
        httpStatus: response.status,
        responseMs,
        error,
        retryable: true,
      });
    } catch (err) {
      const responseMs = Date.now() - startedAt;
      const timedOut =
        err instanceof Error &&
        (err.name === "TimeoutError" ||
          err.name === "AbortError" ||
          /timed? out/i.test(err.message));
      const error = sanitizeDeliveryError(
        timedOut ? `Request timed out after ${this.timeoutMs}ms` : err,
        { secret, url: subscription.url, redactText: this.redactText },
      );
      await this.failDelivery(record, {
        now,
        responseMs,
        error,
        retryable: true,
      });
    }
  }
}

export function notificationKindLabel(kind: NotificationKind): string {
  if (kind === "t3code") return "T3 Code";
  if (kind === "teams") return "Teams";
  return "Generic";
}

export function defaultFormatForKind(kind: NotificationKind): NotificationFormat {
  return kind === "teams" ? "teams" : kind;
}

export function defaultEventsForKind(kind: NotificationKind): string[] {
  return kind === "t3code" ? [...DEFAULT_T3CODE_EVENTS] : [...NOTIFICATION_EVENT_TYPES];
}

// Keep this helper referenced for future renderers and tests.
export function isKnownNotificationFormat(format: string): format is NotificationFormat {
  return format === "t3code" || format === "teams" || format === "generic";
}

/** Port-named alias for the core dispatcher implementation. */
export { WebhookEventDispatcher as EventWebhookDispatcher };
