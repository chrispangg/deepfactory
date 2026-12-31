/**
 * Opaque keyset cursor for deterministic list pagination.
 *
 * Tokens are base64url-encoded JSON containing only the sort columns the server
 * uses for that list (`updatedAt`/`createdAt`/`path` plus `id`). They are not
 * signed: clients must treat them as opaque, and the server validates shape and
 * rejects malformed tokens with 400.
 */
export interface PageCursor {
  id: string;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string;
  path?: string;
}

const CURSOR_STRING_FIELDS = ["id", "createdAt", "updatedAt", "startedAt", "path"] as const;

export function encodePageCursor(cursor: PageCursor): string {
  const payload: Record<string, string> = { id: cursor.id };
  for (const field of CURSOR_STRING_FIELDS) {
    if (field === "id") continue;
    const value = cursor[field];
    if (value !== undefined) payload[field] = value;
  }
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePageCursor(token: string): PageCursor | null {
  if (!token || token.length > 1024) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (!(CURSOR_STRING_FIELDS as readonly string[]).includes(key)) return null;
    if (typeof value !== "string" || value.length === 0 || value.length > 512) return null;
  }
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  return {
    id: raw.id,
    ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.path === "string" ? { path: raw.path } : {}),
  };
}
