import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LibraryDocumentRecord, LibraryDocumentRevisionRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import {
  createRemoteContext,
  flagString,
  mutateWithIdempotency,
  parseIntegerFlag,
  printNextCommands,
  readBytesFileOrStdin,
  rejectBooleanValue,
  request,
  requestBytes,
  resolveFactory,
  retryCommandFrom,
  withJson,
  type Flags,
  type RemoteContext,
  type Repeated,
} from "./factory-cli-common.ts";
import { COMMAND } from "./names.ts";
import { emitMoreResultsNotice, parseCursorFlags } from "./pagination.ts";
import { providedIdempotencyKey, requireConfirmation } from "./safety.ts";
import { RefusedError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

const EXT_CONTENT_TYPES: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

function isTextualType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}

function inferContentType(path: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const dot = path.lastIndexOf(".");
  if (dot >= 0) {
    const ext = path.slice(dot).toLowerCase();
    if (EXT_CONTENT_TYPES[ext]) return EXT_CONTENT_TYPES[ext]!;
  }
  return "application/octet-stream";
}

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return !bytes.includes(0);
  } catch {
    return false;
  }
}

function writeBytes(io: CliIo, bytes: Uint8Array): void {
  if (io.stdoutBytes) {
    io.stdoutBytes(bytes);
    return;
  }
  io.stdout(new TextDecoder("utf-8").decode(bytes));
}

function writeOutputFile(path: string, bytes: Uint8Array): string {
  const destination = resolve(path);
  try {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  } catch (err) {
    throw new CliError(
      `Couldn't write '${cleanText(path)}': ${(err as Error).message}`,
      1,
      "bad_input",
    );
  }
  return destination;
}

function decodeDocumentContent(data: { content: string; encoding: string }): Uint8Array {
  return data.encoding === "base64"
    ? new Uint8Array(Buffer.from(data.content, "base64"))
    : new TextEncoder().encode(data.content);
}

async function resolveDocument(
  ctx: RemoteContext,
  factoryId: string,
  pathOrId: string,
): Promise<{ document: LibraryDocumentRecord; revision?: unknown; content?: string; encoding?: string }> {
  const query = pathOrId.startsWith("pdoc-") ? `id=${encodeURIComponent(pathOrId)}` : `path=${encodeURIComponent(pathOrId)}`;
  try {
    return await request<{
      document: LibraryDocumentRecord;
      revision?: unknown;
      content: string;
      encoding: string;
    }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/content?${query}`,
      { nextCommand: `${COMMAND} library list --factory ${factoryId}` },
    );
  } catch (err) {
    if (
      !pathOrId.startsWith("pdoc-") &&
      err instanceof RefusedError &&
      (err.status === 400 || err.status === 404)
    ) {
      try {
        return await request<{
          document: LibraryDocumentRecord;
          revision?: unknown;
          content: string;
          encoding: string;
        }>(
          ctx,
          `/api/v1/factories/${encodeURIComponent(factoryId)}/documents/content?id=${encodeURIComponent(pathOrId)}`,
          { nextCommand: `${COMMAND} library list --factory ${factoryId}` },
        );
      } catch {
        // Fall through to the original taxonomy/not-found error.
      }
    }
    throw err;
  }
}

async function libraryList(ctx: RemoteContext): Promise<number> {
  const { factory } = await resolveFactory(ctx);
  const prefix = flagString(ctx.flags, "prefix");
  if (ctx.flags.prefix === true || ctx.flags.prefix === "") {
    throw new CliError("--prefix needs a Library folder path like docs/ or plans/.", 1, "bad_input");
  }
  const cursor = parseCursorFlags(ctx.flags, 100, 200);
  const qs = new URLSearchParams();
  if (prefix) qs.set("prefix", prefix);
  if (cursor.limit !== undefined) qs.set("limit", String(cursor.limit));
  if (cursor.cursor) qs.set("cursor", cursor.cursor);
  const data = await request<{ documents?: LibraryDocumentRecord[]; nextCursor?: string }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}/documents${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} library list --factory ${factory.id}` },
  );
  const documents = data.documents ?? [];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(documents, null, 2)}\n`);
  } else if (documents.length === 0) {
    ctx.io.stdout(
      `No Library documents${prefix ? ` under ${prefix}` : ""}. Put one: ${COMMAND} library put <path> --factory ${factory.id} --content "<text>"\n`,
    );
  } else {
    for (const doc of documents) {
      ctx.io.stdout(
        `${doc.path}  v${doc.version}  ${doc.sizeBytes}B  ${doc.contentType}  updated=${doc.updatedAt}\n`,
      );
    }
  }
  emitMoreResultsNotice(ctx.io, ctx.flags, data.nextCursor, `${COMMAND} library list --factory ${factory.id}`);
  return 0;
}

async function libraryGet(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} library get <path> [--factory <id|name>] [--version n] [--raw] [--out <file>] [--json]`,
      1,
      "bad_input",
    );
  }
  const path = positional[0]!.trim();
  const { factory } = await resolveFactory(ctx);
  const version = parseIntegerFlag(ctx.flags, "version", { min: 1 });
  const out = flagString(ctx.flags, "out");
  if (ctx.flags.out === true || ctx.flags.out === "") {
    throw new CliError("--out needs a file path.", 1, "bad_input");
  }
  if (ctx.flags.raw !== undefined) rejectBooleanValue(ctx.flags, "raw");
  const raw = ctx.flags.raw === true;
  if (raw && withJson(ctx.flags)) {
    throw new CliError("Use either --raw or --json, not both.", 1, "bad_input");
  }
  const qs = new URLSearchParams({ path });
  if (version !== undefined) qs.set("version", String(version));
  if (raw) {
    qs.set("raw", "true");
    const response = await requestBytes(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factory.id)}/documents/content?${qs.toString()}`,
      { nextCommand: `${COMMAND} library list --factory ${factory.id}` },
    );
    if (out) {
      const saved = writeOutputFile(out, response.bytes);
      ctx.io.stdout(`Saved ${saved} (${response.bytes.byteLength} bytes)\n`);
    } else {
      writeBytes(ctx.io, response.bytes);
    }
    return 0;
  }
  const data = await request<{
    document: LibraryDocumentRecord;
    revision?: LibraryDocumentRevisionRecord;
    content: string;
    encoding: string;
  }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}/documents/content?${qs.toString()}`,
    { nextCommand: `${COMMAND} library list --factory ${factory.id}` },
  );
  if (out) {
    const saved = writeOutputFile(out, decodeDocumentContent(data));
    if (withJson(ctx.flags)) {
      ctx.io.stdout(`${JSON.stringify({ document: data.document, savedTo: saved }, null, 2)}\n`);
    } else {
      ctx.io.stdout(`Saved ${saved} (v${data.document.version}, etag=${data.document.etag})\n`);
    }
    return 0;
  }
  if (withJson(ctx.flags)) {
    ctx.io.stdout(
      `${JSON.stringify(
        { document: data.document, content: data.content, encoding: data.encoding },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (data.encoding !== "utf-8") {
    throw new CliError(
      `Document '${data.document.path}' is binary (${data.document.contentType}). Save it with --out <file> or inspect metadata with --json.`,
      1,
      "bad_input",
      { nextCommand: `${COMMAND} library get ${data.document.path} --out <file> --factory ${factory.id}` },
    );
  }
  ctx.io.stdout(data.content.endsWith("\n") ? data.content : `${data.content}\n`);
  return 0;
}

async function libraryPut(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} library put <path> [--factory <id|name>] (--file <file|->|--content <text>) [--content-type <mime>] [--summary <text>] [--expected-version n | --if-match <etag> | --if-not-exists] [--json]`,
      1,
      "bad_input",
    );
  }
  const path = positional[0]!.trim();
  const fileRaw = ctx.flags.file;
  const contentRaw = ctx.flags.content;
  if (fileRaw === true || fileRaw === "") {
    throw new CliError("--file needs a path or - for stdin.", 1, "bad_input");
  }
  if (contentRaw === true) {
    throw new CliError("--content needs a string value.", 1, "bad_input");
  }
  if (typeof fileRaw === "string" && typeof contentRaw === "string") {
    throw new CliError("Use either --file or --content, not both.", 1, "bad_input");
  }
  if (typeof fileRaw !== "string" && typeof contentRaw !== "string") {
    throw new CliError("library put needs --file <file|-> or --content <text>.", 1, "bad_input");
  }
  const contentTypeFlag = flagString(ctx.flags, "content-type");
  if (ctx.flags["content-type"] === true || ctx.flags["content-type"] === "") {
    throw new CliError("--content-type needs a MIME type.", 1, "bad_input");
  }
  const summary = flagString(ctx.flags, "summary");
  if (ctx.flags.summary === true || ctx.flags.summary === "") {
    throw new CliError("--summary needs a value.", 1, "bad_input");
  }
  const expectedVersion = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 });
  const ifMatch = flagString(ctx.flags, "if-match");
  if (ctx.flags["if-match"] === true || ctx.flags["if-match"] === "") {
    throw new CliError("--if-match needs an ETag value.", 1, "bad_input");
  }
  if (ctx.flags["if-not-exists"] !== undefined) rejectBooleanValue(ctx.flags, "if-not-exists");
  const ifNotExists = ctx.flags["if-not-exists"] === true;
  const concurrencyCount = Number(expectedVersion !== undefined) + Number(ifMatch !== undefined) + Number(ifNotExists);
  if (concurrencyCount > 1) {
    throw new CliError(
      "Use only one of --expected-version, --if-match, or --if-not-exists.",
      1,
      "bad_input",
    );
  }
  const bytes =
    typeof fileRaw === "string"
      ? await readBytesFileOrStdin(fileRaw, "--file")
      : new TextEncoder().encode(typeof contentRaw === "string" ? contentRaw : "");
  const inferred = inferContentType(path, contentTypeFlag);
  const binary = !isTextualType(inferred) || !isValidUtf8(bytes);
  const contentType = binary && isTextualType(inferred) ? "application/octet-stream" : inferred;
  const encoding = binary ? "base64" : "utf-8";
  const content = binary
    ? Buffer.from(bytes).toString("base64")
    : new TextDecoder("utf-8").decode(bytes);
  const body: Record<string, unknown> = {
    path,
    content,
    encoding,
    contentType,
    ...(summary !== undefined ? { summary } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(ifNotExists ? { ifNotExists: true } : {}),
  };
  const { factory } = await resolveFactory(ctx);
  const headers = ifMatch ? { "If-Match": ifMatch } : undefined;
  let result: {
    document: LibraryDocumentRecord;
    revision?: LibraryDocumentRevisionRecord;
    created?: boolean;
    existing?: boolean;
  };
  try {
    result = (
      await mutateWithIdempotency<typeof result>(ctx, {
        path: `/api/v1/factories/${encodeURIComponent(factory.id)}/documents`,
        method: "PUT",
        body,
        headers,
        checkCommand: `${COMMAND} library get ${path} --factory ${factory.id}`,
        nextCommand: `${COMMAND} library get ${path} --factory ${factory.id}`,
        // Never echo --content (it may hold a secret); the same key replays the body.
        retryCommand: `${COMMAND} library put ${JSON.stringify(path)} --factory ${factory.id} --content <content>`,
      })
    ).result;
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.document as { version?: unknown } | undefined)?.version === "number"
            ? (reply.document as { version: number }).version
            : undefined;
      const currentEtag =
        typeof reply.currentEtag === "string"
          ? reply.currentEtag
          : typeof (reply.document as { etag?: unknown } | undefined)?.etag === "string"
            ? (reply.document as { etag: string }).etag
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(ctx.rawArgs, {
          replaceExpectedVersion: currentVersion,
          drop: ["if-match", "if-not-exists"],
        });
        throw new CliError(
          `Library document '${path}' changed. Current version: ${currentVersion}${currentEtag ? `, etag: ${currentEtag}` : ""}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const doc = result.document;
  const nextCommands = [
    `${COMMAND} library get ${doc.path} --factory ${factory.id}`,
    `${COMMAND} library history ${doc.path} --factory ${factory.id}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    if (result.existing) {
      ctx.io.stdout(
        `Library document ${doc.path} already exists (v${doc.version}, etag=${doc.etag}); nothing was overwritten.\n`,
      );
    } else {
      ctx.io.stdout(
        `Saved Library document ${doc.path} v${doc.version} etag=${doc.etag} (${result.created ? "created" : "updated"})\n`,
      );
    }
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

async function libraryDelete(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} library delete <path> [--factory <id|name>] [--expected-version n | --if-match <etag>] [--yes] [--json]`, 1, "bad_input");
  }
  const path = positional[0]!.trim();
  await requireConfirmation(flags, { action: `delete Library document ${path}` });
  const expectedVersion = parseIntegerFlag(flags, "expected-version", { min: 0 });
  const ifMatch = flagString(flags, "if-match");
  if (flags["if-match"] === true || flags["if-match"] === "") {
    throw new CliError("--if-match needs an ETag value.", 1, "bad_input");
  }
  if (expectedVersion !== undefined && ifMatch !== undefined) {
    throw new CliError("Use either --expected-version or --if-match, not both.", 1, "bad_input");
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  const { factory } = await resolveFactory(ctx);
  const qs = new URLSearchParams({ path });
  if (expectedVersion !== undefined) qs.set("expectedVersion", String(expectedVersion));
  const idempotencyKey = providedIdempotencyKey(flags);
  let result: { deleted: boolean; document: LibraryDocumentRecord };
  try {
    result = await request<{ deleted: boolean; document: LibraryDocumentRecord }>(
      ctx,
      `/api/v1/factories/${encodeURIComponent(factory.id)}/documents?${qs.toString()}`,
      {
        method: "DELETE",
        ...(ifMatch ? { headers: { "If-Match": ifMatch } } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        nextCommand: `${COMMAND} library list --factory ${factory.id}`,
      },
    );
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.document as { version?: unknown } | undefined)?.version === "number"
            ? (reply.document as { version: number }).version
            : undefined;
      const currentEtag =
        typeof reply.currentEtag === "string"
          ? reply.currentEtag
          : typeof (reply.document as { etag?: unknown } | undefined)?.etag === "string"
            ? (reply.document as { etag: string }).etag
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(rawArgs, {
          replaceExpectedVersion: currentVersion,
          drop: ["if-match"],
        });
        throw new CliError(
          `Library document '${path}' changed. Current version: ${currentVersion}${currentEtag ? `, etag: ${currentEtag}` : ""}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const nextCommands = [`${COMMAND} library list --factory ${factory.id}`];
  if (withJson(flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    io.stdout(
      `Deleted Library document ${result.document.path} (${result.document.id}, v${result.document.version}).\n`,
    );
    printNextCommands(io, nextCommands);
  }
  return 0;
}

async function libraryHistory(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(`Usage: ${COMMAND} library history <path> [--factory <id|name>] [--limit n] [--json]`, 1, "bad_input");
  }
  const pathOrId = positional[0]!.trim();
  const { factory } = await resolveFactory(ctx);
  const limit = parseIntegerFlag(ctx.flags, "limit", { min: 1 });
  const resolved = await resolveDocument(ctx, factory.id, pathOrId);
  const qs = new URLSearchParams();
  if (limit !== undefined) qs.set("limit", String(limit));
  const data = await request<{
    document: LibraryDocumentRecord;
    revisions?: LibraryDocumentRevisionRecord[];
  }>(
    ctx,
    `/api/v1/factories/${encodeURIComponent(factory.id)}/documents/${encodeURIComponent(resolved.document.id)}/revisions${qs.toString() ? `?${qs.toString()}` : ""}`,
    { nextCommand: `${COMMAND} library list --factory ${factory.id}` },
  );
  const revisions = data.revisions ?? [];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify(revisions, null, 2)}\n`);
    return 0;
  }
  ctx.io.stdout(`History for ${resolved.document.path} (${resolved.document.id}):\n`);
  for (const rev of revisions) {
    ctx.io.stdout(
      `  v${rev.version}  ${rev.authorKind}  ${rev.sizeBytes}B  ${rev.createdAt}${rev.summary ? `  ${cleanText(rev.summary)}` : ""}\n`,
    );
  }
  if (revisions.length > 0) {
    const latestVersion = revisions[0]!.version;
    printNextCommands(ctx.io, [
      `${COMMAND} library get ${resolved.document.path} --version ${latestVersion} --factory ${factory.id}`,
      `${COMMAND} library rollback ${resolved.document.path} --to ${latestVersion} --factory ${factory.id}`,
    ]);
  }
  return 0;
}

async function libraryRollback(ctx: RemoteContext, positional: string[]): Promise<number> {
  if (positional.length !== 1 || !positional[0]?.trim()) {
    throw new CliError(
      `Usage: ${COMMAND} library rollback <path> --to <version> [--factory <id|name>] [--summary <text>] [--expected-version n | --if-match <etag>] [--json]`,
      1,
      "bad_input",
    );
  }
  const pathOrId = positional[0]!.trim();
  const targetVersion = parseIntegerFlag(ctx.flags, "to", { min: 1 });
  if (targetVersion === undefined) {
    throw new CliError("--to <version> is required for library rollback.", 1, "bad_input");
  }
  const summary = flagString(ctx.flags, "summary");
  if (ctx.flags.summary === true || ctx.flags.summary === "") {
    throw new CliError("--summary needs a value.", 1, "bad_input");
  }
  const expectedVersion = parseIntegerFlag(ctx.flags, "expected-version", { min: 0 });
  const ifMatch = flagString(ctx.flags, "if-match");
  if (ctx.flags["if-match"] === true || ctx.flags["if-match"] === "") {
    throw new CliError("--if-match needs an ETag value.", 1, "bad_input");
  }
  if (expectedVersion !== undefined && ifMatch !== undefined) {
    throw new CliError("Use either --expected-version or --if-match, not both.", 1, "bad_input");
  }
  const { factory } = await resolveFactory(ctx);
  const resolved = await resolveDocument(ctx, factory.id, pathOrId);
  const docPath = resolved.document.path;
  const body: Record<string, unknown> = {
    targetVersion,
    ...(summary !== undefined ? { summary } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  };
  const headers = ifMatch ? { "If-Match": ifMatch } : undefined;
  let result: { document: LibraryDocumentRecord; revision?: LibraryDocumentRevisionRecord };
  try {
    result = (
      await mutateWithIdempotency<typeof result>(ctx, {
        path: `/api/v1/factories/${encodeURIComponent(factory.id)}/documents/${encodeURIComponent(resolved.document.id)}/rollback`,
        body,
        headers,
        checkCommand: `${COMMAND} library get ${docPath} --factory ${factory.id}`,
        nextCommand: `${COMMAND} library get ${docPath} --factory ${factory.id}`,
      })
    ).result;
  } catch (err) {
    if (err instanceof RefusedError && err.status === 409) {
      const reply = err.reply as Record<string, unknown>;
      const currentVersion =
        typeof reply.currentVersion === "number"
          ? reply.currentVersion
          : typeof (reply.document as { version?: unknown } | undefined)?.version === "number"
            ? (reply.document as { version: number }).version
            : undefined;
      if (currentVersion !== undefined) {
        const retry = retryCommandFrom(ctx.rawArgs, {
          replaceExpectedVersion: currentVersion,
          drop: ["if-match"],
        });
        throw new CliError(
          `Library document '${docPath}' changed. Current version: ${currentVersion}. Retry: ${retry}`,
          1,
          "conflict",
          { code: err.code, nextCommand: retry },
        );
      }
    }
    throw err;
  }
  const doc = result.document;
  const nextCommands = [
    `${COMMAND} library get ${doc.path} --factory ${factory.id}`,
    `${COMMAND} library history ${doc.path} --factory ${factory.id}`,
  ];
  if (withJson(ctx.flags)) {
    ctx.io.stdout(`${JSON.stringify({ ...result, nextCommands }, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `Rolled back ${doc.path} to v${targetVersion} (new version v${doc.version}, etag=${doc.etag})\n`,
    );
    printNextCommands(ctx.io, nextCommands);
  }
  return 0;
}

export async function runLibraryCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<number> {
  const [subcommand, ...rest] = positional;
  if (!subcommand) {
    throw new CliError(
      `Usage: ${COMMAND} library <list|get|put|delete|history|rollback> ...\n       ${COMMAND} library --help`,
      1,
      "bad_input",
    );
  }
  if (!["list", "get", "put", "delete", "history", "rollback"].includes(subcommand)) {
    throw new CliError(
      `Unknown library subcommand '${cleanText(subcommand)}'. Use list, get, put, delete, history, or rollback.`,
      1,
      "bad_input",
    );
  }
  if (subcommand === "delete") {
    return libraryDelete(io, rest, flags, repeated, exitMode, rawArgs);
  }
  const ctx = await createRemoteContext(io, flags, repeated, exitMode, rawArgs);
  switch (subcommand) {
    case "list":
      return libraryList(ctx);
    case "get":
      return libraryGet(ctx, rest);
    case "put":
      return libraryPut(ctx, rest);
    case "history":
      return libraryHistory(ctx, rest);
    case "rollback":
      return libraryRollback(ctx, rest);
    default:
      throw new CliError(`Unknown library subcommand '${cleanText(subcommand)}'.`, 1, "bad_input");
  }
}
