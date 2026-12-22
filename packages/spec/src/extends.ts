import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseFrontmatterMarkdown, parseYamlMapping } from "./parser.ts";
import type { Diagnostic } from "./types.ts";

export interface ExtendsResolutionOptions {
  /**
   * Maximum directory boundary allowed for relative local extends resolution.
   * Defaults to the Factory root directory.
   */
  boundaryRoot?: string;
}

export interface FactoryExtendsResult {
  data: Record<string, unknown>;
  unresolvedExtends: unknown[];
  hadLocalErrors: boolean;
}

export interface WorkerExtendsResult {
  data: Record<string, unknown>;
  body: string;
  unresolvedExtends: unknown[];
  hadLocalErrors: boolean;
}

const REMOTE_PREFIX_RE = /^(?:warp\/|@|[^/\s]+:\/\/|[^/\s]+:[^/\s]+\/)/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true when an `extends` reference targets a local filesystem path
 * (relative path starting with `./` or `../`, explicit `.yaml`/`.yml`/`.md` path,
 * or an absolute path that will subsequently be checked for traversal safety).
 *
 * Remote/shared-component refs such as `platform/base-settings`, `warp/...`,
 * or `{ source, name }` objects return false so `allowUnsupportedExtends` fails closed.
 */
export function isLocalExtendsRef(ref: unknown): ref is string {
  if (typeof ref !== "string") return false;
  const trimmed = ref.trim();
  if (trimmed.length === 0) return false;
  if (REMOTE_PREFIX_RE.test(trimmed)) return false;

  if (
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_ABS_RE.test(trimmed)
  ) {
    return true;
  }

  const lower = trimmed.toLowerCase();
  return lower.endsWith(".yaml") || lower.endsWith(".yml") || lower.endsWith(".md");
}

function repoIdentityKey(item: unknown): string | null {
  if (!isPlainObject(item)) return null;
  if (typeof item.owner !== "string" || typeof item.name !== "string") return null;
  const forge = typeof item.codeForge === "string" ? item.codeForge : "";
  return `${forge}:${item.owner}/${item.name}`;
}

function hookIdentityKey(item: unknown): string | null {
  if (!isPlainObject(item)) return null;
  if (typeof item.format !== "string" || typeof item.path !== "string") return null;
  const repoKey = item.repository ? repoIdentityKey(item.repository) ?? "" : "";
  return `${item.format}:${repoKey}:${item.path}`;
}

function mergeUniqueStringList(parent: unknown[], child: unknown[]): unknown[] {
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const item of [...parent, ...child]) {
    if (typeof item === "string") {
      if (seen.has(item)) continue;
      seen.add(item);
    }
    merged.push(item);
  }
  return merged;
}

function mergeKeyedObjectList(
  parent: unknown[],
  child: unknown[],
  keyFn: (item: unknown) => string | null,
): unknown[] {
  const indexByKey = new Map<string, number>();
  const merged: unknown[] = [];

  for (const item of parent) {
    const cloned = structuredClone(item);
    const key = keyFn(cloned);
    if (key !== null) {
      if (indexByKey.has(key)) {
        merged[indexByKey.get(key)!] = cloned;
      } else {
        indexByKey.set(key, merged.length);
        merged.push(cloned);
      }
    } else {
      merged.push(cloned);
    }
  }

  for (const item of child) {
    const cloned = structuredClone(item);
    const key = keyFn(cloned);
    if (key !== null && indexByKey.has(key)) {
      const idx = indexByKey.get(key)!;
      const existing = merged[idx];
      merged[idx] =
        isPlainObject(existing) && isPlainObject(cloned)
          ? deepMergeExtends(existing, cloned)
          : cloned;
    } else {
      if (key !== null) indexByKey.set(key, merged.length);
      merged.push(cloned);
    }
  }

  return merged;
}

function mergeMcpServersMap(
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = structuredClone(parent);
  for (const [name, childVal] of Object.entries(child)) {
    const parentVal = result[name];
    if (isPlainObject(parentVal) && isPlainObject(childVal)) {
      const parentIsStdio = typeof parentVal.command === "string";
      const parentIsHttp = typeof parentVal.url === "string";
      const childIsStdio = typeof childVal.command === "string";
      const childIsHttp = typeof childVal.url === "string";

      // If child switches transport (stdio <-> url), replace cleanly to stay schema-valid.
      if ((parentIsStdio && childIsHttp) || (parentIsHttp && childIsStdio)) {
        result[name] = structuredClone(childVal);
      } else {
        result[name] = deepMergeExtends(parentVal, childVal);
      }
    } else {
      result[name] = structuredClone(childVal);
    }
  }
  return result;
}

function mergeHarnessObject(
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
): Record<string, unknown> {
  const parentType = typeof parent.type === "string" ? parent.type : undefined;
  const childType = typeof child.type === "string" ? child.type : undefined;
  if (parentType && childType && parentType !== childType) {
    return structuredClone(child);
  }
  return deepMergeExtends(parent, child);
}

/**
 * Deterministic deep merge for local Open Factory Spec `extends` inheritance:
 * - Scalars: child overrides parent (explicit `null` overrides/clears parent).
 * - Maps (`mcpServers`, `env`, `headers`, nested config objects): child merges/overrides keys.
 * - Additive lists (`secrets`, `requiredRepos`, `repositories`, `codeForges`, `hooks`): deduplicated union.
 */
export function deepMergeExtends(
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone(parent);

  // Handle mutual exclusion between model and harness
  if ("model" in child && child.model !== undefined && child.model !== null) {
    delete merged.harness;
  }
  if ("harness" in child && child.harness !== undefined && child.harness !== null) {
    delete merged.model;
  }

  // Handle mutual exclusion between workerDefaults and deprecated agentDefaults
  if ("workerDefaults" in child && isPlainObject(child.workerDefaults) && isPlainObject(merged.agentDefaults)) {
    merged.workerDefaults = deepMergeExtends(
      merged.agentDefaults,
      isPlainObject(merged.workerDefaults) ? merged.workerDefaults : {},
    );
    delete merged.agentDefaults;
  } else if (
    "agentDefaults" in child &&
    isPlainObject(child.agentDefaults) &&
    isPlainObject(merged.workerDefaults)
  ) {
    merged.agentDefaults = deepMergeExtends(
      merged.workerDefaults,
      isPlainObject(merged.agentDefaults) ? merged.agentDefaults : {},
    );
    delete merged.workerDefaults;
  }

  for (const [key, childVal] of Object.entries(child)) {
    if (key === "extends" || childVal === undefined) continue;

    const parentVal = merged[key];

    if (childVal === null) {
      merged[key] = null;
      continue;
    }

    if (key === "mcpServers" && isPlainObject(parentVal) && isPlainObject(childVal)) {
      merged[key] = mergeMcpServersMap(parentVal, childVal);
      continue;
    }

    if (key === "harness" && isPlainObject(parentVal) && isPlainObject(childVal)) {
      merged[key] = mergeHarnessObject(parentVal, childVal);
      continue;
    }

    if ((key === "env" || key === "headers") && isPlainObject(parentVal) && isPlainObject(childVal)) {
      merged[key] = { ...parentVal, ...structuredClone(childVal) };
      continue;
    }

    if ((key === "secrets" || key === "codeForges") && Array.isArray(parentVal) && Array.isArray(childVal)) {
      merged[key] = mergeUniqueStringList(parentVal, childVal);
      continue;
    }

    if (
      (key === "requiredRepos" || key === "repositories") &&
      Array.isArray(parentVal) &&
      Array.isArray(childVal)
    ) {
      merged[key] = mergeKeyedObjectList(parentVal, childVal, repoIdentityKey);
      continue;
    }

    if (key === "hooks" && Array.isArray(parentVal) && Array.isArray(childVal)) {
      merged[key] = mergeKeyedObjectList(parentVal, childVal, hookIdentityKey);
      continue;
    }

    if (isPlainObject(parentVal) && isPlainObject(childVal)) {
      merged[key] = deepMergeExtends(parentVal, childVal);
      continue;
    }

    merged[key] = structuredClone(childVal);
  }

  return merged;
}

function normalizeRelForDiagnostic(rootDir: string, absPath: string): string {
  const rel = relative(rootDir, absPath).replace(/\\/g, "/");
  return rel || absPath;
}

/**
 * Resolves a local `extends` path relative to `currentFileAbs` while strictly enforcing:
 * - no absolute paths or `..` escapes outside `boundaryRoot`
 * - no symlinks anywhere along the path from `boundaryRoot` to the target file
 * - target exists and is a regular file
 */
export function resolveSafeLocalExtendsPath(
  rootDir: string,
  boundaryRoot: string,
  currentFileAbs: string,
  ref: string,
  currentFileRel: string,
  diagnostics: Diagnostic[],
): string | null {
  const trimmed = ref.trim();

  if (isAbsolute(trimmed) || trimmed.startsWith("\\") || WINDOWS_ABS_RE.test(trimmed)) {
    diagnostics.push({
      severity: "error",
      code: "EXTENDS_PATH_ESCAPE",
      message: `Extends path '${trimmed}' must be a relative path inside the factory directory.`,
      file: currentFileRel,
    });
    return null;
  }

  const targetAbs = resolve(dirname(currentFileAbs), trimmed);
  const relFromBoundary = relative(boundaryRoot, targetAbs);

  if (
    relFromBoundary === "" ||
    relFromBoundary.startsWith("..") ||
    isAbsolute(relFromBoundary)
  ) {
    diagnostics.push({
      severity: "error",
      code: "EXTENDS_PATH_ESCAPE",
      message: `Extends path '${trimmed}' escapes the allowed directory boundary.`,
      file: currentFileRel,
    });
    return null;
  }

  const segments = relFromBoundary.split(/[\\/]/).filter((s) => s.length > 0);
  let cursor = boundaryRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      diagnostics.push({
        severity: "error",
        code: "MISSING_EXTENDS_FILE",
        message: `Extends target '${trimmed}' could not be found.`,
        file: currentFileRel,
      });
      return null;
    }

    if (stat.isSymbolicLink()) {
      diagnostics.push({
        severity: "error",
        code: "SYMLINK_DISALLOWED",
        message: `Extends target '${trimmed}' traverses a symlink, which is not permitted inside an Open Factory Spec tree.`,
        file: normalizeRelForDiagnostic(rootDir, cursor),
      });
      return null;
    }

    if (i === segments.length - 1 && !stat.isFile()) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_EXTENDS_FILE",
        message: `Extends target '${trimmed}' is not a regular file.`,
        file: currentFileRel,
      });
      return null;
    }
  }

  // Defense-in-depth realpath containment check
  try {
    const realBoundary = realpathSync(boundaryRoot);
    const realTarget = realpathSync(targetAbs);
    const realRel = relative(realBoundary, realTarget);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      diagnostics.push({
        severity: "error",
        code: "EXTENDS_PATH_ESCAPE",
        message: `Extends target '${trimmed}' resolves outside the allowed directory boundary.`,
        file: currentFileRel,
      });
      return null;
    }
  } catch {
    diagnostics.push({
      severity: "error",
      code: "MISSING_EXTENDS_FILE",
      message: `Extends target '${trimmed}' could not be resolved.`,
      file: currentFileRel,
    });
    return null;
  }

  return targetAbs;
}

function toExtendsList(rawExtends: unknown): unknown[] {
  if (rawExtends === undefined || rawExtends === null) return [];
  return Array.isArray(rawExtends) ? rawExtends : [rawExtends];
}

function formatCycle(rootDir: string, stack: string[], repeatedAbs: string): string {
  const startIdx = stack.indexOf(repeatedAbs);
  const chain = [...stack.slice(startIdx === -1 ? 0 : startIdx), repeatedAbs];
  return chain.map((p) => normalizeRelForDiagnostic(rootDir, p)).join(" -> ");
}

/**
 * Resolves local-file `extends` chains for `factory.yaml` (and parent YAML files).
 * Preserves unresolved remote/shared-component refs in `unresolvedExtends` so the
 * compiler's `allowUnsupportedExtends` check remains fail-closed.
 */
export function resolveFactoryExtends(
  rootDir: string,
  factoryFileAbs: string,
  factoryData: Record<string, unknown>,
  diagnostics: Diagnostic[],
  options: ExtendsResolutionOptions = {},
): FactoryExtendsResult {
  const boundaryRoot = resolve(options.boundaryRoot ?? rootDir);
  const unresolvedExtends: unknown[] = [];
  let hadLocalErrors = false;

  function resolveNode(
    currentAbs: string,
    currentData: Record<string, unknown>,
    ancestry: string[],
  ): Record<string, unknown> {
    const currentRel = normalizeRelForDiagnostic(rootDir, currentAbs);
    const refs = toExtendsList(currentData.extends);
    if (refs.length === 0) {
      return structuredClone(currentData);
    }

    let accumulatedParent: Record<string, unknown> = {};

    for (const ref of refs) {
      if (!isLocalExtendsRef(ref)) {
        unresolvedExtends.push(ref);
        continue;
      }

      const targetAbs = resolveSafeLocalExtendsPath(
        rootDir,
        boundaryRoot,
        currentAbs,
        ref,
        currentRel,
        diagnostics,
      );
      if (!targetAbs) {
        hadLocalErrors = true;
        continue;
      }

      if (ancestry.includes(targetAbs)) {
        diagnostics.push({
          severity: "error",
          code: "CYCLIC_EXTENDS",
          message: `Cyclic extends detected: ${formatCycle(rootDir, ancestry, targetAbs)}.`,
          file: currentRel,
        });
        hadLocalErrors = true;
        continue;
      }

      const targetRel = normalizeRelForDiagnostic(rootDir, targetAbs);
      const rawText = readFileSync(targetAbs, "utf8");
      const parsed = parseYamlMapping(rawText, targetRel);
      diagnostics.push(...parsed.diagnostics);
      if (!parsed.data || parsed.diagnostics.some((d) => d.severity === "error")) {
        hadLocalErrors = true;
        continue;
      }

      const resolvedParent = resolveNode(targetAbs, parsed.data, [...ancestry, targetAbs]);
      accumulatedParent = deepMergeExtends(accumulatedParent, resolvedParent);
    }

    const childOwn: Record<string, unknown> = { ...currentData };
    delete childOwn.extends;
    return deepMergeExtends(accumulatedParent, childOwn);
  }

  const merged = resolveNode(factoryFileAbs, factoryData, [factoryFileAbs]);
  if (unresolvedExtends.length > 0) {
    merged.extends = unresolvedExtends.length === 1 ? unresolvedExtends[0] : [...unresolvedExtends];
  }

  return { data: merged, unresolvedExtends, hadLocalErrors };
}

/**
 * Resolves local-file `extends` chains for `workers/<name>/worker.md` frontmatter.
 * Supports extending both `.md` worker files (inheriting frontmatter and fallback body)
 * and `.yaml`/`.yml` frontmatter-only base templates.
 */
export function resolveWorkerExtends(
  rootDir: string,
  workerFileAbs: string,
  workerData: Record<string, unknown>,
  workerBody: string,
  diagnostics: Diagnostic[],
  options: ExtendsResolutionOptions = {},
): WorkerExtendsResult {
  const boundaryRoot = resolve(options.boundaryRoot ?? rootDir);
  const unresolvedExtends: unknown[] = [];
  let hadLocalErrors = false;

  function resolveNode(
    currentAbs: string,
    currentData: Record<string, unknown>,
    currentBody: string,
    ancestry: string[],
  ): { data: Record<string, unknown>; body: string } {
    const currentRel = normalizeRelForDiagnostic(rootDir, currentAbs);
    const refs = toExtendsList(currentData.extends);
    if (refs.length === 0) {
      return { data: structuredClone(currentData), body: currentBody };
    }

    let accumulatedParent: Record<string, unknown> = {};
    let inheritedBody = "";

    for (const ref of refs) {
      if (!isLocalExtendsRef(ref)) {
        unresolvedExtends.push(ref);
        continue;
      }

      const targetAbs = resolveSafeLocalExtendsPath(
        rootDir,
        boundaryRoot,
        currentAbs,
        ref,
        currentRel,
        diagnostics,
      );
      if (!targetAbs) {
        hadLocalErrors = true;
        continue;
      }

      if (ancestry.includes(targetAbs)) {
        diagnostics.push({
          severity: "error",
          code: "CYCLIC_EXTENDS",
          message: `Cyclic extends detected: ${formatCycle(rootDir, ancestry, targetAbs)}.`,
          file: currentRel,
        });
        hadLocalErrors = true;
        continue;
      }

      const targetRel = normalizeRelForDiagnostic(rootDir, targetAbs);
      const rawText = readFileSync(targetAbs, "utf8");
      const ext = extname(targetAbs).toLowerCase();

      let parentData: Record<string, unknown> | undefined;
      let parentBody = "";

      if (ext === ".yaml" || ext === ".yml") {
        const parsed = parseYamlMapping(rawText, targetRel);
        diagnostics.push(...parsed.diagnostics);
        if (!parsed.data || parsed.diagnostics.some((d) => d.severity === "error")) {
          hadLocalErrors = true;
          continue;
        }
        parentData = parsed.data;
      } else {
        const parsed = parseFrontmatterMarkdown(rawText, targetRel);
        diagnostics.push(...parsed.diagnostics);
        if (!parsed.data || parsed.diagnostics.some((d) => d.severity === "error")) {
          hadLocalErrors = true;
          continue;
        }
        parentData = parsed.data;
        parentBody = parsed.body;
      }

      const resolvedParent = resolveNode(targetAbs, parentData, parentBody, [...ancestry, targetAbs]);
      accumulatedParent = deepMergeExtends(accumulatedParent, resolvedParent.data);
      if (resolvedParent.body.trim().length > 0) {
        inheritedBody = resolvedParent.body;
      }
    }

    const childOwn: Record<string, unknown> = { ...currentData };
    delete childOwn.extends;
    const mergedData = deepMergeExtends(accumulatedParent, childOwn);
    const effectiveBody = currentBody.trim().length > 0 ? currentBody : inheritedBody;

    return { data: mergedData, body: effectiveBody };
  }

  const resolved = resolveNode(workerFileAbs, workerData, workerBody, [workerFileAbs]);
  if (unresolvedExtends.length > 0) {
    resolved.data.extends =
      unresolvedExtends.length === 1 ? unresolvedExtends[0] : [...unresolvedExtends];
  }

  return {
    data: resolved.data,
    body: resolved.body,
    unresolvedExtends,
    hadLocalErrors,
  };
}
