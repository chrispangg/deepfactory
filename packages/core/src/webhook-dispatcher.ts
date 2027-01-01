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

const SUMMARY_MAX_CHARS = 300;

const STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  paused_on_gate: "Paused on gate",
  waiting_on_gate: "Waiting on gate",
  succeeded: "Succeeded",
  completed: "Completed",
  failed: "Failed",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
  in_progress: "In progress",
  needs_you: "Needs you",
  in_review: "In review",
  done: "Done",
  open: "Open",
  answered: "Answered",
  expired: "Expired",
  active: "Active",
  paused: "Paused",
  archived: "Archived",
  created: "Created",
  updated: "Updated",
  deleted: "Deleted",
  rolled_back: "Rolled back",
};

function statusLabelFor(status: unknown): string | undefined {
  if (typeof status !== "string") return undefined;
  const key = status.trim();
  if (!key) return undefined;
  return (
    STATUS_LABELS[key] ??
    key.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
  );
}

function formatCostUsd(value: number): string {
  return `$${value.toFixed(value >= 1 ? 2 : 3)}`;
}

function headlineForEvent(event: CanonicalOutboundEvent): string {
  const d = event.data;
  if (typeof d.summary === "string" && d.summary.trim()) return d.summary;
  const status = typeof d.status === "string" ? d.status : undefined;
  switch (event.type) {
    case "run_updated":
      return `Run ${status ?? "updated"}${typeof d.title === "string" ? `: ${d.title}` : ""}`;
    case "blueprint_run_created":
      return "Blueprint run created";
    case "blueprint_run_updated":
      return `Blueprint run ${status ?? "updated"}`;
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

function teamsPrFact(d: Record<string, unknown>): string | undefined {
  if (typeof d.prUrl === "string" && d.prUrl) {
    const number = typeof d.prNumber === "number" ? `PR #${d.prNumber} · ` : "";
    return `${number}${d.prUrl}`;
  }
  if (Array.isArray(d.prRefs)) {
    const parts = d.prRefs
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const ref = item as Record<string, unknown>;
        if (typeof ref.url !== "string" || !ref.url) return null;
        const number = typeof ref.number === "number" ? `#${ref.number} ` : "";
        return `${number}${ref.url}`;
      })
      .filter((value): value is string => Boolean(value));
    return parts.length > 0 ? parts.slice(0, 3).join(", ") : undefined;
  }
  return undefined;
}

export function renderTeamsAdaptiveCard(event: CanonicalOutboundEvent): Record<string, unknown> {
  const d = event.data;
  const facts: Array<{ title: string; value: string }> = [];
  const addFact = (title: string, value: unknown) => {
    if (Array.isArray(value)) return;
    const formatted = formatValue(value);
    if (formatted) facts.push({ title, value: formatted });
  };
  addFact("Event", event.type);
  addFact("Action", d.action);
  addFact("Factory", event.factoryId);
  addFact("Run", d.runId);
  addFact("Task", d.taskKey ?? d.taskId ?? d.blueprintRunId);
  addFact("Title", d.title ?? d.name ?? d.path);
  addFact("Status", d.statusLabel ?? d.status);
  addFact("Previous status", d.previousStatus ?? d.previousTaskStatus);
  addFact("Worker", d.workerName);
  addFact("Stage", d.stage ?? d.stageName);
  addFact("Harness", d.harness ?? d.harnessType);
  addFact("Model", d.model);
  addFact("Branch", d.branchName ?? d.prBranchName);
  addFact("Head SHA", d.headSha ?? d.prHeadSha);
  addFact("PR", teamsPrFact(d));
  addFact("Gate", d.gateName);
  addFact("Question", d.question ?? d.text);
  addFact("Answer", d.answer ?? d.responseAnswer);
  addFact("Answered by", d.answeredBy);
  addFact("Files", d.filesChanged);
  addFact("Diff", diffFact(d));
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
          : event.type === "gate_opened" || event.type === "question_opened"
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

function diffFact(d: Record<string, unknown>): string | undefined {
  const insertions = typeof d.insertions === "number" ? d.insertions : undefined;
  const deletions = typeof d.deletions === "number" ? d.deletions : undefined;
  if (insertions === undefined && deletions === undefined) return undefined;
  return `+${insertions ?? 0} / -${deletions ?? 0}`;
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

export interface OutboundEventContext {
  /** Previous status for run_updated / task_updated transitions. */
  previousStatus?: string;
  previousTaskStatus?: string;
  taskKey?: string;
  taskId?: string;
  blueprintRunId?: string;
  runId?: string;
  factoryId?: string;
}

export interface OutboundDataOptions {
  redactText?: (text: string) => string;
  controlPlaneUrl?: string;
  context?: OutboundEventContext;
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

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function durationBetween(startedAt: unknown, finishedAt: unknown): number | undefined {
  if (typeof startedAt !== "string" || typeof finishedAt !== "string") return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}

function composeSummary(redact: (text: string) => string, text: string): string {
  return truncate(redact(text.replace(/\s+/g, " ").trim()), SUMMARY_MAX_CHARS);
}

function sanitizePrRefs(
  value: unknown,
  redact: (text: string) => string,
  max = 5,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const item of value.slice(0, max)) {
    const ref = asRecord(item);
    const url = safeString(ref.url, redact, 500);
    if (!url) continue;
    const repo = safeString(ref.repo, redact, 120);
    const title = safeString(ref.title, redact, 200);
    out.push({
      url,
      ...(typeof ref.number === "number" && Number.isFinite(ref.number) ? { number: ref.number } : {}),
      ...(repo ? { repo } : {}),
      ...(title ? { title } : {}),
      ...(typeof ref.state === "string" ? { state: ref.state } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function safeStringList(
  value: unknown,
  redact: (text: string) => string,
  maxItems: number,
  maxChars: number,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const safe = safeString(item, redact, maxChars);
    if (safe) out.push(safe);
  }
  return out.length > 0 ? out : undefined;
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
  if (code && summary) return truncate(`${code}: ${summary}`, 200);
  if (code) return truncate(code, 200);
  return summary || undefined;
}

function eventUrl(base: string | undefined, path: string, id: string | undefined): string | undefined {
  if (!base || !id) return undefined;
  const root = base.replace(/\/+$/, "");
  return `${root}${path}${encodeURIComponent(id)}`;
}

function runActionForStatus(status: string | undefined): string {
  switch (status) {
    case "queued":
      return "run.queued";
    case "running":
      return "run.started";
    case "paused_on_gate":
      return "run.paused";
    case "cancelling":
      return "run.cancelling";
    case "succeeded":
      return "run.completed";
    case "failed":
      return "run.failed";
    case "cancelled":
      return "run.cancelled";
    default:
      return "run.updated";
  }
}

function libraryActionFor(operation: string | undefined): string {
  switch (operation) {
    case "created":
      return "library.created";
    case "rolled_back":
      return "library.rolled_back";
    case "deleted":
      return "library.deleted";
    default:
      return "library.updated";
  }
}

export function buildOutboundEventData(
  type: NotificationEventType,
  payload: unknown,
  options: OutboundDataOptions = {},
): Record<string, unknown> {
  const redact = options.redactText ?? ((text: string) => text);
  const context = options.context ?? {};
  const p = asRecord(payload);
  const factoryId =
    typeof p.factoryId === "string" && p.factoryId
      ? p.factoryId
      : typeof context.factoryId === "string"
        ? context.factoryId
        : undefined;
  const previousStatus =
    typeof p.previousStatus === "string"
      ? p.previousStatus
      : typeof context.previousStatus === "string"
        ? context.previousStatus
        : typeof context.previousTaskStatus === "string"
          ? context.previousTaskStatus
          : undefined;

  switch (type) {
    case "run_updated": {
      const runId =
        typeof p.id === "string"
          ? p.id
          : typeof p.runId === "string"
            ? p.runId
            : typeof context.runId === "string"
              ? context.runId
              : undefined;
      const blueprintRunId =
        typeof p.blueprintRunId === "string"
          ? p.blueprintRunId
          : typeof context.blueprintRunId === "string"
            ? context.blueprintRunId
            : undefined;
      const usage = asRecord(p.usage);
      const git = asRecord(p.gitOutcome);
      const prUrl =
        typeof git.prUrl === "string"
          ? safeString(git.prUrl, redact, 500)
          : typeof p.prUrl === "string"
            ? safeString(p.prUrl, redact, 500)
            : undefined;
      const prNumber =
        finiteNumber(git.prNumber) ?? finiteNumber(p.prNumber);
      const prTitle = safeString(p.prTitle ?? p.title, redact, 200);
      const prHeadSha =
        safeString(git.headSha, redact, 80) ?? safeString(p.headSha, redact, 80);
      const branchName =
        safeString(git.branchName, redact, 200) ?? safeString(p.branchName, redact, 200);
      const filesChanged = finiteNumber(git.filesChanged);
      const insertions = finiteNumber(git.insertions);
      const deletions = finiteNumber(git.deletions);
      const costUsd = finiteNumber(usage.costUsd);
      const inputTokens = finiteNumber(usage.inputTokens) ?? 0;
      const outputTokens = finiteNumber(usage.outputTokens) ?? 0;
      const tokens = inputTokens + outputTokens;
      const prRefs = sanitizePrRefs(p.prRefs ?? git.prRefs, redact);
      const taskKey =
        safeString(p.taskKey, redact, 80) ??
        (typeof context.taskKey === "string" ? context.taskKey : undefined);
      const title = safeString(p.title, redact, 160);
      const status = typeof p.status === "string" ? p.status : undefined;
      const action = runActionForStatus(status);
      const startedAt = typeof p.startedAt === "string" ? p.startedAt : undefined;
      const finishedAt = typeof p.finishedAt === "string" ? p.finishedAt : undefined;
      const durationMs =
        finiteNumber(p.durationMs) ?? durationBetween(startedAt, finishedAt);
      const errorCode = safeString(p.errorCode, redact, 120);
      const errorSummary = classifyErrorSummary(p.errorCode, p.errorMessage, redact);
      const workerName = safeString(p.workerName, redact, 120);
      const stageName = safeString(p.stageName, redact, 120);
      const harness =
        safeString(p.harness ?? p.harnessType, redact, 80);
      const model = safeString(p.model, redact, 160);
      const detailParts: string[] = [];
      if (prNumber !== undefined) detailParts.push(`PR #${prNumber}`);
      else if (prUrl) detailParts.push("PR");
      if (prRefs && prRefs.length > 0 && prNumber === undefined && !prUrl) {
        detailParts.push(`${prRefs.length} PR${prRefs.length === 1 ? "" : "s"}`);
      }
      if (costUsd !== undefined && costUsd > 0) detailParts.push(formatCostUsd(costUsd));
      const summary = composeSummary(
        redact,
        `Run ${runId ?? "unknown"} ${status ?? "updated"}${title ? `: ${title}` : ""}${
          detailParts.length > 0 ? ` (${detailParts.join(", ")})` : ""
        }`,
      );
      return {
        ...(runId ? { runId } : {}),
        kind: blueprintRunId ? "blueprint" : "agent",
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
        ...(previousStatus ? { previousStatus } : {}),
        ...(statusLabelFor(status) ? { statusLabel: statusLabelFor(status) } : {}),
        action,
        summary,
        ...(blueprintRunId ? { taskId: blueprintRunId, blueprintRunId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(workerName ? { workerName } : {}),
        ...(stageName ? { stageName } : {}),
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(prUrl ? { prUrl } : {}),
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prTitle && (prUrl || prNumber !== undefined || (prRefs && prRefs.length > 0))
          ? { prTitle }
          : {}),
        ...(prHeadSha ? { prHeadSha, headSha: prHeadSha } : {}),
        ...(branchName ? { branchName, prBranchName: branchName } : {}),
        ...(prRefs && prRefs.length > 0 ? { prRefs } : {}),
        ...(filesChanged !== undefined ? { filesChanged } : {}),
        ...(insertions !== undefined ? { insertions } : {}),
        ...(deletions !== undefined ? { deletions } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(tokens > 0 ? { tokens } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorSummary ? { errorSummary } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", runId)
          ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", runId) }
          : {}),
      };
    }
    case "task_updated": {
      const taskId =
        typeof p.id === "string"
          ? p.id
          : typeof p.taskId === "string"
            ? p.taskId
            : typeof context.taskId === "string"
              ? context.taskId
              : undefined;
      const taskKey =
        safeString(p.taskKey, redact, 80) ??
        (typeof context.taskKey === "string" ? context.taskKey : undefined);
      const linked = Array.isArray(p.linkedRunIds) ? (p.linkedRunIds as unknown[]) : [];
      const linkedRunIds = linked
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .slice(0, 10);
      const prRefs = sanitizePrRefs(p.prRefs, redact);
      const title = safeString(p.title, redact, 160);
      const status = typeof p.status === "string" ? p.status : undefined;
      const priority = typeof p.priority === "string" ? p.priority : undefined;
      const tags = safeStringList(p.tags, redact, 10, 60);
      const rawAction = typeof p.action === "string" ? p.action : undefined;
      let action = "task.updated";
      if (rawAction === "deleted") action = "task.deleted";
      else if (rawAction === "created" || previousStatus === undefined) action = "task.created";
      else if (status !== undefined && previousStatus !== status) action = "task.status_changed";
      const transition =
        rawAction === "deleted"
          ? undefined
          : previousStatus !== undefined && status !== undefined
            ? `${previousStatus}->${status}`
            : status !== undefined
              ? `new->${status}`
              : undefined;
      const key = taskKey ?? taskId ?? "unknown";
      let summaryText: string;
      if (action === "task.deleted") {
        summaryText = `Task ${key} deleted`;
      } else if (action === "task.created") {
        summaryText = `Task ${key} created${title ? `: ${title}` : ""}${
          status && status !== "queued" ? ` (${status})` : ""
        }`;
      } else if (action === "task.status_changed") {
        summaryText = `Task ${key} moved to ${status ?? "updated"}`;
      } else {
        summaryText = `Task ${key} updated${status ? ` (${status})` : ""}`;
      }
      const summary = composeSummary(redact, summaryText);
      return {
        ...(taskId ? { taskId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
        ...(previousStatus ? { previousStatus } : {}),
        ...(transition ? { transition } : {}),
        ...(statusLabelFor(status) ? { statusLabel: statusLabelFor(status) } : {}),
        ...(priority ? { priority } : {}),
        ...(tags ? { tags } : {}),
        action,
        summary,
        ...(linkedRunIds.length > 0 ? { linkedRunIds } : {}),
        ...(prRefs ? { prRefs } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/?task=", taskId)
          ? { url: eventUrl(options.controlPlaneUrl, "/?task=", taskId) }
          : {}),
      };
    }
    case "gate_opened":
    case "gate_answered": {
      const gateId = typeof p.id === "string" ? p.id : undefined;
      const gateName = safeString(p.gateName, redact, 160);
      const blueprintRunId =
        typeof p.blueprintRunId === "string"
          ? p.blueprintRunId
          : typeof context.blueprintRunId === "string"
            ? context.blueprintRunId
            : undefined;
      const runId =
        typeof p.runId === "string"
          ? p.runId
          : typeof context.runId === "string"
            ? context.runId
            : undefined;
      const stage = safeString(p.stageName ?? p.stage, redact, 120);
      const question = safeString(p.prompt ?? p.question, redact, 280);
      const responseAnswer = safeString(p.responseAnswer, redact, 200);
      const answeredBy = safeString(p.answeredBy, redact, 120);
      const taskKey =
        typeof p.taskKey === "string"
          ? safeString(p.taskKey, redact, 80)
          : typeof context.taskKey === "string"
            ? context.taskKey
            : undefined;
      const status = type === "gate_opened" ? "open" : "answered";
      const action = type === "gate_opened" ? "gate.opened" : "gate.answered";
      const summary = composeSummary(
        redact,
        type === "gate_opened"
          ? `${p.kind === "question" ? "Question gate" : "Gate approval"}${
              gateName ? ` "${gateName}"` : ""
            } opened${blueprintRunId ? ` on Blueprint run ${blueprintRunId}` : ""}${
              stage ? ` (${stage})` : ""
            }${question ? `: ${question}` : ""}`
          : `Gate ${gateName ?? "Gate"} answered${answeredBy ? ` by ${answeredBy}` : ""}${
              responseAnswer ? `: ${responseAnswer}` : ""
            }`,
      );
      return {
        ...(gateId ? { gateId } : {}),
        ...(gateName ? { gateName } : {}),
        ...(blueprintRunId ? { taskId: blueprintRunId, blueprintRunId } : {}),
        ...(runId ? { runId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(stage ? { stage } : {}),
        ...(typeof p.kind === "string" ? { kind: p.kind } : {}),
        ...(question ? { question } : {}),
        ...(type === "gate_answered" && answeredBy ? { answeredBy } : {}),
        ...(type === "gate_answered" && responseAnswer ? { responseAnswer } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(statusLabelFor(typeof p.status === "string" ? p.status : status)
          ? { statusLabel: statusLabelFor(typeof p.status === "string" ? p.status : status) }
          : {}),
        action,
        summary,
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/?gate=", gateId)
          ? { url: eventUrl(options.controlPlaneUrl, "/?gate=", gateId) }
          : {}),
      };
    }
    case "question_opened":
    case "question_answered": {
      const questionId = typeof p.id === "string" ? p.id : undefined;
      const questions = Array.isArray(p.questions) ? p.questions : [];
      const firstQuestion = asRecord(questions[0]);
      const questionText = safeString(
        firstQuestion.question ?? p.question ?? p.text,
        redact,
        280,
      );
      const answers = Array.isArray(p.answers) ? p.answers : [];
      const firstAnswer = asRecord(answers[0]);
      const answerText = safeString(firstAnswer.text ?? p.answer, redact, 200);
      const runId =
        typeof p.runId === "string"
          ? p.runId
          : typeof context.runId === "string"
            ? context.runId
            : undefined;
      const blueprintRunId =
        typeof p.blueprintRunId === "string"
          ? p.blueprintRunId
          : typeof context.blueprintRunId === "string"
            ? context.blueprintRunId
            : undefined;
      const taskKey =
        typeof p.taskKey === "string"
          ? safeString(p.taskKey, redact, 80)
          : typeof context.taskKey === "string"
            ? context.taskKey
            : undefined;
      const answeredBy = safeString(p.answeredBy, redact, 120);
      const action = type === "question_opened" ? "question.opened" : "question.answered";
      const summary = composeSummary(
        redact,
        type === "question_opened"
          ? `Question opened${runId ? ` on run ${runId}` : ""}${questionText ? `: ${questionText}` : ""}`
          : `Question answered${runId ? ` on run ${runId}` : ""}${answerText ? `: ${answerText}` : ""}`,
      );
      return {
        ...(questionId ? { questionId } : {}),
        ...(runId ? { runId } : {}),
        ...(blueprintRunId ? { blueprintRunId, taskId: blueprintRunId } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(questionText ? { text: questionText, question: questionText } : {}),
        ...(type === "question_answered" && answerText ? { answer: answerText } : {}),
        ...(type === "question_answered" && answeredBy ? { answeredBy } : {}),
        ...(typeof p.status === "string" ? { status: p.status } : {}),
        ...(statusLabelFor(p.status ?? (type === "question_opened" ? "open" : "answered"))
          ? {
              statusLabel: statusLabelFor(
                p.status ?? (type === "question_opened" ? "open" : "answered"),
              ),
            }
          : {}),
        action,
        summary,
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", runId)
          ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", runId) }
          : {}),
      };
    }
    case "blueprint_run_created":
    case "blueprint_run_updated": {
      const id =
        typeof p.id === "string"
          ? p.id
          : typeof context.blueprintRunId === "string"
            ? context.blueprintRunId
            : undefined;
      const status = typeof p.status === "string" ? p.status : undefined;
      const taskKey =
        safeString(p.taskKey, redact, 80) ??
        (typeof context.taskKey === "string" ? context.taskKey : undefined);
      const title = safeString(p.title, redact, 160);
      const action =
        type === "blueprint_run_created" ? "blueprint_run.created" : "blueprint_run.updated";
      const summary = composeSummary(
        redact,
        type === "blueprint_run_created"
          ? `Blueprint run ${id ?? "unknown"} created${taskKey ? ` for task ${taskKey}` : ""}${
              status ? ` (${status})` : ""
            }`
          : `Blueprint run ${id ?? "unknown"} updated${taskKey ? ` for task ${taskKey}` : ""}${
              previousStatus && status && previousStatus !== status
                ? `: ${previousStatus} -> ${status}`
                : status
                  ? `: ${status}`
                  : ""
            }`,
      );
      return {
        ...(id ? { id } : {}),
        ...(taskKey ? { taskKey } : {}),
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
        ...(previousStatus ? { previousStatus } : {}),
        ...(statusLabelFor(status) ? { statusLabel: statusLabelFor(status) } : {}),
        action,
        summary,
        ...(typeof p.version === "number" ? { version: p.version } : {}),
        ...(factoryId ? { factoryId } : {}),
        ...(eventUrl(options.controlPlaneUrl, "/chat?id=", id)
          ? { url: eventUrl(options.controlPlaneUrl, "/chat?id=", id) }
          : {}),
      };
    }
    case "library_document_updated": {
      const id = typeof p.id === "string" ? p.id : undefined;
      const path = safeString(p.path, redact, 240);
      const operation = typeof p.action === "string" ? p.action : undefined;
      const action = libraryActionFor(operation);
      const version = typeof p.version === "number" ? p.version : undefined;
      const targetVersion =
        typeof p.targetVersion === "number" ? p.targetVersion : undefined;
      const authorKind = typeof p.authorKind === "string" ? p.authorKind : undefined;
      const authorRunId = safeString(p.authorRunId, redact, 160);
      const summaryText =
        action === "library.created"
          ? `Library document ${path ?? "document"} created${version !== undefined ? ` (v${version})` : ""}`
          : action === "library.rolled_back"
            ? `Library document ${path ?? "document"} rolled back to v${targetVersion ?? version ?? "previous"}`
            : action === "library.deleted"
              ? `Library document ${path ?? "document"} deleted`
              : `Library document ${path ?? "document"} updated${
                  version !== undefined ? ` to v${version}` : ""
                }`;
      const summary = composeSummary(redact, summaryText);
      return {
        ...(id ? { id } : {}),
        ...(path ? { path } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(targetVersion !== undefined ? { targetVersion } : {}),
        ...(operation ? { operation } : {}),
        action,
        summary,
        ...(authorKind ? { authorKind } : {}),
        ...(authorRunId ? { authorRunId } : {}),
        ...(factoryId ? { factoryId } : {}),
      };
    }
    case "factory_updated": {
      const id = typeof p.id === "string" ? p.id : factoryId;
      const name = safeString(p.name, redact, 160);
      const status = typeof p.status === "string" ? p.status : undefined;
      const version = typeof p.version === "number" ? p.version : undefined;
      const action = "factory.updated";
      const summary = composeSummary(
        redact,
        `Factory ${name ?? id ?? "unknown"} updated${status ? ` (${status})` : ""}${
          version !== undefined ? ` v${version}` : ""
        }`,
      );
      return {
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
        ...(status ? { status } : {}),
        ...(statusLabelFor(status) ? { statusLabel: statusLabelFor(status) } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(factoryId ? { factoryId } : {}),
        action,
        summary,
      };
    }
    case "scores_updated": {
      const scores = Array.isArray(payload) ? payload : [];
      const runId =
        typeof p.runId === "string"
          ? p.runId
          : typeof context.runId === "string"
            ? context.runId
            : undefined;
      const blueprintRunId =
        typeof p.blueprintRunId === "string"
          ? p.blueprintRunId
          : typeof context.blueprintRunId === "string"
            ? context.blueprintRunId
            : undefined;
      const taskKey =
        typeof p.taskKey === "string"
          ? safeString(p.taskKey, redact, 80)
          : typeof context.taskKey === "string"
            ? context.taskKey
            : undefined;
      const count = scores.length;
      const action = "scores.updated";
      const summary = composeSummary(
        redact,
        `Scores updated: ${count} score${count === 1 ? "" : "s"} recorded${
          runId
            ? ` for run ${runId}`
            : blueprintRunId
              ? ` for Blueprint run ${blueprintRunId}`
              : ""
        }`,
      );
      return {
        ...(factoryId ? { factoryId } : {}),
        count,
        ...(runId ? { runId } : {}),
        ...(blueprintRunId ? { blueprintRunId, taskId: blueprintRunId } : {}),
        ...(taskKey ? { taskKey } : {}),
        action,
        summary,
      };
    }
    case "notification.test":
      return {
        message: "Test notification from DeepFactory",
        action: "notification.test",
        summary: "Test notification from DeepFactory",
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
