import { posix } from "node:path";
import { createHash } from "node:crypto";
import {
  resolveInSandbox,
  type AttachmentRef,
  type LibraryDocumentRecord,
  type SandboxHandle,
  type SandboxProvider,
  type FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import { SecretRedactor } from "./auth-guardrails.ts";
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  isTextContentType,
  normalizeFactoryLibraryPath,
  type FactoryLibrary,
} from "./workspace-library.ts";
import { execInSandbox } from "./workspace-snapshot.ts";

/** Portable sandbox path outside the git checkout where Factory Library docs are materialized. */
export const SANDBOX_FACTORY_STORE_DIR = "/deepfactory/store";

/** Hidden anchor file created via putFiles so the writable media drop dir exists in every sandbox provider. */
export const SANDBOX_MEDIA_DIR_MARKER = ".deepfactory-media-dir";

export const DEFAULT_STORE_MATERIALIZE_MAX_FILES = 64;
export const DEFAULT_STORE_MATERIALIZE_MAX_FILE_BYTES = 128 * 1024; // 128 KiB
export const DEFAULT_STORE_MATERIALIZE_MAX_TOTAL_BYTES = 512 * 1024; // 512 KiB
export const DEFAULT_AUTO_CONTEXT_MEMORY_MAX_CHARS = 12_000;

export const DEFAULT_MEDIA_HARVEST_MAX_FILES = 32;
export const DEFAULT_MEDIA_HARVEST_MAX_FILE_BYTES = DEFAULT_MAX_DOCUMENT_BYTES;
export const DEFAULT_MEDIA_HARVEST_MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MiB

/** Attached images staged for a run's sandbox (separate budget from read-only Library docs). */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_ATTACHMENTS_PER_ITEM = 4;
export const DEFAULT_ATTACHMENT_STAGE_MAX_FILES = 4;
export const DEFAULT_ATTACHMENT_STAGE_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB
export const ATTACHMENT_LIBRARY_PREFIX = "media/attachments/";
export const ATTACHMENT_CONTENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type AttachmentContentType = (typeof ATTACHMENT_CONTENT_TYPES)[number];

const ATTACHMENT_EXTENSIONS: Record<AttachmentContentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function isAllowedAttachmentContentType(value: unknown): value is AttachmentContentType {
  return typeof value === "string" && (ATTACHMENT_CONTENT_TYPES as readonly string[]).includes(value);
}

export function attachmentExtensionForContentType(contentType: AttachmentContentType): string {
  return ATTACHMENT_EXTENSIONS[contentType];
}

/** Deterministic sandbox path for an attachment, outside the repo checkout. */
export function attachmentSandboxPath(attachment: AttachmentRef, rootDir?: string): string {
  const base = posix.basename(attachment.path);
  return posix.join(resolveSandboxStoreDir(rootDir), "media", "attachments", base);
}

export function attachmentDisplayFilename(attachment: AttachmentRef): string {
  const name = attachment.filename?.trim();
  return name || posix.basename(attachment.path);
}

/** Short prompt/worker-context manifest listing attachments staged in the sandbox. */
export function formatAttachmentsManifest(
  attachments: AttachmentRef[],
  rootDir?: string,
): string {
  if (attachments.length === 0) return "";
  const lines = ["Attached images (staged in the sandbox):"];
  for (const attachment of attachments) {
    const label = attachment.filename?.trim();
    lines.push(
      `- \`${attachmentSandboxPath(attachment, rootDir)}\`${label ? ` (${label})` : ""}`,
    );
  }
  return lines.join("\n");
}

export type ValidateAttachmentsResult =
  | { ok: true; attachments: AttachmentRef[] }
  | { ok: false; error: string };

/**
 * Validates AttachmentRef entries against the Factory Library: each path must be an existing
 * document under `media/attachments/` owned by the factory, with an allowed image content type
 * and a size that matches the stored blob.
 */
export async function validateAttachmentRefs(
  raw: unknown,
  opts: { factoryId: string; factoryLibrary?: FactoryLibrary; fieldName?: string },
): Promise<ValidateAttachmentsResult> {
  const field = opts.fieldName ?? "attachments";
  if (raw === undefined) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `Field '${field}' must be an array.` };
  if (raw.length > MAX_ATTACHMENTS_PER_ITEM) {
    return {
      ok: false,
      error: `Field '${field}' accepts at most ${MAX_ATTACHMENTS_PER_ITEM} attachments.`,
    };
  }
  if (raw.length === 0) return { ok: true, attachments: [] };
  if (!opts.factoryLibrary) {
    return { ok: false, error: "Factory Library is not configured on this server." };
  }

  const attachments: AttachmentRef[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    const prefix = `${field}[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `${prefix} must be an object.` };
    }
    const ref = item as Record<string, unknown>;
    if (typeof ref.path !== "string" || !ref.path.trim()) {
      return { ok: false, error: `${prefix}.path must be a non-empty string.` };
    }
    let normalizedPath: string;
    try {
      normalizedPath = normalizeFactoryLibraryPath(ref.path.trim());
    } catch (err) {
      return {
        ok: false,
        error: `${prefix}.path is invalid: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!normalizedPath.startsWith(ATTACHMENT_LIBRARY_PREFIX)) {
      return {
        ok: false,
        error: `${prefix}.path must be a Library document under '${ATTACHMENT_LIBRARY_PREFIX}'.`,
      };
    }
    if (!isAllowedAttachmentContentType(ref.contentType)) {
      return {
        ok: false,
        error: `${prefix}.contentType must be one of: ${ATTACHMENT_CONTENT_TYPES.join(", ")}.`,
      };
    }
    if (
      typeof ref.sizeBytes !== "number" ||
      !Number.isInteger(ref.sizeBytes) ||
      ref.sizeBytes <= 0
    ) {
      return { ok: false, error: `${prefix}.sizeBytes must be a positive integer.` };
    }
    if (ref.sizeBytes > MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        error: `${prefix}.sizeBytes exceeds the ${MAX_ATTACHMENT_BYTES}-byte attachment limit.`,
      };
    }
    if (ref.filename !== undefined) {
      if (typeof ref.filename !== "string" || !ref.filename.trim() || ref.filename.length > 255) {
        return { ok: false, error: `${prefix}.filename must be a non-empty string (max 255 chars).` };
      }
    }

    let read: Awaited<ReturnType<FactoryLibrary["readDocument"]>>;
    try {
      read = await opts.factoryLibrary.readDocument(opts.factoryId, { path: normalizedPath });
    } catch (err) {
      return {
        ok: false,
        error: `${prefix}.path could not be read: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!read) {
      return { ok: false, error: `${prefix}.path '${normalizedPath}' is not an existing Library document.` };
    }
    const storedContentType = read.document.contentType.split(";")[0]?.trim().toLowerCase();
    if (storedContentType !== ref.contentType) {
      return {
        ok: false,
        error: `${prefix}.contentType '${ref.contentType}' does not match the stored document ('${storedContentType ?? "unknown"}').`,
      };
    }
    if (read.content.byteLength !== ref.sizeBytes || read.document.sizeBytes !== ref.sizeBytes) {
      return {
        ok: false,
        error: `${prefix}.sizeBytes ${ref.sizeBytes} does not match the stored blob size (${read.content.byteLength}).`,
      };
    }
    const contentType = ref.contentType;
    attachments.push({
      path: normalizedPath,
      contentType,
      sizeBytes: ref.sizeBytes,
      ...(typeof ref.filename === "string" && ref.filename.trim()
        ? { filename: ref.filename.trim() }
        : {}),
    });
  }
  return { ok: true, attachments };
}

export interface StageAttachmentsOptions {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  factoryLibrary?: FactoryLibrary;
  factoryId: string;
  attachments?: AttachmentRef[];
  maxFiles?: number;
  maxTotalBytes?: number;
  signal?: AbortSignal;
}

export interface StagedAttachment {
  attachment: AttachmentRef;
  sandboxPath: string;
  filename: string;
}

export interface StageAttachmentsResult {
  staged: StagedAttachment[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * Stages attached images as binary files outside the repository checkout. Missing/unreadable blobs
 * and entries over the separate attachment budget are skipped rather than failing the run.
 */
export async function stageAttachmentsInSandbox(
  options: StageAttachmentsOptions,
): Promise<StageAttachmentsResult> {
  const attachments = options.attachments ?? [];
  const staged: StagedAttachment[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  if (attachments.length === 0) return { staged, skipped };
  if (!options.factoryLibrary) {
    for (const attachment of attachments) skipped.push({ path: attachment.path, reason: "no_library" });
    return { staged, skipped };
  }

  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_ATTACHMENT_STAGE_MAX_FILES);
  const maxTotalBytes = Math.max(
    1,
    options.maxTotalBytes ?? DEFAULT_ATTACHMENT_STAGE_MAX_TOTAL_BYTES,
  );
  const filesToPut: Record<string, Uint8Array> = {};
  let totalBytes = 0;

  for (const attachment of attachments) {
    if (staged.length >= maxFiles) {
      skipped.push({ path: attachment.path, reason: "max_files" });
      continue;
    }
    if (attachment.sizeBytes > maxTotalBytes || totalBytes + attachment.sizeBytes > maxTotalBytes) {
      skipped.push({ path: attachment.path, reason: "max_total_bytes" });
      continue;
    }
    try {
      const read = await options.factoryLibrary.readDocument(options.factoryId, {
        path: attachment.path,
      });
      if (!read?.content) {
        skipped.push({ path: attachment.path, reason: "missing_blob" });
        continue;
      }
      if (read.content.byteLength > maxTotalBytes || totalBytes + read.content.byteLength > maxTotalBytes) {
        skipped.push({ path: attachment.path, reason: "max_total_bytes" });
        continue;
      }
      const sandboxPath = attachmentSandboxPath(attachment, options.handle.rootDir);
      filesToPut[sandboxPath] = read.content;
      staged.push({
        attachment,
        sandboxPath,
        filename: attachmentDisplayFilename(attachment),
      });
      totalBytes += read.content.byteLength;
    } catch {
      skipped.push({ path: attachment.path, reason: "missing_blob" });
    }
  }

  if (Object.keys(filesToPut).length > 0) {
    await options.sandbox.putFiles(options.handle, filesToPut);
  }
  return { staged, skipped };
}

/** Returns the portable sandbox directory where a worker run writes binary/media outputs for harvest. */
export function buildSandboxMediaDir(runId: string, rootDir?: string): string {
  const logical = posix.join(SANDBOX_FACTORY_STORE_DIR, "media", runId);
  return resolveInSandbox(rootDir, logical);
}

/** Returns the resolved sandbox store root (`/deepfactory/store` in containers, `${rootDir}/deepfactory/store` locally). */
export function resolveSandboxStoreDir(rootDir?: string): string {
  return resolveInSandbox(rootDir, SANDBOX_FACTORY_STORE_DIR);
}

function isMaterializableReadOnlyDoc(doc: LibraryDocumentRecord): boolean {
  if (!isTextContentType(doc.contentType)) return false;
  return (
    doc.path === "MEMORY.md" ||
    doc.path === "preferences.md" ||
    doc.path.startsWith("docs/") ||
    doc.path.startsWith("plans/")
  );
}

function materializationPriority(path: string): number {
  if (path === "MEMORY.md") return 0;
  if (path === "preferences.md") return 1;
  if (path.startsWith("plans/")) return 2;
  if (path.startsWith("docs/")) return 3;
  return 4;
}

export interface MaterializeFactoryStoreOptions {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  factoryId: string;
  runId: string;
  redactor?: SecretRedactor;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  signal?: AbortSignal;
}

export interface MaterializeFactoryStoreResult {
  storeDir: string;
  mediaDir: string;
  materializedPaths: string[];
  skippedPaths: string[];
  memoryContent?: string;
}

/**
 * Materializes small text documents (`MEMORY.md`, `preferences.md`, `docs/*`, `plans/*`) from
 * `FactoryLibrary` into `/deepfactory/store/` (outside the git checkout so `git status` stays
 * clean) using strictly `SandboxProvider.putFiles()` with zero host bind mounts.
 *
 * Also creates a writable `/deepfactory/store/media/<runId>/` drop folder and marks materialized
 * read-only files `a-w` (best-effort) while keeping directories writable for clean sandbox release.
 */
export async function materializeFactoryStoreInSandbox(
  options: MaterializeFactoryStoreOptions,
): Promise<MaterializeFactoryStoreResult> {
  const factoryLibrary = options.factoryLibrary ?? options.workspaceLibrary;
  if (!factoryLibrary) throw new Error("FactoryLibrary is required.");
  const { sandbox, handle, factoryId, runId, signal } = options;
  const redactor = options.redactor ?? new SecretRedactor();
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_STORE_MATERIALIZE_MAX_FILES);
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_STORE_MATERIALIZE_MAX_FILE_BYTES);
  const maxTotalBytes = Math.max(maxFileBytes, options.maxTotalBytes ?? DEFAULT_STORE_MATERIALIZE_MAX_TOTAL_BYTES);

  const storeDir = resolveSandboxStoreDir(handle.rootDir);
  const mediaDir = buildSandboxMediaDir(runId, handle.rootDir);

  const allDocs = await factoryLibrary.listDocuments(factoryId, { limit: 200 });
  const candidates = allDocs
    .filter(isMaterializableReadOnlyDoc)
    .sort((a, b) => {
      const pa = materializationPriority(a.path);
      const pb = materializationPriority(b.path);
      if (pa !== pb) return pa - pb;
      return a.path.localeCompare(b.path);
    });

  const filesToPut: Record<string, Uint8Array | string> = {};
  const materializedPaths: string[] = [];
  const materializedSandboxFiles: string[] = [];
  const skippedPaths: string[] = [];
  let totalBytes = 0;
  let memoryContent: string | undefined;

  for (const doc of candidates) {
    if (materializedPaths.length >= maxFiles || doc.sizeBytes > maxFileBytes || totalBytes + doc.sizeBytes > maxTotalBytes) {
      skippedPaths.push(doc.path);
      continue;
    }
    try {
      const read = await factoryLibrary.readDocument(factoryId, { id: doc.id });
      if (!read || !read.isText) {
        skippedPaths.push(doc.path);
        continue;
      }
      const safeText = redactor.redactString(read.text ?? new TextDecoder("utf-8").decode(read.content));
      const byteLength = Buffer.byteLength(safeText, "utf8");
      if (byteLength > maxFileBytes || totalBytes + byteLength > maxTotalBytes) {
        skippedPaths.push(doc.path);
        continue;
      }
      const targetPath = posix.join(storeDir, doc.path);
      filesToPut[targetPath] = safeText;
      materializedPaths.push(doc.path);
      materializedSandboxFiles.push(targetPath);
      totalBytes += byteLength;
      if (doc.path === "MEMORY.md") {
        memoryContent = safeText;
      }
    } catch {
      skippedPaths.push(doc.path);
    }
  }

  // Always seed the writable media directory via putFiles so even containers with root-owned `/`
  // have a user-owned writable `/deepfactory/store/media/<runId>/` folder.
  filesToPut[posix.join(mediaDir, SANDBOX_MEDIA_DIR_MARKER)] = "";

  await sandbox.putFiles(handle, filesToPut);

  // Best-effort read-only permissions on materialized files (leaving parent directories writable
  // so LocalSandboxProvider.release() rmSync succeeds and media/<runId>/ remains writable).
  if (materializedSandboxFiles.length > 0) {
    await execInSandbox(sandbox, handle, ["chmod", "a-w", "--", ...materializedSandboxFiles], {
      cwd: handle.workspaceDir,
      signal,
    }).catch(() => {});
  }

  // If MEMORY.md existed but was skipped by size cap, still load a bounded preview for prompt auto-injection.
  if (memoryContent === undefined) {
    try {
      const memDoc = await factoryLibrary.readDocument(factoryId, { path: "MEMORY.md" });
      if (memDoc?.isText && memDoc.text) {
        memoryContent = redactor.redactString(memDoc.text);
      }
    } catch {
      // Ignore missing/unreadable MEMORY.md
    }
  }

  return {
    storeDir,
    mediaDir,
    materializedPaths,
    skippedPaths,
    ...(memoryContent !== undefined ? { memoryContent } : {}),
  };
}

export interface HarvestFactoryMediaOptions {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  factoryLibrary?: FactoryLibrary;
  /** Deprecated alias for `factoryLibrary`. */
  workspaceLibrary?: FactoryLibrary;
  factoryId: string;
  runId: string;
  redactor?: SecretRedactor | SecretRedactor[];
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  onDocumentUpdated?: (
    document: LibraryDocumentRecord,
    action: "created" | "updated",
  ) => void;
}

export interface HarvestFactoryMediaResult {
  harvested: LibraryDocumentRecord[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * Harvests binary/media files written by a workspace worker under `/deepfactory/store/media/<runId>/`
 * via `SandboxProvider.getFiles()` into `FactoryLibrary` (`ArtifactStore`) with `authorKind: "worker"`
 * and `authorRunId: runId`.
 *
 * Enforces file count, per-file size, total byte, taxonomy path, and secret/private-key safety limits
 * without ever failing the run on missing/empty media directories or invalid files.
 */
export async function harvestFactoryMediaFromSandbox(
  options: HarvestFactoryMediaOptions,
): Promise<HarvestFactoryMediaResult> {
  const factoryLibrary = options.factoryLibrary ?? options.workspaceLibrary;
  if (!factoryLibrary) throw new Error("FactoryLibrary is required.");
  const { sandbox, handle, factoryId, runId } = options;
  const libraryQuotas = factoryLibrary.getQuotas();
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MEDIA_HARVEST_MAX_FILES);
  const maxFileBytes = Math.max(
    1,
    Math.min(
      options.maxFileBytes ?? DEFAULT_MEDIA_HARVEST_MAX_FILE_BYTES,
      libraryQuotas.maxFileBytes,
    ),
  );
  const maxTotalBytes = Math.max(
    maxFileBytes,
    Math.min(
      options.maxTotalBytes ?? DEFAULT_MEDIA_HARVEST_MAX_TOTAL_BYTES,
      libraryQuotas.maxTotalBytes,
    ),
  );

  const mediaDir = buildSandboxMediaDir(runId, handle.rootDir);
  let rawFiles: Record<string, Uint8Array>;
  try {
    rawFiles = await sandbox.getFiles(handle, [mediaDir]);
  } catch {
    return { harvested: [], skipped: [] };
  }

  // Some remote providers (e.g. Azure Container Apps Dynamic Sessions) only support single-file
  // downloads in `getFiles()` rather than recursive directory archives. If `getFiles([mediaDir])`
  // returned nothing, fall back to listing regular files inside `mediaDir` and fetching them by path.
  if (Object.keys(rawFiles).length === 0) {
    try {
      let stdout = "";
      let exitCode = 1;
      for await (const chunk of sandbox.execStream(handle, {
        cmd: ["sh", "-c", 'test -d "$1" && find "$1" -type f -print', "sh", mediaDir],
        cwd: handle.workspaceDir,
        timeoutSec: 5,
      })) {
        if (chunk.stream === "stdout") stdout += chunk.data;
        if (chunk.stream === "exit") exitCode = chunk.code;
      }
      if (exitCode === 0 && stdout.trim()) {
        const discovered = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.endsWith(`/${SANDBOX_MEDIA_DIR_MARKER}`))
          .slice(0, maxFiles + 16);
        if (discovered.length > 0) {
          rawFiles = await sandbox.getFiles(handle, discovered);
        }
      }
    } catch {
      // Best-effort fallback; missing/inaccessible media dir is a clean no-op.
    }
  }

  const normalizedPrefix = mediaDir.replace(/\/+$/, "") + "/";
  const harvested: LibraryDocumentRecord[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  const entries = Object.entries(rawFiles).sort(([a], [b]) => a.localeCompare(b));
  for (const [rawKey, bytes] of entries) {
    if (!rawKey.startsWith(normalizedPrefix)) {
      continue;
    }
    const relPath = rawKey.slice(normalizedPrefix.length);
    if (!relPath) continue;

    // Ignore internal marker and dotfiles/hidden paths
    const segments = relPath.split("/");
    if (segments.some((seg) => !seg || seg.startsWith("."))) {
      continue;
    }

    const candidateLibraryPath = `media/${runId}/${relPath}`;
    let normalizedPath: string;
    try {
      normalizedPath = normalizeFactoryLibraryPath(candidateLibraryPath);
    } catch (err) {
      skipped.push({
        path: candidateLibraryPath,
        reason: err instanceof Error ? err.message : "Invalid media path.",
      });
      continue;
    }

    if (harvested.length >= maxFiles) {
      skipped.push({ path: normalizedPath, reason: `Exceeded max harvested media files (${maxFiles}).` });
      continue;
    }
    if (bytes.byteLength > maxFileBytes) {
      skipped.push({
        path: normalizedPath,
        reason: `File size ${bytes.byteLength} bytes exceeds ${maxFileBytes}-byte limit.`,
      });
      continue;
    }
    if (totalBytes + bytes.byteLength > maxTotalBytes) {
      skipped.push({
        path: normalizedPath,
        reason: `Total harvested media bytes would exceed ${maxTotalBytes}-byte limit.`,
      });
      continue;
    }

    try {
      // Skip no-op re-uploads across multi-turn runs when the exact SHA-256 content is already saved.
      const existing = await factoryLibrary.getDocumentByPath(factoryId, normalizedPath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (existing && existing.etag === sha256) {
        totalBytes += bytes.byteLength;
        continue;
      }

      const res = await factoryLibrary.writeDocument({
        factoryId,
        path: normalizedPath,
        content: bytes,
        authorKind: "worker",
        authorRunId: runId,
        summary: `Harvested media from worker run ${runId}`,
        redactor: options.redactor,
      });
      totalBytes += res.document.sizeBytes;
      harvested.push(res.document);
      options.onDocumentUpdated?.(res.document, res.created ? "created" : "updated");
    } catch (err) {
      skipped.push({
        path: normalizedPath,
        reason: err instanceof Error ? err.message : "Failed to persist harvested media.",
      });
    }
  }

  return { harvested, skipped };
}

export interface FactoryWorkerContextPromptOptions {
  workspace: FactoryRecord;
  runId: string;
  storeDir: string;
  mediaDir: string;
  materializedPaths: string[];
  memoryContent?: string;
  allowedWritePaths?: string[];
  mcpLibraryToolsAvailable?: boolean;
  /** Attachments staged for this run, surfaced as a short path manifest. */
  attachments?: Array<{ sandboxPath: string; filename?: string }>;
  redactor?: SecretRedactor;
  maxMemoryChars?: number;
}

/**
 * Builds the auto-injected Factory Library context section appended to every factory-spawned
 * worker's system prompt (`instructions`, `MEMORY.md`, `/deepfactory/store/` materialized path,
 * writable media drop directory, and ACL-gated MCP Library tools / deliverable paths).
 */
export function buildFactoryWorkerContextSection(
  options: FactoryWorkerContextPromptOptions,
): string {
  const redactor = options.redactor ?? new SecretRedactor();
  const maxMemoryChars = options.maxMemoryChars ?? DEFAULT_AUTO_CONTEXT_MEMORY_MAX_CHARS;
  const { workspace, runId, storeDir, mediaDir, materializedPaths, allowedWritePaths } = options;

  const lines: string[] = [
    "",
    "# Factory Context (DeepFactory Library)",
    `You are working inside factory \`${workspace.name}\` (id: \`${workspace.id}\`).`,
  ];

  if (workspace.goal?.trim()) {
    lines.push(`- Goal: ${redactor.redactString(workspace.goal.trim())}`);
  }

  if (workspace.instructions?.trim()) {
    lines.push(
      "",
      "## Factory Standing Instructions",
      redactor.redactString(workspace.instructions.trim()),
    );
  }

  if (options.memoryContent?.trim()) {
    const cleanMem = redactor.redactString(options.memoryContent.trim());
    const boundedMem =
      cleanMem.length <= maxMemoryChars
        ? cleanMem
        : `${cleanMem.slice(0, maxMemoryChars - 24)}\n... [truncated MEMORY.md]`;
    lines.push("", "## Factory Memory (MEMORY.md)", boundedMem);
  }

  lines.push(
    "",
    "## Factory Library Files & Outputs",
    `- Read-only Library documents are materialized outside the git repository at \`${storeDir}/\` (so \`git status\` stays clean). Do not edit read-only files there.`,
  );
  if (materializedPaths.length > 0) {
    lines.push(
      `- Materialized files (${materializedPaths.length}): ${materializedPaths
        .slice(0, 20)
        .map((p) => `\`${p}\``)
        .join(", ")}${materializedPaths.length > 20 ? ` (+${materializedPaths.length - 20} more)` : ""}`,
    );
  }
  lines.push(
    `- Binary/media drop directory: write screenshots, recordings, or generated binary artifacts to \`${mediaDir}/\` — files placed there are automatically harvested into \`media/${runId}/*\` in the Factory Library when your turn completes.`,
  );
  if (options.attachments && options.attachments.length > 0) {
    lines.push("", "Attached images (staged in the sandbox):");
    for (const attachment of options.attachments) {
      const label = attachment.filename?.trim();
      lines.push(`- \`${attachment.sandboxPath}\`${label ? ` (${label})` : ""}`);
    }
  }

  if (allowedWritePaths && allowedWritePaths.length > 0) {
    lines.push(
      `- Assigned Library deliverable path(s) you may write via \`store_write\`: ${allowedWritePaths
        .map((p) => `\`${p}\``)
        .join(", ")}`,
    );
  }

  if (options.mcpLibraryToolsAvailable !== false) {
    lines.push(
      `- MCP Library tools (\`store_list\`, \`store_read\`, \`store_write\`) are available on \`deepfactory-agents\`:`,
      `  - Read-only: \`MEMORY.md\`, \`preferences.md\`, \`docs/*\`, \`plans/*\`, plus your own writes.`,
      `  - Write-allowed: \`internal/<slug>-${runId}.md\`, \`media/${runId}/*\`${allowedWritePaths && allowedWritePaths.length > 0 ? ", and your assigned deliverable path(s) above" : ""}.`,
      `  - \`MEMORY.md\` and \`preferences.md\` are strictly coordinator/human-only and cannot be written by workers.`,
    );
  }

  return lines.join("\n");
}
