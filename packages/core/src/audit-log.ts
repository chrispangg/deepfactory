import type {
  AuditEventInput,
  AuditEventListFilter,
  AuditEventRecord,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import { REDACTED_PLACEHOLDER, SecretRedactor } from "./auth-guardrails.ts";

const SENSITIVE_AUDIT_KEY =
  /(password|passcode|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|credential|signature|hash|otp)/i;
const MAX_AUDIT_STRING = 512;
const MAX_AUDIT_DEPTH = 5;
const MAX_AUDIT_ENTRIES = 50;

const TOKEN_REDACTOR = new SecretRedactor();

function redactAuditString(value: string): string {
  const sliced = value.length > MAX_AUDIT_STRING ? `${value.slice(0, MAX_AUDIT_STRING)}…` : value;
  return TOKEN_REDACTOR.redactString(sliced)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b(df_pat_|df_inv_|whsec_|sk-)[A-Za-z0-9_-]{4,}/g, REDACTED_PLACEHOLDER);
}

function sanitizeAuditValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactAuditString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_AUDIT_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    return value.slice(0, MAX_AUDIT_ENTRIES).map((item) => sanitizeAuditValue(item, depth + 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_AUDIT_ENTRIES)) {
      if (SENSITIVE_AUDIT_KEY.test(key)) {
        out[key] = REDACTED_PLACEHOLDER;
      } else {
        out[key] = sanitizeAuditValue(entry, depth + 1, seen);
      }
    }
    return out;
  }
  return String(value);
}

/** Redacts secrets and sensitive keys from audit metadata before persistence or display. */
export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!metadata) return {};
  const cleaned = sanitizeAuditValue(metadata, 0, new WeakSet<object>());
  return cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : {};
}

/** Removes sensitive values from a single audit event record. */
export function sanitizeAuditEvent(event: AuditEventRecord): AuditEventRecord {
  return {
    ...event,
    ...(event.actorName ? { actorName: redactAuditString(event.actorName) } : {}),
    ...(event.actorEmail ? { actorEmail: redactAuditString(event.actorEmail) } : {}),
    ...(event.userAgent ? { userAgent: redactAuditString(event.userAgent) } : {}),
    metadata: sanitizeAuditMetadata(event.metadata),
  };
}

/**
 * Appends a sanitized audit event. Audit failures never break the caller's request.
 */
export async function recordAuditEvent(
  stateStore: Pick<StateStore, "appendAuditEvent">,
  input: AuditEventInput,
): Promise<AuditEventRecord | null> {
  const sanitized: AuditEventInput = {
    ...input,
    ...(input.metadata ? { metadata: sanitizeAuditMetadata(input.metadata) } : {}),
    ...(input.actorName ? { actorName: redactAuditString(input.actorName) } : {}),
    ...(input.actorEmail ? { actorEmail: redactAuditString(input.actorEmail) } : {}),
    ...(input.userAgent ? { userAgent: redactAuditString(input.userAgent) } : {}),
  };
  try {
    return await stateStore.appendAuditEvent(sanitized);
  } catch (err) {
    console.warn(
      `[audit] failed to record ${input.action}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export function queryAuditEvents(
  stateStore: Pick<StateStore, "listAuditEvents">,
  filter: AuditEventListFilter,
): Promise<AuditEventRecord[]> {
  return stateStore.listAuditEvents(filter);
}
