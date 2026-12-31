import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ArtifactStore,
  BlueprintRunRecord,
  FactoryFileCategory,
  FactorySourceFile,
  RunRecord,
  StateStore,
  WebhookDeliveryRecord,
} from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory, type Diagnostic, type ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import { authorizeFactory, type AuthenticatedPrincipal } from "./auth-guardrails.ts";
import type { WorkspaceSnapshotBundle } from "./workspace-snapshot.ts";

// ---------------------------------------------------------------------------
// 1. Spend Analytics Aggregation
// ---------------------------------------------------------------------------

export interface SpendTotals {
  totalRuns: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalCostUsd: number;
}

export interface SpendByWorker {
  workerName: string;
  runs: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SpendByModel {
  model: string;
  harnessType: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SpendByDay {
  date: string;
  runs: number;
  tokens: number;
  costUsd: number;
}

export interface SpendAnalyticsPayload {
  totals: SpendTotals;
  byWorker: SpendByWorker[];
  byModel: SpendByModel[];
  byDay: SpendByDay[];
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function extractIsoDay(run: RunRecord): string {
  const raw = run.startedAt || run.createdAt || run.updatedAt || "";
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return "unknown";
}

export function aggregateSpendAnalytics(runs: RunRecord[]): SpendAnalyticsPayload {
  const totals: SpendTotals = {
    totalRuns: runs.length,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalCostUsd: 0,
  };

  const workerMap = new Map<string, SpendByWorker>();
  const modelMap = new Map<string, SpendByModel>();
  const dayMap = new Map<string, SpendByDay>();

  for (const run of runs) {
    if (run.status === "succeeded") totals.succeeded++;
    else if (run.status === "failed") totals.failed++;
    else if (run.status === "cancelled") totals.cancelled++;

    const inputTokens = run.usage?.inputTokens ?? 0;
    const outputTokens = run.usage?.outputTokens ?? 0;
    const cachedInputTokens = run.usage?.cachedInputTokens ?? 0;
    const costUsd = run.usage?.costUsd ?? 0;

    totals.inputTokens += inputTokens;
    totals.outputTokens += outputTokens;
    totals.cachedInputTokens += cachedInputTokens;
    totals.totalCostUsd += costUsd;

    const workerKey = run.workerName || "unknown";
    let workerEntry = workerMap.get(workerKey);
    if (!workerEntry) {
      workerEntry = {
        workerName: workerKey,
        runs: 0,
        succeeded: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      workerMap.set(workerKey, workerEntry);
    }
    workerEntry.runs++;
    if (run.status === "succeeded") workerEntry.succeeded++;
    else if (run.status === "failed") workerEntry.failed++;
    workerEntry.inputTokens += inputTokens;
    workerEntry.outputTokens += outputTokens;
    workerEntry.costUsd += costUsd;

    // The mock agent uses no model, though runs from earlier versions name one.
    const model = run.harnessType === "mock" ? undefined : (run.reportedModel ?? run.model);
    const modelName = model?.trim() || "default";
    const harnessType = run.harnessType || "unknown";
    const modelKey = `${modelName}\0${harnessType}`;
    let modelEntry = modelMap.get(modelKey);
    if (!modelEntry) {
      modelEntry = {
        model: modelName,
        harnessType,
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      modelMap.set(modelKey, modelEntry);
    }
    modelEntry.runs++;
    modelEntry.inputTokens += inputTokens;
    modelEntry.outputTokens += outputTokens;
    modelEntry.costUsd += costUsd;

    const date = extractIsoDay(run);
    let dayEntry = dayMap.get(date);
    if (!dayEntry) {
      dayEntry = { date, runs: 0, tokens: 0, costUsd: 0 };
      dayMap.set(date, dayEntry);
    }
    dayEntry.runs++;
    dayEntry.tokens += inputTokens + outputTokens;
    dayEntry.costUsd += costUsd;
  }

  totals.totalCostUsd = roundUsd(totals.totalCostUsd);

  const byWorker = [...workerMap.values()]
    .map((w) => ({ ...w, costUsd: roundUsd(w.costUsd) }))
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
        b.runs - a.runs ||
        a.workerName.localeCompare(b.workerName),
    );

  const byModel = [...modelMap.values()]
    .map((m) => ({ ...m, costUsd: roundUsd(m.costUsd) }))
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
        b.runs - a.runs ||
        a.model.localeCompare(b.model),
    );

  const byDay = [...dayMap.values()]
    .map((d) => ({ ...d, costUsd: roundUsd(d.costUsd) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { totals, byWorker, byModel, byDay };
}

// ---------------------------------------------------------------------------
// 2. Run Snapshot File Browser
// ---------------------------------------------------------------------------

export const MAX_FILE_PREVIEW_BYTES = 16 * 1024; // 16 KiB

export interface RunSnapshotFileEntry {
  path: string;
  kind: "untracked" | "modified";
  sizeBytes: number;
  preview?: string;
  truncated?: boolean;
  isBinary?: boolean;
}

export interface RunFilesPayload {
  runId: string;
  snapshotKey: string | null;
  capturedAt?: string;
  files: RunSnapshotFileEntry[];
}

export function extractUtf8Preview(
  bytes: Uint8Array,
  maxBytes = MAX_FILE_PREVIEW_BYTES,
): { preview?: string; truncated: boolean; isBinary: boolean } {
  const probeLen = Math.min(bytes.byteLength, 8192);
  let suspiciousControls = 0;
  for (let i = 0; i < probeLen; i++) {
    const b = bytes[i]!;
    if (b === 0) {
      return { isBinary: true, truncated: false };
    }
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      suspiciousControls++;
    }
  }
  if (probeLen > 0 && suspiciousControls / probeLen > 0.3) {
    return { isBinary: true, truncated: false };
  }

  let end = Math.min(bytes.byteLength, maxBytes);
  if (bytes.byteLength > maxBytes && end > 0) {
    // Avoid splitting a multi-byte UTF-8 sequence across the truncation boundary
    let leadIdx = end - 1;
    const floor = Math.max(0, end - 4);
    while (leadIdx > floor && (bytes[leadIdx]! & 0xc0) === 0x80) {
      leadIdx--;
    }
    const leadByte = bytes[leadIdx]!;
    let expectedLen = 1;
    if ((leadByte & 0x80) === 0) expectedLen = 1;
    else if ((leadByte & 0xe0) === 0xc0) expectedLen = 2;
    else if ((leadByte & 0xf0) === 0xe0) expectedLen = 3;
    else if ((leadByte & 0xf8) === 0xf0) expectedLen = 4;

    if (leadIdx + expectedLen > end) {
      end = leadIdx;
    }
  }

  const slice = bytes.subarray(0, end);
  try {
    const preview = new TextDecoder("utf-8", { fatal: true }).decode(slice);
    return {
      preview,
      truncated: bytes.byteLength > end,
      isBinary: false,
    };
  } catch {
    return { isBinary: true, truncated: false };
  }
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parseUnifiedDiffSections(unifiedDiff: string): Array<{ path: string; patch: string }> {
  if (!unifiedDiff.trim()) return [];

  const lines = unifiedDiff.split("\n");
  const sections: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) sections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current);

  const results: Array<{ path: string; patch: string }> = [];
  for (const secLines of sections) {
    const header = secLines[0] ?? "";
    let filePath = "";

    const plusLine = secLines.find((l) => l.startsWith("+++ "));
    const minusLine = secLines.find((l) => l.startsWith("--- "));

    if (plusLine && plusLine.slice(4).trim() !== "/dev/null") {
      const raw = plusLine.slice(4).trim();
      filePath = unquoteGitPath(raw.startsWith("b/") ? raw.slice(2) : raw);
    } else if (minusLine && minusLine.slice(4).trim() !== "/dev/null") {
      const raw = minusLine.slice(4).trim();
      filePath = unquoteGitPath(raw.startsWith("a/") ? raw.slice(2) : raw);
    } else {
      const match = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (match?.[2]) filePath = unquoteGitPath(match[2]);
    }

    if (!filePath) continue;
    results.push({ path: filePath, patch: secLines.join("\n") });
  }

  return results;
}

export function extractSnapshotFiles(
  runId: string,
  snapshotKey: string,
  bundle: WorkspaceSnapshotBundle,
  maxPreviewBytes = MAX_FILE_PREVIEW_BYTES,
): RunFilesPayload {
  const files: RunSnapshotFileEntry[] = [];
  const seenPaths = new Set<string>();

  if (bundle.git?.untrackedFiles) {
    for (const [filePath, b64] of Object.entries(bundle.git.untrackedFiles)) {
      const bytes = new Uint8Array(Buffer.from(b64, "base64"));
      const { preview, truncated, isBinary } = extractUtf8Preview(bytes, maxPreviewBytes);
      seenPaths.add(filePath);
      files.push({
        path: filePath,
        kind: "untracked",
        sizeBytes: bytes.byteLength,
        ...(preview !== undefined ? { preview } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(isBinary ? { isBinary: true } : {}),
      });
    }
  }

  if (bundle.git?.uncommittedDiff) {
    const encoder = new TextEncoder();
    for (const sec of parseUnifiedDiffSections(bundle.git.uncommittedDiff)) {
      if (seenPaths.has(sec.path)) continue;
      seenPaths.add(sec.path);
      const bytes = encoder.encode(sec.patch);
      const { preview, truncated, isBinary } = extractUtf8Preview(bytes, maxPreviewBytes);
      files.push({
        path: sec.path,
        kind: "modified",
        sizeBytes: bytes.byteLength,
        ...(preview !== undefined ? { preview } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(isBinary ? { isBinary: true } : {}),
      });
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    runId,
    snapshotKey,
    capturedAt: bundle.capturedAt,
    files,
  };
}

// ---------------------------------------------------------------------------
// 3. Factory Studio Editable Files & Overlay Validation
// ---------------------------------------------------------------------------

export type { FactoryFileCategory };

export type FactoryEditableFile = FactorySourceFile;

export interface FactoryFilesListPayload {
  factoryName: string;
  rootDir: string;
  files: FactoryEditableFile[];
}

export interface FactoryFileSaveResponse {
  ok: boolean;
  saved: boolean;
  path: string;
  diagnostics: Diagnostic[];
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function classifyEditableFactoryPath(
  relPath: string,
): { category: FactoryFileCategory; language: "yaml" | "markdown" } | null {
  if (relPath === "factory.yaml") {
    return { category: "manifest", language: "yaml" };
  }

  const parts = relPath.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) {
    return null;
  }

  const top = parts[0];
  if (top === "workers") {
    if (parts.length === 3 && SAFE_SEGMENT_RE.test(parts[1]!) && parts[2] === "worker.md") {
      return { category: "worker", language: "markdown" };
    }
    if (
      parts.length >= 4 &&
      SAFE_SEGMENT_RE.test(parts[1]!) &&
      parts[2] === "skills" &&
      parts[parts.length - 1] === "SKILL.md"
    ) {
      return { category: "skill", language: "markdown" };
    }
    return null;
  }

  if (top === "stages") {
    if (parts.length >= 2 && extname(parts[parts.length - 1]!).toLowerCase() === ".md") {
      return { category: "stage", language: "markdown" };
    }
    return null;
  }

  if (top === "scorers") {
    if (parts.length === 3 && SAFE_SEGMENT_RE.test(parts[1]!) && parts[2] === "scorer.md") {
      return { category: "scorer", language: "markdown" };
    }
    return null;
  }

  if (top === "runners") {
    const ext = extname(parts[1] ?? "").toLowerCase();
    if (parts.length === 2 && (ext === ".yaml" || ext === ".yml")) {
      return { category: "runner", language: "yaml" };
    }
    return null;
  }

  if (top === "automations") {
    if (parts.length === 3 && SAFE_SEGMENT_RE.test(parts[1]!) && parts[2] === "automation.md") {
      return { category: "automation", language: "markdown" };
    }
    return null;
  }

  if (top === "webhooks") {
    const ext = extname(parts[1] ?? "").toLowerCase();
    if (parts.length === 2 && (ext === ".yaml" || ext === ".yml")) {
      return { category: "webhook", language: "yaml" };
    }
    return null;
  }

  if (top === "skills") {
    if (parts.length >= 3 && parts[parts.length - 1] === "SKILL.md") {
      return { category: "skill", language: "markdown" };
    }
    return null;
  }

  if (top === "benchmarks") {
    const last = parts[parts.length - 1] ?? "";
    const ext = extname(last).toLowerCase();
    if (parts.length === 3 && (last === "suite.yaml" || last === "suite.yml")) {
      return { category: "benchmark", language: "yaml" };
    }
    if (parts.length === 4 && parts[2] === "tasks" && (ext === ".yaml" || ext === ".yml")) {
      return { category: "benchmark", language: "yaml" };
    }
    return null;
  }

  return null;
}

export type ResolvedEditablePathResult =
  | {
      ok: true;
      relPath: string;
      absPath: string;
      category: FactoryFileCategory;
      language: "yaml" | "markdown";
    }
  | {
      ok: false;
      status: 400 | 403;
      error: string;
    };

export function resolveEditableFactoryPath(
  rootDirInput: string,
  rawPath: string,
): ResolvedEditablePathResult {
  const rootDir = resolve(rootDirInput);
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { ok: false, status: 400, error: "Field 'path' is required." };
  }

  const trimmed = rawPath.trim();
  if (
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return {
      ok: false,
      status: 403,
      error: `Path '${trimmed}' escapes or violates the factory root boundary.`,
    };
  }

  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === ".." || seg === "." || seg === "")) {
    return {
      ok: false,
      status: 403,
      error: `Path '${trimmed}' contains forbidden traversal segments.`,
    };
  }

  const absPath = resolve(rootDir, trimmed);
  const relCheck = relative(rootDir, absPath);
  if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
    return {
      ok: false,
      status: 403,
      error: `Path '${trimmed}' resolves outside factory root.`,
    };
  }

  // Reject symlinks anywhere along the path inside rootDir
  let cursor = rootDir;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          status: 403,
          error: `Symlinks are disallowed in factory paths ('${trimmed}').`,
        };
      }
    }
  }

  const realRoot = existsSync(rootDir) ? realpathSync(rootDir) : rootDir;
  let nearestExisting = absPath;
  while (!existsSync(nearestExisting) && nearestExisting !== rootDir) {
    const parent = dirname(nearestExisting);
    if (parent === nearestExisting) break;
    nearestExisting = parent;
  }
  if (existsSync(nearestExisting)) {
    const realNearest = realpathSync(nearestExisting);
    const realRel = relative(realRoot, realNearest);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return {
        ok: false,
        status: 403,
        error: `Path '${trimmed}' escapes factory root via realpath.`,
      };
    }
  }

  const classification = classifyEditableFactoryPath(trimmed);
  if (!classification) {
    return {
      ok: false,
      status: 400,
      error: `Path '${trimmed}' is not an editable Open Factory Spec file.`,
    };
  }

  return {
    ok: true,
    relPath: trimmed,
    absPath,
    category: classification.category,
    language: classification.language,
  };
}

const SKIP_COPY_DIRS = new Set([".git", "node_modules", ".deepfactory", ".turbo", "dist"]);

function copyFactoryTreeToTemp(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_COPY_DIRS.has(entry.name)) continue;
    if (entry.name.endsWith(".db") || entry.name.endsWith(".db-wal") || entry.name.endsWith(".db-shm") || entry.name.endsWith(".sqlite")) {
      continue;
    }
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyFactoryTreeToTemp(srcPath, dstPath);
    } else if (st.isFile()) {
      writeFileSync(dstPath, readFileSync(srcPath));
    }
  }
}

const CATEGORY_ORDER: Record<FactoryFileCategory, number> = {
  manifest: 0,
  worker: 1,
  stage: 2,
  scorer: 3,
  runner: 4,
  automation: 5,
  webhook: 6,
  skill: 7,
  benchmark: 8,
};

export function listEditableFactoryFiles(rootDirInput: string): FactoryEditableFile[] {
  const rootDir = resolve(rootDirInput);
  if (!existsSync(rootDir)) return [];

  const files: FactoryEditableFile[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_COPY_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      const absPath = join(dir, entry.name);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(absPath);
      } else if (st.isFile()) {
        const relPath = relative(rootDir, absPath).split("\\").join("/");
        const classification = classifyEditableFactoryPath(relPath);
        if (!classification) continue;
        const raw = readFileSync(absPath);
        files.push({
          path: relPath,
          category: classification.category,
          language: classification.language,
          sizeBytes: raw.byteLength,
          content: raw.toString("utf8"),
        });
      }
    }
  };

  walk(rootDir);

  files.sort(
    (a, b) =>
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] || a.path.localeCompare(b.path),
  );

  return files;
}

const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 2 * 1024 * 1024;

function listBlueprintPromptFiles(stages: Record<string, ResolvedBlueprintStage>): string[] {
  const paths: string[] = [];
  for (const stage of Object.values(stages)) {
    if (stage.kind === "scope") {
      paths.push(...listBlueprintPromptFiles(stage.stages));
    } else if (stage.promptFile) {
      paths.push(stage.promptFile);
    }
  }
  return paths;
}

/**
 * Collects the spec files of a factory folder so they can be stored with a pinned factory snapshot.
 * Includes every standard Open Factory Spec file plus any stage `prompt.file` inside `rootDir`.
 */
export function collectFactorySourceFiles(
  rootDirInput: string,
  factory?: CompiledFactory,
): FactorySourceFile[] {
  if (!rootDirInput) return [];
  const rootDir = resolve(rootDirInput);
  if (!existsSync(rootDir)) return [];

  const collected = listEditableFactoryFiles(rootDir);
  const seen = new Set(collected.map((file) => file.path));

  if (factory?.blueprint) {
    const realRoot = realpathSync(rootDir);
    for (const rawPromptPath of listBlueprintPromptFiles(factory.blueprint.stages)) {
      const normalized = rawPromptPath.trim().replaceAll("\\", "/").replace(/^\.\//, "");
      if (!normalized || seen.has(normalized) || normalized.includes("\0") || normalized.startsWith("/")) {
        continue;
      }
      const segments = normalized.split("/");
      if (segments.some((seg) => !seg || seg === "." || seg === "..")) continue;
      const absPath = resolve(rootDir, normalized);
      const relCheck = relative(rootDir, absPath);
      if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) continue;
      if (!existsSync(absPath)) continue;

      let hasSymlink = false;
      let cursor = rootDir;
      for (const seg of segments) {
        cursor = join(cursor, seg);
        if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
          hasSymlink = true;
          break;
        }
      }
      if (hasSymlink) continue;
      const st = lstatSync(absPath);
      if (!st.isFile()) continue;
      const realRel = relative(realRoot, realpathSync(absPath));
      if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) continue;

      const raw = readFileSync(absPath);
      const ext = extname(normalized).toLowerCase();
      seen.add(normalized);
      collected.push({
        path: normalized,
        category: "stage",
        language: ext === ".yaml" || ext === ".yml" ? "yaml" : "markdown",
        sizeBytes: raw.byteLength,
        content: raw.toString("utf8"),
      });
    }
  }

  collected.sort(
    (a, b) =>
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] || a.path.localeCompare(b.path),
  );

  const bounded: FactorySourceFile[] = [];
  let totalBytes = 0;
  for (const file of collected) {
    if (file.sizeBytes > MAX_SNAPSHOT_FILE_BYTES) continue;
    if (totalBytes + file.sizeBytes > MAX_SNAPSHOT_TOTAL_BYTES) break;
    totalBytes += file.sizeBytes;
    bounded.push(file);
  }
  return bounded;
}

export function validateAndSaveFactoryFile(
  rootDirInput: string,
  input: { path: string; content: string; validateOnly?: boolean },
): {
  status: number;
  body: FactoryFileSaveResponse | { ok: false; error: string };
  compiledFactory?: CompiledFactory;
} {
  const rootDir = resolve(rootDirInput);
  const resolved = resolveEditableFactoryPath(rootDir, input.path);
  if (!resolved.ok) {
    return {
      status: resolved.status,
      body: { ok: false, error: resolved.error },
    };
  }

  if (typeof input.content !== "string") {
    return {
      status: 400,
      body: { ok: false, error: "Field 'content' must be a string." },
    };
  }

  // Validate against full Open Factory Spec v0.2.0 compiler on an isolated temp overlay
  const tempOverlay = mkdtempSync(join(tmpdir(), "deepfactory-studio-overlay-"));
  try {
    copyFactoryTreeToTemp(rootDir, tempOverlay);
    const overlayTarget = join(tempOverlay, resolved.relPath);
    mkdirSync(dirname(overlayTarget), { recursive: true });
    writeFileSync(overlayTarget, input.content, "utf8");

    const compiled = compileFactory(tempOverlay);
    if (!compiled.ok) {
      return {
        status: 400,
        body: {
          ok: false,
          saved: false,
          path: resolved.relPath,
          diagnostics: compiled.diagnostics,
        },
      };
    }

    if (input.validateOnly) {
      return {
        status: 200,
        body: {
          ok: true,
          saved: false,
          path: resolved.relPath,
          diagnostics: compiled.diagnostics,
        },
      };
    }

    // Validated cleanly — write to disk and recompile from real rootDir
    mkdirSync(dirname(resolved.absPath), { recursive: true });
    writeFileSync(resolved.absPath, input.content, "utf8");

    const liveCompiled = compileFactory(rootDir);
    return {
      status: 200,
      body: {
        ok: true,
        saved: true,
        path: resolved.relPath,
        diagnostics: liveCompiled.diagnostics,
      },
      ...(liveCompiled.ok ? { compiledFactory: liveCompiled.factory } : {}),
    };
  } finally {
    rmSync(tempOverlay, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Webhook Deliveries Inspector
// ---------------------------------------------------------------------------

export interface ConfiguredWebhookSummary {
  name: string;
  authMode: string;
  signatureScheme?: string;
  secretName: string;
  deliveryIdHeader?: string;
  enabled: boolean;
  endpointPath: string;
}

export interface WebhookDeliveriesPayload {
  webhooks: ConfiguredWebhookSummary[];
  deliveries: WebhookDeliveryRecord[];
  totalDeliveries: number;
}

// ---------------------------------------------------------------------------
// 5. Platform API Router wired into Control Plane server.ts
// ---------------------------------------------------------------------------

export interface PlatformApiContext {
  getFactory: () => CompiledFactory;
  onFactoryReloaded?: (factory: CompiledFactory) => void;
  stateStore: StateStore;
  artifactStore?: ArtifactStore;
  getSnapshotBundle?: (
    runId: string,
  ) => Promise<{ snapshotKey: string; bundle: WorkspaceSnapshotBundle } | null>;
  authEnabled?: boolean;
  principal?: AuthenticatedPrincipal | null;
  resolveBlueprintRunFactoryId?: (task: BlueprintRunRecord) => Promise<string | undefined>;
  resolveRunFactoryId?: (run: RunRecord) => Promise<string | undefined>;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function handlePlatformApiRequest(
  req: Request,
  url: URL,
  ctx: PlatformApiContext,
): Promise<Response | null> {
  const { pathname } = url;

  // GET /api/v1/analytics/spend
  if (pathname === "/api/v1/analytics/spend" && req.method === "GET") {
    const runs = await ctx.stateStore.listRuns({ limit: 500 });
    return json(aggregateSpendAnalytics(runs));
  }

  // GET /api/v1/runs/:id/files (Agent Run or a Blueprint Run's latest/selected stage run)
  const runFilesMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/files$/);
  if (runFilesMatch && req.method === "GET") {
    const requestedId = decodeURIComponent(runFilesMatch[1]!);
    let blueprintRunId: string | undefined;
    let run = await ctx.stateStore.getRun(requestedId);
    if (run) {
      const owningFactoryId = run.factoryId ?? (await ctx.resolveRunFactoryId?.(run));
      const authz = authorizeFactory(
        req,
        ctx.principal ?? null,
        ctx.authEnabled ?? false,
        owningFactoryId,
        "read",
      );
      if (!authz.ok) return json({ error: authz.error, code: authz.code }, authz.status);
    }
    if (!run) {
      const blueprint = await ctx.stateStore.getBlueprintRun(requestedId);
      if (!blueprint) {
        return json({ error: `Run '${requestedId}' not found.` }, 404);
      }
      const owningFactoryId =
        blueprint.factoryId ?? (await ctx.resolveBlueprintRunFactoryId?.(blueprint));
      const authz = authorizeFactory(
        req,
        ctx.principal ?? null,
        ctx.authEnabled ?? false,
        owningFactoryId,
        "read",
      );
      if (!authz.ok) return json({ error: authz.error, code: authz.code }, authz.status);
      blueprintRunId = requestedId;
      const runs = await ctx.stateStore.listRunsForBlueprintRun(blueprint.id);
      const selectedParam =
        url.searchParams.get("runId") ?? url.searchParams.get("stageRunId") ?? undefined;
      if (selectedParam) {
        const found =
          runs.find((candidate) => candidate.id === selectedParam) ??
          (await ctx.stateStore.getRun(selectedParam));
        if (!found) return json({ error: `Run '${selectedParam}' not found.` }, 404);
        if (found.blueprintRunId !== blueprint.id && !runs.some((candidate) => candidate.id === found.id)) {
          return json(
            { error: `Run '${selectedParam}' does not belong to Blueprint Run '${blueprint.id}'.` },
            400,
          );
        }
        run = found;
      } else if (runs.length === 0) {
        return json({ runId: blueprint.id, blueprintRunId, snapshotKey: null, files: [] });
      } else {
        const stages = runs.filter(
          (candidate) =>
            candidate.stageName !== undefined ||
            Array.isArray(candidate.inputs?.mergedRunIds) ||
            candidate.workspaceSnapshotKey,
        );
        const candidates = stages.length > 0 ? stages : runs;
        const latest = candidates.at(-1)!;
        const tied = candidates.filter(
          (candidate) =>
            candidate.id !== latest.id &&
            (candidate.startedAt ?? candidate.createdAt ?? "") ===
              (latest.startedAt ?? latest.createdAt ?? ""),
        );
        if (tied.length > 0) {
          const runIds = [latest.id, ...tied.map((candidate) => candidate.id)];
          return json(
            {
              error: `Blueprint Run '${blueprint.id}' has multiple stage runs; pass ?runId=<stage-run-id>. Stage runs: ${runIds.join(", ")}.`,
              runIds,
            },
            400,
          );
        }
        run = latest;
      }
    }

    const effectiveRun = run!;
    const extra = blueprintRunId ? { blueprintRunId } : {};
    if (!effectiveRun.workspaceSnapshotKey) {
      return json({
        runId: effectiveRun.id,
        ...extra,
        snapshotKey: null,
        files: [],
      } satisfies RunFilesPayload);
    }

    let bundle: WorkspaceSnapshotBundle | null = null;
    let snapshotKey = effectiveRun.workspaceSnapshotKey;

    if (ctx.getSnapshotBundle) {
      const loaded = await ctx.getSnapshotBundle(effectiveRun.id);
      if (loaded) {
        snapshotKey = loaded.snapshotKey;
        bundle = loaded.bundle;
      }
    } else if (ctx.artifactStore) {
      const raw = await ctx.artifactStore.get(effectiveRun.workspaceSnapshotKey);
      if (raw) {
        bundle = JSON.parse(new TextDecoder().decode(raw)) as WorkspaceSnapshotBundle;
      }
    } else {
      return json(
        { error: "ArtifactStore is not configured on this Control Plane server." },
        501,
      );
    }

    if (!bundle) {
      return json({
        runId: effectiveRun.id,
        ...extra,
        snapshotKey: null,
        files: [],
      } satisfies RunFilesPayload);
    }

    return json({ ...extractSnapshotFiles(effectiveRun.id, snapshotKey, bundle), ...extra });
  }

  // GET /api/v1/factory/files
  if (pathname === "/api/v1/factory/files" && req.method === "GET") {
    const factory = ctx.getFactory();
    const pathParam = url.searchParams.get("path");
    if (pathParam !== null) {
      const resolved = resolveEditableFactoryPath(factory.rootDir, pathParam);
      if (!resolved.ok) {
        return json({ ok: false, error: resolved.error }, resolved.status);
      }
      if (!existsSync(resolved.absPath)) {
        return json({ ok: false, error: `File '${resolved.relPath}' not found.` }, 404);
      }
      const raw = readFileSync(resolved.absPath);
      const file: FactoryEditableFile = {
        path: resolved.relPath,
        category: resolved.category,
        language: resolved.language,
        sizeBytes: raw.byteLength,
        content: raw.toString("utf8"),
      };
      return json({ factoryName: factory.name, rootDir: factory.rootDir, file });
    }

    const files = listEditableFactoryFiles(factory.rootDir);
    return json({
      factoryName: factory.name,
      rootDir: factory.rootDir,
      files,
    } satisfies FactoryFilesListPayload);
  }

  // PUT /api/v1/factory/files
  if (pathname === "/api/v1/factory/files" && req.method === "PUT") {
    let body: { path?: string; content?: string; validateOnly?: boolean };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ ok: false, error: "Invalid JSON body." }, 400);
    }

    const factory = ctx.getFactory();
    const result = validateAndSaveFactoryFile(factory.rootDir, {
      path: body.path ?? "",
      content: body.content as string,
      validateOnly: body.validateOnly === true,
    });

    if (result.compiledFactory) {
      ctx.onFactoryReloaded?.(result.compiledFactory);
    }

    return json(result.body, result.status);
  }

  // GET /api/v1/webhooks/deliveries
  if (pathname === "/api/v1/webhooks/deliveries" && req.method === "GET") {
    const limitParam = Number(url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, Math.floor(limitParam))) : 50;
    const factory = ctx.getFactory();

    const webhooks: ConfiguredWebhookSummary[] = Object.values(factory.webhooks).map((w) => ({
      name: w.name,
      authMode: w.authMode,
      ...(w.signatureScheme ? { signatureScheme: w.signatureScheme } : {}),
      secretName: w.secretName,
      ...(w.deliveryIdHeader ? { deliveryIdHeader: w.deliveryIdHeader } : {}),
      enabled: w.enabled,
      endpointPath: `/webhooks/${encodeURIComponent(w.name)}`,
    }));

    const deliveries = ctx.stateStore.listWebhookDeliveries
      ? await ctx.stateStore.listWebhookDeliveries(limit)
      : [];

    return json({
      webhooks,
      deliveries,
      totalDeliveries: deliveries.length,
    } satisfies WebhookDeliveriesPayload);
  }

  return null;
}
